/**
 * The contract between the parts of the core. Read SPEC.md first: it is what
 * authors see, and these types are its resolved form.
 */

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };

// ---------------------------------------------------------------- packages

/** Text files of one package by "/"-separated relative path. */
export type PackageFiles = ReadonlyMap<string, string>;

export interface Problem {
  /** error: the item (or package) is left out. notice: it works, but look. */
  readonly level: "error" | "notice";
  /** One sentence for the author, naming the wrong value. */
  readonly message: string;
  /** What to do, when that is known, e.g. a near-miss name. */
  readonly hint?: string;
  readonly package?: string;
  readonly file?: string;
  readonly line?: number;
  readonly item?: string;
  readonly field?: string;
}

/** Where something was written, to point authors at it. */
export interface Source {
  readonly file: string;
  readonly line?: number;
  /** Line of each field by dotted path: "when", "fields.hp", "do[0].set". */
  readonly fields?: Readonly<Record<string, number>>;
}

export interface PackageInfo {
  /** What the package may contain and touch follows from this. */
  readonly kind: "world" | "plugin";
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly language?: string;
  /** Item ID of the opening. Only a world has one. */
  readonly start?: string;
  /** Always empty for a world. */
  readonly needs: readonly string[];
  readonly suggests: readonly string[];
  readonly source?: Source;
}

export interface LoadedPackage {
  /** Absent when package.yaml cannot be used; then there are only problems. */
  readonly info?: PackageInfo;
  /** Items as written, not yet matched against other packages. */
  readonly items: readonly Item[];
  readonly hasCode: boolean;
  readonly problems: readonly Problem[];
}

// ------------------------------------------------------------------- items

export type ValueSpec =
  | { readonly kind: "number"; readonly min?: number; readonly max?: number }
  | { readonly kind: "text"; readonly options?: readonly string[] }
  | { readonly kind: "flag" }
  | { readonly kind: "list"; readonly max?: number }
  | { readonly kind: "record"; readonly fields?: FieldSpecs };

export interface FieldSpec {
  readonly spec: ValueSpec;
  readonly optional: boolean;
}
export type FieldSpecs = Readonly<Record<string, FieldSpec>>;

interface ItemBase {
  /** Full name, "package#id". Unique in a game. */
  readonly ref: string;
  /** Package ID, or SESSION for what was created during play. */
  readonly package: string;
  readonly id: string;
  readonly name: string;
  readonly text: string;
  readonly secret: boolean;
  readonly about?: string;
  readonly keys: readonly string[];
  /** Fields the kernel gives no meaning to, as written. */
  readonly data: Readonly<Record<string, Json>>;
  readonly source?: Source;
}

export interface NoteItem extends ItemBase {
  readonly type: "note";
  readonly always: boolean;
}
export interface CharacterItem extends ItemBase {
  readonly type: "character";
  readonly playable: boolean;
  /** Where they are at the start: ref of a place, once the library resolved it. */
  readonly at?: string;
}
export interface PlaceItem extends ItemBase {
  readonly type: "place";
}
export interface ThingItem extends ItemBase {
  readonly type: "thing";
  /** How many each holder has at the start, by Holder once resolved. */
  readonly stock: Readonly<Record<string, number>>;
  /** Only triggers of its own package hand it over. */
  readonly byOwner: boolean;
}
export interface StateItem extends ItemBase {
  readonly type: "state";
  readonly spec: ValueSpec;
  /** null: starts empty. */
  readonly initial: Json;
  readonly each?: "character";
  readonly rule?: string;
  /** Only code and triggers of its own package change it. */
  readonly byOwner: boolean;
}
export interface PlaybookItem extends ItemBase {
  readonly type: "playbook";
  readonly summary: string;
}
export interface TriggerItem extends ItemBase {
  readonly type: "trigger";
  readonly when: Condition | string;
  readonly once: boolean;
  readonly do: readonly TriggerAction[];
}
export interface TypeItem extends ItemBase {
  readonly type: "type";
  readonly fields: FieldSpecs;
}
export interface ViewItem extends ItemBase {
  readonly type: "view";
}
/** Any other type, defined by a package or by nobody. */
export interface OtherItem extends ItemBase {
  readonly type: "other";
  /** The type as written. */
  readonly typeName: string;
  /** Ref of the defining item when the item fits it. Set by the library. */
  readonly definedBy?: string;
}

export type Item =
  | NoteItem
  | CharacterItem
  | PlaceItem
  | ThingItem
  | StateItem
  | PlaybookItem
  | TriggerItem
  | TypeItem
  | ViewItem
  | OtherItem;

export interface Comparison {
  readonly is?: Json;
  readonly not?: Json;
  readonly min?: number;
  readonly max?: number;
  readonly in?: readonly Json[];
  /** A list holds this value, or a record has this key. */
  readonly has?: Json;
}
export type Condition =
  | { readonly all: readonly Condition[] }
  | { readonly any: readonly Condition[] }
  | { readonly not: Condition }
  /** state is a full ref after resolution, e.g. "mist-harbor#trust[*]"; "turn" is the turn number. */
  | {
      readonly state: string;
      readonly test: Comparison;
      /** Field it was written in, until the library has resolved it. */
      readonly at?: string;
    };

