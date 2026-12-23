/**
 * Runs author examples in the real game engine (`openGame`, `random: () => 0`,
 * silent judge, in-memory store) and formats step-by-step plain-language results.
 */
import { parse, stringify } from "yaml";
import { buildRuntimeRegistry } from "../agents/index.js";
import { openGame, type Game, type PressResult } from "../game.js";
import {
  buildLibrary,
  findType,
  loadPackage,
  LOCK_FILE,
} from "../items/index.js";
import { readWhen } from "../items/trigger-read.js";
import { resolveCond } from "../items/trigger-resolve.js";
import { memoryStore, silentJudge } from "../memory-store.js";
import {
  describeCondition,
  flatText,
  type PlainLanguage,
} from "../rules/index.js";
import { Draft, foldLog } from "../state/index.js";
import { evaluateCondition, isEventTrigger } from "../triggers/index.js";
import {
  NONE,
  PLAYER,
  type Json,
  type Library,
  type LoadedPackage,
  type LogEntry,
  type LogEvent,
  type Model,
  type PackageCode,
  type PackageFiles,
  type TypeItem,
} from "../types.js";
import { isRecord, sameJson } from "../values.js";
import { say } from "./choices.js";
import {
  CODE_FILE,
  validatePluginCode,
  type AuthorExample,
  type ExampleStep,
} from "./example-schema.js";
import { GENERATED_PACKAGE_FILE } from "./types.js";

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
  /** Present when the actual outcome disagrees with the example's expectation. */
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

/** Returns a copy of `lockYaml` with every translated rule/effect confirmed in memory only. */
export function confirmLockInMemory(lockYaml: string): string {
  const doc = parse(lockYaml) as unknown;
  if (!isRecord(doc)) return lockYaml;
  const mark = (list: Json | undefined) =>
    Array.isArray(list)
      ? list.map((e) =>
          isRecord(e) && e.missing === undefined
            ? { ...e, confirmed: true }
            : e,
        )
      : list;
  return stringify(
    {
      ...doc,
      ...(doc.rules !== undefined ? { rules: mark(doc.rules) } : {}),
      ...(doc.effects !== undefined ? { effects: mark(doc.effects) } : {}),
    },
    YAML_OPTS,
  );
}

