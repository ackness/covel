/** Small fixture builders backed by the real buildLibrary from src/items/. */
import { buildLibrary, readFields } from "../src/items/index.js";
import type { ScriptedReply } from "../src/testing.js";
import type {
  CharacterItem,
  Item,
  Json,
  Library,
  LoadedPackage,
  LockEffectEntry,
  NoteItem,
  PackageCode,
  PackageInfo,
  PlaceItem,
  PlaybookItem,
  RuntimeItem,
  StateItem,
  ThingItem,
  TriggerAction,
  TriggerItem,
  ValueSpec,
} from "../src/types.js";

export interface TestPackageInput {
  readonly kind?: PackageInfo["kind"];
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly language?: string;
  readonly start?: string;
  readonly needs?: readonly string[];
  readonly suggests?: readonly string[];
  readonly items?: readonly Item[];
  readonly effects?: readonly LockEffectEntry[];
  readonly code?: PackageCode;
}

export const makeNote = (
  pkg: string,
  id: string,
  opts: Partial<Omit<NoteItem, "type" | "ref" | "package" | "id">> = {},
): NoteItem => ({
  type: "note",
  ref: `${pkg}#${id}`,
  package: pkg,
  id,
  name: opts.name ?? id,
  text: opts.text ?? "",
  secret: opts.secret ?? false,
  about: opts.about,
  keys: opts.keys ?? [],
  data: opts.data ?? {},
  always: opts.always ?? false,
});

export const makeChar = (
  pkg: string,
  id: string,
  opts: Partial<Omit<CharacterItem, "type" | "ref" | "package" | "id">> = {},
): CharacterItem => ({
  type: "character",
  ref: `${pkg}#${id}`,
  package: pkg,
  id,
  name: opts.name ?? id,
  text: opts.text ?? "",
  secret: opts.secret ?? false,
  about: opts.about,
  keys: opts.keys ?? [],
  data: opts.data ?? {},
  playable: opts.playable ?? false,
  ...(opts.at !== undefined ? { at: opts.at } : {}),
});

export const makePlace = (
  pkg: string,
  id: string,
  opts: Partial<Omit<PlaceItem, "type" | "ref" | "package" | "id">> = {},
): PlaceItem => ({
  type: "place",
  ref: `${pkg}#${id}`,
  package: pkg,
  id,
  name: opts.name ?? id,
  text: opts.text ?? "",
  secret: opts.secret ?? false,
  about: opts.about,
  keys: opts.keys ?? [],
  data: opts.data ?? {},
});

export const makeThing = (
  pkg: string,
  id: string,
  opts: Partial<Omit<ThingItem, "type" | "ref" | "package" | "id">> = {},
): ThingItem => ({
  type: "thing",
  ref: `${pkg}#${id}`,
  package: pkg,
  id,
  name: opts.name ?? id,
  text: opts.text ?? "",
  secret: opts.secret ?? false,
  about: opts.about,
  keys: opts.keys ?? [],
  data: opts.data ?? {},
  stock: opts.stock ?? {},
  byOwner: opts.byOwner ?? false,
});

export const makeState = (
  pkg: string,
  id: string,
  spec: ValueSpec,
  initial: Json,
  opts: Partial<
    Omit<StateItem, "type" | "ref" | "package" | "id" | "spec" | "initial">
  > = {},
): StateItem => ({
  type: "state",
  ref: `${pkg}#${id}`,
  package: pkg,
  id,
  name: opts.name ?? id,
  text: opts.text ?? "",
  secret: opts.secret ?? false,
  about: opts.about,
  keys: opts.keys ?? [],
  data: opts.data ?? {},
  spec,
  initial,
  each: opts.each,
  rule: opts.rule,
  byOwner: opts.byOwner ?? false,
});

export const makePlaybook = (
  pkg: string,
  id: string,
  summary: string,
  text: string,
  opts: Partial<
    Omit<PlaybookItem, "type" | "ref" | "package" | "id" | "summary" | "text">
  > = {},
): PlaybookItem => ({
  type: "playbook",
  ref: `${pkg}#${id}`,
  package: pkg,
  id,
  name: opts.name ?? id,
  summary,
  text,
  secret: opts.secret ?? false,
  about: opts.about,
  keys: opts.keys ?? [],
  data: opts.data ?? {},
});

