import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, view, type BlockInput, type Ctx, type Json } from "#kernel";
import { clipText, MAX_CONTEXT, MAX_INPUT } from "#contracts/agent";
import { messageChars, model, type Message } from "#contracts/model";
import { relations, type relationEdgeSchema, type relationNodeSchema } from "#contracts/relations";
import { studio, studioKindSchema, studioPatchSchema, type StudioKind, type StudioPatch } from "#contracts/studio";
import { formatWatchLine, signals, watch, watchIdSchema } from "#contracts/watch";

export type StudioMeta = {
  kind: StudioKind;
  slug: string;
  language: string;
  sessionId: string;
  sourceSlug?: string;
};

export type StudioFileEntry = { path: string; kind: "text" | "binary"; bytes: number };
export type StudioPreviewResult = {
  status: { plugin: string; block: Json }[];
  panel: { plugin: string; block: Json }[];
  relations: { nodes: z.output<typeof relationNodeSchema>[]; edges: z.output<typeof relationEdgeSchema>[] };
  relationsPlugin?: string;
  problems: string[];
  plugins: string[];
  fileCount: number;
  digest?: string;
  uses?: string[];
  sensitive?: string[];
  themeModes?: ("dark" | "light")[];
  themeSettings?: Record<string, Json>;
};

export type StudioHost = {
  guideCatalog(): string;
  readGuide(topic: string, section?: string): string;
  inspectSchema(id: string): Promise<Json>;
  listFiles(meta: StudioMeta, patches: readonly StudioPatch[]): StudioFileEntry[];
  readFile(meta: StudioMeta, patches: readonly StudioPatch[], path: string, startLine?: number, endLine?: number): string;
  validateEdit(meta: StudioMeta, patches: readonly StudioPatch[], changes: readonly StudioPatch[]): string | null;
  checkDraft(meta: StudioMeta, patches: readonly StudioPatch[]): Promise<{ ok: boolean; problems: string[] }>;
  previewDraft(meta: StudioMeta, patches: readonly StudioPatch[], language: string): Promise<StudioPreviewResult>;
  playtestDraft(meta: StudioMeta, patches: readonly StudioPatch[], language: string, useRealModel?: boolean): Promise<{ ok: boolean; opening: string; problems: string[] }>;
  dryRunDraft(meta: StudioMeta, patches: readonly StudioPatch[], confirmDigest: string, language: string): Promise<{ ok: boolean; digest: string; uses: string[]; summary: string; problems: string[] }>;
};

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

function defaultIdeas(ctx: C, meta: StudioMeta, problems: readonly string[], preview: StudioPreviewResult): string[] {
  if (problems.length > 0) return [ctx.t("idea_fix_problems"), ctx.t("idea_review_files")];
  if (meta.kind === "theme") return [ctx.t("idea_theme_palette"), ctx.t("idea_theme_settings"), ctx.t("idea_theme_light")];
  if (meta.kind === "plugin") return [ctx.t("idea_plugin_mechanic"), ctx.t("idea_plugin_texts"), ctx.t("idea_plugin_dryrun")];
  const out: string[] = [];
  if (!preview.plugins.includes("official.relations")) out.push(ctx.t("idea_add_relations"));
  if (!preview.plugins.includes("official.sheet") && !preview.plugins.includes("official.plot")) out.push(ctx.t("idea_add_systems"));
  if (!preview.plugins.includes("official.character")) out.push(ctx.t("idea_add_character"));
  if (preview.fileCount <= 2) out.push(ctx.t("idea_enrich_world"));
  out.push(ctx.t("idea_playtest"));
  return out.slice(0, 3);
}

