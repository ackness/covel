import { z } from "zod";
import { appendOnly, definePlugin, every, fail, view, type BlockInput, type Ctx } from "#kernel";
import { facts } from "#contracts/facts";
import { lore, loreCategorySchema, type LoreCategory, type LoreEntryView } from "#contracts/lore";
import { scene } from "#contracts/scene";

const CATEGORIES: readonly LoreCategory[] = ["person", "place", "item", "legend"];

const entrySchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  keys: z.array(z.string()).default([]).describe("Other words that mean the same"),
  secondaryKeys: z.array(z.string()).default([]).describe("Additional words required alongside a primary keyword"),
  caseSensitive: z.boolean().default(false).describe("Match keywords with exact letter casing"),
  priority: z.int().default(0).describe("Higher priority entries are injected first when several match"),
  tags: z.array(z.string()).default([]).describe("Labels for filtering and grouping"),
  rarity: z.string().trim().min(1).optional().describe("Optional rarity or tier label"),
  text: z.string().describe("For the narrator"),
  always: z.boolean().optional().describe("Tell the narrator even before the entry comes up"),
  about: z.string().optional().describe("For the player"),
  person: z.boolean().default(false).describe("Show as a character card in the panel once met"),
  category: loreCategorySchema.optional().describe("Almanac category: person, place, item or legend"),
  hidden: z.boolean().default(false).describe("Keep hidden from the player until explicitly learned"),
  image: z.string().optional().describe("Picture for the card"),
  voice: z.string().trim().min(1).optional().describe("How this character speaks, acts, or thinks for the narrator"),
  rules: z.array(z.string().trim().min(1)).default([]).describe("Roleplay notes or rules for the narrator"),
  secrets: z.array(z.string().trim().min(1)).default([]).describe("Private knowledge or hidden agenda known only to this character"),
});
const settings = z
  .strictObject({
    entries: z.array(entrySchema).meta({ description: "People, places, items and legends introduced when mentioned or discovered", grows: true }),
  })
  .superRefine(({ entries }, issue) => {
    const seen = new Set<string>();
    for (const e of entries) {
      const key = e.id.trim().toLowerCase();
      if (seen.has(key)) issue.addIssue({ code: "custom", message: `duplicate id ${e.id}` });
      seen.add(key);
    }
  });
const foundRecord = z.strictObject({
  id: z.string(),
  name: z.string(),
  category: loreCategorySchema,
  about: z.string().default(""),
  keys: z.array(z.string()).default([]),
  dynamic: z.boolean().optional(),
});
const filterSchema = z.strictObject({
  category: loreCategorySchema.nullable().default(null),
  query: z.string().nullable().default(null),
});
const state = {
  told: appendOnly(z.string()),
  found: appendOnly(foundRecord),
  filter: filterSchema.nullable().default(null),
};
const uses = { scenes: every(scene) };
type C = Ctx<typeof uses, typeof state, typeof settings>;

