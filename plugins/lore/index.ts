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
    entries: z.array(entrySchema).default([]).meta({ description: "People, places, items and legends introduced when mentioned or discovered", grows: true }),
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
const state = {
  told: appendOnly(z.string()),
  found: appendOnly(foundRecord),
};
const uses = { scenes: every(scene) };
type C = Ctx<typeof uses, typeof state, typeof settings>;

/** More at once would drown what the player just said; the rest comes when it is mentioned again. */
const AT_ONCE = 4;
const norm = (s: string) => s.trim().toLowerCase();
const same = (a: string, b: string) => norm(a) === norm(b);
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
  const visible = all.filter((e) => e.visible);
  return { all, visible };
}

const matchesQuery = (e: Merged, needle: string): boolean =>
  !needle || [e.name, e.about, ...e.keys, ...e.tags, ...(e.rarity ? [e.rarity] : [])].some((f) => f.toLowerCase().includes(needle));

async function passageMatches(ctx: C, rawPassage: string) {
  const met = new Set(await ctx.state.get("told"));
  const found = await ctx.state.get("found");
  const unlocked = new Set(found.filter((r) => !r.dynamic).map((r) => r.id));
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
  const lowerPassage = rawPassage.toLowerCase();
  const hasWord = (w: string, cs = false) => { const s = w.trim(); return Boolean(s) && (cs ? rawPassage.includes(s) : lowerPassage.includes(s.toLowerCase())); };
  const triggers = (e: { name: string; keys: string[]; caseSensitive?: boolean; secondaryKeys?: string[] }) =>
    [e.name, ...e.keys].some((w) => hasWord(w, e.caseSensitive)) &&
    (!e.secondaryKeys?.length || e.secondaryKeys.some((w) => hasWord(w, e.caseSensitive)));
  const active = ({ hidden, always, id }: z.output<typeof entrySchema>) => (!hidden && (always || met.has(id))) || unlocked.has(id);
  return { met, active, inScene, triggers };
}

