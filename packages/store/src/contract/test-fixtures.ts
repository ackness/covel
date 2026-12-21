import { worldRevisionDigest } from "@covel/shared/world-content";
import type {
  CharacterRecord,
  EventRecord,
  InteractionRecordRow,
  JobStatusRecord,
  LogicalTurnLedgerRecord,
  LorebookEntryRecord,
  MessageRecord,
  PlayerInputRecord,
  RuntimeExportRecord,
  RuntimeOutputRecord,
  SessionRecord,
  SessionSummaryRecord,
  SetupAttemptRecord,
  SnapshotPayload,
  SnapshotRecord,
  SuspensionRecord,
  ToolCallRecordRow,
  TraceEventRecord,
  TurnMessageRecord,
  TurnResultRecord,
  TurnNodeRecord,
  WorldRevisionRecord,
  SessionWorldBindingRecord,
  SessionSeedCompletionRecord,
  WorldRecord,
} from "../types.js";

let seq = 0;
// Timestamps hang off one instant per test, not off the clock at each call:
// two rows built a few milliseconds apart on a loaded machine would otherwise
// swap or tie where the test gave them a fixed offset (`ts(30)` after `ts(40)`).
let baseMs = Date.now();

export function resetTestIds(): void {
  seq = 0;
  baseMs = Date.now();
}

export function id(): string {
  return `test-${++seq}`;
}

export function ts(offsetMs = 0): string {
  return new Date(baseMs + offsetMs).toISOString();
}

export function makeSession(overrides?: Partial<SessionRecord>): SessionRecord {
  return {
    id: id(),
    worldId: "world-1",
    status: "active",
    phase: "setup",
    completedPlayerTurns: 0,
    setupRuntimes: {},
    seats: [
      { id: "main", controller: "human", role: "player", characters: "auto" },
    ],
    locale: "zh-CN",
    activePlugins: [],
    activeNodeId: null,
    branchEpoch: 0,
    branchWriteWatermark: 0,
    createdAt: ts(),
    updatedAt: ts(),
    ...overrides,
  };
}

export function makeTurnResult(
  overrides?: Partial<TurnResultRecord>,
): TurnResultRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    turnId: id(),
    runtimeResults: [],
    origin: "player",
    commitStatus: "pending",
    durationMs: 100,
    createdAt: ts(),
    ...overrides,
  };
}

export function makeTurnNode(
  overrides?: Partial<TurnNodeRecord>,
): TurnNodeRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    parentNodeId: null,
    activeChildId: null,
    turnId: "turn-1",
    turnIds: ["turn-1"],
    parentTurnCount: overrides?.parentNodeId == null ? null : 0,
    logicalTurn: 0,
    seq: 0,
    checkpointKind: "base",
    baseNodeId: "node-1",
    depthFromBase: 0,
    statePayload: {},
    messagesAdded: [],
    turnMessagesAdded: [],
    playerInputsAdded: [],
    interactionRecordsAdded: [],
    mediaRefIds: [],
    capturedThroughWriteSeq: 0,
    createdAt: ts(),
    ...overrides,
  };
}

export function makeToolCall(
  overrides?: Partial<ToolCallRecordRow>,
): ToolCallRecordRow {
  return {
    id: id(),
    sessionId: "sess-1",
    turnId: "turn-1",
    toolName: "test-tool",
    pluginId: "plugin-1",
    runtimeId: "runtime-1",
    input: { foo: 1 },
    output: { bar: 2 },
    durationMs: 10,
    approvalStatus: "approved",
    createdAt: ts(),
    ...overrides,
  };
}

export function makeEvent(overrides?: Partial<EventRecord>): EventRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    type: "domain",
    topic: "combat",
    payload: { damage: 20 },
    createdAt: ts(),
    ...overrides,
  };
}

export function makeMessage(overrides?: Partial<MessageRecord>): MessageRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    role: "assistant",
    content: "Hello, adventurer!",
    createdAt: ts(),
    ...overrides,
  };
}

export function makeCharacter(
  overrides?: Partial<CharacterRecord>,
): CharacterRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    name: "Hero",
    type: "player",
    version: 1,
    createdAt: ts(),
    updatedAt: ts(),
    ...overrides,
  };
}

export function makeWorld(overrides?: Partial<WorldRecord>): WorldRecord {
  return {
    id: id(),
    name: "Test World",
    description: "A world for testing",
    createdAt: ts(),
    ...overrides,
  };
}

export function makeTraceEvent(
  overrides?: Partial<TraceEventRecord>,
): TraceEventRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    type: "llm_call",
    traceId: "trace-1",
    turnId: "turn-1",
    payload: { model: "gpt-4" },
    createdAt: ts(),
    ...overrides,
  };
}

