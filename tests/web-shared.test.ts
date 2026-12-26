import assert from "node:assert/strict";
import { test } from "node:test";
import type { ShownStep } from "../web/messages.ts";
import { decideSaveWrite, type BrowserSaveRecord, type SavedFile, type SavedStep } from "../web/shared/browser-saves.ts";
import { formatStoryMarkdown, markdownFilename } from "../web/shared/export-markdown.ts";
import { defaultTranslateTarget, worldHasLanguage } from "../web/shared/format.ts";
import { VISIBLE_LIMITS, parseVisibleMessages, readReadingPrefs, setReadingPref, visibleWindow } from "../web/shared/reading.ts";
import { isModelFailure, noticeDetail, restoreStoppedDraft, stripRestoredDraft } from "../web/shared/session-notice.ts";
import { createSoundPlayer, getSoundVolume, isSoundEnabled, setSoundEnabled, setSoundVolume } from "../web/shared/sound.ts";
import { memStore } from "./plugin-harness.ts";

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

test("reading preferences defaults, parsing, persistence, and visibleWindow slicing", () => {
  const store = memStore();
  assert.deepEqual(readReadingPrefs(store), { streamText: true, updatesOpen: false, visibleMessages: "all" });

  for (const limit of VISIBLE_LIMITS) {
    assert.equal(parseVisibleMessages(limit), limit);
    assert.equal(parseVisibleMessages(String(limit)), limit);
  }
  for (const bad of [null, undefined, "", "none", "5", 5, 0, -10, 999, 10.5, NaN, true, {}]) {
    assert.equal(parseVisibleMessages(bad), undefined, `must reject ${String(bad)}`);
  }

  assert.deepEqual(
    readReadingPrefs(memStore({ streamText: "maybe", updatesOpen: "yes", visibleMessages: "999" })),
    { streamText: true, updatesOpen: false, visibleMessages: "all" },
  );

  setReadingPref("streamText", false, store);
  setReadingPref("updatesOpen", true, store);
  setReadingPref("visibleMessages", 20, store);
  assert.deepEqual(readReadingPrefs(store), { streamText: false, updatesOpen: true, visibleMessages: 20 });
  assert.equal(store.getItem("streamText"), "0");
  assert.equal(store.getItem("updatesOpen"), "1");
  assert.equal(store.getItem("visibleMessages"), "20");

  setReadingPref("streamText", true, store);
  setReadingPref("updatesOpen", false, store);
  setReadingPref("visibleMessages", "all", store);
  assert.deepEqual(readReadingPrefs(store), { streamText: true, updatesOpen: false, visibleMessages: "all" });

  assert.deepEqual(visibleWindow(0, 10), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(5, 10), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(10, 10), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(25, "all"), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(25, 10), { start: 15, hidden: 15 });
  assert.deepEqual(visibleWindow(25, 10, 10), { start: 5, hidden: 5 });
  assert.deepEqual(visibleWindow(25, 10, 20), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(25, 10, -5), { start: 15, hidden: 15 });
});