export const makeTrigger = (
  pkg: string,
  id: string,
  opts: Partial<Omit<TriggerItem, "type" | "ref" | "package" | "id">> & {
    readonly do?: readonly TriggerAction[];
  } = {},
): TriggerItem => ({
  type: "trigger",
  ref: `${pkg}#${id}`,
  package: pkg,
  id,
  name: opts.name ?? id,
  text: opts.text ?? "",
  secret: opts.secret ?? false,
  about: opts.about,
  keys: opts.keys ?? [],
  data: opts.data ?? {},
  ...(opts.when !== undefined ? { when: opts.when } : {}),
  ...(opts.event !== undefined ? { event: opts.event } : {}),
  ...(opts.repeat !== undefined ? { repeat: opts.repeat } : {}),
  ...(opts.chance !== undefined ? { chance: opts.chance } : {}),
  outcomes:
    opts.outcomes ?? (opts.forbid !== undefined ? [] : [{ do: opts.do ?? [] }]),
  ...(opts.forbid !== undefined ? { forbid: opts.forbid } : {}),
});

export const makeRuntime = (
  pkg: string,
  id: string,
  opts: {
    readonly at?: RuntimeItem["at"];
    readonly when?: RuntimeItem["when"];
    readonly description?: string;
    readonly on?: string;
    readonly fn?: string;
    readonly agent?: string;
    readonly input?: Readonly<Record<string, Json>>;
    readonly read?: readonly string[];
    readonly writes?: readonly string[];
    readonly creates?: readonly string[];
    readonly asks?: number;
    readonly tools?: readonly string[];
    readonly output?: Readonly<Record<string, Json>>;
  } = {},
): RuntimeItem => {
  const at = opts.at ?? "call";
  const parsed = opts.input ? readFields(opts.input) : undefined;
  if (parsed && !parsed.ok) throw new Error(parsed.reason);
  const parsedOut = opts.output ? readFields(opts.output) : undefined;
  if (parsedOut && !parsedOut.ok) throw new Error(parsedOut.reason);
  return {
    type: "runtime",
    ref: `${pkg}#${id}`,
    package: pkg,
    id,
    name: id,
    text: "",
    secret: false,
    keys: [],
    data: {},
    at,
    ...(opts.description !== undefined
      ? { description: opts.description }
      : at === "call"
        ? { description: `Run ${id}.` }
        : {}),
    ...(opts.on !== undefined ? { on: opts.on } : {}),
    ...(opts.when !== undefined ? { when: opts.when } : {}),
    ...(opts.agent !== undefined
      ? { agent: opts.agent }
      : { fn: opts.fn ?? id }),
    input: parsed?.fields ?? {},
    read: opts.read ?? [],
    writes: opts.writes ?? [],
    creates: opts.creates ?? [],
    ...(opts.asks !== undefined ? { asks: opts.asks } : {}),
    tools: opts.tools ?? [],
    ...(parsedOut !== undefined ? { output: parsedOut.fields } : {}),
  };
};

export function makeTestPackages(packagesInput: readonly TestPackageInput[]): {
  readonly packages: LoadedPackage[];
  readonly code: Map<string, PackageCode>;
} {
  const code = new Map<string, PackageCode>();
  const packages: LoadedPackage[] = packagesInput.map((input) => {
    const kind = input.kind ?? (input.start !== undefined ? "world" : "plugin");
    if (input.code) code.set(input.id, input.code);
    return {
      info: {
        kind,
        id: input.id,
        name: input.name ?? input.id,
        version: input.version ?? "0.0.0",
        description: input.description,
        language: input.language,
        start: input.start,
        needs: input.needs ?? [],
        suggests: input.suggests ?? [],
      },
      items: input.items ?? [],
      rules: [],
      effects: input.effects ?? [],
      hasCode: input.code !== undefined,
      problems: [],
    };
  });
  return { packages, code };
}

export function buildTestLibrary(
  packagesInput: readonly TestPackageInput[],
): Library {
  const { packages, code } = makeTestPackages(packagesInput);
  return buildLibrary(packages, { code });
}

/** Shorthand for a scripted keeper reply calling `record`. */
export const keep = (
  summary: string,
  extra: {
    readonly changes?: readonly Record<string, unknown>[];
    readonly characters?: readonly Record<string, unknown>[];
    readonly gives?: readonly Record<string, unknown>[];
    readonly exchanges?: readonly Record<string, unknown>[];
    readonly moves?: readonly Record<string, unknown>[];
  } = {},
): ScriptedReply => ({
  toolCalls: [
    {
      name: "record",
      input: {
        summary,
        changes: extra.changes ?? [],
        characters: extra.characters ?? [],
        ...(extra.gives ? { gives: extra.gives } : {}),
        ...(extra.exchanges ? { exchanges: extra.exchanges } : {}),
        ...(extra.moves ? { moves: extra.moves } : {}),
      },
    },
  ],
});
