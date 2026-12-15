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
});