export type TriggerAction = {
  /** Field it was written in, until the library has resolved it. */
  readonly at?: string;
} & (
  | { readonly kind: "set"; readonly state: string; readonly value: Json }
  | { readonly kind: "add"; readonly state: string; readonly value: number }
  | ({ readonly kind: "give" } & Give)
  | { readonly kind: "tell"; readonly text: string }
  | {
      readonly kind: "call";
      readonly ability: string;
      readonly input: Readonly<Record<string, Json>>;
    }
);

// ------------------------------------------------------------------ things

/**
 * Who or what has things: PLAYER, or the full ref of a character or a place.
 * The character that the player plays is always written as PLAYER; with several
 * players that is the first of them.
 */
export type Holder = string;
/** The player, with or without a character of their own. */
export const PLAYER = "player";
/** In a Give: made from nothing, or used up. In a move: at no known place. */
export const NONE = "none";

export interface Give {
  /** Full ref of the thing. */
  readonly thing: string;
  /** A Holder or NONE. Never NONE on both ends. */
  readonly from: string;
  readonly to: string;
  /** A whole number of at least 1. */
  readonly count: number;
}

// -------------------------------------------------------------------- code

export interface AbilityContext {
  readonly turn: number;
  readonly signal: AbortSignal;
  /** A whole number from 1 to sides. The only source of chance. */
  random(sides: number): number;
  /**
   * Everything read here is a copy. Secrets of other packages do not exist for
   * an ability: get and item give undefined, items leaves them out, and change
   * answers as for an unknown name. The context stops working when run ends.
   */
  /**
   * Current value, including changes of this turn. In "hp[mara]", and for item,
   * the name can be one that an agent gave: an ID or a display name of any
   * package, when it means one item only.
   */
  get(state: string): Json | undefined;
  /** Rejects with the reason when the change is not allowed. */
  change(change: ChangeRequest): Promise<Json>;
  item(ref: string): Item | undefined;
  items(type: string): readonly Item[];
  /** Asks a model once. With fields the answer is a checked record. */
  ask(prompt: string): Promise<string>;
  ask(
    prompt: string,
    fields: Readonly<Record<string, Json>>,
  ): Promise<Readonly<Record<string, Json>>>;
}

/** An ability as its author writes it. */
export interface AbilityCode {
  readonly description: string;
  /** Field shorthand, as in SPEC.md. */
  readonly input?: Readonly<Record<string, Json>>;
  run(
    input: Readonly<Record<string, Json>>,
    ctx: AbilityContext,
  ): Json | undefined | Promise<Json | undefined>;
}

/**
 * What a package guard sees for a change to one of its states. `why` is
 * omitted; `key` is also omitted when the character is hidden from the guard's
 * package.
 */
export type GuardedChange = Omit<AppliedChange, "why">;

export interface PackageCode {
  readonly abilities?: Readonly<Record<string, AbilityCode>>;
  onTurnEnd?(ctx: AbilityContext): void | Promise<void>;
  /** A string is the reason to refuse a change of one of its own states. */
  guard?(change: GuardedChange): string | undefined;
}

export interface Ability {
  /** "package#name" */
  readonly ref: string;
  readonly package: string;
  readonly name: string;
  readonly description: string;
  readonly input: FieldSpecs;
  readonly run: AbilityCode["run"];
}

// ----------------------------------------------------------------- library

export type Resolution =
  | { readonly ok: true; readonly ref: string }
  /** candidates: full refs that match (several), or near misses (none matched). */
  | {
      readonly ok: false;
      readonly reason: "unknown" | "ambiguous";
      readonly candidates: readonly string[];
    };

/**
 * Everything the active packages of a game contain. Immutable.
 *
 * Two functions derive one from another, and all lookups work on the result:
 * extendLibrary(library, items) adds what was created during play, and
 * restrictLibrary(library, sees) leaves out what somebody must not know, so
 * that hidden items are unknown items without any further check.
 */
export interface Library {
  readonly packages: readonly PackageInfo[];
  readonly problems: readonly Problem[];
  /** The opening, when exactly one active package has a start. */
  readonly start?: string;
  readonly items: ReadonlyMap<string, Item>;
  readonly abilities: ReadonlyMap<string, Ability>;
  readonly guards: ReadonlyMap<string, NonNullable<PackageCode["guard"]>>;
  readonly turnEnds: ReadonlyMap<string, NonNullable<PackageCode["onTurnEnd"]>>;
  /**
   * The item a name means, without key or path. A full ref means itself. A
   * bare ID means an item of package "from", for what authors write. Without
   * "from", for what agents say, it is the only item with that ID, else the
   * only one with that name, whatever its case.
   */
  resolve(name: string, from?: string): Resolution;
  resolveAbility(name: string, from?: string): Resolution;
  /** The items whose about names this ref. */
  about(ref: string): readonly Item[];
}

// ------------------------------------------------------------- state and log

