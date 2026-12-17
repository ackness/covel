// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { resetNoticeCenter } from "@/lib/notice-center.js";
import {
  createReadingProposalHost,
  getExpandUpdates,
  READING_TARGET_KEY,
} from "../reading-commands.js";
import { createVersionedHarness } from "./harness.js";

describe("createReadingProposalHost", () => {
  beforeEach(async () => {
    resetNoticeCenter();
    await i18n.changeLanguage("en-US");
  });

  afterEach(() => {
    vi.useRealTimers();
    resetNoticeCenter();
  });

  it("reads expand-updates value, writability, and override state", async () => {
    const { store } = createVersionedHarness();
    expect(getExpandUpdates(store)).toEqual({
      value: false,
      writable: false,
      overridden: false,
    });
    await store.init();
    expect(getExpandUpdates(store)).toEqual({
      value: false,
      writable: true,
      overridden: false,
    });
    await store.set(READING_TARGET_KEY, true);
    expect(getExpandUpdates(store)).toEqual({
      value: true,
      writable: true,
      overridden: true,
    });
  });

  it.each(["reattach", "replace attachment", "manual edit"] as const)(
    "revokes queued approval on %s before the store write",
    async (action) => {
      const { store, saveCalls } = createVersionedHarness();
      await store.init();
      const host = createReadingProposalHost(store, {
        dialogInstanceId: "dialog",
      });
      const detach = host.attach();
      host.propose({ value: true, requestId: "first" });
      const pending = host.apply("first", "dialog");
      if (action === "manual edit") {
        host.invalidateForHumanEdit();
      } else {
        if (action === "reattach") detach();
        const detachReplacement = host.attach();
        const status = "expired";
        expect(await pending).toMatchObject({ ok: false, status });
        expect(saveCalls).toHaveLength(0);
        expect(host.getState()).toMatchObject({
          applying: false,
          proposal: { status },
        });
        expect(host.propose({ value: true, requestId: "next" }).accepted).toBe(
          true,
        );
        detachReplacement();
        return;
      }
      expect(await pending).toMatchObject({ ok: false, status: "superseded" });
      expect(saveCalls).toHaveLength(0);
      expect(host.getState()).toMatchObject({
        applying: false,
        proposal: { status: "superseded" },
      });
      expect(host.propose({ value: true, requestId: "next" }).accepted).toBe(
        true,
      );
      detach();
    },
  );

  it("preserves supersession if the host detaches while an approval is queued", async () => {
    const { store, saveCalls } = createVersionedHarness();
    await store.init();
    const host = createReadingProposalHost(store, {
      dialogInstanceId: "dialog",
    });
    const detach = host.attach();
    host.propose({ value: true, requestId: "r" });
    const write = store.set(READING_TARGET_KEY, true);
    const pending = host.apply("r", "dialog");
    // Run the store's change handler synchronously in the queue window.
    const handler = vi.mocked(store.subscribe).mock.calls[0]![1];
    handler(true);
    expect(host.getState().proposal?.status).toBe("superseded");
    detach();
    await write;
    expect(await pending).toMatchObject({ ok: false, status: "superseded" });
    expect(host.getState().proposal).toMatchObject({
      status: "superseded",
      errorCode: "state_changed",
    });
    expect(saveCalls).toHaveLength(1);
  });

  it("requires a dialog id at runtime and isolates failing listeners", async () => {
    const { store, saveCalls } = createVersionedHarness();
    await store.init();
    const host = createReadingProposalHost(store, {
      dialogInstanceId: "dialog",
    });
    const detach = host.attach();
    host.propose({ value: true, requestId: "r" });
    expect(await Reflect.apply(host.apply, host, ["r"])).toMatchObject({
      ok: false,
      errorCode: "stale_host_generation",
    });
    expect(Reflect.apply(host.reject, host, ["r"])).toMatchObject({
      ok: false,
      errorCode: "stale_host_generation",
    });
    const other = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      host.subscribe(() => {
        throw new Error("private observer error");
      });
      host.subscribe(other);
      expect(await host.apply("r", "dialog")).toMatchObject({
        ok: true,
        status: "applied",
      });
      expect(saveCalls).toHaveLength(1);
      expect(other).toHaveBeenCalled();
      expect(host.getState().applying).toBe(false);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(
        "private observer error",
      );
    } finally {
      detach();
      warn.mockRestore();
    }
  });

  it.each([false, true])(
    "finishes an in-flight write cleanly even when the host detaches mid-save (reattach=%s)",
    async (reattach) => {
      const harness = createVersionedHarness();
      await harness.store.init();
      const host = createReadingProposalHost(harness.store, {
        dialogInstanceId: "dialog",
      });
      const detach = host.attach();
      host.propose({ value: true, requestId: "r" });
      const gate = harness.deferNextSave();
      const pending = host.apply("r", "dialog");
      await gate.started;
      detach();
      const detachNext = reattach ? host.attach() : null;
      gate.release();
      expect(await pending).toMatchObject({
        ok: true,
        status: "applied",
        persistedValue: true,
      });
      expect(host.getState()).toMatchObject({
        applying: false,
        proposal: { status: "applied", persistedValue: true },
      });
      expect(harness.saveCalls).toHaveLength(1);
      detachNext?.();
    },
  );

  it("keeps the successful receipt when a later local write is already visible", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    const host = createReadingProposalHost(harness.store, {
      dialogInstanceId: "dialog",
    });
    const detach = host.attach();
    host.propose({ value: true, requestId: "r" });
    const gate = harness.deferNextSave();
    const applying = host.apply("r", "dialog");
    await gate.started;
    const later = harness.store.set(READING_TARGET_KEY, false);
    gate.release();
    const receipt = await applying;
    await later;
    expect(receipt).toMatchObject({
      ok: true,
      status: "applied",
      persistedValue: true,
    });
    expect(host.getState().proposal).toMatchObject({
      status: "applied",
      persistedValue: true,
    });
    expect(
      harness.saveCalls.map(({ entries }) => entries[READING_TARGET_KEY]),
    ).toEqual([true, false]);
    expect(harness.getBundle().entries[READING_TARGET_KEY]).toBe(false);
    expect(harness.store.get(READING_TARGET_KEY)).toBe(false);
    detach();
  });

  it("bounds replay history across both terminal and unchanged requests", async () => {
    const { store } = createVersionedHarness();
    await store.init();
    const host = createReadingProposalHost(store, {
      dialogInstanceId: "dialog",
    });
    const detach = host.attach();
    for (let i = 0; i <= 128; i++) {
      const requestId = String(i);
      if (host.propose({ value: i % 2 === 0, requestId }).accepted)
        host.reject(requestId, "dialog");
    }
    expect(host.propose({ value: true, requestId: "128" }).status).toBe(
      "rejected",
    );
    expect(host.propose({ value: true, requestId: "127" }).status).toBe(
      "conflict",
    );
    expect(host.propose({ value: true, requestId: "0" }).status).toBe(
      "pending",
    );
    detach();
  });

  it("keeps slow write across TTL isolated from busy propose (both commit and failure paths)", async () => {
    const harness = createVersionedHarness({ "ui.developerView": true });
    await harness.store.init();

    let nowMs = 1_000;
    const host = createReadingProposalHost(harness.store, {
      dialogInstanceId: "d-slow",
      ttlMs: 5_000,
      now: () => nowMs,
    });
    expect(harness.getActiveTargetSubCount()).toBe(0);
    const detach = host.attach();
    expect(harness.getActiveTargetSubCount()).toBe(1);

    // Commit path: slow write spans past expiresAt -> new propose returns busy, commit succeeds once
    const deferredSuccess = harness.deferNextSave();
    expect(host.propose({ value: true, requestId: "r-a" }).accepted).toBe(true);
    const applyA = host.apply("r-a", "d-slow");
    await deferredSuccess.started;

    nowMs += 10_000;
    expect(host.propose({ value: false, requestId: "r-b" })).toMatchObject({
      accepted: false,
      status: "busy",
      code: "applying_in_progress",
    });
    expect(host.getState().proposal?.requestId).toBe("r-a");
    expect(host.getState().proposal?.status).toBe("pending");

    deferredSuccess.release();
    expect(await applyA).toMatchObject({
      ok: true,
      status: "applied",
      persistedValue: true,
    });
    expect(host.getState().proposal).toMatchObject({
      requestId: "r-a",
      status: "applied",
      persistedValue: true,
    });
    expect(harness.saveCalls).toHaveLength(1);
    expect(harness.getBundle().revision).toBe(2);
    expect(harness.store.get<boolean>("ui.developerView")).toBe(true);

    // Failure path: slow write fails across TTL -> settles on approved request r-c
    const deferredFail = harness.deferNextSave();
    harness.failNextSave(new DOMException("Disk full", "QuotaExceededError"));
    expect(host.propose({ value: false, requestId: "r-c" }).accepted).toBe(
      true,
    );
    const applyC = host.apply("r-c", "d-slow");
    await deferredFail.started;

    nowMs += 10_000;
    expect(host.propose({ value: true, requestId: "r-d" })).toMatchObject({
      accepted: false,
      status: "busy",
      code: "applying_in_progress",
    });
    deferredFail.release();
    expect(await applyC).toMatchObject({
      ok: false,
      status: "failed",
      errorCode: "quota_exceeded",
    });
    expect(host.getState().proposal).toMatchObject({
      requestId: "r-c",
      status: "failed",
      errorCode: "quota_exceeded",
    });
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);
    expect(harness.saveCalls).toHaveLength(2);

    // Pre-dequeue TTL expiration with busy guard
    expect(host.propose({ value: false, requestId: "r-e" }).accepted).toBe(
      true,
    );
    const applyE = host.apply("r-e", "d-slow");
    nowMs += 10_000;
    expect(host.propose({ value: true, requestId: "r-f" })).toMatchObject({
      accepted: false,
      status: "busy",
      code: "applying_in_progress",
    });
    expect(await applyE).toMatchObject({
      ok: false,
      status: "expired",
      errorCode: "proposal_expired",
    });
    expect(harness.saveCalls).toHaveLength(2);

    detach();
    expect(harness.getActiveTargetSubCount()).toBe(0);
  });

  it("binds apply/reject to host generation and requestId", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();

    const host = createReadingProposalHost(harness.store, {
      dialogInstanceId: "gen-1",
      ttlMs: 5_000,
    });
    const detach = host.attach();
    expect(host.propose({ value: true, requestId: "req-1" }).accepted).toBe(
      true,
    );

    expect(await host.apply("req-other", "gen-1")).toMatchObject({
      ok: false,
      status: "superseded",
      errorCode: "stale_request_id",
    });
    expect(host.reject("req-other", "gen-1")).toMatchObject({
      ok: false,
      status: "superseded",
      errorCode: "stale_request_id",
    });
    expect(await host.apply("req-1", "gen-0")).toMatchObject({
      ok: false,
      status: "superseded",
      errorCode: "stale_host_generation",
    });
    expect(host.reject("req-1", "gen-0")).toMatchObject({
      ok: false,
      status: "superseded",
      errorCode: "stale_host_generation",
    });
    expect(harness.saveCalls).toHaveLength(0);
    expect(host.getState().proposal?.status).toBe("pending");
    detach();
  });

  it("enforces schema, exact TTL boundary, auto timer notify, noop/terminal replay, immutability, and has-bit change", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T00:00:00.000Z"));

    const host = createReadingProposalHost(harness.store, {
      dialogInstanceId: "d1",
      ttlMs: 5_000,
    });
    const detach = host.attach();

    let notifications = 0;
    host.subscribe(() => {
      notifications += 1;
    });

    // Strict schema rejects unknown keys / wrong types
    expect(
      host.propose({
        value: true,
        requestId: "r-bad-1",
        key: "ui.developerView",
      }).status,
    ).toBe("invalid");
    expect(host.propose({ value: "true", requestId: "r-bad-2" }).status).toBe(
      "invalid",
    );

    // Noop records receipt and conflict checks against different value
    expect(host.propose({ value: false, requestId: "r-noop" })).toMatchObject({
      accepted: false,
      status: "noop",
      code: "already_at_value",
    });
    expect(host.propose({ value: false, requestId: "r-noop" })).toMatchObject({
      accepted: false,
      status: "noop",
      code: "already_at_value",
    });
    expect(host.propose({ value: true, requestId: "r-noop" })).toMatchObject({
      accepted: false,
      status: "conflict",
      code: "request_id_conflict",
    });

    // Frozen returned snapshots
    const r1 = host.propose({ value: true, requestId: "r-1" });
    expect(r1.accepted).toBe(true);
    expect(Object.isFrozen(r1.proposal)).toBe(true);
    expect(Object.isFrozen(host.getState())).toBe(true);
    expect(Object.isFrozen(host.getState().proposal)).toBe(true);

    // Exact TTL boundary (now === expiresAt) via timer automatically notifies
    const beforeTimerNotifications = notifications;
    vi.advanceTimersByTime(5_000);
    expect(notifications).toBeGreaterThan(beforeTimerNotifications);
    expect(host.getState().proposal?.status).toBe("expired");
    expect(host.reject("r-1", "d1")).toMatchObject({
      ok: false,
      status: "expired",
    });

    // Reject checks TTL synchronously even if timer hasn't run
    vi.setSystemTime(new Date("2026-12-14T00:01:00.000Z"));
    expect(host.propose({ value: true, requestId: "r-ttl-rej" }).accepted).toBe(
      true,
    );
    vi.setSystemTime(new Date("2026-12-14T00:01:05.000Z"));
    expect(host.reject("r-ttl-rej", "d1")).toMatchObject({
      ok: false,
      status: "expired",
      errorCode: "proposal_expired",
    });

    // Terminal replay must NEVER return accepted: true
    expect(host.propose({ value: true, requestId: "r-rej" }).accepted).toBe(
      true,
    );
    expect(host.reject("r-rej", "d1")).toMatchObject({
      ok: true,
      status: "rejected",
    });
    expect(host.propose({ value: true, requestId: "r-rej" })).toMatchObject({
      accepted: false,
      status: "rejected",
      code: "already_terminal",
    });

    // Same visible value (false) transitioning has:false -> has:true supersedes pending proposal
    expect(harness.store.has(READING_TARGET_KEY)).toBe(false);
    expect(host.propose({ value: true, requestId: "r-has" }).accepted).toBe(
      true,
    );
    await harness.store.set<boolean>(READING_TARGET_KEY, false);
    expect(host.getState().proposal).toMatchObject({
      requestId: "r-has",
      status: "superseded",
      errorCode: "state_changed",
    });

    // Cross-window external update supersedes pending proposal & refresh leaves other keys intact
    expect(host.propose({ value: true, requestId: "r-ext" }).accepted).toBe(
      true,
    );
    harness.setExternalEntries({
      [READING_TARGET_KEY]: true,
      "ui.developerView": true,
    });
    await harness.store.refresh();
    expect(host.getState().proposal?.status).toBe("superseded");
    expect(harness.store.get<boolean>("ui.developerView")).toBe(true);

    // Detach refreshes cachedState snapshot immediately
    expect(host.propose({ value: false, requestId: "r-det" }).accepted).toBe(
      true,
    );
    detach();
    expect(host.getState().active).toBe(false);
    expect(host.getState().proposal?.status).toBe("expired");
  });

  it("prevents double-click writes and aborts queued apply on detach", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();

    // Closing pane right after apply() queues aborts with zero writes
    const hostQueuedClose = createReadingProposalHost(harness.store, {
      dialogInstanceId: "d-queued-close",
    });
    const detachClose = hostQueuedClose.attach();
    hostQueuedClose.propose({ value: true, requestId: "r-q1" });
    const queuedPromise = hostQueuedClose.apply("r-q1", "d-queued-close");
    detachClose();
    expect(await queuedPromise).toMatchObject({
      ok: false,
      status: "expired",
      errorCode: "context_left",
    });
    expect(harness.saveCalls).toHaveLength(0);

    // Double-click both while queued and while saveWithRevision is in-flight
    const deferred = harness.deferNextSave();
    const host = createReadingProposalHost(harness.store, {
      dialogInstanceId: "d-dbl",
    });
    const detach = host.attach();
    host.propose({ value: true, requestId: "r-dbl" });

    const firstApply = host.apply("r-dbl", "d-dbl");
    expect(await host.apply("r-dbl", "d-dbl")).toMatchObject({
      ok: false,
      errorCode: "applying_in_progress",
    });
    await deferred.started;
    expect(await host.apply("r-dbl", "d-dbl")).toMatchObject({
      ok: false,
      errorCode: "applying_in_progress",
    });

    deferred.release();
    expect(await firstApply).toMatchObject({
      ok: true,
      status: "applied",
      persistedValue: true,
    });
    expect(harness.saveCalls).toHaveLength(1);
    detach();
  });
});