/** Builds a tiny synthetic world package for a generic plugin's example `items`. */
function buildMiniWorld(
  rawItems: readonly Readonly<Record<string, Json>>[] | undefined,
  types: readonly TypeItem[],
): LoadedPackage {
  const items = rawItems ? [...rawItems] : [];
  let start = items.find((i) => i.type === "place" && typeof i.id === "string")
    ?.id as string | undefined;
  if (!start) {
    start = "room";
    items.unshift({ type: "place", id: start, name: "Room" });
  }
  const lockEffects: Record<string, Json>[] = [];
  const cleanItems = items.map((raw) => {
    const rawType = typeof raw.type === "string" ? raw.type.trim() : "";
    const found = rawType ? findType(types, rawType, EXAMPLE_WORLD) : undefined;
    if (!found?.ok) return raw;
    const after = Object.entries(found.type.fields).find(
      ([, spec]) => spec.means === "event",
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
  const pkgYaml = stringify(
    {
      kind: "world",
      id: EXAMPLE_WORLD,
      name: "Example",
      start,
      items: cleanItems,
    },
    YAML_OPTS,
  );
  const files = new Map<string, string>([[GENERATED_PACKAGE_FILE, pkgYaml]]);
  if (lockEffects.length > 0)
    files.set(LOCK_FILE, stringify({ effects: lockEffects }, YAML_OPTS));
  return loadPackage(files);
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
  const rawLock = files.get(LOCK_FILE);
  if (rawLock !== undefined) files.set(LOCK_FILE, confirmLockInMemory(rawLock));
  if (options.code !== undefined) files.set(CODE_FILE, "");
  const targetPkg = loadPackage(files);
  const pkgId = targetPkg.info?.id ?? "package";

  const codeMap = new Map<string, PackageCode>(options.withCode ?? []);
  if (options.code !== undefined) {
    const syntaxErr = validatePluginCode(options.code);
    if (syntaxErr) return failAll(syntaxErr);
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
  const isExt =
    !isWorld &&
    Boolean(
      withWorld?.info && targetPkg.info?.needs.includes(withWorld.info.id),
    );
  const worldId = isWorld ? pkgId : isExt ? withWorld!.info!.id : EXAMPLE_WORLD;

  const reports: ExampleReport[] = [];
  const failures: string[] = [];
  for (const ex of examples) {
    const packages = isWorld
      ? [targetPkg, ...withPlugins]
      : isExt
        ? [withWorld!, targetPkg, ...withPlugins]
        : [buildMiniWorld(ex.items, allTypes), targetPkg, ...withPlugins];
    const report = await runOneExample(ex, {
      packages,
      code: codeMap,
      pkgId,
      worldId,
      lang,
    });
    reports.push(report);
    if (report.setupError) {
      failures.push(`example "${ex.title}": ${report.setupError}`);
    } else {
      report.steps.forEach((s, i) => {
        if (s.mismatch)
          failures.push(
            `example "${ex.title}" step ${i + 1} (${s.action}): ${s.mismatch} (actual: ${s.outcome})`,
          );
      });
    }
  }
  return { reports, failures };
}

interface QueuedCall {
  readonly tool: string;
  readonly input: Json;
  readonly lookRef?: string;
  looked?: boolean;
  called?: boolean;
  reply?: string;
}

async function runOneExample(
  ex: AuthorExample,
  ctx: {
    readonly packages: readonly LoadedPackage[];
    readonly code: ReadonlyMap<string, PackageCode>;
    readonly pkgId: string;
    readonly worldId: string;
    readonly lang: PlainLanguage;
  },
): Promise<ExampleReport> {
  const { packages, code, pkgId, worldId, lang } = ctx;
  const fail = (setupError: string): ExampleReport => ({
    title: ex.title,
    setupError,
    steps: [],
  });
  const fatal = buildLibrary(packages, { code }).problems.find(
    (p) =>
      p.level === "error" &&
      (p.package === pkgId || p.package === worldId || !p.package),
  );
  if (fatal)
    return fail(`${fatal.item ? `${fatal.item}: ` : ""}${fatal.message}`);

  let queued: QueuedCall | null = null;
  const emptySettle = () => ({
    text: "",
    toolCalls: [{ id: "s0", name: "settle", input: { events: [], held: [] } }],
  });
  const host: Model = async (req) => {
    const last = req.messages.at(-1);
    if (queued?.called && last?.role === "tool" && queued.reply === undefined)
      queued.reply = last.text;
    const forced =
      typeof req.toolChoice === "object" ? req.toolChoice.tool : undefined;
    if (queued && !queued.called) {
      if (queued.tool !== "settle" && forced === "settle") return emptySettle();
      if (
        queued.lookRef &&
        !queued.looked &&
        !req.tools.some((t) => t.name === queued!.tool)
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
    return forced === "settle"
      ? emptySettle()
      : { text: "Done.", toolCalls: [] };
  };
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
      models: { host, keeper, judge: silentJudge },
      language: lang === "zh" ? "zh-CN" : "en",
    });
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
    if (!started.ok) {
      return fail(
        started.problems.find((p) => p.level === "error")?.message ??
          "opening turn failed",
      );
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const registry = buildRuntimeRegistry(g.library);
  const playQueued = async (tool: string, input: Json, lookRef?: string) => {
    queued = { tool, input, lookRef };
    const settled = await (await g.play([{ text: "step" }])).settled;
    const reply = queued.reply ?? "";
    queued = null;
    return {
      reply,
      error: settled.problems.find((p) => p.level === "error")?.message,
    };
  };

  const steps: ExampleStepReport[] = [];
  for (const step of ex.steps) {
    const beforeLen = (await store.read("ex")).entries.length;
    steps.push(
      await runStep(step, {
        g,
        store,
        beforeLen,
        pkgId,
        worldId,
        lang,
        registry,
        playQueued,
        clearQueued: () => (queued = null),
      }),
    );
  }
  return { title: ex.title, steps };
}

interface StepContext {
  readonly g: Game;
  readonly store: ReturnType<typeof memoryStore>;
  readonly beforeLen: number;
  readonly pkgId: string;
  readonly worldId: string;
  readonly lang: PlainLanguage;
  readonly registry: ReturnType<typeof buildRuntimeRegistry>;
  readonly playQueued: (
    tool: string,
    input: Json,
    lookRef?: string,
  ) => Promise<{ readonly reply: string; readonly error?: string }>;
  readonly clearQueued: () => void;
}

async function runStep(
  step: ExampleStep,
  ctx: StepContext,
): Promise<ExampleStepReport> {
  const { g, store, beforeLen, pkgId, worldId, lang, registry } = ctx;
  const lib = g.library;
  const label = (ref: string) => nameOf(ref, lib, lang);
  const item = (raw: string) => resolveItemRef(raw, lib, worldId, pkgId);
  const t = (zh: string, en: string) => say(lang, zh, en);

  let action = "";
  let refused = false;
  let reason: string | undefined;
  let toolCheck:
    | {
        readonly kind: "give" | "change";
        readonly reply: string;
        readonly error?: string;
      }
    | {
        readonly kind: "event" | "call";
        readonly ref: string;
        readonly reply: string;
        readonly error?: string;
      }
    | undefined;

  if (step.press) {
    const viewRef = resolvePanelRef(step.press.view, lib, pkgId);
    const itemRef = item(step.press.item);
    const viewItem = lib.items.get(viewRef);
    const btn = viewItem?.type === "view" ? viewItem.button?.text : undefined;
    action = btn
      ? t(
          `在「${label(viewRef)}」点「${label(itemRef)}」的「${btn}」`,
          `Press "${btn}" on ${label(itemRef)} (${label(viewRef)})`,
        )
      : t(
          `在「${label(viewRef)}」点「${label(itemRef)}」`,
          `Press ${label(itemRef)} (${label(viewRef)})`,
        );
    const pr = await g.press({ view: viewRef, item: itemRef });
    if (!pr.ok) {
      refused = true;
      reason = formatPressRefusal(pr, lib, lang);
    }
  } else if (step.give) {
    const { thing, from, to, count = 1 } = step.give;
    action = t(
      `${label(item(from))} → ${label(item(to))} ${label(item(thing))} ×${count}`,
      `${label(item(from))} -> ${label(item(to))}: ${count} ${label(item(thing))}`,
    );
    toolCheck = {
      kind: "give",
      ...(await ctx.playQueued("give", {
        gives: [{ thing, from, to, count }],
        why: "example",
      })),
    };
  } else if (step.change) {
    action = t(
      `修改「${label(item(step.change.state))}」`,
      `Change ${label(item(step.change.state))}`,
    );
    toolCheck = {
      kind: "change",
      ...(await ctx.playQueued("change", {
        changes: [{ ...step.change, why: "example" }],
      })),
    };
  } else if (step.event !== undefined) {
    const evRef = resolveEventRef(step.event, lib, worldId, pkgId);
    const trig = evRef ? lib.triggers.get(evRef) : undefined;
    action = t(
      `发生「${flatText(trig?.event ?? trig?.name ?? step.event)}」`,
      `Event "${flatText(trig?.event ?? trig?.name ?? step.event)}"`,
    );
    if (!evRef || !trig) {
      refused = true;
      reason = `unknown event "${step.event}"`;
    } else {
      const caseNum =
        typeof step.case === "number"
          ? step.case
          : typeof step.case === "string"
            ? trig.outcomes.findIndex((o) => o.if === step.case) + 1 || -1
            : undefined;
      if (caseNum === -1) {
        refused = true;
        reason = `unknown case "${step.case}"`;
      } else {
        const res = await ctx.playQueued("settle", {
          events: [
            {
              event: evRef,
              happened: true,
              ...(caseNum !== undefined ? { case: caseNum } : {}),
              because: "example",
            },
          ],
          held: [],
        });
        toolCheck = { kind: "event", ref: evRef, ...res };
      }
    }
  } else if (step.call !== undefined) {
    const rtRef = step.call.includes("#") ? step.call : `${pkgId}#${step.call}`;
    const toolName = registry.toolNameOf.get(rtRef);
    action = t(`调用「${step.call}」`, `Call "${step.call}"`);
    if (!toolName) {
      refused = true;
      reason = `unknown call runtime "${step.call}"`;
    } else {
      const res = await ctx.playQueued(toolName, step.input ?? {}, rtRef);
      toolCheck = { kind: "call", ref: rtRef, ...res };
    }
  } else {
    const turns = step.wait ?? 1;
    action = t(
      `经过 ${turns} 回合`,
      `Wait ${turns} ${turns === 1 ? "turn" : "turns"}`,
    );
    for (let i = 0; i < turns; i++) {
      ctx.clearQueued();
      await (
        await g.play([{ text: "wait" }])
      ).settled;
    }
  }

  const allEntries = (await store.read("ex")).entries;
  const stepEvents = allEntries.slice(beforeLen).map((e) => e.event);
  let callOutput: Json | undefined;
  if (toolCheck?.kind === "give" || toolCheck?.kind === "change") {
    if (
      !stepEvents.some((e) => e.type === toolCheck.kind) &&
      /^(?:Refused\b|Error:)/.test(toolCheck.reply)
    ) {
      refused = true;
      reason = toolCheck.error ?? stripPrefix(toolCheck.reply);
    }
  } else if (toolCheck?.kind === "event") {
    const fired = stepEvents.some(
      (e) =>
        e.type === "trigger" &&
        e.trigger === toolCheck.ref &&
        e.status === "fired",
    );
    if (!fired) {
      refused = true;
      const trigRef = stepEvents.find(
        (e) =>
          e.type === "trigger" &&
          e.trigger === toolCheck.ref &&
          e.status === "refused",
      );
      reason =
        (trigRef?.type === "trigger" && trigRef.reason) ||
        toolCheck.error ||
        stripPrefix(toolCheck.reply.split("\n")[0] ?? "");
    }
  } else if (toolCheck?.kind === "call") {
    const callEv = stepEvents.find(
      (e) => e.type === "call" && e.runtime === toolCheck.ref,
    );
    if (callEv?.type === "call") callOutput = callEv.output;
    else {
      refused = true;
      reason = toolCheck.error ?? stripPrefix(toolCheck.reply);
    }
  }

  const effects = summarizeEvents(stepEvents, lib, lang);
  const shownEffects = effects === action ? "" : effects;
  const callText =
    callOutput !== undefined ? formatCallOutput(callOutput) : undefined;
  const outcome = refused
    ? t(`拒绝：${reason || "无法执行"}`, `refused: ${reason || "not allowed"}`)
    : [callText, shownEffects].filter(Boolean).join("; ") || t("成功", "ok");

  const mismatches = checkExpectations({
    step,
    refused,
    reason,
    callOutput,
    allEntries,
    lib,
    pkgId,
    worldId,
    lang,
  });
  return {
    action,
    outcome,
    ...(mismatches.length > 0 ? { mismatch: mismatches.join("; ") } : {}),
  };
}

function checkExpectations(opts: {
  readonly step: ExampleStep;
  readonly refused: boolean;
  readonly reason: string | undefined;
  readonly callOutput: Json | undefined;
  readonly allEntries: readonly LogEntry[];
  readonly lib: Library;
  readonly pkgId: string;
  readonly worldId: string;
  readonly lang: PlainLanguage;
}): string[] {
  const {
    step,
    refused,
    reason,
    callOutput,
    allEntries,
    lib,
    pkgId,
    worldId,
    lang,
  } = opts;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const out: string[] = [];
  if ((step.refused === true) !== refused) {
    out.push(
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
    if (!isRecord(callOutput)) {
      out.push(
        t(
          `返回值不符合预期（实际：${formatCallOutput(callOutput ?? null)}）`,
          `expected object return matching ${formatCallOutput(step.returns)}, got ${formatCallOutput(callOutput ?? null)}`,
        ),
      );
    } else {
      for (const [k, expected] of Object.entries(step.returns)) {
        if (!sameJson(callOutput[k], expected))
          out.push(
            t(
              `返回 ${k} 预期为 ${JSON.stringify(expected)}，实际为 ${JSON.stringify(callOutput[k])}`,
              `expected ${k} = ${JSON.stringify(expected)}, got ${JSON.stringify(callOutput[k])}`,
            ),
          );
      }
    }
  }
  if (step.then !== undefined) {
    const parseErrs: string[] = [];
    const cond = readWhen(step.then, (m) => (parseErrs.push(m), undefined));
    const tryResolve = (from: string) => {
      const errs: string[] = [];
      const res = cond
        ? resolveCond(
            cond,
            {
              from,
              kind: "plugin",
              needs: new Set(lib.packages.map((p) => p.id)),
              library: lib,
            },
            (m) => (errs.push(m), undefined),
          )
        : undefined;
      return { res, errs };
    };
    let attempt = tryResolve(worldId);
    if (attempt.errs.length > 0 && pkgId !== worldId) {
      const alt = tryResolve(pkgId);
      if (alt.errs.length === 0) attempt = alt;
    }
    const errs = [...parseErrs, ...attempt.errs];
    if (errs.length > 0 || !attempt.res) {
      out.push(`invalid condition: ${errs.join("; ")}`);
    } else {
      const state = foldLog(allEntries);
      if (
        evaluateCondition(attempt.res, new Draft(lib, state, state.turn)) !==
        true
      ) {
        const expected = describeCondition(attempt.res, {
          packageId: worldId,
          library: lib,
          language: lang,
        });
        out.push(t(`当初预期：${expected}`, `expected: ${expected}`));
      }
    }
  }
  return out;
}

/** Renders example run reports in plain language for the `covel create` checklist. */
export function formatExampleReports(
  reports: readonly ExampleReport[],
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const lines: string[] = [];
  for (const r of reports) {
    lines.push(say(lang, `${flatText(r.title)}：`, `${flatText(r.title)}:`));
    if (r.setupError) {
      lines.push(
        `  ${t(`无法运行：${flatText(r.setupError)}`, `Could not run: ${flatText(r.setupError)}`)}`,
      );
      continue;
    }
    r.steps.forEach((s, i) => {
      const flag = s.mismatch
        ? t(
            ` [与预期不符：${s.mismatch}]`,
            ` [did not match expected: ${s.mismatch}]`,
          )
        : "";
      lines.push(`  ${i + 1}. ${s.action} — ${s.outcome}${flag}`);
    });
  }
  return lines;
}

const stripPrefix = (text: string): string =>
  text.replace(/^(?:Refused(?:\s+[^:]+)?|Error):\s*/i, "").trim();

const nameOf = (ref: string, lib: Library, lang: PlainLanguage): string =>
  ref === PLAYER
    ? say(lang, "玩家", "Player")
    : ref === NONE
      ? say(lang, "消耗", "none")
      : flatText(lib.items.get(ref)?.name ?? ref);

const resolveItemRef = (
  raw: string,
  lib: Library,
  worldId: string,
  pkgId: string,
): string =>
  raw === PLAYER || raw === NONE || lib.items.has(raw)
    ? raw
    : lib.items.has(`${worldId}#${raw}`)
      ? `${worldId}#${raw}`
      : lib.items.has(`${pkgId}#${raw}`)
        ? `${pkgId}#${raw}`
        : raw;

const resolvePanelRef = (raw: string, lib: Library, pkgId: string): string =>
  lib.items.has(raw)
    ? raw
    : lib.items.has(`${pkgId}#${raw}`)
      ? `${pkgId}#${raw}`
      : ([...lib.items.values()].find((i) => i.type === "view" && i.id === raw)
          ?.ref ?? raw);

function resolveEventRef(
  raw: string,
  lib: Library,
  worldId: string,
  pkgId: string,
): string | undefined {
  for (const cand of [raw, `${worldId}#${raw}`, `${pkgId}#${raw}`]) {
    if (lib.triggers.has(cand)) return cand;
  }
  const hits = [...lib.triggers.values()].filter(
    (tr) => isEventTrigger(tr) && tr.id === raw,
  );
  return hits.length === 1 ? hits[0]!.ref : undefined;
}

function formatPressRefusal(
  pr: Extract<PressResult, { readonly ok: false }>,
  lib: Library,
  lang: PlainLanguage,
): string {
  if (pr.reason) return flatText(pr.reason);
  if (pr.lacking?.length) {
    return pr.lacking
      .map((s) =>
        say(
          lang,
          `${nameOf(s.who, lib, lang)}缺少 ${nameOf(s.thing, lib, lang)} ×${s.missing}`,
          `${nameOf(s.who, lib, lang)} is short ${s.missing} ${nameOf(s.thing, lib, lang)}`,
        ),
      )
      .join(say(lang, "；", "; "));
  }
  const map: Record<string, readonly [string, string]> = {
    used: ["已经用过", "already used"],
    condition: ["条件不满足", "condition not met"],
    unfinished: ["步骤还没完成", "not finished yet"],
    unconfirmed: ["还没确认", "not confirmed yet"],
  };
  return map[pr.refusal] ? say(lang, ...map[pr.refusal]!) : pr.refusal;
}

function summarizeEvents(
  events: readonly LogEvent[],
  lib: Library,
  lang: PlainLanguage,
): string {
  const parts: string[] = [];
  for (const e of events) {
    if (e.type === "give") {
      for (const g of e.gives)
        parts.push(
          say(
            lang,
            `${nameOf(g.from, lib, lang)} → ${nameOf(g.to, lib, lang)} ${nameOf(g.thing, lib, lang)} ×${g.count}`,
            `${nameOf(g.from, lib, lang)} -> ${nameOf(g.to, lib, lang)}: ${g.count} ${nameOf(g.thing, lib, lang)}`,
          ),
        );
    } else if (e.type === "change") {
      const who = e.change.key ? `[${nameOf(e.change.key, lib, lang)}]` : "";
      parts.push(
        `${nameOf(e.change.state, lib, lang)}${who} = ${JSON.stringify(e.change.after)}`,
      );
    } else if (e.type === "notice") {
      parts.push(flatText(e.text));
    }
  }
  return parts.join(say(lang, "；", "; "));
}

const formatCallOutput = (output: Json): string =>
  isRecord(output)
    ? Object.entries(output)
        .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
        .join(", ")
    : String(output);