export function makeRuntimeOutput(
  overrides?: Partial<RuntimeOutputRecord>,
): RuntimeOutputRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    turnId: "turn-1",
    runtimeResultId: id(),
    pluginId: "narrator",
    runtimeId: "narrator",
    timestamp: ts(),
    results: [
      { text: "hello world", structured: { narrative: "hello world" } },
    ],
    metaData: {
      turn: 0,
      toolCallList: [],
    },
    createdAt: ts(),
    ...overrides,
  };
}

export function makeInteractionRecord(
  overrides?: Partial<InteractionRecordRow>,
): InteractionRecordRow {
  return {
    id: id(),
    sessionId: "sess-1",
    turnId: "turn-1",
    timestamp: ts(),
    source: "player",
    channel: "web",
    type: "message",
    payload: { content: "test" },
    createdAt: ts(),
    ...overrides,
  };
}

export function makeTurnMessage(
  overrides?: Partial<TurnMessageRecord>,
): TurnMessageRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    turnId: "turn-1",
    sourceType: "runtime",
    role: "assistant",
    content: "test message",
    order: 500,
    createdAt: ts(),
    ...overrides,
  };
}

export function makePlayerInput(
  overrides?: Partial<PlayerInputRecord>,
): PlayerInputRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    turnId: "turn-1",
    formId: "test-form",
    values: { name: "test" },
    createdAt: ts(),
    ...overrides,
  };
}

const DEFAULT_WORLD_REVISION_CONTENT = {
  schemaVersion: 2 as const,
  manifest: {
    schemaVersion: 2 as const,
    defaultLocale: "zh-CN",
    name: "Harbor",
    summary: "At sea",
  },
  publicContent: {
    lore: "Harbor",
    records: [],
    assets: [],
    localeOverlays: { "en-US": { locale: "en-US", lore: "Port" } },
  },
  narratorContent: {
    lore: "narrator-private",
    localeOverlays: { "en-US": "guide-private" },
  },
  hiddenContent: {
    records: [
      {
        contract: "notes@1",
        key: "note",
        value: { text: "hidden-private" },
        visibility: "hidden" as const,
      },
    ],
    localeOverlays: {},
  },
};

const DEFAULT_WORLD_REVISION_ID = worldRevisionDigest(
  DEFAULT_WORLD_REVISION_CONTENT,
).id;

export function makeWorldRevision(
  overrides?: Partial<WorldRevisionRecord>,
): WorldRevisionRecord {
  const schemaVersion =
    overrides?.schemaVersion ?? DEFAULT_WORLD_REVISION_CONTENT.schemaVersion;
  const manifest =
    overrides?.manifest ??
    structuredClone(DEFAULT_WORLD_REVISION_CONTENT.manifest);
  const publicContent =
    overrides?.publicContent ??
    structuredClone(DEFAULT_WORLD_REVISION_CONTENT.publicContent);
  const narratorContent =
    overrides?.narratorContent ??
    structuredClone(DEFAULT_WORLD_REVISION_CONTENT.narratorContent);
  const hiddenContent =
    overrides?.hiddenContent ??
    structuredClone(DEFAULT_WORLD_REVISION_CONTENT.hiddenContent);
  const computed = worldRevisionDigest({
    schemaVersion,
    manifest,
    publicContent,
    narratorContent,
    hiddenContent,
  });
  return {
    id: computed.id,
    worldId: "world-1",
    contentDigest: computed.contentDigest,
    schemaVersion,
    defaultLocale: manifest.defaultLocale,
    availableLocales: ["zh-CN", "en-US"],
    manifest,
    publicContent,
    narratorContent,
    hiddenContent,
    createdAt: ts(),
    ...overrides,
  };
}
export function makeWorldBinding(
  overrides?: Partial<SessionWorldBindingRecord>,
): SessionWorldBindingRecord {
  return {
    sessionId: "sess-1",
    worldId: "world-1",
    worldRevisionId: DEFAULT_WORLD_REVISION_ID,
    locale: "zh-CN",
    receiverBindings: [
      {
        pluginId: "reader",
        namespace: "notes",
        contract: "notes@1",
        visibility: "hidden",
        readMode: "readonly",
        boundAt: ts(),
      },
    ],
    createdAt: ts(),
    updatedAt: ts(),
    ...overrides,
  };
}
export function makeSeedCompletion(
  overrides?: Partial<SessionSeedCompletionRecord>,
): SessionSeedCompletionRecord {
  return {
    sessionId: "sess-1",
    pluginId: "receiver",
    contract: "items@1",
    namespace: "items",
    worldRevisionId: DEFAULT_WORLD_REVISION_ID,
    seededAt: ts(),
    ...overrides,
  };
}

export function makeSessionSummary(
  overrides?: Partial<SessionSummaryRecord>,
): SessionSummaryRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    turnRangeStart: "turn-1",
    turnRangeEnd: "turn-5",
    content: "The hero entered the dungeon and defeated a goblin.",
    focusSections: ["narrative", "character-state"],
    createdAt: ts(),
    ...overrides,
  };
}

