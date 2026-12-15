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
import { ProposalReviewBar } from "../ProposalReviewBar.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import {
  ReadingSettingWidget,
  proposeReadingChange,
} from "../reading-setting-widget.js";

vi.mock("../reading-commands.js", { spy: true });

function mountedState() {
  const result = vi
    .mocked(createReadingProposalHost)
    .mock.results.findLast(
      (call) => call.type === "return" && call.value.getState().active,
    );
  if (!result || result.type !== "return")
    throw new Error("Missing reading host");
  return result.value.getState();
}

function suggestChange() {
  const store = testStoreRef.current!;
  act(() => {
    const result = proposeReadingChange({
      requestId: crypto.randomUUID(),
      value: !store.get<boolean>(READING_TARGET_KEY),
    });
    expect(result.accepted).toBe(true);
  });
}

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

describe("Reading preference proposals", () => {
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
          <ReadingSettingWidget entry={TARGET_ENTRY} />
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

    // Propose from the active pane -> creates pending bar without writing
    suggestChange();
    const bar = screen.getByRole("group", { name: "Suggested change" });
    expect(bar.getAttribute("aria-describedby")).toBeTruthy();
    expect(mountedState().proposal?.requestId).toBeTruthy();
    expect(harness.saveCalls).toHaveLength(0);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(false);

    // Reject -> zero writes
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(
      screen.queryByRole("group", { name: "Suggested change" }),
    ).toBeNull();
    expect(harness.saveCalls).toHaveLength(0);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(false);

    // Generate again and Apply -> writes once and persists
    suggestChange();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });

    await waitFor(() => expect(mountedState().applyCount).toBe(1));
    expect(harness.saveCalls).toHaveLength(1);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);
    expect(harness.getBundle().entries[READING_TARGET_KEY]).toBe(true);
    expect(mountedState().lastStatus).toBe("applied");
    expect(
      screen.queryByRole("group", { name: "Suggested change" }),
    ).toBeNull();

    view.unmount();
    expect(harness.getActiveTargetSubCount()).toBe(0);
  });

  it("synchronously supersedes pending proposal on manual switch or Use default", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    render(
      <Dialog open>
        <ReadingSettingWidget entry={TARGET_ENTRY} />
      </Dialog>,
    );

    suggestChange();
    expect(
      screen.getByRole("group", { name: "Suggested change" }),
    ).toBeTruthy();

    // Human manually clicks Switch -> pending proposal immediately superseded
    const switchEl = screen.getByRole("switch", {
      name: "Open turn updates by default",
    });
    await act(async () => {
      fireEvent.click(switchEl);
    });
    expect(
      screen.queryByRole("group", { name: "Suggested change" }),
    ).toBeNull();
    expect(mountedState().lastStatus).toBe("superseded");
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);

    // Propose false, then human clicks "Use default" -> immediately superseded
    suggestChange();
    expect(
      screen.getByRole("group", { name: "Suggested change" }),
    ).toBeTruthy();
    const useDefaultBtn = screen.getByRole("button", { name: "Use default" });
    await act(async () => {
      fireEvent.click(useDefaultBtn);
    });
    expect(
      screen.queryByRole("group", { name: "Suggested change" }),
    ).toBeNull();
    expect(mountedState().lastStatus).toBe("superseded");
    expect(harness.store.has(READING_TARGET_KEY)).toBe(false);
  });

  it("rolls back failure, sanitizes raw error text across DOM and notices, and allows retry", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    render(
      <>
        <Dialog open>
          <ReadingSettingWidget entry={TARGET_ENTRY} />
        </Dialog>
        <NoticeHost />
      </>,
    );

    const secretSentinel = "Bearer SECRET_ERR_SENTINEL_42 raw dump";
    harness.failNextSave(new Error(secretSentinel));
    suggestChange();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });

    await waitFor(() => expect(mountedState().lastStatus).toBe("failed"));
    expect(mountedState().applyCount).toBe(0);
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
    suggestChange();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });
    await waitFor(() => expect(mountedState().applyCount).toBe(1));
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);
  });

  it.each(["reattach", "replace attachment", "leave pane", "manual edit"])(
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
      if (action === "manual edit") host.invalidateForHumanEdit();
      else {
        if (action === "reattach") detach();
        if (action === "leave pane") host.invalidateOnContextLeave();
        host.attach();
      }
      const status = action === "manual edit" ? "superseded" : "expired";
      expect(await pending).toMatchObject({ ok: false, status });
      expect(saveCalls).toHaveLength(0);
      expect(host.getState()).toMatchObject({
        applying: false,
        proposal: { status },
      });
      expect(host.propose({ value: true, requestId: "next" }).accepted).toBe(
        true,
      );
      host.dispose();
    },
  );

  it("preserves supersession if the host closes while an approval is queued", async () => {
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
    host.dispose();
  });

  it("requires a dialog id at runtime and isolates failing listeners", async () => {
    const { store, saveCalls } = createVersionedHarness();
    await store.init();
    const host = createReadingProposalHost(store, {
      dialogInstanceId: "dialog",
    });
    host.attach();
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
      warn.mockRestore();
      host.dispose();
    }
  });

  it.each([false, true])(
    "finishes a started write without firing the closed pane's UI callback (reattach=%s)",
    async (reattach) => {
      const harness = createVersionedHarness();
      await harness.store.init();
      const host = createReadingProposalHost(harness.store, {
        dialogInstanceId: "dialog",
      });
      const detach = host.attach();
      host.propose({ value: true, requestId: "r" });
      const gate = harness.deferNextSave();
      const after = vi.fn();
      const view = render(
        <ProposalReviewBar
          host={host}
          proposal={host.getState().proposal}
          applying={false}
          onAfterApply={after}
        />,
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));
        await gate.started;
      });
      view.unmount();
      detach();
      if (reattach) host.attach();
      gate.release();
      await waitFor(() => expect(host.getState().applying).toBe(false));
      expect(host.getState().proposal).toMatchObject({
        status: "applied",
        persistedValue: true,
      });
      expect(harness.saveCalls).toHaveLength(1);
      expect(after).not.toHaveBeenCalled();
      host.dispose();
    },
  );

  it("does not send a suggestion to an ambiguous or missing pane", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;
    const input = { value: true, requestId: "r" };
    expect(proposeReadingChange(input).accepted).toBe(false);
    const first = render(<ReadingSettingWidget entry={TARGET_ENTRY} />);
    const second = render(<ReadingSettingWidget entry={TARGET_ENTRY} />);
    expect(proposeReadingChange(input).accepted).toBe(false);
    expect(screen.queryByText("Suggested change")).toBeNull();
    first.unmount();
    act(() => {
      expect(proposeReadingChange(input).accepted).toBe(true);
    });
    expect(screen.getByText("Suggested change")).toBeTruthy();
    second.unmount();
    expect(harness.saveCalls).toHaveLength(0);
  });

  it("keeps the successful receipt when a later local write is already visible", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    const host = createReadingProposalHost(harness.store, {
      dialogInstanceId: "dialog",
    });
    host.attach();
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
    expect(host.getState()).toMatchObject({
      applyCount: 1,
      proposal: { status: "applied", persistedValue: true },
    });
    expect(
      harness.saveCalls.map(({ entries }) => entries[READING_TARGET_KEY]),
    ).toEqual([true, false]);
    expect(harness.getBundle().entries[READING_TARGET_KEY]).toBe(false);
    expect(harness.store.get(READING_TARGET_KEY)).toBe(false);
    host.dispose();
  });

  it.each([true, false])(
    "only calls the completion handler after success (fail=%s)",
    async (fail) => {
      const harness = createVersionedHarness();
      await harness.store.init();
      const host = createReadingProposalHost(harness.store, {
        dialogInstanceId: "dialog",
      });
      host.attach();
      host.propose({ value: true, requestId: "r" });
      if (fail) harness.failNextSave(new Error("storage error"));
      const after = vi.fn();
      render(
        <ProposalReviewBar
          host={host}
          proposal={host.getState().proposal}
          applying={false}
          onAfterApply={after}
        />,
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      });
      expect(after).toHaveBeenCalledTimes(fail ? 0 : 1);
      host.dispose();
    },
  );

  it("bounds replay history across both terminal and unchanged requests", async () => {
    const { store } = createVersionedHarness();
    await store.init();
    const host = createReadingProposalHost(store, {
      dialogInstanceId: "dialog",
    });
    host.attach();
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
    host.dispose();
  });

  it("retires the focused Apply button when another request replaces an expired suggestion", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;
    vi.useFakeTimers();
    const view = render(<ReadingSettingWidget entry={TARGET_ENTRY} />);
    const live = view.container.querySelector('[aria-live="polite"]');
    suggestChange();
    const apply = screen.getByRole("button", { name: "Apply" });
    apply.focus();
    fireEvent.keyDown(apply, { key: " " });
    // Expiration and replacement can be batched in the same React update.
    vi.setSystemTime(Date.now() + 120_000);
    suggestChange();
    expect(apply.isConnected).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("switch"));
    expect(screen.getByRole("button", { name: "Apply" })).not.toBe(apply);
    expect(live?.contains(screen.getByText("Suggested change"))).toBe(true);
    expect(mountedState().proposal?.status).toBe("pending");
    expect(harness.saveCalls).toHaveLength(0);
  });

  it("keeps focus on the review action while saving and returns it to the switch", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;
    render(<ReadingSettingWidget entry={TARGET_ENTRY} />);
    suggestChange();
    const gate = harness.deferNextSave();
    const apply = screen.getByRole("button", { name: "Apply" });
    const toggle = screen.getByRole("switch");
    apply.focus();
    await act(async () => {
      fireEvent.click(apply);
      await gate.started;
    });
    expect(document.activeElement).toBe(apply);
    expect(apply.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen
        .getByRole("group", { name: "Suggested change" })
        .getAttribute("aria-busy"),
    ).toBe("true");
    expect(toggle.matches(":disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(mountedState().proposal?.status).toBe("pending");
    await act(async () => {
      gate.release();
    });
    expect(document.activeElement).toBe(toggle);
    expect(toggle.matches(":disabled")).toBe(false);
    expect(harness.saveCalls).toHaveLength(1);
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
          <ReadingSettingWidget entry={TARGET_ENTRY} />
        </Dialog>
      </StrictMode>,
    );

    expect(harness.getActiveTargetSubCount()).toBe(baseSubCount + 1);
    suggestChange();
    expect(
      screen.getByRole("group", { name: "Suggested change" }),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });
    await waitFor(() => expect(mountedState().applyCount).toBe(1));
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
        <DialogContent>
          <DialogTitle>Settings</DialogTitle>
          <div key="pane-reading">
            <ReadingSettingWidget entry={TARGET_ENTRY} />
          </div>
        </DialogContent>
      </Dialog>,
    );
    expect(harness.getActiveTargetSubCount()).toBe(baseSubCount + 1);
    suggestChange();
    const firstHostId = mountedState().dialogInstanceId;
    expect(
      screen.getByRole("group", { name: "Suggested change" }),
    ).toBeTruthy();

    // Leave Reading pane while Dialog remains open -> active sub drops to 0
    view.rerender(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Settings</DialogTitle>
          <div key="pane-appearance">Other pane</div>
        </DialogContent>
      </Dialog>,
    );
    expect(harness.getActiveTargetSubCount()).toBe(0);

    // Switch back to Reading pane -> fresh host generation, no stale pending bar
    view.rerender(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Settings</DialogTitle>
          <div key="pane-reading">
            <ReadingSettingWidget entry={TARGET_ENTRY} />
          </div>
        </DialogContent>
      </Dialog>,
    );
    expect(harness.getActiveTargetSubCount()).toBe(baseSubCount + 1);
    const secondHostId = mountedState().dialogInstanceId;
    expect(secondHostId).not.toBe(firstHostId);
    expect(
      screen.queryByRole("group", { name: "Suggested change" }),
    ).toBeNull();

    // Closing the dialog unmounts the field. Reopening creates a fresh host.
    view.rerender(
      <Dialog open={false}>
        <DialogContent>
          <DialogTitle>Settings</DialogTitle>
          <div key="pane-reading">
            <ReadingSettingWidget entry={TARGET_ENTRY} />
          </div>
        </DialogContent>
      </Dialog>,
    );
    expect(harness.getActiveTargetSubCount()).toBe(0);
    expect(proposeReadingChange({ value: true, requestId: "late" }).code).toBe(
      "host_inactive",
    );
    view.rerender(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Settings</DialogTitle>
          <div key="pane-reading">
            <ReadingSettingWidget entry={TARGET_ENTRY} />
          </div>
        </DialogContent>
      </Dialog>,
    );
    const thirdHostId = mountedState().dialogInstanceId;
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
        <ReadingSettingWidget entry={TARGET_ENTRY} />
      </Dialog>,
    );
    suggestChange();
    expect(screen.getByText("建议修改")).toBeTruthy();
    expect(screen.getByRole("button", { name: "应用" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
    uiView.unmount();
  });
});
