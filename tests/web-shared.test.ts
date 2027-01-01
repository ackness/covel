import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ShownStep } from "../web/messages.ts";
import { computeRelationLayout, countGraphCrossings } from "../web-ui/src/features/side/relations-layout.ts";
import { ActionDrafts, moveActionDrafts } from "../web-ui/src/lib/action-drafts.ts";
import { decideSaveWrite, type BrowserSaveRecord, type SavedFile, type SavedStep } from "../web/shared/browser-saves.ts";
import { matchDialogueLine, parseSpeechLine, stageAutoDelayMs } from "../web/shared/dialogue.ts";
import { formatStoryMarkdown, markdownFilename } from "../web/shared/export-markdown.ts";
import { defaultTranslateTarget, worldHasLanguage } from "../web/shared/format.ts";
import {
  capabilitiesForProvider,
  DEFAULT_PROVIDER_PRESET,
  findProviderPreset,
  isPresetUrlForOtherType,
  presetModelsForCapability,
  PROVIDER_PRESETS,
  taskCapability,
} from "../web/shared/model-presets.ts";
import { VISIBLE_LIMITS, parseVisibleMessages, readReadingPrefs, setReadingPref, visibleWindow } from "../web/shared/reading.ts";
import { isModelFailure, noticeDetail, restoreStoppedDraft } from "../web/shared/session-notice.ts";
import { createSoundPlayer, effectiveSoundVolume, getSoundVolume, isSoundEnabled, playExclusiveSpeech, setSoundEnabled, setSoundVolume, stopExclusiveSpeech } from "../web/shared/sound.ts";
import { uploadRelayText } from "../web/shared/model-relay.ts";
import { streamEventFeed } from "../web/shared/sse.ts";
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
  assert.deepEqual(visibleWindow(500, "all"), { start: 400, hidden: 400 });
  assert.deepEqual(visibleWindow(500, "all", 100), { start: 300, hidden: 300 });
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

  // Shared-prefix comparison checks full persisted step content (including call.input) while preserving stale for genuine shorter prefixes.
  const s1DiffInput: SavedStep = { ...s1, call: { ...s1.call, input: { world: "mist-harbour", text: "mutated" } } };
  const s1ReorderedKeys: SavedStep = { seq: s1.seq, parent: s1.parent, time: s1.time, call: { request: s1.call.request, name: s1.call.name, input: { world: "mist-harbour" } } };
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s2b.time, save: mkFile([s0, s1DiffInput, s2b]) }, 180).status, "conflict");
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s3a.time, save: mkFile([s0, s1DiffInput, s2b, s3a]) }, 185).status, "conflict");
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s1.time, save: mkFile([s0, s1DiffInput]) }, 190).status, "conflict");
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s1.time, save: mkFile([s0, s1ReorderedKeys]) }, 195).status, "stale");
  assert.equal(decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s2b.time, save: mkFile([s0, s1ReorderedKeys, s2b]) }, 198).status, "unchanged");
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
  assert.equal(effectiveSoundVolume(), 0);
  assert.equal(bgm3.paused, true);
  assert.equal(bgm3.src, "");
  assert.equal(dom.env.dataset.sound, "off");
  assert.equal(dom.env.dataset.soundDucked, undefined);
  ac3.abort();

  // 4. Exclusive TTS respects master mute/volume live and preempts any prior speech without overlapping.
  setSoundEnabled(true);
  setSoundVolume(0.5);
  let firstStopped = false;
  const sp1 = playExclusiveSpeech("/assets/a.mp3", { onStop: () => (firstStopped = true) });
  await sp1.ready;
  const a1 = dom.env.audios.at(-1)!;
  assert.equal(a1.volume, 0.5);
  setSoundEnabled(false);
  assert.equal(a1.volume, 0);
  setSoundEnabled(true);
  setSoundVolume(0.75);
  assert.equal(a1.volume, 0.75);
  const sp2 = playExclusiveSpeech("/assets/b.mp3");
  await sp2.ready;
  assert.equal(firstStopped, true);
  assert.equal(a1.paused, true);
  stopExclusiveSpeech(sp1.token); // stale token must not stop sp2
  assert.equal(dom.env.audios.at(-1)!.paused, false);
  stopExclusiveSpeech(sp2.token);
  assert.equal(dom.env.audios.at(-1)!.paused, true);
});

