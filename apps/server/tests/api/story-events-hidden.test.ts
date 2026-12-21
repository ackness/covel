import {
  buildPublication,
  savePublication,
} from "../../src/world-data/v2-publisher.js";
import {
  submittedOutput,
  completedBusinessOutput,
} from "../helpers/output-submission.js";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DIMENSION_DATA_NAMESPACE,
  dimensionRecordSchema,
  type LLMMessage,
} from "@covel/shared";
import type {
  LLMAdapter,
  LLMResponse,
  LLMToolDefinition,
} from "@covel/runtime";
import { createMemoryStore } from "@covel/store/memory";
import { bootstrapApi } from "../../src/routes/api/bootstrap.js";
import { loadWorldForPublication } from "../../src/world-seed-loader.js";
import { closeTestApi } from "../helpers/close-api.js";

const SECRET = "SECRET-PAYLOAD-7f3";
const PLANNED_SECRET = "PLANNED-PAYLOAD-2c9";

/** Records every prompt so the test can prove where the hidden payload went. */
class RecordingLLM implements LLMAdapter {
  readonly calls: {
    readonly tools: readonly string[];
    readonly text: string;
  }[] = [];

  async generate(params: {
    readonly messages: readonly LLMMessage[];
    readonly tools?: readonly LLMToolDefinition[];
  }): Promise<LLMResponse> {
    const tools = (params.tools ?? []).map((tool) => tool.name);
    const text = params.messages
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content),
      )
      .join("\n");
    this.calls.push({ tools, text });
    for (const name of [
      "submit-world-facts",
      "advance-world-time",
      "plan-story-events",
      "generate-guide",
      "update-dimensions",
      "sync-characters",
    ]) {
      const output = completedBusinessOutput(params.messages, name);
      if (output) return submittedOutput({});
    }
    const usage = { inputTokens: 10, outputTokens: 10 };
    if (/concealed narrative condition judge/.test(text)) {
      const match = /"key":\s*"([^"]+)"/.exec(text);
      return submittedOutput({
        verdicts: match
          ? [
              {
                key: match[1],
                met: true,
                confidence: "high",
                evidence: "Confirmed from turn evidence.",
              },
            ]
          : [],
        matchedOptionId: null,
      });
    }
    if (/memory manager|记忆管理器/.test(text))
      return { content: "{}", toolCalls: [], finishReason: "stop", usage };
    if (tools.includes("advance-world-time"))
      return {
        content: null,
        toolCalls: [
          {
            id: `time-${this.calls.length}`,
            name: "advance-world-time",
            arguments: JSON.stringify({
              amount: 0,
              unit: "phase",
              reason: "Brief.",
            }),
          },
        ],
        finishReason: "tool_calls",
        usage,
      };
    if (tools.includes("plan-story-events"))
      return {
        content: null,
        toolCalls: [
          {
            id: `plan-${this.calls.length}`,
            name: "plan-story-events",
            arguments: JSON.stringify({
              events: [
                {
                  id: "keeper-returns",
                  title: "The Keeper Returns",
                  all: [{ dimension: "location", equals: "lighthouse" }],
                  payload: `${PLANNED_SECRET} The keeper's lamp is lit again.`,
                  priority: 5,
                },
              ],
              reason: "The keeper was mentioned and never found.",
            }),
          },
        ],
        finishReason: "tool_calls",
        usage,
      };
    if (tools.includes("sync-characters"))
      return {
        content: null,
        toolCalls: [
          {
            id: `tracker-${this.calls.length}`,
            name: "sync-characters",
            arguments: JSON.stringify({ creates: [], updates: [] }),
          },
        ],
        finishReason: "tool_calls",
        usage,
      };
    return submittedOutput({
      segments: [
        {
          kind: "narration",
          text: "The fog rolls over the pier while you wait.",
        },
      ],
    });
  }
}

