/**
 * Runs author examples in the real game engine (`openGame`, `random: () => 0`,
 * silent judge, in-memory store) and formats step-by-step plain-language results.
 */
import { stringify } from "yaml";
import { buildRuntimeRegistry } from "../agents/index.js";
import { openGame, type Game } from "../game.js";
import {
  findType,
  loadPackage,
  locate,
  LOCK_FILE,
  resolveHolder,
  unresolved,
} from "../items/index.js";
import { readWhen } from "../items/trigger-read.js";
import { resolveCond } from "../items/trigger-resolve.js";
import { memoryStore, silentJudge } from "../memory-store.js";
import { formatPressRefusal, problemsOfPress } from "../panels.js";
import { formatRef } from "../refs.js";
import {
  confirmRules,
  describeCondition,
  describeDynamicActions,
  flatText,
  mergeRuleLock,
  translateRules,
  type DescribeContext,
  type PlainLanguage,
  type RuleTranslation,
} from "../rules/index.js";
import { Draft, errorMessage, foldLog } from "../state/index.js";
import { evaluateCondition, isEventTrigger } from "../triggers/index.js";
import {
  NONE,
  type Condition,
  type Item,
  type Json,
  type Library,
  type LoadedPackage,
  type LogEntry,
  type LogEvent,
  type Model,
  type PackageCode,
  type PackageFiles,
  type Problem,
  type TypeItem,
} from "../types.js";
import {
  isRecord,
  MAX_THING_COUNT,
  parsePositiveInt,
  sameJson,
} from "../values.js";
import { say } from "./choices.js";
import {
  CODE_FILE,
  validatePluginCode,
  type AuthorExample,
  type ExampleStep,
} from "./example-schema.js";
import { derivePackageFiles } from "./record.js";
import { GENERATED_PACKAGE_FILE, type CreateRecord } from "./types.js";

const EXAMPLE_WORLD = "example";
const YAML_OPTS = { aliasDuplicateObjects: false, lineWidth: 0 } as const;

export type CodeLoader = (
  pkgId: string,
  source: string,
) => Promise<
  | { readonly ok: true; readonly code: PackageCode }
  | { readonly ok: false; readonly error: string }
>;

export interface ExampleStepReport {
  readonly action: string;
  readonly outcome: string;
  /** Present when the step is invalid or disagrees with the example's expectation. */
  readonly mismatch?: string;
}

export interface ExampleReport {
  readonly title: string;
  readonly setupError?: string;
  readonly steps: readonly ExampleStepReport[];
}

export interface RunExamplesOptions {
  readonly packageFiles: PackageFiles;
  readonly withPackages?: readonly LoadedPackage[];
  readonly code?: string;
  readonly loadCode?: CodeLoader;
  readonly withCode?: ReadonlyMap<string, PackageCode>;
  readonly examples: readonly AuthorExample[];
  readonly lang: PlainLanguage;
}

/** Builds a tiny synthetic world package for a generic plugin's example `items`. */
function buildMiniWorld(
  rawItems: readonly Readonly<Record<string, Json>>[] | undefined,
  types: readonly TypeItem[],
): LoadedPackage {
  const items = rawItems ? [...rawItems] : [];
  let start = items.find((i) => i.type === "place" && typeof i.id === "string")
    ?.id as string | undefined;
  if (!start)
    items.unshift({ type: "place", id: (start = "room"), name: "Room" });
  const lockEffects: Record<string, Json>[] = [];
  const cleanItems = items.map((raw) => {
    const found =
      typeof raw.type === "string"
        ? findType(types, raw.type.trim(), EXAMPLE_WORLD)
        : undefined;
    if (!found?.ok) return raw;
    const after = Object.entries(found.type.fields).find(
      ([, s]) => s.means === "event",
    )?.[0];
    const copy: Record<string, Json> = { ...raw };
    for (const [field, spec] of Object.entries(found.type.fields)) {
      if (spec.means !== "effect" || !isRecord(copy[field])) continue;
      copy[field] = "example effect";
      lockEffects.push({
        item: String(raw.id ?? ""),
        field,
        sentence: "example effect",
        ...(after ? { after } : {}),
        confirmed: true,
        effect: { repeat: "once", ...(raw[field] as Record<string, Json>) },
      });
    }
    return copy;
  });
  const pkg = {
    kind: "world",
    id: EXAMPLE_WORLD,
    name: "Example",
    start,
    items: cleanItems,
  };
  const files = new Map([[GENERATED_PACKAGE_FILE, stringify(pkg, YAML_OPTS)]]);
  if (lockEffects.length > 0)
    files.set(LOCK_FILE, stringify({ effects: lockEffects }, YAML_OPTS));
  return loadPackage(files);
}

