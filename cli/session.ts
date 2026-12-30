import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import {
  fail,
  pick,
  toFailure,
  type Failure,
  type Game,
  type Json,
  type PlayerMethod,
  type ReadableBlock,
  type Result,
  type Shown,
} from "#kernel";
import { applyGameplaySelection, conflictsWithCharacter, pluginSetConflict, shouldAutoEnablePersona } from "./gameplay.ts";
import { hasPlayerMeta, problem, type Packs } from "./packs.ts";
import { createProgram, freshId, loadWorld, programOptions, saidIn } from "./program.ts";
import type { NarrationPhase } from "./shared.ts";
import { printJson, sanitizeTerminalText, type RenderedView } from "./terminal.ts";

export {
  createStreamSanitizer,
  focusedActionViews,
  formatBlockForTerminal,
  formatFormBudget,
  hasActiveFocus,
  isFocusLockedPanel,
  listDisplayPacks,
  loadDisplayPack,
  orderViewsForTerminal,
  parseDisplayPack,
  pickableChoicesForTerminal,
  printJson,
  printTerminalViews,
  resolveBlockStyle,
  sanitizeTerminalText,
  writeSanitized,
  type DisplayPack,
  type DisplayRule,
  type DisplayStyle,
  type RenderedView,
} from "./terminal.ts";

export type { NarrationPhase };
export type Program = Awaited<ReturnType<typeof createProgram>>;

export type RenderedStep = {
  seq: number;
  parent: number | null;
  said?: string;
  shows: { plugin: string; block: ReadableBlock }[];
};

export type ScreenSnapshot = {
  v: 1;
  game: string;
  world: { id: string; title: string } | null;
  language: string;
  seen: number;
  steps: RenderedStep[];
  views: RenderedView[];
  methods: PlayerMethod[];
  canUndo: boolean;
  canChange: boolean;
  hasModel: boolean;
  phase: NarrationPhase | null;
};

export type CreateGameOptions = {
  world: string;
  game?: string;
  language: string;
  with?: string[];
  gameplay?: string;
  plugins?: string[];
  without?: string[];
  "persona-name"?: string;
  persona?: string;
};

export type PlainFailure = { code: string; message: string; retryable: boolean };

export function plainFailure(err: Failure): PlainFailure {
  return { code: err.code, message: err.message, retryable: err.retryable };
}

function normalizeCliFailure(error: unknown): PlainFailure {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_")) {
    return { code: "invalid_input", message: error instanceof Error ? error.message : String(error), retryable: false };
  }
  if (error instanceof z.ZodError) {
    return { code: "invalid_input", message: problem(error), retryable: false };
  }
  return plainFailure(toFailure(error));
}

export function reportCliFailure(error: unknown, json = false): void {
  const failure = normalizeCliFailure(error);
  if (json) printJson({ ok: false, error: failure });
  else console.error(sanitizeTerminalText(failure.message));
  process.exitCode = 1;
}

export function cliEnvDefaults() {
  return {
    game: process.env.COVEL_GAME?.trim() || undefined,
    language: process.env.COVEL_LANGUAGE?.trim() || Intl.DateTimeFormat().resolvedOptions().locale,
    display: process.env.COVEL_DISPLAY?.trim() || undefined,
    safe: process.env.COVEL_SAFE === "1" || process.env.COVEL_SAFE === "true",
  };
}

export function cliCommonOptions() {
  const env = cliEnvDefaults();
  return {
    ...programOptions,
    help: { type: "boolean", short: "h" },
    demo: { type: "boolean" },
    json: { type: "boolean" },
    "with-views": { type: "boolean", default: false },
    safe: { type: "boolean", default: env.safe },
    display: { type: "string", ...(env.display ? { default: env.display } : {}) },
    game: { type: "string", ...(env.game ? { default: env.game } : {}) },
    language: { type: "string", default: env.language },
  } as const;
}

