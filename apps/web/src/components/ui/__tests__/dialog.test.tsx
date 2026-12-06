import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createRef } from "react";
import { Button } from "../button.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../dialog.js";

afterEach(cleanup);

describe("Dialog", () => {
  it("reserves a safe area for the close button in custom headers", () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogHeader className="px-6">
            <DialogTitle>Settings</DialogTitle>
          </DialogHeader>
        </DialogContent>
      </Dialog>,
    );

    const header = screen.getByText("Settings").parentElement;
    expect(header?.className).toContain("px-6");
    expect(header?.className).toContain("pr-14");

    const closeButton = document.querySelector('[data-slot="dialog-close"]');
    expect(closeButton).not.toBeNull();
    expect(closeButton?.className).toContain("size-8");
    expect(closeButton?.className).toContain("z-10");
  });

  it("composes a native close button with its ref and cancellable click", async () => {
    const ref = createRef<HTMLButtonElement>();
    const dialog = (cancel: boolean) => (
      <Dialog defaultOpen>
        <DialogContent showCloseButton={false}>
          <DialogTitle>Preview</DialogTitle>
          <DialogDescription>Image preview</DialogDescription>
          <DialogClose asChild>
            <Button
              ref={ref}
              onClick={(event) => {
                if (cancel) event.preventDefault();
              }}
            >
              Close preview
            </Button>
          </DialogClose>
        </DialogContent>
      </Dialog>
    );
    const view = render(dialog(true));
    const close = screen.getByRole("button", { name: "Close preview" });
    expect(document.querySelector('[data-slot="dialog-close"]')).toBeNull();
    expect(screen.getAllByRole("button")).toEqual([close]);
    expect(ref.current).toBe(close);
    expect(ref.current?.type).toBe("button");
    fireEvent.click(close);
    expect(screen.getByRole("dialog")).toBeTruthy();

    view.rerender(dialog(false));
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("restores pointer access when a consent dialog remounts already open", async () => {
    const allow = vi.fn();
    const consent = (requested: boolean, ready: boolean) =>
      requested ? (
        <Dialog open={ready}>
          <DialogContent>
            <DialogTitle>Page consent</DialogTitle>
            <button onClick={allow}>Allow capabilities</button>
          </DialogContent>
        </Dialog>
      ) : null;
    // First selection hashes the content before opening; after revocation the
    // same content is already hashed, so the replacement root starts open.
    const view = render(consent(true, false));
    view.rerender(consent(true, true));
    await waitFor(() =>
      expect(getComputedStyle(screen.getByRole("dialog")).pointerEvents).toBe(
        "auto",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Allow capabilities" }));
    view.rerender(consent(false, false));
    expect(document.body.style.pointerEvents).not.toBe("none");
    view.rerender(consent(true, true));
    const dialog = screen.getByRole("dialog");
    const button = screen.getByRole("button", { name: "Allow capabilities" });
    await waitFor(() => {
      expect(getComputedStyle(dialog).pointerEvents).toBe("auto");
      expect(getComputedStyle(button).pointerEvents).toBe("auto");
    });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(button);
    expect(allow).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(document.body.style.pointerEvents).not.toBe("none");
  });
});
