import { submittedOutput } from "../helpers/output-submission.js";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  WORLD_LOCALIZED_TEXT_KEY,
  resolveI18nText,
  type SessionSnapshot,
  type World,
} from "@covel/shared";
import { createMemoryStore } from "@covel/store/memory";
import {
  bootstrapApi,
  type ApiBootstrapResult,
} from "../../src/routes/api/bootstrap.js";
import { savePublication } from "../../src/world-data/v2-publisher.js";
import { loadWorldForPublication } from "../../src/world-seed-loader.js";
import { closeTestApi } from "../helpers/close-api.js";

const WORLD_ID = "fallback-world";
const SOURCE_LORE = "The harbor beacon has guarded the shore for 43 years.";
const SECRET = {
  file: "SECRET_FILE_SENTINEL",
  key: "SECRET_KEY_SENTINEL",
  text: "SECRET_TEXT_SENTINEL",
};
const CHARACTERS = [
  {
    id: "keeper",
    name: "Mara",
    type: "npc",
    description: "The harbor keeper.",
    fields: { resolve: 29 },
    blueprint: { voice: "Short sentences, evidence first.", patience: 6 },
  },
  { id: "clerk", name: "Rook", type: "npc", description: "The clerk." },
] as const;
const CHAPTERS = [
  {
    id: "chapter-a",
    text: "Source first chapter.",
    count: 31,
    sections: [
      { label: "west", text: "Source western quay.", count: 3 },
      { label: "east", text: "Source eastern quay.", count: 7 },
    ],
  },
  {
    id: "chapter-b",
    text: "Source second chapter.",
    count: 47,
    sections: [
      { label: "west", text: "Source western tower.", count: 11 },
      { label: "east", text: "Source eastern tower.", count: 13 },
    ],
  },
] as const;

