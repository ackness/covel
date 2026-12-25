import type { ViewBlock } from "../messages.ts";
import { isAssetId } from "./assets.ts";

const WORLD_AUDIO = /^[\w-]+\/[\w-]+(?:\.[\w-]+)*\.(?:ogg|mp3|wav|webm)$/;
const listeners = new Set<() => void>();
const notify = () => { for (const fn of listeners) fn(); };
const halt = (audio: HTMLAudioElement) => (audio.pause(), audio.removeAttribute("src"), audio.load());
/** Resolves a safe same-origin audio URL for a world file or stored asset id. */
export const soundSrc = (ref: string): string | null =>
  isAssetId(ref) ? `/assets/${encodeURIComponent(ref)}` : WORLD_AUDIO.test(ref) ? `/worlds/${ref}` : null;
export const isSoundEnabled = (): boolean => localStorage.getItem("soundEnabled") === "1";
export function getSoundVolume(): number {
  const raw = localStorage.getItem("soundVolume")?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.6;
}
export const setSoundEnabled = (enabled: boolean): void => (localStorage.setItem("soundEnabled", enabled ? "1" : "0"), notify());
export const setSoundVolume = (volume: number): void =>
  (localStorage.setItem("soundVolume", String(Math.round(Math.min(1, Math.max(0, volume)) * 100) / 100)), notify());

/** Manages one looping scene track and live one-shot sounds for an open game. */
export function createSoundPlayer(signal: AbortSignal) {
  let desiredLoop: string | null = null;
  let loopAudio: HTMLAudioElement | undefined;
  let loopUrl = "";
  let retryPending = false;
  const oneshots = new Set<HTMLAudioElement>();

  const syncDataset = () => {
    const data = document.documentElement.dataset;
    if (signal.aborted) return (delete data.sound, delete data.musicTrack);
    const enabled = isSoundEnabled();
    data.sound = !enabled ? "off" : loopAudio && loopUrl && !loopAudio.paused ? "playing" : "on";
    if (enabled && desiredLoop) data.musicTrack = desiredLoop;
    else delete data.musicTrack;
  };
  const stopLoop = () => {
    if (loopAudio) (halt(loopAudio), loopAudio = undefined, loopUrl = "");
    retryPending = false;
  };
  const tryPlay = (audio: HTMLAudioElement) =>
    void audio.play().then(
      () => { if (audio === loopAudio) (retryPending = false, syncDataset()); },
      () => { if (audio === loopAudio && !signal.aborted && isSoundEnabled() && !audio.error) (retryPending = true, syncDataset()); },
    );
  const applyLoop = () => {
    if (signal.aborted) return;
    if (!isSoundEnabled()) return (stopLoop(), oneshots.forEach(halt), oneshots.clear(), syncDataset());
    const vol = getSoundVolume();
    for (const a of oneshots) a.volume = vol;
    if (!desiredLoop) return (stopLoop(), syncDataset());
    if (loopAudio && loopUrl === desiredLoop) {
      loopAudio.volume = vol;
      if (loopAudio.paused && !retryPending && !loopAudio.error) tryPlay(loopAudio);
      return syncDataset();
    }
    stopLoop();
    const audio = Object.assign(new Audio(), { loop: true, preload: "auto", volume: vol });
    audio.onerror = () => { if (audio === loopAudio) syncDataset(); };
    audio.src = desiredLoop;
    loopAudio = audio;
    loopUrl = desiredLoop;
    syncDataset();
    tryPlay(audio);
  };

  const resume = () => { if (retryPending && loopAudio && isSoundEnabled()) tryPlay(loopAudio); };
  addEventListener("pointerdown", resume, { signal });
  addEventListener("keydown", resume, { signal });
  listeners.add(applyLoop);
  signal.addEventListener("abort", () => (listeners.delete(applyLoop), stopLoop(), oneshots.forEach(halt), oneshots.clear(), syncDataset()), { once: true });
  syncDataset();

  return {
    setLoop(views: ViewBlock[]) {
      desiredLoop = views.reduce<string | null>((hit, v) => hit ?? (v.block.type === "sound" && v.block.loop ? soundSrc(v.block.asset) : null), null);
      applyLoop();
    },
    playOnce(asset: string) {
      const src = !signal.aborted && isSoundEnabled() ? soundSrc(asset) : null;
      if (!src) return;
      const audio = Object.assign(new Audio(), { volume: getSoundVolume() });
      const done = () => oneshots.delete(audio);
      audio.onended = audio.onerror = done;
      audio.src = src;
      oneshots.add(audio);
      void audio.play().catch(done);
    },
  };
}