test("ActionDrafts removes only the confirmed submission from a restored composer", () => {
  const pending = (newer: string, submitted = "unsent") => {
    const drafts = new ActionDrafts();
    drafts.select(1, [], false);
    assert.equal(drafts.submit(submitted, "unsent", "first", 1), "");
    if (newer) drafts.edit(newer, "first");
    return drafts;
  };
  const replay = (drafts: ActionDrafts) => {
    drafts.select(2, [{ seq: 2, request: "first" }], false);
    return drafts.text;
  };
  const merged = pending("newer text");
  assert.equal(merged.text, "unsent\nnewer text");
  assert.equal(replay(merged), "newer text");
  for (const next of ["", "unsent", "unsent\nnewer text"]) assert.equal(replay(pending(next)), next);
  for (const suffix of ["newer text + more", "newer text with unsent again", "", "  "]) {
    const restored = pending("newer text");
    restored.edit("unsent\n" + suffix);
    assert.equal(restored.text, "unsent\n" + suffix);
    assert.equal(replay(restored), suffix);
  }
  const edited = pending("newer text");
  edited.edit("edited\nnewer text");
  assert.equal(replay(edited), "edited\nnewer text");
  const cleared = pending("typo");
  cleared.edit("");
  cleared.edit("another try");
  assert.equal(replay(cleared), "another try");
  const confirmed = pending("next");
  confirmed.confirm("first");
  assert.equal(confirmed.text, "next");
  confirmed.edit("after confirmation");
  assert.equal(replay(confirmed), "after confirmation");
  const stopped = pending("next");
  stopped.stop("first");
  assert.equal(stopped.current?.seen, undefined);
  assert.equal(stopped.text, "unsent\nnext");
  assert.equal(replay(stopped), "next");
  const quiet = pending("next");
  quiet.confirm("first", false);
  assert.deepEqual(quiet.current?.requests, []);
  assert.equal(quiet.text, "next");
  const changing = new ActionDrafts();
  changing.select(1, [], false);
  changing.followChange("bag", 1);
  changing.edit("during change");
  changing.select(2, [{ seq: 2, request: "other" }], false);
  assert.equal(changing.text, "");
  changing.select(3, [{ seq: 3, request: "bag" }], false);
  assert.equal(changing.text, "during change");
  const raw = pending("", "  unsent  ");
  assert.equal(raw.text, "  unsent  ");
  assert.equal(replay(raw), "");
  assert.equal(raw.submit("independent", "another", "second", 2), "independent");
  raw.confirm("second");
  assert.equal(raw.text, "independent");
});