/** Only the root and one nested source have Japanese overlays. */
async function writeFixture(root: string) {
  const pluginsDir = path.join(root, "plugins");
  const worldsDir = path.join(root, "worlds");
  const worldRoot = path.join(worldsDir, WORLD_ID);
  const write = async (file: string, value: unknown) => {
    const absolute = path.join(root, file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(
      absolute,
      typeof value === "string" ? value : JSON.stringify(value),
    );
  };
  // Exercise the real dimension authority, including its /view extension.
  await cp(
    path.resolve(import.meta.dirname, "../../../../plugins/world-init"),
    path.join(pluginsDir, "world-init"),
    { recursive: true },
  );
  await write("plugins/probe/schemas/notes.json", {
    type: "object",
    required: ["id", "text", "count"],
    properties: {
      id: { type: "string" },
      text: { type: "string" },
      count: { type: "integer" },
      sections: {
        type: "array",
        items: {
          type: "object",
          required: ["label", "text", "count"],
          properties: {
            label: { type: "string" },
            text: { type: "string" },
            count: { type: "integer" },
          },
        },
      },
    },
  });
  await write("plugins/probe/schemas/profiles.json", {
    type: "object",
    required: ["voice", "patience"],
    properties: {
      voice: { type: "string" },
      patience: { type: "integer" },
    },
    additionalProperties: false,
  });
  await write(
    "plugins/probe/PLUGIN.md",
    `---\n${JSON.stringify({
      id: "probe",
      version: "0.1.0",
      description: "Locale fallback receiver",
      contracts: {
        "probe.notes@1": { schema: "./schemas/notes.json" },
        "probe.profiles@1": { schema: "./schemas/profiles.json" },
      },
      contributes: {
        data: {
          notes: {
            accepts: ["probe.notes@1"],
            schema: "./schemas/notes.json",
            authoring: {
              title: "Harbor notes",
              translatablePaths: ["text", "sections[].text"],
            },
          },
          secrets: {
            accepts: ["probe.secrets@1"],
            visibility: "hidden",
            schema: "./schemas/notes.json",
          },
          profiles: {
            accepts: ["probe.profiles@1"],
            schema: "./schemas/profiles.json",
            authoring: {
              title: "Character notes",
            },
          },
        },
      },
    })}\n---\n`,
  );
  await write(
    "plugins/story/PLUGIN.md",
    "---\nid: story\ndescription: Story\nruntime:\n  schedule: { stage: narrative }\n  io:\n    visibility: story\n    output: { contract: narrative-engine@2 }\n---\nTell the story using this lore: {{ world.lore }}\n",
  );
  const worldPath = `worlds/${WORLD_ID}`;
  await write(`${worldPath}/world.yaml`, {
    id: WORLD_ID,
    name: "Source harbor",
    summary: "Source harbor summary.",
    defaultLocale: "en-US",
    pluginPitch: { label: "Harbor watch", description: "Keep the beacon lit." },

    characterSchema: {
      types: ["npc"],
      attributes: [
        { id: "resolve", name: "Resolve", type: "number", category: "stats" },
      ],
    },
  });
  await write(`${worldPath}/locales/ja-JP/world.yaml`, { name: "港の世界" });
  await write(`${worldPath}/WORLD.md`, SOURCE_LORE);
  const { blueprint, ...keeper } = CHARACTERS[0];
  const row = (contract: string, key: string, value: unknown) => ({
    contract,
    key,
    value,
  });
  await write(`${worldPath}/content/public.json`, [
    row("world.dimensions@1", "signal", {
      name: "Signal",
      description: "The beacon signal.",
      schema: { type: "string", "x-i18n": true },
      initialValue: "The lamp holds.",
    }),
    row("world.dimensions@1", "alarm", {
      name: "Alarm",
      schema: { type: "integer" },
      initialValue: 17,
    }),
    ...[keeper, CHARACTERS[1]].map((ch, order) => ({
      ...row("world.characters@1", ch.id, ch),
      order,
    })),
    row("probe.profiles@1", "keeper", blueprint),
    row("world.lorebook@1", "harbor-rule", {
      content: "Source harbor rule.",
      strategy: "constant",
    }),
    row("probe.notes@1", "ordinary", { text: "Source fact.", count: 23 }),
    ...CHAPTERS.map((ch) => row("probe.notes@1", ch.id, ch)),
  ]);
  await write(`${worldPath}/locales/ja-JP/content/chapters.json`, [
    row("probe.notes@1", "chapter-b", { sections: [{}, { text: "東の塔。" }] }),
    row("probe.notes@1", "chapter-a", {
      sections: [{ text: "西の波止場。" }, { text: "東の波止場。" }],
    }),
  ]);
  await write(`${worldPath}/hidden/${SECRET.file}.json`, [
    row("probe.secrets@1", SECRET.key, { text: SECRET.text, count: 71 }),
  ]);
  return { pluginsDir, worldsDir, worldRoot };
}

describe("world locale fallback through the player API", () => {
  it.each([
    ["ja-JP", "ja-JP"],
    ["fr-FR", "en-US"],
  ])(
    "creates a %s session in edition %s without losing or exposing source data",
    async (requested, selected) => {
      const root = await mkdtemp(path.join(tmpdir(), "world-locale-api-"));
      const store = createMemoryStore();
      let boot: ApiBootstrapResult | undefined;
      try {
        const fixture = await writeFixture(root);
        const modelPrompts: string[] = [];
        boot = await bootstrapApi({
          pluginsDir: fixture.pluginsDir,
          worldsDirs: [fixture.worldsDir],
          covelHome: root,
          store,
          storeBackend: "memory",
          llmAdapter: {
            generate: async (request) => {
              modelPrompts.push(JSON.stringify(request.messages));
              return submittedOutput(
                {
                  narrativeOutput: "The beacon shines.",
                  segments: [{ kind: "narration", text: "The beacon shines." }],
                  cues: { present: [] },
                },
                { inputTokens: 1, outputTokens: 1 },
              );
            },
          },
        });
        await savePublication(
          store,
          await loadWorldForPublication(fixture.worldRoot, {
            registry: boot.registry,
          }),
        );
        const app = boot.app;
        const post = (url: string, body: unknown) =>
          app.request(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        const publicText = async (response: Response, status = 200) => {
          const text = await response.text();
          expect(response.status, text).toBe(status);
          for (const sentinel of Object.values(SECRET))
            expect(text).not.toContain(sentinel);
          return text;
        };
        const publicJson = async (response: Response, status = 200) =>
          JSON.parse(await publicText(response, status));

        const publicWorld = (await publicJson(
          await app.request(`/api/worlds/${WORLD_ID}`),
        )) as World;
        expect(publicWorld.description).toBe("Source harbor summary.");
        expect(publicWorld.metadata?.pluginPitch).toEqual({
          label: "Harbor watch",
          description: "Keep the beacon lit.",
        });
        expect(publicWorld.metadata?.[WORLD_LOCALIZED_TEXT_KEY]).toMatchObject({
          name: { "ja-JP": "港の世界" },
          lore: { "ja-JP": SOURCE_LORE },
        });
        await publicJson(await app.request("/api/worlds"));
        await publicJson(
          await app.request(`/api/worlds/${WORLD_ID}/plugin-plan`),
        );
        const preflight = await publicJson(
          await post(`/api/worlds/${WORLD_ID}/world-data/preflight`, {
            plugins: ["story"],
            locale: requested,
          }),
        );
        expect(preflight.diagnostics).toEqual([]);

        const created = await publicJson(
          await post("/api/sessions", {
            id: "fallback-session",
            worldId: WORLD_ID,
            plugins: ["story"],
            locale: requested,
          }),
          201,
        );
        expect(created.locale).toBe(selected);
        if (requested === selected)
          expect(created).not.toHaveProperty("requestedLocale");
        else expect(created.requestedLocale).toBe(requested);
        expect(created.worldDataNotices ?? []).toEqual([]);
        expect(created.activePlugins).toEqual(
          expect.arrayContaining(["story", "probe", "world-init"]),
        );
        expect((await store.getSession("fallback-session"))?.locale).toBe(
          selected,
        );

        const notes = await boot.store.listPluginData(
          "fallback-session",
          "probe",
          "notes",
        );
        const localizedChapters =
          selected === "ja-JP"
            ? [
                {
                  ...CHAPTERS[0],
                  sections: [
                    { label: "west", text: "西の波止場。", count: 3 },
                    { label: "east", text: "東の波止場。", count: 7 },
                  ],
                },
                {
                  ...CHAPTERS[1],
                  sections: [
                    { label: "west", text: "Source western tower.", count: 11 },
                    { label: "east", text: "東の塔。", count: 13 },
                  ],
                },
              ]
            : CHAPTERS;
        expect(
          notes
            .map(({ key, value }) => ({ key, value }))
            .sort((a, b) => a.key.localeCompare(b.key)),
        ).toEqual([
          ...localizedChapters.map((value) => ({ key: value.id, value })),
          {
            key: "ordinary",
            value: { id: "ordinary", text: "Source fact.", count: 23 },
          },
        ]);
        expect(
          await boot.store.listPluginData(
            "fallback-session",
            "probe",
            "_hidden.secrets",
          ),
        ).toMatchObject([
          {
            key: SECRET.key,
            value: { id: SECRET.key, text: SECRET.text, count: 71 },
          },
        ]);
        expect(
          await boot.store.listPluginData(
            "fallback-session",
            "probe",
            "profiles",
          ),
        ).toMatchObject([{ key: "keeper", value: CHARACTERS[0].blueprint }]);
        expect(
          await store.listSessionLorebookEntries("fallback-session"),
        ).toMatchObject([{ content: "Source harbor rule." }]);
        expect(
          (await store.getSessionWorldBinding("fallback-session"))
            ?.receiverBindings,
        ).toHaveLength(3);
        expect(await store.listPluginData("fallback-session", "probe")).toEqual(
          [],
        );
        const opening = await post("/api/actions", {
          requestId: crypto.randomUUID(),
          sessionId: "fallback-session",
          type: "start_session",
          payload: {},
        });
        await publicText(opening);
        expect(modelPrompts.length).toBeGreaterThan(0);
        expect(modelPrompts.join("\n")).toContain(SOURCE_LORE);
        expect(
          (await store.listTurnResults("fallback-session")).at(-1)
            ?.commitStatus,
        ).toBe("committed");

        const view = (await publicJson(
          await app.request("/api/sessions/fallback-session/view"),
        )) as SessionSnapshot;
        expect(view.session.locale).toBe(selected);
        expect(view.dimensions.alarm).toMatchObject({ value: 17 });
        expect(view.dimensions.signal).toMatchObject({
          value: "The lamp holds.",
        });
        expect(resolveI18nText(view.dimensions.signal?.name, selected)).toBe(
          "Signal",
        );
        expect(view.characters).toMatchObject([
          {
            id: "keeper",
            name: "Mara",
            description: "The harbor keeper.",
            fields: { resolve: 29 },
          },
          { id: "clerk", name: "Rook", description: "The clerk." },
        ]);
        for (const suffix of [
          "",
          "/state",
          "/plugin-data",
          "/plugin-data/probe",
          "/plugin-data/probe/_index",
          "/lorebook",
        ]) {
          await publicJson(
            await app.request(`/api/sessions/fallback-session${suffix}`),
          );
        }
        const publicNotes = await publicJson(
          await app.request(
            "/api/sessions/fallback-session/plugin-data/probe/notes",
          ),
        );
        expect(publicNotes.items).toHaveLength(3);
        await publicJson(
          await app.request(
            `/api/sessions/fallback-session/plugin-data/probe/_hidden.secrets/${SECRET.key}`,
          ),
          404,
        );

        // Make the hidden-source notice nonempty and inspect its real projection.
        const excluded = await publicJson(
          await post("/api/sessions", {
            id: "excluded-session",
            worldId: WORLD_ID,
            plugins: ["story"],
            excludedPlugins: ["probe"],
            locale: requested,
          }),
          201,
        );
        expect(excluded.worldDataNotices).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: "receiver-excluded" }),
          ]),
        );
        expect(excluded.worldDataNotices).toHaveLength(3);
        expect(excluded.worldDataNotices).toContainEqual({
          code: "receiver-excluded",
          level: "warning",
          message: expect.any(String),
        });
        expect(JSON.stringify(excluded.worldDataNotices)).not.toContain(
          "hidden-facts",
        );
        expect(
          await boot.store.listPluginData(
            "excluded-session",
            "probe",
            "_hidden.secrets",
          ),
        ).toEqual([]);
      } finally {
        await closeTestApi(boot);
        await store.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