async function makeWorld(): Promise<{ worldsDir: string; worldDir: string }> {
  const worldsDir = await mkdtemp(path.join(tmpdir(), "covel-hidden-worlds-"));
  const worldDir = path.join(worldsDir, "hidden-demo");
  await mkdir(path.join(worldDir, "hidden"), { recursive: true });
  await mkdir(path.join(worldDir, "content"));
  await writeFile(
    path.join(worldDir, "world.yaml"),
    `id: hidden-demo
name: Hidden Demo
summary: A harbor with a secret.
defaultLocale: en-US

`,
  );
  await writeFile(
    path.join(worldDir, "content/dimensions.yaml"),
    `- contract: world.dimensions@1
  key: location
  value:
    name: Location
    schema: { type: string, enum: [harbor, lighthouse] }
    initialValue: harbor
`,
  );
  await writeFile(
    path.join(worldDir, "WORLD.md"),
    "# Hidden Demo\n\nA foggy harbor.\n",
  );
  await writeFile(
    path.join(worldDir, "content/time.yaml"),
    `- contract: world.time-definition@1
  key: world
  value:
    definition:
      kind: phases
      name: Watches
      cycleLabel: Day
      phases: [Dawn, Day, Dusk, Night]
      initial: { cycle: 1, phase: 3 }
      evolution:
        mode: forward
        defaultStep: 1
        maxStep: 4
        prompt: Count watches.
`,
  );
  await writeFile(
    path.join(worldDir, "hidden/events.yaml"),
    `- contract: story.events@1
  key: lighthouse-charge
  value:
    title: The Lighthouse Charge
    when:
      all:
        - time: phase
          equals: 3
        - dimension: location
          equals: lighthouse
    payload: ${SECRET} The old keeper hands you a sleeping child.
`,
  );
  return { worldsDir, worldDir };
}