test("decideSaveWrite enforces monotonic revs, no-op identical writes, and refuses stale, divergent, and tombstoned writes", () => {
  const mkStep = (seq: number, req: string, time = `2026-01-01T00:00:0${seq}.000Z`): SavedStep => ({
    seq, parent: seq === 0 ? null : seq - 1, time,
    call: { name: seq === 0 ? "kernel@1/create" : "main@1/respond", request: req, input: { world: "mist-harbour" } },
  });
  const mkFile = (steps: SavedStep[]): SavedFile => ({ covel: 1, steps });
  const [s0, s1, s2, s2a, s2b, s3a, s1Alt] = [
    mkStep(0, "r0"), mkStep(1, "r1"), mkStep(2, "r2"), mkStep(2, "r2-tabA"), mkStep(2, "r2-tabB"), mkStep(3, "r3-tabA"), mkStep(1, "r1-alt"),
  ];

  const first = decideSaveWrite(undefined, { id: "g1", world: "mist-harbour", time: s1.time, save: mkFile([s0, s1]) }, 100);
  assert.equal(first.status, "write");
  assert.equal(first.record.rev, 1);
  assert.equal(first.record.stepCount, 2);

  const same = decideSaveWrite(first.record, { id: "g1", world: "mist-harbour", time: s1.time, save: mkFile([s0, s1]) }, 110);
  assert.equal(same.status, "unchanged");
  assert.equal(same.record.rev, 1);

  const extended = decideSaveWrite({ ...first.record, title: "Lantern Run" }, { id: "g1", world: "mist-harbour", time: s2.time, save: mkFile([s0, s1, s2]) }, 120);
  assert.equal(extended.status, "write");
  assert.equal(extended.record.rev, 2);
  assert.equal(extended.record.stepCount, 3);
  assert.equal(extended.record.title, "Lantern Run");

  const base = decideSaveWrite(undefined, { id: "g1", world: "mist-harbour", time: s2b.time, save: mkFile([s0, s1, s2b]) }, 100);
  assert.equal(base.status, "write");
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s1.time, save: mkFile([s0, s1]) }, 110).status, "stale");
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s2a.time, save: mkFile([s0, s1, s2a]) }, 120).status, "conflict");
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s3a.time, save: mkFile([s0, s1, s2a, s3a]) }, 130).status, "conflict");
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s2b.time, save: mkFile([s0, s1Alt, s2b]) }, 135).status, "conflict");

  const bumped: BrowserSaveRecord = { ...base.record, rev: 5 };
  assert.equal(decideSaveWrite(bumped, { id: "g1", world: "mist-harbour", title: "Old", time: s2b.time, save: mkFile([s0, s1, s2b]), expectedRev: 4 }, 140).status, "stale");
  const okTitle = decideSaveWrite(bumped, { id: "g1", world: "mist-harbour", title: "Fresh", time: s2b.time, save: mkFile([s0, s1, s2b]), expectedRev: 5 }, 150);
  assert.equal(okTitle.status, "write");
  assert.equal(okTitle.record.title, "Fresh");
  assert.equal(okTitle.record.rev, 6);

  const tombstone: BrowserSaveRecord = { ...bumped, save: { covel: 1, steps: [] }, stepCount: 0, deleted: true };
  assert.equal(decideSaveWrite(tombstone, { id: "g1", world: "mist-harbour", time: s2b.time, save: mkFile([s0, s1, s2b]) }, 160).status, "stale");
  assert.equal(decideSaveWrite(undefined, { id: "g1", world: "mist-harbour", time: s2b.time, save: mkFile([s0, s1, s2b]), expectedRev: 2 }, 170).status, "stale");
});

