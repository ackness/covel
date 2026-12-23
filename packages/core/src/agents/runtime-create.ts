/**
 * Runtime item creation (`ctx.create`): enforces `creates` permissions,
 * forbids `acts`/`secret`/`by`, rejects duplicate IDs (including frozen
 * session items), distributes `thing` stock atomically through `on: give`
 * checks, and validates dynamic typed items with `do` effects and kernel-built
 * plain-language summaries.
 */
import {
  KERNEL_TYPES,
  locate,
  readDo,
  readItem,
  resolvePlace,
  restrictLibrary,
  unresolved,
} from "../items/index.js";
import { formatRef, parseRef } from "../refs.js";
import {
  describeDynamicActions,
  pickPlainLanguage,
} from "../rules/describe.js";
import {
  formatUnresolved,
  resolveRuntimeHolder,
  runtimeGiveView,
  runtimeSeesSecretOrPublic,
  runtimeStateView,
  type Draft,
} from "../state/index.js";
import { runConditionTriggers } from "../triggers/index.js";
import {
  CREATE_KINDS,
  NONE,
  SESSION,
  type CreateKind,
  type Effect,
  type Holder,
  type Json,
  type Library,
  type OtherItem,
  type Problem,
  type Runtime,
  type TriggerAction,
  type TypeItem,
  type ValueSpec,
} from "../types.js";
import {
  allMisfits,
  isRecord,
  MAX_THING_COUNT,
  misfit,
  toJson,
} from "../values.js";

const FORBIDDEN_CREATE_FIELDS = ["acts", "secret", "by"] as const;

