/**
 * Small helper to construct Library fixtures for tests before src/items/ is merged.
 */
import { fallbackReadFields } from "../src/deps.js";
import type {
  Ability,
  AbilityCode,
  CharacterItem,
  Item,
  Json,
  Library,
  NoteItem,
  PackageCode,
  PackageInfo,
  PlaybookItem,
  Resolution,
  StateItem,
  TriggerItem,
  ValueSpec,
} from "../src/types.js";
import type { ScriptedReply } from "../src/testing.js";

export interface TestPackageInput {
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly language?: string;
  readonly start?: string;
  readonly needs?: readonly string[];
  readonly suggests?: readonly string[];
  readonly items?: readonly Item[];
  readonly code?: PackageCode;
}

export function makeNote(
  pkg: string,
  id: string,
  opts: Partial<Omit<NoteItem, "type" | "ref" | "package" | "id">> = {},
): NoteItem {
  return {
    type: "note",
    ref: `${pkg}#${id}`,
    package: pkg,
    id,
    name: opts.name ?? id,
    text: opts.text ?? "",
    secret: opts.secret ?? false,
    ...(opts.about ? { about: opts.about } : {}),
    keys: opts.keys ?? [],
    data: opts.data ?? {},
    always: opts.always ?? false,
  };
}

export function makeChar(
  pkg: string,
  id: string,
  opts: Partial<Omit<CharacterItem, "type" | "ref" | "package" | "id">> = {},
): CharacterItem {
  return {
    type: "character",
    ref: `${pkg}#${id}`,
    package: pkg,
    id,
    name: opts.name ?? id,
    text: opts.text ?? "",
    secret: opts.secret ?? false,
    ...(opts.about ? { about: opts.about } : {}),
    keys: opts.keys ?? [],
    data: opts.data ?? {},
    playable: opts.playable ?? false,
  };
}

export function makeState(
  pkg: string,
  id: string,
  spec: ValueSpec,
  initial: Json,
  opts: Partial<
    Omit<StateItem, "type" | "ref" | "package" | "id" | "spec" | "initial">
  > = {},
): StateItem {
  return {
    type: "state",
    ref: `${pkg}#${id}`,
    package: pkg,
    id,
    name: opts.name ?? id,
    text: opts.text ?? "",
    secret: opts.secret ?? false,
    ...(opts.about ? { about: opts.about } : {}),
    keys: opts.keys ?? [],
    data: opts.data ?? {},
    spec,
    initial,
    ...(opts.each ? { each: opts.each } : {}),
    ...(opts.rule ? { rule: opts.rule } : {}),
    byCode: opts.byCode ?? false,
  };
}

export function makePlaybook(
  pkg: string,
  id: string,
  summary: string,
  text: string,
  opts: Partial<
    Omit<PlaybookItem, "type" | "ref" | "package" | "id" | "summary" | "text">
  > = {},
): PlaybookItem {
  return {
    type: "playbook",
    ref: `${pkg}#${id}`,
    package: pkg,
    id,
    name: opts.name ?? id,
    summary,
    text,
    secret: opts.secret ?? false,
    ...(opts.about ? { about: opts.about } : {}),
    keys: opts.keys ?? [],
    data: opts.data ?? {},
  };
}

export function makeTrigger(
  pkg: string,
  id: string,
  when: TriggerItem["when"],
  actions: TriggerItem["do"],
  opts: Partial<
    Omit<TriggerItem, "type" | "ref" | "package" | "id" | "when" | "do">
  > = {},
): TriggerItem {
  return {
    type: "trigger",
    ref: `${pkg}#${id}`,
    package: pkg,
    id,
    name: opts.name ?? id,
    text: opts.text ?? "",
    secret: opts.secret ?? false,
    ...(opts.about ? { about: opts.about } : {}),
    keys: opts.keys ?? [],
    data: opts.data ?? {},
    when,
    once: opts.once ?? false,
    do: actions,
  };
}

