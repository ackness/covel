import type { ViewBlock } from "../../../web/messages.ts";
import { isAssetId, isAssetReady, waitForAsset } from "./assets.ts";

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

export const setSoundEnabled = (enabled: boolean): void => {
  localStorage.setItem("soundEnabled", enabled ? "1" : "0");
  notify();
};

export const setSoundVolume = (volume: number): void => {
  localStorage.setItem("soundVolume", String(Math.round(Math.min(1, Math.max(0, volume)) * 100) / 100));
  notify();
};

export function subscribeSoundPrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Manages one looping scene track and live one-shot sounds for an open game. */
export function createSoundPlayer(signal: AbortSignal) {
  let desiredLoopRef: string | null = null;
  let waitingRef: string | null = null;
  let lastOnceKey = "";
  let loopAudio: HTMLAudioElement | undefined;
  let loopUrl = "";
  let retryPending = false;
  let loopWait: AbortController | undefined;
  let sceneOnceWait: AbortController | undefined;
  const onceWaits = new Set<AbortController>();
  const oneshots = new Set<HTMLAudioElement>();

  const abortLoopWait = () => { if (loopWait) (loopWait.abort(), loopWait = undefined, waitingRef = null); };
  const abortSceneOnceWait = () => { if (sceneOnceWait) (sceneOnceWait.abort(), sceneOnceWait = undefined); };
  const abortOnceWaits = () => { abortSceneOnceWait(); for (const ac of onceWaits) ac.abort(); onceWaits.clear(); };

  const syncDataset = () => {
    const data = document.documentElement.dataset;
    if (signal.aborted) return (delete data.sound, delete data.musicTrack);
    const enabled = isSoundEnabled();
    const url = desiredLoopRef ? soundSrc(desiredLoopRef) : null;
    data.sound = !enabled ? "off" : loopAudio && loopUrl && !loopAudio.paused ? "playing" : "on";
    if (enabled && url) data.musicTrack = url;
    else delete data.musicTrack;
  };
  const stopLoop = () => {
    abortLoopWait();
    if (loopAudio) (halt(loopAudio), loopAudio = undefined, loopUrl = "");
    retryPending = false;
  };
  const tryPlay = (audio: HTMLAudioElement) =>
    void audio.play().then(
      () => { if (audio === loopAudio) (retryPending = false, syncDataset()); },
      () => { if (audio === loopAudio && !signal.aborted && isSoundEnabled() && !audio.error) (retryPending = true, syncDataset()); },
    );
  const startOnce = (src: string) => {
    const audio = Object.assign(new Audio(), { volume: getSoundVolume() });
    const done = () => oneshots.delete(audio);
    audio.onended = audio.onerror = done;
    audio.src = src;
    oneshots.add(audio);
    void audio.play().catch(done);
  };
  const playSceneOnce = (asset: string) => {
    const src = !signal.aborted && isSoundEnabled() ? soundSrc(asset) : null;
    if (!src) return;
    if (isAssetId(asset) && !isAssetReady(asset)) {
      abortSceneOnceWait();
      const ac = new AbortController();
      sceneOnceWait = ac;
      void waitForAsset(asset, ac.signal).then((info) => {
        if (sceneOnceWait === ac) sceneOnceWait = undefined;
        if (info?.status === "ready" && !ac.signal.aborted && !signal.aborted && isSoundEnabled() && lastOnceKey === asset) startOnce(src);
      });
      return;
    }
    startOnce(src);
  };
  const playOnce = (asset: string) => {
    const src = !signal.aborted && isSoundEnabled() ? soundSrc(asset) : null;
    if (!src) return;
    if (isAssetId(asset) && !isAssetReady(asset)) {
      const ac = new AbortController();
      onceWaits.add(ac);
      void waitForAsset(asset, ac.signal).then((info) => {
        onceWaits.delete(ac);
        if (info?.status === "ready" && !ac.signal.aborted && !signal.aborted && isSoundEnabled()) startOnce(src);
      });
      return;
    }
    startOnce(src);
  };
  const applyLoop = () => {
    if (signal.aborted) return;
    if (!isSoundEnabled()) return (stopLoop(), abortOnceWaits(), oneshots.forEach(halt), oneshots.clear(), syncDataset());
    const vol = getSoundVolume();
    for (const a of oneshots) a.volume = vol;
    const url = desiredLoopRef ? soundSrc(desiredLoopRef) : null;
    if (!desiredLoopRef || !url) return (stopLoop(), syncDataset());
    if (loopAudio && loopUrl === url) {
      loopAudio.volume = vol;
      if (loopAudio.paused && !retryPending && !loopAudio.error) tryPlay(loopAudio);
      return syncDataset();
    }
    if (isAssetId(desiredLoopRef) && !isAssetReady(desiredLoopRef)) {
      if (waitingRef === desiredLoopRef) return syncDataset();
      stopLoop();
      const ref = desiredLoopRef;
      const ac = new AbortController();
      loopWait = ac;
      waitingRef = ref;
      syncDataset();
      void waitForAsset(ref, ac.signal).then((info) => {
        if (loopWait === ac) (loopWait = undefined, waitingRef = null);
        if (info?.status === "ready" && !ac.signal.aborted && !signal.aborted && isSoundEnabled() && desiredLoopRef === ref) applyLoop();
        else syncDataset();
      });
      return;
    }
    stopLoop();
    const audio = Object.assign(new Audio(), { loop: true, preload: "auto", volume: vol });
    audio.onerror = () => { if (audio === loopAudio) syncDataset(); };
    audio.src = url;
    loopAudio = audio;
    loopUrl = url;
    syncDataset();
    tryPlay(audio);
  };

  const resume = () => { if (retryPending && loopAudio && isSoundEnabled()) tryPlay(loopAudio); };
  addEventListener("pointerdown", resume, { signal });
  addEventListener("keydown", resume, { signal });
  listeners.add(applyLoop);
  signal.addEventListener("abort", () => (listeners.delete(applyLoop), stopLoop(), abortOnceWaits(), oneshots.forEach(halt), oneshots.clear(), syncDataset()), { once: true });
  syncDataset();

  return {
    syncViews(views: ViewBlock[], fromLiveStep: boolean) {
      const loopBlock = views.find((v) => v.block.type === "sound" && v.block.loop);
      desiredLoopRef = loopBlock && loopBlock.block.type === "sound" && soundSrc(loopBlock.block.asset) ? loopBlock.block.asset : null;
      const onceBlock = views.find((v) => v.block.type === "sound" && !v.block.loop);
      const nextOnce = onceBlock && onceBlock.block.type === "sound" ? onceBlock.block.asset : "";
      if (nextOnce !== lastOnceKey) abortSceneOnceWait();
      const playNow = fromLiveStep && nextOnce !== "" && nextOnce !== lastOnceKey;
      lastOnceKey = nextOnce;
      applyLoop();
      if (playNow) playSceneOnce(nextOnce);
    },
    resetScreen: abortOnceWaits,
    playOnce,
  };
}