test("ActionDrafts isolates branches/rewrites, persists & remaps across sessionStorage, and degrades cleanly on storage errors", (t) => {
  const backing = new Map<string, string>();
  let failSet = false, failAccess = false;
  const storage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (failSet) throw new DOMException("Full", "QuotaExceededError");
      backing.set(k, v);
    },
    removeItem: (k: string) => { backing.delete(k); },
  };
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() {
      if (failAccess) throw new DOMException("Blocked", "SecurityError");
      return storage;
    },
  });
  t.after(() => {
    if (prevDesc) Object.defineProperty(globalThis, "sessionStorage", prevDesc);
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  });

  // 1. Per-branch persistence, reload, undo seen-invalidation, and remap/moveActionDrafts.
  const d = new ActionDrafts("g1");
  d.select(1, [], false);
  d.edit("parent draft");
  d.select(2, [{ seq: 2, request: "r-a" }], true);
  d.edit("alpha draft");
  d.select(3, [{ seq: 3, request: "r-b" }], false);
  d.edit("beta draft");
  const reloaded = new ActionDrafts("g1");
  reloaded.select(2, [{ seq: 2, request: "r-a" }], false);
  assert.equal(reloaded.text, "alpha draft");
  reloaded.select(1, [], false);
  assert.equal(reloaded.text, "parent draft");
  reloaded.remap("g2");
  assert.equal(backing.has("covel:drafts:g1"), false);
  const remapped = new ActionDrafts("g2");
  remapped.select(3, [{ seq: 3, request: "r-b" }], false);
  assert.equal(remapped.text, "beta draft");
  moveActionDrafts("g2", "g2");
  assert.equal(backing.has("covel:drafts:g2"), true);

  // 2. Rewrite isolation: beginRewrite keeps parent draft untouched, replaces stale attempt for same rewriteOf, and survives reload.
  remapped.beginRewrite(1, "orig-req");
  remapped.submit("Knock first", "Knock first", "rw-1", 1);
  assert.equal(remapped.rewriteText("orig-req"), "Knock first");
  const rwReload = new ActionDrafts("g2");
  rwReload.select(1, [], false, 1);
  assert.equal(rwReload.text, "Knock first");
  rwReload.beginRewrite(4, "orig-req");
  rwReload.submit("Knock twice", "Knock twice", "rw-2", 4);
  assert.equal(rwReload.rewriteText("orig-req"), "Knock twice");
  rwReload.select(5, [{ seq: 5, request: "rw-2" }], false);
  assert.equal(rwReload.text, "");

  // 3. Temporary clear retains unseen commit link; undo returning to same tip with different seen invalidates old request.
  const u = new ActionDrafts("g3");
  u.select(1, [], false, 1);
  u.submit("Walk", "Walk", "req-1", 1);
  u.edit(""); // temporary clear after submission still keeps unseen request link
  assert.deepEqual(u.current?.requests, ["req-1"]);
  u.edit("Next", "req-1");
  assert.equal(u.text, "Next");
  u.select(2, [{ seq: 2, request: "req-1" }], false, 2);
  assert.equal(u.text, "Next");
  u.select(1, [], false, 1);
  u.submit("First try", "First try", "req-a", 1);
  u.select(1, [], false, 3); // returned to tip 1 via undo (seen changed 1 -> 3)
  assert.deepEqual(u.current?.requests, []);
  assert.equal(u.text, "First try");

  // 4. Out-of-order arrival: older request in queue arrives after a newer request was queued.
  const oo = new ActionDrafts();
  oo.select(1, [], false);
  oo.submit("One", "One", "r1", 1);
  oo.edit("Two", "r1");
  oo.submit("Two", "Two", "r2", 1);
  oo.select(2, [{ seq: 2, request: "r1" }], false);
  assert.equal(oo.text, "Two");
  assert.deepEqual(oo.current?.requests, ["r2"]);

  // 5. QuotaExceededError and SecurityError degrade gracefully to in-memory drafts.
  failSet = true;
  const q = new ActionDrafts("g-quota");
  q.select(1, [], false);
  q.edit("In memory on quota");
  assert.equal(q.text, "In memory on quota");
  failSet = false;
  failAccess = true;
  const blocked = new ActionDrafts("g-blocked");
  blocked.select(1, [], false);
  blocked.edit("In memory when blocked");
  assert.equal(blocked.text, "In memory when blocked");
  moveActionDrafts("g-blocked", "g-next");
});