/** Translates pending rules (caching across retries) and runs `record.examples` in memory. */
export async function verifyDraftExamples(opts: {
  readonly record: CreateRecord;
  readonly extraFiles?: PackageFiles;
  readonly plugins: readonly LoadedPackage[];
  readonly lockYaml?: string;
  readonly loadCode?: CodeLoader;
  readonly withCode?: ReadonlyMap<string, PackageCode>;
  readonly model: Model;
  readonly signal: AbortSignal;
  readonly lang: PlainLanguage;
  readonly cache: Map<string, RuleTranslation>;
}): Promise<
  { readonly ok: true } | { readonly ok: false; readonly errors: string[] }
> {
  const { record, plugins, cache } = opts;
  if (!record.examples?.length) return { ok: true };
  const files = new Map([
    ...(opts.extraFiles ?? []),
    ...derivePackageFiles(record),
  ]);
  if (opts.lockYaml !== undefined) files.set(LOCK_FILE, opts.lockYaml);
  if (record.code !== undefined) files.set(CODE_FILE, "");
  const apply = () => {
    const m = cache.size
      ? mergeRuleLock({ files, withPackages: plugins, translations: cache })
      : undefined;
    if (m?.ok) files.set(LOCK_FILE, m.lockYaml);
  };
  apply();
  const tr = await translateRules({
    files,
    withPackages: plugins,
    model: opts.model,
    signal: opts.signal,
  });
  for (const [k, v] of tr.translations) cache.set(k, v);
  apply();
  const ex = await runExamples({
    packageFiles: files,
    withPackages: plugins,
    code: record.code,
    loadCode: opts.loadCode,
    withCode: opts.withCode,
    examples: record.examples,
    lang: opts.lang,
  });
  const errors = [...tr.errors, ...ex.failures];
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

/** Runs every example through `openGame` and returns author reports and failure messages. */
export async function runExamples(options: RunExamplesOptions): Promise<{
  readonly reports: readonly ExampleReport[];
  readonly failures: readonly string[];
}> {
  const { withPackages = [], examples, lang } = options;
  if (examples.length === 0) return { reports: [], failures: [] };
  const failAll = (msg: string) => ({
    reports: examples.map((ex) => ({
      title: ex.title,
      setupError: msg,
      steps: [],
    })),
    failures: [msg],
  });

  const files = new Map(options.packageFiles);
  if (options.code !== undefined) files.set(CODE_FILE, "");
  if (files.has(LOCK_FILE)) {
    const confirmed = confirmRules(files, "all", withPackages);
    if (confirmed.ok) files.set(LOCK_FILE, confirmed.lockYaml);
  }
  const targetPkg = loadPackage(files);
  const pkgId = targetPkg.info?.id ?? "package";

  const codeMap = new Map<string, PackageCode>(options.withCode ?? []);
  if (options.code !== undefined) {
    const err = validatePluginCode(options.code);
    if (err) return failAll(err);
    if (!options.loadCode) return failAll("code loader is unavailable");
    const loaded = await options.loadCode(pkgId, options.code);
    if (!loaded.ok) return failAll(loaded.error);
    codeMap.set(pkgId, loaded.code);
  }

  const allTypes = [targetPkg, ...withPackages].flatMap((p) =>
    p.items.filter((i): i is TypeItem => i.type === "type"),
  );
  const withWorld = withPackages.find((p) => p.info?.kind === "world");
  const withPlugins = withPackages.filter((p) => p.info?.kind === "plugin");
  const isWorld = targetPkg.info?.kind === "world";
  const extWorld =
    !isWorld &&
    withWorld?.info &&
    targetPkg.info?.needs.includes(withWorld.info.id)
      ? withWorld
      : undefined;
  const worldId = isWorld ? pkgId : (extWorld?.info!.id ?? EXAMPLE_WORLD);

  const reports: ExampleReport[] = [];
  const failures: string[] = [];
  for (const ex of examples) {
    const base = isWorld
      ? []
      : [extWorld ?? buildMiniWorld(ex.items, allTypes)];
    const r = await runOneExample(
      ex,
      [...base, targetPkg, ...withPlugins],
      codeMap,
      pkgId,
      worldId,
      lang,
    );
    reports.push(r);
    if (r.setupError) failures.push(`example "${ex.title}": ${r.setupError}`);
    else
      r.steps.forEach((s, i) => {
        if (s.mismatch)
          failures.push(
            `example "${ex.title}" step ${i + 1} (${s.action}): ${s.mismatch} (actual: ${s.outcome})`,
          );
      });
  }
  return { reports, failures };
}

type ToolPlan =
  | { readonly say: string; readonly error: string }
  | {
      readonly say: string;
      readonly tool: string;
      readonly input: Json;
      readonly lookRef?: string;
      readonly mayBeNoop?: boolean;
      readonly happened: (e: LogEvent) => boolean;
    };

function resolveItem(
  lib: Library,
  raw: Json | undefined,
  kind?: "thing" | "view",
) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s)
    return { ok: false as const, reason: `missing ${kind ?? "item"} name` };
  const res = lib.resolve(s, undefined, kind ? [kind] : undefined);
  if (!res.ok) {
    const u = unresolved(kind ?? "item", s, res);
    return {
      ok: false as const,
      reason: u.hint ? `${u.reason} (${u.hint})` : u.reason,
    };
  }
  return kind && lib.items.get(res.ref)?.type !== kind
    ? { ok: false as const, reason: `"${s}" is not a ${kind}` }
    : res;
}

