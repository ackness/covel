import { vi } from "vitest";
import { z } from "zod";
import {
  SettingsRevisionConflictError,
  SettingsStore,
  type SettingsBackendAdapter,
} from "@covel/settings";
import { READING_TARGET_KEY } from "../reading-commands.js";

export const TARGET_ENTRY = {
  key: READING_TARGET_KEY,
  schema: z.boolean(),
  default: false,
  group: "general" as const,
  widget: "toggle" as const,
  label: "Open turn updates by default",
  description: "Expand turn updates under each turn",
};

export function createVersionedHarness(
  initialEntries: Record<string, unknown> = {},
) {
  let bundle = {
    schemaVersion: 2 as const,
    revision: 1,
    savedAt: "2026-12-14T00:00:00.000Z",
    entries: structuredClone(initialEntries),
  };
  let nextWriteGate: (() => Promise<void>) | null = null;
  let injectFailure: Error | null = null;
  const saveCalls: Array<{
    entries: Record<string, unknown>;
    expectedRevision: number;
  }> = [];

  const adapter: SettingsBackendAdapter = {
    async load() {
      return structuredClone(bundle.entries);
    },
    async save(entries) {
      bundle = {
        ...bundle,
        revision: bundle.revision + 1,
        entries: structuredClone(entries),
      };
    },
    async loadSecrets() {
      return {};
    },
    async saveSecrets() {},
    async loadWithRevision() {
      return structuredClone(bundle);
    },
    async saveWithRevision(entries, expectedRevision) {
      saveCalls.push({
        entries: structuredClone(entries),
        expectedRevision,
      });
      if (nextWriteGate) {
        const waitGate = nextWriteGate;
        nextWriteGate = null;
        await waitGate();
      }
      if (injectFailure) {
        const err = injectFailure;
        injectFailure = null;
        throw err;
      }
      if (expectedRevision !== bundle.revision) {
        throw new SettingsRevisionConflictError(bundle.revision);
      }
      bundle = {
        schemaVersion: 2,
        revision: bundle.revision + 1,
        savedAt: "2026-12-14T00:00:01.000Z",
        entries: structuredClone(entries),
      };
      return structuredClone(bundle);
    },
  };

  const store = new SettingsStore(adapter);
  store.register(TARGET_ENTRY);
  store.register({
    key: "ui.developerView",
    schema: z.boolean(),
    default: false,
    group: "general",
    widget: "toggle",
    label: "Developer mode",
  });

  let activeTargetSubs = 0;
  const rawSubscribe = store.subscribe.bind(store);
  vi.spyOn(store, "subscribe").mockImplementation(((
    key: Parameters<typeof store.subscribe>[0],
    cb: Parameters<typeof store.subscribe>[1],
  ) => {
    const rawUnsub = rawSubscribe(key, cb);
    if (key === READING_TARGET_KEY) {
      activeTargetSubs += 1;
      let active = true;
      return () => {
        if (active) {
          active = false;
          activeTargetSubs -= 1;
        }
        rawUnsub();
      };
    }
    return rawUnsub;
  }) as typeof store.subscribe);

  return {
    store,
    saveCalls,
    getActiveTargetSubCount: () => activeTargetSubs,
    getBundle: () => structuredClone(bundle),
    setExternalEntries: (entries: Record<string, unknown>) => {
      bundle = {
        ...bundle,
        revision: bundle.revision + 1,
        entries: structuredClone(entries),
      };
    },
    failNextSave: (err: Error) => {
      injectFailure = err;
    },
    deferNextSave: () => {
      let releaseGate!: () => void;
      let markStarted!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      nextWriteGate = () => {
        markStarted();
        return gate;
      };
      return {
        release: releaseGate,
        started,
      };
    },
  };
}
