import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeResult } from "@covel/shared";
import type { StoreTransaction } from "@covel/store";
import { createMemoryStore } from "@covel/store/memory";
import { makeTurnNode } from "@covel/store/testing";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createInProcessSessionLock,
  type SessionLock,
} from "../../src/lib/session-lock.js";
import { listRuntimeJobs } from "../../src/routes/api/plugin-rpc/jobs.js";
import {
  bootstrapApi,
  type ApiBootstrapResult,
} from "../../src/routes/api/bootstrap.js";
import { closeTestApi } from "../helpers/close-api.js";

const pluginId = "retry-probe";
const sessionId = "retry-source-session";
const sourceTurnId = "source-turn";

const upstreamResult: RuntimeResult = {
  pluginId,
  runtimeId: `${pluginId}/source`,
  runId: "source-run",
  turnId: sourceTurnId,
  status: "success",
  output: { text: "rolled-back upstream output" },
  canonicalValue: { value: { text: "rolled-back upstream output" } },
  toolCalls: [],
  durationMs: 1,
  timestamp: "2026-10-02T00:00:00.000Z",
};

async function writePlugin(root: string): Promise<void> {
  const dir = join(root, pluginId);
  await mkdir(join(dir, "runtimes", "source"), { recursive: true });
  await mkdir(join(dir, "runtimes", "consumer"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: pluginId, version: "1.0.0", type: "module" }),
  );
  await writeFile(
    join(dir, "PLUGIN.md"),
    `---
id: ${pluginId}
kind: plugin
description: Retry source commit fixture
version: 1.0.0
---
`,
  );
  await writeFile(
    join(dir, "runtimes", "source", "RUNTIME.md"),
    `---
description: Upstream producer
schedule:
  stage: narrative
  trigger:
    type: auto
function:
  handler: ../../source.js
---
`,
  );
  await writeFile(
    join(dir, "runtimes", "consumer", "RUNTIME.md"),
    `---
description: Downstream consumer gated on the upstream
schedule:
  stage: post-turn
  trigger:
    type: auto
  needs:
    - ${pluginId}/source
function:
  handler: ../../consumer.js
---
`,
  );
  await writeFile(
    join(dir, "source.js"),
    `export default async () => ({ outcome: "success", value: { text: "fresh" } });`,
  );
  await writeFile(
    join(dir, "consumer.js"),
    `export default async () => ({
      outcome: "success",
      value: {},
      effects: { pluginData: [{ namespace: "results", key: "ran", value: true }] },
    });`,
  );
}

