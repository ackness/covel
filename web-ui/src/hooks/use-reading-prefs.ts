import { useSyncExternalStore } from "react";
import { readReadingPrefs, setReadingPref, type ReadingPrefs } from "@/lib/headless.ts";

let cachedKey = "";
let cachedSnapshot: ReadingPrefs = readReadingPrefs();

function getSnapshot(): ReadingPrefs {
  const next = readReadingPrefs();
  const key = `${next.streamText ? 1 : 0}:${next.updatesOpen ? 1 : 0}:${next.visibleMessages}`;
  if (key !== cachedKey) {
    cachedKey = key;
    cachedSnapshot = next;
  }
  return cachedSnapshot;
}

function subscribe(callback: () => void): () => void {
  const onEvent = () => callback();
  addEventListener("covel:reading", onEvent);
  addEventListener("storage", onEvent);
  return () => {
    removeEventListener("covel:reading", onEvent);
    removeEventListener("storage", onEvent);
  };
}

/** Reactive subscription to V3 reading preferences stored in localStorage. */
export function useReadingPrefs() {
  const prefs = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { prefs, setReadingPref };
}
