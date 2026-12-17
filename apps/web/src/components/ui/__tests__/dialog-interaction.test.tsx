import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  useDialogFocusReturn,
} from "../dialog.js";

describe("Dialog focus and outside interaction", () => {
  afterEach(cleanup);

  it("invokes onOpenAutoFocus only when opening (not during render) and focuses popup when prevented", async () => {
    const onOpenAutoFocus = vi.fn((event: Event) => {
      event.preventDefault();
      if (event.target instanceof HTMLElement) event.target.focus();
    });

    const view = render(
      <Dialog open={false} onOpenChange={() => undefined}>
        <DialogContent onOpenAutoFocus={onOpenAutoFocus}>
          <DialogHeader>
            <DialogTitle>Focus Test</DialogTitle>
            <DialogDescription>Dialog body</DialogDescription>
          </DialogHeader>
          <input data-testid="inner-input" />
        </DialogContent>
      </Dialog>,
    );

    expect(onOpenAutoFocus).toHaveBeenCalledTimes(0);

    view.rerender(
      <Dialog open={true} onOpenChange={() => undefined}>
        <DialogContent onOpenAutoFocus={onOpenAutoFocus}>
          <DialogHeader>
            <DialogTitle>Focus Test</DialogTitle>
            <DialogDescription>Dialog body</DialogDescription>
          </DialogHeader>
          <input data-testid="inner-input" />
        </DialogContent>
      </Dialog>,
    );

    await waitFor(() => expect(onOpenAutoFocus).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const popup = screen.getByRole("dialog");
      expect(popup).toBeTruthy();
      expect(document.activeElement).toBe(popup);
    });
    expect(document.activeElement).not.toBe(screen.getByTestId("inner-input"));
  });

  it("forwards onPointerDownOutside on modal backdrop, exempts [data-notice-host], and closes when unblocked", async () => {
    const blockedSpy = vi.fn((event: Event) => {
      event.preventDefault();
    });

    function Harness({
      modal = true,
      onOutside,
    }: {
      readonly modal?: boolean;
      readonly onOutside?: (event: Event) => void;
    }) {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <div data-notice-host="">
            <button type="button" data-testid="notice-btn">
              Notice copy
            </button>
          </div>
          <button type="button" data-testid="outside-btn">
            Outside trigger
          </button>
          <Dialog open={open} modal={modal} onOpenChange={setOpen}>
            <DialogContent onPointerDownOutside={onOutside}>
              <DialogHeader>
                <DialogTitle>Outside Test</DialogTitle>
                <DialogDescription>Dialog body</DialogDescription>
              </DialogHeader>
            </DialogContent>
          </Dialog>
        </div>
      );
    }

    async function clickOutside(target: Element) {
      // Radix registers outside pointer handling on the next task.
      await new Promise((resolve) => setTimeout(resolve, 0));
      fireEvent.pointerDown(target, { button: 0 });
      fireEvent.click(target, { button: 0 });
    }

    // 1) Modal backdrop press invokes onPointerDownOutside; preventDefault keeps dialog open
    const blockedView = render(<Harness onOutside={blockedSpy} />);
    const backdrop = document.querySelector(".ui-dialog-overlay");
    expect(backdrop).toBeTruthy();
    await clickOutside(backdrop!);
    expect(blockedSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeTruthy();
    blockedView.unmount();

    // 2) Modal backdrop press without preventDefault closes dialog
    const passSpy = vi.fn();
    const modalView = render(<Harness onOutside={passSpy} />);
    const modalBackdrop = document.querySelector(".ui-dialog-overlay");
    expect(modalBackdrop).toBeTruthy();
    await clickOutside(modalBackdrop!);
    expect(passSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    modalView.unmount();

    // 3) Non-modal check confirms [data-notice-host] is explicitly exempted
    // before forwarding, whereas a regular outside button closes dialog
    const noticeSpy = vi.fn((_event: Event) => {});
    render(<Harness modal={false} onOutside={noticeSpy} />);
    expect(screen.getByRole("dialog")).toBeTruthy();
    await clickOutside(screen.getByTestId("notice-btn"));
    expect(noticeSpy.mock.calls[0]?.[0].defaultPrevented).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();

    await clickOutside(screen.getByTestId("outside-btn"));
    expect(noticeSpy).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("suppresses deferred Radix focus return when another element already owns focus", async () => {
    let closeEventPrevented: boolean | undefined;
    function Harness() {
      const [open, setOpen] = useState(false);
      const returnFocus = useDialogFocusReturn();
      return (
        <div>
          <button
            type="button"
            data-testid="opener"
            onClick={() => setOpen(true)}
          >
            Open
          </button>
          <button type="button" data-testid="next-target">
            Next target
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent
              onOpenAutoFocus={() => {
                returnFocus.remember();
              }}
              onCloseAutoFocus={(event) => {
                returnFocus.restore(event);
                closeEventPrevented = event.defaultPrevented;
              }}
            >
              <DialogHeader>
                <DialogTitle>Replacement focus</DialogTitle>
                <DialogDescription>Dialog body</DialogDescription>
              </DialogHeader>
              <button type="button" onClick={() => setOpen(false)}>
                Close dialog
              </button>
            </DialogContent>
          </Dialog>
        </div>
      );
    }

    render(<Harness />);
    const opener = screen.getByTestId("opener");
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    // Another dialog or control takes focus before Radix's setTimeout(0) fires.
    const nextTarget = screen.getByTestId("next-target");
    nextTarget.focus();
    expect(document.activeElement).toBe(nextTarget);

    // Wait past Radix FocusScope's deferred unmount timer.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closeEventPrevented).toBe(true);
    expect(document.activeElement).toBe(nextTarget);
  });

  it("skips aria-hidden and inert targets and falls back to the first usable trigger", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const [hideOpener, setHideOpener] = useState(false);
      const returnFocus = useDialogFocusReturn();
      return (
        <div>
          <div aria-hidden={hideOpener ? "true" : undefined}>
            <button
              type="button"
              data-testid="opener"
              onClick={() => setOpen(true)}
            >
              Open
            </button>
          </div>
          <div inert>
            <button
              type="button"
              data-fallback-trigger=""
              data-testid="inert-fallback"
            >
              Inert fallback
            </button>
          </div>
          <button
            type="button"
            data-fallback-trigger=""
            data-testid="visible-fallback"
          >
            Visible fallback
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent
              onOpenAutoFocus={() => {
                returnFocus.remember();
              }}
              onCloseAutoFocus={(event) => {
                returnFocus.restore(
                  event,
                  document.querySelectorAll<HTMLElement>(
                    "[data-fallback-trigger]",
                  ),
                );
              }}
            >
              <DialogHeader>
                <DialogTitle>Fallback focus</DialogTitle>
                <DialogDescription>Dialog body</DialogDescription>
              </DialogHeader>
              <button
                type="button"
                onClick={() => {
                  setHideOpener(true);
                  setOpen(false);
                }}
              >
                Hide opener and close
              </button>
            </DialogContent>
          </Dialog>
        </div>
      );
    }

    render(<Harness />);
    const opener = screen.getByTestId("opener");
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    fireEvent.click(
      screen.getByRole("button", { name: "Hide opener and close" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId("visible-fallback"),
      ),
    );
  });
});
