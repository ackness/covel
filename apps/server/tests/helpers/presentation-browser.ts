import {
  createBrowserFixtureSession,
  serveBrowserFixture,
  setBrowserFixtureEnv,
} from "./browser-fixture.js";
import { submittedOutput } from "./output-submission.js";
import { createHookPipeline } from "@covel/runtime";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listRuntimeJobs } from "../../src/routes/api/plugin-rpc/jobs.js";
import { createMemoryStore, createMemoryMediaStore } from "@covel/store/memory";
import { AiProviderError } from "@covel/ai-provider";
import { bootstrapApi } from "../../src/routes/api/bootstrap.js";
import { closeTestApi } from "./close-api.js";

/** The browser fixture's API, also exercised without sockets by its boot regression. */
export async function createPresentationBrowserFixture(
  outcome: "updated" | "exhausted" | "failed" = "updated",
  options: {
    failInline?: boolean;
    failOperation?: boolean;
    budgetCalls?: number;
    yields?: readonly ("continue" | "user")[];
    autoAdvanceLimit?: number;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "covel-presentation-browser-"));
  const builtin = join(root, "plugins"),
    user = join(root, "user");
  await mkdir(join(builtin, "story-probe"), { recursive: true });
  await mkdir(user);
  await writeFile(
    join(builtin, "story-probe", "PLUGIN.md"),
    `---
id: story-probe
description: Scripted public presentation story
runtime:
  schedule: { stage: narrative }
  io:
    visibility: story
  ${options.failOperation ? "agent: { tools: { services: [{ contract: purchase@1, as: purchase }] } }" : ""}
---
Tell a public scene story.
`,
  );
  const restoreEnv = setBrowserFixtureEnv(user);
  const store = createMemoryStore();
  const mediaStore = createMemoryMediaStore();
  let calls = 0;
  const mediaCalls: string[] = [];
  const gate = Promise.withResolvers<void>();
  for (const id of ["scene-stage", "soundtrack"])
    await cp(
      resolve(import.meta.dirname, "../../../../plugins", id),
      join(builtin, id),
      { recursive: true },
    );
  if (options.failInline) {
    for (const id of ["scene-stage", "soundtrack"]) {
      const file = join(builtin, id, "runtimes/story-cues/handler.js");
      await writeFile(
        file,
        (await readFile(file, "utf8")).replace(
          "export default async function handler(ctx) {",
          'let first = true;\nexport default async function handler(ctx) {\nif (first) { first = false; throw new Error("Selector unavailable"); }',
        ),
      );
    }
  }
  await mkdir(join(builtin, "presentation-probe"));
  await writeFile(
    join(builtin, "presentation-probe", "PLUGIN.md"),
    `---
id: presentation-probe
description: Generates owned display text from a public scene.
contributes:
  ui:
    right: [./display.json]
runtime:
  schedule: { stage: post-turn, detached: true }
  presentation: { budget: { calls: ${options.budgetCalls ?? 1} } }
  io:
    inputs:
      story: { from: { contract: narrative-engine@2 }, required: false }
  function: { handler: ./handler.mjs, model: plugin }
  effects:
    reads: [plugin-data:self:display]
    writes: [plugin-data:self:display]
---
`,
  );
  await writeFile(
    join(builtin, "presentation-probe", "handler.mjs"),
    `export default async function(ctx) {
    const story = ctx.inputs?.story?.value;
    if (!story) { ctx.presentation.note("no-story"); return { outcome: "success", value: {} }; }
    const generated = await ctx.gateway.generateText({ prompt: JSON.stringify(story) });
    await ctx.pluginData.set("display", "current", { title: generated.text, source: "Source: " + story.segments[0].text });
    ${outcome === "exhausted" ? 'await ctx.gateway.generateText({ prompt: "Another public scene" });' : ""}
    return { outcome: "success", value: {} };
  }`,
  );
  await writeFile(
    join(builtin, "presentation-probe", "display.json"),
    JSON.stringify({
      id: "generated-display",
      label: "Public story display",
      surfaces: ["stage"],
      dataSource: { namespace: "display" },
      emptyState: { message: "No generated display" },
      view: {
        component: "Stack",
        children: [
          {
            component: "Text",
            props: { content: { $state: "/current/title" } },
          },
          {
            component: "Text",
            props: { content: { $state: "/current/source" } },
          },
        ],
      },
    }),
  );
  const hooks = createHookPipeline();
  let operationRequested = false;
  if (options.failOperation) {
    await mkdir(join(builtin, "purchase-probe"));
    await writeFile(
      join(builtin, "purchase-probe", "PLUGIN.md"),
      `---
id: purchase-probe
description: Scripted purchase operation
entry: ./entry.mjs
contributes:
  services: [{ contract: purchase@1, access: write, modelFacing: true }]
---
`,
    );
    await writeFile(
      join(builtin, "purchase-probe", "entry.mjs"),
      `export default function(api) {
      const z = api.toolkit.z;
      api.registerService({ name: "purchase", contract: "purchase@1", access: "write", modelFacing: true, description: "Purchase a book", input: z.object({}), output: z.object({ staged: z.boolean() }), handler: async (_input, ctx) => { await ctx.pluginData.set("purchases", "book", true); return { staged: true }; } });
    }`,
    );
    hooks.register<{ proposal: import("@covel/shared").Proposal }>({
      id: "refuse-purchase",
      pluginId: "purchase-probe",
      event: "PreStateCommit",
      handler: async (_ctx, { proposal }) =>
        proposal.source.pluginId === "purchase-probe"
          ? { action: "abort", reason: "Purchase refused" }
          : { action: "continue" },
    });
  }
  const boot = await bootstrapApi({
    store,
    mediaStore,
    storeBackend: "memory",
    ...(options.failOperation
      ? ({
          perRequestMiddleware: [
            async (c, next) => {
              c.set("hookPipeline", hooks);
              await next();
            },
          ],
        } satisfies Partial<Parameters<typeof bootstrapApi>[0]>)
      : {}),
    pluginsDir: builtin,
    pluginsDirs: [builtin, user],
    canRunRuntimeJobWithServerServices: () => true,
    pluginGateway: {
      resolveSlot: () => ({
        presetId: "plugin",
        provider: "fixture",
        model: "text",
        protocol: "openai-chat-v1",
        tag: "text",
        metadata: {},
      }),
      generateText: async (input) => {
        mediaCalls.push(input.prompt ?? "");
        await gate.promise;
        input.signal?.throwIfAborted();
        if (outcome === "failed")
          throw new AiProviderError({
            code: "PROVIDER_ERROR",
            provider: "fixture",
            message: "Scripted provider failure",
            retriable: false,
          });
        return {
          text: "Generated display",
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
      generateObject: async <T>() => ({
        object: {} as T,
        finishReason: "stop",
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    },
    llmAdapter: {
      generate: async () => {
        if (options.failOperation && !operationRequested) {
          operationRequested = true;
          return {
            content: null,
            toolCalls: [
              { id: "purchase-call", name: "purchase", arguments: "{}" },
            ],
            finishReason: "tool_calls",
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        const index = ++calls;
        return submittedOutput(
          {
            segments: [
              { kind: "narration", text: `Public library story ${index}.` },
            ],
            cues: { scene: "Library", mood: "Tense", present: ["Mira"] },
            yield: options.yields?.[index - 1] ?? "user",
          },
          { inputTokens: 1, outputTokens: 1 },
        );
      },
    },
  });
  const sessionId = await createBrowserFixtureSession(
    boot,
    { id: "presentation-world", name: "Presentation world" },
    [
      "story-probe",
      "scene-stage",
      "soundtrack",
      "presentation-probe",
      ...(options.failOperation ? ["purchase-probe"] : []),
    ],
    options.autoAdvanceLimit ?? 0,
  );
  const at = new Date().toISOString();
  const seed = async (
    pluginId: string,
    namespace: string,
    key: string,
    value: unknown,
  ) =>
    store.setPluginData({
      id: crypto.randomUUID(),
      sessionId,
      pluginId,
      namespace,
      key,
      value,
      createdAt: at,
      updatedAt: at,
    });
  await store.upsertCharacter({
    id: "mira",
    sessionId,
    name: "Mira",
    type: "npc",
    fields: {},
    version: 1,
    createdAt: at,
    updatedAt: at,
  });
  const backdrop = await mediaStore.put(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    ),
    "image/png",
  );
  await mediaStore.recordOwnership(backdrop.id, sessionId, "scene-stage");
  await mediaStore.addRef(backdrop.id, sessionId, "scene-stage");
  const wave = Buffer.alloc(44 + 1600);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(1600, 40);
  const music = await mediaStore.put(wave, "audio/wav");
  await mediaStore.recordOwnership(music.id, sessionId, "soundtrack");
  await mediaStore.addRef(music.id, sessionId, "soundtrack");
  await seed("scene-stage", "scenes", "scene-registry", {
    schemaVersion: 1,
    registryId: "fixture",
    scenes: [
      { sceneId: "library", name: "Library", day: backdrop, night: null },
    ],
  });
  await seed("soundtrack", "tracks", "music-registry", {
    schemaVersion: 1,
    registryId: "music-registry",
    tracks: [
      {
        id: "library",
        title: "Library tension",
        file: "library.wav",
        moods: ["Tense"],
      },
    ],
  });
  await seed("soundtrack", "assets", "library.wav", { ref: music });

  return {
    app: boot.app,
    sessionId,
    store,
    calls: () => calls,
    mediaCalls,
    backdrop,
    music,
    jobs: () => listRuntimeJobs(store, { sessionId }),
    release() {
      gate.resolve();
    },
    async close() {
      gate.resolve();
      await closeTestApi(boot);
      await store.close();
      await rm(root, { recursive: true, force: true });
      restoreEnv();
    },
  };
}

/** An isolated HTTP host for the real browser's session and streaming requests. */
export async function startPresentationBrowserHost(
  outcome: "updated" | "exhausted" | "failed" = "updated",
  options: Parameters<typeof createPresentationBrowserFixture>[1] = {},
) {
  return serveBrowserFixture(
    await createPresentationBrowserFixture(outcome, options),
  );
}
