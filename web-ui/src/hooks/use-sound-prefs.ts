import { useSyncExternalStore } from "react";
import { getSoundVolume, isSoundEnabled, setSoundEnabled, setSoundVolume, subscribeSoundPrefs } from "@/lib/sound.ts";

type SoundSnapshot = { enabled: boolean; volume: number };

let cachedKey = "";
let cachedSnapshot: SoundSnapshot = { enabled: isSoundEnabled(), volume: getSoundVolume() };

function getSnapshot(): SoundSnapshot {
  const enabled = isSoundEnabled();
  const volume = getSoundVolume();
  const key = `${enabled ? 1 : 0}:${volume}`;
  if (key !== cachedKey) {
    cachedKey = key;
    cachedSnapshot = { enabled, volume };
  }
  return cachedSnapshot;
}

function subscribe(callback: () => void): () => void {
  const unsub = subscribeSoundPrefs(callback);
  const onStorage = () => callback();
  addEventListener("storage", onStorage);
  return () => {
    unsub();
    removeEventListener("storage", onStorage);
  };
}

/** Reactive subscription to V3 sound toggle and volume preferences. */
export function useSoundPrefs() {
  const prefs = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...prefs, setSoundEnabled, setSoundVolume };
}