test("formatStoryMarkdown renders prose/cards without HTML or controls and markdownFilename sanitizes names", () => {
  const steps: ShownStep[] = [
    {
      seq: 1, parent: null,
      shows: [
        { story: true, block: { type: "text", text: "Salt mist clings to the timber pier." } },
        { story: false, block: { type: "choices", options: [{ label: "Walk inland", call: "main@1/respond", input: { text: "Walk inland" } }] } },
      ],
    },
    {
      seq: 2, parent: 1, said: "I raise my lantern.\nWho goes there?",
      shows: [
        { story: false, block: { type: "text", text: "Lantern oil: -1\nStealth broken" } },
        { story: false, block: { type: "card", title: "Perception Check", text: "Footprints in gravel.", image: "/assets/secret-img-id", rows: [{ name: "Roll", value: "16 vs 12" }, { name: "Outcome", value: "Success" }] } },
        { story: false, block: { type: "sound", asset: "/assets/rain.ogg", loop: true } },
        { story: false, block: { type: "form", title: "Allocate", submit: "Apply", call: "sheet@1/set", input: {}, inline: true, fields: [{ kind: "number", name: "hp", label: "HP", value: 10, min: 0, max: 20, step: 1 }] } },
        { story: true, block: { type: "text", text: "A figure steps from beneath the watchtower arch." } },
      ],
    },
  ];
  const md = formatStoryMarkdown("Mistport\nChronicle", steps);
  assert.ok(md.startsWith("# Mistport Chronicle\n\n"));
  for (const pat of [/Salt mist clings to the timber pier\./, /\n\n---\n\n> I raise my lantern\.\n> Who goes there\?/, /- Lantern oil: -1\n- Stealth broken/, /### Perception Check/, /Footprints in gravel\./, /- \*\*Roll\*\*: 16 vs 12\n- \*\*Outcome\*\*: Success/, /A figure steps from beneath the watchtower arch\./]) {
    assert.match(md, pat);
  }
  assert.doesNotMatch(md, /<[a-z!/]/i);
  assert.doesNotMatch(md, /secret-img-id|rain\.ogg|Walk inland|Allocate/);

  assert.equal(formatStoryMarkdown("   ", []), "# Story\n");
  assert.equal(markdownFilename("Lantern Barrow: Act I!"), "lantern-barrow-act-i.md");
  assert.equal(markdownFilename("\u96fe\u6e2f", "mistport-abc1"), "mistport-abc1.md");
  assert.equal(markdownFilename("\u96fe\u6e2f"), "story.md");
  assert.equal(markdownFilename("", "mistport-abc1"), "mistport-abc1.md");
});

class FakeAudio {
  src = ""; loop = false; preload = ""; paused = true; error: unknown = null;
  onended: (() => void) | null = null; onerror: (() => void) | null = null;
  readonly volumes: number[] = [];
  private _volume = 1;
  constructor(list: FakeAudio[]) { list.push(this); }
  get volume() { return this._volume; }
  set volume(v: number) { this._volume = v; this.volumes.push(Math.round(v * 1000) / 1000); }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute(name: string) { if (name === "src") this.src = ""; }
  load() {}
}

function installSoundDom(reducedMotion = false) {
  const env = { reducedMotion, audios: [] as FakeAudio[], storage: memStore(), dataset: {} as Record<string, string>, events: new Map<string, Set<(e: Event) => void>>() };
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const saved = { document: globalThis.document, Audio: globalThis.Audio, matchMedia: globalThis.matchMedia, addEventListener: globalThis.addEventListener };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: env.storage });
  Object.assign(globalThis, {
    document: { documentElement: { dataset: env.dataset } },
    Audio: class extends FakeAudio { constructor() { super(env.audios); } },
    matchMedia: () => ({ matches: env.reducedMotion }),
    addEventListener: (type: string, fn: (e: Event) => void, opts?: { signal?: AbortSignal }) => {
      const set = env.events.get(type) ?? (env.events.set(type, new Set()), env.events.get(type)!);
      set.add(fn);
      opts?.signal?.addEventListener("abort", () => set.delete(fn), { once: true });
    },
  });
  return {
    env,
    dispatch(type: string, detail?: unknown) { for (const fn of [...(env.events.get(type) ?? [])]) fn({ type, detail } as unknown as Event); },
    restore() {
      Object.assign(globalThis, saved);
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else delete (globalThis as Record<string, unknown>).localStorage;
    },
  };
}