/** More at once would drown what the player just said; the rest comes when it is mentioned again. */
const AT_ONCE = 4;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const entryCategory = (e: { category?: LoreCategory; person?: boolean }): LoreCategory | undefined => e.category ?? (e.person ? "person" : undefined);
const chunk = <T>(xs: T[], n = 100): T[][] => (xs.length <= n ? [xs] : Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n)));
const mergeKeys = (base: readonly string[], extra: readonly string[]) =>
  extra.reduce((out, k) => (out.some((e) => same(e, k)) ? out : [...out, k]), [...base]);
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 3)}...`);

function formatFact(e: z.output<typeof entrySchema>): string {
  const notes: string[] = [];
  if (e.voice) notes.push(`Voice: ${clip(e.voice, 300)}`);
  if (e.rules.length) notes.push(`Rules: ${e.rules.join("; ")}`);
  return notes.length ? `${e.name}: ${e.text} [${clip(notes.join(" | "), 500)}]` : `${e.name}: ${e.text}`;
}

function appendNote(current: string, addition: string): string {
  const clean = addition.trim();
  if (!clean || current.toLowerCase().includes(clean.toLowerCase())) return current;
  return current ? `${current} ${clean}` : clean;
}

type Merged = LoreEntryView & { tags: string[]; rarity?: string; visible: boolean; dynamic: boolean };

async function collect(ctx: C) {
  const met = new Set(await ctx.state.get("told"));
  const byKey = new Map<string, Merged>();
  for (const e of ctx.settings.entries) {
    const category = entryCategory(e);
    if (!category) continue;
    byKey.set(`p:${e.id}`, {
      id: e.id, name: e.name, category, about: e.about ?? "", keys: [...e.keys], tags: [...e.tags],
      ...(e.rarity ? { rarity: e.rarity } : {}), ...(e.image ? { image: e.image } : {}),
      visible: !e.hidden && met.has(e.id), dynamic: false,
    });
  }
  for (const r of await ctx.state.get("found")) {
    const presetKey = `p:${r.id}`;
    const dynKey = `d:${r.id}`;
    // Dynamic discoveries stay isolated from preset entries even if a preset later reuses the same id.
    const key = r.dynamic === true ? dynKey : r.dynamic === false ? presetKey : byKey.has(presetKey) ? presetKey : dynKey;
    const existing = byKey.get(key);
    if (existing) {
      existing.visible = true;
      existing.about = appendNote(existing.about, r.about);
      existing.keys = mergeKeys(existing.keys, r.keys);
    } else {
      const author = key === presetKey ? ctx.settings.entries.find((e) => e.id === r.id) : undefined;
      byKey.set(key, {
        id: r.id, name: author?.name ?? r.name, category: r.category,
        about: appendNote(author?.about ?? "", r.about), keys: mergeKeys(author?.keys ?? [], r.keys),
        tags: [...(author?.tags ?? [])], ...(author?.rarity ? { rarity: author.rarity } : {}),
        ...(author?.image ? { image: author.image } : {}), visible: true, dynamic: !author,
      });
    }
  }
  const all = [...byKey.values()];
  const visibleMerged = all.filter((e) => e.visible);
  const toView = ({ id, name, category, about, keys, image }: Merged): LoreEntryView => ({ id, name, category, about, keys, ...(image ? { image } : {}) });
  const visible: LoreEntryView[] = visibleMerged.map(toView);
  const counts: Record<LoreCategory, number> = { person: 0, place: 0, item: 0, legend: 0 };
  for (const e of visible) counts[e.category] += 1;
  return { all, visible, visibleMerged, toView, counts };
}

const matchesQuery = (e: Merged, query: string) =>
  !query.trim() || [e.name, e.about, ...e.keys, ...e.tags, ...(e.rarity ? [e.rarity] : [])].some((f) => f.toLowerCase().includes(query.trim().toLowerCase()));

/** Introduces lore as it comes up and keeps a player-safe almanac of discovered people, places, items and legends. */
export default definePlugin({ id: "official.lore", uses, state, settings })
  .provide(lore, {
    async learn({ id, name, category, about, keys }, ctx) {
      const { all } = await collect(ctx);
      let author: z.output<typeof entrySchema> | undefined;
      let existing: Merged | undefined;
      let isDynamic = true;
      if (id !== undefined) {
        const presetAuthor = ctx.settings.entries.find((e) => e.id === id);
        const presetEntry = all.find((e) => !e.dynamic && e.id === id);
        const dynEntry = all.find((e) => e.dynamic && e.id === id);
        if (!presetAuthor && !dynEntry) throw fail("not_found", `No almanac entry "${id}"`);
        const presetCat = presetEntry?.category ?? (presetAuthor ? entryCategory(presetAuthor) : undefined);
        const presetFits = Boolean(presetAuthor) && (presetAuthor!.hidden ? presetCat === category : presetCat === undefined || presetCat === category);
        const dynFits = Boolean(dynEntry) && dynEntry!.category === category;
        if (presetFits && dynFits) throw fail("conflict", `Almanac entry "${id}" is ambiguous in ${category}`);
        if (!presetFits && !dynFits)
          throw fail("conflict", `Almanac entry "${id}" belongs to ${presetCat ?? dynEntry?.category ?? "another category"}, not ${category}`);
        if (presetFits) ((author = presetAuthor), (existing = presetEntry), (isDynamic = false));
        else ((existing = dynEntry), (isDynamic = true));
      } else {
        const hiddenIds = new Set(ctx.settings.entries.filter((e) => e.hidden).map((e) => e.id));
        const matches = all.filter(
          (e) => e.category === category && (e.dynamic || !hiddenIds.has(e.id) || e.visible) && (same(e.name, name) || e.keys.some((k) => same(k, name))),
        );
        if (matches.length > 1) throw fail("conflict", `Ambiguous almanac entry "${name}" in ${category}`);
        existing = matches[0];
        author = existing && !existing.dynamic ? ctx.settings.entries.find((e) => e.id === existing!.id) : undefined;
        isDynamic = !author;
      }
      const targetId = existing?.id ?? author?.id ?? ctx.id("lore", (c) => all.some((e) => e.id === c) || ctx.settings.entries.some((e) => e.id === c));
      const targetName = existing?.name ?? author?.name ?? name;
      const baseAbout = existing?.about ?? author?.about ?? "";
      const nextAbout = appendNote(baseAbout, about);
      if (!nextAbout) throw fail("invalid_input", `Almanac entry "${targetName}" needs a brief summary`);

      const alreadyVisible = Boolean(existing?.visible);
      const baseKeys = existing?.keys ?? author?.keys ?? [];
      if (alreadyVisible && nextAbout === baseAbout && mergeKeys(baseKeys, keys).length === baseKeys.length)
        return { id: targetId, created: false };

      await ctx.state.append("found", { id: targetId, name: targetName, category: existing?.category ?? category, about, keys, dynamic: isDynamic });
      await ctx.show({ type: "text", text: { key: alreadyVisible ? "updated" : "discovered", values: { name: targetName } } });
      return { id: targetId, created: !alreadyVisible };
    },
    async search({ category, query }, ctx) {
      const { visibleMerged, toView, counts } = await collect(ctx);
      return {
        total: visibleMerged.length,
        counts,
        entries: visibleMerged.filter((e) => (!category || e.category === category) && (!query || matchesQuery(e, query))).map(toView),
      };
    },
    async filter({ category, query }, ctx) {
      const current = (await ctx.state.get("filter")) ?? { category: null, query: null };
      const nextCategory = category === undefined ? current.category : (category || null);
      const nextQuery = query === undefined ? current.query : (query?.trim() || null);
      if (nextCategory === current.category && nextQuery === current.query) return null;
      await ctx.state.set("filter", nextCategory === null && nextQuery === null ? null : { category: nextCategory, query: nextQuery });
      return null;
    },
    async profiles({ ids }, ctx) {
      const wanted = ids?.map((s) => s.trim().toLowerCase()).filter(Boolean);
      const unlocked = new Set((await ctx.state.get("found")).filter((r) => !r.dynamic).map((r) => r.id));
      return ctx.settings.entries
        .filter((e) => entryCategory(e) === "person" && (!e.hidden || unlocked.has(e.id)))
        .filter((e) => !wanted?.length || [e.id, e.name, ...e.keys].some((k) => wanted.includes(k.trim().toLowerCase())))
        .map((e) => ({
          id: e.id,
          name: e.name,
          keys: [...e.keys],
          text: e.text,
          ...(e.voice ? { voice: e.voice } : {}),
          rules: [...e.rules],
          secrets: [...e.secrets],
        }));
    },
  })
  .provide(facts, {
    async tell({ news, before }, ctx) {
      const { entries } = ctx.settings;
      const met = await ctx.state.get("told");
      const unlocked = new Set((await ctx.state.get("found")).filter((r) => !r.dynamic).map((r) => r.id));
      const present = new Set<string>();
      for (const s of ctx.use.scenes) {
        for (const p of (await s.current(null)).present) {
          for (const k of [p.id, p.name, ...p.aliases]) {
            const norm = k.trim().toLowerCase();
            if (norm) present.add(norm);
          }
        }
      }
      const inScene = (e: z.output<typeof entrySchema>) =>
        present.size > 0 && entryCategory(e) === "person" && [e.id, e.name, ...e.keys].some((k) => present.has(k.trim().toLowerCase()));
      const rawPassage = `${before}\n${news}`, lowerPassage = rawPassage.toLowerCase();
      const hasWord = (w: string, cs: boolean) => { const s = w.trim(); return Boolean(s) && (cs ? rawPassage.includes(s) : lowerPassage.includes(s.toLowerCase())); };
      const triggers = (e: z.output<typeof entrySchema>) =>
        [e.name, ...e.keys].some((w) => hasWord(w, e.caseSensitive)) &&
        (e.secondaryKeys.length === 0 || e.secondaryKeys.some((w) => hasWord(w, e.caseSensitive)));
      const byOrder = (a: { e: z.output<typeof entrySchema>; idx: number }, b: { e: z.output<typeof entrySchema>; idx: number }) =>
        Number(inScene(b.e)) - Number(inScene(a.e)) || b.e.priority - a.e.priority || a.idx - b.idx;
      const newlyMet = entries
        .map((e, idx) => ({ e, idx }))
        .filter(({ e }) => !e.hidden && !met.includes(e.id) && (triggers(e) || inScene(e)))
        .sort(byOrder)
        .slice(0, AT_ONCE)
        .map(({ e }) => e);
      for (const { id } of newlyMet) {
        met.push(id);
        await ctx.state.append("told", id);
      }
      const out: [string, string][] = entries
        .map((e, idx) => ({ e, idx }))
        .filter(({ e: { id, always, hidden } }) => (!hidden && (always || met.includes(id))) || unlocked.has(id))
        .sort(byOrder)
        .map(({ e }) => [`lore/${e.id}`, formatFact(e)]);
      for (const e of (await collect(ctx)).all) if (e.dynamic) out.push([`lore/dyn/${e.id}`, `${e.name}: ${e.about}`]);
      return Object.fromEntries(out);
    },
    async check(_, ctx) {
      const { all } = await collect(ctx);
      const fmt = (e: Merged) => `- ${e.id}: ${e.name} [${e.category}]${e.keys.length ? ` (${e.keys.join(", ")})` : ""}`;
      const known = all.filter((e) => e.visible);
      const locked = all.filter((e) => !e.visible);
      return [
        ...(known.length ? [ctx.t("known_list"), ...known.map(fmt)] : []),
        ...(locked.length ? [ctx.t("locked_list"), ...locked.map(fmt)] : []),
      ].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const { visibleMerged: visible, counts } = await collect(ctx);
      if (visible.length === 0) return [];
      const active = await ctx.state.get("filter");
      const rowOf = (e: Merged) => {
        const meta = [...(e.rarity ? [`[${e.rarity}]`] : []), ...e.tags.map((t) => `#${t}`)].join(" ");
        return { name: e.name, value: meta ? (e.about ? `${e.about} (${meta})` : meta) : e.about };
      };
      const portrait = (e: Merged) => ({
        place: "panel" as const,
        block: {
          type: "card" as const, title: e.name, ...(e.about ? { text: e.about } : {}), ...(e.image ? { image: e.image } : {}),
          rows: [
            ...(e.rarity ? [{ name: { key: "rarity" }, value: e.rarity }] : []),
            ...(e.tags.length ? [{ name: { key: "tags" }, value: e.tags.join(", ") }] : []),
          ],
        },
      });
      if (!active && visible.every((e) => e.category === "person")) return visible.map(portrait);

      const shown = visible.filter((e) => (!active?.category || e.category === active.category) && (!active?.query || matchesQuery(e, active.query)));
      const blocks: { place: "panel"; block: BlockInput }[] = [];
      if (active?.query) {
        if (shown.length === 0) {
          blocks.push({ place: "panel", block: { type: "card", title: { key: "search_title", values: { query: active.query } }, text: { key: "no_matches" }, rows: [] } });
        } else {
          for (const part of chunk(shown))
            blocks.push({
              place: "panel",
              block: { type: "card", title: { key: "search_title", values: { query: active.query } }, rows: part.map(rowOf) },
            });
        }
      } else if (shown.length === 0) {
        blocks.push({ place: "panel", block: { type: "card", title: { key: "title" }, text: { key: "no_matches" }, rows: [] } });
      } else {
        for (const category of CATEGORIES) {
          const group = shown.filter((e) => e.category === category);
          if (!group.length) continue;
          const rows = category === "person" ? group.filter((e) => !e.image) : group;
          if (category === "person") blocks.push(...group.filter((e) => e.image).map(portrait));
          if (rows.length)
            for (const part of chunk(rows))
              blocks.push({
                place: "panel",
                block: { type: "card", title: { key: `group_${category}`, values: { count: rows.length } }, rows: part.map(rowOf) },
              });
        }
      }

      const nonEmpty = CATEGORIES.filter((c) => counts[c] > 0);
      if (visible.length >= 2 || active !== null) {
        const cats = active?.category && !nonEmpty.includes(active.category) ? [...nonEmpty, active.category] : nonEmpty;
        const fields: Extract<BlockInput, { type: "form" }>["fields"] = [
          ...(cats.length >= 2 || active?.category ? [{
            kind: "select" as const, name: "category", label: { key: "filter_category" }, value: active?.category ?? "",
            options: [{ value: "", label: { key: "filter_all", values: { count: visible.length } } }, ...cats.map((c) => ({ value: c, label: { key: `group_${c}`, values: { count: counts[c] } } }))],
          }] : []),
          { kind: "text", name: "query", label: { key: "filter_query" }, value: active?.query ?? "", placeholder: { key: "filter_query_hint" } },
        ];
        blocks.push({ place: "panel", block: { type: "form", inline: true, call: "lore@1/filter", input: { category: null }, fields, submit: { key: "filter_apply" } } });
      }
      return blocks;
    },
  });
