import "fake-indexeddb/auto";
import { locks } from "node:worker_threads";
import { afterEach, vi } from "vitest";

const noticeResetters = new Set<() => void>();
Reflect.set(
  globalThis,
  Symbol.for("covel.test.register-notice-reset"),
  (reset: () => void) => {
    noticeResetters.add(reset);
  },
);

if (typeof navigator !== "undefined") {
  // jsdom lacks Web Locks; Node >=26 provides navigator without locks.
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    get: () => locks,
  });
}

if (typeof document !== "undefined") {
  // jsdom reports navigator.language as "en-US", which would cause i18n to
  // load en-US.json before switching to zh-CN.json. Temporarily override
  // navigator.language only while @/i18n bootstraps, then restore it so
  // settings defaults like ui.locale still observe jsdom's navigator.language.
  const prevLanguage = Object.getOwnPropertyDescriptor(navigator, "language");
  Object.defineProperty(navigator, "language", {
    configurable: true,
    value: "zh-CN",
  });
  let i18n: typeof import("@/i18n").default;
  let i18nReady: Promise<unknown>;
  try {
    ({ default: i18n, i18nReady } = await import("@/i18n"));
  } finally {
    if (prevLanguage) {
      Object.defineProperty(navigator, "language", prevLanguage);
    } else {
      Reflect.deleteProperty(navigator, "language");
    }
  }
  await i18nReady;
  if (i18n.language !== "zh-CN") {
    await i18n.changeLanguage("zh-CN");
  }
}

afterEach(() => {
  for (const reset of noticeResetters) reset();
  if (vi.isFakeTimers()) vi.useRealTimers();
});
