import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createSoundPlayer, getSoundVolume, isSoundEnabled, setSoundEnabled, setSoundVolume } from "../web/shared/sound.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type EnvState = {
  reducedMotion: boolean;
  audios: FakeAudio[];
  storage: Map<string, string>;
  dataset: Record<string, string>;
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
  const env: EnvState = { reducedMotion, audios: [], storage: new Map(), dataset: {} };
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
    addEventListener: () => {},
  });

  return {
    env,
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
  test("ramps BGM smoothly on start, cross-fades on track switch, and fades out on silence", async () => {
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

    await sleep(380);
    assert.equal(first.paused, false);
    assert.equal(first.volume, 0.8);
    assert.ok(first.volumes.length >= 4, `expected smooth fade-in steps, got ${first.volumes.length}`);
    assert.equal(dom.env.dataset.sound, "playing");
    assert.equal(dom.env.dataset.musicTrack, "/worlds/bay/calm.wav");

    // Switch track: old fades out and halts, new fades in smoothly.
    player.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/tense.wav", loop: true } }], true);
    assert.equal(dom.env.audios.length, 2);
    const second = dom.env.audios[1]!;
    assert.equal(second.volumes[0], 0);
    assert.equal(first.paused, false, "old track fades out before halting");

    await sleep(380);
    assert.equal(first.paused, true);
    assert.equal(first.src, "");
    assert.equal(second.volume, 0.8);
    assert.equal(dom.env.dataset.musicTrack, "/worlds/bay/tense.wav");

    // Clear track: fades out cleanly.
    player.syncViews([], true);
    await sleep(380);
    assert.equal(second.paused, true);
    assert.equal(second.src, "");
    assert.equal(dom.env.dataset.musicTrack, undefined);

    ac.abort();
  });

  test("ducks BGM to 25% during speech and restores smoothly afterwards", async () => {
    const dom = installFakeDom(false);
    cleanup = dom.restore;
    setSoundEnabled(true);
    setSoundVolume(0.8);

    const ac = new AbortController();
    const player = createSoundPlayer(ac.signal);
    player.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], true);
    await sleep(380);

    const bgm = dom.env.audios[0]!;
    assert.equal(bgm.volume, 0.8);
    const beforeCount = bgm.volumes.length;

    player.setSpeechActive(true);
    assert.equal(dom.env.dataset.soundDucked, "1");
    await sleep(380);
    assert.ok(Math.abs(bgm.volume - 0.2) < 0.01, `expected ducked volume ~0.2, got ${bgm.volume}`);
    assert.ok(bgm.volumes.length - beforeCount >= 3, "expected smooth duck ramp");

    player.setSpeechActive(false);
    assert.equal(dom.env.dataset.soundDucked, undefined);
    await sleep(380);
    assert.ok(Math.abs(bgm.volume - 0.8) < 0.01, `expected restored volume ~0.8, got ${bgm.volume}`);

    ac.abort();
    assert.equal(dom.env.dataset.sound, undefined);
    assert.equal(dom.env.dataset.soundDucked, undefined);
  });

  test("respects prefers-reduced-motion and halts immediately when muted", async () => {
    const dom = installFakeDom(true);
    cleanup = dom.restore;
    setSoundEnabled(true);
    setSoundVolume(0.6);

    const ac = new AbortController();
    const player = createSoundPlayer(ac.signal);
    player.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], true);
    await sleep(20);

    const bgm = dom.env.audios[0]!;
    assert.equal(bgm.volume, 0.6, "reduced motion starts directly at target volume");
    player.setSpeechActive(true);
    assert.ok(Math.abs(bgm.volume - 0.15) < 0.01, "reduced motion ducks immediately");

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
