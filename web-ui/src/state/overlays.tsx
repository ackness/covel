import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

type OverlayContextValue = {
  openOverlays: number;
  registerOverlay: () => () => void;
};

const OverlayContext = createContext<OverlayContextValue>({
  openOverlays: 0,
  registerOverlay: () => () => {},
});

/**
 * Tracks active modal overlays (Dialog, Sheet, ConfirmDialog) in React state.
 * Replaces legacy `document.querySelector("dialog[open]")` checks for deferring cross-tab
 * reloads and disabling global/game/stage hotkeys while any modal is open.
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
