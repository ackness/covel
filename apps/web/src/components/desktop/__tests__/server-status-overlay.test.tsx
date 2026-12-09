import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ServerStatus } from "@/lib/desktop-bridge.js";
import {
  ReloadOverlay,
  hideReloadOverlay,
  showReloadOverlay,
} from "@/components/reload-overlay.js";
import { ServerStatusOverlay } from "../server-status-overlay.js";

const bridgeMocks = vi.hoisted(() => {
  let listener: ((status: ServerStatus) => void) | null = null;
  return {
    reloadServerAndWait: vi.fn(async () => undefined),
    subscribeServerStatus: vi.fn((cb: (status: ServerStatus) => void) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    }),
    emitStatus(status: ServerStatus) {
      listener?.(status);
    },
  };
});

vi.mock("@/lib/desktop-bridge.js", () => ({
  reloadServerAndWait: bridgeMocks.reloadServerAndWait,
  subscribeServerStatus: bridgeMocks.subscribeServerStatus,
}));

describe("ReloadOverlay and ServerStatusOverlay portals and focus containment", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("en-US");
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
  });

  it("portals ReloadOverlay directly into document.body above dialogs", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.appendChild(appRoot);

    render(<ReloadOverlay />, { container: appRoot });
    act(() => showReloadOverlay("Restarting sidecar"));

    const alert = screen.getByRole("alert");
    expect(alert.parentElement).toBe(document.body);
    expect(appRoot.contains(alert)).toBe(false);
    expect(alert.className).toContain("z-200");
    expect(alert.textContent).toContain("Restarting sidecar");

    act(() => hideReloadOverlay());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("portals ServerStatusOverlay into document.body, inerts siblings, blocks Escape, and traps Tab", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const backgroundButton = document.createElement("button");
    backgroundButton.textContent = "Behind overlay";
    appRoot.appendChild(backgroundButton);
    document.body.appendChild(appRoot);

    const dialogPortal = document.createElement("div");
    dialogPortal.setAttribute("data-radix-portal", "");
    const dialogButton = document.createElement("button");
    dialogButton.textContent = "Dialog button";
    dialogPortal.appendChild(dialogButton);
    document.body.appendChild(dialogPortal);

    const escapeListener = vi.fn();
    document.addEventListener("keydown", escapeListener);

    try {
      render(<ServerStatusOverlay />, { container: appRoot });
      dialogButton.focus();
      expect(document.activeElement).toBe(dialogButton);

      act(() => bridgeMocks.emitStatus({ state: "down" }));

      const overlay = screen.getByRole("alertdialog");
      expect(overlay.parentElement).toBe(document.body);
      expect(appRoot.contains(overlay)).toBe(false);
      expect(overlay.className).toContain("z-150");
      expect(appRoot.inert).toBe(true);
      expect(dialogPortal.inert).toBe(true);

      const restartBtn = screen.getByRole("button", { name: "Restart server" });
      expect(document.activeElement).toBe(restartBtn);

      // Escape is intercepted before underlying listeners can dismiss dialogs.
      const escEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escEvent);
      expect(escEvent.defaultPrevented).toBe(true);
      expect(escapeListener).not.toHaveBeenCalled();

      // Tab / Shift+Tab stay contained inside the overlay.
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(restartBtn);
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(restartBtn);

      // Restarting state has no enabled buttons; focus stays on the overlay.
      act(() => bridgeMocks.emitStatus({ state: "restarting" }));
      expect(document.activeElement).toBe(screen.getByRole("alertdialog"));
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(screen.getByRole("alertdialog"));

      // Returning to up clears inert and restores previous focus.
      act(() => bridgeMocks.emitStatus({ state: "up" }));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(appRoot.inert).toBe(false);
      expect(dialogPortal.inert).toBe(false);
      expect(document.activeElement).toBe(dialogButton);
    } finally {
      document.removeEventListener("keydown", escapeListener);
    }
  });
});