function toAbility(pkg: string, name: string, code: AbilityCode): Ability {
  const parsed = code.input
    ? fallbackReadFields(code.input)
    : { ok: true as const, fields: {} };
  if (!parsed.ok) throw new Error(`Bad test ability input: ${parsed.reason}`);
  return {
    ref: `${pkg}#${name}`,
    package: pkg,
    name,
    description: code.description,
    input: parsed.fields,
    run: code.run,
  };
}

export function buildTestLibrary(
  packagesInput: readonly TestPackageInput[],
): Library {
  const packages: PackageInfo[] = [];
  const items = new Map<string, Item>();
  const abilities = new Map<string, Ability>();
  const guards = new Map<string, NonNullable<PackageCode["guard"]>>();
  const turnEnds = new Map<string, NonNullable<PackageCode["onTurnEnd"]>>();
  const aboutIndex = new Map<string, Item[]>();

  const startRefs: string[] = [];

  for (const input of packagesInput) {
    packages.push({
      id: input.id,
      name: input.name ?? input.id,
      version: input.version ?? "0.0.0",
      ...(input.description ? { description: input.description } : {}),
      ...(input.language ? { language: input.language } : {}),
      ...(input.start ? { start: input.start } : {}),
      needs: input.needs ?? [],
      suggests: input.suggests ?? [],
    });

    for (const item of input.items ?? []) {
      items.set(item.ref, item);
    }

    if (input.start) {
      const ref = `${input.id}#${input.start}`;
      if (items.has(ref)) startRefs.push(ref);
    }

    if (input.code?.abilities) {
      for (const [name, code] of Object.entries(input.code.abilities)) {
        const ability = toAbility(input.id, name, code);
        abilities.set(ability.ref, ability);
      }
    }
    if (input.code?.guard) guards.set(input.id, input.code.guard);
    if (input.code?.onTurnEnd) turnEnds.set(input.id, input.code.onTurnEnd);
  }

  for (const item of items.values()) {
    if (!item.about) continue;
    const target = item.about.includes("#")
      ? item.about
      : `${item.package}#${item.about}`;
    let list = aboutIndex.get(target);
    if (!list) {
      list = [];
      aboutIndex.set(target, list);
    }
    list.push(item);
  }

  const resolveInMap = <
    T extends {
      readonly ref: string;
      readonly id?: string;
      readonly name: string;
    },
  >(
    map: ReadonlyMap<string, T>,
    keyProp: "id" | "name",
    raw: string,
    from?: string,
  ): Resolution => {
    const name = raw.trim();
    if (name.includes("#")) {
      return map.has(name)
        ? { ok: true, ref: name }
        : { ok: false, reason: "unknown", candidates: [] };
    }
    if (from) {
      const own = `${from}#${name}`;
      return map.has(own)
        ? { ok: true, ref: own }
        : { ok: false, reason: "unknown", candidates: [] };
    }
    const matches = [...map.values()].filter(
      (entry) => (keyProp === "id" ? entry.id : entry.name) === name,
    );
    if (matches.length === 1) return { ok: true, ref: matches[0]!.ref };
    if (matches.length > 1)
      return {
        ok: false,
        reason: "ambiguous",
        candidates: matches.map((m) => m.ref),
      };
    return { ok: false, reason: "unknown", candidates: [] };
  };

  return {
    packages,
    problems: [],
    ...(startRefs.length === 1 ? { start: startRefs[0] } : {}),
    items,
    abilities,
    guards,
    turnEnds,
    resolve: (name, from) => resolveInMap(items, "id", name, from),
    resolveAbility: (name, from) => resolveInMap(abilities, "name", name, from),
    about: (ref) => aboutIndex.get(ref) ?? [],
  };
}

/** Shorthand for a scripted keeper reply calling `record`. */
export function keep(
  summary: string,
  extra: {
    readonly changes?: readonly Record<string, unknown>[];
    readonly characters?: readonly Record<string, unknown>[];
    readonly happened?: readonly string[];
  } = {},
): ScriptedReply {
  return {
    toolCalls: [
      {
        name: "record",
        input: {
          summary,
          changes: extra.changes ?? [],
          characters: extra.characters ?? [],
          happened: extra.happened ?? [],
        },
      },
    ],
  };
}
