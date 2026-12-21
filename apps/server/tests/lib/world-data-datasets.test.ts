import { afterEach, describe, it, vi } from "vitest";
import { createMemoryStore } from "@covel/store/memory";
import { createSqliteStore } from "@covel/store/sqlite";
import { datasetBackendScenario } from "../helpers/dataset-backend-scenarios.js";
afterEach(() => vi.restoreAllMocks());

describe("world dataset destination enforcement", () => {
  it.each([
    ["memory", createMemoryStore],
    ["sqlite", () => createSqliteStore(":memory:")],
  ] as const)(
    "preserves atomic binding and seed completion on %s",
    async (_name, create) => {
      const store = create();
      try {
        await datasetBackendScenario(store);
      } finally {
        await store.close();
      }
    },
  );
});
