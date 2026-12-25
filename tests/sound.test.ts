import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createSoundPlayer, getSoundVolume, isSoundEnabled, setSoundEnabled, setSoundVolume } from "../web/shared/sound.ts";

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

type EnvState = {
  reducedMotion: boolean;
  audios: FakeAudio[];
  storage: Map<string, string>;
  dataset: Record<string, string>;
  events: Map<string, Set<(e: Event) => void>>;
};

class FakeAudio {
  src = "";
  loop = false;
  preload = "";
  paused = true;
  error: unknown = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly volumes: number[] = [];
  private _volume = 1;

  constructor(env: EnvState) {
    env.audios.push(this);
  }

  get volume() { return this._volume; }
  set volume(v: number) {
    this._volume = v;
    this.volumes.push(Math.round(v * 1000) / 1000);
  }

  play(): Promise<void> {
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
  }

  removeAttribute(name: string): void {
    if (name === "src") this.src = "";
  }

  load(): void {}
}

function installFakeDom(reducedMotion = false) {
  const env: EnvState = { reducedMotion, audios: [], storage: new Map(), dataset: {}, events: new Map() };
  const saved = {
    localStorage: globalThis.localStorage,
    document: globalThis.document,
    Audio: globalThis.Audio,
    matchMedia: globalThis.matchMedia,
    addEventListener: globalThis.addEventListener,
  };

  Object.assign(globalThis, {
    localStorage: {
      getItem: (k: string) => env.storage.get(k) ?? null,
      setItem: (k: string, v: string) => { env.storage.set(k, v); },
    },
    document: { documentElement: { dataset: env.dataset } },
    Audio: class extends FakeAudio {
      constructor() { super(env); }
    },
    matchMedia: () => ({ matches: env.reducedMotion }),
    addEventListener: (type: string, fn: (e: Event) => void, opts?: { signal?: AbortSignal }) => {
      let set = env.events.get(type);
      if (!set) env.events.set(type, (set = new Set()));
      set.add(fn);
      opts?.signal?.addEventListener("abort", () => set?.delete(fn), { once: true });
    },
  });

  return {
    env,
    dispatch(type: string, detail?: unknown) {
      const ev = { type, detail } as unknown as Event;
      for (const fn of [...(env.events.get(type) ?? [])]) fn(ev);
    },
    restore() {
      Object.assign(globalThis, saved);
    },
  };
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

describe("web/shared/sound", () => {
  test("ramps BGM deterministically by elapsed time on start, track switch, silence, and mid-ramp cancel", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const dom = installFakeDom(false);
    cleanup = dom.restore;
    setSoundEnabled(true);
    setSoundVolume(0.8);
    assert.equal(isSoundEnabled(), true);
    assert.equal(getSoundVolume(), 0.8);

    const ac = new AbortController();
    const player = createSoundPlayer(ac.signal);

    player.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], true);
    assert.equal(dom.env.audios.length, 1);
    const first = dom.env.audios[0]!;
    assert.equal(first.volumes[0], 0);

    await flushMicrotasks();
    t.mock.timers.tick(30);
    assert.ok(Math.abs(first.volume - 0.08) < 0.005, `expected ~0.08 at 30ms, got ${first.volume}`);
    t.mock.timers.tick(120);
    assert.ok(Math.abs(first.volume - 0.4) < 0.005, `expected ~0.4 at 150ms, got ${first.volume}`);

    // Unchanged-track views SSE mid-fade must NOT snap the active 300ms fade.
    player.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], false);
    assert.ok(Math.abs(first.volume - 0.4) < 0.005, "unchanged syncViews must not snap active fade");

    t.mock.timers.tick(150);
    assert.equal(first.paused, false);
    assert.equal(first.volume, 0.8);
    assert.equal(dom.env.dataset.sound, "playing");
    assert.equal(dom.env.dataset.musicTrack, "/worlds/bay/calm.wav");

    // Switch track: old fades out and halts at 300ms, new fades in smoothly.
    player.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/tense.wav", loop: true } }], true);
    assert.equal(dom.env.audios.length, 2);
    const second = dom.env.audios[1]!;
    assert.equal(second.volumes[0], 0);
    assert.equal(first.paused, false, "old track fades out before halting");

    await flushMicrotasks();
    t.mock.timers.tick(150);
    assert.ok(Math.abs(first.volume - 0.4) < 0.005, `old track should be ~0.4 at 150ms, got ${first.volume}`);
    assert.ok(Math.abs(second.volume - 0.4) < 0.005, `new track should be ~0.4 at 150ms, got ${second.volume}`);

    t.mock.timers.tick(150);
    assert.equal(first.paused, true);
    assert.equal(first.src, "");
    assert.equal(second.volume, 0.8);
    assert.equal(dom.env.dataset.musicTrack, "/worlds/bay/tense.wav");

    // Mid-ramp cancel during fade-out on abort halts cleanly without trailing timer ticks.
    player.syncViews([], true);
    t.mock.timers.tick(150);
    assert.ok(Math.abs(second.volume - 0.4) < 0.005);
    ac.abort();
    const volCountAfterAbort = second.volumes.length;
    assert.equal(second.paused, true);
    assert.equal(second.src, "");
    t.mock.timers.tick(300);
    assert.equal(second.volumes.length, volCountAfterAbort, "aborted ramp must not keep firing ticks");
  });

  test("ducks BGM to 25% across overlapping speech and media sources and restores smoothly afterwards", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const dom = installFakeDom(false);
    cleanup = dom.restore;
    setSoundEnabled(true);
    setSoundVolume(0.8);

    const ac = new AbortController();
    const player = createSoundPlayer(ac.signal);
    player.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], true);
    await flushMicrotasks();
    t.mock.timers.tick(300);

    const bgm = dom.env.audios[0]!;
    assert.equal(bgm.volume, 0.8);

    player.setSpeechActive(true);
    assert.equal(dom.env.dataset.soundDucked, "1");
    t.mock.timers.tick(150);
    assert.ok(Math.abs(bgm.volume - 0.5) < 0.01, `expected midpoint ~0.5 at 150ms, got ${bgm.volume}`);
    t.mock.timers.tick(150);
    assert.ok(Math.abs(bgm.volume - 0.2) < 0.005, `expected ducked volume 0.2 at 300ms, got ${bgm.volume}`);

    // Overlapping MediaView duck source keeps BGM ducked even after speech ends.
    dom.dispatch("covel:media-duck", { id: "media-1", active: true });
    player.setSpeechActive(false);
    assert.equal(dom.env.dataset.soundDucked, "1");
    t.mock.timers.tick(300);
    assert.ok(Math.abs(bgm.volume - 0.2) < 0.005);

    // Stopping the last duck source restores smoothly back to 0.8.
    dom.dispatch("covel:media-duck", { id: "media-1", active: false });
    assert.equal(dom.env.dataset.soundDucked, undefined);
    t.mock.timers.tick(150);
    assert.ok(Math.abs(bgm.volume - 0.5) < 0.01);
    t.mock.timers.tick(150);
    assert.ok(Math.abs(bgm.volume - 0.8) < 0.005, `expected restored volume 0.8, got ${bgm.volume}`);

    ac.abort();
    assert.equal(dom.env.dataset.sound, undefined);
    assert.equal(dom.env.dataset.soundDucked, undefined);
  });

  test("respects prefers-reduced-motion and halts immediately when muted", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const dom = installFakeDom(true);
    cleanup = dom.restore;
    setSoundEnabled(true);
    setSoundVolume(0.6);

    const ac = new AbortController();
    const player = createSoundPlayer(ac.signal);
    player.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], true);
    await flushMicrotasks();

    const bgm = dom.env.audios[0]!;
    assert.equal(bgm.volume, 0.6, "reduced motion starts directly at target volume");
    player.setSpeechActive(true);
    assert.ok(Math.abs(bgm.volume - 0.15) < 0.005, "reduced motion ducks immediately");

    // Disable reduced motion and verify mute still halts instantaneously.
    dom.env.reducedMotion = false;
    setSoundEnabled(false);
    assert.equal(bgm.paused, true);
    assert.equal(bgm.src, "");
    assert.equal(dom.env.dataset.sound, "off");
    assert.equal(dom.env.dataset.soundDucked, undefined);

    ac.abort();
  });
});
