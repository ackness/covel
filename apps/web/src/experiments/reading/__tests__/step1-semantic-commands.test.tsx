import { StrictMode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  SettingsRevisionConflictError,
  SettingsStore,
  type SettingsBackendAdapter,
} from "@covel/settings";
import i18n from "@/i18n";
import { NoticeHost } from "@/components/ui/notice-host.js";
import { getNoticeSnapshot, resetNoticeCenter } from "@/lib/notice-center.js";
import {
  createReadingProposalHost,
  getExpandUpdates,
  proposeExpandUpdates,
  READING_TARGET_KEY,
} from "../reading-commands.js";
import { SettingWidget as BaseSettingWidget } from "@/settings/widgets/index.js";
import { Dialog } from "../dialog-native.js";
import { SettingWidget } from "../reading-setting-widget.js";

const testStoreRef = vi.hoisted(() => ({
  current: null as SettingsStore | null,
}));

vi.mock("@/settings/store.js", () => ({
  getSettings: () => {
    if (!testStoreRef.current) {
      throw new Error("Test store is not initialized");
    }
    return testStoreRef.current;
  },
}));

function createVersionedHarness(initialEntries: Record<string, unknown> = {}) {
  let bundle = {
    schemaVersion: 2 as const,
    revision: 1,
    savedAt: "2026-12-14T00:00:00.000Z",
    entries: structuredClone(initialEntries),
  };
  let nextWriteGate: (() => Promise<void>) | null = null;
  let injectFailure: Error | null = null;
  const saveCalls: Array<{
    entries: Record<string, unknown>;
    expectedRevision: number;
  }> = [];

  const adapter: SettingsBackendAdapter = {
    async load() {
      return structuredClone(bundle.entries);
    },
    async save(entries) {
      bundle = {
        ...bundle,
        revision: bundle.revision + 1,
        entries: structuredClone(entries),
      };
    },
    async loadSecrets() {
      return {};
    },
    async saveSecrets() {},
    async loadWithRevision() {
      return structuredClone(bundle);
    },
    async saveWithRevision(entries, expectedRevision) {
      saveCalls.push({
        entries: structuredClone(entries),
        expectedRevision,
      });
      if (nextWriteGate) {
        const waitGate = nextWriteGate;
        nextWriteGate = null;
        await waitGate();
      }
      if (injectFailure) {
        const err = injectFailure;
        injectFailure = null;
        throw err;
      }
      if (expectedRevision !== bundle.revision) {
        throw new SettingsRevisionConflictError(bundle.revision);
      }
      bundle = {
        schemaVersion: 2,
        revision: bundle.revision + 1,
        savedAt: "2026-12-14T00:00:01.000Z",
        entries: structuredClone(entries),
      };
      return structuredClone(bundle);
    },
  };

  const store = new SettingsStore(adapter);
  store.register({
    key: READING_TARGET_KEY,
    schema: z.boolean(),
    default: false,
    group: "general",
    widget: "toggle",
    label: "Open turn updates by default",
    description: "Expand turn updates under each turn",
  });
  store.register({
    key: "ui.developerView",
    schema: z.boolean(),
    default: false,
    group: "general",
    widget: "toggle",
    label: "Developer mode",
  });

  let activeTargetSubs = 0;
  const rawSubscribe = store.subscribe.bind(store);
  const trackedSubs: Array<{ active: boolean }> = [];
  vi.spyOn(store, "subscribe").mockImplementation(((
    key: Parameters<typeof store.subscribe>[0],
    cb: Parameters<typeof store.subscribe>[1],
  ) => {
    const rawUnsub = rawSubscribe(key, cb);
    if (key === READING_TARGET_KEY) {
      activeTargetSubs += 1;
      const entry = { active: true };
      trackedSubs.push(entry);
      return () => {
        if (entry.active) {
          entry.active = false;
          activeTargetSubs -= 1;
        }
        rawUnsub();
      };
    }
    return rawUnsub;
  }) as typeof store.subscribe);

  return {
    store,
    saveCalls,
    getActiveTargetSubCount: () => activeTargetSubs,
    getBundle: () => structuredClone(bundle),
    setExternalEntries: (entries: Record<string, unknown>) => {
      bundle = {
        ...bundle,
        revision: bundle.revision + 1,
        entries: structuredClone(entries),
      };
    },
    failNextSave: (err: Error) => {
      injectFailure = err;
    },
    deferNextSave: () => {
      let releaseGate!: () => void;
      let markStarted!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      nextWriteGate = () => {
        markStarted();
        return gate;
      };
      return {
        release: releaseGate,
        started,
      };
    },
  };
}

