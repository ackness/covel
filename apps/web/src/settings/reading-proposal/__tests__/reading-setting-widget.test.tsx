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
import type { SettingsStore } from "@covel/settings";
import i18n from "@/i18n";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { NoticeHost } from "@/components/ui/notice-host.js";
import { getNoticeSnapshot, resetNoticeCenter } from "@/lib/notice-center.js";
import { SettingWidget as BaseSettingWidget } from "@/settings/widgets/index.js";
import { getExpandUpdates, READING_TARGET_KEY } from "../reading-commands.js";
import {
  proposeReadingChange,
  ReadingSettingWidget,
} from "../reading-setting-widget.js";
import { createVersionedHarness, TARGET_ENTRY } from "./harness.js";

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

function suggestChange(requestId = crypto.randomUUID()) {
  const store = testStoreRef.current!;
  let accepted = false;
  act(() => {
    accepted = proposeReadingChange({
      requestId,
      value: !store.get<boolean>(READING_TARGET_KEY),
    }).accepted;
  });
  expect(accepted).toBe(true);
  return requestId;
}

describe("ReadingSettingWidget", () => {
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

  it("proposes, rejects with zero writes, applies once, and cleans up subscriptions", async () => {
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
    expect(harness.saveCalls).toHaveLength(0);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(false);

    // Reject -> zero writes
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(
      screen.queryByRole("group", { name: "Suggested change" }),
    ).toBeNull();
    expect(harness.saveCalls).toHaveLength(0);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(false);

    // Propose again and Apply -> writes once and persists
    const appliedId = suggestChange();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });

    await waitFor(() =>
      expect(
        screen.queryByRole("group", { name: "Suggested change" }),
      ).toBeNull(),
    );
    expect(harness.saveCalls).toHaveLength(1);
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);
    expect(harness.getBundle().entries[READING_TARGET_KEY]).toBe(true);
    expect(
      proposeReadingChange({ requestId: appliedId, value: true }),
    ).toMatchObject({
      accepted: false,
      status: "applied",
      code: "already_terminal",
    });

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

    const firstId = suggestChange();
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
    expect(
      proposeReadingChange({ requestId: firstId, value: true }),
    ).toMatchObject({ accepted: false, status: "superseded" });
    expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true);

    // Propose false, then human clicks "Use default" -> immediately superseded
    const secondId = suggestChange();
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
    expect(
      proposeReadingChange({ requestId: secondId, value: false }),
    ).toMatchObject({ accepted: false, status: "superseded" });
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
    const failedId = suggestChange();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });

    await waitFor(() =>
      expect(
        screen.queryByRole("group", { name: "Suggested change" }),
      ).toBeNull(),
    );
    expect(
      proposeReadingChange({ requestId: failedId, value: true }),
    ).toMatchObject({ accepted: false, status: "failed" });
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
    await waitFor(() =>
      expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true),
    );
    expect(harness.saveCalls).toHaveLength(2);
  });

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
    expect(harness.saveCalls).toHaveLength(0);
  });

  it("keeps focus on the review action while saving and returns it to the switch", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;
    render(<ReadingSettingWidget entry={TARGET_ENTRY} />);
    const requestId = suggestChange();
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
    expect(proposeReadingChange({ requestId, value: true })).toMatchObject({
      accepted: true,
      status: "pending",
      code: "applying_in_progress",
    });
    await act(async () => {
      gate.release();
    });
    expect(document.activeElement).toBe(toggle);
    expect(toggle.matches(":disabled")).toBe(false);
    expect(harness.saveCalls).toHaveLength(1);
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
    await waitFor(() =>
      expect(harness.store.get<boolean>(READING_TARGET_KEY)).toBe(true),
    );
    expect(harness.saveCalls).toHaveLength(1);

    view.unmount();
    expect(harness.getActiveTargetSubCount()).toBe(0);
  });

  it("cancels pending suggestions and creates a fresh host across pane switches and dialog reopen", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

    const baseView = render(<BaseSettingWidget entry={TARGET_ENTRY} />);
    const baseSubCount = harness.getActiveTargetSubCount();
    baseView.unmount();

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
    const firstId = suggestChange();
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

    // Switch back to Reading pane -> fresh host accepts the same requestId cleanly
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
    expect(
      screen.queryByRole("group", { name: "Suggested change" }),
    ).toBeNull();
    let reused: ReturnType<typeof proposeReadingChange> | undefined;
    act(() => {
      reused = proposeReadingChange({ requestId: firstId, value: true });
    });
    expect(reused?.accepted).toBe(true);

    // Closing the dialog unmounts the field and rejects late suggestions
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

    // Reopening starts clean with no stale review bar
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
    expect(
      screen.queryByRole("group", { name: "Suggested change" }),
    ).toBeNull();
    view.unmount();
  });

  it("renders localized zh-CN review bar labels", async () => {
    const harness = createVersionedHarness();
    await harness.store.init();
    testStoreRef.current = harness.store;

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
