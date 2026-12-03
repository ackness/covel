import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { finalizeExecution, saveAutoSnapshot } from "@covel/runtime";
import { createPluginRegistry } from "@covel/plugin-loader";
import type { SnapshotRecord } from "@covel/store";
import {
  type DataStore,
  exportSessionCheckpoint,
  replaceSessionFromCheckpoint,
} from "@covel/store";
import { createMemoryStore } from "@covel/store/memory";
import { createSqliteStore } from "@covel/store/sqlite";
import {
  makeSession,
  makeWorld,
  makeSnapshot,
  makeRuntimeExport,
} from "@covel/store/testing";
import { copyForkRuntimeExports } from "../../src/routes/api/fork-runtime-exports.js";
import { snapshotRoutes } from "../../src/routes/api/snapshots.js";
import {
  createInProcessSessionLock,
  type SessionLock,
} from "../../src/lib/session-lock.js";

afterEach(() => vi.useRealTimers());

describe.each(["memory", "sqlite"])(
  "auto snapshot export cutoff on %s",
  (backend) => {
    it("honors an empty capture even when the parent has published exports", async () => {
      const store =
        backend === "sqlite"
          ? createSqliteStore(":memory:")
          : createMemoryStore();
      try {
        for (const id of ["parent", "empty-child"])
          await store.createSession(
            makeSession({
              id,
              metadata: { sessionIncarnationNonce: crypto.randomUUID() },
            }),
          );
        const first = makeRuntimeExport({
          sessionId: "parent",
          revision: 1,
          committedAt: "2026-01-01T00:00:00.000Z",
        });
        await store.appendRuntimeExport(first);
        await store.appendRuntimeExport({
          ...first,
          revision: 2,
          committedAt: "2026-01-01T00:00:00.020Z",
        });
        const snapshot = makeSnapshot({
          sessionId: "parent",
          createdAt: "2026-01-01T00:00:00.010Z",
        });
        expect(snapshot.payload.runtimeExports).toEqual([]);
        expect(
          await copyForkRuntimeExports(store, snapshot, "empty-child"),
        ).toEqual([]);
        expect(await store.listRuntimeExports("empty-child")).toEqual([]);
      } finally {
        await store.close();
      }
    });

    it("freezes export revisions through same-millisecond writes, checkpoint transfer, and repeated forks", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const resultAt = "2026-01-01T00:00:00.000Z";
      vi.setSystemTime(resultAt);
      const store =
        backend === "sqlite"
          ? createSqliteStore(":memory:")
          : createMemoryStore();
      try {
        await store.createWorld(makeWorld({ id: "world-1" }));
        await store.createSession(
          makeSession({
            id: "parent",
            metadata: { sessionIncarnationNonce: crypto.randomUUID() },
          }),
        );
        async function publish(
          threshold: number,
          { sessionId = "parent", recordAs = "config", concealed = false } = {},
        ) {
          const outcome = await finalizeExecution({
            executionContext: {
              executionId: randomUUID(),
              origin: "manual",
              countPolicy: "none",
            },
            store,
            sessionId,
            runtimes: [
              {
                name: "producer/config",
                pluginId: "producer",
                description: "Producer runtime",
                version: "1.0.0",
                outputKind: "system",
                concealed,
                output: { recordAs, schema: "./output.json" },
              },
            ],
            results: [
              {
                pluginId: "producer",
                runtimeId: "producer/config",
                runId: randomUUID(),
                turnId: "turn",
                status: "success",
                output: { threshold },
                toolCalls: [],
              },
            ],
            turnIds: [],
            loadOutputSchema: async () => ({
              type: "object",
              required: ["threshold"],
              properties: { threshold: { type: "number" } },
            }),
          });
          expect(outcome.status).toBe("committed");
        }
        vi.setSystemTime("2026-01-01T00:00:00.010Z");
        await publish(7, { concealed: true });
        await publish(8, { recordAs: "public-config" });
        await store.appendRuntimeExport(
          makeRuntimeExport({ sessionId: "parent", recordAs: "legacy" }),
        );
        // Older JavaScript callers can still send this removed option. It must
        // not backdate a post-commit capture to the result production time.
        const options = {
          store,
          sessionId: "parent",
          turnId: "turn",
          createdAt: resultAt,
          force: true,
        };
        const snapshot = await saveAutoSnapshot(options);
        expect(snapshot!.createdAt).toBe("2026-01-01T00:00:00.010Z");
        const captured = snapshot!.payload.runtimeExports;
        expect(captured).toHaveLength(3);
        expect(captured.find((row) => row.recordAs === "config")).toMatchObject(
          {
            revision: 1,
            value: { threshold: 7 },
            concealed: true,
          },
        );
        const publicExport = captured.find(
          (row) => row.recordAs === "public-config",
        );
        expect(publicExport).toMatchObject({
          concealed: false,
          value: { threshold: 8 },
        });
        // The next publish shares the timestamp but is outside the capture.
        await publish(9);
        expect(
          await store.getLatestRuntimeExport(
            "parent",
            "producer/config",
            "config",
          ),
        ).toMatchObject({
          revision: 2,
          concealed: false,
          value: { threshold: 9 },
        });
        // No installed producer remains to classify the historical revisions.
        const pluginRegistry = createPluginRegistry();
        const app = new Hono<{
          Variables: {
            store: DataStore;
            sessionLock: SessionLock;
            pluginRegistry: typeof pluginRegistry;
          };
        }>();
        const sessionLock = createInProcessSessionLock();
        app.use("*", async (c, next) => {
          c.set("store", store);
          c.set("sessionLock", sessionLock);
          c.set("pluginRegistry", pluginRegistry);
          await next();
        });
        app.route("/api/sessions", snapshotRoutes);
        async function expectPublicSnapshot(
          sessionId: string,
          snapshotId: string,
        ) {
          const response = await app.request(
            `/api/sessions/${sessionId}/snapshots/${snapshotId}`,
          );
          expect(response.status).toBe(200);
          const { payload } = (await response.json()) as SnapshotRecord;
          const { concealed: _marker, ...value } = publicExport!;
          expect(payload.runtimeExports).toEqual([{ ...value, sessionId }]);
        }
        await expectPublicSnapshot("parent", snapshot!.id);
        const response = await app.request("/api/sessions/parent/fork", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fromSnapshotId: snapshot!.id }),
        });
        expect(response.status).toBe(201);
        const child = (await response.json()) as { sessionId: string };
        const exports = await store.listRuntimeExports(child.sessionId);
        expect(exports).toStrictEqual(
          captured.map((row) => ({ ...row, sessionId: child.sessionId })),
        );
        expect(await store.listRuntimeExports("parent")).toHaveLength(4);
        const childSnapshot = (await store.listSnapshots(child.sessionId))[0]!;
        await expectPublicSnapshot(child.sessionId, childSnapshot.id);
        const checkpoint = await exportSessionCheckpoint(
          store,
          child.sessionId,
          { revision: 1, actionId: "transfer" },
        );
        await replaceSessionFromCheckpoint(store, checkpoint);
        expect(await store.listRuntimeExports(child.sessionId)).toStrictEqual(
          exports,
        );
        await expectPublicSnapshot(child.sessionId, childSnapshot.id);
        await publish(11, { sessionId: child.sessionId });
        const second = await app.request(
          `/api/sessions/${child.sessionId}/fork`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fromSnapshotId: childSnapshot.id }),
          },
        );
        expect(second.status).toBe(201);
        const grandchild = (await second.json()) as {
          sessionId: string;
          forkSnapshotId: string;
        };
        expect(
          await store.listRuntimeExports(grandchild.sessionId),
        ).toStrictEqual(
          exports.map((row) => ({ ...row, sessionId: grandchild.sessionId })),
        );
        await expectPublicSnapshot(
          grandchild.sessionId,
          grandchild.forkSnapshotId,
        );
      } finally {
        await store.close();
      }
    });
  },
);
