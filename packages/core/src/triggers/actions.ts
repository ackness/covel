/**
 * Shared atomic action-group execution and small ref/route helpers used by
 * regular triggers, `each` triggers, and item effects.
 */
import {
  canonicalHolder,
  packageOf,
  triggerSharesRecord,
  type Draft,
  type GameState,
  type GiveShortfall,
} from "../state/index.js";
import {
  PLAYER,
  type Effect,
  type Give,
  type Library,
  type OtherItem,
  type TriggerAction,
  type TriggerItem,
} from "../types.js";

export type ActionBatchResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: "lacking";
      readonly lacking: readonly GiveShortfall[];
      readonly reason: string;
      /** Present only when everything in the exchange is public. */
      readonly publicReason?: true;
    }
  | {
      readonly ok: false;
      readonly kind: "refused";
      readonly reason: string;
      /** Present only for `on: give` check refusals when every affected person is public. */
      readonly publicReason?: true;
    };

export const effectRef = (itemRef: string, field: string): string =>
  `${itemRef}.${field}`;

/** Records owning package (and `shared` when sharing the original condition record) on replacement trigger events. */
export const triggerOwnerMeta = (
  trigger: Pick<
    TriggerItem,
    | "ref"
    | "package"
    | "when"
    | "whenPackage"
    | "event"
    | "each"
    | "repeat"
    | "forbid"
  >,
): { readonly package?: string; readonly shared?: true } => {
  if (trigger.package === packageOf(trigger.ref)) return {};
  return triggerSharesRecord(trigger)
    ? { package: trigger.package, shared: true }
    : { package: trigger.package };
};

export const eachTriggerRef = (triggerRef: string, itemRef: string): string =>
  `${triggerRef}[${itemRef}]`;

/** Own-property lookup so prototype names like "constructor" never look confirmed. */
export const effectOf = (item: OtherItem, field: string): Effect | undefined =>
  item.effects && Object.hasOwn(item.effects, field)
    ? item.effects[field]
    : undefined;

export interface ParsedEffectRef {
  readonly item: OtherItem;
  readonly field: string;
  readonly sentence: string;
}

/** Resolves an effect log name ("harbor#lens.reward") back to its item and field. */
export function parseEffectRef(
  ref: string,
  library: Library,
): ParsedEffectRef | undefined {
  const dot = ref.lastIndexOf(".");
  if (dot <= 0 || dot >= ref.length - 1) return undefined;
  const itemRef = ref.slice(0, dot);
  const field = ref.slice(dot + 1);
  const item = library.items.get(itemRef);
  if (item?.type !== "other") return undefined;
  const raw = Object.hasOwn(item.data, field) ? item.data[field] : undefined;
  const sentence = typeof raw === "string" ? raw.trim() : "";
  return { item, field, sentence };
}

/** True when two transfers share the same thing and canonical (from -> to) route. */
export function sameGiveRoute(
  a: Pick<Give, "thing" | "from" | "to">,
  b: Pick<Give, "thing" | "from" | "to">,
  state: GameState,
): boolean {
  return (
    a.thing === b.thing &&
    canonicalHolder(a.from, state) === canonicalHolder(b.from, state) &&
    canonicalHolder(a.to, state) === canonicalHolder(b.to, state)
  );
}

/** True when two transfers share the same thing, canonical (from -> to) route, and count. */
export function sameGiveExact(
  a: Pick<Give, "thing" | "from" | "to" | "count">,
  b: Pick<Give, "thing" | "from" | "to" | "count">,
  state: GameState,
): boolean {
  return sameGiveRoute(a, b, state) && a.count === b.count;
}

export const actionsHaveEnd = (actions: readonly TriggerAction[]): boolean =>
  actions.some((a) => a.kind === "end");

/**
 * True when running `actions` after the turn's story would expose a reveal,
 * an ending, or a currently-secret thing given to the player before the host
 * can narrate it.
 */
export function outcomeSpoils(
  actions: readonly TriggerAction[],
  draft: Draft,
): boolean {
  for (const action of actions) {
    if (action.kind === "reveal" && !draft.state.revealed.includes(action.item))
      return true;
    if (action.kind === "end") return true;
    if (
      action.kind === "give" &&
      canonicalHolder(action.to, draft.state) === PLAYER
    ) {
      const thing = draft.library.items.get(action.thing);
      if (thing?.type === "thing" && thing.secret) return true;
    }
  }
  return false;
}

/**
 * Runs a group of actions onto a forked draft `sub`. Caller commits or discards
 * `sub` as a whole. All `give` entries in the group are checked and committed
 * together as one batch.
 */
export function executeActionBatch(
  sub: Draft,
  actions: readonly TriggerAction[],
  ctx: {
    readonly actor: {
      readonly kind: "trigger" | "runtime";
      readonly ref: string;
    };
    readonly why: string;
    /** Present for `each` triggers so `{name}` in `notice` is substituted. */
    readonly itemName?: string;
  },
): ActionBatchResult {
  const { actor, why, itemName } = ctx;
  const libraryBefore = sub.library;
  const gives = actions
    .filter(
      (a): a is Extract<TriggerAction, { kind: "give" }> => a.kind === "give",
    )
    .map(({ thing, from, to, count }) => ({ thing, from, to, count }));
  let gave = false;

  for (const action of actions) {
    if (action.kind === "give") {
      if (gave) continue;
      gave = true;
      const prepared = sub.prepareGive(actor, { gives, why });
      if (typeof prepared === "string") {
        return { ok: false, kind: "refused", reason: prepared };
      }
      const res = sub.commitGive(actor, prepared, libraryBefore);
      if ("lacking" in res) {
        return {
          ok: false,
          kind: "lacking",
          lacking: res.lacking,
          reason: res.reason,
          ...(res.publicReason ? { publicReason: true } : {}),
        };
      }
      if ("checkRefused" in res) {
        return {
          ok: false,
          kind: "refused",
          reason: res.reason,
          ...(res.publicReason ? { publicReason: true } : {}),
        };
      }
      continue;
    }
    if (action.kind === "set" || action.kind === "add") {
      const res = sub.change(
        actor,
        {
          state: action.state,
          ...(action.kind === "set"
            ? { set: action.value }
            : { add: action.value }),
          why,
        },
        libraryBefore,
      );
      if (typeof res === "string") {
        return { ok: false, kind: "refused", reason: res };
      }
      continue;
    }
    if (action.kind === "tell") {
      if (action.to !== undefined) {
        sub.push({ type: "heard", character: action.to, text: action.text });
      } else {
        sub.push({ type: "tell", from: actor.ref, text: action.text });
      }
      continue;
    }
    if (action.kind === "notice") {
      const text =
        itemName !== undefined
          ? action.text.replaceAll("{name}", () => itemName)
          : action.text;
      sub.push({ type: "notice", from: actor.ref, text });
      continue;
    }
    if (action.kind === "reveal") {
      const target = sub.library.items.get(action.item);
      if (!target) {
        return {
          ok: false,
          kind: "refused",
          reason: `unknown item "${action.item}"`,
        };
      }
      // Record reveal once per item even if an earlier give already cleared `secret`.
      if (!sub.state.revealed.includes(target.ref)) {
        sub.push({ type: "reveal", by: actor, item: target.ref });
      }
      continue;
    }
    if (action.kind === "end") {
      if (sub.state.ending !== undefined) {
        return {
          ok: false,
          kind: "refused",
          reason: "the game already has an ending",
        };
      }
      sub.push({ type: "end", by: actor, text: action.text });
    }
  }

  return { ok: true };
}
