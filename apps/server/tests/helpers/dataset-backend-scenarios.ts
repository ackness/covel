import { expect } from "vitest";
import type { DataStore } from "@covel/store";
import { datasetWriteFixture } from "./dataset-write-fixture.js";
import { bindWorld } from "../../src/world-data/v2-binder.js";
export async function datasetBackendScenario(store: DataStore) {
  const fixture = await datasetWriteFixture();
  const id = fixture.options.sessionId;
  try {
    for (const schema of [null, { type: "string" }, { type: "invalid" }]) {
      fixture.policy(["set"], schema);
      await expect(fixture.create(store)).rejects.toThrow();
      expect(await store.getSession(id)).toBeNull();
    }
    fixture.policy(["delete"]);
    await expect(fixture.create(store)).rejects.toThrow("not allowed");
    expect(await store.listCharacters(id)).toEqual([]);
    expect(await store.listSessionSeedCompletions(id)).toEqual([]);
    fixture.policy(["set", "delete"]);
    const prepared = await fixture.create(store);
    expect(await fixture.rows(store)).toHaveLength(2);
    expect(await store.listCharacters(id)).toHaveLength(1);
    expect(await store.listSessionLorebookEntries(id)).toHaveLength(1);
    expect(await store.listSessionSeedCompletions(id)).toHaveLength(3);
    await store.deletePluginData(id, "probe", "notes", "a");
    await store.withTransaction((tx) =>
      bindWorld(tx, id, prepared, fixture.options.now),
    );
    expect((await fixture.rows(store)).map((r) => r.key)).toEqual(["b"]);
    expect(await store.listSessionSeedCompletions(id)).toHaveLength(3);
  } finally {
    await fixture.cleanup();
  }
}