function matchDeclaredCreateType(
  rawType: string,
  rt: Runtime,
): string | undefined {
  if (rt.creates.types.includes(rawType)) return rawType;
  if (rawType.includes("#")) return undefined;
  const ownRef = `${rt.package}#${rawType}`;
  if (rt.creates.types.includes(ownRef)) return ownRef;
  const matches = rt.creates.types.filter(
    (ref) => ref.slice(ref.indexOf("#") + 1) === rawType,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function suggestCreateTarget(
  rawType: string,
  rt: Runtime,
  library: Library,
): string {
  const pkg = rt.package;
  if (rawType.includes("#")) {
    return rawType.startsWith(`${pkg}#`)
      ? rawType.slice(pkg.length + 1)
      : rawType;
  }
  const own = library.items.get(`${pkg}#${rawType}`);
  if (own?.type === "type") return rawType;
  const matches = [...library.items.values()].filter(
    (i): i is TypeItem => i.type === "type" && i.id === rawType,
  );
  return matches.length === 1 ? matches[0]!.ref : rawType;
}

function resolveOwnFirst(lib: Library, ref: string, pkg: string) {
  const own = lib.resolve(ref, pkg);
  return own.ok ? own : lib.resolve(ref);
}

/** Resolves and permission-checks one dynamic effect `{ do: [...] }` against `rt.writes`. */
function resolveDynamicEffect(params: {
  readonly rawEffect: Json;
  readonly fieldName: string;
  readonly rt: Runtime;
  readonly sub: Draft;
  readonly language?: string;
  readonly textHint: string;
}): { readonly effect: Effect; readonly plainText: string } {
  const { rawEffect, fieldName, rt, sub, language, textHint } = params;
  if (!isRecord(rawEffect)) {
    throw new Error(`effect field "${fieldName}" must be an object with "do"`);
  }
  for (const key of Object.keys(rawEffect)) {
    if (key !== "do") {
      throw new Error(
        `dynamic effect "${fieldName}" only allows "do" (got "${key}")`,
      );
    }
  }
  if (rawEffect.do === undefined) {
    throw new Error(`effect field "${fieldName}" needs "do"`);
  }

  const problems: Problem[] = [];
  const parsed = readDo(
    rawEffect.do,
    (message, opts) => {
      problems.push({ level: opts?.notice ? "notice" : "error", message });
      return undefined;
    },
    `${fieldName}.do`,
    { pkgKind: "plugin", hasEach: false },
  );
  const firstErr = problems.find((p) => p.level === "error");
  if (!parsed || firstErr) {
    throw new Error(
      firstErr?.message ?? `invalid "do" in effect "${fieldName}"`,
    );
  }

  const pkg = rt.package;
  const giveLib = runtimeGiveView(sub.library, rt);
  const resolvedActions: TriggerAction[] = [];

  for (const action of parsed) {
    if (action.kind === "set" || action.kind === "add") {
      const p = parseRef(action.state);
      if (!p) {
        throw new Error(`invalid state reference "${action.state}"`);
      }
      if (p.package !== undefined && p.package !== pkg) {
        throw new Error(
          `runtime "${rt.ref}" cannot write state "${p.package}#${p.id}" of another package; "writes" only allows states of "${pkg}"`,
        );
      }
      const targetRef = `${pkg}#${p.id}`;
      const own = sub.library.items.get(targetRef);
      if (own?.type === "state" && !rt.writes.states.includes(targetRef)) {
        const writeToken = p.id === "thing" ? targetRef : p.id;
        throw new Error(
          `runtime "${rt.ref}" is not allowed to write state "${targetRef}"; add "${writeToken}" to "writes"`,
        );
      }
      const loc = locate(
        runtimeStateView(sub.library, targetRef, rt),
        action.state,
        pkg,
        true,
      );
      if (!loc.ok) throw new Error(formatUnresolved(loc, false));
      if (loc.key === "*") {
        throw new Error(
          `state "${loc.state.ref}" needs one character in [...], not "*"`,
        );
      }
      let spec: ValueSpec | undefined = loc.state.spec;
      for (const seg of loc.path) {
        if (!spec) break;
        if (spec.kind !== "record") {
          throw new Error(
            `state "${loc.state.ref}" is ${spec.kind} and has no field ".${seg}"`,
          );
        }
        if (!spec.fields) {
          spec = undefined;
          break;
        }
        if (!Object.hasOwn(spec.fields, seg)) {
          throw new Error(`state "${loc.state.ref}" has no field "${seg}"`);
        }
        spec = spec.fields[seg]!.spec;
      }
      const fullRef = formatRef({
        package: loc.state.package,
        id: loc.state.id,
        key: loc.key,
        path: loc.path,
      });
      if (action.kind === "add") {
        if (spec && spec.kind !== "number") {
          throw new Error(
            `"add" requires a number state, but "${fullRef}" is ${spec.kind}`,
          );
        }
        resolvedActions.push({
          kind: "add",
          state: fullRef,
          value: action.value,
        });
      } else {
        const reason = spec ? misfit(spec, action.value) : undefined;
        if (reason) throw new Error(`value for "${fullRef}" ${reason}`);
        resolvedActions.push({
          kind: "set",
          state: fullRef,
          value: action.value,
        });
      }
      continue;
    }

    if (action.kind === "give") {
      if (!rt.writes.thing) {
        throw new Error(
          `runtime "${rt.ref}" is not allowed to give things in effect "${fieldName}"; add "thing" to "writes"`,
        );
      }
      const ownT = giveLib.resolve(action.thing, pkg, ["thing"]);
      const tRes = ownT.ok
        ? ownT
        : giveLib.resolve(action.thing, undefined, ["thing"]);
      if (!tRes.ok) {
        throw new Error(
          formatUnresolved(unresolved("thing", action.thing, tRes), false),
        );
      }
      const thing = giveLib.items.get(tRes.ref)!;
      if (thing.type !== "thing") {
        throw new Error(`"${action.thing}" is a ${thing.type}, not a thing`);
      }
      // Dynamic effects follow runtime `writes: [thing]` rules, never extension privileges.
      if (thing.byOwner && thing.package !== pkg) {
        throw new Error(
          `thing "${thing.ref}" is locked (by: owner) and can only be given by package "${thing.package}"`,
        );
      }
      const fromRes = resolveRuntimeHolder(giveLib, action.from, pkg, {
        allowNone: true,
        players: sub.state.players,
      });
      if (!fromRes.ok) throw new Error(formatUnresolved(fromRes, false));
      if (fromRes.ref === NONE && thing.package !== pkg) {
        throw new Error(
          `runtime "${rt.ref}" cannot give "${thing.ref}" from "none"; "from: none" is only allowed for things of package "${pkg}"`,
        );
      }
      const toRes = resolveRuntimeHolder(giveLib, action.to, pkg, {
        allowNone: true,
        players: sub.state.players,
      });
      if (!toRes.ok) throw new Error(formatUnresolved(toRes, false));
      if (fromRes.ref === NONE && toRes.ref === NONE) {
        throw new Error('"from" and "to" cannot both be "none"');
      }
      resolvedActions.push({
        kind: "give",
        thing: thing.ref,
        from: fromRes.ref,
        to: toRes.ref,
        count: action.count,
      });
      continue;
    }

    throw new Error(
      `dynamic effect "${fieldName}" only allows "give", "set", and "add" actions (got "${action.kind}")`,
    );
  }

  const plainLang = pickPlainLanguage(language, textHint);
  const plainText = describeDynamicActions(resolvedActions, {
    library: sub.library,
    packageId: pkg,
    language: plainLang,
    redactSecrets: true,
  });
  return {
    effect: { repeat: "once", do: resolvedActions },
    plainText,
  };
}

/** Creates one session item for `ctx.create` onto `sub`, chaining condition triggers on success. */
export function createFromRuntime(params: {
  readonly sub: Draft;
  readonly rt: Runtime;
  readonly rawInput: unknown;
  readonly random: () => number;
  readonly language?: string;
}): string {
  const { sub, rt, rawInput, random, language } = params;
  const clean = toJson(rawInput);
  if (!clean.ok || !isRecord(clean.value)) {
    throw new Error(
      clean.ok ? "created item must be an object" : `create ${clean.reason}`,
    );
  }
  const raw = clean.value;
  const rawType = typeof raw.type === "string" ? raw.type.trim() : "";
  if (!rawType) throw new Error('create needs a "type"');

  const pkg = rt.package;
  const actor = { kind: "runtime" as const, ref: rt.ref };

  let builtInKind: CreateKind | undefined;
  let customType: TypeItem | undefined;
  if (
    !rawType.includes("#") &&
    (CREATE_KINDS as readonly string[]).includes(rawType)
  ) {
    builtInKind = rawType as CreateKind;
    if (!rt.creates.kinds.includes(builtInKind)) {
      throw new Error(
        `Runtime "${rt.ref}" is not allowed to create "${builtInKind}" items; add "${builtInKind}" to "creates"`,
      );
    }
  } else if (
    !rawType.includes("#") &&
    (KERNEL_TYPES as readonly string[]).includes(rawType)
  ) {
    throw new Error(
      `Runtime "${rt.ref}" cannot create "${rawType}" items; only ${CREATE_KINDS.join(", ")} or custom types can be created`,
    );
  } else {
    const typeRef = matchDeclaredCreateType(rawType, rt);
    if (!typeRef) {
      const suggest = suggestCreateTarget(rawType, rt, sub.library);
      throw new Error(
        `Runtime "${rt.ref}" is not allowed to create "${suggest}" items; add "${suggest}" to "creates"`,
      );
    }
    const found = sub.library.items.get(typeRef);
    if (found?.type !== "type") {
      throw new Error(`type "${typeRef}" is not active`);
    }
    customType = found;
  }

  for (const field of FORBIDDEN_CREATE_FIELDS) {
    if (Object.hasOwn(raw, field) && raw[field] !== undefined) {
      throw new Error(`created items cannot have "${field}"`);
    }
  }

  const visibleLib = restrictLibrary(sub.library, (i) =>
    runtimeSeesSecretOrPublic(i, rt),
  );
  const publicLib = restrictLibrary(sub.library, (i) => !i.secret);

  const payload: Record<string, Json> = { ...raw };
  if (raw.about !== undefined) {
    if (typeof raw.about !== "string" || !raw.about.trim()) {
      throw new Error('"about" must be an item reference');
    }
    const target = resolveOwnFirst(publicLib, raw.about, pkg);
    if (!target.ok) {
      throw new Error(
        formatUnresolved(unresolved("item", raw.about, target), false),
      );
    }
    payload.about = target.ref;
  }

  if (builtInKind !== undefined) {
    payload.type = builtInKind;
    let stockEntries: [Holder, number][] = [];

    if (builtInKind === "character" && raw.at !== undefined) {
      if (typeof raw.at !== "string" || !raw.at.trim()) {
        throw new Error('"at" must be a place reference');
      }
      const ownPlace = resolvePlace(visibleLib, raw.at, {
        from: pkg,
        allowNone: true,
      });
      const place = ownPlace.ok
        ? ownPlace
        : resolvePlace(visibleLib, raw.at, { allowNone: true });
      if (!place.ok) throw new Error(formatUnresolved(place, false));
      if (place.ref === NONE) delete payload.at;
      else payload.at = place.ref;
    } else if (builtInKind === "thing" && raw.stock !== undefined) {
      if (!isRecord(raw.stock)) {
        throw new Error('"stock" must be a mapping of holder to whole number');
      }
      const rawEntries = Object.entries(raw.stock);
      if (rawEntries.length > 0 && !rt.writes.thing) {
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to distribute stock on created things; add "thing" to "writes"`,
        );
      }
      const seenHolders = new Set<string>();
      for (const [rawHolder, rawCount] of rawEntries) {
        if (
          typeof rawCount !== "number" ||
          !Number.isInteger(rawCount) ||
          rawCount < 1 ||
          rawCount > MAX_THING_COUNT
        ) {
          throw new Error(
            `stock count for "${rawHolder}" must be a whole number between 1 and ${MAX_THING_COUNT}`,
          );
        }
        const resolved = resolveRuntimeHolder(visibleLib, rawHolder, pkg, {
          allowNone: false,
          players: sub.state.players,
        });
        if (!resolved.ok) throw new Error(formatUnresolved(resolved, false));
        if (seenHolders.has(resolved.ref)) {
          throw new Error(`duplicate holder "${resolved.ref}" in "stock"`);
        }
        seenHolders.add(resolved.ref);
        stockEntries.push([resolved.ref, rawCount]);
      }
      delete payload.stock;
    }

    const problems: Problem[] = [];
    const item = readItem(payload, problems, {
      pkg: SESSION,
      allowedTypes: new Set([builtInKind]),
    });
    if (!item) {
      throw new Error(
        problems.find((p) => p.level === "error")?.message ?? "invalid item",
      );
    }
    if (sub.state.created.has(item.ref) || sub.library.items.has(item.ref)) {
      throw new Error(`item "${item.ref}" already exists`);
    }
    if (item.type === "thing") {
      const res = sub.createThingWithStock(actor, item, stockEntries);
      if (!res.ok) throw new Error(res.reason);
    } else {
      sub.push({ type: "create", by: actor, item });
    }
    runConditionTriggers(sub, random);
    return item.ref;
  }

  // Custom typed item ("填表")
  const typeItem = customType!;
  const resolvedEffects: Record<string, Effect> = {};
  const plainSentences: Record<string, string> = {};
  const textHint = `${typeof raw.name === "string" ? raw.name : ""} ${typeof raw.text === "string" ? raw.text : ""}`;

  for (const [fieldName, fieldSpec] of Object.entries(typeItem.fields)) {
    if (fieldSpec.means !== "effect") continue;
    const rawEff = Object.hasOwn(raw, fieldName) ? raw[fieldName] : undefined;
    if (rawEff === undefined) {
      if (!fieldSpec.optional) {
        throw new Error(`field "${fieldName}" is missing`);
      }
      continue;
    }
    const { effect, plainText } = resolveDynamicEffect({
      rawEffect: rawEff,
      fieldName,
      rt,
      sub,
      language,
      textHint,
    });
    resolvedEffects[fieldName] = effect;
    plainSentences[fieldName] = plainText;
    payload[fieldName] = plainText;
  }

  payload.type = typeItem.ref;
  const problems: Problem[] = [];
  const parsed = readItem(payload, problems, {
    pkg: SESSION,
    allowedTypes: new Set([typeItem.ref]),
  });
  if (!parsed || parsed.type !== "other") {
    throw new Error(
      problems.find((p) => p.level === "error")?.message ?? "invalid item",
    );
  }
  if (sub.state.created.has(parsed.ref) || sub.library.items.has(parsed.ref)) {
    throw new Error(`item "${parsed.ref}" already exists`);
  }

  // Validate all non-effect fields (including event sentences and unknown fields)
  // via `allMisfits`, substituting a short placeholder for already-validated
  // kernel-rendered effect text so long multi-action summaries never fail `MAX_SENTENCE`.
  const dataForCheck: Record<string, Json> = { ...parsed.data };
  for (const fieldName of Object.keys(plainSentences)) {
    dataForCheck[fieldName] = "ok";
  }
  const misfits = allMisfits(typeItem.fields, dataForCheck);
  if (misfits.length > 0) {
    throw new Error(misfits[0]!.reason);
  }

  const finalItem: OtherItem = {
    ...parsed,
    typeName: typeItem.ref,
    definedBy: typeItem.ref,
    ...(Object.keys(resolvedEffects).length > 0
      ? { effects: resolvedEffects }
      : {}),
  };
  sub.push({ type: "create", by: actor, item: finalItem });
  runConditionTriggers(sub, random);
  return finalItem.ref;
}
