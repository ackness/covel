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

export type RuleStatus = "untranslated" | "pending" | "confirmed" | "missing";

export type RuleItem = TriggerItem | StateItem;

export interface LoadedRule {
  readonly sentence: string;
  readonly file: string;
  readonly line: number;
  readonly secret: boolean;
  readonly status: RuleStatus;
  /** Translated trigger/state items for pending and confirmed rules. */
  readonly items: readonly RuleItem[];
  /** Why this sentence could not be translated, when status is "missing". */
  readonly missing?: string;
}

export interface LockRuleEntry {
  readonly sentence: string;
  readonly confirmed?: boolean;
  readonly items?: readonly Readonly<Record<string, Json>>[];
  readonly missing?: string;
}

/** What the sentence in an effect field became. Found by all three of item, field and sentence. */
export interface LockEffectEntry {
  /** ID of an item of this package. */
  readonly item: string;
  readonly field: string;
  readonly sentence: string;
  /**
   * The field with the events it waits for. Its author confirmed that too, so
   * another plugin whose type has no such field does not set it free.
   */
  readonly after?: string;
  readonly confirmed?: boolean;
  /** `when`, `repeat` and `do`, as in Effect. */
  readonly effect?: Readonly<Record<string, Json>>;
  readonly missing?: string;
}

export interface RuleLock {
  readonly rules: readonly LockRuleEntry[];
  readonly effects: readonly LockEffectEntry[];
}

/** One mid-game addition owned by `MINE` (created during play, see step 5 section 4). */
export interface Addition {
  readonly n: number;
  readonly note: string;
  readonly items: readonly Readonly<Record<string, Json>>[];
  readonly lock: RuleLock;
}