test("session-notice helpers preserve drafts on stop, classify model failures, and surface scrubbed details", () => {
  assert.equal(restoreStoppedDraft("draft", "   "), "draft");
  assert.equal(restoreStoppedDraft("", "unsent"), "unsent");
  assert.equal(restoreStoppedDraft("  ", "unsent"), "unsent");
  assert.equal(restoreStoppedDraft("unsent\nmore", "unsent"), "unsent\nmore");
  assert.equal(restoreStoppedDraft("newer text", "unsent"), "unsent\nnewer text");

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

  // Stage auto-play delay scales naturally for CJK vs Latin and clamps within [1500, 10000]ms.
  assert.equal(stageAutoDelayMs({ text: "Hi." }), 1500);
  assert.equal(stageAutoDelayMs({ text: "Line A." }), 1585);
  assert.ok(stageAutoDelayMs({ text: "\u8fd9\u65f6\u57fa\u7279\u4ece\u540e\u9762\u6324\u8fc7\u6765\uff0c\u626f\u4e86\u626f\u4f60\u7684\u8896\u5b50\uff0c\u58f0\u97f3\u538b\u5f97\u5f88\u4f4e\u3002" }) >= 4000);
  assert.equal(stageAutoDelayMs({ text: "\u4e00".repeat(120) }), 10_000);

  // Expressive tone/emotion tag parsing strips known markers for clean subtitles and keeps links/numbers intact.
  const enTone = parseSpeechLine("[whisper] Stay behind the pillar.");
  assert.deepEqual(enTone, { displayText: "Stay behind the pillar.", speechText: "Stay behind the pillar.", emotion: "whisper", instructions: "Speak softly in a quiet, hushed whisper." });
  const zhTone = parseSpeechLine("\u3010\u4f4e\u58f0\u3011\u522b\u51fa\u58f0\uff0c\u6c34\u6da8\u4e0a\u6765\u4e86\u3002");
  assert.equal(zhTone.emotion, "whisper");
  assert.equal(zhTone.displayText, "\u522b\u51fa\u58f0\uff0c\u6c34\u6da8\u4e0a\u6765\u4e86\u3002");
  const customTone = parseSpeechLine("[tone: weary and breathless] We barely made it.");
  assert.deepEqual([customTone.emotion, customTone.instructions, customTone.displayText], ["custom", "weary and breathless", "We barely made it."]);
  const preserved = parseSpeechLine("Check [1] and [harbor](https://example.com) now.");
  assert.equal(preserved.emotion, undefined);
  assert.equal(preserved.displayText, "Check [1] and [harbor](https://example.com) now.");
  assert.deepEqual(parseSpeechLine("[whisper]"), { displayText: "", speechText: "", emotion: "whisper", instructions: "Speak softly in a quiet, hushed whisper." });
  assert.equal(parseSpeechLine("[whisper][1]").displayText, "[whisper][1]");
  assert.equal(parseSpeechLine("[tone: [sad]] Hi").displayText, "[tone: [sad]] Hi");
  assert.deepEqual(matchDialogueLine("[whisper] Su: Hello", [{ name: "Su" }]), { speaker: "Su", text: "[whisper] Hello" });

  // RelationsGraph auto layout achieves 0 crossings on all 4 official worlds and outerplanar cyclic graphs.
  for (const world of ["haruka-academy", "mistport", "last-train", "lantern-barrow"]) {
    const nodes = JSON.parse(readFileSync(`worlds/${world}/relations-entities.zh.json`, "utf8")) as { id: string }[];
    const edges = JSON.parse(readFileSync(`worlds/${world}/relations-edges.zh.json`, "utf8")) as { from: string; to: string }[];
    const compact = computeRelationLayout(nodes, edges, false);
    assert.equal(compact.pos.size, nodes.length);
    assert.equal(countGraphCrossings(compact.pos, edges), 0, `${world} must lay out with 0 crossings`);
  }
  const cycNodes = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));
  const cycEdges = [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "d" }, { from: "d", to: "e" }, { from: "e", to: "f" }, { from: "f", to: "a" }, { from: "a", to: "c" }, { from: "c", to: "e" }];
  assert.equal(countGraphCrossings(computeRelationLayout(cycNodes, cycEdges, false).pos, cycEdges), 0);
  assert.equal(computeRelationLayout([], [], false).pos.size, 0);
  assert.equal(computeRelationLayout([{ id: "solo" }], [], false).pos.size, 1);
  assert.equal(computeRelationLayout([{ id: "a" }, { id: "b" }, { id: "c" }], [], false).pos.size, 3);
});