function resolveEvent(
  lib: Library,
  raw: string,
  worldId: string,
  pkgId: string,
) {
  const direct = [raw, `${worldId}#${raw}`, `${pkgId}#${raw}`].find((c) =>
    lib.triggers.has(c),
  );
  if (direct) return direct;
  const hits = [...lib.triggers.values()].filter(
    (tr) => isEventTrigger(tr) && tr.id === raw,
  );
  return hits.length === 1 ? hits[0]!.ref : undefined;
}

function planToolStep(
  step: ExampleStep,
  lib: Library,
  pkgId: string,
  worldId: string,
  registry: ReturnType<typeof buildRuntimeRegistry>,
  dctx: DescribeContext,
): ToolPlan {
  const t = (zh: string, en: string) => say(dctx.language, zh, en);
  if (step.give) {
    const { thing, from, to, count } = step.give;
    const n = count === undefined ? 1 : parsePositiveInt(count);
    const th = resolveItem(lib, thing, "thing");
    const h = { allowNone: true, places: true };
    const fr = resolveHolder(lib, typeof from === "string" ? from : "", h);
    const toR = resolveHolder(lib, typeof to === "string" ? to : "", h);
    const err =
      (!th.ok && th.reason) ||
      (!fr.ok && fr.reason) ||
      (!toR.ok && toR.reason) ||
      ((n === undefined || n > MAX_THING_COUNT) &&
        "give.count must be a whole number >= 1") ||
      (fr.ok &&
        toR.ok &&
        fr.ref === NONE &&
        toR.ref === NONE &&
        'give cannot have both from and to as "none"');
    if (err || !th.ok || !fr.ok || !toR.ok || n === undefined)
      return { say: t("转移物品", "Give"), error: err || "invalid give step" };
    const give = { thing: th.ref, from: fr.ref, to: toR.ref, count: n };
    return {
      say: describeDynamicActions([{ kind: "give", ...give }], dctx),
      tool: "give",
      input: { gives: [give], why: "example" },
      mayBeNoop: true,
      happened: (e) => e.type === "give",
    };
  }
  if (step.change) {
    const s =
      typeof step.change.state === "string" ? step.change.state.trim() : "";
    const ops = ["set", "add", "push", "remove"].filter(
      (k) => step.change![k] !== undefined,
    );
    const chRaw = step.change.character;
    const ch =
      chRaw !== undefined
        ? resolveHolder(lib, typeof chRaw === "string" ? chRaw : "", {
            places: false,
          })
        : undefined;
    const loc =
      s && (!ch || ch.ok)
        ? locate(lib, ch?.ok ? `${s}[${ch.ref}]` : s)
        : undefined;
    const badAdd =
      step.change.add !== undefined &&
      (typeof step.change.add !== "number" ||
        !Number.isFinite(step.change.add));
    const err =
      (!s && "missing state name") ||
      (ch && !ch.ok && ch.reason) ||
      (loc && !loc.ok && loc.reason) ||
      (ops.length !== 1 &&
        "change needs exactly one of set, add, push, remove") ||
      (badAdd && "change.add must be a finite number");
    if (err || !loc?.ok)
      return {
        say: t("修改状态", "Change state"),
        error: err || "invalid change step",
      };
    const name = flatText(loc.state.name);
    return {
      say: t(`修改「${name}」`, `Change ${name}`),
      tool: "change",
      input: { changes: [{ ...step.change, why: "example" }] },
      mayBeNoop: true,
      happened: (e) => e.type === "change",
    };
  }
  if (step.event !== undefined) {
    const evRef = resolveEvent(lib, step.event, worldId, pkgId);
    const trig = evRef ? lib.triggers.get(evRef) : undefined;
    const label = flatText(trig?.event ?? trig?.name ?? step.event);
    const action = t(`发生「${label}」`, `Event "${label}"`);
    if (!evRef || !trig)
      return { say: action, error: `unknown event "${step.event}"` };
    let caseNum: number | undefined;
    if (step.case !== undefined) {
      if (
        typeof step.case === "number" &&
        Number.isInteger(step.case) &&
        step.case >= 1 &&
        step.case <= trig.outcomes.length
      )
        caseNum = step.case;
      else if (typeof step.case === "string") {
        const idx = trig.outcomes.findIndex((o) => o.if === step.case);
        if (idx >= 0) caseNum = idx + 1;
      }
      if (caseNum === undefined)
        return { say: action, error: `unknown case "${String(step.case)}"` };
    }
    return {
      say: action,
      tool: "settle",
      input: {
        events: [
          {
            event: evRef,
            happened: true,
            ...(caseNum ? { case: caseNum } : {}),
            because: "example",
          },
        ],
        held: [],
      },
      happened: (e) =>
        e.type === "trigger" && e.trigger === evRef && e.status === "fired",
    };
  }
  const name = step.call!;
  const action = t(`调用「${name}」`, `Call "${name}"`);
  const found = lib.resolveRuntime(name, undefined);
  const tool = found.ok ? registry.toolNameOf.get(found.ref) : undefined;
  if (!found.ok || !tool)
    return { say: action, error: `unknown call runtime "${name}"` };
  return {
    say: action,
    tool,
    input: step.input ?? {},
    lookRef: found.ref,
    happened: (e) => e.type === "call" && e.runtime === found.ref,
  };
}

