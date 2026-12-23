/**
 * Player-facing panels (`GameView.panels`), step-progress redaction shared with
 * `GameView.revealed`, and button execution (`Game.press`).
 */
import { restrictLibrary } from "./items/index.js";
import {
  copyItem,
  copyJson,
  Draft,
  type GameState,
  type GiveShortfall,
} from "./state/index.js";
import {
  checkEffect,
  runConditionTriggers,
  runEffect,
  stepsOfItem,
  type EffectFailure,
} from "./triggers/index.js";
import {
  PLAYER,
  type Json,
  type Library,
  type OtherItem,
  type TypeItem,
  type ViewItem,
} from "./types.js";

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
function stepProgress(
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

function isPublicShortfall(shortfall: GiveShortfall, pub: Library): boolean {
  const thing = pub.items.get(shortfall.thing);
  if (thing?.type !== "thing") return false;
  if (shortfall.who === PLAYER) return true;
  return pub.items.has(shortfall.who);
}

/** Maps an internal effect failure to a secret-safe player refusal code. */
function toPressFailure(
  failure: EffectFailure,
  pub: Library,
): {
  readonly refusal: PressRefusal;
  readonly lacking?: readonly GiveShortfall[];
  readonly reason?: string;
} {
  if (failure.code === "lacking") {
    // Hide the shortfall list whenever any holder or thing involved is still secret.
    if (failure.lacking.every((s) => isPublicShortfall(s, pub))) {
      return {
        refusal: "lacking",
        lacking: failure.lacking.map((s) => ({ ...s })),
      };
    }
    return { refusal: "refused" };
  }
  return {
    refusal: failure.code,
    ...(failure.code === "refused" && failure.publicReason
      ? { reason: failure.reason }
      : {}),
  };
}

/** Evaluates a panel button using the same unsettled + `checkEffect` + secret-filter rules as `runPanelPress`. */
function evaluateButton(
  item: OtherItem,
  field: string,
  pub: Library,
  draft: Draft,
): PressResult {
  if (draft.state.unsettledTurn !== undefined) {
    return { ok: false, refusal: "unsettled" };
  }
  const checked = checkEffect(item, field, draft);
  if (checked.ok) return { ok: true };
  return { ok: false, ...toPressFailure(checked, pub) };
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
    const typeItem = full.items.get(view.list);
    if (typeItem?.type !== "type") continue;

    const rows: PanelRow[] = [];
    for (const item of publicOthers) {
      if (item.definedBy !== view.list) continue;
      const cells = buildRowCells(item, typeItem, view, full, state);
      // Omit buttons before the game starts (`turn === 0`) so views never advertise unpressable buttons.
      let button: PanelButton | undefined;
      if (
        state.turn > 0 &&
        view.button &&
        effectSentenceOf(item, view.button.apply) !== undefined
      ) {
        const verdict = evaluateButton(item, view.button.apply, pub, draft);
        button = verdict.ok
          ? { text: view.button.text }
          : {
              text: view.button.text,
              refusal: verdict.refusal,
              ...(verdict.lacking ? { lacking: verdict.lacking } : {}),
              ...(verdict.reason ? { reason: verdict.reason } : {}),
            };
      }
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

/**
 * Validates a panel button press and executes the effect + chained condition
 * triggers onto a fresh draft at `state.turn`. Throws on UI contract errors
 * (unknown view/item, wrong type, secret item, missing button).
 */
export function runPanelPress(params: {
  readonly library: Library;
  readonly state: GameState;
  readonly target: { readonly view: string; readonly item: string };
  readonly random: () => number;
}): { readonly result: PressResult; readonly draft?: Draft } {
  const { library, state, target, random } = params;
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
  const field = viewItem.button.apply;
  if (effectSentenceOf(fullItem, field) === undefined) {
    throw new Error(
      `Item "${fullItem.ref}" has no "${field}" button in view "${viewItem.ref}"`,
    );
  }

  if (state.unsettledTurn !== undefined) {
    return { result: { ok: false, refusal: "unsettled" } };
  }
  const ran = runEffect(fullItem, field, draft, { basis: { by: "player" } });
  if (!ran.ok) {
    return { result: { ok: false, ...toPressFailure(ran, pub) }, draft };
  }
  // Chained condition triggers run immediately; spoiling ones are held because
  // `state.turn` already has a story.
  runConditionTriggers(draft, random);
  return { result: { ok: true }, draft };
}
