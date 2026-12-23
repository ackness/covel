/**
 * Player-facing panels (`GameView.panels`), step-progress redaction shared with
 * `GameView.revealed`, and button execution (`Game.press`).
 */
import { runPlayerRuntime } from "./agents/index.js";
import { restrictLibrary } from "./items/index.js";
import {
  copyItem,
  copyJson,
  Draft,
  presentItemForCode,
  readStateValue,
  runtimeSeesSecretOrPublic,
  type GameState,
  type GiveShortfall,
} from "./state/index.js";
import {
  checkEffect,
  publicEffectFailure,
  runConditionTriggers,
  runEffect,
  stepsOfItem,
  type EffectFailure,
} from "./triggers/index.js";
import {
  PLAYER,
  type Holder,
  type Json,
  type Library,
  type OtherItem,
  type Problem,
  type StateItem,
  type TypeItem,
  type ViewButton,
  type ViewItem,
} from "./types.js";
import { isRecord } from "./values.js";

export type PressRefusal =
  /** The last turn is not recorded yet. */
  | "unsettled"
  /** The game moved on before the button was reached. */
  | "stale"
  | "unconfirmed"
  | "unfinished"
  | "used"
  | "condition"
  | "lacking"
  | "refused";

export type PressResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly refusal: PressRefusal;
      /** Present with "lacking" only when every holder and thing is public. */
      readonly lacking?: readonly GiveShortfall[];
      /** Present with "refused" only for public `on: give` check refusals. */
      readonly reason?: string;
    };

const PRESS_REFUSAL_TEXT: Readonly<
  Record<PressRefusal, readonly [zh: string, en: string]>
> = {
  unsettled: ["上一回合还没记录完", "last turn is not settled yet"],
  stale: ["游戏进度已变化，请重试", "the game moved on; try again"],
  unconfirmed: ["还没确认", "not confirmed by the author yet"],
  unfinished: ["步骤还没完成", "finish all steps first"],
  used: ["已经用过", "already used"],
  condition: ["条件不满足", "requirements are not met right now"],
  lacking: ["缺少所需物品", "missing required items"],
  refused: ["暂时无法执行", "cannot be used right now"],
};

/** Renders a failed panel button press in plain Chinese or English. */
export function formatPressRefusal(
  pr: Pick<
    Extract<PressResult, { readonly ok: false }>,
    "refusal" | "lacking" | "reason"
  >,
  library: Library,
  lang: "zh" | "en",
  holderName?: (who: Holder) => string,
): string {
  const zh = lang === "zh";
  if (pr.reason) return pr.reason.replace(/\s+/g, " ").trim();
  if (pr.refusal === "lacking" && pr.lacking?.length) {
    const parts = pr.lacking.map((s) => {
      const who = holderName
        ? holderName(s.who)
        : s.who === PLAYER
          ? zh
            ? "玩家"
            : PLAYER
          : (library.items.get(s.who)?.name ?? s.who);
      const thing = library.items.get(s.thing)?.name ?? s.thing;
      return zh
        ? `${who}缺少 ${thing} ×${s.missing}`
        : `${who} needs ${s.missing} more ${thing}`;
    });
    return zh ? parts.join("；") : `missing items: ${parts.join("; ")}`;
  }
  return PRESS_REFUSAL_TEXT[pr.refusal][zh ? 0 : 1];
}

export interface PanelButton {
  readonly text: string;
  /** Absent when the button can be pressed right now. */
  readonly refusal?: PressRefusal;
  /** Present with "lacking" only when every holder and thing is public. */
  readonly lacking?: readonly GiveShortfall[];
  /** Present with "refused" only for public `on: give` check refusals. */
  readonly reason?: string;
}

export type PanelCell = { readonly field: string } & (
  | { readonly kind: "value"; readonly value: Json }
  | {
      readonly kind: "steps";
      readonly done: readonly string[];
      readonly current?: string;
      /** How many steps remain after `current`. */
      readonly left: number;
    }
  | { readonly kind: "effect"; readonly sentence: string }
);

export interface PanelRow {
  readonly item: string;
  readonly name: string;
  readonly cells: readonly PanelCell[];
  readonly button?: PanelButton;
}

export interface Panel {
  readonly view: string;
  readonly name: string;
  readonly rows: readonly PanelRow[];
}

interface StepProgress {
  readonly done: readonly string[];
  readonly current?: string;
  readonly left: number;
}

/** Done sentences, the current sentence, and how many remain after it (never future text). */
export function stepProgress(
  itemRef: string,
  library: Library,
  state: GameState,
): StepProgress {
  const steps = stepsOfItem(itemRef, library);
  const done: string[] = [];
  let current: string | undefined;
  let left = 0;
  for (const step of steps) {
    const sentence = step.event ?? "";
    if (current === undefined && state.triggers.get(step.ref)?.firedEver) {
      done.push(sentence);
    } else if (current === undefined) {
      current = sentence;
    } else {
      left++;
    }
  }
  return {
    done,
    ...(current !== undefined ? { current } : {}),
    left,
  };
}

