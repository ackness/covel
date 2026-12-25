import { z } from "zod";
import { canonicalLanguage, defineContract, definePlugin, fail, toFailure, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";

export const WORLD_SLUG = /^[\w-]+$/;
export const slugSchema = z.string().regex(WORLD_SLUG);
export const DATA_FILE = /^[\w-]+(?:\.[\w-]+)*\.(?:md|txt|json)$/;
export const MAX_DATA_FILE_BYTES = 1024 * 1024;
export const MAX_DATA_FILES = 128;

const nonEmptyMap = z.record(z.string().min(1), z.string().trim().min(1)).refine((r) => Object.keys(r).length > 0, "Expected at least one entry");
export const worldManifestSchema = z.strictObject({
  title: nonEmptyMap,
  summary: z.record(z.string().min(1), z.string()).optional(),
  theme: slugSchema.optional(),
  cover: z.string().regex(/^[\w-]+(?:\.[\w-]+)*\.(?:webp|png|jpg)$/).optional(),
  style: z.string().regex(/^[\w-]+(?:\.[\w-]+)*\.css$/).optional(),
  main: z.string().min(1),
  first: z.string().min(1).optional(),
  plugins: z.array(z.string().min(1)).min(1),
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});

export const dataFilesSchema = z.record(z.string(), z.string()).superRefine((files, ctx) => {
  const keys = Object.keys(files);
  if (keys.length > MAX_DATA_FILES) ctx.addIssue({ code: "custom", message: `Too many data files (max ${MAX_DATA_FILES})` });
  for (const name of keys) {
    if (name === "world.json" || !DATA_FILE.test(name)) ctx.addIssue({ code: "custom", path: [name], message: `Only pure-data .md or .json files are allowed (${name})` });
    if (Buffer.byteLength(files[name]!, "utf8") > MAX_DATA_FILE_BYTES) ctx.addIssue({ code: "custom", path: [name], message: `File ${name} exceeds ${MAX_DATA_FILE_BYTES} bytes` });
  }
});

export const worldPackSchema = z.strictObject({ manifest: worldManifestSchema, files: dataFilesSchema });
export type WorldManifest = z.output<typeof worldManifestSchema>;
export type WorldPackData = z.output<typeof worldPackSchema>;

const draftOut = z.strictObject({
  slug: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  worldPrompt: z.string().trim().min(1),
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});
const reviseOut = z.strictObject({
  title: z.record(z.string().min(1), z.string().trim().min(1)).optional(),
  summary: z.record(z.string().min(1), z.string()).optional(),
  files: dataFilesSchema.optional(),
  settings: z.record(z.string(), z.record(z.string(), z.json())).optional(),
});
const translateOut = z.strictObject({ title: z.string().trim().min(1), summary: z.string().trim().optional(), files: dataFilesSchema });

export const worldAuthorContract = defineContract("world-author@1", {
  scope: "host",
  methods: {
    create: {
      input: z.strictObject({ prompt: z.string().trim().min(1).max(8000), language: z.string().trim().min(1).default("en"), main: z.string().min(1), plugins: z.array(z.string().min(1)).min(1), slug: z.string().trim().optional(), schemas: z.record(z.string(), z.json()).default({}) }),
      output: z.strictObject({ slug: slugSchema, pack: worldPackSchema }),
      effect: "write", callers: ["player"],
    },
    revise: {
      input: z.strictObject({ slug: slugSchema, request: z.string().trim().min(1).max(8000), language: z.string().trim().min(1).default("en"), current: worldPackSchema, schemas: z.record(z.string(), z.json()).default({}) }),
      output: z.strictObject({ pack: worldPackSchema }),
      effect: "write", callers: ["player"],
    },
    translate: {
      input: z.strictObject({ slug: slugSchema, targetLanguage: z.string().trim().min(1), sourceLanguage: z.string().trim().min(1), current: worldPackSchema }),
      output: z.strictObject({ pack: worldPackSchema }),
      effect: "write", callers: ["player"],
    },
  },
});

export const slugifyWorld = (raw: string, fallback = "custom-world") =>
  raw.normalize("NFKD").replace(/[^\x00-\x7F]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || fallback;

const langCode = (tag: string) => canonicalLanguage(tag).split("-")[0]!.toLowerCase();
const stemFor = (file: string, src: string, dst: string) => {
  const dot = file.lastIndexOf(".");
  const base = file.slice(0, dot);
  return `${base.endsWith(`.${src}`) ? base.slice(0, -(src.length + 1)) : base}.${dst}${file.slice(dot)}`;
};

function buildCreatedPack(draft: z.output<typeof draftOut>, main: string, plugins: string[], lang: string): WorldPackData {
  const worldFile = `world.${lang}.md`;
  const files: Record<string, string> = { [worldFile]: draft.worldPrompt };
  const settings: Record<string, Record<string, Json>> = { [main]: { world: { file: { [lang]: worldFile } } } };
  for (const [pluginId, fields] of Object.entries(draft.settings)) {
    if (pluginId === main || !plugins.includes(pluginId)) continue;
    const short = pluginId.split(".").at(-1) ?? pluginId;
    const next: Record<string, Json> = {};
    for (const [field, value] of Object.entries(fields)) {
      const name = `${short}-${field}.${lang}.json`;
      files[name] = JSON.stringify(value, null, 2) + "\n";
      next[field] = { file: { [lang]: name } };
    }
    if (Object.keys(next).length) settings[pluginId] = next;
  }
  const hasQuestions = Boolean((draft.settings["official.character"] as { questions?: unknown[] } | undefined)?.questions?.length);
  return worldPackSchema.parse({
    manifest: {
      title: { [lang]: draft.title }, summary: { [lang]: draft.summary }, main,
      ...(plugins.includes("official.character") && hasQuestions ? { first: "official.character" } : {}),
      plugins, settings,
    },
    files,
  });
}

function planTranslation(current: WorldPackData, src: string, dst: string) {
  const manifest: WorldManifest = structuredClone(current.manifest);
  const files: Record<string, string> = { ...current.files };
  const targets: Record<string, string> = {};
  for (const [pluginId, fields] of Object.entries(manifest.settings)) {
    const short = pluginId.split(".").at(-1) ?? pluginId;
    for (const [field, raw] of Object.entries(fields)) {
      if (raw && typeof raw === "object" && !Array.isArray(raw) && "file" in raw) {
        if (typeof raw.file === "string" && raw.file in current.files) {
          const dstFile = stemFor(raw.file, src, dst);
          fields[field] = { file: { [src]: raw.file, [dst]: dstFile } };
          targets[dstFile] = current.files[raw.file]!;
        } else if (raw.file && typeof raw.file === "object" && !Array.isArray(raw.file)) {
          const map = raw.file as Record<string, string>;
          const srcFile = map[src] ?? map.en ?? Object.values(map)[0];
          if (!srcFile || !(srcFile in current.files)) continue;
          const dstFile = map[dst] ?? stemFor(srcFile, src, dst);
          map[dst] = dstFile;
          targets[dstFile] = current.files[srcFile]!;
        }
      } else if ((field === "world" || field === "party") && typeof raw === "string") {
        const srcFile = `${short}-${field}.${src}.md`;
        const dstFile = `${short}-${field}.${dst}.md`;
        files[srcFile] = raw;
        fields[field] = { file: { [src]: srcFile, [dst]: dstFile } };
        targets[dstFile] = raw;
      }
    }
  }
  return { manifest, files, targets };
}

export type ValidateWorldDraft = (slug: string, pack: WorldPackData) => Promise<{ slug?: string; problems: string[] }>;

/** Pure-data world authoring plugin: calls model@1 (purpose: "author") and validates via checkPack. Never generates code. */
export function worldAuthor(validate: ValidateWorldDraft = async () => ({ problems: [] })) {
  type ModelCtx = { use: { model: { text: (i: { purpose: "author"; messages: Message[]; tools: { name: string; description: string; input: Json }[] }) => Promise<{ model: string; toolCalls: { name: string; input: Json }[] }> } } };
  async function runTool<T>(ctx: ModelCtx, toolName: string, description: string, schema: z.ZodType<T>, messages: Message[], demo: () => T, build: (parsed: T) => { slug: string; pack: WorldPackData }) {
    const tools = [{ name: toolName, description, input: z.toJSONSchema(schema, { io: "input" }) as Json }];
    for (let attempt = 0; ; attempt++) {
      const reply = await ctx.use.model.text({ purpose: "author", messages, tools });
      try {
        const value = reply.model === "demo" && reply.toolCalls.length === 0 ? demo() : (() => {
          const call = reply.toolCalls[0];
          if (reply.toolCalls.length !== 1 || call?.name !== toolName) throw fail("invalid_input", `Expected one ${toolName} call`);
          if (typeof call.input === "string") throw fail("invalid_input", "Tool arguments must be JSON");
          return schema.parse(call.input);
        })();
        const built = build(value);
        const checked = await validate(built.slug, built.pack);
        if (checked.problems.length > 0) throw fail("invalid_input", checked.problems.join("\n"));
        return { slug: checked.slug ?? built.slug, pack: built.pack };
      } catch (error) {
        const reason = toFailure(error).message;
        if (attempt || reply.model === "demo") throw fail("invalid_input", reason);
        messages.push({ role: "assistant", text: JSON.stringify(reply.toolCalls) }, { role: "user", text: `Fix these validation errors and call ${toolName} again:\n${reason}` });
      }
    }
  }

  return definePlugin({ id: "official.world-author", scope: "host", uses: { model } }).provide(worldAuthorContract, {
    async create(input, ctx) {
      const lang = langCode(input.language);
      const messages: Message[] = [
        { role: "system", text: "Call world_draft once to author a pure-data Covel world pack. Never generate code. Match each plugin's JSON schema strictly." },
        { role: "user", text: JSON.stringify({ prompt: input.prompt, language: lang, main: input.main, plugins: input.plugins, schemas: input.schemas }) },
      ];
      return runTool(ctx, "world_draft", "Return a pure-data world draft", draftOut, messages, () => {
        const clause = input.prompt.split(/[.!?\n]/)[0]!.trim();
        const short = (clause.length <= 48 ? clause : clause.slice(0, 48).replace(/\s+\S*$/, "").trim() || clause.slice(0, 48)) || "Custom World";
        const settings: Record<string, Record<string, Json>> = {};
        for (const [id, raw] of Object.entries(input.schemas)) {
          if (id === input.main || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const req = Array.isArray(raw.required) ? raw.required.filter((k): k is string => typeof k === "string") : [];
          const props = raw.properties && typeof raw.properties === "object" && !Array.isArray(raw.properties) ? (raw.properties as Record<string, Record<string, Json>>) : {};
          const init = Object.fromEntries(req.filter((k) => props[k]?.type === "array").map((k) => [k, [] as Json]));
          if (Object.keys(init).length) settings[id] = init;
        }
        return { slug: input.slug || slugifyWorld(short), title: short, summary: input.prompt.slice(0, 180), worldPrompt: `# ${short}\n\n${input.prompt}\n`, settings };
      }, (draft) => ({ slug: slugSchema.parse(input.slug || slugifyWorld(draft.slug ?? draft.title)), pack: buildCreatedPack(draft, input.main, input.plugins, lang) }));
    },
    async revise(input, ctx) {
      const messages: Message[] = [
        { role: "system", text: "Call world_pack once with pure-data updates (.md or .json files only, never code). Keep IDs and bilingual structure valid across all languages." },
        { role: "user", text: JSON.stringify({ request: input.request, language: langCode(input.language), current: input.current, schemas: input.schemas }) },
      ];
      const { pack } = await runTool(ctx, "world_pack", "Return pure-data pack revisions", reviseOut, messages, () => ({
        files: Object.fromEntries(Object.entries(input.current.files).filter(([n]) => n.endsWith(".md")).map(([n, t]) => [n, `${t.trimEnd()}\n\n${input.request}\n`])),
      }), (patch) => ({
        slug: input.slug,
        pack: worldPackSchema.parse({
          manifest: {
            ...input.current.manifest,
            ...(patch.title ? { title: { ...input.current.manifest.title, ...patch.title } } : {}),
            ...(patch.summary ? { summary: { ...input.current.manifest.summary, ...patch.summary } } : {}),
            ...(patch.settings ? { settings: { ...input.current.manifest.settings, ...patch.settings } } : {}),
          },
          files: { ...input.current.files, ...(patch.files ?? {}) },
        }),
      }));
      return { pack };
    },
    async translate(input, ctx) {
      const src = langCode(input.sourceLanguage);
      const dst = langCode(input.targetLanguage);
      if (src === dst) throw fail("invalid_input", `Target language ${dst} matches source language`);
      const plan = planTranslation(input.current, src, dst);
      const srcTitle = input.current.manifest.title[src] ?? Object.values(input.current.manifest.title)[0]!;
      const srcSummary = input.current.manifest.summary?.[src] ?? Object.values(input.current.manifest.summary ?? {})[0];
      const messages: Message[] = [
        { role: "system", text: "Call world_translation once. Translate only human-readable prose and labels into targetLanguage. Keep all IDs, numbers, booleans, image names, after/cancels, and JSON shapes identical." },
        { role: "user", text: JSON.stringify({ sourceLanguage: src, targetLanguage: dst, title: srcTitle, summary: srcSummary, files: plan.targets }) },
      ];
      const { pack } = await runTool(ctx, "world_translation", "Return translated pure-data world fields and files", translateOut, messages, () => ({
        title: `${srcTitle} (${dst})`,
        ...(srcSummary ? { summary: `${srcSummary} (${dst})` } : {}),
        files: Object.fromEntries(Object.entries(plan.targets).map(([n, t]) => [n, n.endsWith(".md") ? `${t.trimEnd()}\n\n[${dst}]\n` : t])),
      }), (tr) => ({
        slug: input.slug,
        pack: worldPackSchema.parse({
          manifest: { ...plan.manifest, title: { ...plan.manifest.title, [dst]: tr.title }, ...(tr.summary !== undefined ? { summary: { ...(plan.manifest.summary ?? {}), [dst]: tr.summary } } : {}) },
          files: { ...plan.files, ...tr.files },
        }),
      }));
      return { pack };
    },
  });
}
