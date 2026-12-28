import { z } from "zod";
import { pick } from "#kernel";
import type { ReleaseNotes } from "./messages.ts";

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseSemver(raw: string) {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  const pre = m[4]?.split(".") ?? [];
  if (pre.some((p) => /^\d+$/.test(p) && /^0\d+/.test(p))) return null;
  return { parts: [m[1]!, m[2]!, m[3]!] as const, pre, text: pre.length ? `${m[1]}.${m[2]}.${m[3]}-${pre.join(".")}` : `${m[1]}.${m[2]}.${m[3]}` };
}

export function cmpSemver(left: string, right: string): number | null {
  const a = parseSemver(left), b = parseSemver(right);
  if (!a || !b) return null;
  const num = (x: string, y: string) => (x.length !== y.length ? (x.length < y.length ? -1 : 1) : x === y ? 0 : x < y ? -1 : 1);
  for (let i = 0; i < 3; i++) { const d = num(a.parts[i]!, b.parts[i]!); if (d !== 0) return d; }
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    return xn && yn ? num(x, y) : xn !== yn ? (xn ? -1 : 1) : x < y ? -1 : 1;
  }
  return 0;
}

const text = z.string().trim().min(1);
const localized = z.strictObject({ en: text, zh: text.optional(), ja: text.optional(), ru: text.optional() });
const category = z.enum(["features", "improvements", "performance", "fixes", "other"]);
const item = z.strictObject({
  category, area: localized.optional(), summary: localized,
  details: z.array(localized).optional(), pr: z.int().positive().optional(),
});
const release = z.strictObject({
  version: text.refine(v => parseSemver(v)?.text === v),
  date: z.iso.date().optional(), items: z.array(item).min(1),
});
export const changelog = z.strictObject({
  schema: z.literal(1), releases: z.array(release).min(1)
    .refine(rows => new Set(rows.map(r => r.version)).size === rows.length, "Duplicate release"),
});
type Release = z.infer<typeof release>;

export function markdownNotes(data: unknown): Release[] {
  const rows = z.array(z.object({ tag_name: z.string(), body: z.string().nullish(),
    draft: z.boolean().optional(), prerelease: z.boolean().optional() })).parse(data);
  const releases: Release[] = [];
  for (const row of rows) {
    const version = parseSemver(row.tag_name)?.text;
    if (!version || row.draft || row.prerelease || releases.some(r => r.version === version)) continue;
    const items: Release["items"] = [];
    let section: z.infer<typeof category> | undefined, area: string | undefined;
    for (const line of (row.body ?? "").split(/\r?\n/)) {
      if (line.startsWith("### ")) area = line.slice(4).trim();
      else if (line.startsWith("#")) {
        section = category.safeParse(/^## (.+)$/.exec(line)?.[1]?.trim().toLowerCase()).data;
        area = undefined;
      } else if (section && line.startsWith("- ")) {
        const pr = / \(#(\d+)\)$/.exec(line);
        const summary = line.slice(2, pr?.index).trim();
        if (summary) items.push({ category: section, summary: { en: summary },
          ...(area && { area: { en: area } }), ...(pr && { pr: Number(pr[1]) }) });
      }
    }
    if (items.length) releases.push({ version, items });
  }
  return releases;
}

export function selectNotes(rows: Release[], current: string, latest: string, language: string): ReleaseNotes {
  const newer = cmpSemver(latest, current) === 1;
  const matches = rows.filter(({ version }) => newer
    ? cmpSemver(version, current) === 1 && (cmpSemver(version, latest) ?? 1) <= 0
    : cmpSemver(version, current) === 0).sort((a, b) => cmpSemver(b.version, a.version)!);
  const shown = matches.slice(0, 40);
  const local = (value: z.infer<typeof localized>) => pick(value, language) ?? value.en;
  return { total: matches.length, versions: shown.map(r => r.version),
    items: shown.flatMap(({ version, items }) => items.map(i => ({
      version, category: i.category, area: i.area && local(i.area), summary: local(i.summary),
      details: i.details?.map(local) ?? [], pr: i.pr,
    }))) };
}