export interface LoadedPackage {
  /** Absent when package.yaml cannot be used; then there are only problems. */
  readonly info?: PackageInfo;
  /** Items as written (plus confirmed rule items), not yet matched against other packages. */
  readonly items: readonly Item[];
  /** Plain-sentence rules from type: rule files and entries. */
  readonly rules: readonly LoadedRule[];
  /**
   * From the lock, as written there. Which fields hold effects is only known
   * next to the package that defines the type, so the library matches them.
   */
  readonly effects: readonly LockEffectEntry[];
  readonly hasCode: boolean;
  readonly problems: readonly Problem[];
  /** A plugin file that mentions a secret or a check has errors: the plugin stays inactive until that is fixed. */
  readonly broken?: "secret" | "check";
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
  /**
   * Only in a `type`: the kernel acts on the sentences in this field. `spec`
   * says how they are written: as text, or for steps as a list.
   */
  readonly means?: "event" | "effect";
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
  /** How this character thinks and speaks when played by their own agent. */
  readonly acts?: string;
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
/**
 * Has `when`, `event` or both, and either outcomes or `forbid`. One with `each`
 * has neither `when` nor `event`: it follows the last event of an item.
 */
export interface TriggerItem extends ItemBase {
  readonly type: "trigger";
  /** Acts for every item of this type once its events have all happened. */
  readonly each?: {
    /** Ref of the type, once the library resolved it. */
    readonly type: string;
    /** Its field with the events. */
    readonly event: string;
  };
  /** Not written by anybody: the library makes one of each event in an item. */
  readonly step?: Step;
  /** Full ref of a world's public ordinary trigger that this plugin trigger replaces. */
  readonly replaces?: string;
  /**
   * Package whose permissions evaluate `when` (the world when a replacement
   * inherits `when` from the original trigger; absent means `this.package`).
   */
  readonly whenPackage?: string;
  /**
   * Package that authored `event` (the world when a replacement inherits
   * `event` from the original trigger; absent means `this.package`).
   */
  readonly eventPackage?: string;
  /** Checked by code. Next to an event: it must hold for the event to count. */
  readonly when?: Condition;
  /** What must have happened, in a sentence. An agent or a judge answers it. */
  readonly event?: string;
  /**
   * Absent: each time `when` becomes true, or each time the event happens.
   * every-turn: at the end of every turn in which `when` holds.
   * once: until it has taken effect one time in this game.
   */
  readonly repeat?: "every-turn" | "once";
  /** Above 0 and below 1. Drawn by the kernel. Absent: always. */
  readonly chance?: number;
  /** One without `if`, or two to six with it. At most one takes effect. */
  readonly outcomes: readonly Outcome[];
  /** While `when` holds, the host is told not to let this happen. */
  readonly forbid?: string;
}
/**
 * Where an event of an item comes from. Its trigger is called after the field,
 * "harbor#lens.steps.2", or "harbor#lens.goal.1" when the field holds one
 * sentence. It has `repeat: once` and does nothing itself.
 */
export interface Step {
  /** Ref of the item. */
  readonly item: string;
  /** From 1 to `count`. Each waits for the one before it. */
  readonly index: number;
  readonly count: number;
  /** Ref of the one before it. */
  readonly after?: string;
}
export interface Outcome {
  /** Which way the event went, in a few words. */
  readonly if?: string;
  /** Takes effect as a whole or not at all. */
  readonly do: readonly TriggerAction[];
}
export interface TypeItem extends ItemBase {
  readonly type: "type";
  readonly fields: FieldSpecs;
}
export type ViewButton = { readonly text: string } & (
  | {
      /** The effect field it sets off. */
      readonly apply: string;
      readonly run?: undefined;
    }
  | {
      /** Resolved full ref of an `at: player` runtime of this package. */
      readonly run: string;
      readonly apply?: undefined;
    }
);

export interface ViewItem extends ItemBase {
  readonly type: "view";
  /** Ref of a type or an own public list state, once the library resolved it. */
  readonly list: string;
  /** "name", "text" and fields of the type, or element fields for a list state. */
  readonly show: readonly string[];
  readonly button?: ViewButton;
}
export type RuntimeAt = "call" | "player" | "after" | "check";

export const READ_KINDS = [
  "character",
  "place",
  "thing",
  "note",
  "state",
  "story",
] as const;
export type ReadKind = (typeof READ_KINDS)[number];

export interface RuntimeRead {
  readonly kinds: readonly ReadKind[];
  /** Resolved full refs of `type` items (own or `needs`). */
  readonly types: readonly string[];
  /** Resolved full refs of individual items/states (own or `needs`). */
  readonly refs: readonly string[];
}

export interface RuntimeWrites {
  /** Resolved full refs of own package states this runtime may change. */
  readonly states: readonly string[];
  /** True when `writes` includes "thing" (allowed to transfer items). */
  readonly thing: boolean;
  /** Resolved full refs of `type` items (own or `needs`) whose effects this runtime may apply. */
  readonly types: readonly string[];
}

export const CREATE_KINDS = ["character", "place", "thing", "note"] as const;
export type CreateKind = (typeof CREATE_KINDS)[number];

export interface RuntimeCreates {
  readonly kinds: readonly CreateKind[];
  /** Resolved full refs of `type` items (own or `needs`) this runtime may create. */
  readonly types: readonly string[];
}

export interface RuntimeItem extends ItemBase {
  readonly type: "runtime";
  readonly at: RuntimeAt;
  /** Only for `at: after`. Resolved in the package's trigger scope. */
  readonly when?: Condition;
  readonly description?: string;
  /** Only for `at: check`: "give" or a state ref (resolved by buildLibrary). */
  readonly on?: string;
  /** Named export in `code/index.js` (mutually exclusive with `agent`). */
  readonly fn?: string;
  /** Author prompt for an agent runtime (mutually exclusive with `fn`). */
  readonly agent?: string;
  /** Only for `at: call`. */
  readonly input: FieldSpecs;
  /** Raw `read` entries as authored. */
  readonly read: readonly string[];
  /** Raw `writes` entries as authored. */
  readonly writes: readonly string[];
  /** Raw `creates` entries as authored. */
  readonly creates: readonly string[];
  /** Max `ctx.ask` judge queries per turn for this runtime (function `call`/`after` only). */
  readonly asks?: number;
  /** Raw `tools` entries as authored (agent `call`/`after` only: own `call` function IDs). */
  readonly tools: readonly string[];
  /** Declared structured output fields (agent `call`/`after` only). */
  readonly output?: FieldSpecs;
}
/** Any other type, defined by a package or by nobody. */
export interface OtherItem extends ItemBase {
  readonly type: "other";
  /** The type as written. */
  readonly typeName: string;
  /** Ref of the defining item when the item fits it. Set by the library. */
  readonly definedBy?: string;
  /**
   * What its confirmed effect sentences do, by field. Set by the library. A
   * filled-in field without an entry here is not in force.
   */
  readonly effects?: Readonly<Record<string, Effect>>;
  /**
   * Only on an entry that code made in play: what its table asked of each field
   * then, and the language its effects are told in.
   */
  readonly made?: {
    readonly means: Readonly<Record<string, string>>;
    readonly language: "zh" | "en";
  };
}

/**
 * Acts for the package of its item, whoever sets it off. In the log it is called
 * after its field, "harbor#lens.reward".
 */
export interface Effect {
  /** Must hold at the moment it takes effect. */
  readonly when?: Condition;
  readonly repeat: "once" | "many";
  readonly do: readonly TriggerAction[];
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
  | RuntimeItem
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
      readonly field?: string;
    }
  /** How many of a thing somebody has. */
  | {
      readonly has: {
        readonly who: Holder;
        readonly thing: string;
        /** 1 when neither min nor max is written. */
        readonly min?: number;
        readonly max?: number;
      };
      readonly field?: string;
    }
  /** Where the player or a character is. False while that is unknown. */
  | {
      readonly at: { readonly who: Holder; readonly place: string };
      readonly field?: string;
    };

export type TriggerAction = {
  /** Field it was written in, until the library has resolved it. */
  readonly field?: string;
} & (
  | { readonly kind: "set"; readonly state: string; readonly value: Json }
  | { readonly kind: "add"; readonly state: string; readonly value: number }
  | ({ readonly kind: "give" } & Give)
  | { readonly kind: "tell"; readonly text: string; readonly to?: string }
  /** Makes a secret item of the trigger's own package public for good. */
  | { readonly kind: "reveal"; readonly item: string }
  /** The game reaches an ending. It has one at most, and can go on after it. */
  | { readonly kind: "end"; readonly text: string }
  /** For the player, not for the host. "{name}" is the item's name, with `each`. */
  | { readonly kind: "notice"; readonly text: string }
  /** Only with `each`: the effect in this field of the item. */
  | { readonly kind: "apply"; readonly effect: string }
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

/** An item as package code sees it: YAML-shaped copy with author fields at the top level. */
export type CodeItem = Readonly<Record<string, Json>> & {
  readonly ref: string;
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly text: string;
  readonly secret?: true;
};

/** A held thing as package code and `on: give` checks see it: `CodeItem` plus `count`. */
export type HeldCodeItem = CodeItem & { readonly count: number };

export interface GiveRequestEntry {
  readonly thing: string;
  readonly from: string;
  readonly to: string;
  readonly count?: number;
}

export interface RuntimeStory {
  readonly turn: number;
  readonly actions: readonly PlayerAction[];
  readonly text: string;
  readonly earlier: readonly {
    readonly turn: number;
    readonly summary: string;
  }[];
  /** What the players do this turn, for a `call` while the host prepares the story; empty after it. */
  readonly now: readonly PlayerAction[];
}

export interface AskRequest {
  readonly question: string;
  readonly about: string;
  /** 2 to 20 choices (mutually exclusive with `scale`). */
  readonly options?: readonly string[];
  /** Inclusive integer range `[min, max]` with 2 to 20 integers (mutually exclusive with `options`). */
  readonly scale?: readonly [number, number];
}

export interface RuntimeContext {
  readonly turn: number;
  readonly signal: AbortSignal;
  /** A whole number from 1 to sides. The only source of chance. */
  random(sides: number): number;
  /**
   * Everything read here is a copy. Undeclared reads throw naming the field to
   * add; declared but hidden/absent targets return undefined without leaking
   * existence. The context stops working when the runtime finishes.
   */
  get(state: string): Json | undefined;
  /** Changes a declared state of this package; returns the whole new value, or throws on refusal. */
  change(change: ChangeRequest): Json;
  item(ref: string): CodeItem | undefined;
  items(type: string): readonly CodeItem[];
  /** Visible things currently held by `who` (copies, with `count`). Requires "thing" in read. */
  held(who: string): readonly HeldCodeItem[];
  /**
   * Transfers one atomic batch of things; requires "thing" in writes.
   * Returns undefined on success, or a refusal reason string (redacted when secrets are involved).
   */
  give(gives: readonly GiveRequestEntry[], why: string): string | undefined;
  /**
   * Runs a confirmed effect field of an item belonging to a declared type in writes,
   * using the item's authoring package permissions. Returns undefined on success or a
   * secret-safe refusal reason string.
   */
  apply(item: string, field: string): string | undefined;
  /**
   * Creates one session item of a kind or type declared in `creates` and returns its ref.
   * Throws on undeclared kind/type, invalid fields, duplicate ID, or refused stock check.
   */
  create(item: Readonly<Record<string, Json>>): string;
  /**
   * Asks the judge model one closed question strictly about `about`. Requires `asks` on the runtime.
   * Returns the selected answer, or `null` when unsure, refused, invalid, errored, or over limit.
   */
  ask(request: AskRequest): Promise<boolean | string | number | null>;
  /** Most recently written story and earlier summaries; requires "story" in read. */
  readonly story: RuntimeStory | undefined;
}

/** One delivered step event in an `at: after` runtime's `{ events }` input. */
export interface AfterEvent {
  readonly item: CodeItem;
  /** Steps remaining after this one (0 when the last step finished). */
  readonly left: number;
}

/**
 * What a `check` on a state sees before a change is committed. `why` is
 * omitted; `key` is also omitted when the character is hidden from the check's
 * package.
 */
export type GuardedChange = Omit<AppliedChange, "why">;

/**
 * What a `check` with `on: give` sees once per affected person before a
 * transfer batch is committed. `who` is omitted when the affected character is
 * secret; secret things are excluded from both `before` and `after`.
 */
export interface CheckedGive {
  readonly who?: Holder;
  readonly before: readonly HeldCodeItem[];
  readonly after: readonly HeldCodeItem[];
}

export type RuntimeFn = (
  input: Readonly<Record<string, Json>>,
  ctx: RuntimeContext,
) => Json | undefined | Promise<Json | undefined>;

export type StateCheckFn = (change: GuardedChange) => string | undefined;
export type GiveCheckFn = (give: CheckedGive) => string | undefined;

/** Named exports of a plugin's `code/index.js`. */
export type PackageCode = Readonly<Record<string, unknown>>;

export interface Runtime {
  /** "package#id" */
  readonly ref: string;
  readonly package: string;
  readonly id: string;
  readonly at: RuntimeAt;
  readonly when?: Condition;
  readonly description?: string;
  /** "give" or resolved full state ref, for `at: check`. */
  readonly on?: string;
  readonly input: FieldSpecs;
  readonly reads: RuntimeRead;
  readonly writes: RuntimeWrites;
  readonly creates: RuntimeCreates;
  readonly asks?: number;
  /** Bound JS function when code was loaded (absent in "unchecked" mode and for agents). */
  readonly fn?: RuntimeFn | StateCheckFn | GiveCheckFn;
  /** Author prompt when this runtime is an agent (absent for function runtimes). */
  readonly agent?: string;
  /** Resolved full refs of own `at: call` function runtimes usable as tools (for agents). */
  readonly tools: readonly string[];
  /** Declared structured output fields (for agents; absent means free-text reply). */
  readonly output?: FieldSpecs;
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
  /**
   * Every trigger by its ref, in the order of refs, together with the steps of
   * items that fit a type. Steps are not in `items`: nobody can name or find them.
   */
  readonly triggers: ReadonlyMap<string, TriggerItem>;
  readonly runtimes: ReadonlyMap<string, Runtime>;
  /**
   * `eachTriggerRef(triggerRef, itemRef)` keys whose foreign `each`+`apply`
   * execution has not yet been consented to and must be skipped by `eachTriggersFor`.
   */
  readonly unagreedEachRuns?: ReadonlySet<string>;
  /**
   * The item a name means, without key or path. A full ref means itself. A
   * bare ID means an item of package "from", for what authors write. Without
   * "from", for what agents say, it is the only item with that ID, else the
   * only one with that name, whatever its case. Items share names, such as a
   * thing and the offer that sells it: `kinds` says which types can be meant.
   */
  resolve(
    name: string,
    from?: string,
    kinds?: readonly Item["type"][],
  ): Resolution;
  resolveRuntime(name: string, from?: string): Resolution;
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
  /** ref: the trigger or effect, or the runtime. */
  | { readonly kind: "trigger" | "runtime"; readonly ref: string };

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

export interface PlayerSpeech {
  readonly words: string;
  /** Optional target character ref/name from a UI speech input. */
  readonly to?: string;
}

export interface PlayerAction {
  /** Full ref of the acting character. */
  readonly character?: string;
  readonly text: string;
  /** Spoken lines from a UI speech box; when present (even empty), quotes in `text` are ignored. */
  readonly speech?: readonly PlayerSpeech[];
}

export interface StoryPackage {
  readonly id: string;
  /** Present when the package carried triggers, types, or code in that turn. */
  readonly rules?: true;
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
      readonly runtime: string;
      readonly input: Json;
      readonly output: Json;
    }
  /** Step trigger refs successfully delivered to an `at: after` runtime. */
  | {
      readonly type: "delivered";
      readonly runtime: string;
      readonly steps: readonly string[];
    }
  /** One `ctx.ask` judge query made by a runtime; probability is kept only in the log. */
  | {
      readonly type: "asked";
      readonly runtime: string;
      readonly question: string;
      readonly answer: boolean | string | number | null;
      readonly probability?: number;
    }
  /** What became of a trigger, or of an effect. Written before the effects it had. */
  | {
      readonly type: "trigger";
      /** For one with `each`: "quests#finish[harbor#lens]". */
      readonly trigger: string;
      readonly status: TriggerStatusName;
      /** Index into outcomes, when there are several. */
      readonly outcome?: number;
      /** Who said that the event happened. */
      readonly basis?: EventBasis;
      /** refused: why. */
      readonly reason?: string;
      /**
       * Package whose rule produced this entry when it differs from the ref's
       * own package (i.e. a replacement trigger).
       */
      readonly package?: string;
      /**
       * Present when a replacement condition trigger inherits the original
       * rule's `when` and therefore shares the original rule's `armed`/`held`
       * record instead of keeping a separate per-package one.
       */
      readonly shared?: true;
    }
  /** The host brings it into the next story written after it (or next turn when `nextTurn` is set). */
  | {
      readonly type: "tell";
      readonly from: string;
      readonly text: string;
      readonly nextTurn?: true;
    }
  /** What an `acts` character heard: spoken by `from`, or privately told by a rule when `from` is absent. */
  | {
      readonly type: "heard";
      readonly character: string;
      readonly text: string;
      readonly from?: string;
    }
  /** What an `acts` character replied in their own voice. */
  | {
      readonly type: "said";
      readonly character: string;
      readonly text: string;
    }
  | { readonly type: "reveal"; readonly by: Actor; readonly item: string }
  | { readonly type: "end"; readonly by: Actor; readonly text: string }
  /** Shown to the player. from: the trigger. */
  | { readonly type: "notice"; readonly from: string; readonly text: string }
  /** The host's private notes. Replaces the earlier ones. */
  | { readonly type: "plan"; readonly text: string }
  | {
      readonly type: "packages";
      /** Sorted active packages from here on, flagging rule-bearing ones for old-turn recovery. */
      readonly use: readonly StoryPackage[];
      /** Packages requiring consent -> SHA-256 keys of their agreed rule/effect items. */
      readonly agreed: Readonly<Record<string, readonly string[]>>;
      /** Target trigger ref -> chosen extension package ID. */
      readonly replacing: Readonly<Record<string, string>>;
      /** Newly appearing non-world characters, places and things. */
      readonly brought: readonly Item[];
      /** Mid-game additions for the reserved `mine` package. */
      readonly mine: readonly Addition[];
    }
  | {
      readonly type: "story";
      readonly actions: readonly PlayerAction[];
      readonly text: string;
      readonly choices: readonly string[];
    }
  /**
   * The keeper has recorded the story of this turn, which can be an earlier
   * one than the entry's own turn when it catches up. When rule-bearing
   * packages from that turn were missing at catch-up (or when that turn's
   * `settled` already recorded `without`), `without` lists them and this
   * catch-up recorded only a summary without adding further changes (earlier
   * rules that already ran before the packages left remain in the log).
   */
  | {
      readonly type: "kept";
      readonly turn: number;
      readonly summary: string;
      readonly without?: readonly string[];
    }
  /**
   * Ends the second append of a turn, whether or not the keeper succeeded.
   * When a turn settled while missing rule-bearing packages and without
   * writing `kept`, `without` records those missing packages so later
   * catch-up still records only a summary even if the packages return.
   */
  | { readonly type: "settled"; readonly without?: readonly string[] };

export type TriggerStatusName =
  /** An outcome took effect. */
  | "fired"
  /** The draw failed. */
  | "missed"
  /** Nothing of it took effect, because a part of it could not. */
  | "refused"
  /** It came after the story and waits for the next turn. Of an event, the host says first whether it happened. */
  | "held"
  /** The host says that it did not happen, or it can no longer take effect. */
  | "dropped"
  /** The judge could not tell. */
  | "unsure"
  /** `when` is false again, so it can become true again. */
  | "reset";

export type EventBasis =
  /**
   * because: what makes its sentence true, in the host's words.
   * turn: set only when confirming an event from an earlier turn's story.
   */
  | { readonly by: "host"; readonly because?: string; readonly turn?: number }
  | {
      readonly by: "judge";
      /** From a decision model. Not a chance of success in the game. */
      readonly probability?: number;
      /** From a language model: the paragraph of the story, from 1. */
      readonly paragraph?: number;
    }
  /** Of an effect: a button, a trigger with `each`, or a runtime calling `ctx.apply`. */
  | { readonly by: "player" }
  | { readonly by: "trigger"; readonly trigger: string }
  | { readonly by: "runtime"; readonly runtime: string };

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
  /** `required`: at least one call, of whichever tool. */
  readonly toolChoice: "auto" | "none" | "required" | { readonly tool: string };
  readonly signal: AbortSignal;
  /**
   * Set when somebody is waiting to read the text. A model that can write piece
   * by piece calls it with all of the text so far, which starts over when it
   * has to try again. Others ignore it.
   */
  readonly onText?: (soFar: string) => void;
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
/**
 * What can be shown of a turn before it is over. Nothing of it is recorded yet,
 * and nothing will be when the turn fails.
 */
export type TurnProgress =
  /** A character with `acts` said this. */
  | {
      readonly type: "said";
      readonly character: string;
      readonly name: string;
      readonly text: string;
    }
  /** All of the story so far. Usually it grows; it may also start over. */
  | { readonly type: "story"; readonly text: string };

/** The only way the core reaches a model that writes. */
export type Model = (request: ModelRequest) => Promise<ModelReply>;

/** A model that answers closed questions about a text and writes nothing. */
export interface DecisionModel {
  decide(request: DecisionRequest): Promise<DecisionReply>;
  /** A probability from here on counts as yes. Absent: 0.8. */
  readonly threshold?: number;
}
export interface DecisionRequest {
  readonly state: Readonly<Record<string, string>>;
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly signal: AbortSignal;
}
export type DecisionQuestion =
  | { readonly kind: "boolean"; readonly text: string }
  | {
      readonly kind: "choice";
      readonly text: string;
      /** What each option means, by its name. */
      readonly options: Readonly<Record<string, string>>;
    };
export interface DecisionReply {
  /** A question it refused or left out has no entry. */
  readonly answers: Readonly<Record<string, DecisionAnswer | undefined>>;
  readonly usage?: ModelReply["usage"];
}
export type DecisionAnswer =
  | { readonly kind: "boolean"; readonly probability: number }
  | { readonly kind: "choice"; readonly choice: string };

/** Package ID of what is created during play. No package may use it. */
export const SESSION = "session";
/** Package ID of a game's own mid-game extension. No external package may use it. */
export const MINE = "mine";
