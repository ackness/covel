import {
  submittedOutput,
  completedBusinessOutput,
} from "../helpers/output-submission.js";
import { closeTestApi } from "../helpers/close-api.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { Hono } from "hono";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  LLMAdapter,
  LLMResponse,
  LLMToolDefinition,
} from "@covel/runtime";
import { DIMENSION_SETTLEMENT_NAMESPACE, type LLMMessage } from "@covel/shared";
import { createMemoryStore, createMemoryMediaStore } from "@covel/store/memory";
import { listRuntimeJobs } from "../../src/routes/api/plugin-rpc/jobs.js";
import { bootstrapApi } from "../../src/routes/api/bootstrap.js";
import { loadSingleWorld } from "../../src/world-seed-loader.js";
import type { DataStore } from "@covel/store";

/** Runtime results recorded on the turn's execution artifact(s). */
async function turnRuntimeResults(
  store: Pick<DataStore, "listTurnResults">,
  sessionId: string,
  turnId: string,
): Promise<{ readonly runtimeId: string; readonly status: string }[]> {
  return (await store.listTurnResults(sessionId))
    .filter((row) => row.turnId === turnId)
    .flatMap(
      (row) =>
        row.runtimeResults as {
          readonly runtimeId: string;
          readonly status: string;
        }[],
    );
}

interface ActionEnvelope {
  readonly type: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly payload: Record<string, unknown>;
}

const HARUKA_OPEN_OBJECTIVES = (
  YAML.parse(
    readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../worlds/haruka-academy/content/quests.yaml",
      ),
      "utf8",
    ),
  ).map((row: { value: unknown }) => row.value) as Array<{
    name: string;
    status?: string;
    objectives?: Array<{ text: string; done?: boolean }>;
  }>
)
  .filter((q) => (q.status ?? "active") === "active")
  .flatMap((q) =>
    (q.objectives ?? [])
      .filter((o) => !o.done)
      .map((o) => ({
        quest: q.name,
        objective: o.text,
        outcome: "not_addressed" as const,
        evidence: "",
      })),
  );

class ChatModeMockLLM implements LLMAdapter {
  narratorCalls = 0;
  scenePromptCalls = 0;
  memoryCalls = 0;
  trackerCalls = 0;
  factCalls = 0;
  timeCalls = 0;
  dimensionCalls = 0;
  readonly calls: Array<{
    readonly tools: readonly string[];
    readonly messages: readonly LLMMessage[];
  }> = [];

  reset(): void {
    this.narratorCalls = 0;
    this.scenePromptCalls = 0;
    this.memoryCalls = 0;
    this.trackerCalls = 0;
    this.factCalls = 0;
    this.timeCalls = 0;
    this.dimensionCalls = 0;
    this.calls.length = 0;
  }

  async generate(params: {
    readonly messages: readonly LLMMessage[];
    readonly tools?: readonly LLMToolDefinition[];
  }): Promise<LLMResponse> {
    const toolNames = (params.tools ?? []).map((tool) => tool.name);
    this.calls.push({ tools: toolNames, messages: params.messages });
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
    const systemPrompt =
      typeof params.messages[0]?.content === "string"
        ? params.messages[0].content
        : "";

    if (
      systemPrompt.includes("memory manager") ||
      systemPrompt.includes("记忆管理器")
    ) {
      this.memoryCalls += 1;
      return {
        content: JSON.stringify({ scene: `第${this.memoryCalls}轮课间教室` }),
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 80, outputTokens: 12 },
      };
    }

    if (toolNames.includes("submit-world-facts")) {
      this.factCalls += 1;
      return {
        content: null,
        toolCalls: [
          {
            id: `tc-facts-${this.factCalls}`,
            name: "submit-world-facts",
            arguments: JSON.stringify({
              schemaVersion: 1,
              summary: "A classroom conversation.",
              entities: [],
              relations: [],
              events: [],
              statements: [],
              objectiveAssessments: HARUKA_OPEN_OBJECTIVES,
            }),
          },
        ],
        finishReason: "tool_calls",
        usage: { inputTokens: 80, outputTokens: 10 },
      };
    }
    if (toolNames.includes("update-affinity")) {
      return {
        content: null,
        toolCalls: [
          {
            id: `tc-affinity-done-${this.factCalls}`,
            name: "submit-output",
            arguments: "{}",
          },
        ],
        finishReason: "tool_calls",
        usage: { inputTokens: 80, outputTokens: 10 },
      };
    }
    if (toolNames.includes("advance-world-time")) {
      this.timeCalls += 1;
      return {
        content: null,
        toolCalls: [
          {
            id: `tc-time-${this.timeCalls}`,
            name: "advance-world-time",
            arguments: JSON.stringify({
              amount: 5,
              unit: "minute",
              reason: "A short classroom conversation.",
            }),
          },
        ],
        finishReason: "tool_calls",
        usage: { inputTokens: 90, outputTokens: 20 },
      };
    }

