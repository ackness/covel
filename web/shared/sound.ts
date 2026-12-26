import type { ViewBlock } from "../messages.ts";
import { isAssetId, isAssetReady, waitForAsset } from "./assets-core.ts";

const WORLD_AUDIO = /^[\w-]+\/[\w-]+(?:\.[\w-]+)*\.(?:ogg|mp3|wav|webm)$/;
const FADE_MS = 300;
const FADE_STEP_MS = 30;
const DUCK_FACTOR = 0.25;
const listeners = new Set<() => void>();
const fadeTimers = new WeakMap<HTMLAudioElement, ReturnType<typeof setInterval>>();
type ActiveSpeech = { token: symbol; audio: HTMLAudioElement; onStop?: () => void };
let activeSpeech: ActiveSpeech | null = null;
const clampVol = (v: number) => Math.min(1, Math.max(0, v));
const notify = () => {
  if (activeSpeech) activeSpeech.audio.volume = effectiveSoundVolume();
  for (const fn of listeners) fn();
};
const reducedMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const clearFade = (audio: HTMLAudioElement) => {
  const id = fadeTimers.get(audio);
  if (id !== undefined) (clearInterval(id), fadeTimers.delete(audio));
};
const halt = (audio: HTMLAudioElement) => (clearFade(audio), audio.pause(), audio.removeAttribute("src"), audio.load());
function rampVolume(audio: HTMLAudioElement, target: number, ms: number, onDone?: () => void): void {
  clearFade(audio);
  const to = clampVol(target);
  const from = clampVol(audio.volume);
  if (ms <= 0 || reducedMotion() || Math.abs(to - from) < 0.005) {
    audio.volume = to;
    onDone?.();
    return;
  }
  const startedAt = Date.now();
  const id = setInterval(() => {
    const progress = Math.min(1, (Date.now() - startedAt) / ms);
    if (progress >= 1) {
      clearFade(audio);
      audio.volume = to;
      onDone?.();
      return;
    }
    audio.volume = clampVol(from + (to - from) * progress);
  }, FADE_STEP_MS);
  fadeTimers.set(audio, id);
}
/** Resolves a safe same-origin audio URL for a world file or stored asset id. */
export const soundSrc = (ref: string): string | null =>
  isAssetId(ref) ? `/assets/${encodeURIComponent(ref)}` : WORLD_AUDIO.test(ref) ? `/worlds/${ref}` : null;
export const isSoundEnabled = (): boolean => localStorage.getItem("soundEnabled") === "1";
export function getSoundVolume(): number {
  const raw = localStorage.getItem("soundVolume")?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.6;
}
export const effectiveSoundVolume = (): number => (isSoundEnabled() ? getSoundVolume() : 0);
export const setSoundEnabled = (enabled: boolean): void => (localStorage.setItem("soundEnabled", enabled ? "1" : "0"), notify());
export const setSoundVolume = (volume: number): void =>
  (localStorage.setItem("soundVolume", String(Math.round(Math.min(1, Math.max(0, volume)) * 100) / 100)), notify());
export function subscribeSoundPrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const dispatchSpeechDuck = (active: boolean) => {
  if (typeof dispatchEvent === "function" && typeof CustomEvent === "function") {
    dispatchEvent(new CustomEvent("covel:media-duck", { detail: { id: "covel-exclusive-speech", active } }));
  }
};

/** Stops the active TTS narration (optionally scoped to its playback token) and releases BGM ducking cleanly. */
export function stopExclusiveSpeech(token?: symbol): void {
  if (!activeSpeech || (token !== undefined && activeSpeech.token !== token)) return;
  const prev = activeSpeech;
  activeSpeech = null;
  prev.audio.onended = prev.audio.onerror = null;
  prev.audio.pause(); prev.audio.removeAttribute("src"); prev.audio.load();
  dispatchSpeechDuck(false);
  prev.onStop?.();
}

/** Exclusive TTS slot shared by Story and Stage: never overlaps voices, tracks mute/volume live, and ducks BGM safely. */
export function playExclusiveSpeech(
  src: string,
  handlers: { onEnded?: () => void; onError?: () => void; onStop?: () => void } = {},
): { token: symbol; ready: Promise<void> } {
  stopExclusiveSpeech();
  const token = Symbol("speech");
  const audio = Object.assign(new Audio(src), { volume: effectiveSoundVolume() });
  activeSpeech = { token, audio, onStop: handlers.onStop };
  const release = (cb?: () => void) => {
    if (activeSpeech?.token !== token) return;
    activeSpeech = null;
    audio.onended = audio.onerror = null;
    dispatchSpeechDuck(false);
    cb?.();
  };
  audio.onended = () => release(handlers.onEnded);
  audio.onerror = () => release(handlers.onError);
  dispatchSpeechDuck(true);
  const ready = audio.play().catch((err) => { release(); throw err; });
  return { token, ready };
}

