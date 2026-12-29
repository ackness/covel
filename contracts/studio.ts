import { z } from "zod";
import { defineContract, type Json } from "#kernel";
import type { relationEdgeSchema, relationNodeSchema } from "./relations.ts";

export const studioKindSchema = z.enum(["world", "theme", "plugin"]);
export type StudioKind = z.output<typeof studioKindSchema>;

export const studioPatchSchema = z.strictObject({
  path: z.string().min(1).max(120),
  content: z.string().nullable(),
});
export type StudioPatch = z.output<typeof studioPatchSchema>;

export const studioFileEntrySchema = z.strictObject({
  path: z.string(),
  kind: z.enum(["text", "binary"]),
  bytes: z.int().nonnegative(),
});
export type StudioFileEntry = z.output<typeof studioFileEntrySchema>;

export const studioThemeOptionSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  modes: z.array(z.enum(["dark", "light"])),
  settings: z.record(z.string(), z.json()).optional(),
});
export type StudioThemeOption = z.output<typeof studioThemeOptionSchema>;

export const studioBookChapterSchema = z.strictObject({
  index: z.int().min(1),
  title: z.string(),
  summary: z.string(),
});
export const studioBookInfoSchema = z.strictObject({
  title: z.string(),
  author: z.string(),
  language: z.string(),
  summary: z.string(),
  chapters: z.array(studioBookChapterSchema),
  content: z.string().optional(),
});
export type StudioBookInfo = z.output<typeof studioBookInfoSchema>;

export type StudioMeta = { kind: StudioKind; slug: string; language: string; sessionId: string; sourceSlug?: string };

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
  worldTheme?: string;
  worldThemeSettings?: Record<string, Json>;
};

export type StudioHost = {
  guideCatalog(meta: StudioMeta): string;
  readGuide(meta: StudioMeta, topic: string, section?: string): string;
  inspectSchema(id: string): Promise<Json>;
  listFiles(meta: StudioMeta, patches: readonly StudioPatch[]): StudioFileEntry[];
  readFile(meta: StudioMeta, patches: readonly StudioPatch[], path: string, startLine?: number, endLine?: number): string;
  readFileRaw(meta: StudioMeta, patches: readonly StudioPatch[], path: string): string;
  hasBook(meta: StudioMeta): boolean;
  readBook(meta: StudioMeta, chapter?: number): StudioBookInfo | null;
  availableThemes(language: string): StudioThemeOption[];
  validateEdit(meta: StudioMeta, patches: readonly StudioPatch[], changes: readonly StudioPatch[]): string | null;
  checkDraft(meta: StudioMeta, patches: readonly StudioPatch[]): Promise<{ ok: boolean; problems: string[] }>;
  previewDraft(meta: StudioMeta, patches: readonly StudioPatch[], language: string): Promise<StudioPreviewResult>;
  playtestDraft(meta: StudioMeta, patches: readonly StudioPatch[], language: string, useRealModel?: boolean): Promise<{ ok: boolean; opening: string; problems: string[] }>;
  dryRunDraft(meta: StudioMeta, patches: readonly StudioPatch[], confirmDigest: string, language: string): Promise<{ ok: boolean; digest: string; uses: string[]; summary: string; problems: string[] }>;
};

export const studioPreviewBlockSchema = z.strictObject({
  plugin: z.string(),
  block: z.json(),
});

export const studio = defineContract("studio@1", {
  methods: {
    status: {
      description: "Read current Studio session metadata, active slug, check summary, pack metadata, and text patches.",
      input: z.null(),
      output: z.strictObject({
        kind: studioKindSchema,
        slug: z.string(),
        language: z.string(),
        sessionId: z.string(),
        sourceSlug: z.string().optional(),
        ok: z.boolean(),
        problems: z.array(z.string()),
        patches: z.array(studioPatchSchema),
        files: z.array(studioFileEntrySchema).optional(),
        digest: z.string().optional(),
        uses: z.array(z.string()).optional(),
        sensitive: z.array(z.string()).optional(),
        themeModes: z.array(z.enum(["dark", "light"])).optional(),
        themeSettings: z.record(z.string(), z.json()).optional(),
        worldTheme: z.string().optional(),
        worldThemeSettings: z.record(z.string(), z.json()).optional(),
        availableThemes: z.array(studioThemeOptionSchema).optional(),
        hasBook: z.boolean().optional(),
      }),
      effect: "read",
      callers: ["player", "plugin"],
    },
    readFile: {
      description: "Read raw UTF-8 text of a file in the current Studio draft.",
      input: z.strictObject({ path: z.string().min(1).max(120) }),
      output: z.strictObject({ path: z.string(), content: z.string() }),
      effect: "read",
      callers: ["player"],
    },
    patchFiles: {
      description: "Atomically apply direct workbench text edits to the current Studio draft and run pack validation.",
      input: z.strictObject({ changes: z.array(studioPatchSchema).min(1).max(48) }),
      output: z.strictObject({ ok: z.boolean(), problems: z.array(z.string()) }),
      effect: "write",
      callers: ["player"],
    },
    book: {
      description: "Read attached source book table of contents and optional chapter excerpt (read-only, never exported).",
      input: z.strictObject({ chapter: z.int().min(1).max(60).optional() }).nullable(),
      output: studioBookInfoSchema.nullable(),
      effect: "read",
      callers: ["player"],
    },
    preview: {
      description: "Build live initial right-panel preview blocks from the current Studio draft.",
      input: z.null(),
      output: z.strictObject({
        status: z.array(studioPreviewBlockSchema),
        panel: z.array(studioPreviewBlockSchema),
        problems: z.array(z.string()),
        relationsPlugin: z.string().optional(),
      }),
      effect: "read",
      callers: ["player", "plugin"],
    },
    check: {
      description: "Run full pack validation on the current Studio draft and record diagnostics.",
      input: z.null(),
      output: z.strictObject({ ok: z.boolean(), problems: z.array(z.string()) }),
      effect: "write",
      callers: ["player"],
    },
    playtest: {
      description: "Run an isolated in-memory 1-turn sandbox playtest on the current World draft without touching saves.",
      input: z.strictObject({ useRealModel: z.boolean().optional() }).optional(),
      output: z.strictObject({ ok: z.boolean(), opening: z.string(), problems: z.array(z.string()) }),
      effect: "write",
      callers: ["player"],
    },
    dryRun: {
      description: "Run an explicit user-confirmed ephemeral QuickJS dry-run bound to the inspected plugin source digest.",
      input: z.strictObject({ confirmDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
      output: z.strictObject({
        ok: z.boolean(),
        digest: z.string(),
        uses: z.array(z.string()),
        summary: z.string(),
        problems: z.array(z.string()),
      }),
      effect: "write",
      callers: ["player"],
    },
  },
});