/**
 * Copies a revealed custom-type item for `GameView.revealed`. When the item
 * fits a type with an event-list field, trims that list to done + current
 * steps; when its defining type is absent, strips custom `data` so unknown
 * fields cannot leak future steps.
 */
export function redactRevealedItem(
  item: OtherItem,
  full: Library,
  state: GameState,
): OtherItem {
  const copy = copyItem(item);
  const fullItem = full.items.get(copy.ref);
  if (fullItem?.type !== "other" || !fullItem.definedBy) {
    return { ...copy, data: {} };
  }
  const typeItem = full.items.get(fullItem.definedBy);
  if (typeItem?.type !== "type") {
    return { ...copy, data: {} };
  }
  const eventEntry = Object.entries(typeItem.fields).find(
    ([, spec]) => spec.means === "event",
  );
  if (!eventEntry) return copy;
  const [fieldName, fieldSpec] = eventEntry;
  if (fieldSpec.spec.kind !== "list" || !Object.hasOwn(copy.data, fieldName)) {
    return copy;
  }
  const progress = stepProgress(copy.ref, full, state);
  const visible =
    progress.current !== undefined
      ? [...progress.done, progress.current]
      : [...progress.done];
  return {
    ...copy,
    data: { ...copy.data, [fieldName]: visible },
  };
}