const STUDIO_TOOLS = [
  { name: "read_guide", description: "Read authoritative Covel authoring guides, skills, or starter templates by logical topic and optional heading filter.", input: z.toJSONSchema(readGuideArgs, { io: "input" }) as Json },
  { name: "inspect_schema", description: "Inspect the exact JSON Schema of any official plugin or manifest (world.manifest, theme.manifest, plugin.manifest). Pass \"list\" to see all ids.", input: z.toJSONSchema(inspectSchemaArgs, { io: "input" }) as Json },
  { name: "list_files", description: "List all current draft text files and static binary assets (filename, kind, byte size).", input: z.toJSONSchema(listFilesArgs, { io: "input" }) as Json },
  { name: "read_file", description: "Read a text file in the current draft (optional 1-based startLine/endLine).", input: z.toJSONSchema(readFileArgs, { io: "input" }) as Json },
  { name: "edit_files", description: "Atomically create, update, or delete (content: null) text files in the draft, immediately running pack validation and returning diagnostics. Optionally pass up to 3 concise nextIdeas in the user's language.", input: z.toJSONSchema(editFilesArgs, { io: "input" }) as Json },
  { name: "track_requirement", description: "Record, update, or complete a persistent authoring requirement on this draft (e.g. bilingual files, light mode, theme settings). Requirements cannot be marked completed while draft validation has problems.", input: z.toJSONSchema(trackReqArgs, { io: "input" }) as Json },
];

function systemPrompt(ctx: C, meta: StudioMeta, host: StudioHost): string {
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  return ctx.t("prompt_system", {
    kind: meta.kind,
    slug: meta.slug,
    packLanguage: meta.language,
    language,
    kindRule: ctx.t(`prompt_kind_${meta.kind}`),
    guideCatalog: host.guideCatalog(),
  });
}