test("relay drains queued tokens during a model pause and bounds JSON uploads", async () => {
  const blocked = Promise.withResolvers<void>(), resumed = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<string>;
  const reader = new ReadableStream<string>({ start(c) { stream = c; } }).getReader();
  const parts: string[] = [];
  const transfer = uploadRelayText(reader, new AbortController().signal, async (text) => {
    assert.ok(Buffer.byteLength(JSON.stringify({ text })) < 512 * 1024);
    parts.push(text);
    if (parts.length === 1) await blocked.promise;
    if (parts.length === 2) resumed.resolve();
  });
  stream.enqueue("first");
  stream.enqueue("second");
  await new Promise<void>((resolve) => setImmediate(resolve));
  blocked.resolve();
  await resumed.promise;
  assert.deepEqual(parts, ["first", "second"]);
  const large = "\u0001\uD83C\uDF0A".repeat(150_000);
  stream.enqueue(large);
  stream.close();
  await transfer;
  assert.equal(parts.slice(2).join(""), large);
});

test("streamEventFeed resets silent-stall watchdog on SSE keepalives, disconnects on silent hang, and honors caller abort", async () => {
  const enc = new TextEncoder();

  // 1. Silent stream triggers onDisconnect cleanly once stallTimeoutMs elapses (never hangs).
  let stalledDisconnected = 0;
  const silentFetch = (async () => new Response(new ReadableStream({ start() {} }), { status: 200 })) as typeof fetch;
  await streamEventFeed(
    "http://localhost/games/g1/events",
    { onEvent: () => {}, onDisconnect: () => { stalledDisconnected += 1; } },
    new AbortController().signal,
    { stallTimeoutMs: 40, fetch: silentFetch },
  );
  assert.equal(stalledDisconnected, 1);

  // 2. Keepalive `:\n\n` heartbeats reset the watchdog past stallTimeoutMs and allow later data frames to arrive.
  const events: unknown[] = [];
  let hbDisconnected = 0;
  const heartbeatFetch = (async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          setTimeout(() => controller.enqueue(enc.encode(":\n\n")), 25);
          setTimeout(() => controller.enqueue(enc.encode(":\n\n")), 50);
          setTimeout(() => {
            controller.enqueue(enc.encode('data: {"type":"settling"}\n\n'));
            controller.close();
          }, 75);
        },
      }),
      { status: 200 },
    )) as typeof fetch;
  await streamEventFeed(
    "http://localhost/games/g1/events",
    { onEvent: (ev) => events.push(ev), onDisconnect: () => { hbDisconnected += 1; } },
    new AbortController().signal,
    { stallTimeoutMs: 60, fetch: heartbeatFetch },
  );
  assert.deepEqual(events, [{ type: "settling" }]);
  assert.equal(hbDisconnected, 1);

  // 3. Explicit caller abort exits cleanly without triggering onDisconnect.
  let abortedDisconnected = 0;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 15);
  await streamEventFeed(
    "http://localhost/games/g1/events",
    { onEvent: () => {}, onDisconnect: () => { abortedDisconnected += 1; } },
    ac.signal,
    { stallTimeoutMs: 500, fetch: silentFetch },
  );
  assert.equal(abortedDisconnected, 0);

  // 4. Hanging non-200 error body stalls into onDisconnect (never hangs) and caller abort stays silent (no onHttpError).
  const hanging503 = (async () =>
    new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('{"error":')); } }), { status: 503 })) as typeof fetch;
  let errStallDisconnects = 0, errStallHttp = 0;
  await streamEventFeed(
    "http://localhost/games/g1/events",
    { onEvent: () => {}, onDisconnect: () => { errStallDisconnects += 1; }, onHttpError: () => { errStallHttp += 1; } },
    new AbortController().signal,
    { stallTimeoutMs: 40, fetch: hanging503 },
  );
  assert.deepEqual([errStallDisconnects, errStallHttp], [1, 0]);

  let errAbortDisconnects = 0, errAbortHttp = 0;
  const errAc = new AbortController();
  setTimeout(() => errAc.abort(), 15);
  await streamEventFeed(
    "http://localhost/games/g1/events",
    { onEvent: () => {}, onDisconnect: () => { errAbortDisconnects += 1; }, onHttpError: () => { errAbortHttp += 1; } },
    errAc.signal,
    { stallTimeoutMs: 500, fetch: hanging503 },
  );
  assert.deepEqual([errAbortDisconnects, errAbortHttp], [0, 0]);

  // 5. Normal non-200 JSON error still reports onHttpError cleanly.
  const json503 = (async () =>
    new Response(JSON.stringify({ error: { code: "unavailable", message: "Busy", retryable: true } }), { status: 503 })) as typeof fetch;
  const httpErrors: unknown[] = [];
  await streamEventFeed(
    "http://localhost/games/g1/events",
    { onEvent: () => {}, onHttpError: (e) => httpErrors.push(e) },
    new AbortController().signal,
    { stallTimeoutMs: 500, fetch: json503 },
  );
  assert.deepEqual(httpErrors, [{ status: 503, failure: { code: "unavailable", message: "Busy", retryable: true } }]);

  // 6. Late response arriving after stall timeout cancels body and disconnects instead of hanging.
  let lateDisc = 0, lateCancelled = false;
  const lateFetch = (async () => {
    await new Promise((r) => setTimeout(r, 60));
    return new Response(new ReadableStream({ start() {}, cancel() { lateCancelled = true; } }), { status: 200 });
  }) as typeof fetch;
  await streamEventFeed(
    "http://localhost/games/g1/events",
    { onEvent: () => {}, onDisconnect: () => { lateDisc += 1; } },
    new AbortController().signal,
    { stallTimeoutMs: 25, fetch: lateFetch },
  );
  assert.deepEqual([lateDisc, lateCancelled], [1, true]);

  // 7. Slowly streaming non-200 JSON stays alive while chunks arrive; oversized (>64KB) error bodies deterministically fall back to HTTP status regardless of chunking.
  const slowJson = (async () =>
    new Response(
      new ReadableStream({
        start(c) {
          setTimeout(() => c.enqueue(enc.encode('{"error":{"code":"unavailable",')), 25);
          setTimeout(() => c.enqueue(enc.encode('"message":"Slow","retryable":true}}')), 50);
          setTimeout(() => c.close(), 60);
        },
      }),
      { status: 503 },
    )) as typeof fetch;
  const slowErrs: unknown[] = [];
  await streamEventFeed("http://localhost/games/g1/events", { onEvent: () => {}, onHttpError: (e) => slowErrs.push(e) }, new AbortController().signal, { stallTimeoutMs: 40, fetch: slowJson });
  assert.deepEqual(slowErrs, [{ status: 503, failure: { code: "unavailable", message: "Slow", retryable: true } }]);

  const bigJson = JSON.stringify({ error: { code: "unavailable", message: "x".repeat(70_000), retryable: true } });
  const bigErrs: unknown[] = [];
  for (const chunked of [false, true]) {
    const bigFetch = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            if (!chunked) c.enqueue(enc.encode(bigJson));
            else for (let i = 0; i < bigJson.length; i += 10_000) c.enqueue(enc.encode(bigJson.slice(i, i + 10_000)));
            c.close();
          },
        }),
        { status: 503 },
      )) as typeof fetch;
    await streamEventFeed("http://localhost/games/g1/events", { onEvent: () => {}, onHttpError: (e) => bigErrs.push(e) }, new AbortController().signal, { stallTimeoutMs: 500, fetch: bigFetch });
  }
  assert.deepEqual(bigErrs, [
    { status: 503, failure: { code: "unavailable", message: "HTTP 503", retryable: true } },
    { status: 503, failure: { code: "unavailable", message: "HTTP 503", retryable: true } },
  ]);

  // 8. Multi-frame chunk honors caller abort between events, skips malformed JSON, and propagates consumer callback errors.
  const multiAc = new AbortController();
  const multiSeen: unknown[] = [];
  let multiDisc = 0;
  const multiFetch = (async () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n":3}\n\n'));
          c.close();
        },
      }),
      { status: 200 },
    )) as typeof fetch;
  await streamEventFeed<{ n: number }>(
    "http://localhost/games/g1/events",
    {
      onEvent: (ev) => {
        multiSeen.push(ev);
        if (ev.n === 1) multiAc.abort();
      },
      onDisconnect: () => { multiDisc += 1; },
    },
    multiAc.signal,
    { stallTimeoutMs: 500, fetch: multiFetch },
  );
  assert.deepEqual(multiSeen, [{ n: 1 }]);
  assert.equal(multiDisc, 0);

  const badThenGood: unknown[] = [];
  const mixedFetch = (async () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('data: {not-json\n\ndata: {"ok":true}\n\n'));
          c.close();
        },
      }),
      { status: 200 },
    )) as typeof fetch;
  await streamEventFeed(
    "http://localhost/games/g1/events",
    { onEvent: (ev) => badThenGood.push(ev) },
    new AbortController().signal,
    { stallTimeoutMs: 500, fetch: mixedFetch },
  );
  assert.deepEqual(badThenGood, [{ ok: true }]);

  let throwCancelled = false, throwDisc = 0;
  const throwFetch = (async () =>
    new Response(
      new ReadableStream({
        start(c) { c.enqueue(enc.encode('data: {"n":1}\n\ndata: {"n":2}\n\n')); },
        cancel() { throwCancelled = true; },
      }),
      { status: 200 },
    )) as typeof fetch;
  await assert.rejects(
    () =>
      streamEventFeed(
        "http://localhost/games/g1/events",
        {
          onEvent: () => { throw new Error("consumer boom"); },
          onDisconnect: () => { throwDisc += 1; },
        },
        new AbortController().signal,
        { stallTimeoutMs: 500, fetch: throwFetch },
      ),
    /consumer boom/,
  );
  assert.equal(throwDisc, 0);
  assert.equal(throwCancelled, true);
});