test("web/shared/sound ramps BGM deterministically, ducks across overlapping sources, and honors reduced-motion and mute", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const dom = installSoundDom(false);
  t.after(dom.restore);

  // 1. Deterministic fade-in, mid-fade unchanged syncViews safety, crossfade, silence, and mid-ramp abort cancel.
  setSoundEnabled(true);
  setSoundVolume(0.8);
  assert.equal(isSoundEnabled(), true);
  assert.equal(getSoundVolume(), 0.8);

  const ac1 = new AbortController();
  const p1 = createSoundPlayer(ac1.signal);
  p1.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], true);
  const first = dom.env.audios[0]!;
  assert.equal(first.volumes[0], 0);
  await flushMicrotasks();
  t.mock.timers.tick(30);
  assert.ok(Math.abs(first.volume - 0.08) < 0.005);
  t.mock.timers.tick(120);
  assert.ok(Math.abs(first.volume - 0.4) < 0.005);
  p1.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], false);
  assert.ok(Math.abs(first.volume - 0.4) < 0.005);
  t.mock.timers.tick(150);
  assert.equal(first.paused, false);
  assert.equal(first.volume, 0.8);
  assert.equal(dom.env.dataset.sound, "playing");
  assert.equal(dom.env.dataset.musicTrack, "/worlds/bay/calm.wav");

  p1.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/tense.wav", loop: true } }], true);
  const second = dom.env.audios[1]!;
  assert.equal(second.volumes[0], 0);
  assert.equal(first.paused, false);
  await flushMicrotasks();
  t.mock.timers.tick(150);
  assert.ok(Math.abs(first.volume - 0.4) < 0.005 && Math.abs(second.volume - 0.4) < 0.005);
  t.mock.timers.tick(150);
  assert.equal(first.paused, true);
  assert.equal(first.src, "");
  assert.equal(second.volume, 0.8);
  assert.equal(dom.env.dataset.musicTrack, "/worlds/bay/tense.wav");

  p1.syncViews([], true);
  t.mock.timers.tick(150);
  assert.ok(Math.abs(second.volume - 0.4) < 0.005);
  ac1.abort();
  const countAtAbort = second.volumes.length;
  assert.equal(second.paused, true);
  assert.equal(second.src, "");
  t.mock.timers.tick(300);
  assert.equal(second.volumes.length, countAtAbort);

  // 2. Ref-counted ducking to 25% across overlapping speech + covel:media-duck and smooth restore.
  const ac2 = new AbortController();
  const p2 = createSoundPlayer(ac2.signal);
  p2.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], true);
  await flushMicrotasks();
  t.mock.timers.tick(300);
  const bgm = dom.env.audios[2]!;
  p2.setSpeechActive(true);
  assert.equal(dom.env.dataset.soundDucked, "1");
  t.mock.timers.tick(150);
  assert.ok(Math.abs(bgm.volume - 0.5) < 0.01);
  t.mock.timers.tick(150);
  assert.ok(Math.abs(bgm.volume - 0.2) < 0.005);

  dom.dispatch("covel:media-duck", { id: "media-1", active: true });
  p2.setSpeechActive(false);
  assert.equal(dom.env.dataset.soundDucked, "1");
  t.mock.timers.tick(300);
  assert.ok(Math.abs(bgm.volume - 0.2) < 0.005);

  dom.dispatch("covel:media-duck", { id: "media-1", active: false });
  assert.equal(dom.env.dataset.soundDucked, undefined);
  t.mock.timers.tick(150);
  assert.ok(Math.abs(bgm.volume - 0.5) < 0.01);
  t.mock.timers.tick(150);
  assert.ok(Math.abs(bgm.volume - 0.8) < 0.005);
  ac2.abort();
  assert.equal(dom.env.dataset.sound, undefined);
  assert.equal(dom.env.dataset.soundDucked, undefined);

  // 3. prefers-reduced-motion jumps directly to target volume & ducks immediately; mute halts immediately.
  dom.env.reducedMotion = true;
  setSoundVolume(0.6);
  const ac3 = new AbortController();
  const p3 = createSoundPlayer(ac3.signal);
  p3.syncViews([{ plugin: "m", block: { type: "sound", asset: "bay/calm.wav", loop: true } }], true);
  await flushMicrotasks();
  const bgm3 = dom.env.audios[3]!;
  assert.equal(bgm3.volume, 0.6);
  p3.setSpeechActive(true);
  assert.ok(Math.abs(bgm3.volume - 0.15) < 0.005);
  dom.env.reducedMotion = false;
  setSoundEnabled(false);
  assert.equal(bgm3.paused, true);
  assert.equal(bgm3.src, "");
  assert.equal(dom.env.dataset.sound, "off");
  assert.equal(dom.env.dataset.soundDucked, undefined);
  ac3.abort();
});