export const newGameOptions = {
  // A new game uses only an explicit ID. An environment default is for reopening.
  game: { type: "string" },
  world: { type: "string", default: "mistport" },
  new: { type: "boolean", default: false },
  with: { type: "string", multiple: true },
  gameplay: { type: "string" },
  plugins: { type: "string", multiple: true },
  without: { type: "string", multiple: true },
  "persona-name": { type: "string" },
  persona: { type: "string" },
} as const;

export function playCliOptions() {
  return {
    ...cliCommonOptions(),
    ...newGameOptions,
    stdio: { type: "boolean", default: false },
    save: { type: "string" },
    restore: { type: "string" },
  } as const;
}

export type CallOutcome = {
  ok: boolean;
  value?: Json;
  error?: PlainFailure;
  handoffError?: PlainFailure;
  steps: RenderedStep[];
  seen: number;
};

export type OperationCallbacks = {
  onPreview?: (text: string) => void;
  onPhase?: (phase: NarrationPhase) => void;
  onDiscard?: (request?: string) => void;
  onStep?: (step: RenderedStep) => void;
  onReloaded?: () => void;
};

export function readCliVersion(): string {
  try {
    const pkgPath = join(resolve(import.meta.dirname, ".."), "package.json");
    return (JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const IDENTITY_RE = /^[\w.-]{1,64}$/;
const UNSAFE_IDENTITY = new Set(["__proto__", "constructor", "prototype"]);

/** Pre-validates viewer/actor identities against kernel's rules before committing writes. */
export function assertValidViewer(viewer: string): void {
  if (typeof viewer !== "string" || !IDENTITY_RE.test(viewer) || UNSAFE_IDENTITY.has(viewer)) {
    throw fail("invalid_input", "Invalid viewer");
  }
}

export function latestSeen(game: Game): number {
  const all = game.allSteps();
  return all.length > 0 ? all[all.length - 1]!.seq : 0;
}

/** Infers `{}` vs `null` when a CLI caller omits JSON input for a player method. */
export function defaultCallInput(game: Game, name: string): Json {
  const method = game.methods().find((m) => m.name === name);
  const schema = method?.input;
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    if ("default" in schema && schema.default !== undefined) return schema.default;
    const req = (schema as Record<string, unknown>).required;
    if (schema.type === "object" && (!Array.isArray(req) || req.length === 0)) return {};
  }
  return null;
}

const KV_TOKEN = /^([A-Za-z_][\w.-]*)=(.*)$/s;
const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

function lookupSchemaProperty(schema: unknown, path: readonly string[]): unknown {
  let cur: unknown = schema;
  for (const seg of path) {
    if (!isPlainObject(cur)) return undefined;
    if (isPlainObject(cur.properties) && Object.hasOwn(cur.properties, seg)) cur = cur.properties[seg];
    else if (isPlainObject(cur.additionalProperties)) cur = cur.additionalProperties;
    else return undefined;
  }
  return cur;
}

function setNestedValue(root: Record<string, Json>, segments: readonly string[], value: Json, fullKey: string): void {
  let cur = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const existing = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
    if (existing === undefined) {
      const next: Record<string, Json> = {};
      cur[seg] = next;
      cur = next;
    } else if (isPlainObject(existing)) {
      cur = existing as Record<string, Json>;
    } else {
      throw fail("invalid_input", `Conflicting nested key "${fullKey}"`);
    }
  }
  cur[segments[segments.length - 1]!] = value;
}

function coerceSchemaValue(raw: string, propSchema: unknown): Json {
  const types = new Set<string>();
  if (isPlainObject(propSchema)) {
    const t = propSchema.type;
    if (typeof t === "string") types.add(t);
    else if (Array.isArray(t)) for (const item of t) if (typeof item === "string") types.add(item);
  }
  if (types.has("null") && raw === "null") return null;
  if (types.has("boolean") && (raw === "true" || raw === "false")) return raw === "true";
  if (types.has("integer") || types.has("number")) {
    const n = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(n)) return n;
  }
  if (types.has("object") || types.has("array")) {
    try {
      return JSON.parse(raw) as Json;
    } catch {
      return raw;
    }
  }
  if (types.size === 0) {
    if (raw === "true" || raw === "false") return raw === "true";
    if (raw === "null") return null;
    if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
    if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
      try { return JSON.parse(raw) as Json; } catch {}
    }
  }
  return raw;
}