function checkThen(
  raw: Readonly<Record<string, Json>>,
  entries: readonly LogEntry[],
  lib: Library,
  pkgId: string,
  worldId: string,
  dctx: DescribeContext,
): string | undefined {
  const errs: string[] = [];
  const cond = readWhen(raw, (m) => (errs.push(m), undefined));
  const scopes =
    pkgId === worldId ? [pkgId, undefined] : [pkgId, worldId, undefined];
  const refOf = (name: string, kind: Item["type"]) =>
    scopes.flatMap((from) => {
      const r = lib.resolve(name, from, [kind]);
      return r.ok && lib.items.get(r.ref)?.type === kind ? [r.ref] : [];
    })[0] ?? name;
  const holderOf = (name: string, places: boolean) =>
    scopes
      .map((from) =>
        resolveHolder(lib, name, { from, allowNone: false, places }),
      )
      .find((r) => r.ok)?.ref ?? name;
  const qualify = (c: Condition): Condition => {
    if ("all" in c) return { all: c.all.map(qualify) };
    if ("any" in c) return { any: c.any.map(qualify) };
    if ("not" in c) return { not: qualify(c.not) };
    if ("has" in c)
      return {
        ...c,
        has: {
          ...c.has,
          who: holderOf(c.has.who, true),
          thing: refOf(c.has.thing, "thing"),
        },
      };
    if ("at" in c)
      return {
        ...c,
        at: {
          who: holderOf(c.at.who, false),
          place: refOf(c.at.place, "place"),
        },
      };
    if (c.state === "turn") return c;
    const loc = scopes
      .map((from) => locate(lib, c.state, from, true))
      .find((r) => r.ok);
    return loc
      ? {
          ...c,
          state: formatRef({
            package: loc.state.package,
            id: loc.state.id,
            key: loc.key,
            path: loc.path,
          }),
        }
      : c;
  };
  const needs = new Set(lib.packages.map((p) => p.id));
  const resolved = cond
    ? resolveCond(
        qualify(cond),
        { from: pkgId, kind: "plugin", needs, library: lib },
        (m) => (errs.push(m), undefined),
      )
    : undefined;
  if (errs.length > 0 || !resolved)
    return `invalid condition: ${errs.join("; ")}`;
  const st = foldLog(entries);
  if (evaluateCondition(resolved, new Draft(lib, st, st.turn)) === true)
    return undefined;
  const exp = describeCondition(resolved, dctx);
  return say(dctx.language, `当初预期：${exp}`, `expected: ${exp}`);
}

