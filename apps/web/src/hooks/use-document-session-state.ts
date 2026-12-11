import { useEffect, useLayoutEffect, useRef } from "react";
import type { Stage } from "@covel/shared";
import { useSession } from "@/stores/session-store.js";
import type { ExecutionStep } from "@/stores/session-store/types.js";

/**
 * Mirror coarse session state onto `<html>` as data attributes, so themes can
 * react to what the game is doing.
 *
 * CSS has no way to ask whether a turn is running, which capped themes at
 * static styling. With these attributes a theme can write:
 *
 *   html[data-theme="x"][data-turn="executing"] .ui-composer-frame { … }
 *   html[data-theme="x"][data-turn-stage="narrative"] .ui-story-surface { … }
 *   html[data-theme="x"][data-turn-ended="ok"] .ui-composer-input { … }
 *
 * Deliberately coarse and framework-owned: only states the kernel itself
 * knows about. Plugin-specific state (scene, mood, combat) would need a
 * declared capability channel rather than hardcoded plugin ids.
 */
export type TurnActivity = "idle" | "executing" | "waiting" | "error";

/** How the last turn ended; absent while a turn runs or before the first ends. */
export type TurnEnding = "ok" | "error";

function resolveActivity(
  executing: boolean,
  executionError: string | null,
  suspensionCount: number,
): TurnActivity {
  if (executionError) return "error";
  // A suspension outranks `executing`: the turn is technically still open but
  // the kernel is blocked on the player, which is the state worth styling.
  if (suspensionCount > 0) return "waiting";
  return executing ? "executing" : "idle";
}

const ACTIVE_STEP = new Set<ExecutionStep["status"]>([
  "running",
  "llm",
  "tool",
]);

/**
 * Stage of the runtime most recently started and still working. Stages are
 * strict barriers, so every active runtime shares it; the latest one is read
 * so a stale row from an earlier stage never wins.
 */
function resolveTurnStage(
  executing: boolean,
  steps: readonly ExecutionStep[],
): Stage | null {
  if (!executing) return null;
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index]!;
    if (step.stage && ACTIVE_STEP.has(step.status)) return step.stage;
  }
  return null;
}

/**
 * The ending a theme may celebrate: set when a running turn settles, cleared
 * when the next one starts. A one-shot CSS animation keyed on it plays once
 * per turn because the attribute is absent while the turn runs.
 */
function resolveTurnEnding(
  previous: TurnActivity,
  next: TurnActivity,
): TurnEnding | null | undefined {
  if (next === "executing" || next === "waiting") return null;
  if (previous !== "executing" && previous !== "waiting") return undefined;
  return next === "error" ? "error" : "ok";
}

function setOrRemove(root: HTMLElement, name: string, value: string | null) {
  if (value) root.setAttribute(name, value);
  else root.removeAttribute(name);
}

/**
 * @param view The public name of the main view (`parsed`, `stage`, …, or
 *   `plugin` for any plugin page), published as `data-view`. Written in a
 *   layout effect so a view transition snapshots the new value.
 */
export function useDocumentSessionState(view?: string): void {
  const { state } = useSession();
  const activity = resolveActivity(
    state.executing,
    state.executionError,
    state.suspensions.length,
  );
  const status = state.session?.status ?? null;
  const stage = resolveTurnStage(state.executing, state.executionSteps);
  const previousActivity = useRef<TurnActivity>(activity);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-turn", activity);
    setOrRemove(root, "data-session", status);

    return () => {
      root.removeAttribute("data-turn");
      root.removeAttribute("data-session");
    };
  }, [activity, status]);

  useEffect(() => {
    const ending = resolveTurnEnding(previousActivity.current, activity);
    previousActivity.current = activity;
    if (ending !== undefined)
      setOrRemove(document.documentElement, "data-turn-ended", ending);
  }, [activity]);

  useEffect(() => {
    setOrRemove(document.documentElement, "data-turn-stage", stage);
  }, [stage]);

  useLayoutEffect(() => {
    setOrRemove(document.documentElement, "data-view", view ?? null);
  }, [view]);

  useEffect(
    () => () => {
      const root = document.documentElement;
      for (const name of ["data-turn-ended", "data-turn-stage", "data-view"])
        root.removeAttribute(name);
    },
    [],
  );
}

export { resolveActivity, resolveTurnEnding, resolveTurnStage };
