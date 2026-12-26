type Store = { getItem(key: string): string | null; setItem(key: string, value: string): void };

export const VISIBLE_LIMITS = ["all", 10, 20, 50, 100] as const;
export type VisibleMessages = (typeof VISIBLE_LIMITS)[number];
export type ReadingPrefs = { streamText: boolean; updatesOpen: boolean; visibleMessages: VisibleMessages };

const defaultStore = (): Store | undefined => (typeof localStorage !== "undefined" ? localStorage : undefined);

export function parseVisibleMessages(raw: unknown): VisibleMessages | undefined {
  if (raw === "all") return "all";
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return value === 10 || value === 20 || value === 50 || value === 100 ? value : undefined;
}

export function readReadingPrefs(store: Store | undefined = defaultStore()): ReadingPrefs {
  return {
    streamText: store?.getItem("streamText") !== "0",
    updatesOpen: store?.getItem("updatesOpen") === "1",
    visibleMessages: parseVisibleMessages(store?.getItem("visibleMessages")) ?? "all",
  };
}

export function setReadingPref<K extends keyof ReadingPrefs>(key: K, value: ReadingPrefs[K], store: Store | undefined = defaultStore()): void {
  store?.setItem(key, key === "visibleMessages" ? String(value) : value ? "1" : "0");
  if (typeof dispatchEvent === "function") dispatchEvent(new Event("covel:reading"));
}

const AUTO_LONG_THRESHOLD = 120;
const AUTO_LONG_WINDOW = 100;

export function visibleWindow(total: number, limit: VisibleMessages, extra = 0): { start: number; hidden: number } {
  if (total <= 0) return { start: 0, hidden: 0 };
  if (limit === "all") {
    if (total <= AUTO_LONG_THRESHOLD) return { start: 0, hidden: 0 };
    const keep = AUTO_LONG_WINDOW + Math.max(0, Math.trunc(extra));
    const start = Math.max(0, total - keep);
    return { start, hidden: start };
  }
  const keep = limit + Math.max(0, Math.trunc(extra));
  const start = Math.max(0, total - keep);
  return { start, hidden: start };
}
