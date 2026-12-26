import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

type OverlayContextValue = {
  openOverlays: number;
  registerOverlay: () => () => void;
};

const OverlayContext = createContext<OverlayContextValue>({
  openOverlays: 0,
  registerOverlay: () => () => {},
});

/**
 * Tracks active modal overlays (Dialog, Sheet, ConfirmDialog, DropdownMenu) in React state.
 * Replaces legacy `document.querySelector("dialog[open]")` checks for deferring cross-tab
 * reloads and disabling global/game/stage hotkeys while any overlay is open.
 */
export function OverlayProvider({ children }: { children: ReactNode }) {
  const [openOverlays, setOpenOverlays] = useState(0);

  const registerOverlay = useCallback(() => {
    setOpenOverlays((n) => n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setOpenOverlays((n) => Math.max(0, n - 1));
    };
  }, []);

  const value = useMemo(() => ({ openOverlays, registerOverlay }), [openOverlays, registerOverlay]);
  return <OverlayContext.Provider value={value}>{children}</OverlayContext.Provider>;
}

export function useOverlayCount(): number {
  return useContext(OverlayContext).openOverlays;
}

/** Registers an active modal surface while mounted (`active = true`) and cleans up on unmount. */
export function useTrackOverlay(active = true): void {
  const { registerOverlay } = useContext(OverlayContext);
  useEffect(() => {
    if (!active) return;
    return registerOverlay();
  }, [active, registerOverlay]);
}

/** Mount inside a Radix Portal so controlled closed overlays (`open={false}`) never increment `openOverlays`. */
export function OverlayTracker(): null {
  useTrackOverlay(true);
  return null;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Suppresses Radix deferred close auto-focus when focus has already moved outside the closing overlay. */
export function guardCloseAutoFocus(event: Event, userHandler?: (event: Event) => void): void {
  userHandler?.(event);
  if (event.defaultPrevented) return;
  const active = document.activeElement;
  const closing = event.currentTarget instanceof Node ? event.currentTarget : null;
  if (active instanceof HTMLElement && active.isConnected && active !== document.body && active !== document.documentElement && (!closing || !closing.contains(active))) {
    event.preventDefault();
  }
}

/**
 * Captures active focus before Radix FocusScope runs and restores it on close if focus drops to BODY.
 * Falls back to the nearest still-open Dialog/Sheet (or `#main-content`) when triggered from an unmounted menu item.
 */
export function FocusRestorer(): null {
  const openerRef = useRef<HTMLElement | null | undefined>(undefined);
  const mountedRef = useRef(false);
  if (openerRef.current === undefined) {
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement && active !== document.body && active !== document.documentElement ? active : null;
  }
  useEffect(() => {
    mountedRef.current = true;
    const opener = openerRef.current;
    return () => {
      mountedRef.current = false;
      const restore = () => {
        if (mountedRef.current) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        if (opener?.isConnected) {
          opener.focus({ preventScroll: true });
          return;
        }
        const parentModal = document.querySelector<HTMLElement>(
          '[data-slot="dialog-content"], [data-slot="sheet-content"]',
        );
        if (parentModal) {
          const target = parentModal.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? parentModal;
          target.focus({ preventScroll: true });
        } else {
          document.getElementById("main-content")?.focus({ preventScroll: true });
        }
      };
      queueMicrotask(restore);
      requestAnimationFrame(restore);
    };
  }, []);
  return null;
}