test("session-notice helpers preserve drafts on stop, classify model failures, and surface scrubbed details", () => {
  assert.equal(restoreStoppedDraft("draft", "   "), "draft");
  assert.equal(restoreStoppedDraft("", "unsent"), "unsent");
  assert.equal(restoreStoppedDraft("  ", "unsent"), "unsent");
  assert.equal(restoreStoppedDraft("unsent\nmore", "unsent"), "unsent\nmore");
  assert.equal(restoreStoppedDraft("newer text", "unsent"), "unsent\nnewer text");
  assert.equal(stripRestoredDraft("unsent", "unsent", { text: "unsent", snapshot: "unsent" }), "");
  assert.equal(stripRestoredDraft("unsent\nnewer text", "unsent", { text: "unsent", snapshot: "unsent\nnewer text" }), "newer text");
  assert.equal(stripRestoredDraft("unsent\nnewer text + more", "unsent", { text: "unsent", snapshot: "unsent\nnewer text" }), "newer text + more");
  assert.equal(stripRestoredDraft("edited\nnewer text", "unsent", { text: "unsent", snapshot: "unsent\nnewer text" }), "edited\nnewer text");
  assert.equal(stripRestoredDraft("unsent\nnewer text", "unsent"), "unsent\nnewer text");

  assert.equal(isModelFailure({ code: "rate_limited", message: "Slow down", retryable: true }), true);
  assert.equal(isModelFailure({ code: "unavailable", message: "main/story failed: authentication failed", retryable: false }), true);
  assert.equal(isModelFailure({ code: "unavailable", message: "No model is configured for story", retryable: false }), true);
  assert.equal(isModelFailure({ code: "unavailable", message: "Provider does not support structured output", retryable: false }), true);
  assert.equal(isModelFailure({ code: "unavailable", message: "storage locked", retryable: true }), false);
  assert.equal(isModelFailure({ code: "cancelled", message: "authentication failed", retryable: false }), false);

  assert.equal(noticeDetail({ code: "unavailable", message: "ignored", retryable: false }, "Service unavailable", "Explicit note"), "Explicit note");
  assert.equal(noticeDetail({ code: "unavailable", message: "main/story failed: authentication failed", retryable: false }, "Service unavailable", "Service unavailable"), "main/story failed: authentication failed");
  assert.equal(noticeDetail({ code: "not_allowed", message: "Public mode disabled", retryable: false }, "Not allowed"), "Public mode disabled");
  assert.equal(noticeDetail({ code: "unavailable", message: "Service unavailable", retryable: false }, "Service unavailable"), undefined);
  assert.equal(noticeDetail({ code: "cancelled", message: "Cancelled by user", retryable: false }, "Cancelled"), undefined);
});

test("worldHasLanguage & defaultTranslateTarget handle exact/prefix matches and smart translate defaults", () => {
  assert.equal(worldHasLanguage(undefined, "zh"), true);
  assert.equal(worldHasLanguage([], "zh"), true);
  assert.equal(worldHasLanguage(["en"], "en"), true);
  assert.equal(worldHasLanguage(["en"], "en-US"), true);
  assert.equal(worldHasLanguage(["ZH-cn"], "zh"), true);
  assert.equal(worldHasLanguage(["zh"], "zh-CN"), true);
  assert.equal(worldHasLanguage(["en"], "zh"), false);
  assert.equal(worldHasLanguage(["en"], "zh-CN"), false);

  const langs = ["en", "zh", "ja", "ru"];
  assert.equal(defaultTranslateTarget(["en"], "zh", langs), "zh");
  assert.equal(defaultTranslateTarget(["en"], "zh-CN", langs), "zh");
  assert.equal(defaultTranslateTarget(["en"], "en", langs), "zh");
  assert.equal(defaultTranslateTarget(["en", "zh"], "zh", langs), "ja");
  assert.equal(defaultTranslateTarget(["en", "zh", "ja", "ru"], "zh", langs), "en");
  assert.equal(defaultTranslateTarget(["en"], "fr", langs), "zh");
  assert.equal(defaultTranslateTarget(undefined, "en", langs), "zh");
  assert.equal(defaultTranslateTarget([], "zh", ["zh"]), "zh");
});
