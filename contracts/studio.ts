import { z } from "zod";
import { defineContract } from "#kernel";

export const studioKindSchema = z.enum(["world", "theme", "plugin"]);
export type StudioKind = z.output<typeof studioKindSchema>;

export const studioPatchSchema = z.strictObject({
  path: z.string().min(1).max(120),
  content: z.string().nullable(),
});
export type StudioPatch = z.output<typeof studioPatchSchema>;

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
        digest: z.string().optional(),
        uses: z.array(z.string()).optional(),
        sensitive: z.array(z.string()).optional(),
        themeModes: z.array(z.enum(["dark", "light"])).optional(),
        themeSettings: z.record(z.string(), z.json()).optional(),
      }),
      effect: "read",
      callers: ["player", "plugin"],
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