    if (toolNames.includes("generate-guide")) {
      this.scenePromptCalls += 1;
      return {
        content: null,
        toolCalls: [
          {
            id: `tc-prompts-${this.scenePromptCalls}`,
            name: "generate-guide",
            arguments: JSON.stringify({
              scene: `二年B组 第${this.scenePromptCalls}轮`,
              recap:
                "你刚在二年B组和神代澪、朝仓凛谈到课程表、文艺部与学园祭，海风仍吹动着教室窗帘。",
              decision: "你现在要回应谁，并如何继续眼前关于文艺部的话题？",
              prompts: [
                { kind: "observe", text: "我看向神代澪手里的课程表" },
                { kind: "ask", text: "我轻声问神代澪文艺部的事" },
                { kind: "social", text: "我向朝仓凛点头打招呼" },
              ],
            }),
          },
        ],
        finishReason: "tool_calls",
        usage: { inputTokens: 120, outputTokens: 40 },
      };
    }

    // world-init/dimension-tracker: the haruka pack declares update rules, so
    // every narrative must be settled explicitly — report "no change".
    if (toolNames.includes("update-dimensions")) {
      this.dimensionCalls += 1;
      return {
        content: null,
        toolCalls: [
          {
            id: `tc-dimensions-${this.dimensionCalls}`,
            name: "update-dimensions",
            arguments: JSON.stringify({ updates: [] }),
          },
        ],
        finishReason: "tool_calls",
        usage: { inputTokens: 90, outputTokens: 10 },
      };
    }

    // `sync-characters` is the tracker's always-loaded batch writer;
    // `get-character` is deferred while the roster is prompt-injected.
    if (toolNames.includes("sync-characters")) {
      // char-creator/character-tracker — engine-agnostic since the upstream
      // gate became capability-based, so it
      // runs in dialogue mode too (it used to be permanently skipped by an
      // exact `narrator` upstream gate). Report "no changes" and finish.
      this.trackerCalls += 1;
      return {
        content: null,
        toolCalls: [
          {
            id: `tc-tracker-done-${this.trackerCalls}`,
            name: "sync-characters",
            arguments: JSON.stringify({ creates: [], updates: [] }),
          },
        ],
        finishReason: "tool_calls",
        usage: { inputTokens: 90, outputTokens: 10 },
      };
    }

    this.narratorCalls += 1;
    const userMessages = params.messages.filter(
      (message) => message.role === "user",
    );
    const latestUser = userMessages.at(-1);
    const latestText =
      typeof latestUser?.content === "string" ? latestUser.content : "";

    return submittedOutput({
      segments: [
        {
          kind: "action",
          speaker: "神代澪",
          text: [
            `第${this.narratorCalls}轮：神代澪把课程表压在桌角，听见你说“${latestText}”后微微抬眼。`,
            "朝仓凛在旁边晃了晃采访本，笑着把话题推向文艺部和学园祭。",
            "教室窗外的海风掀起窗帘，澪等着你继续接话。",
          ].join(""),
        },
      ],
    });
  }
}

async function drainActionStream(res: Response): Promise<ActionEnvelope[]> {
  const envelopes: ActionEnvelope[] = [];
  if (!res.body) return envelopes;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("data: ")) {
        envelopes.push(JSON.parse(line.slice(6)) as ActionEnvelope);
      }
    }
  }

  return envelopes;
}