describe("hidden world data and story events", () => {
  let boot: Awaited<ReturnType<typeof bootstrapApi>>;
  const llm = new RecordingLLM();
  const sessionId = "hidden-demo-session";
  let requestIndex = 0;

  beforeAll(async () => {
    const { worldsDir, worldDir } = await makeWorld();
    boot = await bootstrapApi({
      pluginsDir: path.resolve(import.meta.dirname, "../../../../plugins"),
      worldsDirs: [worldsDir],
      llmAdapter: llm,
      canRunRuntimeJobWithServerServices: () => true,
      pluginGateway: {
        async generateText(input) {
          const result = await llm.generate({
            messages: [
              { role: "system", content: input.system ?? "" },
              { role: "user", content: input.prompt ?? "" },
            ],
          });
          return {
            text: result.content ?? "",
            finishReason: "stop",
            usage: result.usage,
          };
        },
      } as import("@covel/shared/plugin-runtime").PluginRuntimeGateway,
      store: createMemoryStore(),
      storeBackend: "memory",
    });
    await savePublication(
      boot.store,
      await loadWorldForPublication(worldDir, { registry: boot.registry }),
    );
  });

  afterAll(async () => {
    await closeTestApi(boot);
  });

  beforeEach(() => {
    llm.calls.length = 0;
  });

  async function createPlayingSession(
    id: string,
    plugins: readonly string[],
  ): Promise<readonly string[]> {
    const created = await boot.app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        worldId: "hidden-demo",
        locale: "en-US",
        plugins,
      }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const activePlugins = (await created.json()).activePlugins as string[];

    const now = new Date().toISOString();
    await boot.store.upsertCharacter({
      id: `player-${id}`,
      sessionId: id,
      name: "Ren",
      type: "player",
      description: "A courier.",
      fields: {},
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    await boot.store.updateSession(id, {
      phase: "playing",
      completedPlayerTurns: 0,
      setupRuntimes: Object.fromEntries(
        boot.registry
          .getActiveRuntimes(id)
          .filter((runtime) => runtime.stage === "setup")
          .map((runtime) => [
            runtime.name,
            {
              state: "done" as const,
              resolution: "completed" as const,
              generation: 1,
              attempts: 1,
              completedAt: now,
              pluginVersion: runtime.version ?? "0.0.0",
            },
          ]),
      ),
      updatedAt: now,
    });
    return activePlugins;
  }

  async function sendTurn(
    id: string,
    content: string,
    settings?: Record<string, Record<string, unknown>>,
  ): Promise<void> {
    requestIndex += 1;
    const res = await boot.app.request("/api/actions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(settings
          ? {
              "X-Plugin-User-Settings": Buffer.from(
                JSON.stringify(settings),
              ).toString("base64"),
            }
          : {}),
      },
      body: JSON.stringify({
        requestId: `hidden-${requestIndex}`,
        type: "submit_actions",
        sessionId: id,
        payload: { actions: [{ kind: "say", text: content }] },
      }),
    });
    expect(res.status).toBe(200);
    await res.text();
  }

  /** Move to the lighthouse as the dimension tracker would. */
  async function moveToLighthouse(id: string): Promise<void> {
    const row = await boot.store.getPluginData(
      id,
      "world-init",
      DIMENSION_DATA_NAMESPACE,
      "location",
    );
    const record = dimensionRecordSchema.parse(row!.value);
    await boot.store.setPluginData({
      ...row!,
      value: { ...record, value: "lighthouse", version: record.version + 1 },
      updatedAt: new Date().toISOString(),
    });
  }

  async function publicSurfaces(
    id: string,
    routes = [
      `/api/sessions/${id}/plugin-data/story-events`,
      `/api/sessions/${id}/state`,
      `/api/sessions/${id}/view`,
    ],
  ): Promise<string> {
    const bodies: string[] = [];
    for (const route of routes)
      bodies.push(await (await boot.app.request(route)).text());
    return bodies.join("\n");
  }

  it("keeps the payload out of prompts and public APIs until its turn, then gives it only to narration", async () => {
    expect(
      await createPlayingSession(sessionId, ["narrator", "story-events"]),
    ).toEqual(expect.arrayContaining(["story-events", "world-time"]));

    // Imported into the hidden bucket, invisible to every public surface.
    expect(
      (
        await boot.store.listPluginData(
          sessionId,
          "story-events",
          "_hidden.events",
        )
      ).map((row) => row.key),
    ).toEqual(["lighthouse-charge"]);
    expect(await publicSurfaces(sessionId)).not.toContain(SECRET);
    expect(
      (
        await boot.app.request(
          `/api/sessions/${sessionId}/plugin-data/story-events/_hidden.events/lighthouse-charge`,
        )
      ).status,
    ).toBe(404);

    // Turn 1: still at the harbor, so nothing is revealed anywhere.
    await sendTurn(sessionId, "I wait on the pier.");
    expect(llm.calls.some((call) => call.text.includes(SECRET))).toBe(false);
    expect(
      await boot.store.listPluginData(sessionId, "story-events", "revealed"),
    ).toEqual([]);

    await moveToLighthouse(sessionId);

    // Turn 2: the condition holds, so narration (and only narration) gets it.
    const before = llm.calls.length;
    await sendTurn(sessionId, "I climb to the lighthouse.");
    const turnCalls = llm.calls.slice(before);
    const withSecret = turnCalls.filter((call) => call.text.includes(SECRET));
    expect(withSecret).toHaveLength(1);
    expect(withSecret[0]!.tools).not.toContain("advance-world-time");
    expect(withSecret[0]!.tools).not.toContain("sync-characters");
    // The planner is off unless the world or player turns it on.
    expect(
      llm.calls.some((call) => call.tools.includes("plan-story-events")),
    ).toBe(false);

    const revealed = await boot.store.listPluginData(
      sessionId,
      "story-events",
      "revealed",
    );
    expect(revealed.map((item) => item.key)).toEqual(["lighthouse-charge"]);
    expect(JSON.stringify(revealed)).not.toContain(SECRET);
    // After the reveal the brief is part of this turn's narration input (and
    // so its execution detail), but stored plugin data stays payload-free.
    expect(
      await publicSurfaces(sessionId, [
        `/api/sessions/${sessionId}/plugin-data/story-events`,
        `/api/sessions/${sessionId}/state`,
      ]),
    ).not.toContain(SECRET);

    // The session binding supplies definitions for a fork, never snapshot rows.
    const created = await boot.app.request(
      `/api/sessions/${sessionId}/snapshots`,
      { method: "POST" },
    );
    const createdText = await created.text();
    expect(created.status, createdText).toBe(201);
    expect(createdText).not.toContain(SECRET);
    const { id: snapshotId } = JSON.parse(createdText) as { id: string };
    const stored = await boot.store.getSnapshot(snapshotId);
    expect(JSON.stringify(stored?.payload.pluginData)).not.toContain(SECRET);
    expect(stored?.payload.worldBinding).toEqual(
      await boot.store.getSessionWorldBinding(sessionId),
    );
    expect(stored?.payload.seedCompletions).toContainEqual(
      expect.objectContaining({
        contract: "world.dimensions@1",
        namespace: "dimensions",
      }),
    );
    expect(
      await publicSurfaces(sessionId, [
        `/api/sessions/${sessionId}/snapshots/${snapshotId}`,
      ]),
    ).not.toContain(SECRET);
  }, 30_000);

  it("stores events planned during play as hidden data and reveals them later", async () => {
    const id = "hidden-demo-planned";
    expect(
      await createPlayingSession(id, ["narrator", "story-events"]),
    ).toEqual(expect.arrayContaining(["story-events"]));
    const planner = { "story-events": { planner: true } };

    const plannedRows = () =>
      boot.store.listPluginData(id, "story-events", "_hidden.planned");
    // The planner runs every few turns; stay at the harbor until it has.
    for (let turn = 1; turn <= 4 && !(await plannedRows()).length; turn += 1)
      await sendTurn(
        id,
        "I ask the dockhands about the missing keeper.",
        planner,
      );
    const planned = await plannedRows();
    // The planner knows the world it is planning for.
    const plannerPrompt = llm.calls.find((call) =>
      call.tools.includes("plan-story-events"),
    )!.text;
    expect(plannerPrompt).toContain("Hidden Demo");
    expect(plannerPrompt).toContain("A harbor with a secret.");
    expect(plannerPrompt).toContain("Ren");
    expect(planned.map((row) => row.key)).toEqual(["keeper-returns"]);
    expect(planned[0]!.value).toMatchObject({
      once: true,
      origin: { pluginId: "story-events", runtimeId: "story-events/plot" },
    });

    // Only the planner itself has handled the planned payload so far.
    const narrationCalls = (calls: typeof llm.calls) =>
      calls.filter((call) => !call.tools.includes("plan-story-events"));
    expect(
      narrationCalls(llm.calls).some((call) =>
        call.text.includes(PLANNED_SECRET),
      ),
    ).toBe(false);
    // The planner's own prompts, tool calls, and output are concealed from
    // traces, the session view, and execution history.
    expect(
      await publicSurfaces(id, [
        `/api/sessions/${id}/plugin-data/story-events`,
        `/api/sessions/${id}/state`,
        `/api/sessions/${id}/view`,
        `/api/sessions/${id}/turns`,
        `/api/traces/${id}`,
      ]),
    ).not.toContain(PLANNED_SECRET);

    await moveToLighthouse(id);
    const before = llm.calls.length;
    await sendTurn(id, "I climb to the lighthouse.");
    const withSecret = narrationCalls(llm.calls.slice(before)).filter((call) =>
      call.text.includes(PLANNED_SECRET),
    );
    expect(withSecret).toHaveLength(1);
    expect(withSecret[0]!.tools).not.toContain("advance-world-time");
    expect(withSecret[0]!.tools).not.toContain("sync-characters");
    expect(
      (await boot.store.listPluginData(id, "story-events", "revealed")).map(
        (row) => row.key,
      ),
    ).toEqual(["keeper-returns"]);
  }, 60_000);

  it("judges semantic conditions concealed, unlocks hidden options in stage.choices@1, and settles hidden item & lorebook rewards only on selection", async () => {
    const id = "hidden-demo-semantic";
    const OPTION_SECRET = "OPTION-SECRET-PAYLOAD-9a1";
    const LORE_SECRET = "LORE-SECRET-CONTENT-4e2";
    const ITEM_SECRET = "Keeper Brass Key";
    const CONDITION_TEXT =
      "The player presses the harbor watchman about the missing brass key.";
    const OPTION_TEXT =
      "Slide the salt-stained receipt across the lantern table.";

    const prior = (await boot.store.listWorldRevisions("hidden-demo"))[0]!;
    const publication = await buildPublication(
      {
        ...prior,
        hiddenContent: {
          ...prior.hiddenContent,
          records: [
            ...prior.hiddenContent.records,
            {
              contract: "story.events@1",
              key: "watchman-backroom",
              visibility: "hidden",
              value: {
                id: "watchman-backroom",
                title: "The Watchman's Drawer",
                when: {
                  all: [
                    { dimension: "location", equals: "lighthouse" },
                    {
                      judge: CONDITION_TEXT,
                      id: "presses-watchman",
                    },
                  ],
                },
                options: [
                  {
                    id: "slide-receipt",
                    label: "Hidden Action",
                    text: OPTION_TEXT,
                    hint: "He lowered his guard.",
                    payload: `${OPTION_SECRET} The watchman unlocks the iron box.`,
                    rewards: [
                      {
                        id: "brass-key",
                        kind: "item",
                        title: ITEM_SECRET,
                        item: ITEM_SECRET,
                        quantity: 1,
                        description: "Opens the lighthouse cistern.",
                        tags: ["clue"],
                      },
                      {
                        id: "cistern-lore",
                        kind: "lorebook",
                        title: "Cistern Ledger Note",
                        entryId: "hidden-cistern-note",
                        strategy: "selective",
                        keys: ["cistern", "receipt"],
                        content: `${LORE_SECRET} The receipt predates the seal by three days.`,
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
      boot.registry,
    );
    await savePublication(boot.store, publication);
    expect(
      await createPlayingSession(id, ["narrator", "story-events", "inventory"]),
    ).toEqual(expect.arrayContaining(["story-events", "inventory"]));

    // Turn 1: still at harbor -> deterministic gate short-circuits, judge NOT called, nothing leaked.
    const callsBeforeT1 = llm.calls.length;
    await sendTurn(id, "I watch the gulls from the pier.");
    const t1Calls = llm.calls.slice(callsBeforeT1);
    expect(
      t1Calls.some((call) =>
        call.text.includes("concealed narrative condition judge"),
      ),
    ).toBe(false);
    expect(await publicSurfaces(id)).not.toContain(OPTION_SECRET);
    expect(await publicSurfaces(id)).not.toContain(LORE_SECRET);
    expect(await publicSurfaces(id)).not.toContain(OPTION_TEXT);
    expect(await publicSurfaces(id)).not.toContain(ITEM_SECRET);

    // Move to lighthouse -> Turn 2: deterministic gate passes -> concealed judge runs in audit.
    await moveToLighthouse(id);
    const callsBeforeT2 = llm.calls.length;
    await sendTurn(id, "I press the watchman about the missing brass key.");
    const t2Calls = llm.calls.slice(callsBeforeT2);
    const judgeCalls = t2Calls.filter((call) =>
      call.text.includes("concealed narrative condition judge"),
    );
    expect(judgeCalls).toHaveLength(1);
    // Judge sees ONLY the condition question, NEVER hidden payload/options/rewards.
    expect(judgeCalls[0]!.text).toContain(CONDITION_TEXT);
    expect(judgeCalls[0]!.text).not.toContain(OPTION_SECRET);
    expect(judgeCalls[0]!.text).not.toContain(LORE_SECRET);
    expect(judgeCalls[0]!.text).not.toContain(OPTION_TEXT);
    expect(judgeCalls[0]!.text).not.toContain(ITEM_SECRET);

    // Concealed judge prompt/condition stays out of traces, turns, view, and plugin-data API.
    const surfacesAfterT2 = await publicSurfaces(id, [
      `/api/sessions/${id}/plugin-data/story-events`,
      `/api/sessions/${id}/state`,
      `/api/sessions/${id}/view`,
      `/api/sessions/${id}/turns`,
      `/api/traces/${id}`,
    ]);
    expect(surfacesAfterT2).not.toContain(CONDITION_TEXT);
    expect(surfacesAfterT2).not.toContain(OPTION_SECRET);
    expect(surfacesAfterT2).not.toContain(LORE_SECRET);
    expect(surfacesAfterT2).not.toContain(ITEM_SECRET);

    // The unlocked option's PUBLIC text IS now projected into active_options and stage.choices@1.
    const activeOptions = await boot.store.listPluginData(
      id,
      "story-events",
      "active_options",
    );
    expect(activeOptions.map((row) => row.key)).toEqual(["slide-receipt"]);
    const slotRes = await boot.app.request(
      `/api/sessions/${id}/ui-slots?slot=stage.choices@1`,
    );
    expect(slotRes.status).toBe(200);
    const slotJson = (await slotRes.json()) as {
      items: Array<{
        slot: string;
        value: { choices: Array<{ id: string; text: string }> };
      }>;
    };
    const choicesSlot = slotJson.items.find(
      (entry) => entry.slot === "stage.choices@1",
    );
    expect(choicesSlot?.value.choices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "hidden:slide-receipt",
          text: OPTION_TEXT,
        }),
      ]),
    );

    // Turn 3: player chooses the unlocked hidden option -> narrator receives hidden payload
    // and both hidden rewards (inventory item + lorebook entry) commit atomically.
    const callsBeforeT3 = llm.calls.length;
    await sendTurn(id, OPTION_TEXT);
    const t3Calls = llm.calls.slice(callsBeforeT3);
    expect(t3Calls.some((call) => call.text.includes(OPTION_SECRET))).toBe(
      true,
    );

    // Option consumed; item added to inventory; secret lorebook entry upserted.
    expect(
      await boot.store.listPluginData(id, "story-events", "active_options"),
    ).toEqual([]);
    expect(
      (
        await boot.store.listPluginData(id, "story-events", "selected_options")
      ).map((row) => row.key),
    ).toEqual(["slide-receipt"]);
    const bagItems = await boot.store.listPluginData(id, "inventory", "items");
    expect(
      bagItems.some(
        (row) => (row.value as { name?: string })?.name === ITEM_SECRET,
      ),
    ).toBe(true);
    const loreEntries = await boot.store.listSessionLorebookEntries(id);
    expect(
      loreEntries.some(
        (entry) =>
          entry.id === "hidden-cistern-note" &&
          entry.content.includes(LORE_SECRET),
      ),
    ).toBe(true);
  }, 60_000);
});
