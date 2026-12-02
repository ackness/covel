import { describe, expect, it } from "vitest";
import { branchDeleteRequestSchema } from "../src/branch/index.js";
import {
  actionRequestSchema,
  apiListResponseSchema,
  apiErrorResponseSchema,
  pluginSummarySchema,
  sseEnvelopeSchema,
  validateActionRequest,
  worldCreateRequestSchema,
  worldPluginPlanSchema,
  worldWireRecordSchema,
} from "../src/schemas/api-contract.js";
import { runtimeAuthoringManifestSchema } from "../src/schemas/runtime-manifest.js";

const plugin = {
  id: "memory",
  displayName: "Memory",
  description: "Memory plugin",
  kind: "plugin",
  source: "builtin",
  executionMode: "code" as const,
  hostState: "loaded",
  runtimeCount: 1,
  provides: ["memory@1"],
  requires: [],
  optional: [],
  conflicts: [],
  extensions: [],
  eventTopics: [],
  tags: [],
  runtimes: [
    {
      id: "memory",
      runtimeType: "agent",
      trigger: { type: "auto" },
      execution: "sync",
      turnCompletion: { mode: "await" },
      outputKind: "system",
      outputContract: "memory@1",
    },
  ],
  tools: [],
  userSettings: [],
  languages: { text: ["en"], instructions: ["en"] },
};

function presentationPlugin(presentation: unknown) {
  return {
    ...plugin,
    runtimes: [
      {
        ...plugin.runtimes[0],
        runtimeType: "function",
        stage: "post-turn",
        turnCompletion: { mode: "detached" },
        presentation,
      },
    ],
  };
}

