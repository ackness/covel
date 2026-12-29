import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, view, type BlockInput, type Ctx, type Json } from "#kernel";
import { clipText, MAX_CONTEXT, MAX_INPUT } from "#contracts/agent";
import { messageChars, model, type Message } from "#contracts/model";
import { relations } from "#contracts/relations";
import { studio, studioKindSchema, studioPatchSchema, type StudioHost, type StudioMeta, type StudioPatch, type StudioPreviewResult } from "#contracts/studio";
import { formatWatchLine, signals, watch, watchIdSchema } from "#contracts/watch";

const MAX_TOOL_ROUNDS = 120;
const MAX_HISTORY = 40;
const MAX_LOOP_CHARS = 140_000;

const readGuideArgs = z.strictObject({ topic: z.string().min(1), section: z.string().optional() });
const inspectSchemaArgs = z.strictObject({ id: z.string().min(1) });
const listFilesArgs = z.strictObject({});
const readFileArgs = z.strictObject({ path: z.string().min(1), startLine: z.int().min(1).optional(), endLine: z.int().min(1).optional() });
const editFilesArgs = z.strictObject({
  changes: z.array(studioPatchSchema).min(1).max(48),
  nextIdeas: z.array(z.string().trim().min(1).max(140)).max(4).optional(),
});
const trackReqArgs = z.strictObject({
  id: watchIdSchema.optional(),
  requirement: z.string().trim().min(1).max(240).optional(),
  endWhen: z.string().trim().max(240).optional(),
  resolve: z.boolean().default(false),
  reason: z.string().trim().max(240).default(""),
});

const settings = z.strictObject({
  kind: studioKindSchema.default("world"),
  slug: z.string().min(1),
  language: z.string().min(1).default("en"),
  sessionId: z.string().min(1),
  sourceSlug: z.string().optional(),
});

const state = {
  patches: appendOnly(studioPatchSchema),
  history: appendOnly(z.strictObject({ role: z.enum(["user", "assistant"]), text: z.string() })),
  ideas: z.array(z.string()).default([]),
  lastProblems: z.array(z.string()).default([]),
  checked: z.boolean().default(false),
  lastPlaytest: z.strictObject({ ok: z.boolean(), opening: z.string(), problems: z.array(z.string()) }).nullable().default(null),
  lastDryRun: z.strictObject({ ok: z.boolean(), digest: z.string(), summary: z.string(), problems: z.array(z.string()) }).nullable().default(null),
};

const uses = { model, watches: every(watch) };
type C = Ctx<typeof uses, typeof state, typeof settings>;

function metaOf(ctx: C): StudioMeta {
  const { kind, slug, language, sessionId, sourceSlug } = ctx.settings;
  return { kind, slug, language, sessionId, ...(sourceSlug ? { sourceSlug } : {}) };
}

function defaultIdeas(ctx: C, meta: StudioMeta, problems: readonly string[], preview: StudioPreviewResult, hasBook: boolean): string[] {
  if (problems.length > 0) return [ctx.t("idea_fix_problems"), ctx.t("idea_review_files")];
  if (meta.kind === "theme") return [ctx.t("idea_theme_palette"), ctx.t("idea_theme_settings"), ctx.t("idea_theme_light")];
  if (meta.kind === "plugin") return [ctx.t("idea_plugin_mechanic"), ctx.t("idea_plugin_texts"), ctx.t("idea_plugin_dryrun")];
  if (hasBook && preview.fileCount <= 2) return [ctx.t("idea_book_role"), ctx.t("idea_book_plot"), ctx.t("idea_book_visual")];
  const out: string[] = [];
  if (!preview.plugins.includes("official.relations")) out.push(ctx.t("idea_add_relations"));
  if (!preview.plugins.includes("official.sheet") && !preview.plugins.includes("official.plot")) out.push(ctx.t("idea_add_systems"));
  if (!preview.plugins.includes("official.character")) out.push(ctx.t("idea_add_character"));
  if (preview.fileCount <= 2) out.push(ctx.t("idea_enrich_world"));
  out.push(ctx.t("idea_playtest"));
  return out.slice(0, 3);
}