test("model-presets defaults to DeepSeek with up-to-date models, resolves aliases/URLs, and reports protocol capabilities", () => {
  assert.equal(DEFAULT_PROVIDER_PRESET.id, "deepseek");
  assert.equal(DEFAULT_PROVIDER_PRESET.type, "openai-compatible");
  assert.equal(DEFAULT_PROVIDER_PRESET.url, "https://api.deepseek.com/v1");
  assert.equal(DEFAULT_PROVIDER_PRESET.model, "deepseek-flash");

  const ids = new Set(PROVIDER_PRESETS.map((p) => p.id));
  assert.equal(ids.size, PROVIDER_PRESETS.length);
  assert.ok(PROVIDER_PRESETS.length >= 22);
  assert.ok(PROVIDER_PRESETS.some((p) => p.category === "cloud"));
  assert.ok(PROVIDER_PRESETS.some((p) => p.category === "local" && p.local));

  for (const [name, first, flagship] of [
    ["openai", "gpt-6-luna", "gpt-6.3-astra"],
    ["claude", "claude-haiku-5-5", "claude-fable-5-2"],
    ["gemini", "gemini-helium", "gemini-4-carbon"],
    ["qwen-token-plan", "qwen3.8-flash", "qwen4-max"],
    ["glm-coding-plan", "glm-5.3-flash", "glm-5.4"],
    ["minimax-m-plan", "MiniMax-M3.1-Flash", "MiniMax-M4"],
  ] as const) {
    const preset = findProviderPreset({ name })!;
    assert.equal(preset.model, first);
    assert.ok(preset.models.includes(flagship));
  }
  const legacyModels = new Set(["gpt-4o-mini", "deepseek-chat", "claude-sonnet-4-5", "gemini-2.5-flash", "qwen-plus", "llama3.2"]);
  for (const preset of PROVIDER_PRESETS) {
    assert.ok(preset.models.length > 0, `${preset.id} must declare example models`);
    for (const id of [preset.model, ...preset.models]) {
      assert.equal(legacyModels.has(id), false, `${preset.id} still references outdated model ${id}`);
    }
  }

  assert.equal(findProviderPreset({ url: "https://api.deepseek.com/v1/" })?.id, "deepseek");
  assert.equal(findProviderPreset({ name: "qwen" })?.id, "dashscope");
  assert.equal(findProviderPreset({ name: "gemini" })?.id, "google");
  assert.equal(findProviderPreset({ name: "claude" })?.id, "anthropic");
  assert.equal(findProviderPreset({ name: "kimi" })?.id, "moonshot");
  assert.equal(findProviderPreset({ name: "glm" })?.id, "zhipu");
  assert.equal(findProviderPreset({ name: "doubao" })?.id, "volcengine");
  assert.equal(findProviderPreset({ name: "deepseek-2" })?.id, "deepseek");
  assert.equal(findProviderPreset({ type: "plugin", name: "codex" }), undefined);

  assert.deepEqual(capabilitiesForProvider("anthropic"), ["text", "decision"]);
  assert.deepEqual(capabilitiesForProvider("google"), ["text", "decision", "image", "speech", "transcribe"]);
  assert.deepEqual(capabilitiesForProvider("openai"), ["text", "decision", "image", "speech", "transcribe"]);
  assert.deepEqual(capabilitiesForProvider("openai-compatible"), ["text", "image", "speech", "transcribe"]);
  assert.deepEqual(capabilitiesForProvider("plugin", ["text", "decision"]), ["text", "decision"]);
  assert.deepEqual(capabilitiesForProvider("plugin"), ["text"]);

  assert.equal(taskCapability("default"), "text");
  assert.equal(taskCapability("narrate"), "text");
  assert.equal(taskCapability("decision"), "decision");
  assert.equal(taskCapability("image"), "image");
  assert.equal(taskCapability("speech"), "speech");
  assert.equal(taskCapability("transcribe"), "transcribe");

  const google = findProviderPreset({ name: "google" });
  assert.ok(presetModelsForCapability(google, "image").length > 0);
  assert.ok(presetModelsForCapability(google, "speech").length > 0);
  assert.ok(presetModelsForCapability(google, "transcribe").length > 0);
  assert.ok(presetModelsForCapability(google, "decision").length > 0);

  assert.equal(isPresetUrlForOtherType("https://api.deepseek.com/v1", "google"), true);
  assert.equal(isPresetUrlForOtherType("https://api.deepseek.com", "google"), true);
  assert.equal(isPresetUrlForOtherType("https://api.openai.com/v1", "google"), true);
  assert.equal(isPresetUrlForOtherType("https://api.anthropic.com/v1", "openai"), true);
  assert.equal(isPresetUrlForOtherType("https://generativelanguage.googleapis.com/v1beta", "anthropic"), true);
  assert.equal(isPresetUrlForOtherType("https://api.deepseek.com/v1", "anthropic"), true);
  assert.equal(isPresetUrlForOtherType("https://api.deepseek.com/v1", "openai"), true);
  assert.equal(isPresetUrlForOtherType("https://api.deepseek.com/v1", "openai-compatible"), false);
  assert.equal(isPresetUrlForOtherType("https://api.openai.com/v1", "openai"), false);
  assert.equal(isPresetUrlForOtherType("https://my-custom-proxy.example/v1", "openai"), false);
});
