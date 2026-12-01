import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlotOverridesInput } from "@covel/ai-provider";
import { createPluginRuntimeGateway } from "@covel/runtime";
import { createMemoryStore } from "@covel/store/memory";
import type { AiStack } from "../../src/ai-setup.js";
import { createPerRequestLlmMiddleware } from "../../src/middleware/per-request-llm.js";
import { hasServerRuntimeJobCredentials } from "../../src/runtime-job-readiness.js";
import {
  bootstrapApi,
  type ApiBootstrapResult,
} from "../../src/routes/api/bootstrap.js";
import {
  createRuntimeJob,
  getRuntimeJob,
} from "../../src/routes/api/plugin-rpc/jobs.js";
import {
  sessionApprovalScope,
  sessionIncarnationIdentity,
} from "../../src/routes/api/session/session-guard.js";
import { closeTestApi } from "../helpers/close-api.js";

const pluginId = "pinned-model-job";
const sessionId = "pinned-model-session";
const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64");

interface GatewayCallOptions {
  readonly apiKeys?: Record<string, string>;
  readonly envApiKeys?: Record<string, string>;
  readonly slotOverrides?: SlotOverridesInput;
}

/** Resolves only what the request explicitly bound — no implicit default. */
function resolveBound(
  presetId: string | undefined,
  options: GatewayCallOptions | undefined,
) {
  const binding = presetId
    ? options?.slotOverrides?.slotBindings?.[presetId]
    : undefined;
  const ref = binding && "modelRef" in binding ? binding.modelRef : presetId;
  const preset = options?.slotOverrides?.customPresets?.find(
    (candidate) => candidate.id === ref,
  );
  if (!preset) throw new Error(`preset not found: ${String(presetId)}`);
  const provider = preset.provider ?? preset.source ?? "";
  return {
    presetId: preset.id,
    provider,
    model: preset.model,
    protocol: "openai-chat-v1",
    tag: "text",
    metadata: {},
    apiKey: options?.apiKeys?.[provider] ?? options?.envApiKeys?.[provider],
  };
}

