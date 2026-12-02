import { expect, it } from "vitest";
import {
  parseActivatedRuntimeJobPayload,
  parseStagedRuntimeJobPayload,
} from "../../src/routes/api/plugin-rpc/runtime-job-worker.js";

const stagedBase = {
  schemaVersion: 2,
  expectedSessionIncarnation: "incarnation",
  expectedBranchEpoch: 0,
  expectedApprovalScope: "approved",
  locale: "en",
  descriptor: {
    jobId: "job",
    pluginId: "memory",
    runtimeId: "memory/extract",
    sourceTurnId: "source",
    sourceExecutionId: "execution",
    sourceExecutionStartedAt: "2026-09-28T00:00:00Z",
    upstreamResults: [],
    turnDigest: {
      turnId: "source",
      playerMessage: "Go",
      actions: [],
      lastPlayerInput: {
        id: "input-a",
        sessionId: "session",
        turnId: "earlier",
        formId: "profile",
        values: { name: "Alice" },
        createdAt: "2026-09-28T00:00:00Z",
      },
      narrativeText: "Story",
      toolCallSummaries: [],
      runtimeResults: [{ runtimeId: "story", status: "success" }],
    },
  },
};

it("restores the source digest through the shared schema and rejects obsolete or mismatched snapshots", () => {
  expect(
    parseStagedRuntimeJobPayload(JSON.parse(JSON.stringify(stagedBase)))
      ?.descriptor.turnDigest,
  ).toEqual(stagedBase.descriptor.turnDigest);
  for (const turnDigest of [
    undefined,
    { ...stagedBase.descriptor.turnDigest, lastPlayerInput: "Go" },
    { ...stagedBase.descriptor.turnDigest, runtimeResults: undefined },
    { ...stagedBase.descriptor.turnDigest, turnId: "another" },
  ]) {
    expect(
      parseStagedRuntimeJobPayload({
        ...stagedBase,
        descriptor: { ...stagedBase.descriptor, turnDigest },
      }),
    ).toBeUndefined();
  }
});

it("rejects staged and activated payloads missing or mistyping required branch epochs", () => {
  const activatedBase = {
    schemaVersion: 2,
    activation: "manual" as const,
    turnId: "turn",
    expectedSessionIncarnation: "incarnation",
    expectedBranchEpoch: 0,
    expectedApprovalScope: "approved",
    locale: "en",
  };

  // Valid payloads parse.
  expect(parseStagedRuntimeJobPayload(stagedBase)).toBeDefined();
  expect(parseActivatedRuntimeJobPayload(activatedBase)).toBeDefined();

  expect(
    parseStagedRuntimeJobPayload({ ...stagedBase, schemaVersion: 1 }),
  ).toBeUndefined();
  expect(
    parseActivatedRuntimeJobPayload({ ...activatedBase, schemaVersion: 1 }),
  ).toBeUndefined();

  // Missing expectedBranchEpoch must be rejected.
  const stripEpoch = <T extends object>(
    obj: T,
  ): Omit<T, "expectedBranchEpoch"> => {
    const copy = { ...obj } as Record<string, unknown>;
    delete copy["expectedBranchEpoch"];
    return copy as Omit<T, "expectedBranchEpoch">;
  };
  expect(parseStagedRuntimeJobPayload(stripEpoch(stagedBase))).toBeUndefined();
  expect(
    parseActivatedRuntimeJobPayload(stripEpoch(activatedBase)),
  ).toBeUndefined();

  // Wrong-typed or negative epochs must be rejected.
  for (const bad of ["0", -1, 0.5, null, NaN]) {
    expect(
      parseStagedRuntimeJobPayload({ ...stagedBase, expectedBranchEpoch: bad }),
    ).toBeUndefined();
    expect(
      parseActivatedRuntimeJobPayload({
        ...activatedBase,
        expectedBranchEpoch: bad,
      }),
    ).toBeUndefined();
  }
});