/**
 * Parses `key=value` and dot-nested `a.b=value` CLI arguments using the method's JSON Schema from
 * `game.methods()`, returning `null` if the tokens are not `key=value` pairs (so callers fall back to raw JSON).
 */
export function parseKeyValueInput(game: Game, name: string, tokens: readonly string[]): Record<string, Json> | null {
  if (tokens.length === 0) return null;
  const pairs: [string, string][] = [];
  for (const token of tokens) {
    const m = KV_TOKEN.exec(token);
    if (!m) return null;
    pairs.push([m[1]!, m[2]!]);
  }
  const schema = game.methods().find((m) => m.name === name)?.input;
  const props = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : {};
  const obj: Record<string, Json> = {};
  for (const [k, v] of pairs) {
    const segments = k.includes(".") && !Object.hasOwn(props, k) ? k.split(".") : [k];
    for (const seg of segments) {
      if (!seg || FORBIDDEN_PATH_KEYS.has(seg)) throw fail("invalid_input", `Unsafe or malformed key path "${k}"`);
    }
    setNestedValue(obj, segments, coerceSchemaValue(v, lookupSchemaProperty(schema, segments)), k);
  }
  return obj;
}

export function splitShellLikeArgs(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < text.length) cur += text[++i]!;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

export async function createGameFromOptions(program: Program, opts: CreateGameOptions): Promise<{ game: Game; title: string }> {
  const { kernel, packs } = program;
  const folder = (name: string) => packs.worlds.get(name)?.folder ?? name;
  const splitList = (items?: string[]) => items?.flatMap((s) => s.split(",").map((x) => x.trim()).filter(Boolean));
  const { title, start: loaded } = await loadWorld(folder(opts.world), opts.language, opts.with?.map(folder), packs);
  const start = applyGameplaySelection(loaded, packs, {
    gameplay: opts.gameplay,
    plugins: splitList(opts.plugins),
    without: splitList(opts.without),
  });
  const personaName = opts["persona-name"]?.trim() ?? "";
  const personaText = opts.persona?.trim() ?? "";
  const persona = personaName || personaText ? { name: personaName, text: personaText } : undefined;
  const active = new Set([...start.plugins, ...start.with.flatMap((w) => w.on)]);
  const autoPersona = shouldAutoEnablePersona(persona, active, packs);
  const withEntries =
    persona && (autoPersona || (active.has("official.persona") && !conflictsWithCharacter("official.persona", active)))
      ? [...start.with, { on: autoPersona ? ["official.persona"] : [], add: {}, set: { "official.persona": persona } }]
      : start.with;
  const id = opts.game?.trim() || await freshId(kernel, basename(opts.world));
  const game = await kernel.create({ id, ...start, with: withEntries });
  return { game, title };
}

export function renderShows(game: Game, shows: readonly Shown[], language: string): { plugin: string; block: ReadableBlock }[] {
  return shows.map((shown) => ({ plugin: shown.plugin, block: game.render(shown, language) }));
}

export async function renderViews(game: Game, language: string, viewer = "local"): Promise<RenderedView[]> {
  const raw = await game.views(viewer);
  return raw.map((item) => ({ plugin: item.plugin, place: item.place, block: game.render(item, language) }));
}

function mainPluginId(game: Game): string | undefined {
  const step0 = game.step(0);
  const entry = step0?.changes.find((c) => c.plugin === "kernel" && c.key === "main");
  return typeof entry?.value === "string" ? entry.value : undefined;
}

