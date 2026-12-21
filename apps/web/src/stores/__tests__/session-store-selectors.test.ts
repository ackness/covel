// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SessionRecord } from "@/services/api";
import { canRunSessionAction } from "../session-store/selectors.js";
import type { SessionState } from "../session-store/types.js";

const baseSession: SessionRecord = {
  id: "session-1",
  worldId: "world-1",
  status: "active",
  phase: "playing",
  autoAdvanceLimit: 3,
  completedPlayerTurns: 1,
  setupRuntimes: {},
  seats: [
    { id: "main", controller: "human", role: "player", characters: "auto" },
  ],
  activePlugins: [],
  locale: "en-US",
  createdAt: "2026-05-23T00:00:00.000Z",
  updatedAt: "2026-05-23T00:00:00.000Z",
};

function stateFor(
  overrides: Partial<Pick<SessionState, "executing" | "session">> = {},
): SessionState {
  return {
    presets: [],
    plugins: [],
    pluginLoadErrors: [],
    worlds: [],
    llmConfig: null,
    booted: true,
    bootError: null,
    sessionPlugins: [],
    sessionCommands: [],
    sessionCommandsLoaded: false,
    sessionActionKinds: null,
    unavailableSessionPlugins: [],
    worldDataNotices: [],
    world: null,
    boundWorld: null,
    session: baseSession,
    messages: [],
    olderMessagesCursor: null,
    initialEventCursor: null,
    worldSessions: [],
    executing: false,
    advance: null,
    executionError: null,
    executionSteps: [],
    suspensions: [],
    gameState: {},
    pluginMessageData: {},
    messageUiSpecs: [],
    segmentUiSpecs: [],
    pendingInteractionDrafts: [],
    outputDrafts: [],
    assetsByTurn: new Map(),
    assetProgressByTurn: new Map(),
    submittedBlockIds: new Set(),
    submittedBlockValues: {},
    branchTree: null,
    projectedBranchEpoch: null,
    pendingBranchEpoch: null,
    branchSwitching: false,
    branchAnnouncement: null,
    ...overrides,
  };
}

describe("session-store selectors", () => {
  it("allows actions for active idle sessions", () => {
    expect(canRunSessionAction(stateFor())).toBe(true);
  });

  it("blocks actions while executing", () => {
    expect(canRunSessionAction(stateFor({ executing: true }))).toBe(false);
  });

  it("blocks actions without an active session", () => {
    expect(canRunSessionAction(stateFor({ session: null }))).toBe(false);
  });

  it("blocks actions for paused and ended sessions", () => {
    expect(
      canRunSessionAction(
        stateFor({ session: { ...baseSession, status: "paused" } }),
      ),
    ).toBe(false);
    expect(
      canRunSessionAction(
        stateFor({ session: { ...baseSession, status: "ended" } }),
      ),
    ).toBe(false);
  });
});