/** Programmatic host for examples: settles first whenever `settle` is available, then runs one queued step. */
export function createExampleHost() {
  let queued: {
    tool: string;
    input: Json;
    lookRef?: string;
    settled?: boolean;
    looked?: boolean;
    called?: boolean;
    reply?: string;
  } | null = null;
  const settleCall = {
    text: "",
    toolCalls: [{ id: "s0", name: "settle", input: { events: [], held: [] } }],
  };
  const model: Model = async (req) => {
    const last = req.messages.at(-1);
    if (queued?.called && last?.role === "tool" && queued.reply === undefined)
      queued.reply = last.text;
    const forced =
      typeof req.toolChoice === "object" ? req.toolChoice.tool : undefined;
    if (queued && !queued.called) {
      if (
        queued.tool !== "settle" &&
        !queued.settled &&
        req.tools.some((x) => x.name === "settle")
      ) {
        queued.settled = true;
        return settleCall;
      }
      if (
        queued.lookRef &&
        !queued.looked &&
        !req.tools.some((x) => x.name === queued!.tool)
      ) {
        queued.looked = true;
        return {
          text: "",
          toolCalls: [
            { id: "lk", name: "look", input: { ref: queued.lookRef } },
          ],
        };
      }
      queued.called = true;
      return {
        text: "",
        toolCalls: [{ id: "act", name: queued.tool, input: queued.input }],
      };
    }
    return forced === "settle" || req.toolChoice === "required"
      ? settleCall
      : { text: "Done.", toolCalls: [] };
  };
  return {
    model,
    queue: (next: { tool: string; input: Json; lookRef?: string } | null) => {
      queued = next ? { ...next } : null;
    },
    reply: () => queued?.reply ?? "",
  };
}