const toolDef = (name: string, description: string, schema: z.ZodType) => ({ name, description, input: z.toJSONSchema(schema, { io: "input" }) as Json });
const STUDIO_TOOLS = [
  toolDef("read_guide", "Read authoritative Covel authoring guides, skills, or starter templates by logical topic and optional heading filter.", readGuideArgs),
  toolDef("inspect_schema", "Inspect the exact JSON Schema of any official plugin or manifest (world.manifest, theme.manifest, plugin.manifest). Pass \"list\" to see all ids.", inspectSchemaArgs),
  toolDef("list_files", "List all current draft text files and static binary assets (filename, kind, byte size).", listFilesArgs),
  toolDef("read_file", "Read a text file in the current draft (optional 1-based startLine/endLine).", readFileArgs),
  toolDef("edit_files", "Atomically create, update, or delete (content: null) text files in the draft, immediately running pack validation and returning diagnostics. Optionally pass up to 3 concise nextIdeas in the user's language.", editFilesArgs),
  toolDef("track_requirement", "Record, update, or complete a persistent authoring requirement on this draft (e.g. bilingual files, light mode, theme settings). Requirements cannot be marked completed while draft validation has problems.", trackReqArgs),
];

function systemPrompt(ctx: C, meta: StudioMeta, host: StudioHost): string {
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  return ctx.t("prompt_system", {
    kind: meta.kind, slug: meta.slug, packLanguage: meta.language, language,
    kindRule: ctx.t(`prompt_kind_${meta.kind}`), guideCatalog: host.guideCatalog(meta),
  });
}