export function storedSettings(game: Game): Record<string, Record<string, Json>> {
  const steps = game.steps();
  for (let i = steps.length - 1; i >= 0; i--) {
    const hit = steps[i]!.changes.find((c) => c.plugin === "kernel" && c.key === "settings");
    if (hit) return hit.value as Record<string, Record<string, Json>>;
  }
  return {};
}

/** Validate the resulting plugin set against the same log head that will accept the change. */
export function checkGameChange(game: Game, packs: Packs, name: string, input: Json, request?: string, seen?: number, actor = "local") {
  if (name !== "kernel@1/change" || !isPlainObject(input)) return seen;
  // The kernel compares a retry with its stored payload, even after the set changes again.
  if (request && game.allSteps().some(({ call }) => call.request === request && call.from.type === "player" && call.from.id === actor)) return seen;
  const active = new Set(game.plugins().filter((p) => p.on).map((p) => p.id));
  if (Array.isArray(input.off)) for (const id of input.off) if (typeof id === "string") active.delete(id);
  if (Array.isArray(input.on)) for (const id of input.on) if (typeof id === "string") active.add(id);
  const conflict = pluginSetConflict(active, packs);
  if (conflict) throw fail("invalid_input", conflict);
  const added = isPlainObject(input.add) && input.add["official.sheet"];
  const values = isPlainObject(added) && added.values;
  if (active.has("official.sheet")) {
    const reserved = new Set([
      ...(active.has("official.scene") ? ["place", "mood"] : []),
      ...(active.has("official.time") ? ["day", "part", "days", "elapsed", "weekday", "month", "year"] : []),
    ]);
    for (const list of [storedSettings(game)["official.sheet"]?.values, values]) {
      if (!Array.isArray(list)) continue;
      for (const v of list) if (isPlainObject(v) && typeof v.id === "string" && reserved.has(v.id))
        throw fail("conflict", `Several plugins provide value ${v.id}`);
    }
  }
  return Array.isArray(input.on) && input.on.length ? seen ?? latestSeen(game) : seen;
}

/** Reads only player-editable settings of active plugins on the current branch, never exposing world secrets. */
export function activePlayerSettings(
  game: Game,
  activeIds: readonly string[],
  packs: Packs,
): Record<string, Record<string, Json>> | undefined {
  const stored = storedSettings(game);
  const out: Record<string, Record<string, Json>> = {};
  for (const id of activeIds) {
    const schema = packs.plugins.get(id)?.settings;
    if (!schema) continue;
    const playerKeys = Object.entries(schema.shape).filter(([, field]) => hasPlayerMeta(field as z.ZodType)).map(([k]) => k);
    if (playerKeys.length === 0) continue;
    const raw = Object.hasOwn(stored, id) ? stored[id]! : {};
    const parsed = schema.safeParse(raw);
    const source = (parsed.success ? parsed.data : raw) as Record<string, Json>;
    out[id] = Object.fromEntries(playerKeys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]!]));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function worldMetaOf(game: Game, program: Program, language: string): { id: string; title: string } | null {
  const origin = game.step(0)?.call.input;
  if (!origin || typeof origin !== "object" || Array.isArray(origin)) return null;
  const rec = origin as Record<string, unknown>;
  const id = rec.world;
  if (typeof id !== "string" || !id) return null;
  const pack = program.packs.worlds.get(id);
  let title = pack ? pick(pack.title, language) : undefined;
  if (!title && rec.worldTitle) {
    if (typeof rec.worldTitle === "string") title = rec.worldTitle;
    else if (typeof rec.worldTitle === "object" && !Array.isArray(rec.worldTitle)) {
      title = pick(rec.worldTitle as Record<string, string>, language);
    }
  }
  return { id, title: title ?? id };
}