async function runOneExample(
  ex: AuthorExample,
  packages: readonly LoadedPackage[],
  code: ReadonlyMap<string, PackageCode>,
  pkgId: string,
  worldId: string,
  lang: PlainLanguage,
): Promise<ExampleReport> {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const fail = (setupError: string): ExampleReport => ({
    title: ex.title,
    setupError,
    steps: [],
  });
  const host = createExampleHost();
  const keeper: Model = async () => ({
    text: "",
    toolCalls: [{ id: "k", name: "record", input: { summary: "ok" } }],
  });

  const store = memoryStore();
  let g: Game;
  try {
    g = await openGame({
      id: "ex",
      packages,
      code,
      store,
      random: () => 0,
      models: { host: host.model, keeper, judge: silentJudge },
      language: lang === "zh" ? "zh-CN" : "en",
    });
    const fatal = g.library.problems.find(
      (p) =>
        p.level === "error" &&
        (p.package === pkgId || p.package === worldId || !p.package),
    );
    if (fatal)
      return fail(`${fatal.item ? `${fatal.item}: ` : ""}${fatal.message}`);
    const pending = g.pending();
    if (pending.packages.length > 0 || pending.conflicts.length > 0) {
      const replacing = Object.fromEntries(
        pending.conflicts.map((c) => [
          c.target,
          c.options.find((o) => o.package === pkgId)?.package ??
            c.options[0]!.package,
        ]),
      );
      const agreed = await g.agree(pending, { replacing });
      if (!agreed.ok) return fail(agreed.reason);
    }
    const started = await (await g.start()).settled;
    if (!started.ok)
      return fail(
        started.problems.find((p) => p.level === "error")?.message ??
          "opening turn failed",
      );
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const lib = g.library;
  const registry = buildRuntimeRegistry(lib);
  const dctx: DescribeContext = {
    packageId: worldId,
    library: lib,
    language: lang,
  };
  const steps: ExampleStepReport[] = [];
  const seenProblems = new Set<Problem>();
  const takeError = (problems: readonly Problem[]): string | undefined => {
    const fresh = problems.filter((p) => !seenProblems.has(p));
    for (const p of fresh) seenProblems.add(p);
    return fresh.find((p) => p.level === "error")?.message;
  };

  for (const step of ex.steps) {
    const beforeLen = (await store.read("ex")).entries.length;
    let action = "";
    let stepError: string | undefined;
    let refused = false;
    let reason: string | undefined;
    let callOutput: Json | undefined;
    let toolPlan: Exclude<ToolPlan, { readonly error: string }> | undefined;
    let toolReply: string | undefined;

    if (step.wait !== undefined) {
      action = t(
        `经过 ${step.wait} 回合`,
        `Wait ${step.wait} ${step.wait === 1 ? "turn" : "turns"}`,
      );
      for (let i = 0; i < step.wait && stepError === undefined; i++) {
        host.queue(null);
        stepError = takeError(
          (await (await g.play([{ text: "wait" }])).settled).problems,
        );
      }
    } else if (step.press) {
      const v = resolveItem(lib, step.press.view, "view");
      const it = resolveItem(lib, step.press.item);
      const vItem = v.ok ? lib.items.get(v.ref) : undefined;
      const tItem = it.ok ? lib.items.get(it.ref) : undefined;
      const btn = vItem?.type === "view" ? vItem.button?.text : undefined;
      const vName = flatText(vItem?.name ?? String(step.press.view ?? ""));
      const iName = flatText(tItem?.name ?? String(step.press.item ?? ""));
      action = btn
        ? t(
            `在「${vName}」点「${iName}」的「${btn}」`,
            `Press "${btn}" on ${iName} (${vName})`,
          )
        : t(`在「${vName}」点「${iName}」`, `Press ${iName} (${vName})`);
      if (!v.ok) stepError = v.reason;
      else if (vItem?.type !== "view" || !vItem.button)
        stepError = `panel "${String(step.press.view)}" has no button`;
      else if (!it.ok) stepError = it.reason;
      else if (tItem?.type !== "other" || tItem.definedBy !== vItem.list)
        stepError = `"${String(step.press.item)}" is not in panel "${String(step.press.view)}"`;
      else {
        try {
          const pr = await g.press({ view: v.ref, item: it.ref });
          stepError = takeError(problemsOfPress(pr));
          if (stepError === undefined && !pr.ok) {
            refused = true;
            reason = formatPressRefusal(pr, lib, lang);
          }
        } catch (err) {
          stepError = errorMessage(err);
        }
      }
    } else {
      const plan = planToolStep(step, lib, pkgId, worldId, registry, dctx);
      action = plan.say;
      if ("error" in plan) stepError = plan.error;
      else {
        toolPlan = plan;
        host.queue(plan);
        stepError = takeError(
          (await (await g.play([{ text: "step" }])).settled).problems,
        );
        toolReply = host.reply();
        host.queue(null);
      }
    }

    const allEntries = (await store.read("ex")).entries;
    const stepEvents = allEntries.slice(beforeLen).map((e) => e.event);
    if (stepError === undefined && toolPlan && toolReply !== undefined) {
      const hit = stepEvents.find(toolPlan.happened);
      if (/^Error:/i.test(toolReply)) {
        // Tool `Error:` means broken example input or runtime failure, never a rule refusal.
        stepError = stripPrefix(toolReply);
      } else if (hit) {
        if (hit.type === "call") callOutput = hit.output;
      } else if (!toolPlan.mayBeNoop || /^Refused\b/i.test(toolReply)) {
        refused = true;
        const trigRef = stepEvents.find(
          (e) => e.type === "trigger" && e.status === "refused",
        );
        reason =
          (trigRef?.type === "trigger" && trigRef.reason) ||
          stripPrefix(toolReply.split("\n")[0] ?? "");
      }
    }

    if (stepError !== undefined) {
      steps.push({
        action,
        outcome: t(`步骤有误：${stepError}`, `step error: ${stepError}`),
        mismatch: stepError,
      });
      continue;
    }

    const effects = summarizeEvents(stepEvents, dctx, lang);
    const outcome = refused
      ? t(
          `拒绝：${reason || "无法执行"}`,
          `refused: ${reason || "not allowed"}`,
        )
      : [
          callOutput !== undefined ? formatCallOutput(callOutput) : "",
          effects === action ? "" : effects,
        ]
          .filter(Boolean)
          .join("; ") || t("成功", "ok");

    const mismatches: string[] = [];
    if ((step.refused === true) !== refused) {
      mismatches.push(
        step.refused
          ? t(
              "原本预期会被拒绝，实际执行成功",
              "expected refusal, but it succeeded",
            )
          : t(
              `原本预期成功，实际被拒绝（${reason ?? "原因不明"}）`,
              `expected to succeed, but was refused (${reason ?? "unknown reason"})`,
            ),
      );
    }
    if (step.returns !== undefined && !refused) {
      if (!isRecord(callOutput))
        mismatches.push(
          t(
            `返回值不符合预期（实际：${formatCallOutput(callOutput ?? null)}）`,
            `expected object return, got ${formatCallOutput(callOutput ?? null)}`,
          ),
        );
      else
        for (const [k, exp] of Object.entries(step.returns))
          if (!sameJson(callOutput[k], exp))
            mismatches.push(
              t(
                `返回 ${k} 预期为 ${JSON.stringify(exp)}，实际为 ${JSON.stringify(callOutput[k])}`,
                `expected ${k} = ${JSON.stringify(exp)}, got ${JSON.stringify(callOutput[k])}`,
              ),
            );
    }
    if (step.then !== undefined) {
      const err = checkThen(step.then, allEntries, lib, pkgId, worldId, dctx);
      if (err) mismatches.push(err);
    }
    steps.push({
      action,
      outcome,
      ...(mismatches.length > 0 ? { mismatch: mismatches.join("; ") } : {}),
    });
  }
  return { title: ex.title, steps };
}

/** Renders example run reports in plain language for the `covel create` checklist. */
export function formatExampleReports(
  reports: readonly ExampleReport[],
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  return reports.flatMap((r) => [
    t(`${flatText(r.title)}：`, `${flatText(r.title)}:`),
    ...(r.setupError
      ? [
          `  ${t(`无法运行：${flatText(r.setupError)}`, `Could not run: ${flatText(r.setupError)}`)}`,
        ]
      : r.steps.map(
          (s, i) =>
            `  ${i + 1}. ${s.action} — ${s.outcome}${s.mismatch ? t(` [与预期不符：${s.mismatch}]`, ` [did not match expected: ${s.mismatch}]`) : ""}`,
        )),
  ]);
}

const stripPrefix = (text: string): string =>
  text.replace(/^(?:Refused(?:\s+[^:]+)?|Error):\s*/i, "").trim();

const summarizeEvents = (
  events: readonly LogEvent[],
  dctx: DescribeContext,
  lang: PlainLanguage,
): string =>
  events
    .map((e) =>
      e.type === "give"
        ? describeDynamicActions(
            e.gives.map((g) => ({ kind: "give" as const, ...g })),
            dctx,
          )
        : e.type === "change"
          ? describeDynamicActions(
              [
                {
                  kind: "set",
                  state: e.change.key
                    ? `${e.change.state}[${e.change.key}]`
                    : e.change.state,
                  value: e.change.after,
                },
              ],
              dctx,
            )
          : e.type === "notice"
            ? flatText(e.text)
            : "",
    )
    .filter(Boolean)
    .join(say(lang, "；", "; "));

const formatCallOutput = (output: Json): string =>
  isRecord(output)
    ? Object.entries(output)
        .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
        .join(", ")
    : String(output);
