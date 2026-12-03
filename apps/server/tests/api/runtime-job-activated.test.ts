/**
 * Background manual and event activations on the durable runtime job worker:
 * how a queued run settles its job, its writes and the followers it emits.
 */

import { describe, expect, it, vi } from "vitest";
import { makeTurnNode, makeTurnResult } from "@covel/store/testing";
import { createMemoryStore } from "@covel/store/memory";
import type { DataStore } from "@covel/store";
import { createEventBus } from "@covel/events";
import {
  createPluginRegistry,
  type FunctionHandler,
  type LoadedRuntime,
  type PluginRegistryEntry,
} from "@covel/plugin-loader";
import type { RuntimeManifest } from "@covel/shared";
import { createInProcessSessionLock } from "../../src/lib/session-lock.js";
import { enqueueActivatedRuntimeJob } from "../../src/routes/api/plugin-rpc/runtime-job-enqueue.js";
import { createTestRuntimeJobWorker } from "./__helpers/runtime-job-worker.js";
import type { GatewayOptions } from "@covel/ai-provider";
import { getRequestLlmOptions } from "../../src/request-llm-context.js";

const PLUGIN_ID = "test-activated";
const ENTRY = `${PLUGIN_ID}/entry`;
const FOLLOWER = `${PLUGIN_ID}/follower`;
const SESSION_ID = "sess-activated";

function manifest(name: string, extra: Partial<RuntimeManifest> = {}) {
  return {
    name,
    pluginId: PLUGIN_ID,
    description: "test function runtime",
    runtimeType: "function",
    outputKind: "system",
    handler: "./handler.js",
    trigger: { type: "manual" },
    ...extra,
  } as RuntimeManifest;
}