/** Builds a strictly player-visible screen snapshot (read-only, never auto-resumes or leaks raw settings/state). */
export async function buildScreenSnapshot(
  game: Game,
  program: Program,
  opts: { language: string; viewer?: string; tail?: number; phase?: NarrationPhase | null; hasModel?: boolean },
): Promise<ScreenSnapshot> {
  const viewer = opts.viewer ?? "local";
  assertValidViewer(viewer);
  const tail = Math.max(0, Math.min(100, opts.tail ?? 20));
  let seen = latestSeen(game);
  let views = await renderViews(game, opts.language, viewer);
  if (latestSeen(game) !== seen) {
    seen = latestSeen(game);
    views = await renderViews(game, opts.language, viewer);
  }
  const line = game.steps();
  const slice = tail > 0 ? line.slice(-tail) : [];
  const steps: RenderedStep[] = slice.map((s) => {
    const said = saidIn(s);
    return {
      seq: s.seq,
      parent: s.parent,
      ...(said ? { said } : {}),
      shows: renderShows(game, s.shows, opts.language),
    };
  });
  return {
    v: 1,
    game: game.id,
    world: worldMetaOf(game, program, opts.language),
    language: opts.language,
    seen,
    steps,
    views,
    methods: game.methods(),
    canUndo: game.canUndo(),
    canChange: game.canChange(),
    hasModel: opts.hasModel ?? program.hasModel,
    phase: opts.phase ?? null,
  };
}

async function trackOperation(
  game: Game,
  language: string,
  cb: OperationCallbacks,
  exec: () => Promise<Result | undefined>,
): Promise<CallOutcome> {
  const steps: RenderedStep[] = [];
  const mainId = mainPluginId(game);
  let handoffError: Failure | undefined;
  const off = game.subscribe((event) => {
    if (event.type === "preview") {
      cb.onPreview?.(event.text);
      return;
    }
    if (event.type === "event") {
      const { plugin, kind, data } = event;
      if (plugin === mainId && kind === "narration" && (data === "generating_story" || data === "settling")) {
        cb.onPhase?.(data);
      } else if (plugin === "kernel" && (kind === "step_aborted" || kind === "step_unchanged")) {
        cb.onDiscard?.(typeof data === "string" ? data : undefined);
      }
      return;
    }
    if (event.type === "failed") {
      handoffError = event.error;
      return;
    }
    if (event.type === "reloaded") {
      cb.onReloaded?.();
      return;
    }
    if (event.type === "step") {
      const stored = game.step(event.seq);
      const said = stored ? saidIn(stored) : undefined;
      const rendered: RenderedStep = {
        seq: event.seq,
        parent: event.parent,
        ...(said ? { said } : {}),
        shows: renderShows(game, event.shows, language),
      };
      steps.push(rendered);
      cb.onStep?.(rendered);
    }
  });
  let result: Result | undefined;
  try {
    result = await exec();
  } finally {
    off();
  }
  if (!result) {
    return {
      ok: true,
      value: null,
      ...(handoffError ? { handoffError: plainFailure(handoffError) } : {}),
      steps,
      seen: latestSeen(game),
    };
  }
  return {
    ok: result.ok,
    ...(result.ok ? { value: result.value } : { error: plainFailure(result.error) }),
    ...(handoffError ? { handoffError: plainFailure(handoffError) } : {}),
    steps,
    seen: latestSeen(game),
  };
}

export async function runTrackedCall(
  game: Game, packs: Packs,
  opts: OperationCallbacks & {
    name: string;
    input: Json;
    language: string;
    request?: string;
    seen?: number;
    actor?: string;
  },
): Promise<CallOutcome> {
  const seen = checkGameChange(game, packs, opts.name, opts.input, opts.request, opts.seen, opts.actor);
  return trackOperation(game, opts.language, opts, () => game.call(opts.name, opts.input, opts.request, seen, opts.actor));
}

export async function runTrackedResume(
  game: Game,
  opts: OperationCallbacks & { language: string },
): Promise<CallOutcome> {
  return trackOperation(game, opts.language, opts, () => game.resume());
}

export function requireValidTail(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 100) {
    throw fail("invalid_input", "tail must be an integer between 0 and 100");
  }
  return raw;
}
