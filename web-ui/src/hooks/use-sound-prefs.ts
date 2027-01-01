import { useSyncExternalStore } from "react";
import { getSoundVolume, isSoundEnabled, setSoundEnabled, setSoundVolume, subscribeSoundPrefs } from "@/lib/sound.ts";

type SoundSnapshot = { enabled: boolean; volume: number };

const readSound = (): SoundSnapshot => {
  try { return { enabled: isSoundEnabled(), volume: getSoundVolume() }; } catch { return { enabled: false, volume: 0.6 }; }
};

let cachedKey = "";
let cachedSnapshot: SoundSnapshot = readSound();

function getSnapshot(): SoundSnapshot {
  const { enabled, volume } = readSound();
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

/** Reactive subscription to sound toggle and volume preferences. */
export function useSoundPrefs() {
  const prefs = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...prefs, setSoundEnabled, setSoundVolume };
}