const effectSentenceOf = (
  item: OtherItem,
  field: string,
): string | undefined => {
  if (!Object.hasOwn(item.data, field)) return undefined;
  const raw = item.data[field];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** Maps an internal effect failure to a secret-safe player refusal code. */
function toPressFailure(failure: EffectFailure): {
  readonly refusal: PressRefusal;
  readonly lacking?: readonly GiveShortfall[];
  readonly reason?: string;
} {
  const { code: refusal, ...details } = publicEffectFailure(failure);
  return { refusal, ...details };
}

/** Evaluates a panel button using the same unsettled + `checkEffect` + secret-filter rules as `runPanelPress`. */
function evaluateButton(
  item: OtherItem,
  field: string,
  draft: Draft,
): PressResult {
  if (draft.state.unsettledTurn !== undefined) {
    return { ok: false, refusal: "unsettled" };
  }
  const checked = checkEffect(item, field, draft);
  if (checked.ok) return { ok: true };
  return { ok: false, ...toPressFailure(checked) };
}

function buildRowCells(
  item: OtherItem,
  typeItem: TypeItem,
  view: ViewItem,
  full: Library,
  state: GameState,
): PanelCell[] {
  const cells: PanelCell[] = [];
  for (const field of view.show) {
    if (field === "name") {
      cells.push({ field: "name", kind: "value", value: item.name });
      continue;
    }
    if (field === "text") {
      if (item.text.trim().length > 0) {
        cells.push({ field: "text", kind: "value", value: item.text });
      }
      continue;
    }
    if (!Object.hasOwn(typeItem.fields, field)) continue;
    const fieldSpec = typeItem.fields[field]!;
    if (fieldSpec.means === "event") {
      if (!Object.hasOwn(item.data, field)) continue;
      const progress = stepProgress(item.ref, full, state);
      cells.push({ field, kind: "steps", ...progress });
      continue;
    }
    if (fieldSpec.means === "effect") {
      const sentence = effectSentenceOf(item, field);
      if (sentence !== undefined) {
        cells.push({ field, kind: "effect", sentence });
      }
      continue;
    }
    if (!Object.hasOwn(item.data, field)) continue;
    cells.push({
      field,
      kind: "value",
      value: copyJson(item.data[field]!),
    });
  }
  return cells;
}

function buildListStateRows(
  stateItem: StateItem,
  view: ViewItem,
  state: GameState,
): PanelRow[] {
  const rawList = readStateValue(stateItem, state);
  if (!Array.isArray(rawList)) return [];
  const rows: PanelRow[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const el = rawList[i]!;
    const cells: PanelCell[] = [];
    let name: string | undefined;
    if (isRecord(el)) {
      if (typeof el.name === "string" && el.name.trim()) {
        name = el.name.trim();
      }
      for (const field of view.show) {
        if (!Object.hasOwn(el, field) || el[field] === undefined) continue;
        const val = copyJson(el[field]!);
        cells.push({ field, kind: "value", value: val });
        if (name === undefined) {
          name = typeof val === "string" ? val : JSON.stringify(val);
        }
      }
    } else {
      name = typeof el === "string" ? el : JSON.stringify(el);
    }
    rows.push({
      item: `${stateItem.ref}[${i}]`,
      name: name ?? `#${i + 1}`,
      cells,
    });
  }
  return rows;
}

function buildButton(
  item: OtherItem,
  { text, apply, run }: ViewButton,
  draft: Draft,
): PanelButton | undefined {
  if (apply === undefined) {
    // Showing a panel never runs code to find out what it would do.
    if (draft.state.unsettledTurn !== undefined)
      return { text, refusal: "unsettled" };
    return draft.library.runtimes.get(run)?.fn
      ? { text }
      : { text, refusal: "refused" };
  }
  if (effectSentenceOf(item, apply) === undefined) return undefined;
  const { ok: _ok, ...refused } = evaluateButton(item, apply, draft);
  return { text, ...refused };
}

/** Builds all player-visible panels in package and file order, without secrets. */
export function buildPanels(
  full: Library,
  pub: Library,
  state: GameState,
): Panel[] {
  const views = [...pub.items.values()].filter(
    (i): i is ViewItem => i.type === "view",
  );
  if (views.length === 0) return [];

  const publicOthers: OtherItem[] = [];
  for (const item of pub.items.values()) {
    if (item.type !== "other") continue;
    const fullItem = full.items.get(item.ref);
    if (fullItem?.type === "other" && fullItem.definedBy) {
      publicOthers.push(fullItem);
    }
  }

  // Evaluate buttons against the current turn so `when: { turn }` matches `press()`.
  const draft = new Draft(full, state, state.turn);
  const panels: Panel[] = [];

  for (const view of views) {
    const target = full.items.get(view.list);
    if (
      target?.type === "state" &&
      target.spec.kind === "list" &&
      !target.secret &&
      target.each === undefined
    ) {
      panels.push({
        view: view.ref,
        name: view.name,
        rows: buildListStateRows(target, view, state),
      });
      continue;
    }
    if (target?.type !== "type") continue;

    const rows: PanelRow[] = [];
    for (const item of publicOthers) {
      if (item.definedBy !== view.list) continue;
      const cells = buildRowCells(item, target, view, full, state);
      // Omit buttons before the game starts (`turn === 0`) so views never advertise unpressable buttons.
      const button =
        state.turn > 0 && view.button
          ? buildButton(item, view.button, draft)
          : undefined;
      rows.push({
        item: item.ref,
        name: item.name,
        cells,
        ...(button ? { button } : {}),
      });
    }
    panels.push({ view: view.ref, name: view.name, rows });
  }
  return panels;
}

const pressProblems = new WeakMap<PressResult, readonly Problem[]>();

/** Author-only problems recorded during `runPanelPress`, kept off the player-facing result object. */
export const problemsOfPress = (result: PressResult): readonly Problem[] =>
  pressProblems.get(result) ?? [];

/**
 * Validates a panel button press and executes the effect or `at: player`
 * runtime onto a fresh draft at `state.turn`. Throws on UI contract errors
 * (unknown view/item, wrong type, secret item, missing button).
 */
export async function runPanelPress(params: {
  readonly library: Library;
  readonly state: GameState;
  readonly target: { readonly view: string; readonly item: string };
  readonly random: () => number;
  readonly codeMs: number;
  readonly language?: string;
}): Promise<{ readonly result: PressResult; readonly draft?: Draft }> {
  const { library, state, target, random, codeMs, language } = params;
  const draft = new Draft(library, state, state.turn);
  const full = draft.library;
  const pub = restrictLibrary(full, (i) => !i.secret);

  const viewItem = pub.items.get(target.view);
  if (!viewItem || viewItem.type !== "view") {
    throw new Error(`Unknown panel view "${target.view}"`);
  }
  if (!viewItem.button) {
    throw new Error(`Panel view "${viewItem.ref}" has no button`);
  }
  const fullItem = full.items.get(target.item);
  if (!fullItem) {
    throw new Error(`Unknown item "${target.item}"`);
  }
  if (!pub.items.has(target.item)) {
    throw new Error(`Item "${target.item}" is secret`);
  }
  if (fullItem.type !== "other" || fullItem.definedBy !== viewItem.list) {
    throw new Error(
      `Item "${target.item}" does not belong to panel view "${viewItem.ref}"`,
    );
  }

  const { apply: field, run } = viewItem.button;
  if (field !== undefined && effectSentenceOf(fullItem, field) === undefined) {
    throw new Error(
      `Item "${fullItem.ref}" has no "${field}" button in view "${viewItem.ref}"`,
    );
  }
  if (state.unsettledTurn !== undefined) {
    return { result: { ok: false, refusal: "unsettled" } };
  }
  const finish = (result: PressResult) => {
    if (draft.problems.length) pressProblems.set(result, draft.problems);
    return { result, draft };
  };
  if (field !== undefined) {
    const ran = runEffect(fullItem, field, draft, { basis: { by: "player" } });
    if (!ran.ok) {
      return finish({ ok: false, ...toPressFailure(ran) });
    }
    // Chained condition triggers run immediately; spoiling ones are held because
    // `state.turn` already has a story.
    runConditionTriggers(draft, random);
    return finish({ ok: true });
  }

  const rt = full.runtimes.get(run);
  if (!rt?.fn) return { result: { ok: false, refusal: "refused" } };
  const presented = presentItemForCode(
    fullItem,
    (it) => runtimeSeesSecretOrPublic(it, rt),
    full,
    state,
  );
  const ran = await runPlayerRuntime(draft, rt, presented, {
    random,
    codeMs,
    language,
  });
  return finish(ran.ok ? { ok: true } : { ok: false, refusal: "refused" });
}