/** Manages one looping scene track and live one-shot sounds for an open game. */
export function createSoundPlayer(signal: AbortSignal) {
  let desiredLoopRef: string | null = null;
  let waitingRef: string | null = null;
  let lastOnceKey = "";
  let loopAudio: HTMLAudioElement | undefined;
  let loopUrl = "";
  let retryPending = false;
  const duckSources = new Set<string>();
  let loopWait: AbortController | undefined;
  let sceneOnceWait: AbortController | undefined;
  const onceWaits = new Set<AbortController>();
  const oneshots = new Set<HTMLAudioElement>();
  const fadingOut = new Set<HTMLAudioElement>();

  const isDucked = () => duckSources.size > 0;
  const targetLoopVol = () => clampVol(getSoundVolume() * (isDucked() ? DUCK_FACTOR : 1));
  const haltFading = () => { for (const a of fadingOut) halt(a); fadingOut.clear(); };
  const abortLoopWait = () => { if (loopWait) (loopWait.abort(), loopWait = undefined, waitingRef = null); };
  const abortSceneOnceWait = () => { if (sceneOnceWait) (sceneOnceWait.abort(), sceneOnceWait = undefined); };
  const abortOnceWaits = () => { abortSceneOnceWait(); for (const ac of onceWaits) ac.abort(); onceWaits.clear(); };
  const syncDataset = () => {
    const data = document.documentElement.dataset;
    if (signal.aborted) return (delete data.sound, delete data.musicTrack, delete data.soundDucked);
    const enabled = isSoundEnabled();
    const url = desiredLoopRef ? soundSrc(desiredLoopRef) : null;
    data.sound = !enabled ? "off" : loopAudio && loopUrl && !loopAudio.paused ? "playing" : "on";
    if (enabled && url) data.musicTrack = url;
    else delete data.musicTrack;
    if (enabled && isDucked() && loopAudio) data.soundDucked = "1";
    else delete data.soundDucked;
  };
  const stopLoop = (fade = false) => {
    abortLoopWait();
    if (loopAudio) {
      const old = loopAudio;
      loopAudio = undefined;
      loopUrl = "";
      if (fade && !old.paused) {
        fadingOut.add(old);
        rampVolume(old, 0, FADE_MS, () => { fadingOut.delete(old); halt(old); });
      } else {
        halt(old);
      }
    }
    retryPending = false;
  };
  const tryPlay = (audio: HTMLAudioElement, fadeIn = false) =>
    void audio.play().then(
      () => {
        if (audio !== loopAudio) return;
        retryPending = false;
        if (fadeIn) rampVolume(audio, targetLoopVol(), FADE_MS);
        syncDataset();
      },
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
  const applyLoop = (syncVolume = true) => {
    if (signal.aborted) return;
    if (!isSoundEnabled()) return (haltFading(), stopLoop(false), abortOnceWaits(), oneshots.forEach(halt), oneshots.clear(), syncDataset());
    const vol = getSoundVolume();
    for (const a of oneshots) a.volume = vol;
    const url = desiredLoopRef ? soundSrc(desiredLoopRef) : null;
    if (!desiredLoopRef || !url) return (stopLoop(true), syncDataset());
    if (loopAudio && loopUrl === url) {
      if (syncVolume || !fadeTimers.has(loopAudio)) rampVolume(loopAudio, targetLoopVol(), 0);
      if (loopAudio.paused && !retryPending && !loopAudio.error) tryPlay(loopAudio);
      return syncDataset();
    }
    if (isAssetId(desiredLoopRef) && !isAssetReady(desiredLoopRef)) {
      if (waitingRef === desiredLoopRef) return syncDataset();
      stopLoop(true);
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
    stopLoop(true);
    const audio = Object.assign(new Audio(), { loop: true, preload: "auto", volume: reducedMotion() ? targetLoopVol() : 0 });
    audio.onerror = () => { if (audio === loopAudio) syncDataset(); };
    audio.src = url;
    loopAudio = audio;
    loopUrl = url;
    syncDataset();
    tryPlay(audio, true);
  };

  const setDuckSource = (source: string, active: boolean) => {
    if (signal.aborted) return;
    const wasDucked = isDucked();
    if (active) duckSources.add(source);
    else duckSources.delete(source);
    if (wasDucked !== isDucked()) {
      if (loopAudio && isSoundEnabled()) rampVolume(loopAudio, targetLoopVol(), FADE_MS);
      syncDataset();
    }
  };
  const onMediaDuck = (e: Event) => {
    const detail = (e as CustomEvent<{ id?: string; active?: boolean }>).detail;
    if (detail) setDuckSource(detail.id || "media", Boolean(detail.active));
  };
  const onPrefsChange = () => applyLoop(true);
  const resume = () => { if (retryPending && loopAudio && isSoundEnabled()) tryPlay(loopAudio, true); };
  addEventListener("pointerdown", resume, { signal });
  addEventListener("keydown", resume, { signal });
  addEventListener("covel:media-duck", onMediaDuck, { signal });
  listeners.add(onPrefsChange);
  signal.addEventListener("abort", () => (listeners.delete(onPrefsChange), duckSources.clear(), haltFading(), stopLoop(false), abortOnceWaits(), oneshots.forEach(halt), oneshots.clear(), syncDataset()), { once: true });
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
      applyLoop(false);
      if (playNow) playSceneOnce(nextOnce);
    },
    setSpeechActive(active: boolean) { setDuckSource("speech", active); },
    resetScreen: abortOnceWaits,
    playOnce,
  };
}
