import { z } from "zod";
import { appendOnly, definePlugin, fail, main, view, type BlockInput, type Ctx, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";
import { relations, type relationEdgeSchema, type relationNodeSchema } from "#contracts/relations";
import { studio, studioKindSchema, studioPatchSchema, type StudioKind, type StudioPatch } from "#contracts/studio";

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

const uses = { model };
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
];

function systemPrompt(ctx: C, meta: StudioMeta, host: StudioHost): string {
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  const kindRule = meta.kind === "theme"
    ? "2. Theme packs contain only theme.json, theme.css, and static assets. Never use !important, @import, external/data URLs, or scripts; style semantic CSS tokens and [data-slot=...] hooks (read theme.guide and inspect theme.manifest)."
    : meta.kind === "plugin"
      ? "2. Plugin packs run inside QuickJS sandbox (plugin.json, index.ts, relative .ts files, texts/<lang>/texts.json). Import ONLY #kernel, #contracts/*, zod, and local relative files -- never Node/fs/net/AI-SDK. Code is validated statically on edit_files and NEVER auto-executed; remind the user to review uses + digest, click Dry-run, and grant consent in Permissions after Save."
      : "2. Never write executable code (.ts/.js) into a world pack; world packs are strictly pure-data world.json + .md/.json files.";
  return [
    `You are Covel Pack Studio, a focused authoring agent editing a Covel V3 ${meta.kind} pack draft (slug: "${meta.slug}", pack language: "${meta.language}").`,
    "You are NOT playing a story. Every turn edits, inspects, or explains this pack draft only.",
    `Respond to the user in ${language}. Keep replies concise, concrete, and structured around what changed.`,
    "Rules:",
    "1. Call inspect_schema before writing unfamiliar manifests or plugin settings, and call read_guide when you need exact Covel rules.",
    kindRule,
    "3. Keep all ids, references, numbers, and translations consistent. Never invent fake binary asset filenames not listed by list_files.",
    "4. Always verify edits: edit_files runs pack validation automatically. If problems remain, fix them in the next tool call before answering.",
    "5. You cannot write directly to the user's disk library; remind the user to click Save when ready.",
    "",
    "Available guide topics for read_guide:",
    host.guideCatalog(),
  ].join("\n");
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
        const meta = metaOf(ctx);
        const patches = [...(await ctx.state.get("patches"))];
        const past = (await ctx.state.get("history")).slice(-MAX_HISTORY);
        const files = host.listFiles(meta, patches);
        const problems = await ctx.state.get("lastProblems");
        const snapshotSummary = `[draft slug=${meta.slug} kind=${meta.kind} lang=${meta.language} files=${files.map((f) => f.path).join(",")}${problems.length ? ` problems=${problems.length}` : " check=ok"}]`;

        const messages: Message[] = [
          { role: "system", text: systemPrompt(ctx, meta, host) },
          ...past.map((h) => ({ role: h.role, text: h.text })),
          { role: "user", text: `${snapshotSummary}\n\n${text}` },
        ];

        const applied: StudioPatch[] = [];
        const trace: string[] = [];
        const noteStep = async (line: string) => {
          trace.push(line);
          await ctx.preview(`- ${line}\n`);
        };
        let finalReply = "";
        let latestProblems = problems;
        let nextIdeas: string[] | undefined;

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
                  results.push({ name: call.name, result: { ok: false, error: rejected } });
                } else {
                  for (const ch of args.changes) (patches.push(ch), applied.push(ch));
                  if (args.nextIdeas?.length) nextIdeas = args.nextIdeas;
                  const checked = await host.checkDraft(meta, patches);
                  latestProblems = checked.problems;
                  await noteStep(ctx.t(checked.ok ? "progress_check_ok" : "progress_check_issues", { count: checked.problems.length }));
                  results.push({
                    name: call.name,
                    result: {
                      ok: checked.ok,
                      edited: args.changes.map((c) => c.path),
                      problems: checked.problems,
                      files: host.listFiles(meta, patches).map((f) => f.path),
                    },
                  });
                }
              } else {
                results.push({ name: call.name, result: { ok: false, error: `Unknown tool ${call.name}` } });
              }
            } catch (err) {
              results.push({ name: call.name, result: { ok: false, error: err instanceof Error ? err.message : String(err) } });
            }
          }

          messages.push(
            { role: "assistant", text: `[Executed tools: ${summarizeCalls(reply.toolCalls)}]` },
            { role: "user", text: `[Tool results]\n${JSON.stringify(results)}` },
          );
          let totalChars = messages.reduce((sum, m) => sum + m.text.length, 0);
          for (let i = 1; totalChars > MAX_LOOP_CHARS && i < messages.length - 12; i++) {
            const msg = messages[i]!;
            if (msg.role === "user" && msg.text.startsWith("[Tool results]\n") && msg.text.length > 400) {
              totalChars -= msg.text.length - 80;
              messages[i] = { role: "user", text: `[Tool results compacted (${msg.text.length} chars); call read_file if needed]` };
            }
          }
          if (round === MAX_TOOL_ROUNDS - 1) {
            messages.push({
              role: "user",
              text: "All tool calls are finished and no more tools are available. Summarize concisely for the user what changed in this draft, current validation status, and recommended next steps. Do NOT output any tool-call tags, XML, or DSML markup.",
            });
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
        await ctx.state.append("history", { role: "user", text });
        await ctx.state.append("history", { role: "assistant", text: finalReply });
        await ctx.state.set("lastProblems", latestProblems);
        await ctx.state.set("checked", true);
        if (nextIdeas) await ctx.state.set("ideas", nextIdeas);
        else if (applied.length > 0) await ctx.state.set("ideas", []);
        if (applied.length > 0) {
          await ctx.state.set("lastPlaytest", null);
          await ctx.state.set("lastDryRun", null);
        }
        await ctx.show({ type: "text", text: finalReply });
        if (trace.length > 0) {
          await ctx.show({
            type: "card",
            title: { key: "tool_trace_title" },
            text: trace.map((s) => `- ${s}`).join("\n"),
            rows: [],
          });
        }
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
        return { status: out.status, panel: out.panel, problems: out.problems };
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