async function setup(handlers: {
  readonly entry: FunctionHandler;
  readonly follower?: FunctionHandler;
  readonly llmOptions?: GatewayOptions;
  readonly version?: string;
}) {
  const store: DataStore = createMemoryStore();
  const eventBus = createEventBus(store);
  const sessionLock = createInProcessSessionLock();
  const pluginRegistry = createPluginRegistry();
  const versioned = handlers.version ? { version: handlers.version } : {};
  const runtimes = new Map<string, LoadedRuntime>([
    [
      ENTRY,
      {
        manifest: manifest(ENTRY, versioned),
        promptTemplate: "",
        handler: handlers.entry,
      },
    ],
  ]);
  if (handlers.follower)
    runtimes.set(FOLLOWER, {
      manifest: manifest(FOLLOWER, {
        execution: "background",
        trigger: { type: "event", topic: "test-activated.ready" },
      }),
      promptTemplate: "",
      handler: handlers.follower,
    });
  const register = () =>
    pluginRegistry.register({
      id: PLUGIN_ID,
      summary: {
        id: PLUGIN_ID,
        name: PLUGIN_ID,
        description: "",
        kind: "plugin",
        runtimeCount: runtimes.size,
      },
      manifests: [...runtimes.values()].map((loaded) => ({
        runtime: { function: {} },
        manifest: loaded.manifest,
        promptTemplate: "",
        rawFrontmatter: {},
      })),
      status: "registered",
      source: "builtin",
    } as PluginRegistryEntry);
  register();
  /** What a development reload does: the same plugin under a new version. */
  const reload = (version: string) => {
    for (const [name, loaded] of runtimes)
      runtimes.set(name, {
        ...loaded,
        manifest: { ...loaded.manifest, version },
      });
    register();
  };
  const now = new Date().toISOString();
  await store.createSession({
    id: SESSION_ID,
    status: "active",
    phase: "playing",
    completedPlayerTurns: 1,
    setupRuntimes: {},
    seats: [
      { id: "main", controller: "human", role: "player", characters: "auto" },
    ],
    locale: "en-US",
    activePlugins: [PLUGIN_ID],
    metadata: {
      approvalScopeNonce: crypto.randomUUID(),
      sessionIncarnationNonce: crypto.randomUUID(),
    },
    createdAt: now,
    updatedAt: now,
  });
  const worker = createTestRuntimeJobWorker({
    store,
    eventBus,
    sessionLock,
    pluginRegistry,
    deps: {
      loadRuntime: async (m: RuntimeManifest) => runtimes.get(m.name),
      llm: {
        generate: async () => {
          throw new Error("function runtimes do not use the LLM");
        },
      },
    },
    ...(handlers.llmOptions
      ? { services: { llmOptions: handlers.llmOptions } }
      : {}),
  });
  const enqueue = async (expectFollower = false, retryFromTurnId?: string) => {
    const session = (await store.getSession(SESSION_ID))!;
    const queued = await store.withTransaction((tx) =>
      enqueueActivatedRuntimeJob(tx, {
        sessionId: SESSION_ID,
        session,
        pluginId: PLUGIN_ID,
        runtimeId: ENTRY,
        activation: "manual",
        sourceTurnId: retryFromTurnId ?? "source-turn",
        ...(retryFromTurnId ? { retryFromTurnId } : {}),
        locale: session.locale,
        ...(expectFollower ? { expectFollower } : {}),
      }),
    );
    worker.wake();
    return queued.job.jobId;
  };
  const jobs = async () =>
    new Map(
      (await store.listPluginData(SESSION_ID, PLUGIN_ID, "_runtime_jobs")).map(
        (row) => [
          row.key,
          row.value as {
            status: string;
            runtimeId: string;
            reason?: string;
            error?: string;
            origin: { activation: string };
            result?: { deferredJobs?: { jobId: string }[] };
          },
        ],
      ),
    );
  const settle = async (jobId: string, statuses: readonly string[]) => {
    for (let i = 0; i < 2_000; i++) {
      const job = (await jobs()).get(jobId);
      if (job && statuses.includes(job.status)) return job;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error(`job ${jobId} did not reach ${statuses.join("/")}`);
  };
  return { store, enqueue, jobs, settle, reload };
}

describe("activated runtime jobs", () => {
  it.each(["committed", "missing", "failed", "off-branch"] as const)(
    "validates a %s explicit source before the handler runs",
    async (source) => {
      const entry = vi.fn(async () => ({
        outcome: "success" as const,
        value: {},
      }));
      const env = await setup({ entry });
      const sourceTurnId = "retry-turn";
      if (source !== "missing") {
        await env.store.saveTurnResult(
          makeTurnResult({
            sessionId: SESSION_ID,
            turnId: sourceTurnId,
            runtimeResults: [],
            commitStatus: source === "failed" ? "failed" : "committed",
          }),
        );
      }
      if (source === "off-branch") {
        const root = makeTurnNode({ sessionId: SESSION_ID, turnIds: [] });
        await env.store.saveTurnNode(root);
        await env.store.updateSession(SESSION_ID, { activeNodeId: root.id });
      }
      const job = await env.settle(await env.enqueue(false, sourceTurnId), [
        "failed",
        "succeeded",
        "stale",
      ]);
      expect(job.status).toBe(source === "committed" ? "succeeded" : "failed");
      expect(entry).toHaveBeenCalledTimes(source === "committed" ? 1 : 0);
    },
  );

  it("commits a reported failure's writes and settles the job failed", async () => {
    const env = await setup({
      entry: async () => ({
        outcome: "success",
        value: { status: "failed", error: "provider refused the prompt" },
        effects: {
          pluginData: [{ namespace: "state", key: "last", value: "failed" }],
        },
      }),
    });
    const job = await env.settle(await env.enqueue(), ["failed"]);
    expect(job).toMatchObject({
      reason: "runtime-reported-failure",
      error: "provider refused the prompt",
    });
    expect(
      (await env.store.getPluginData(SESSION_ID, PLUGIN_ID, "state", "last"))
        ?.value,
    ).toBe("failed");
  });

  it("queues emitted followers with the entry's commit and runs them", async () => {
    let followerSaw: unknown;
    const env = await setup({
      entry: async () => ({
        outcome: "success",
        value: {},
        effects: {
          events: [{ topic: "test-activated.ready", data: { prompt: "fog" } }],
        },
      }),
      follower: async (ctx) => {
        followerSaw = (ctx.triggerEvent as { data: unknown }).data;
        return { outcome: "success", value: {} };
      },
    });
    const entry = await env.settle(await env.enqueue(true), ["succeeded"]);
    const followerJobId = entry.result?.deferredJobs?.[0]?.jobId;
    expect(followerJobId).toBeDefined();
    const follower = await env.settle(followerJobId!, ["succeeded"]);
    expect(follower).toMatchObject({
      runtimeId: FOLLOWER,
      origin: { activation: "event" },
    });
    expect(followerSaw).toEqual({ prompt: "fog" });
  });

  it("rolls back the run and queues no follower when its proposals fail", async () => {
    const env = await setup({
      entry: async () => ({
        outcome: "success",
        value: {},
        effects: {
          // A reserved namespace is rejected at commit.
          pluginData: [{ namespace: "_forbidden", key: "k", value: 1 }],
          events: [{ topic: "test-activated.ready", data: {} }],
        },
      }),
      follower: async () => ({ outcome: "success", value: {} }),
    });
    const jobId = await env.enqueue(true);
    const job = await env.settle(jobId, ["failed"]);
    expect(job.reason).toBe("execution-failed");
    expect([...(await env.jobs()).keys()]).toEqual([jobId]);
  });

  it("goes stale when the session is paused while the runtime executes", async () => {
    let release!: () => void;
    const started = Promise.withResolvers<void>();
    const env = await setup({
      entry: async () => {
        started.resolve();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          outcome: "success",
          value: {},
          effects: {
            pluginData: [{ namespace: "state", key: "late", value: true }],
          },
        };
      },
    });
    const jobId = await env.enqueue();
    await started.promise;
    await env.store.updateSession(SESSION_ID, { status: "paused" });
    release();
    await env.settle(jobId, ["stale"]);
    expect(
      await env.store.getPluginData(SESSION_ID, PLUGIN_ID, "state", "late"),
    ).toBeNull();
  });

  it("fails a background manual run that suspends, keeping none of its writes", async () => {
    const env = await setup({
      entry: async () => ({
        outcome: "suspended",
        reason: "needs the player's answer",
        effects: {
          pluginData: [{ namespace: "state", key: "asked", value: true }],
        },
      }),
    });
    const job = await env.settle(await env.enqueue(), ["failed", "succeeded"]);
    expect(job).toMatchObject({
      status: "failed",
      reason: "execution-failed",
      error: expect.stringContaining("cannot suspend"),
    });
    expect(await env.store.listSuspensions(SESSION_ID)).toEqual([]);
    expect(
      await env.store.getPluginData(SESSION_ID, PLUGIN_ID, "state", "asked"),
    ).toBeNull();
  });

  it("fails an event follower that suspends", async () => {
    const env = await setup({
      entry: async () => ({
        outcome: "success",
        value: {},
        effects: {
          events: [{ topic: "test-activated.ready", data: {} }],
        },
      }),
      follower: async () => ({ outcome: "suspended", reason: "wait" }),
    });
    const entry = await env.settle(await env.enqueue(true), ["succeeded"]);
    const followerJobId = entry.result?.deferredJobs?.[0]?.jobId;
    const follower = await env.settle(followerJobId!, ["failed", "succeeded"]);
    expect(follower).toMatchObject({
      status: "failed",
      error: expect.stringContaining("cannot suspend"),
    });
    expect(await env.store.listSuspensions(SESSION_ID)).toEqual([]);
  });

  it("goes stale when the plugin is reloaded under another version while it runs", async () => {
    let reload!: (version: string) => void;
    const env = await setup({
      version: "1.0.0",
      entry: async () => {
        reload("2.0.0");
        return {
          outcome: "success",
          value: {},
          effects: {
            pluginData: [{ namespace: "state", key: "v1", value: true }],
          },
        };
      },
    });
    reload = env.reload;
    const job = await env.settle(await env.enqueue(), [
      "stale",
      "succeeded",
      "failed",
    ]);
    expect(job.status).toBe("stale");
    expect(
      await env.store.getPluginData(SESSION_ID, PLUGIN_ID, "state", "v1"),
    ).toBeNull();
  });

  it("runs under the LLM options of the request that queued it", async () => {
    const llmOptions = {
      apiKeys: { openai: "request-key" },
      slotOverrides: { slotBindings: { image: { presetId: "custom-image" } } },
    } as unknown as GatewayOptions;
    let seen: GatewayOptions | undefined;
    const env = await setup({
      llmOptions,
      entry: async () => {
        seen = getRequestLlmOptions();
        return { outcome: "success", value: {} };
      },
    });
    await env.settle(await env.enqueue(), ["succeeded"]);
    expect(seen).toBe(llmOptions);
  });
});