describe("shared API contracts", () => {
  it("accepts an omitted or explicit branch deletion scope", () => {
    const request = {
      cascade: true,
      discardUnsettled: true,
      expectedDeletedNodeIds: ["parent-node", "child-node"],
    };
    expect(branchDeleteRequestSchema.parse(request)).toEqual(request);
    expect(branchDeleteRequestSchema.parse({})).toEqual({});
  });

  it.each([
    { expectedDeletedNodeIds: [] },
    { expectedDeletedNodeIds: [""] },
    { expectedDeletedNodeIds: ["contains space"] },
    { expectedDeletedNodeIds: ["x".repeat(129)] },
    { expectedDeletedNodeIds: [99] },
    { expectedDeletedNodeIds: "node-1" },
  ])(
    "rejects an invalid branch deletion scope: %j",
    ({ expectedDeletedNodeIds }) => {
      expect(
        branchDeleteRequestSchema.safeParse({
          cascade: true,
          expectedDeletedNodeIds,
        }).success,
      ).toBe(false);
    },
  );

  it.each([
    { calls: 0, generations: 0 },
    { calls: 2, generations: 1 },
    { calls: 16, generations: 4 },
  ])("accepts normalized presentation limits in discovery: %j", (budget) => {
    const response = { items: [presentationPlugin({ budget })] };
    expect(apiListResponseSchema(pluginSummarySchema).parse(response)).toEqual(
      response,
    );
  });

  it.each([
    null,
    false,
    {},
    { budget: { calls: 1 } },
    { budget: { generations: 1 } },
    { budget: { calls: -1, generations: 0 } },
    { budget: { calls: 0.5, generations: 0 } },
    { budget: { calls: 17, generations: 0 } },
    { budget: { calls: 1, generations: 5 } },
    { budget: { calls: 1, generations: 0, used: 1 } },
    {
      budget: { calls: 1, generations: 0 },
      used: { calls: 1, generations: 0 },
    },
    { budget: { calls: 1, generations: 0 }, publicAssetNamespaces: ["art"] },
    {
      budget: { calls: 1, generations: 0 },
      ledger: { sourceTurnId: "private" },
    },
  ])(
    "rejects malformed or private presentation discovery fields: %j",
    (presentation) => {
      expect(
        pluginSummarySchema.safeParse(presentationPlugin(presentation)).success,
      ).toBe(false);
    },
  );

  it.each([
    {
      type: "submit_actions",
      payload: { actions: [{ kind: "say", text: "hello" }] },
    },
    {
      type: "submit_actions",
      payload: { actions: [{ kind: "command", text: "/start" }] },
    },
  ])("retains and validates durable input ids for $type", (action) => {
    const request = {
      requestId: "req-1",
      sessionId: "session-1",
      ...action,
      payload: { ...action.payload, inputMessageId: "input-1" },
    };
    expect(actionRequestSchema.parse(request)).toEqual(request);
    expect(
      actionRequestSchema.safeParse({
        ...request,
        payload: { ...request.payload, inputMessageId: "" },
      }).success,
    ).toBe(false);
  });
  it("preserves a boolean discard confirmation on historical branch submissions", () => {
    const request = {
      requestId: "req-1",
      sessionId: "session-1",
      type: "submit_actions",
      payload: {
        actions: [{ kind: "say", text: "hello" }],
        branchFromNodeId: "node-1",
      },
    };
    for (const discardUnsettled of [true, false]) {
      const confirmed = {
        ...request,
        payload: { ...request.payload, discardUnsettled },
      };
      expect(validateActionRequest(confirmed)).toEqual({
        ok: true,
        value: confirmed,
      });
    }
    expect(
      validateActionRequest({
        ...request,
        payload: { ...request.payload, discardUnsettled: "true" },
      }).ok,
    ).toBe(false);
  });

  it("validates expectedBranchEpoch and beforeNodeId on action requests", () => {
    const withEpoch = {
      requestId: "req-1",
      sessionId: "session-1",
      expectedBranchEpoch: 3,
      type: "submit_actions",
      payload: {
        actions: [{ kind: "say", text: "hello" }],
        branchFromNodeId: "node-1",
        beforeNodeId: "node-2",
      },
    };
    expect(validateActionRequest(withEpoch)).toEqual({
      ok: true,
      value: withEpoch,
    });
    expect(
      validateActionRequest({ ...withEpoch, expectedBranchEpoch: 0 }).ok,
    ).toBe(true);
    for (const badEpoch of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2"]) {
      expect(
        validateActionRequest({ ...withEpoch, expectedBranchEpoch: badEpoch })
          .ok,
      ).toBe(false);
    }
    expect(
      validateActionRequest({
        requestId: "req-2",
        sessionId: "session-1",
        type: "submit_actions",
        payload: {
          actions: [{ kind: "say", text: "hello" }],
          beforeNodeId: "node-2",
        },
      }).ok,
    ).toBe(false);
  });

  it("parses and narrows an action request", () => {
    const parsed = validateActionRequest({
      requestId: "req-1",
      sessionId: "session-1",
      type: "retry_runtime",
      payload: { runtimeId: "plugin/story" },
    });

    expect(parsed).toEqual({
      ok: true,
      value: {
        requestId: "req-1",
        sessionId: "session-1",
        type: "retry_runtime",
        payload: { runtimeId: "plugin/story" },
      },
    });
  });

  it("rejects mismatched action types and payloads", () => {
    expect(
      actionRequestSchema.safeParse({
        requestId: "req-1",
        sessionId: "session-1",
        type: "submit_actions",
        payload: { command: "look" },
      }).success,
    ).toBe(false);
    expect(
      actionRequestSchema.safeParse({
        requestId: "req-2",
        sessionId: "session-1",
        type: "start_session",
      }).success,
    ).toBe(false);
  });

  it("validates the common error and SSE envelopes", () => {
    expect(
      apiErrorResponseSchema.parse({
        error: "Session is busy",
        code: "session_busy",
        details: { retry: true },
      }),
    ).toEqual({
      error: "Session is busy",
      code: "session_busy",
      details: { retry: true },
    });

    expect(
      sseEnvelopeSchema.safeParse({
        type: "runtime.completed",
        requestId: "req-1",
        traceId: "trace-1",
        sessionId: "session-1",
        turnId: "turn-1",
        flowId: "trace-1",
        seq: -1,
        timestamp: "2026-09-04T00:00:00.000Z",
        payload: {},
      }).success,
    ).toBe(false);
  });

  it("keeps world create input and world response types distinct", () => {
    expect(worldCreateRequestSchema.parse({ name: "New World" })).toEqual({
      name: "New World",
    });
    expect(
      worldWireRecordSchema.safeParse({
        id: "world-1",
        name: { en: "World" },
        description: "Description",
        createdAt: "2026-09-04T00:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  it("validates canonical plugin discovery and world-plan responses", () => {
    expect(
      apiListResponseSchema(pluginSummarySchema).parse({ items: [plugin] }),
    ).toEqual({ items: [plugin] });

    expect(
      worldPluginPlanSchema.safeParse({
        worldId: "world-1",
        packs: [],
        selection: {
          requestedPluginIds: ["dice-check"],
          requiredContracts: ["action-check@1"],
        },
        defaultPluginIds: ["memory"],
        diagnostics: [
          { code: "missing-plugin", path: "plugins[0]", pluginId: "absent" },
          {
            code: "missing-plugin",
            path: "packs",
            pluginId: "absent",
            packId: "p",
          },
        ],
      }).success,
    ).toBe(true);
  });

  it("preserves explicitly public labels in world data omission notices", () => {
    const dataNotices = [
      {
        level: "warning",
        code: "receiver-missing",
        publicLabel: "Starting notes",
        message: "This data has no plugin to receive it.",
      },
    ];
    expect(
      worldPluginPlanSchema.parse({
        worldId: "world-1",
        packs: [],
        selection: {
          requestedPluginIds: [],
          requiredContracts: [],
          requiredDataContracts: ["notes@1"],
        },
        defaultPluginIds: [],
        diagnostics: [],
        dataNotices,
      }).dataNotices,
    ).toEqual(dataNotices);
  });

  it.each(["verified", "modified", "no-receipt", "unreadable"] as const)(
    "preserves community source trust with %s integrity in discovery",
    (integrity) => {
      const community = {
        ...plugin,
        source: "community",
        trust: {
          source:
            integrity === "no-receipt"
              ? null
              : "https://github.com/example/plugins",
          trustedSource: integrity === "verified",
          integrity,
          autoApproved: integrity === "verified",
        },
      };
      const response = { items: [plugin, community] };
      expect(
        apiListResponseSchema(pluginSummarySchema).parse(response),
      ).toEqual(response);
    },
  );

  it.each([
    { integrity: "unknown" },
    { source: 1 },
    { trustedSource: "true" },
    { autoApproved: undefined },
    { extra: true },
  ])("rejects malformed community source trust: %j", (invalid) => {
    expect(
      pluginSummarySchema.safeParse({
        ...plugin,
        source: "community",
        trust: {
          source: null,
          trustedSource: false,
          integrity: "no-receipt",
          autoApproved: false,
          ...invalid,
        },
      }).success,
    ).toBe(false);
  });

  it.each([
    { stage: "pre-turn", trigger: { type: "auto", topic: "" } },
    { trigger: { type: "manual", topic: "" } },
    {
      stage: "pre-turn",
      every: 2,
      trigger: {
        startTurn: 1,
        cooldownTurns: 0,
        maxTriggerCount: 1,
      },
    },
    { trigger: { type: "event", topic: "memory.updated" } },
  ])(
    "accepts authored trigger declarations in discovery: $trigger.type",
    (input) => {
      const manifest = runtimeAuthoringManifestSchema.parse({
        description: "Memory plugin",
        schedule: input,
      }).schedule;
      const response = {
        items: [
          {
            ...plugin,
            runtimes: [
              {
                ...plugin.runtimes[0],
                stage: manifest?.stage,
                // The loader fills in the default type and moves `every`
                // into the compiled trigger.
                trigger: {
                  ...manifest?.trigger,
                  type: manifest?.trigger?.type ?? "auto",
                  ...(manifest?.every !== undefined
                    ? { every: manifest.every }
                    : {}),
                },
              },
            ],
          },
        ],
      };

      expect(
        apiListResponseSchema(pluginSummarySchema).parse(response),
      ).toEqual(response);
    },
  );

  it("rejects a zero startTurn in both authoring and discovery", () => {
    const trigger = { type: "auto", startTurn: 0 };
    expect(
      runtimeAuthoringManifestSchema.safeParse({
        description: "Memory plugin",
        schedule: { stage: "pre-turn", trigger },
      }).success,
    ).toBe(false);
    expect(
      pluginSummarySchema.safeParse({
        ...plugin,
        runtimes: [{ ...plugin.runtimes[0], trigger }],
      }).success,
    ).toBe(false);
  });
});

it.each([
  "dimension_provider_required",
  "missing-provider",
  "single-provider-conflict",
])("preserves the plugin toggle error code %s", (code) => {
  expect(apiErrorResponseSchema.parse({ error: "Rejected", code }).code).toBe(
    code,
  );
});

it.each(["declarative", "code", "unknown"])(
  "requires the host execution mode and accepts %s",
  (executionMode) => {
    const summary = { ...plugin, executionMode };
    expect(pluginSummarySchema.parse(summary).executionMode).toBe(
      executionMode,
    );
    const { executionMode: _mode, ...missing } = summary;
    expect(pluginSummarySchema.safeParse(missing).success).toBe(false);
    expect(
      pluginSummarySchema.safeParse({ ...summary, executionMode: "trusted" })
        .success,
    ).toBe(false);
  },
);
