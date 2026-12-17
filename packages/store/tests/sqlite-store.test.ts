import { describe, expect, it } from "vitest";
import { runStoreContractTests } from "../src/contract/store-contract.js";
import { makeSession } from "../src/contract/test-fixtures.js";
import { createSqliteStore } from "../src/sqlite/sqlite-store.js";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

runStoreContractTests("SqliteStore", () => createSqliteStore(":memory:"));

describe("SqliteStore file persistence", () => {
  it("persists committed session data across close and reopen on disk", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covel-sqlite-test-"));
    const dbPath = path.join(tmpDir, "test.db");
    const session = makeSession({ id: "sqlite-disk-reopen" });
    const first = createSqliteStore(dbPath);
    try {
      await first.createSession(session);
    } finally {
      await first.close();
    }
    const reopened = createSqliteStore(dbPath);
    try {
      expect((await reopened.getSession(session.id))?.id).toBe(session.id);
    } finally {
      await reopened.close();
    }
  });
});
