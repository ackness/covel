import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Json } from "#kernel";
import { worldManifestSchema } from "../plugins/world-author/index.ts";
import { findPacks, pluginManifest, themeManifest } from "./packs.ts";
import { pluginSchemasFor } from "./world-author.ts";

const REPO_ROOT = join(import.meta.dirname, "..");

type GuideSource = { id: string; title: string; path: string; kind: "md" | "dir" };
const GUIDE_SOURCES: readonly GuideSource[] = [
  { id: "world.skill", title: "World authoring workflow & checklist", path: ".claude/skills/create-world/SKILL.md", kind: "md" },
  { id: "world.authors", title: "World manifest, localization, extensions, secrets & validation", path: "docs/authors.md", kind: "md" },
  { id: "world.gameplay", title: "Gameplay presets, narrators, openings, style & compaction", path: "docs/start/gameplay.md", kind: "md" },
  { id: "world.state", title: "Sheet values, affinity, world rules, plot, deadlines & time", path: "docs/mechanics/state-and-plot.md", kind: "md" },
  { id: "world.checks", title: "Character point buy, persona, checks, clocks & combat", path: "docs/mechanics/checks-and-combat.md", kind: "md" },
  { id: "world.systems", title: "Items, trading, lore almanac, journal & relations graph", path: "docs/mechanics/world-systems.md", kind: "md" },
  { id: "world.media", title: "Scene stage, music tracks, assets & multimodal media", path: "docs/mechanics/stage-and-media.md", kind: "md" },
  { id: "world.agents", title: "Turn pipeline, agent@1, watch@1, signals@1 & actors", path: "docs/mechanics/agents-and-actors.md", kind: "md" },
  { id: "world.reference", title: "All 35 official plugins, contracts & visibility matrix", path: "docs/reference/plugins.md", kind: "md" },
  { id: "world.template", title: "Minimal world pack starter files", path: "templates/world", kind: "dir" },
  { id: "theme.guide", title: "Theme packs, tokens, settings, Safe Mode & data-slot catalog", path: "docs/themes.md", kind: "md" },
  { id: "plugin.skill", title: "Plugin authoring workflow & QuickJS sandbox rules", path: ".claude/skills/create-plugin/SKILL.md", kind: "md" },
  { id: "plugin.guide", title: "Sandboxed plugins, views, forms, limits & testing", path: "docs/plugins.md", kind: "md" },
  { id: "plugin.template", title: "Minimal plugin pack starter files", path: "templates/plugin", kind: "dir" },
];
export const STUDIO_GUIDE_PATHS: readonly string[] = GUIDE_SOURCES.map((g) => g.path);

type Section = { heading: string; body: string };

function parseMarkdownSections(md: string): Section[] {
  const sections: Section[] = [];
  let heading = "Overview";
  let buf: string[] = [];
  for (const line of md.split("\n")) {
    const m = /^##+\s+(.+)$/.exec(line);
    if (m) {
      if (buf.length) sections.push({ heading, body: buf.join("\n").trim() });
      heading = m[1]!.trim();
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  if (buf.length) sections.push({ heading, body: buf.join("\n").trim() });
  return sections;
}

function readDirBundle(relPath: string): Section[] {
  const dir = join(REPO_ROOT, relPath);
  if (!existsSync(dir)) return [];
  const out: Section[] = [];
  const walk = (sub: string) => {
    const cur = sub ? join(dir, sub) : dir;
    for (const ent of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = sub ? `${sub}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(rel);
      else if (ent.isFile() && /\.(?:json|md|txt|ts|css)$/i.test(ent.name)) {
        out.push({ heading: rel, body: readFileSync(join(dir, rel), "utf8").slice(0, 6000) });
      }
    }
  };
  walk("");
  return out;
}

const sectionCache = new Map<string, Section[]>();
function loadGuideSections(id: string): Section[] {
  const cached = sectionCache.get(id);
  if (cached) return cached;
  const src = GUIDE_SOURCES.find((g) => g.id === id);
  if (!src) return [];
  const full = join(REPO_ROOT, src.path);
  const secs = src.kind === "dir"
    ? readDirBundle(src.path)
    : existsSync(full) ? parseMarkdownSections(readFileSync(full, "utf8")) : [];
  sectionCache.set(id, secs);
  return secs;
}

/** Compact catalog of logical guide topics & headings for the Studio system prompt (zero host paths). */
export function listStudioGuides(): { id: string; title: string; sections: string[] }[] {
  return GUIDE_SOURCES.map((g) => ({
    id: g.id,
    title: g.title,
    sections: loadGuideSections(g.id).map((s) => s.heading),
  }));
}

/** Reads a guide topic (optionally filtered to matching section heading), bounded to keep prompts lean. */
export function readStudioGuide(topic: string, section?: string): string {
  const secs = loadGuideSections(topic.trim());
  if (secs.length === 0) return `Unknown guide topic "${topic}". Available: ${GUIDE_SOURCES.map((g) => g.id).join(", ")}`;
  if (!section?.trim()) {
    const joined = secs.map((s) => s.body).join("\n\n");
    if (joined.length <= 8000) return joined;
    return `Sections in "${topic}" (pass section to read one):\n${secs.map((s) => `- ${s.heading}`).join("\n")}`;
  }
  const needle = section.trim().toLowerCase();
  const hits = secs.filter((s) => s.heading.toLowerCase().includes(needle));
  if (hits.length === 0) return `No section matching "${section}" in "${topic}". Available:\n${secs.map((s) => `- ${s.heading}`).join("\n")}`;
  return hits.map((s) => `## ${s.heading}\n${s.body}`).join("\n\n").slice(0, 10_000);
}

/** Returns exact Zod JSON Schema for any official plugin settings or pack manifest (world/theme/plugin). */
export async function inspectStudioSchema(packsDir: string | undefined, id: string): Promise<Json> {
  const key = id.trim();
  if (key === "world.manifest" || key === "world.json") return z.toJSONSchema(worldManifestSchema, { io: "input", unrepresentable: "any" }) as Json;
  if (key === "theme.manifest" || key === "theme.json") return z.toJSONSchema(themeManifest, { io: "input", unrepresentable: "any" }) as Json;
  if (key === "plugin.manifest" || key === "plugin.json") return z.toJSONSchema(pluginManifest, { io: "input", unrepresentable: "any" }) as Json;
  // Built-in official plugins only: never load untrusted external plugins during Studio schema inspection.
  const builtinPacks = findPacks();
  if (key === "list" || key === "*") {
    return {
      manifests: ["world.manifest", "theme.manifest", "plugin.manifest"],
      plugins: [...builtinPacks.plugins.keys()].sort(),
    };
  }
  if (!builtinPacks.plugins.has(key)) {
    return { error: `Unknown official plugin or manifest "${key}"`, available: [...builtinPacks.plugins.keys()].sort() };
  }
  const schemas = await pluginSchemasFor(packsDir ?? "", [key]);
  return schemas[key] ?? { note: `Plugin "${key}" has no configurable settings schema.` };
}
