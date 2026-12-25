import assert from "node:assert/strict";
import { test } from "node:test";
import { decideSaveWrite, type BrowserSaveRecord, type SavedFile, type SavedStep } from "../web/shared/browser-saves.ts";

const makeStep = (seq: number, req: string, time = `2026-01-01T00:00:0${seq}.000Z`): SavedStep => ({
  seq,
  parent: seq === 0 ? null : seq - 1,
  time,
  call: { name: seq === 0 ? "kernel@1/create" : "main@1/respond", request: req, input: { world: "mist-harbour" } },
});

const makeFile = (steps: SavedStep[]): SavedFile => ({ covel: 1, steps });

test("decideSaveWrite writes initial save and increments rev monotonically on extending steps", () => {
  const s0 = makeStep(0, "r0");
  const s1 = makeStep(1, "r1");
  const s2 = makeStep(2, "r2");

  const first = decideSaveWrite(undefined, { id: "g1", world: "mist-harbour", time: s1.time, save: makeFile([s0, s1]) }, 100);
  assert.equal(first.status, "write");
  assert.equal(first.record.rev, 1);
  assert.equal(first.record.stepCount, 2);

  // Identical step history from a sibling tab is a clean no-op (no clobber, no false conflict).
  const same = decideSaveWrite(first.record, { id: "g1", world: "mist-harbour", time: s1.time, save: makeFile([s0, s1]) }, 110);
  assert.equal(same.status, "unchanged");
  assert.equal(same.record.rev, 1);

  // Superset extending existing history advances rev to 2 while preserving existing title when title is omitted.
  const titled: BrowserSaveRecord = { ...first.record, title: "Lantern Run" };
  const extended = decideSaveWrite(titled, { id: "g1", world: "mist-harbour", time: s2.time, save: makeFile([s0, s1, s2]) }, 120);
  assert.equal(extended.status, "write");
  assert.equal(extended.record.rev, 2);
  assert.equal(extended.record.stepCount, 3);
  assert.equal(extended.record.title, "Lantern Run");
});

test("decideSaveWrite refuses stale step counts and divergent forks from sibling tabs", () => {
  const s0 = makeStep(0, "r0");
  const s1 = makeStep(1, "r1");
  const s2a = makeStep(2, "r2-tabA");
  const s2b = makeStep(2, "r2-tabB");
  const s3a = makeStep(3, "r3-tabA");

  const base = decideSaveWrite(undefined, { id: "g1", world: "mist-harbour", time: s2b.time, save: makeFile([s0, s1, s2b]) }, 100);
  assert.equal(base.status, "write");

  // Stale fetch from Tab A with fewer steps never overwrites Tab B's newer save.
  const stale = decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s1.time, save: makeFile([s0, s1]) }, 110);
  assert.equal(stale.status, "stale");
  assert.equal(stale.existing?.stepCount, 3);

  // Divergent step at same length is refused as conflict.
  const divergedSame = decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s2a.time, save: makeFile([s0, s1, s2a]) }, 120);
  assert.equal(divergedSame.status, "conflict");

  // Divergent longer fork that does not extend Tab B's tail is also refused as conflict.
  const divergedLonger = decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s3a.time, save: makeFile([s0, s1, s2a, s3a]) }, 130);
  assert.equal(divergedLonger.status, "conflict");

  // Middle-step divergence (matching head & tail, differing interior step) is also refused as conflict.
  const s1Alt = makeStep(1, "r1-alt");
  const divergedMid = decideSaveWrite(base.record, { id: "g1", world: "mist-harbour", time: s2b.time, save: makeFile([s0, s1Alt, s2b]) }, 135);
  assert.equal(divergedMid.status, "conflict");

  // Same-step title update with stale expectedRev is refused as stale.
  const bumped: BrowserSaveRecord = { ...base.record, rev: 5 };
  const staleTitle = decideSaveWrite(bumped, { id: "g1", world: "mist-harbour", title: "Old", time: s2b.time, save: makeFile([s0, s1, s2b]), expectedRev: 4 }, 140);
  assert.equal(staleTitle.status, "stale");

  // Same-step title update with matching expectedRev succeeds and bumps rev.
  const okTitle = decideSaveWrite(bumped, { id: "g1", world: "mist-harbour", title: "Fresh", time: s2b.time, save: makeFile([s0, s1, s2b]), expectedRev: 5 }, 150);
  assert.equal(okTitle.status, "write");
  assert.equal(okTitle.record.title, "Fresh");
  assert.equal(okTitle.record.rev, 6);

  // Tombstone record blocks resurrection from racing tabs.
  const tombstone: BrowserSaveRecord = { ...bumped, save: { covel: 1, steps: [] }, stepCount: 0, deleted: true };
  const afterTombstone = decideSaveWrite(tombstone, { id: "g1", world: "mist-harbour", time: s2b.time, save: makeFile([s0, s1, s2b]) }, 160);
  assert.equal(afterTombstone.status, "stale");

  // Missing record with expectedRev set (previously known save) is refused as stale instead of resurrecting.
  const missingKnown = decideSaveWrite(undefined, { id: "g1", world: "mist-harbour", time: s2b.time, save: makeFile([s0, s1, s2b]), expectedRev: 2 }, 170);
  assert.equal(missingKnown.status, "stale");
});