function demoFallbackPatch(meta: StudioMeta, patches: readonly StudioPatch[], host: StudioHost, text: string): StudioPatch {
  const safeNote = text.trim().replace(/\*\//g, "* /").replace(/[\r\n]+/g, " ");
  const existing = new Set(host.listFiles(meta, patches).filter((f) => f.kind === "text").map((f) => f.path));
  const preferred = meta.kind === "theme" ? "theme.css" : meta.kind === "plugin" ? "index.ts" : `world.${meta.language}.md`;
  const path = existing.has(preferred)
    ? preferred
    : (meta.kind === "world" ? ([...existing].find((p) => /^world\.[^.]+\.md$/.test(p)) ?? preferred) : preferred);
  const cur = existing.has(path) ? host.readFileRaw(meta, patches, path).trimEnd() : "";
  const tail = meta.kind === "theme" ? `\n/* studio-note: ${safeNote} */\n` : meta.kind === "plugin" ? `\n// studio-note: ${safeNote}\n` : `${cur ? "\n\n" : ""}<!-- studio-note -->\n${text.trim()}\n`;
  return { path, content: `${cur}${tail}` };
}

function stripRawToolMarkup(text: string): string {
  return text
    .replace(/<[\uFF5C|]\s*DSML\s*[\uFF5C|][\s\S]*$/gi, "")
    .replace(/<(?:tool_call|function_calls|invoke)\b[\s\S]*?<\/(?:tool_call|function_calls|invoke)>/gi, "")
    .replace(/<(?:tool_call|function_calls|invoke)\b[\s\S]*$/gi, "")
    .trim();
}

function summarizeCalls(calls: readonly { name: string; input: Json }[]): string {
  return calls
    .map((c) => {
      const arg = c.input && typeof c.input === "object" && !Array.isArray(c.input)
        ? (c.input.path ?? c.input.topic ?? c.input.id ?? (Array.isArray(c.input.changes) ? `${c.input.changes.length} file(s)` : ""))
        : "";
      return arg ? `${c.name}(${String(arg)})` : c.name;
    })
    .join(", ");
}

type StudioTurn = {
  ctx: C; host: StudioHost; meta: StudioMeta; patches: StudioPatch[]; applied: StudioPatch[];
  pendingResolves: { id: string; reason: string }[]; latestProblems: string[]; nextIdeas?: string[]; editFailed: boolean;
  noteStep: (line: string) => Promise<void>;
};

async function runStudioTool(turn: StudioTurn, call: { name: string; input: Json }): Promise<Json> {
  const { ctx, host, meta, patches, applied, pendingResolves, noteStep } = turn;
  let rawInput: unknown = call.input;
  if (typeof call.input === "string") try { rawInput = JSON.parse(call.input); } catch {}
  const failEdit = (error: string): Json => {
    turn.editFailed = true;
    pendingResolves.length = 0;
    return { ok: false, error };
  };
  try {
    switch (call.name) {
      case "read_guide": {
        const args = readGuideArgs.parse(rawInput);
        await noteStep(ctx.t("progress_guide", { topic: args.section ? `${args.topic}#${args.section}` : args.topic }));
        return host.readGuide(meta, args.topic, args.section);
      }
      case "inspect_schema": {
        const args = inspectSchemaArgs.parse(rawInput);
        await noteStep(ctx.t("progress_schema", { id: args.id }));
        return await host.inspectSchema(args.id);
      }
      case "list_files":
        listFilesArgs.parse(rawInput ?? {});
        await noteStep(ctx.t("progress_files"));
        return host.listFiles(meta, patches);
      case "read_file": {
        const args = readFileArgs.parse(rawInput);
        await noteStep(ctx.t("progress_read", { path: args.path }));
        return host.readFile(meta, patches, args.path, args.startLine, args.endLine);
      }
      case "edit_files": {
        const args = editFilesArgs.parse(rawInput);
        await noteStep(ctx.t("progress_edit", { count: args.changes.length }));
        const rejected = host.validateEdit(meta, patches, args.changes);
        if (rejected) return failEdit(rejected);
        const checked = await host.checkDraft(meta, [...patches, ...args.changes]);
        patches.push(...args.changes);
        applied.push(...args.changes);
        if (args.nextIdeas?.length) turn.nextIdeas = args.nextIdeas;
        turn.latestProblems = checked.problems;
        turn.editFailed = !checked.ok;
        if (!checked.ok) pendingResolves.length = 0;
        await noteStep(ctx.t(checked.ok ? "progress_check_ok" : "progress_check_issues", { count: checked.problems.length }));
        return { ok: checked.ok, edited: args.changes.map((c) => c.path), problems: checked.problems, files: host.listFiles(meta, patches).map((f) => f.path) };
      }
      case "track_requirement": {
        const args = trackReqArgs.parse(rawInput);
        const watchSvc = ctx.use.watches[0];
        if (!watchSvc) return { ok: false, error: "Requirement tracking is not enabled in this session" };
        if (args.resolve) {
          if (!args.id) return { ok: false, error: "id is required to complete a requirement" };
          if (turn.latestProblems.length > 0 || turn.editFailed) return { ok: false, error: "Cannot mark requirement completed while draft validation has problems" };
          if (!(await watchSvc.list({ target: "draft" })).some((r) => r.id === args.id)) return { ok: false, error: `No active requirement "${args.id}"` };
          pendingResolves.push({ id: args.id, reason: args.reason });
          await noteStep(ctx.t("progress_req_done", { id: args.id }));
          return { ok: true, pending: true, id: args.id };
        }
        if (!args.requirement) return { ok: false, error: "requirement text is required" };
        await noteStep(ctx.t("progress_req_save"));
        const record = await watchSvc.publish({ ...(args.id ? { id: args.id } : {}), target: "draft", state: args.requirement, ...(args.endWhen !== undefined ? { endWhen: args.endWhen } : {}) });
        return { ok: true, record };
      }
      default:
        return { ok: false, error: `Unknown tool ${call.name}` };
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return call.name === "edit_files" ? failEdit(error) : { ok: false, error };
  }
}

/** Conversational Pack Studio agent running inside an isolated Studio kernel (zero disk write authority). */
export function studioPlugin(host: StudioHost) {
  return definePlugin({ id: "official.studio", uses, state, settings })
    .provide(main, {
      async takeOver(_, ctx) {
        const meta = metaOf(ctx);
        const patches = await ctx.state.get("patches");
        const checked = await host.checkDraft(meta, patches);
        await ctx.state.set("lastProblems", checked.problems);
        await ctx.state.set("checked", true);
        const files = host.listFiles(meta, patches);
        const book = meta.kind === "world" ? host.readBook(meta) : null;
        await ctx.show({
          type: "text",
          text: book
            ? { key: "welcome_book_world", values: { slug: meta.slug, title: book.title, chapters: book.chapters.length, files: files.length } }
            : { key: meta.sourceSlug ? "welcome_from" : `welcome_blank_${meta.kind}`, values: { slug: meta.slug, source: meta.sourceSlug ?? "", files: files.length } },
        });
        return null;
      },
      async respond({ text }, ctx) {
        await ctx.emit("narration", "generating_story");
        const meta = metaOf(ctx);
        const patches = [...(await ctx.state.get("patches"))];
        const past = (await ctx.state.get("history")).slice(-MAX_HISTORY);
        const files = host.listFiles(meta, patches);
        const problems = await ctx.state.get("lastProblems");
        const activeReqs = ctx.use.watches[0] ? await ctx.use.watches[0].list({ target: "draft" }) : [];
        const reqSummary = activeReqs.length > 0 ? `\n[requirements]\n${activeReqs.map(formatWatchLine).join("\n")}` : "";
        const snapshotSummary = `[draft slug=${meta.slug} kind=${meta.kind} lang=${meta.language} files=${files.map((f) => f.path).join(",")}${problems.length ? ` problems=${problems.length}` : " check=ok"}]${reqSummary}`;
        // Append the latest draft snapshot to the tail of the current user message and persist it verbatim so cross-turn prefixes stay byte-identical.
        const userMessage = `${text}\n\n${snapshotSummary}`;

        const messages: Message[] = [
          { role: "system", text: systemPrompt(ctx, meta, host) },
          ...past.map((h) => ({ role: h.role, text: h.text })),
          { role: "user", text: userMessage },
        ];

        const trace: string[] = [];
        const turn: StudioTurn = {
          ctx, host, meta, patches, applied: [], pendingResolves: [], latestProblems: problems, editFailed: false,
          noteStep: async (line) => { trace.push(line); await ctx.preview(`- ${line}\n`); },
        };
        let finalReply = "";

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          if (ctx.signal.aborted) throw fail("cancelled", "Stopped");
          const reply = await ctx.use.model.text({ purpose: "author", messages, tools: STUDIO_TOOLS, preview: false });
          if (reply.model === "demo" && reply.toolCalls.length === 0) {
            const patch = demoFallbackPatch(meta, patches, host, text);
            if (!host.validateEdit(meta, patches, [patch])) {
              patches.push(patch);
              turn.applied.push(patch);
              turn.latestProblems = (await host.checkDraft(meta, patches)).problems;
            }
            finalReply = ctx.t("demo_updated", { slug: meta.slug, count: turn.applied.length });
            break;
          }
          if (reply.toolCalls.length === 0) {
            finalReply = stripRawToolMarkup(reply.text);
            break;
          }

          const results: { name: string; result: Json }[] = [];
          for (const call of reply.toolCalls) {
            if (ctx.signal.aborted) throw fail("cancelled", "Stopped");
            results.push({ name: call.name, result: await runStudioTool(turn, call) });
          }

          messages.push(
            { role: "assistant", text: `[Executed tools: ${summarizeCalls(reply.toolCalls)}]` },
            { role: "user", text: `[Tool results]\n${JSON.stringify(results)}` },
          );
          let totalChars = messageChars(messages);
          for (let i = 1; totalChars > MAX_LOOP_CHARS && i < messages.length - 12; i++) {
            const msg = messages[i]!;
            if (msg.role === "user" && msg.text.startsWith("[Tool results]\n") && msg.text.length > 400) {
              totalChars -= msg.text.length - 80;
              messages[i] = { role: "user", text: `[Tool results compacted (${msg.text.length} chars); call read_file if needed]` };
            }
          }
          if (round === MAX_TOOL_ROUNDS - 1) {
            messages.push({ role: "user", text: ctx.t("prompt_closing_summary") });
            const closing = await ctx.use.model.text({ purpose: "author", messages, preview: false });
            finalReply = stripRawToolMarkup(closing.text);
          }
        }
        const { applied, pendingResolves, latestProblems, nextIdeas, editFailed } = turn;
        if (!finalReply) {
          finalReply = applied.length > 0
            ? ctx.t("done_edited", { count: applied.length, issues: latestProblems.length })
            : ctx.t("done_default");
        }

        for (const p of applied) await ctx.state.append("patches", p);
        await ctx.state.append("history", { role: "user", text: userMessage });
        await ctx.state.append("history", { role: "assistant", text: finalReply });
        await ctx.state.set("lastProblems", latestProblems);
        await ctx.state.set("checked", true);
        const watchSvc = ctx.use.watches[0];
        const canFinalizeReqs = latestProblems.length === 0 && !editFailed && Boolean(watchSvc);
        if (canFinalizeReqs) {
          for (const done of pendingResolves) {
            if ((await watchSvc!.list({ target: "draft" })).some((r) => r.id === done.id)) {
              await watchSvc!.resolve({ id: done.id, outcome: "completed", reason: done.reason });
            }
          }
        }
        if (applied.length > 0) {
          await ctx.state.set("lastPlaytest", null);
          await ctx.state.set("lastDryRun", null);
          if (canFinalizeReqs && (await watchSvc!.list({ target: "draft" })).length > 0) {
            await watchSvc!.review({
              context: clipText(`[edited]\n${applied.map((p) => p.path).join(", ")}\n\n[assistant]\n${finalReply}`, MAX_CONTEXT),
              input: clipText(text, MAX_INPUT),
              state: { checkOk: true, kind: meta.kind, slug: meta.slug, files: host.listFiles(meta, patches).map((f) => f.path) },
            });
          }
        }
        if (nextIdeas) await ctx.state.set("ideas", nextIdeas);
        else if (applied.length > 0) await ctx.state.set("ideas", []);
        await ctx.show({ type: "text", text: finalReply });
        if (trace.length > 0) await ctx.show({ type: "card", title: { key: "tool_trace_title" }, text: trace.map((s) => `- ${s}`).join("\n"), rows: [] });
        return null;
      },
    })
    .provide(studio, {
      async status(_, ctx) {
        const meta = metaOf(ctx);
        const patches = await ctx.state.get("patches");
        const problems = await ctx.state.get("lastProblems");
        const prev = await host.previewDraft(meta, patches, ctx.language);
        const isWorld = meta.kind === "world";
        return {
          ...meta, ok: problems.length === 0, problems, patches, files: host.listFiles(meta, patches),
          ...(prev.digest ? { digest: prev.digest } : {}), ...(prev.uses ? { uses: prev.uses } : {}),
          ...(prev.sensitive ? { sensitive: prev.sensitive } : {}), ...(prev.themeModes ? { themeModes: prev.themeModes } : {}),
          ...(prev.themeSettings ? { themeSettings: prev.themeSettings } : {}),
          ...(prev.worldTheme ? { worldTheme: prev.worldTheme } : {}),
          ...(prev.worldThemeSettings ? { worldThemeSettings: prev.worldThemeSettings } : {}),
          ...(isWorld ? { availableThemes: host.availableThemes(ctx.language), hasBook: host.hasBook(meta) } : {}),
        };
      },
      async readFile({ path }, ctx) {
        const meta = metaOf(ctx);
        return { path, content: host.readFileRaw(meta, await ctx.state.get("patches"), path) };
      },
      async patchFiles({ changes }, ctx) {
        const meta = metaOf(ctx);
        const patches = [...(await ctx.state.get("patches"))];
        const rejected = host.validateEdit(meta, patches, changes);
        if (rejected) throw fail("invalid_input", rejected);
        const res = await host.checkDraft(meta, [...patches, ...changes]);
        for (const p of changes) await ctx.state.append("patches", p);
        await ctx.state.set("lastProblems", res.problems);
        await ctx.state.set("checked", true);
        await ctx.state.set("lastPlaytest", null);
        await ctx.state.set("lastDryRun", null);
        if (res.problems.length > 0) await ctx.state.set("ideas", []);
        await ctx.show({
          type: "text",
          text: res.ok
            ? { key: "workbench_applied_ok", values: { files: changes.map((c) => c.path).join(", ") } }
            : { key: "workbench_applied_issues", values: { files: changes.map((c) => c.path).join(", "), count: res.problems.length } },
        });
        return res;
      },
      async book(input, ctx) {
        const meta = metaOf(ctx);
        return meta.kind === "world" ? host.readBook(meta, input?.chapter) : null;
      },
      async preview(_, ctx) {
        const meta = metaOf(ctx);
        const patches = await ctx.state.get("patches");
        const out = await host.previewDraft(meta, patches, ctx.language);
        return {
          status: out.status,
          panel: out.panel,
          problems: out.problems,
          ...(out.relationsPlugin ? { relationsPlugin: out.relationsPlugin } : {}),
        };
      },
      async check(_, ctx) {
        const meta = metaOf(ctx);
        const patches = await ctx.state.get("patches");
        const res = await host.checkDraft(meta, patches);
        await ctx.state.set("lastProblems", res.problems);
        await ctx.state.set("checked", true);
        await ctx.show({
          type: "text",
          text: res.ok ? { key: "check_ok" } : { key: "check_fail", values: { count: res.problems.length, details: res.problems.slice(0, 6).join("\n") } },
        });
        return res;
      },
      async playtest(input, ctx) {
        const meta = metaOf(ctx);
        if (meta.kind !== "world") throw fail("not_allowed", "Playtest is only available for world drafts");
        const patches = await ctx.state.get("patches");
        const res = await host.playtestDraft(meta, patches, ctx.language, Boolean(input?.useRealModel));
        await ctx.state.set("lastPlaytest", res);
        await ctx.show({
          type: "text",
          text: res.ok
            ? { key: "playtest_ok", values: { opening: res.opening.slice(0, 600) } }
            : { key: "playtest_fail", values: { details: res.problems.slice(0, 6).join("\n") } },
        });
        return res;
      },
      async dryRun({ confirmDigest }, ctx) {
        const meta = metaOf(ctx);
        if (meta.kind !== "plugin") throw fail("not_allowed", "Dry-run is only available for plugin drafts");
        const patches = await ctx.state.get("patches");
        const res = await host.dryRunDraft(meta, patches, confirmDigest, ctx.language);
        await ctx.state.set("lastDryRun", { ok: res.ok, digest: res.digest, summary: res.summary, problems: res.problems });
        await ctx.show({
          type: "text",
          text: res.ok
            ? { key: "dryrun_ok", values: { summary: res.summary } }
            : { key: "dryrun_fail", values: { details: res.problems.slice(0, 6).join("\n") } },
        });
        return res;
      },
    })
    .provide(signals, {
      async changed(_, ctx) {
        await ctx.state.set("ideas", []);
        return null;
      },
    })
    .provide(relations, {
      set: async () => { throw fail("not_allowed", "Use edit_files to edit draft relations"); },
      remove: async () => { throw fail("not_allowed", "Use edit_files to edit draft relations"); },
      async list(_, ctx) {
        const meta = metaOf(ctx);
        const patches = await ctx.state.get("patches");
        return (await host.previewDraft(meta, patches, ctx.language)).relations;
      },
    })
    .provide(view, {
      async show(_, ctx) {
        const meta = metaOf(ctx);
        const patches = await ctx.state.get("patches");
        const preview = await host.previewDraft(meta, patches, ctx.language);
        const checked = await ctx.state.get("checked");
        const problems = checked ? await ctx.state.get("lastProblems") : preview.problems;
        const lastPlaytest = await ctx.state.get("lastPlaytest");
        const lastDryRun = await ctx.state.get("lastDryRun");
        const customIdeas = await ctx.state.get("ideas");
        const hasBook = host.hasBook(meta);
        const ideas = customIdeas.length > 0 ? customIdeas : defaultIdeas(ctx, meta, problems, preview, hasBook);

        const rows: { name: string; value: string }[] = [
          { name: ctx.t(`row_slug_${meta.kind}`), value: meta.slug },
          { name: ctx.t("row_files"), value: String(preview.fileCount) },
        ];
        if (meta.kind === "world") rows.push({ name: ctx.t("row_plugins"), value: preview.plugins.map((p) => p.replace(/^official\./, "")).join(", ") || "-" });
        else if (meta.kind === "theme") {
          rows.push({ name: ctx.t("row_modes"), value: (preview.themeModes ?? ["dark"]).join(", ") });
          rows.push({ name: ctx.t("row_settings"), value: String(Object.keys(preview.themeSettings ?? {}).length) });
        } else {
          rows.push({ name: ctx.t("row_uses"), value: preview.uses?.length ? preview.uses.join(", ") : "-" });
          rows.push({ name: ctx.t("row_digest"), value: preview.digest ? `${preview.digest.slice(0, 12)}...` : "-" });
        }
        rows.push({ name: ctx.t("row_check"), value: problems.length === 0 ? ctx.t("status_ok") : ctx.t("status_issues", { count: problems.length }) });
        if (meta.kind === "world" && lastPlaytest) rows.push({ name: ctx.t("row_playtest"), value: lastPlaytest.ok ? ctx.t("status_ok") : ctx.t("status_issues", { count: lastPlaytest.problems.length }) });
        if (meta.kind === "plugin" && lastDryRun && lastDryRun.digest === preview.digest) rows.push({ name: ctx.t("row_dryrun"), value: lastDryRun.ok ? ctx.t("status_ok") : ctx.t("status_issues", { count: lastDryRun.problems.length }) });

        const notes: string[] = [];
        if (problems.length > 0) notes.push(...problems.slice(0, 8).map((p) => `- ${p}`));
        else if (meta.kind === "world" && lastPlaytest?.ok && lastPlaytest.opening) notes.push(lastPlaytest.opening.slice(0, 260));
        else if (meta.kind === "plugin") {
          if (preview.sensitive?.length) notes.push(ctx.t("plugin_sensitive_note", { names: preview.sensitive.join(", ") }));
          notes.push(lastDryRun?.ok && lastDryRun.digest === preview.digest ? lastDryRun.summary : ctx.t("plugin_static_note"));
        }
        const diagText = notes.length > 0 ? notes.join("\n") : undefined;

        const actions: { label: { key: string }; call: string; input: Json }[] = [{ label: { key: "action_check" }, call: "studio@1/check", input: null }];
        if (meta.kind === "world") {
          actions.push({ label: { key: "action_playtest" }, call: "studio@1/playtest", input: {} });
          actions.push({ label: { key: "action_playtest_live" }, call: "studio@1/playtest", input: { useRealModel: true } });
        } else if (meta.kind === "plugin" && problems.length === 0 && preview.digest) {
          actions.push({ label: { key: "action_dryrun" }, call: "studio@1/dryRun", input: { confirmDigest: preview.digest } });
        }

        const out: { place: "panel" | "ideas"; block: BlockInput }[] = [
          { place: "panel", block: { type: "card", title: { key: "panel_title" }, ...(diagText ? { text: diagText } : {}), rows } },
          { place: "panel", block: { type: "choices", options: actions } },
          { place: "ideas", block: { type: "choices", options: ideas.map((text) => ({ label: text, call: "main@1/respond", input: { text } })) } },
        ];
        return out;
      },
    });
}
