/**
 * Load-time parsing of trigger `when` conditions and `do` action lists,
 * before cross-package references are resolved by buildLibrary.
 */
import { parseRef } from "../refs.js";
import type { Comparison, Condition, Json, TriggerAction } from "../types.js";
import { isRecord } from "../values.js";
import { didYouMean } from "./near.js";

const COMPARISON_KEYS = ["is", "not", "min", "max", "in", "has"] as const;
const COMPARISON_KEY_SET = new Set<string>(COMPARISON_KEYS);
const ACTION_KEYS = ["set", "add", "tell", "call"] as const;
const ACTION_KEY_SET = new Set<string>(ACTION_KEYS);
const CALL_KEYS = ["ability", "input"] as const;
const CALL_KEY_SET = new Set<string>(CALL_KEYS);

export interface TriggerParseError {
  readonly message: string;
  readonly field: string;
  readonly hint?: string;
}

export function parseWhen(
  raw: Json,
):
  | { readonly ok: true; readonly when: Condition | string }
  | { readonly ok: false; readonly error: TriggerParseError } {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0)
      return {
        ok: false,
        error: { message: '"when" cannot be empty', field: "when" },
      };
    return { ok: true, when: trimmed };
  }
  if (!isRecord(raw))
    return {
      ok: false,
      error: {
        message: '"when" must be a condition object or a sentence',
        field: "when",
      },
    };
  return parseCondition(raw, "when");
}

function parseCondition(
  raw: Readonly<Record<string, Json>>,
  path: string,
):
  | { readonly ok: true; readonly when: Condition }
  | { readonly ok: false; readonly error: TriggerParseError } {
  const entries = Object.entries(raw);
  if (entries.length === 0)
    return {
      ok: false,
      error: { message: "condition object cannot be empty", field: path },
    };

  const parts: Condition[] = [];
  for (const [key, value] of entries) {
    const childPath = `${path}.${key}`;
    if (key === "all" || key === "any") {
      if (!Array.isArray(value) || value.length === 0)
        return {
          ok: false,
          error: {
            message: `"${key}" must be a non-empty list of conditions`,
            field: childPath,
          },
        };
      const children: Condition[] = [];
      for (let i = 0; i < value.length; i++) {
        const entry = value[i]!;
        if (!isRecord(entry))
          return {
            ok: false,
            error: {
              message: `entry in "${key}" must be a condition object`,
              field: `${childPath}[${i}]`,
            },
          };
        const sub = parseCondition(entry, `${childPath}[${i}]`);
        if (!sub.ok) return sub;
        children.push(sub.when);
      }
      parts.push(key === "all" ? { all: children } : { any: children });
      continue;
    }

    if (key === "not") {
      if (!isRecord(value))
        return {
          ok: false,
          error: {
            message: '"not" must be a condition object',
            field: childPath,
          },
        };
      const sub = parseCondition(value, childPath);
      if (!sub.ok) return sub;
      parts.push({ not: sub.when });
      continue;
    }

    if (key !== "turn" && !parseRef(key))
      return {
        ok: false,
        error: {
          message: `invalid state reference "${key}"`,
          field: childPath,
        },
      };

    const comp = parseComparison(value, childPath);
    if (!comp.ok) return comp;
    parts.push({ state: key.trim(), test: comp.test });
  }

  return {
    ok: true,
    when: parts.length === 1 ? parts[0]! : { all: parts },
  };
}

function parseComparison(
  raw: Json,
  path: string,
):
  | { readonly ok: true; readonly test: Comparison }
  | { readonly ok: false; readonly error: TriggerParseError } {
  if (!isRecord(raw)) return { ok: true, test: { is: raw } };

  const entries = Object.entries(raw);
  if (entries.length === 0)
    return {
      ok: false,
      error: { message: "comparison object cannot be empty", field: path },
    };

  let isVal: Json | undefined;
  let hasIs = false;
  let notVal: Json | undefined;
  let hasNot = false;
  let minVal: number | undefined;
  let maxVal: number | undefined;
  let inVal: readonly Json[] | undefined;
  let hasVal: Json | undefined;
  let hasHas = false;

  for (const [key, value] of entries) {
    const opPath = `${path}.${key}`;
    if (!COMPARISON_KEY_SET.has(key)) {
      const hint = didYouMean(key, COMPARISON_KEYS);
      return {
        ok: false,
        error: {
          message: `unknown comparison operator "${key}"`,
          field: opPath,
          ...(hint ? { hint } : {}),
        },
      };
    }
    switch (key) {
      case "is":
        hasIs = true;
        isVal = value;
        break;
      case "not":
        hasNot = true;
        notVal = value;
        break;
      case "min":
        if (typeof value !== "number" || !Number.isFinite(value))
          return {
            ok: false,
            error: { message: '"min" must be a number', field: opPath },
          };
        minVal = value;
        break;
      case "max":
        if (typeof value !== "number" || !Number.isFinite(value))
          return {
            ok: false,
            error: { message: '"max" must be a number', field: opPath },
          };
        maxVal = value;
        break;
      case "in":
        if (!Array.isArray(value) || value.length === 0)
          return {
            ok: false,
            error: {
              message: '"in" must be a non-empty list',
              field: opPath,
            },
          };
        inVal = value;
        break;
      case "has":
        hasHas = true;
        hasVal = value;
        break;
    }
  }

  if (minVal !== undefined && maxVal !== undefined && minVal > maxVal)
    return {
      ok: false,
      error: {
        message: `min (${minVal}) cannot exceed max (${maxVal})`,
        field: `${path}.min`,
      },
    };

  return {
    ok: true,
    test: {
      ...(hasIs ? { is: isVal } : {}),
      ...(hasNot ? { not: notVal } : {}),
      ...(minVal !== undefined ? { min: minVal } : {}),
      ...(maxVal !== undefined ? { max: maxVal } : {}),
      ...(inVal !== undefined ? { in: inVal } : {}),
      ...(hasHas ? { has: hasVal } : {}),
    },
  };
}