const TARGET_ENTRY = {
  key: READING_TARGET_KEY,
  schema: z.boolean(),
  default: false,
  group: "general" as const,
  widget: "toggle" as const,
  label: "Open turn updates by default",
  description: "Expand turn updates under each turn",
};

describe("Step 1 semantic command baseline", () => {
  beforeEach(async () => {
    resetNoticeCenter();
    await i18n.changeLanguage("en-US");
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    resetNoticeCenter();
    testStoreRef.current = null;
  });

  it("reads, proposes, rejects with zero writes, applies once, and persists in versioned store", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    const baseView = render(<BaseSettingWidget entry={TARGET_ENTRY} />);
    const baseSubCount = harness.getActiveTargetSubCount();
    baseView.unmount();
    expect(harness.getActiveTargetSubCount()).toBe(0);

    const view = render(
      <>
        <Dialog open>
          <SettingWidget entry={TARGET_ENTRY} />
        </Dialog>
        <NoticeHost />
      </>,
    );

    expect(harness.getActiveTargetSubCount()).toBe(baseSubCount + 1);
    expect(getExpandUpdates(harness.store)).toEqual({
      value: false,
      writable: true,
      overridden: false,
    });

    // Propose via fixed test driver button -> creates pending bar without writing
    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    const bar = screen.getByTestId("exp-proposal-review-bar");
    expect(bar.getAttribute("data-exp-request-id")).toBeTruthy();
    expect(harness.saveCalls).toHaveLength(0);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(false);

    // Reject -> zero writes
    fireEvent.click(screen.getByTestId("exp-reject-proposal"));
    expect(screen.queryByTestId("exp-proposal-review-bar")).toBeNull();
    expect(harness.saveCalls).toHaveLength(0);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(false);

    // Generate again and Apply -> writes once and persists
    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("exp-apply-proposal"));
    });

    await waitFor(() =>
      expect(screen.getByTestId("exp-apply-count").textContent).toBe("1"),
    );
    expect(harness.saveCalls).toHaveLength(1);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);
    expect(harness.getBundle().entries[READING_TARGET_KEY]).toBe(true);
    expect(screen.getByTestId("exp-status").textContent).toBe("applied");
    expect(screen.queryByTestId("exp-proposal-review-bar")).toBeNull();

    view.unmount();
    expect(harness.getActiveTargetSubCount()).toBe(0);
  });

  it("synchronously supersedes pending proposal on manual switch or Use default", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    render(
      <Dialog open>
        <SettingWidget entry={TARGET_ENTRY} />
      </Dialog>,
    );

    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    expect(screen.getByTestId("exp-proposal-review-bar")).toBeTruthy();

    // Human manually clicks Switch -> pending proposal immediately superseded
    const switchEl = screen.getByRole("switch", {
      name: "Open turn updates by default",
    });
    await act(async () => {
      fireEvent.click(switchEl);
    });
    expect(screen.queryByTestId("exp-proposal-review-bar")).toBeNull();
    expect(screen.getByTestId("exp-status").textContent).toBe("superseded");
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);

    // Propose false, then human clicks "Use default" -> immediately superseded
    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    expect(screen.getByTestId("exp-proposal-review-bar")).toBeTruthy();
    const useDefaultBtn = screen.getByRole("button", { name: "Use default" });
    await act(async () => {
      fireEvent.click(useDefaultBtn);
    });
    expect(screen.queryByTestId("exp-proposal-review-bar")).toBeNull();
    expect(screen.getByTestId("exp-status").textContent).toBe("superseded");
    expect(harness.store.has(READING_TARGET_KEY)).toBe(false);
  });

  it("rolls back failure, sanitizes raw error text across DOM and notices, and allows retry", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    render(
      <>
        <Dialog open>
          <SettingWidget entry={TARGET_ENTRY} />
        </Dialog>
        <NoticeHost />
      </>,
    );

    const secretSentinel = "Bearer SECRET_ERR_SENTINEL_42 raw dump";
    harness.failNextSave(new Error(secretSentinel));
    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("exp-apply-proposal"));
    });

    await waitFor(() =>
      expect(screen.getByTestId("exp-status").textContent).toBe("failed"),
    );
    expect(screen.getByTestId("exp-apply-count").textContent).toBe("0");
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(false);
    expect(harness.getBundle().entries[READING_TARGET_KEY]).toBeUndefined();
    expect(screen.getByText("Could not save setting")).toBeTruthy();
    expect(screen.getByText(/persistence_failed/)).toBeTruthy();

    // Sentinel must NEVER leak into DOM, toasts, or copyable notice history
    expect(document.body.textContent).not.toContain(secretSentinel);
    const snap = getNoticeSnapshot();
    expect(JSON.stringify(snap.toasts)).not.toContain("SECRET_ERR_SENTINEL_42");
    expect(JSON.stringify(snap.history)).not.toContain(
      "SECRET_ERR_SENTINEL_42",
    );

    // Retry cleanly succeeds
    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("exp-apply-proposal"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("exp-apply-count").textContent).toBe("1"),
    );
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);
  });

  it("keeps slow write across TTL isolated from busy propose (both commit and failure paths)", async () => {
    const harness = createVersionedHarness({ "ui.developerView": true });
    await harness.store.init();
    testStoreRef.current = harness.store;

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
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-a" }).accepted,
    ).toBe(true);
    const applyA = host.apply("r-a", "d-slow");
    await deferredSuccess.started;

    nowMs += 10_000; // past expiresAt while in-flight
    const busyWhileApplying = proposeExpandUpdates(host, {
      value: false,
      requestId: "r-b",
    });
    expect(busyWhileApplying).toMatchObject({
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

    // Failure path: slow write fails across TTL -> settles on approved request r-c, never overwritten by r-d
    const deferredFail = harness.deferNextSave();
    harness.failNextSave(new DOMException("Disk full", "QuotaExceededError"));
    expect(
      proposeExpandUpdates(host, { value: false, requestId: "r-c" }).accepted,
    ).toBe(true);
    const applyC = host.apply("r-c", "d-slow");
    await deferredFail.started;

    nowMs += 10_000;
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-d" }),
    ).toMatchObject({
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
    expect(
      proposeExpandUpdates(host, { value: false, requestId: "r-e" }).accepted,
    ).toBe(true);
    const applyE = host.apply("r-e", "d-slow");
    nowMs += 10_000; // before microtask dequeues
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-f" }),
    ).toMatchObject({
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
    host.dispose();
  });

  it("handles React StrictMode double setup/cleanup without leaked subscriptions", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    const baseView = render(
      <StrictMode>
        <BaseSettingWidget entry={TARGET_ENTRY} />
      </StrictMode>,
    );
    const baseSubCount = harness.getActiveTargetSubCount();
    baseView.unmount();
    expect(harness.getActiveTargetSubCount()).toBe(0);

    const view = render(
      <StrictMode>
        <Dialog open>
          <SettingWidget entry={TARGET_ENTRY} />
        </Dialog>
      </StrictMode>,
    );

    expect(harness.getActiveTargetSubCount()).toBe(baseSubCount + 1);
    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    expect(screen.getByTestId("exp-proposal-review-bar")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId("exp-apply-proposal"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("exp-apply-count").textContent).toBe("1"),
    );
    expect(harness.saveCalls).toHaveLength(1);

    view.unmount();
    expect(harness.getActiveTargetSubCount()).toBe(0);
  });

  it("binds apply/reject to host generation and requestId across pane switches and reopen", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    let nowMs = 1_000;
    const host = createReadingProposalHost(harness.store, {
      dialogInstanceId: "gen-1",
      ttlMs: 5_000,
      now: () => nowMs,
    });
    const detach = host.attach();
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "req-1" }).accepted,
    ).toBe(true);

    // Mismatched requestId or host generation returns stale error with zero writes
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
    host.dispose();

    const baseView = render(<BaseSettingWidget entry={TARGET_ENTRY} />);
    const baseSubCount = harness.getActiveTargetSubCount();
    baseView.unmount();

    // UI test: pane switch unmounts TargetReadingWidget & revokes pending proposal; remount creates distinct host generation
    const view = render(
      <Dialog open>
        <div key="pane-reading">
          <SettingWidget entry={TARGET_ENTRY} />
        </div>
      </Dialog>,
    );
    expect(harness.getActiveTargetSubCount()).toBe(baseSubCount + 1);
    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    const firstHostId = screen
      .getByTestId("exp-reading-panel")
      .getAttribute("data-exp-host-id");
    expect(screen.getByTestId("exp-proposal-review-bar")).toBeTruthy();

    // Leave Reading pane while Dialog remains open -> active sub drops to 0
    view.rerender(
      <Dialog open>
        <div key="pane-appearance">Other pane</div>
      </Dialog>,
    );
    expect(harness.getActiveTargetSubCount()).toBe(0);

    // Switch back to Reading pane -> fresh host generation, no stale pending bar
    view.rerender(
      <Dialog open>
        <div key="pane-reading">
          <SettingWidget entry={TARGET_ENTRY} />
        </div>
      </Dialog>,
    );
    expect(harness.getActiveTargetSubCount()).toBe(baseSubCount + 1);
    const secondHostId = screen
      .getByTestId("exp-reading-panel")
      .getAttribute("data-exp-host-id");
    expect(secondHostId).not.toBe(firstHostId);
    expect(screen.queryByTestId("exp-proposal-review-bar")).toBeNull();

    // Close Dialog (open={false} detaches host even if child remains mounted) and reopen -> distinct generation
    view.rerender(
      <Dialog open={false}>
        <div key="pane-reading">
          <SettingWidget entry={TARGET_ENTRY} />
        </div>
      </Dialog>,
    );
    expect(harness.getActiveTargetSubCount()).toBe(baseSubCount);
    view.rerender(
      <Dialog open>
        <div key="pane-reading">
          <SettingWidget entry={TARGET_ENTRY} />
        </div>
      </Dialog>,
    );
    const thirdHostId = screen
      .getByTestId("exp-reading-panel")
      .getAttribute("data-exp-host-id");
    expect(thirdHostId).not.toBe(secondHostId);
    view.unmount();
  });

  it("enforces exact TTL boundary, auto timer notify, noop/terminal replay, immutability, and has-bit change", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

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
      proposeExpandUpdates(host, {
        value: true,
        requestId: "r-bad-1",
        key: "ui.developerView",
      }).status,
    ).toBe("invalid");
    expect(
      proposeExpandUpdates(host, { value: "true", requestId: "r-bad-2" })
        .status,
    ).toBe("invalid");

    // Noop records receipt and conflict checks against different value
    expect(
      proposeExpandUpdates(host, { value: false, requestId: "r-noop" }),
    ).toMatchObject({
      accepted: false,
      status: "noop",
      code: "already_at_value",
    });
    expect(
      proposeExpandUpdates(host, { value: false, requestId: "r-noop" }),
    ).toMatchObject({
      accepted: false,
      status: "noop",
      code: "already_at_value",
    });
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-noop" }),
    ).toMatchObject({
      accepted: false,
      status: "conflict",
      code: "request_id_conflict",
    });

    // Frozen returned snapshots
    const r1 = proposeExpandUpdates(host, { value: true, requestId: "r-1" });
    expect(r1.accepted).toBe(true);
    expect(Object.isFrozen(r1.proposal)).toBe(true);
    expect(Object.isFrozen(host.getState())).toBe(true);
    expect(Object.isFrozen(host.getState().proposal)).toBe(true);

    // Exact TTL boundary (now === expiresAt) via timer automatically notifies without calling propose/apply
    const beforeTimerNotifications = notifications;
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(notifications).toBeGreaterThan(beforeTimerNotifications);
    expect(host.getState().proposal?.status).toBe("expired");
    expect(host.reject("r-1", "d1")).toMatchObject({
      ok: false,
      status: "expired",
    });

    // Reject checks TTL synchronously even if timer hasn't run
    vi.setSystemTime(new Date("2026-12-14T00:01:00.000Z"));
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-ttl-rej" })
        .accepted,
    ).toBe(true);
    vi.setSystemTime(new Date("2026-12-14T00:01:05.000Z"));
    expect(host.reject("r-ttl-rej", "d1")).toMatchObject({
      ok: false,
      status: "expired",
      errorCode: "proposal_expired",
    });

    // Terminal replay must NEVER return accepted: true
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-rej" }).accepted,
    ).toBe(true);
    expect(host.reject("r-rej", "d1")).toMatchObject({
      ok: true,
      status: "rejected",
    });
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-rej" }),
    ).toMatchObject({
      accepted: false,
      status: "rejected",
      code: "already_terminal",
    });

    // Same visible value (false) transitioning has:false -> has:true supersedes pending proposal
    expect(harness.store.has(READING_TARGET_KEY)).toBe(false);
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-has" }).accepted,
    ).toBe(true);
    await harness.store.set<boolean>(READING_TARGET_KEY, false);
    expect(host.getState().proposal).toMatchObject({
      requestId: "r-has",
      status: "superseded",
      errorCode: "state_changed",
    });

    // Cross-window external update supersedes pending proposal & refresh leaves other keys intact
    expect(
      proposeExpandUpdates(host, { value: true, requestId: "r-ext" }).accepted,
    ).toBe(true);
    harness.setExternalEntries({
      [READING_TARGET_KEY]: true,
      "ui.developerView": true,
    });
    await harness.store.refresh();
    expect(host.getState().proposal?.status).toBe("superseded");
    expect(harness.store.get<boolean>("ui.developerView")).toBe(true);

    // dispose refreshes cachedState snapshot immediately
    expect(
      proposeExpandUpdates(host, { value: false, requestId: "r-disp" })
        .accepted,
    ).toBe(true);
    detach();
    host.dispose();
    expect(host.getState().active).toBe(false);
    expect(host.getState().proposal?.status).toBe("expired");
  });

  it("prevents double-click writes, aborts queued apply on close, and respects zh-CN labels", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    // 1) Closing dialog right after apply() queues (before microtask dequeue) aborts with zero writes
    const hostQueuedClose = createReadingProposalHost(harness.store, {
      dialogInstanceId: "d-queued-close",
    });
    const detachClose = hostQueuedClose.attach();
    proposeExpandUpdates(hostQueuedClose, { value: true, requestId: "r-q1" });
    const queuedPromise = hostQueuedClose.apply("r-q1", "d-queued-close");
    detachClose();
    expect(await queuedPromise).toMatchObject({
      ok: false,
      status: "expired",
      errorCode: "context_left",
    });
    expect(harness.saveCalls).toHaveLength(0);
    hostQueuedClose.dispose();

    // 2) Double-click both while queued and while saveWithRevision is in-flight
    const deferred = harness.deferNextSave();
    const host = createReadingProposalHost(harness.store, {
      dialogInstanceId: "d-dbl",
    });
    const detach = host.attach();
    proposeExpandUpdates(host, { value: true, requestId: "r-dbl" });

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
    host.dispose();

    // 3) Localized zh-CN review bar labels
    await i18n.changeLanguage("zh-CN");
    const uiView = render(
      <Dialog open>
        <SettingWidget entry={TARGET_ENTRY} />
      </Dialog>,
    );
    fireEvent.click(screen.getByTestId("exp-generate-proposal"));
    expect(screen.getByText("建议修改")).toBeTruthy();
    expect(screen.getByRole("button", { name: "应用" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
    uiView.unmount();
  });
});