function demoFallbackPatch(meta: StudioMeta, patches: readonly StudioPatch[], host: StudioHost, text: string): StudioPatch {
  const safeNote = text.trim().replace(/\*\//g, "* /").replace(/[\r\n]+/g, " ");
  if (meta.kind === "theme") {
    const cur = host.readFile(meta, patches, "theme.css").replace(/^\d+: /gm, "");
    return { path: "theme.css", content: `${cur.trimEnd()}\n/* studio-note: ${safeNote} */\n` };
  }
  if (meta.kind === "plugin") {
    const cur = host.readFile(meta, patches, "index.ts").replace(/^\d+: /gm, "");
    return { path: "index.ts", content: `${cur.trimEnd()}\n// studio-note: ${safeNote}\n` };
  }
  const worldFile = `world.${meta.language}.md`;
  const cur = host.readFile(meta, patches, worldFile).replace(/^\d+: /gm, "");
  return { path: worldFile, content: `${cur.trimEnd()}\n\n<!-- studio-note -->\n${text.trim()}\n` };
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
        await ctx.show({
          type: "text",
          text: {
            key: meta.sourceSlug ? "welcome_from" : `welcome_blank_${meta.kind}`,
            values: { slug: meta.slug, source: meta.sourceSlug ?? "", files: files.length },
          },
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

        const applied: StudioPatch[] = [];
        const pendingResolves: { id: string; reason: string }[] = [];
        const trace: string[] = [];
        const noteStep = async (line: string) => { trace.push(line); await ctx.preview(`- ${line}\n`); };
        let finalReply = "", latestProblems = problems, nextIdeas: string[] | undefined, editFailed = false;

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          if (ctx.signal.aborted) throw fail("cancelled", "Stopped");
          const reply = await ctx.use.model.text({
            purpose: "author",
            messages,
            tools: STUDIO_TOOLS,
            preview: false,
          });
          if (reply.model === "demo" && reply.toolCalls.length === 0) {
            const patch = demoFallbackPatch(meta, patches, host, text);
            if (!host.validateEdit(meta, patches, [patch])) {
              patches.push(patch);
              applied.push(patch);
              latestProblems = (await host.checkDraft(meta, patches)).problems;
            }
            finalReply = ctx.t("demo_updated", { slug: meta.slug, count: applied.length });
            break;
          }
          if (reply.toolCalls.length === 0) {
            finalReply = stripRawToolMarkup(reply.text);
            break;
          }

          const results: { name: string; result: Json }[] = [];
          for (const call of reply.toolCalls) {
            if (ctx.signal.aborted) throw fail("cancelled", "Stopped");
            const rawInput = typeof call.input === "string" ? (() => { try { return JSON.parse(call.input); } catch { return call.input; } })() : call.input;
            try {
              if (call.name === "read_guide") {
                const args = readGuideArgs.parse(rawInput);
                await noteStep(ctx.t("progress_guide", { topic: args.section ? `${args.topic}#${args.section}` : args.topic }));
                results.push({ name: call.name, result: host.readGuide(args.topic, args.section) });
              } else if (call.name === "inspect_schema") {
                const args = inspectSchemaArgs.parse(rawInput);
                await noteStep(ctx.t("progress_schema", { id: args.id }));
                results.push({ name: call.name, result: await host.inspectSchema(args.id) });
              } else if (call.name === "list_files") {
                listFilesArgs.parse(rawInput ?? {});
                await noteStep(ctx.t("progress_files"));
                results.push({ name: call.name, result: host.listFiles(meta, patches) });
              } else if (call.name === "read_file") {
                const args = readFileArgs.parse(rawInput);
                await noteStep(ctx.t("progress_read", { path: args.path }));
                results.push({ name: call.name, result: host.readFile(meta, patches, args.path, args.startLine, args.endLine) });
              } else if (call.name === "edit_files") {
                const args = editFilesArgs.parse(rawInput);
                await noteStep(ctx.t("progress_edit", { count: args.changes.length }));
                const rejected = host.validateEdit(meta, patches, args.changes);
                if (rejected) {
                  editFailed = true;
                  pendingResolves.length = 0;
                  results.push({ name: call.name, result: { ok: false, error: rejected } });
                } else {
                  const candidate = [...patches, ...args.changes];
                  const checked = await host.checkDraft(meta, candidate);
                  for (const ch of args.changes) (patches.push(ch), applied.push(ch));
                  if (args.nextIdeas?.length) nextIdeas = args.nextIdeas;
                  latestProblems = checked.problems;
                  editFailed = !checked.ok;
                  if (!checked.ok) pendingResolves.length = 0;
                  await noteStep(ctx.t(checked.ok ? "progress_check_ok" : "progress_check_issues", { count: checked.problems.length }));
                  results.push({ name: call.name, result: { ok: checked.ok, edited: args.changes.map((c) => c.path), problems: checked.problems, files: host.listFiles(meta, patches).map((f) => f.path) } });
                }
              } else if (call.name === "track_requirement") {
                const args = trackReqArgs.parse(rawInput);
                const watchSvc = ctx.use.watches[0];
                if (!watchSvc) {
                  results.push({ name: call.name, result: { ok: false, error: "Requirement tracking is not enabled in this session" } });
                } else if (args.resolve) {
                  if (!args.id) results.push({ name: call.name, result: { ok: false, error: "id is required to complete a requirement" } });
                  else if (latestProblems.length > 0 || editFailed) results.push({ name: call.name, result: { ok: false, error: "Cannot mark requirement completed while draft validation has problems" } });
                  else if (!(await watchSvc.list({ target: "draft" })).some((r) => r.id === args.id)) results.push({ name: call.name, result: { ok: false, error: `No active requirement "${args.id}"` } });
                  else {
                    pendingResolves.push({ id: args.id, reason: args.reason });
                    await noteStep(ctx.t("progress_req_done", { id: args.id }));
                    results.push({ name: call.name, result: { ok: true, pending: true, id: args.id } });
                  }
                } else if (!args.requirement) {
                  results.push({ name: call.name, result: { ok: false, error: "requirement text is required" } });
                } else {
                  await noteStep(ctx.t("progress_req_save"));
                  results.push({ name: call.name, result: { ok: true, record: await watchSvc.publish({ ...(args.id ? { id: args.id } : {}), target: "draft", state: args.requirement, ...(args.endWhen !== undefined ? { endWhen: args.endWhen } : {}) }) } });
                }
              } else {
                results.push({ name: call.name, result: { ok: false, error: `Unknown tool ${call.name}` } });
              }
            } catch (err) {
              if (call.name === "edit_files") (editFailed = true, pendingResolves.length = 0);
              results.push({ name: call.name, result: { ok: false, error: err instanceof Error ? err.message : String(err) } });
            }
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
        return {
          ...meta,
          ok: problems.length === 0,
          problems,
          patches,
          ...(prev.digest ? { digest: prev.digest } : {}),
          ...(prev.uses ? { uses: prev.uses } : {}),
          ...(prev.sensitive ? { sensitive: prev.sensitive } : {}),
          ...(prev.themeModes ? { themeModes: prev.themeModes } : {}),
          ...(prev.themeSettings ? { themeSettings: prev.themeSettings } : {}),
        };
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
        const ideas = customIdeas.length > 0 ? customIdeas : defaultIdeas(ctx, meta, problems, preview);

        const rows: { name: string; value: string }[] = [
          { name: ctx.t(`row_slug_${meta.kind}`), value: meta.slug },
          { name: ctx.t("row_files"), value: String(preview.fileCount) },
        ];
        if (meta.kind === "world") {
          rows.push({ name: ctx.t("row_plugins"), value: preview.plugins.map((p) => p.replace(/^official\./, "")).join(", ") || "-" });
        } else if (meta.kind === "theme") {
          rows.push({ name: ctx.t("row_modes"), value: (preview.themeModes ?? ["dark"]).join(", ") });
          rows.push({ name: ctx.t("row_settings"), value: String(Object.keys(preview.themeSettings ?? {}).length) });
        } else {
          rows.push({ name: ctx.t("row_uses"), value: preview.uses?.length ? preview.uses.join(", ") : "-" });
          rows.push({ name: ctx.t("row_digest"), value: preview.digest ? `${preview.digest.slice(0, 12)}...` : "-" });
        }
        rows.push({ name: ctx.t("row_check"), value: problems.length === 0 ? ctx.t("status_ok") : ctx.t("status_issues", { count: problems.length }) });
        if (meta.kind === "world" && lastPlaytest) {
          rows.push({ name: ctx.t("row_playtest"), value: lastPlaytest.ok ? ctx.t("status_ok") : ctx.t("status_issues", { count: lastPlaytest.problems.length }) });
        }
        if (meta.kind === "plugin" && lastDryRun && lastDryRun.digest === preview.digest) {
          rows.push({ name: ctx.t("row_dryrun"), value: lastDryRun.ok ? ctx.t("status_ok") : ctx.t("status_issues", { count: lastDryRun.problems.length }) });
        }

        const notes: string[] = [];
        if (problems.length > 0) notes.push(...problems.slice(0, 8).map((p) => `- ${p}`));
        else if (meta.kind === "world" && lastPlaytest?.ok && lastPlaytest.opening) notes.push(lastPlaytest.opening.slice(0, 260));
        else if (meta.kind === "plugin") {
          if (preview.sensitive?.length) notes.push(ctx.t("plugin_sensitive_note", { names: preview.sensitive.join(", ") }));
          if (lastDryRun?.ok && lastDryRun.digest === preview.digest) notes.push(lastDryRun.summary);
          else notes.push(ctx.t("plugin_static_note"));
        }
        const diagText = notes.length > 0 ? notes.join("\n") : undefined;

        const actions: { label: { key: string }; call: string; input: Json }[] = [
          { label: { key: "action_check" }, call: "studio@1/check", input: null },
        ];
        if (meta.kind === "world") actions.push({ label: { key: "action_playtest" }, call: "studio@1/playtest", input: {} });
        else if (meta.kind === "plugin" && problems.length === 0 && preview.digest) {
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