/** Exactly one of set, add, push, remove. */
export interface ChangeRequest {
  /** A state, optionally with [character] and .path. */
  readonly state: string;
  readonly set?: Json;
  readonly add?: number;
  readonly push?: Json;
  readonly remove?: Json;
  readonly why: string;
}

export type Actor =
  | { readonly kind: "host" | "keeper" | "player" | "setup" }
  /** ref: the trigger, the ability, or the package whose onTurnEnd runs. */
  | { readonly kind: "trigger" | "ability" | "turnEnd"; readonly ref: string };

export interface AppliedChange {
  /** Full ref of the state item. */
  readonly state: string;
  /** Full ref of the character, for a state with each: character. */
  readonly key?: string;
  readonly path: readonly string[];
  /** Whole value of the state (of that character) before and after. */
  readonly before: Json;
  readonly after: Json;
  /** Shown to players. */
  readonly why: string;
}

export interface PlayerAction {
  /** Full ref of the acting character. */
  readonly character?: string;
  readonly text: string;
}

export type LogEvent =
  | {
      readonly type: "change";
      readonly by: Actor;
      readonly change: AppliedChange;
    }
  /** One exchange. Checked by what everybody has after all of it. */
  | {
      readonly type: "give";
      readonly by: Actor;
      readonly gives: readonly Give[];
      /** Shown to players. */
      readonly why: string;
    }
  | {
      readonly type: "move";
      readonly by: Actor;
      /** PLAYER or the ref of a character. */
      readonly who: Holder;
      /** Ref of a place, or NONE. */
      readonly to: string;
    }
  /**
   * From here on this character is the player. Written before the host acts, in
   * the opening or in the first turn that names one.
   */
  | { readonly type: "player"; readonly character: string }
  /** An item created in play. Its package is SESSION. */
  | { readonly type: "create"; readonly by: Actor; readonly item: Item }
  | {
      readonly type: "call";
      readonly by: Actor;
      readonly ability: string;
      readonly input: Json;
      readonly output: Json;
    }
  | {
      readonly type: "trigger";
      readonly trigger: string;
      /** reset: the condition is false again, so it can fire again. */
      readonly status: "fired" | "reset";
    }
  /** The host must bring this into the turn after the one it was logged in. */
  | { readonly type: "tell"; readonly from: string; readonly text: string }
  /** The host's private notes. Replaces the earlier ones. */
  | { readonly type: "plan"; readonly text: string }
  | {
      readonly type: "story";
      readonly actions: readonly PlayerAction[];
      readonly text: string;
      readonly choices: readonly string[];
    }
  /**
   * The keeper has recorded the story of this turn, which can be an earlier
   * one than the entry's own turn when it catches up.
   */
  | { readonly type: "kept"; readonly turn: number; readonly summary: string }
  /** Ends the second append of a turn, whether or not the keeper succeeded. */
  | { readonly type: "settled" };

export interface LogEntry {
  /** 1, 2, 3 … without gaps. */
  readonly seq: number;
  readonly turn: number;
  readonly event: LogEvent;
}

/**
 * Both writes are atomic, give the new revision, and reject with a
 * StaleGameError when the game is no longer at the given revision. A revision
 * is never used twice, also not after truncate. An unknown game is empty.
 */
export interface GameStore {
  read(game: string): Promise<{
    readonly revision: string;
    readonly entries: readonly LogEntry[];
  }>;
  append(
    game: string,
    revision: string,
    entries: readonly LogEntry[],
  ): Promise<string>;
  /** Drops every entry after this seq. */
  truncate(game: string, revision: string, seq: number): Promise<string>;
}

export class StaleGameError extends Error {
  override readonly name = "StaleGameError";
  constructor() {
    super("This game was changed elsewhere. Open it again to go on.");
  }
}

// ------------------------------------------------------------------- models

export interface ModelTool {
  /** Matches /^[a-zA-Z0-9_-]{1,64}$/ */
  readonly name: string;
  readonly description: string;
  /** JSON Schema of an object. */
  readonly input: Readonly<Record<string, Json>>;
}
export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}
export type ModelMessage =
  | { readonly role: "system" | "user"; readonly text: string }
  | {
      readonly role: "assistant";
      readonly text: string;
      readonly toolCalls: readonly ModelToolCall[];
      /** Provider data that must go back unchanged. */
      readonly continuation?: unknown;
    }
  | { readonly role: "tool"; readonly callId: string; readonly text: string };

export interface ModelRequest {
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ModelTool[];
  readonly toolChoice: "auto" | "none" | { readonly tool: string };
  readonly signal: AbortSignal;
}
export interface ModelReply {
  readonly text: string;
  readonly toolCalls: readonly ModelToolCall[];
  readonly continuation?: unknown;
  readonly usage?: {
    readonly input: number;
    readonly cachedInput?: number;
    readonly output: number;
  };
}
/** The only way the core reaches a model. */
export type Model = (request: ModelRequest) => Promise<ModelReply>;

/** Package ID of what is created during play. No package may use it. */
export const SESSION = "session";