/** Introduces lore as it comes up and keeps a player-safe almanac of discovered people, places, items and legends. */
export default definePlugin({ id: "official.lore", uses, state, settings })
  .provide(lore, {
    async learn({ id, name, category, about, keys }, ctx) {
      const { all } = await collect(ctx);
      let author: z.output<typeof entrySchema> | undefined;
      let existing: Merged | undefined;
      const hiddenIds = new Set(ctx.settings.entries.filter((e) => e.hidden).map((e) => e.id));
      const available = (e: Merged) => e.category === category && (e.dynamic || !hiddenIds.has(e.id) || e.visible);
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
        if (presetFits) author = presetAuthor;
        existing = presetFits ? presetEntry : dynEntry;
      } else {
        const matches = all.filter((e) => available(e) && (same(e.name, name) || e.keys.some((k) => same(k, name))));
        if (matches.length > 1) throw fail("conflict", `Ambiguous almanac entry "${name}" in ${category}`);
        existing = matches[0];
        author = existing && !existing.dynamic ? ctx.settings.entries.find((e) => e.id === existing!.id) : undefined;
      }
      const targetId = existing?.id ?? author?.id ?? ctx.id("lore", (c) => all.some((e) => e.id === c) || ctx.settings.entries.some((e) => e.id === c));
      const targetName = existing?.name ?? author?.name ?? name;
      const baseAbout = existing?.about ?? author?.about ?? "";
      const nextAbout = appendNote(baseAbout, about);
      if (!nextAbout) throw fail("invalid_input", `Almanac entry "${targetName}" needs a brief summary`);

      const alreadyVisible = Boolean(existing?.visible);
      const baseKeys = existing?.keys ?? author?.keys ?? [];
      const modelPerson = ctx.caller === "model" && category === "person";
      if (modelPerson && author) {
        const known = new Set([author.name, ...baseKeys].map(norm));
        if (![name, ...keys].every((key) => known.has(norm(key))))
          throw fail("conflict", "Copy the listed name exactly and omit keys. Put any disputed name in an attributed journal note only.");
      } else if (modelPerson && keys.length) {
        const aliases = new Set(keys.map(norm));
        if (all.some((e) => !e.dynamic && available(e) && aliases.has(norm(e.name))))
          throw fail("conflict", "A different person already has that name. Omit keys and attribute disputed names in the journal.");
      }
      if (alreadyVisible && nextAbout === baseAbout && mergeKeys(baseKeys, keys).length === baseKeys.length)
        return { id: targetId, created: false };

      await ctx.state.append("found", { id: targetId, name: targetName, category: existing?.category ?? category, about, keys, dynamic: !author });
      await ctx.show({ type: "text", text: { key: alreadyVisible ? "updated" : "discovered", values: { name: targetName } } });
      return { id: targetId, created: !alreadyVisible };
    },
    async search({ category, query }, ctx) {
      const { visible } = await collect(ctx);
      const counts: Record<LoreCategory, number> = { person: 0, place: 0, item: 0, legend: 0 };
      for (const e of visible) counts[e.category] += 1;
      const needle = query ? norm(query) : "";
      const entries = visible
        .filter((e) => (!category || e.category === category) && (!needle || matchesQuery(e, needle)))
        .map(({ id, name, category: cat, about, keys, image }): LoreEntryView => ({ id, name, category: cat, about, keys, ...(image ? { image } : {}) }));
      return { total: visible.length, counts, entries };
    },
    async profiles({ ids }, ctx) {
      const wantedSet = new Set(ids?.map(norm).filter(Boolean));
      const unlocked = new Set((await ctx.state.get("found")).filter((r) => !r.dynamic).map((r) => r.id));
      return ctx.settings.entries
        .filter((e) => entryCategory(e) === "person" && (!e.hidden || unlocked.has(e.id)))
        .filter((e) => wantedSet.size === 0 || [e.id, e.name, ...e.keys].some((k) => wantedSet.has(norm(k))))
        .map((e) => ({
          id: e.id, name: e.name, keys: [...e.keys], text: e.text,
          ...(e.voice ? { voice: e.voice } : {}), rules: [...e.rules], secrets: [...e.secrets],
        }));
    },
    async match(text, ctx) {
      const { active, inScene, triggers } = await passageMatches(ctx, text);
      const ids = ctx.settings.entries
        .filter((e) => active(e) && ((!e.hidden && (e.always || inScene(e))) || triggers(e)))
        .map((e) => `lore/${e.id}`);
      for (const e of (await collect(ctx)).all) if (e.dynamic && triggers(e)) ids.push(`lore/dyn/${e.id}`);
      return ids;
    },
  })
  .provide(facts, {
    async tell({ news, before }, ctx) {
      const { entries } = ctx.settings;
      const { met, active, inScene, triggers } = await passageMatches(ctx, `${before}\n${news}`);
      const indexed = entries.map((e, idx) => ({ e, idx, onStage: inScene(e) }));
      const byOrder = (a: (typeof indexed)[number], b: (typeof indexed)[number]) =>
        Number(b.onStage) - Number(a.onStage) || b.e.priority - a.e.priority || a.idx - b.idx;
      const newlyMet = indexed
        .filter(({ e, onStage }) => !e.hidden && !met.has(e.id) && (triggers(e) || onStage))
        .sort(byOrder)
        .slice(0, AT_ONCE)
        .map(({ e }) => e);
      for (const { id } of newlyMet) {
        met.add(id);
        await ctx.state.append("told", id);
      }
      const out: [string, string][] = indexed
        .filter(({ e }) => active(e))
        .sort(byOrder)
        .map(({ e }) => [`lore/${e.id}`, formatFact(e)]);
      for (const e of (await collect(ctx)).all) if (e.dynamic) out.push([`lore/dyn/${e.id}`, `${e.name}: ${e.about}`]);
      return Object.fromEntries(out);
    },
    async check(_, ctx) {
      const { all } = await collect(ctx);
      const fmt = ({ id, name, category, keys }: Merged) => JSON.stringify({ id, name, category, ...(keys.length && { keys }) });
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
      const { visible } = await collect(ctx);
      if (visible.length === 0) return [];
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
      if (visible.every((e) => e.category === "person")) return visible.map(portrait);
      const blocks: { place: "panel"; block: BlockInput }[] = [];
      for (const category of CATEGORIES) {
        const group = visible.filter((e) => e.category === category);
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
      return blocks;
    },
  });
