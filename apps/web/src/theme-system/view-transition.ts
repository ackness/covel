import { flushSync } from "react-dom";

/**
 * Custom property a theme sets to `on` to animate view switches. Opt-in, so
 * themes that never style `::view-transition-*` keep the instant switch.
 */
export const VIEW_TRANSITION_PROPERTY = "--view-transition";

function themeWantsTransition(root: HTMLElement): boolean {
  return (
    getComputedStyle(root).getPropertyValue(VIEW_TRANSITION_PROPERTY).trim() ===
    "on"
  );
}

/**
 * Apply a view change through the View Transitions API when the active theme
 * opted in, the browser supports it and the player has not asked for reduced
 * motion. Otherwise the update runs directly. The update is flushed inside the
 * transition so the new view, and its `data-view` attribute, are what the
 * browser snapshots as the new state.
 */
export function runThemeViewTransition(update: () => void): void {
  if (
    typeof document.startViewTransition !== "function" ||
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
    !themeWantsTransition(document.documentElement)
  ) {
    update();
    return;
  }
  const transition = document.startViewTransition(() => flushSync(update));
  // A skipped transition rejects both promises; the update has still run.
  transition.ready.catch(() => {});
  transition.finished.catch(() => {});
}