describe("plugin-rpc retry source commit gate", () => {
  let root: string;
  let boot: ApiBootstrapResult | undefined;
  let store: ReturnType<typeof createMemoryStore>;
  const insideLock = new AsyncLocalStorage<string>();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "covel-retry-source-"));
    await writePlugin(join(root, "plugins"));
    store = createMemoryStore();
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
    const lock = createInProcessSessionLock();
    const sessionLock: SessionLock = {
      ...lock,
      withLock: (id, fn) => lock.withLock(id, () => insideLock.run(id, fn)),
    };
    boot = await bootstrapApi({
      sessionLock,
      pluginsDir: join(root, "plugins"),
      covelHome: join(root, "home"),
      worldsDirs: [],
      store,
      storeBackend: "memory",
      llmAdapter: {
        generate: async () => {
          throw new Error("unexpected agent generation");
        },
      },
    });
  });

  afterEach(async () => {
    await closeTestApi(boot);
    boot = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function seedSource(commitStatus: "committed" | "failed") {
    await store.saveTurnResult({
      id: crypto.randomUUID(),
      sessionId,
      turnId: sourceTurnId,
      runtimeResults: [upstreamResult],
      origin: "player",
      commitStatus,
      durationMs: 1,
      createdAt: upstreamResult.timestamp!,
    });
  }

  const retryConsumer = (expectsBackgroundFollower = false) =>
    boot!.app.request(`/api/sessions/${sessionId}/plugin-rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "runtime",
        pluginId,
        runtimeId: `${pluginId}/consumer`,
        payload: {},
        retryFromTurnId: sourceTurnId,
        expectsBackgroundFollower,
      }),
    });

  it.each([false, true])(
    "refuses a rolled-back source (queue=%s)",
    async (queue) => {
      await seedSource("failed");

      const response = await retryConsumer(queue);

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({
        code: "retry_source_not_committed",
      });
      expect(await listRuntimeJobs(store, { sessionId })).toEqual([]);
      expect(
        await store.getPluginData(sessionId, pluginId, "results", "ran"),
      ).toBeNull();
    },
  );

  it("runs the downstream retry once the source turn committed", async () => {
    await seedSource("committed");

    const query = store.queryTurnResults.bind(store);
    const lockedReads: string[] = [];
    vi.spyOn(store, "queryTurnResults").mockImplementation(
      async (id, options) => {
        if (options.turnId === sourceTurnId) {
          expect(insideLock.getStore()).toBe(sessionId);
          lockedReads.push(id);
        }
        return query(id, options);
      },
    );
    const response = await retryConsumer();

    expect(response.status, await response.clone().text()).toBe(200);
    expect(lockedReads).toEqual([sessionId]);
    expect(
      (await store.getPluginData(sessionId, pluginId, "results", "ran"))?.value,
    ).toBe(true);
  });

  it("queues an explicit committed source with its identity intact", async () => {
    await seedSource("committed");
    const transaction = store.withTransaction.bind(store);
    const operations: string[] = [];
    store.withTransaction = <T>(run: (tx: StoreTransaction) => Promise<T>) =>
      transaction((tx) =>
        run({
          ...tx,
          queryTurnResults: (id, opts) => {
            if (opts.turnId === sourceTurnId) {
              expect(insideLock.getStore()).toBe(sessionId);
              operations.push("source");
            }
            return tx.queryTurnResults(id, opts);
          },
          appendJobStatus: (status) => {
            expect(insideLock.getStore()).toBe(sessionId);
            operations.push("job");
            return tx.appendJobStatus(status);
          },
        }),
      );
    const response = await retryConsumer(true);
    expect(response.status, await response.clone().text()).toBe(202);
    expect(operations).toEqual(["source", "job"]);
    const { jobId } = await response.json();
    expect(await listRuntimeJobs(store, { sessionId })).toEqual([
      expect.objectContaining({
        jobId,
        payload: expect.objectContaining({ retryFromTurnId: sourceTurnId }),
      }),
    ]);
  });

  it("does not widen the source lookup when a branched session has no lineage", async () => {
    await seedSource("committed");
    await store.updateSession(sessionId, { activeNodeId: "missing-node" });
    const response = await retryConsumer();
    expect(response.status, await response.clone().text()).toBe(404);
    expect(await response.json()).toMatchObject({
      code: "retry_turn_not_found",
    });
  });

  it.each([false, true])(
    "rejects a sibling-branch retry before loading results or starting work (queue=%s)",
    async (queue) => {
      await seedSource("committed");
      await store.saveTurnNode(
        makeTurnNode({
          id: "root",
          sessionId,
          turnIds: [],
          activeChildId: "active",
          baseNodeId: "root",
        }),
      );
      for (const [seq, id, turnId] of [
        [0, "active", "active-turn"],
        [1, "sibling", sourceTurnId],
      ] as const) {
        await store.saveTurnNode(
          makeTurnNode({
            id,
            sessionId,
            turnId,
            turnIds: [turnId],
            parentNodeId: "root",
            checkpointKind: "delta",
            baseNodeId: "root",
            depthFromBase: 1,
            seq,
          }),
        );
      }
      await store.updateSession(sessionId, { activeNodeId: "active" });
      const query = vi.spyOn(store, "queryTurnResults");

      const response = await retryConsumer(queue);

      expect(response.status, await response.clone().text()).toBe(404);
      expect(await response.json()).toMatchObject({
        code: "retry_turn_not_found",
      });
      expect(query).not.toHaveBeenCalled();
      expect(await listRuntimeJobs(store, { sessionId })).toEqual([]);
      expect(
        await store.getPluginData(sessionId, pluginId, "results", "ran"),
      ).toBeNull();
    },
  );
});