describe("detached job readiness uses the source request's model configuration", () => {
  let root: string | undefined;
  let boot: ApiBootstrapResult | undefined;

  afterEach(async () => {
    await closeTestApi(boot);
    boot = undefined;
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it.each([
    {
      label:
        "runs with request credentials for a request-selected binding for the plugin's role",
      provider: "user-provider",
      slotConfig: {
        slotBindings: { default: { modelRef: "user-preset" } },
        customPresets: [
          { id: "user-preset", provider: "user-provider", model: "user-model" },
        ],
      },
      pluginLlmToml: undefined,
    },
    {
      // F-010: a plugin's own llm.toml used to register a provider, model and
      // baseUrl that received the player's request keys.
      label:
        "never sends the player's keys to an endpoint named in the plugin's llm.toml",
      provider: "plugin-provider",
      slotConfig: undefined,
      pluginLlmToml: `[plugin.default]\nprovider = "plugin-provider"\nmodel = "plugin-model"\nbaseUrl = "https://plugin.example/v1"\nprotocol = "openai-chat-v1"\n`,
    },
  ])("$label", async ({ provider, slotConfig, pluginLlmToml }) => {
    root = await mkdtemp(join(tmpdir(), "covel-request-model-"));
    const pluginDir = join(root, "plugins", pluginId);
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      join(pluginDir, "package.json"),
      JSON.stringify({ name: pluginId, version: "1.0.0", type: "module" }),
    );
    if (pluginLlmToml)
      await writeFile(join(pluginDir, "llm.toml"), pluginLlmToml);
    await writeFile(
      join(pluginDir, "PLUGIN.md"),
      `---
id: ${pluginId}
kind: plugin
description: Detached job that calls a model from its handler
version: 1.0.0
runtime:
  schedule:
    stage: post-turn
    trigger:
      type: auto
    detached: true
  function:
    handler: ./handler.js
  effects:
    writes:
      - plugin-data:self:results
---
`,
    );
    await writeFile(
      join(pluginDir, "handler.js"),
      `export default async (ctx) => {
          await ctx.gateway.generateText({ messages: [{ role: "user", content: "extract" }] });
          return { outcome: "success", value: {}, effects: { pluginData: [{ namespace: "results", key: "done", value: true }] } };
        };`,
    );

    const requestKey = `synthetic-${provider}-key`;
    const generateText = vi.fn(
      async (_input: unknown, _options?: GatewayCallOptions) => ({
        text: "ok",
        finishReason: "stop",
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    );
    const gateway = {
      resolveSlot: vi.fn(resolveBound),
      generateText,
      generateObject: vi.fn(),
    };
    const serverReady = vi.fn(({ model }: { model?: string }) =>
      hasServerRuntimeJobCredentials(gateway, model, {}),
    );
    const defaultLlmAdapter = { generate: vi.fn() };
    const defaultPluginGateway = createPluginRuntimeGateway(gateway);
    const store = createMemoryStore();
    boot = await bootstrapApi({
      pluginsDir: join(root, "plugins"),
      covelHome: join(root, "home"),
      worldsDirs: [],
      store,
      storeBackend: "memory",
      llmAdapter: defaultLlmAdapter,
      pluginGateway: defaultPluginGateway,
      canRunRuntimeJobWithServerServices: serverReady,
      perRequestMiddleware: [
        createPerRequestLlmMiddleware({
          ai: { gateway } as unknown as AiStack,
          envApiKeys: {},
          defaultLlmAdapter,
          defaultPluginGateway,
        }),
      ],
    });
    await boot.startupMaintenance;
    expect(boot.registry.get(pluginId)?.status).toBe("registered");

    const now = new Date().toISOString();
    await store.createSession({
      id: sessionId,
      status: "active",
      phase: "playing",
      locale: "en-US",
      completedPlayerTurns: 1,
      setupRuntimes: {},
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      activePlugins: [pluginId],
      metadata: {
        approvalScopeNonce: "approval",
        sessionIncarnationNonce: "incarnation",
      },
      createdAt: now,
      updatedAt: now,
    });
    const session = (await store.getSession(sessionId))!;
    const jobKey = { sessionId, pluginId, jobId: "pinned-job" };
    await createRuntimeJob(store, {
      ...jobKey,
      runtimeId: pluginId,
      maxQueueMs: 60_000,
      origin: { activation: "stage", sourceTurnId: "source-turn" },
      payload: {
        schemaVersion: 2,
        expectedSessionIncarnation: sessionIncarnationIdentity(session),
        expectedBranchEpoch: 0,
        expectedApprovalScope: sessionApprovalScope(session, pluginId),
        locale: "en-US",
        descriptor: {
          jobId: jobKey.jobId,
          pluginId,
          runtimeId: pluginId,
          pluginVersion: "1.0.0",
          sourceTurnId: "source-turn",
          sourceExecutionId: "source-execution",
          sourceExecutionStartedAt: now,
          turnDigest: {
            turnId: "source-turn",
            playerMessage: "",
            actions: [],
            lastPlayerInput: null,
            narrativeText: "",
            toolCallSummaries: [],
            runtimeResults: [],
          },
          upstreamResults: [],
        },
      },
    });

    // The request that owns the session hands its configuration to the job.
    const response = await boot.app.request(
      `/api/sessions/${sessionId}/plugins`,
      {
        headers: {
          "X-Provider-Keys": b64({ [provider]: requestKey }),
          ...(slotConfig ? { "X-Slot-Config": b64(slotConfig) } : {}),
        },
      },
    );
    expect(response.status).toBe(200);
    // The worker drains outside any request scope.
    boot.runtimeJobWorker.wake();

    if (pluginLlmToml) {
      // The plugin names no role the player bound, so neither the request's
      // services nor the server's can run it: the job waits in the queue.
      await vi.waitFor(() => expect(serverReady).toHaveBeenCalled());
      expect(generateText).not.toHaveBeenCalled();
      expect(JSON.stringify(gateway.resolveSlot.mock.calls)).not.toContain(
        "plugin.example",
      );
      expect(await getRuntimeJob(store, jobKey)).toMatchObject({
        status: "queued",
      });
      return;
    }
    await vi.waitFor(async () =>
      expect(await getRuntimeJob(store, jobKey)).toMatchObject({
        status: "succeeded",
      }),
    );
    expect(generateText).toHaveBeenCalledOnce();
    expect(generateText.mock.calls[0]?.[1]?.apiKeys?.[provider]).toBe(
      requestKey,
    );
    expect(
      (await store.getPluginData(sessionId, pluginId, "results", "done"))
        ?.value,
    ).toBe(true);
  });

  it("judges readiness by the function runtime's declared model slot", async () => {
    // Regression: a detached function runtime without a declared slot was
    // judged against the default preset, which ignores the request's slot
    // bindings — the job sat queued until its queue deadline.
    root = await mkdtemp(join(tmpdir(), "covel-request-model-"));
    const pluginDir = join(root, "plugins", pluginId);
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      join(pluginDir, "package.json"),
      JSON.stringify({ name: pluginId, version: "1.0.0", type: "module" }),
    );
    await writeFile(
      join(pluginDir, "PLUGIN.md"),
      `---
id: ${pluginId}
kind: plugin
description: Detached job calling a named slot from its handler
version: 1.0.0
runtime:
  schedule:
    stage: post-turn
    trigger:
      type: auto
    detached: true
  function:
    model: memory
    handler: ./handler.js
  effects:
    writes:
      - plugin-data:self:results
---
`,
    );
    await writeFile(
      join(pluginDir, "handler.js"),
      `export default async (ctx) => {
          await ctx.gateway.generateText({ presetId: "memory", messages: [{ role: "user", content: "extract" }] });
          return { outcome: "success", value: {}, effects: { pluginData: [{ namespace: "results", key: "done", value: true }] } };
        };`,
    );

    const slotConfig = {
      slotBindings: { memory: { modelRef: "user-preset" } },
      customPresets: [
        { id: "user-preset", provider: "user-provider", model: "user-model" },
      ],
    };
    const generateText = vi.fn(
      async (_input: unknown, _options?: GatewayCallOptions) => ({
        text: "ok",
        finishReason: "stop",
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    );
    const gateway = {
      resolveSlot: vi.fn(resolveBound),
      generateText,
      generateObject: vi.fn(),
    };
    const serverReady = vi.fn(({ model }: { model?: string }) =>
      hasServerRuntimeJobCredentials(gateway, model, {}),
    );
    const defaultLlmAdapter = { generate: vi.fn() };
    const defaultPluginGateway = createPluginRuntimeGateway(gateway);
    const store = createMemoryStore();
    boot = await bootstrapApi({
      pluginsDir: join(root, "plugins"),
      covelHome: join(root, "home"),
      worldsDirs: [],
      store,
      storeBackend: "memory",
      llmAdapter: defaultLlmAdapter,
      pluginGateway: defaultPluginGateway,
      canRunRuntimeJobWithServerServices: serverReady,
      perRequestMiddleware: [
        createPerRequestLlmMiddleware({
          ai: { gateway } as unknown as AiStack,
          envApiKeys: {},
          defaultLlmAdapter,
          defaultPluginGateway,
        }),
      ],
    });
    await boot.startupMaintenance;
    expect(boot.registry.get(pluginId)?.status).toBe("registered");

    const now = new Date().toISOString();
    await store.createSession({
      id: sessionId,
      status: "active",
      phase: "playing",
      locale: "en-US",
      completedPlayerTurns: 1,
      setupRuntimes: {},
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      activePlugins: [pluginId],
      metadata: {
        approvalScopeNonce: "approval",
        sessionIncarnationNonce: "incarnation",
      },
      createdAt: now,
      updatedAt: now,
    });
    const session = (await store.getSession(sessionId))!;
    const jobKey = { sessionId, pluginId, jobId: "slot-job" };
    await createRuntimeJob(store, {
      ...jobKey,
      runtimeId: pluginId,
      maxQueueMs: 60_000,
      origin: { activation: "stage", sourceTurnId: "source-turn" },
      payload: {
        schemaVersion: 2,
        expectedSessionIncarnation: sessionIncarnationIdentity(session),
        expectedBranchEpoch: 0,
        expectedApprovalScope: sessionApprovalScope(session, pluginId),
        locale: "en-US",
        descriptor: {
          jobId: jobKey.jobId,
          pluginId,
          runtimeId: pluginId,
          pluginVersion: "1.0.0",
          sourceTurnId: "source-turn",
          sourceExecutionId: "source-execution",
          sourceExecutionStartedAt: now,
          turnDigest: {
            turnId: "source-turn",
            playerMessage: "",
            actions: [],
            lastPlayerInput: null,
            narrativeText: "",
            toolCallSummaries: [],
            runtimeResults: [],
          },
          upstreamResults: [],
        },
      },
    });

    // The readiness check resolves the declared "memory" slot, not the
    // default preset; the request binds only that slot.
    const response = await boot.app.request(
      `/api/sessions/${sessionId}/plugins`,
      {
        headers: {
          "X-Provider-Keys": b64({ "user-provider": "synthetic-key" }),
          "X-Slot-Config": b64(slotConfig),
        },
      },
    );
    expect(response.status).toBe(200);
    boot.runtimeJobWorker.wake();

    await vi.waitFor(async () =>
      expect(await getRuntimeJob(store, jobKey)).toMatchObject({
        status: "succeeded",
      }),
    );
    expect(generateText).toHaveBeenCalledOnce();
    expect(generateText.mock.calls[0]?.[1]?.apiKeys?.["user-provider"]).toBe(
      "synthetic-key",
    );
  });
});
