import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VIEW_TRANSITION_PROPERTY,
  runThemeViewTransition,
} from "../view-transition.js";

afterEach(() => {
  Reflect.deleteProperty(document, "startViewTransition");
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty(VIEW_TRANSITION_PROPERTY);
});

function stubTransition() {
  const start = vi.fn((update: () => void) => {
    update();
    return { ready: Promise.resolve(), finished: Promise.resolve() };
  });
  Object.assign(document, { startViewTransition: start });
  return start;
}

describe("runThemeViewTransition", () => {
  it("updates directly unless the theme opts in", () => {
    const start = stubTransition();
    const update = vi.fn();
    runThemeViewTransition(update);
    expect(update).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });

  it("routes the update through the browser when the theme opts in", () => {
    const start = stubTransition();
    document.documentElement.style.setProperty(VIEW_TRANSITION_PROPERTY, "on");
    const update = vi.fn();
    runThemeViewTransition(update);
    expect(start).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
  });

  it("skips the animation when the player asks for reduced motion", () => {
    const start = stubTransition();
    document.documentElement.style.setProperty(VIEW_TRANSITION_PROPERTY, "on");
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
    }));
    const update = vi.fn();
    runThemeViewTransition(update);
    expect(update).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });

  it("still updates when the browser has no View Transitions", () => {
    document.documentElement.style.setProperty(VIEW_TRANSITION_PROPERTY, "on");
    const update = vi.fn();
    runThemeViewTransition(update);
    expect(update).toHaveBeenCalledOnce();
  });
});