describe("HTTP API e2e: haruka academy chat mode", () => {
  let boot: Awaited<ReturnType<typeof bootstrapApi>>;
  let app: Hono;
  let mockLLM: ChatModeMockLLM;
  let store: Awaited<ReturnType<typeof bootstrapApi>>["store"];
  let registry: Awaited<ReturnType<typeof bootstrapApi>>["registry"];

  const pluginsDir = path.resolve(import.meta.dirname, "../../../../plugins");
  const worldsDir = path.resolve(import.meta.dirname, "../../../../worlds");
  const worldDir = path.resolve(
    import.meta.dirname,
    "../../../../worlds/haruka-academy",
  );

  afterAll(async () => {
    await closeTestApi(boot);
    await store?.close();
  });

  beforeEach(() => {
    mockLLM.reset();
  });

  beforeAll(async () => {
    mockLLM = new ChatModeMockLLM();
    const result = (boot = await bootstrapApi({
      pluginsDir,
      worldsDirs: [worldsDir],
      llmAdapter: mockLLM,
      canRunRuntimeJobWithServerServices: () => true,
      pluginGateway: {
        async generateText(input) {
          const result = await mockLLM.generate({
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
      mediaStore: createMemoryMediaStore(),
      storeBackend: "memory",
    }));
    app = result.app;
    store = result.store;
    registry = result.registry;

    const world = await loadSingleWorld(worldDir);
    expect(world).toBeTruthy();
    await store.upsertWorld(world!);
  });

  /** A player character and a finished setup: the session is ready to play. */
  async function startPlaying(sessionId: string) {
    const now = new Date().toISOString();
    await store.upsertCharacter({
      id: "player-haruka-e2e",
      sessionId,
      name: "藤原悠",
      type: "player",
      description: "春季转入遥风学园二年B组的学生。",
      fields: {
        class: "二年 B 组",
        relationshipStage: "初识",
        affectionFocus: "神代澪",
      },
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    const completedSetup = Object.fromEntries(
      registry
        .getActiveRuntimes(sessionId)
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
    );
    // Simulate a session that has finished setup and is ready to play. Under
    // the scheduling redesign, "setup done" is expressed by phase:"playing" +
    // Simulate the fully-settled current setup mirror and playing clock.
    await store.updateSession(sessionId, {
      phase: "playing",
      completedPlayerTurns: 0,
      setupRuntimes: completedSetup,
      updatedAt: now,
    });
  }

  it("creates a chat-mode session and completes three player rounds through /api/actions", async () => {
    const sessionId = "sess-haruka-chat-http-e2e";
    const createRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: sessionId,
        worldId: "haruka-academy",
        locale: "zh-CN",
        // The narrator requires no other plugin: the stage, the suggestions,
        // the cards and the fact extraction that affinity reads are asked
        // for by name.
        plugins: [
          "chat-mode-narrator",
          "scene-stage",
          "guide",
          "character-blueprint",
          "world-ir",
        ],
      }),
    });
    expect(createRes.status, await createRes.clone().text()).toBe(201);

    const created = (await createRes.json()) as {
      id: string;
      activePlugins: readonly string[];
    };
    expect(created.id).toBe(sessionId);
    expect(created.activePlugins).toEqual(
      expect.arrayContaining([
        "chat-mode-narrator",
        "scene-stage",
        "guide",
        "character-blueprint",
        "world-time",
      ]),
    );
    expect(created.activePlugins).not.toContain("narrator");

    const characters = await store.listCharacters(sessionId);
    expect(characters.map((character) => character.id)).toEqual(
      expect.arrayContaining(["npc-kamishiro-mio", "npc-asakura-rin"]),
    );
    // The roleplay notes in Mio's record reach the plugin under her id; the
    // name stays in the record alone.
    expect(characters.find((c) => c.id === "npc-kamishiro-mio")).toMatchObject({
      name: "神代澪",
    });
    const mioBlueprint = await store.getPluginData(
      sessionId,
      "character-blueprint",
      "blueprints",
      "npc-kamishiro-mio",
    );
    expect(mioBlueprint?.value).toMatchObject({
      persona: expect.objectContaining({ voice: expect.any(String) }),
    });
    expect(mioBlueprint?.value).not.toHaveProperty("name");
    const mioBlueprintMirror = await store.getPluginData(
      sessionId,
      "character-blueprint",
      "characters",
      "npc-kamishiro-mio",
    );
    expect(mioBlueprintMirror).toBeNull();
    const mioCharacterPanelMirror = await store.getPluginData(
      sessionId,
      "char-creator",
      "characters",
      "npc-kamishiro-mio",
    );
    expect(mioCharacterPanelMirror).toBeNull();

    await startPlaying(sessionId);

    const inputs = [
      "神代澪，谢谢你帮我整理课程表。",
      "神代澪，文艺部今天放学后会活动吗？",
      "我看向朝仓凛，问她为什么对文艺部这么感兴趣。",
    ];
    const observedTurnIds: string[] = [];

    for (const [index, content] of inputs.entries()) {
      const actionRes = await app.request("/api/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: `req-haruka-chat-${index + 1}`,
          type: "submit_actions",
          sessionId,
          payload: { actions: [{ kind: "say", text: content }] },
        }),
      });
      expect(actionRes.status).toBe(200);

      const events = await drainActionStream(actionRes);
      expect(events.map((event) => event.type)).not.toContain("error.occurred");
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining([
          "execution.started",
          "runtime.completed",
          "execution.completed",
        ]),
      );

      const turnId = events.find(
        (event) => event.type === "execution.started",
      )?.turnId;
      expect(turnId).toBeDefined();
      observedTurnIds.push(turnId!);

      const runtimeRows = await turnRuntimeResults(store, sessionId, turnId!);
      const successfulRuntimeIds = runtimeRows
        .filter((row) => row.status === "success")
        .map((row) => row.runtimeId);
      expect(successfulRuntimeIds).toEqual(
        expect.arrayContaining([
          "scene-stage/cast",
          "chat-mode-narrator/plan",
          "chat-mode-narrator/narrate",
          "guide",
          "world-time/advance",
        ]),
      );
      const failedRows = runtimeRows.filter((row) => row.status === "failed");
      expect(failedRows).toEqual([]);
    }

    expect(new Set(observedTurnIds).size).toBe(3);
    expect(mockLLM.narratorCalls).toBe(3);
    expect(mockLLM.factCalls).toBe(3);
    // The narrative plays Mio from the roleplay notes in her character
    // record: her voice, a secret and an example line, under her name.
    const narratorPrompt = mockLLM.calls
      .map((call) => call.messages[0]?.content)
      .find(
        (content): content is string =>
          typeof content === "string" && content.includes("<character-notes>"),
      );
    expect(narratorPrompt).toContain(
      "## 神代澪\n口吻：说话轻，句子完整，常先照顾对方感受，再说自己的请求。",
    );
    expect(narratorPrompt).toContain(
      "她已经写好一篇以转学生为灵感的短篇开头，却不好意思承认。",
    );
    expect(narratorPrompt).toContain(
      "不用谢。你刚转来，今天的教室和老师大概都会有点陌生。",
    );
    expect(mockLLM.scenePromptCalls).toBe(3);
    // The last durable detached job must settle independently of the action stream.
    // The jobs settle on their own; the generous bound only matters when the
    // machine is slow, a passing run returns as soon as they have.
    await vi.waitFor(
      async () => {
        const jobs = await listRuntimeJobs(store, { sessionId });
        expect(
          jobs.filter((job) => job.runtimeId === "memory/extract"),
        ).toHaveLength(3);
        expect(jobs.every((job) => job.status === "succeeded")).toBe(true);
      },
      { timeout: 15_000 },
    );
    expect(mockLLM.memoryCalls).toBe(3);
    expect(
      (await store.getPluginData(sessionId, "memory", "blocks", "scene"))
        ?.value,
    ).toMatchObject({ content: "第3轮课间教室" });
    // Acceptance: character-tracker executes in dialogue mode once the
    // chat engine succeeds (it gates on the narrative-engine capability now).
    expect(mockLLM.trackerCalls).toBe(3);
    expect(mockLLM.timeCalls).toBe(3);
    // Authored update rules are settled once per narrative, as an explicit
    // no-change here, so no receipt is left pending to block the next turn.
    expect(mockLLM.dimensionCalls).toBe(3);
    const receipts = await store.listPluginData(
      sessionId,
      "world-init",
      DIMENSION_SETTLEMENT_NAMESPACE,
    );
    expect(
      receipts.map((row) => (row.value as { status: string }).status),
    ).toEqual(["no-change", "no-change", "no-change"]);
    expect(
      (await store.getPluginData(sessionId, "world-time", "clock", "current"))
        ?.value,
    ).toMatchObject({ month: 4, day: 8, hour: 8, minute: 35, weekdayIndex: 0 });

    const messages = await store.listTurnMessages(sessionId);
    const storyMessages = messages.filter(
      (message) => message.sourceRuntimeId === "chat-mode-narrator/narrate",
    );
    expect(storyMessages).toHaveLength(3);
    expect(storyMessages.at(-1)?.content).toContain("朝仓凛");

    const promptTurn = await store.getPluginData(
      sessionId,
      "guide",
      "message",
      "__turnId",
    );
    const promptScene = await store.getPluginData(
      sessionId,
      "guide",
      "message",
      "scene",
    );
    const promptText = await store.getPluginData(
      sessionId,
      "guide",
      "message",
      "prompt1Text",
    );
    expect(promptTurn?.value).toBe(observedTurnIds.at(-1));
    expect(promptScene?.value).toBe("二年B组 第3轮");
    expect(promptText?.value).toContain("神代澪");

    const finalSession = await store.getSession(sessionId);
    expect(finalSession?.completedPlayerTurns).toBe(3);
  });

  it("plays and commits a story without the stage, the suggestions or the cast", async () => {
    const sessionId = "sess-haruka-chat-no-stage";
    const createRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: sessionId,
        worldId: "haruka-academy",
        locale: "zh-CN",
        plugins: ["chat-mode-narrator"],
        // Unrelated setup plugins (character form, pregame, world schema)
        // would hold the opening back; this session starts with the narrator.
        excludedPlugins: ["char-creator", "pregame", "world-init"],
      }),
    });
    expect(createRes.status, await createRes.clone().text()).toBe(201);
    const created = (await createRes.json()) as {
      activePlugins: readonly string[];
    };
    expect(created.activePlugins).toContain("chat-mode-narrator");
    for (const absent of [
      "scene-stage",
      "scene-cast",
      "scene-prompts",
      "guide",
    ])
      expect(created.activePlugins).not.toContain(absent);

    expect(
      (
        (await store.getSessionWorldBinding(sessionId))?.receiverBindings ?? []
      ).filter((row) => row.pluginId === "scene-stage"),
    ).toEqual([]);

    expect(
      registry
        .getActiveRuntimes(sessionId)
        .filter((runtime) => runtime.stage === "setup")
        .map((runtime) => runtime.name),
    ).toEqual([]);
    const startRes = await app.request("/api/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-haruka-chat-no-stage-start",
        type: "start_session",
        sessionId,
        payload: {},
      }),
    });
    expect(startRes.status, await startRes.clone().text()).toBe(200);
    const startEvents = await drainActionStream(startRes);
    expect(startEvents.map((event) => event.type)).not.toContain(
      "error.occurred",
    );
    expect(
      startEvents.find((event) => event.type === "execution.completed"),
    ).toMatchObject({ payload: { committed: true } });
    expect((await store.getSession(sessionId))?.phase).toBe("playing");
    const narratorMessages = async () =>
      (await store.listTurnMessages(sessionId)).filter(
        (message) => message.sourceRuntimeId === "chat-mode-narrator/narrate",
      );
    // The opening is told without the stage, before any player message.
    const opening = await narratorMessages();
    expect(opening).toHaveLength(1);
    expect(opening[0]?.content.trim().length).toBeGreaterThan(0);

    const turnsBefore =
      (await store.getSession(sessionId))?.completedPlayerTurns ?? 0;
    const actionRes = await app.request("/api/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-haruka-chat-no-stage",
        type: "submit_actions",
        sessionId,
        payload: {
          actions: [{ kind: "say", text: "神代澪，谢谢你帮我整理课程表。" }],
        },
      }),
    });
    expect(actionRes.status).toBe(200);
    const events = await drainActionStream(actionRes);
    expect(events.map((event) => event.type)).not.toContain("error.occurred");
    const turnId = events.find(
      (event) => event.type === "execution.started",
    )?.turnId;
    expect(turnId).toBeDefined();
    const rows = await turnRuntimeResults(store, sessionId, turnId!);
    expect(
      rows.find((row) => row.runtimeId === "chat-mode-narrator/narrate")
        ?.status,
    ).toBe("success");
    expect(rows.filter((row) => row.status === "failed")).toEqual([]);
    const stories = await narratorMessages();
    expect(stories).toHaveLength(2);
    expect(stories[1]?.content.trim().length).toBeGreaterThan(0);
    expect(stories[1]?.content).toContain("神代澪");
    expect(
      events.find((event) => event.type === "execution.completed"),
    ).toMatchObject({ payload: { committed: true } });
    expect((await store.getSession(sessionId))?.completedPlayerTurns).toBe(
      turnsBefore + 1,
    );
    await vi.waitFor(
      async () => {
        const jobs = await listRuntimeJobs(store, { sessionId });
        expect(jobs.length).toBeGreaterThanOrEqual(1);
        expect(jobs.every((job) => job.status === "succeeded")).toBe(true);
      },
      { timeout: 15_000 },
    );
  });
});