export function parseDo(
  raw: Json,
):
  | { readonly ok: true; readonly actions: readonly TriggerAction[] }
  | { readonly ok: false; readonly error: TriggerParseError } {
  if (!Array.isArray(raw) || raw.length === 0)
    return {
      ok: false,
      error: {
        message: '"do" must be a non-empty list of actions',
        field: "do",
      },
    };

  const actions: TriggerAction[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]!;
    const entryPath = `do[${i}]`;
    if (!isRecord(entry))
      return {
        ok: false,
        error: {
          message: 'each action in "do" must be a mapping',
          field: entryPath,
        },
      };
    const keys = Object.keys(entry);
    if (keys.length !== 1)
      return {
        ok: false,
        error: {
          message:
            'each action in "do" must have exactly one of: set, add, tell, call',
          field: entryPath,
        },
      };
    const kind = keys[0]!;
    const actionPath = `${entryPath}.${kind}`;
    if (!ACTION_KEY_SET.has(kind)) {
      const hint = didYouMean(kind, ACTION_KEYS);
      return {
        ok: false,
        error: {
          message: `unknown trigger action "${kind}"`,
          field: actionPath,
          ...(hint ? { hint } : {}),
        },
      };
    }

    const body = entry[kind]!;
    if (kind === "tell") {
      if (typeof body !== "string" || body.trim().length === 0)
        return {
          ok: false,
          error: {
            message: '"tell" must be non-empty text',
            field: actionPath,
          },
        };
      actions.push({ kind: "tell", text: body });
      continue;
    }

    if (kind === "set" || kind === "add") {
      if (!isRecord(body) || Object.keys(body).length === 0)
        return {
          ok: false,
          error: {
            message: `"${kind}" must map at least one state to a value`,
            field: actionPath,
          },
        };
      for (const [stateName, val] of Object.entries(body)) {
        const statePath = `${actionPath}.${stateName}`;
        if (!parseRef(stateName))
          return {
            ok: false,
            error: {
              message: `invalid state reference "${stateName}"`,
              field: statePath,
            },
          };
        if (kind === "add") {
          if (typeof val !== "number" || !Number.isFinite(val))
            return {
              ok: false,
              error: {
                message: `"add" value for "${stateName}" must be a number`,
                field: statePath,
              },
            };
          actions.push({ kind: "add", state: stateName.trim(), value: val });
        } else {
          actions.push({ kind: "set", state: stateName.trim(), value: val });
        }
      }
      continue;
    }

    if (!isRecord(body))
      return {
        ok: false,
        error: {
          message: '"call" must be a mapping with "ability"',
          field: actionPath,
        },
      };
    for (const k of Object.keys(body)) {
      if (!CALL_KEY_SET.has(k)) {
        const hint = didYouMean(k, CALL_KEYS);
        return {
          ok: false,
          error: {
            message: `unknown field "${k}" in call action`,
            field: `${actionPath}.${k}`,
            ...(hint ? { hint } : {}),
          },
        };
      }
    }
    const ability = body.ability;
    const parsedAbility =
      typeof ability === "string" ? parseRef(ability) : undefined;
    if (
      typeof ability !== "string" ||
      !parsedAbility ||
      parsedAbility.key !== undefined ||
      parsedAbility.path.length > 0
    )
      return {
        ok: false,
        error: {
          message: '"call.ability" must be an ability name',
          field: `${actionPath}.ability`,
        },
      };

    let input: Readonly<Record<string, Json>> = {};
    if (Object.hasOwn(body, "input")) {
      if (!isRecord(body.input))
        return {
          ok: false,
          error: {
            message: '"call.input" must be a record',
            field: `${actionPath}.input`,
          },
        };
      input = body.input;
    }
    actions.push({ kind: "call", ability: ability.trim(), input });
  }

  return { ok: true, actions };
}