export function makeSuspension(
  overrides?: Partial<SuspensionRecord>,
): SuspensionRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    turnId: "turn-1",
    runtimeId: "test-runtime",
    pluginId: "test-plugin",
    reason: "Need player input",
    resumeSchema: {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    },
    pendingContinuation: {
      lifecycle: { runId: "suspended-run", progressRunId: "suspended-run" },
      readScopes: [],
      messages: [{ role: "system", content: "You are a test assistant." }],
      toolCallsSoFar: [],
      pendingProposals: [],
      loop: {
        steps: 1,
        maxSteps: 20,
        rejectionAttempts: 0,
        correctionLimits: {
          toolUse: 1,
          review: 2,
          loopPerturbation: 1,
          outputRepair: 1,
        },
        outputContract: {
          toolName: "submit-output",
          schema: { type: "object" },
          schemaSource: "loaded",
          provenance: "model-authored",
          requiredWork: { required: false, toolNames: [] },
        },
      },
      executionContext: {
        executionId: "execution-1",
        origin: "player",
        logicalTurnId: "logical-turn-1",
        countPolicy: "complete-player-turn",
      },
      takenUnder: {
        playerTurns: 1,
        pluginVersion: "1.0.0",
        writes: [
          {
            target: {
              kind: "plugin-data",
              pluginId: "plugin-a",
              namespace: "quest",
              key: "stage",
            },
            digest: null,
          },
        ],
      },
      suspendToolCallId: "tc-suspend-1",
    },
    createdAt: ts(),
    resolvedAt: undefined,
    ...overrides,
  };
}

export function makeLorebookEntry(
  overrides?: Partial<LorebookEntryRecord>,
): LorebookEntryRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    owner: { kind: "plugin", pluginId: "plugin-1" },
    keys: [],
    content: "Some lore content",
    strategy: "constant",
    position: "after_char_defs",
    insertionOrder: 100,
    enabled: true,
    extra: undefined,
    createdAt: ts(),
    updatedAt: ts(),
    ...overrides,
  };
}

export function makeSnapshotPayload(
  overrides?: Partial<SnapshotPayload>,
): SnapshotPayload {
  return {
    schemaVersion: 3,
    turnId: "turn-1",
    characters: [],
    characterSchema: null,
    runtimeExports: [],
    compactedMessageSummaryIds: {},
    displayMessagesBoundary: null,
    pluginData: [],
    sessionSummaries: [],
    lorebookEntries: [],
    suspensions: [],
    messagesCursor: "",
    session: {
      status: "active",
      locale: "zh-CN",
      activePlugins: ["setup", "narrator"],
      runtimeModelOverrides: { narrator: "balance" },
      phase: "playing",
      completedPlayerTurns: 2,
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      setupRuntimes: {
        "setup/schema": {
          state: "done",
          resolution: "completed",
          generation: 1,
          attempts: 1,
          completedAt: ts(),
          pluginVersion: "1.0.0",
        },
      },
    },
    ...overrides,
  };
}

export function makeSnapshot(
  overrides?: Partial<SnapshotRecord>,
): SnapshotRecord {
  return {
    id: id(),
    sessionId: "sess-1",
    turnId: "turn-1",
    kind: "manual",
    parentId: undefined,
    payload: makeSnapshotPayload(),
    createdAt: ts(),
    ...overrides,
  };
}

export function makeLogicalTurnCompletion(
  overrides?: Partial<LogicalTurnLedgerRecord>,
): LogicalTurnLedgerRecord {
  return {
    sessionId: "sess-1",
    logicalTurnId: id(),
    completedByExecutionId: id(),
    completedAt: ts(),
    ...overrides,
  };
}

export function makeSetupAttempt(
  overrides?: Partial<SetupAttemptRecord>,
): SetupAttemptRecord {
  return {
    sessionId: "sess-1",
    runtimeId: "setup/schema",
    pluginVersion: "1.0.0",
    generation: 1,
    executionId: id(),
    state: "started",
    startedAt: ts(),
    ...overrides,
  };
}

export function makeJobStatus(
  overrides?: Partial<JobStatusRecord>,
): JobStatusRecord {
  return {
    sessionId: "sess-1",
    progressScopeId: "scope-1",
    pluginId: "plugin-1",
    runtimeId: "runtime-1",
    jobId: "job-1",
    state: "queued",
    sequence: 0,
    createdAt: ts(),
    ...overrides,
  };
}

export function makeRuntimeExport(
  overrides?: Partial<RuntimeExportRecord>,
): RuntimeExportRecord {
  return {
    sessionId: "sess-1",
    producerPluginId: "world-init",
    producerRuntimeId: "world-init/schema-gen",
    recordAs: "worldSchema",
    revision: 1,
    pluginVersion: "1.0.0",
    schemaDigest: "sha256:schema",
    resultId: id(),
    value: { ok: true },
    committedAt: ts(),
    ...overrides,
  };
}
