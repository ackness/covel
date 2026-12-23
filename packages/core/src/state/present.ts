/**
 * YAML-shaped item and inventory projection shared by `RuntimeContext`
 * (`ctx.item`, `ctx.items`, `ctx.held`) and `at: check` (`on: give`).
 */
import {
  PLAYER,
  type CodeItem,
  type FieldSpecs,
  type HeldCodeItem,
  type Holder,
  type Item,
  type Json,
  type Library,
  type ValueSpec,
} from "../types.js";
import { copyJson, readStateValue, type GameState } from "./fold.js";
import { heldBy, holdersOf, placeOf } from "./things.js";

function specConstraints(spec: ValueSpec): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (spec.kind === "number") {
    if (spec.min !== undefined) out.min = spec.min;
    if (spec.max !== undefined) out.max = spec.max;
  } else if (spec.kind === "text") {
    if (spec.options !== undefined) out.options = [...spec.options];
  } else if (spec.kind === "list") {
    if (spec.max !== undefined) out.max = spec.max;
  } else if (spec.kind === "record" && spec.fields !== undefined) {
    out.fields = fieldSpecsToYaml(spec.fields);
  }
  return out;
}

function fieldSpecsToYaml(fields: FieldSpecs): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const [name, f] of Object.entries(fields)) {
    const extra = specConstraints(f.spec);
    if (f.optional) extra.optional = true;
    out[name] =
      Object.keys(extra).length > 0
        ? { kind: f.spec.kind, ...extra }
        : f.spec.kind;
  }
  return out;
}

/**
 * Projects an item into the YAML-shaped copy exposed to package code and checks
 * (author fields at the top level, kernel fields win on collision, links and
 * holders filtered by `sees`).
 */
export function presentItemForCode(
  item: Item,
  sees: (item: Item) => boolean,
  fullLib: Library,
  state: GameState,
): CodeItem {
  const isVisible = (ref: string): boolean => {
    const it = fullLib.items.get(ref);
    return it !== undefined && sees(it);
  };

  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(item.data)) {
    out[k] = copyJson(v);
  }

  out.ref = item.ref;
  out.id = item.id;
  out.type = item.type === "other" ? item.typeName : item.type;
  out.name = item.name;
  out.text = item.text;
  if (item.secret) out.secret = true;
  else delete out.secret;
  if (item.about !== undefined && isVisible(item.about)) {
    out.about = item.about;
  } else {
    delete out.about;
  }
  if (item.keys.length > 0) out.keys = [...item.keys];
  else delete out.keys;

  switch (item.type) {
    case "note":
      if (item.always) out.always = true;
      else delete out.always;
      break;
    case "character": {
      delete out.acts;
      if (item.playable) out.playable = true;
      else delete out.playable;
      const at = placeOf(item.ref, fullLib, state);
      if (at !== undefined && isVisible(at)) out.at = at;
      else delete out.at;
      break;
    }
    case "thing": {
      if (item.byOwner) out.by = "owner";
      else delete out.by;
      const stock: Record<string, number> = {};
      for (const { holder, count } of holdersOf(item, fullLib, state)) {
        if (holder === PLAYER || isVisible(holder)) stock[holder] = count;
      }
      out.stock = stock;
      break;
    }
    case "state": {
      out.kind = item.spec.kind;
      Object.assign(out, specConstraints(item.spec));
      if (item.each) out.each = item.each;
      else delete out.each;
      if (item.rule !== undefined) out.rule = item.rule;
      else delete out.rule;
      if (item.byOwner) out.by = "owner";
      else delete out.by;
      if (item.each === "character") {
        const vals: Record<string, Json> = {};
        for (const ch of fullLib.items.values()) {
          if (ch.type !== "character" || !isVisible(ch.ref)) continue;
          vals[ch.ref] = copyJson(readStateValue(item, state, ch.ref));
        }
        out.value = vals;
      } else {
        out.value = copyJson(readStateValue(item, state));
      }
      break;
    }
    case "playbook":
      out.summary = item.summary;
      break;
    case "other": {
      const steps = [...fullLib.triggers.values()].filter(
        (t) => t.step?.item === item.ref,
      );
      if (steps.length > 0)
        out.left = steps.filter(
          (t) => !state.triggers.get(t.ref)?.firedEver,
        ).length;
      break;
    }
  }

  return out as CodeItem;
}

/** Projects every visible thing currently held by `holder` with its `count`. */
export function presentHeldBy(
  holder: Holder,
  sees: (item: Item) => boolean,
  fullLib: Library,
  state: GameState,
): HeldCodeItem[] {
  const out: HeldCodeItem[] = [];
  for (const { thing, count } of heldBy(holder, fullLib, state)) {
    if (!sees(thing)) continue;
    // Spread `count` last so the kernel field wins over any author field of the same name.
    out.push({ ...presentItemForCode(thing, sees, fullLib, state), count });
  }
  return out;
}
