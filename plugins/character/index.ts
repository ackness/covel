import { z } from "zod";
import { definePlugin, every, fail, kernel, main, view, type BlockInput, type Ctx } from "#kernel";
import { activity } from "#contracts/activity";
import { changes } from "#contracts/changes";
import { character, persona } from "#contracts/character";
import { facts } from "#contracts/facts";
import { itemGrantSchema, items } from "#contracts/items";
import { modifiers } from "#contracts/modifiers";
import { values } from "#contracts/values";
import { attributeMod, attributeModifier, attributeSchema, checkPointBuySetup, pointBuySchema, signed, totalSpent, validateAllocation, type Attribute } from "./points.ts";

const optionSchema = z.strictObject({
  id: z.string().describe("Unique across all questions"),
  name: z.string(),
  about: z.string().default("").describe("For the player, and for whoever judges what the character can do"),
  tell: z.string().default("").describe("More, only for the narrator"),
  items: z.array(itemGrantSchema).default([]).describe("Belongings gained when chosen"),
});
const questionSchema = z.strictObject({ id: z.string(), title: z.string(), options: z.array(optionSchema).min(1).max(100) });
const safeFieldId = z.string().min(1).max(32).refine((k) => !(k in {}) && k !== "prototype", "unsafe field id");
const profileFieldSchema = z.strictObject({
  id: safeFieldId,
  label: z.string().min(1).max(40),
  placeholder: z.string().max(120).optional(),
  default: z.string().max(200).optional(),
  options: z.array(z.string().min(1).max(60)).min(1).max(12).optional(),
});
const profilePresetSchema = z.strictObject({
  label: z.string().min(1).max(60),
  fields: z.record(z.string(), z.string().max(200)),
});
const profileSchema = z.strictObject({
  fields: z.array(profileFieldSchema).min(1).max(6).optional(),
  presets: z.array(profilePresetSchema).max(4).optional(),
});
const DEFAULT_FIELD_IDS = ["name", "look", "note"] as const;
const settings = z
  .strictObject({
    questions: z.array(questionSchema).default([]).describe("Asked in order before the story begins"),
    attributes: z.array(attributeSchema).default([]).describe("Character attributes available for checks and combat"),
    pointBuy: pointBuySchema.optional().describe("Starting point-buy allocation rules for attributes"),
    profile: profileSchema.optional().describe("Optional structured character creation card fields and quick-start presets"),
  })
  .superRefine(({ questions, attributes, pointBuy, profile }, issue) => {
    const ids = questions.flatMap(({ options }) => options.map(({ id }) => id));
    if (new Set(ids).size !== ids.length) issue.addIssue({ code: "custom", message: "two options have the same id" });
    const problem = checkPointBuySetup(attributes, pointBuy);
    if (problem) issue.addIssue({ code: "custom", message: problem });
    const fieldIds = profile?.fields?.map((f) => f.id) ?? [...DEFAULT_FIELD_IDS];
    if (new Set(fieldIds).size !== fieldIds.length) issue.addIssue({ code: "custom", message: "two profile fields have the same id" });
    const fieldMap = new Map((profile?.fields ?? []).map((f) => [f.id, f]));
    for (const f of profile?.fields ?? []) {
      if (f.options && f.default?.trim() && !f.options.includes(f.default.trim())) {
        issue.addIssue({ code: "custom", message: `default for profile field "${f.id}" must be one of its declared options` });
      }
    }
    const allowed = new Set(fieldIds);
    for (const preset of profile?.presets ?? []) {
      for (const [key, value] of Object.entries(preset.fields)) {
        if (!allowed.has(key)) issue.addIssue({ code: "custom", message: `preset field "${key}" is not a profile field` });
        const opts = fieldMap.get(key)?.options;
        if (opts && value.trim() && !opts.includes(value.trim())) issue.addIssue({ code: "custom", message: `preset field "${key}" must be one of its declared options` });
      }
    }
  });

const uses = { kernel, items: every(items), listeners: every(changes) };
const state = {
  /** The answers so far, in the order of the questions; null when nobody was asked. */
  chosen: z.array(z.string()).nullable().default(null),
  /** Attribute scores during or after point buy; null uses each attribute's base. */
  alloc: z.record(z.string(), z.int()).nullable().default(null),
  /** True once starting point buy has been committed. */
  allocated: z.boolean().default(false),
  /** Structured character profile submitted via character@1/describe; null when unused or pending. */
  profile: z.record(z.string(), z.string()).nullable().default(null),
  /** What the player says about their character; non-null once creation finishes. */
  words: z.string().nullable().default(null),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const chunk = <T>(xs: T[], n = 100): T[][] => (xs.length <= n ? [xs] : Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n)));
const line = (title: string, { name, about }: z.infer<typeof optionSchema>) => `- ${title}: ${name}${about && ` (${about})`}`;
const attrValue = (attr: Attribute, val: number) => (attr.formula === "score" ? `${val} (${signed(attributeMod(attr, val))})` : String(val));
type ProfileField = z.infer<typeof profileFieldSchema>;

function profileFieldsOf(ctx: C): ProfileField[] {
  return ctx.settings.profile?.fields ?? [
    { id: "name", label: ctx.t("field_name"), placeholder: ctx.t("field_name_hint"), default: ctx.t("field_name_default") },
    { id: "look", label: ctx.t("field_look"), placeholder: ctx.t("field_look_hint"), default: ctx.t("field_look_default") },
    { id: "note", label: ctx.t("field_note"), placeholder: ctx.t("field_note_hint"), default: ctx.t("field_note_default") },
  ];
}

function profileEntries(fields: readonly ProfileField[], stored: Record<string, string> | null): [string, string][] {
  if (!stored) return [];
  const out: [string, string][] = [];
  for (const f of fields) {
    const val = stored[f.id]?.trim();
    if (val) out.push([f.label, val]);
  }
  return out;
}

/** What was answered, what attribute scores hold, and what creation step is open. */
async function current(ctx: C) {
  const { questions, attributes, pointBuy } = ctx.settings;
  const asked = await ctx.state.get("chosen");
  const chosen = asked ?? [];
  const answers = chosen.map((id, i) => ({ title: questions[i]!.title, option: questions[i]!.options.find((option) => option.id === id)! }));
  const open = asked ? questions[chosen.length] : undefined;
  const stored = await ctx.state.get("alloc");
  const scores = Object.fromEntries(attributes.map((a) => [a.id, stored?.[a.id] ?? a.base]));
  const allocated = await ctx.state.get("allocated");
  const buying = Boolean(asked && !open && attributes.length > 0 && pointBuy && pointBuy.budget > 0 && !allocated);
  return { asked: asked !== null, chosen, answers, open, scores, buying, pointBuy, attributes, profile: await ctx.state.get("profile"), words: await ctx.state.get("words") };
}

/** Asks what the world wants to know about the player's character and then lets the story begin. */
export default definePlugin({ id: "official.character", uses, state, settings })
  .provide(main, {
    async takeOver(_, ctx) {
      await ctx.state.set("chosen", []);
      const { open, buying, pointBuy } = await current(ctx);
      if (open) await ctx.show({ type: "text", text: { key: "begin" } });
      else if (buying) await ctx.show({ type: "text", text: { key: "allocate_intro", values: { budget: pointBuy!.budget } } });
      else await ctx.show({ type: "text", text: { key: "describe" } });
      return null;
    },
    async respond({ text }, ctx) {
      const { open, buying } = await current(ctx);
      if (open || buying) { await ctx.show({ type: "text", text: { key: open ? "choose" : "allocate_first" } }); return null; }
      await ctx.state.set("words", text);
      return ctx.use.kernel.handoff({ data: { reason: "start" } });
    },
  })
  .provide(character, {
    async choose({ option: id }, ctx) {
      const { chosen, open } = await current(ctx);
      const option = open?.options.find((o) => o.id === id);
      if (!open || !option) throw fail("not_allowed", `${id} answers no open question`);
      await ctx.state.set("chosen", [...chosen, id]);
      await ctx.show({ type: "text", text: { key: "chosen", values: { title: open.title, name: option.name } } });
      for (const keeper of ctx.use.items) for (const item of option.items) await keeper.gain(item);
      const after = await current(ctx);
      if (!after.open) await ctx.show({ type: "text", text: after.buying ? { key: "allocate_intro", values: { budget: after.pointBuy!.budget } } : { key: "describe" } });
      return null;
    },
    async adjust({ id, by }, ctx) {
      const { buying, pointBuy, attributes, scores } = await current(ctx);
      if (!buying || !pointBuy) throw fail("not_allowed", "Attribute point buy is not open");
      const attr = attributes.find((a) => a.id === id);
      if (!attr) throw fail("not_found", `No attribute ${id}`);
      const next = scores[id]! + by, lo = pointBuy.costs ? attr.base : attr.min;
      if (next < lo || next > attr.max) throw fail("invalid_input", `${id} must lie between ${lo} and ${attr.max}`);
      const updated = { ...scores, [id]: next };
      if (totalSpent(attributes, updated, pointBuy) > pointBuy.budget)
        throw fail("invalid_input", `Not enough points left (${pointBuy.budget - totalSpent(attributes, scores, pointBuy)} remaining)`);
      await ctx.state.set("alloc", updated);
      return null;
    },
    async allocate({ scores: submitted }, ctx) {
      const { buying, pointBuy, attributes } = await current(ctx);
      if (!buying || !pointBuy) throw fail("not_allowed", "Attribute point buy is not open");
      const checked = validateAllocation(attributes, submitted, pointBuy);
      await ctx.state.set("alloc", checked);
      await ctx.state.set("allocated", true);
      for (const a of attributes) if (checked[a.id]! !== a.base) for (const l of ctx.use.listeners) await l.changed({ id: a.id, before: a.base, now: checked[a.id]! });
      await ctx.show({ type: "text", text: { key: "allocated", values: { list: attributes.map((a) => `${a.name} ${attrValue(a, checked[a.id]!)}`).join(", ") } } });
      await ctx.show({ type: "text", text: { key: "describe" } });
      return null;
    },
    async describe({ fields: submitted, skip }, ctx) {
      const { asked, open, buying, words } = await current(ctx);
      if (!asked || open || buying || words !== null) throw fail("not_allowed", "Character profile is not open");
      const defs = profileFieldsOf(ctx), cleaned: Record<string, string> = {};
      if (!skip) {
        for (const f of defs) {
          const val = submitted[f.id]?.trim();
          if (!val) continue;
          if (f.options && !f.options.includes(val)) throw fail("invalid_input", `${f.id} must be one of its declared options`);
          cleaned[f.id] = val.slice(0, 400);
        }
      }
      await ctx.state.set("profile", cleaned);
      await ctx.state.set("words", "");
      const filled = profileEntries(defs, cleaned);
      if (filled.length > 0) await ctx.show({ type: "text", text: filled.map(([label, val]) => `${label}: ${val}`).join(" | ") });
      return ctx.use.kernel.handoff({ data: { reason: "start" } });
    },
    attributes: async (_, ctx) => {
      const { attributes, scores } = await current(ctx);
      return attributes.map((a) => ({ id: a.id, name: a.name, value: scores[a.id]!, mod: attributeMod(a, scores[a.id]!), min: a.min, max: a.max, kinds: a.kinds }));
    },
  })
  .provide(activity, {
    async locked(_, ctx) {
      const { asked, open, buying, words } = await current(ctx);
      return asked && (open || buying || words === null)
        ? { locked: true, reason: "Finish character creation first" }
        : { locked: false };
    },
  })
  .provide(values, {
    values: async (_, ctx) => { const { attributes, scores } = await current(ctx); return Object.fromEntries(attributes.map((a) => [a.id, scores[a.id]!])); },
  })
  .provide(persona, {
    name: async (_, ctx) => (await current(ctx)).profile?.name?.trim() || null,
  })
  .provide(modifiers, {
    forCheck: async ({ kind, system }, ctx) => { const { attributes, scores } = await current(ctx); return attributeModifier(attributes, scores, kind, system); },
  })
  .provide(facts, {
    async tell(_, ctx): Promise<Record<string, string>> {
      const { answers, profile, words, attributes, scores } = await current(ctx);
      if (words === null) return {};
      const details = [
        ...profileEntries(profileFieldsOf(ctx), profile).map(([label, val]) => `- ${label}: ${JSON.stringify(val)}`),
        ...answers.map(({ title, option }) => `${line(title, option)}${option.tell && `. ${option.tell}`}`),
      ].join("\n");
      const characterText = words
        ? ctx.t("tell", { list: details, words: JSON.stringify(words) })
        : details ? ctx.t("tell_structured", { list: details }) : "";
      return {
        ...(characterText && { character: characterText }),
        ...(attributes.length > 0 && { "character/attributes": ctx.t("attributes_tell", { list: attributes.map((a) => `${a.name}: ${attrValue(a, scores[a.id]!)}`).join(", ") }) }),
      };
    },
    async check(_, ctx) {
      const { answers, profile, attributes, scores } = await current(ctx);
      const entries = profileEntries(profileFieldsOf(ctx), profile).map(([label, val]) => `- ${label}: ${val.replace(/\s+/g, " ")}`);
      return [
        ...(entries.length > 0 || answers.length > 0 ? [ctx.t("list"), ...entries, ...answers.map(({ title, option }) => line(title, option))] : []),
        ...(attributes.length > 0 ? [ctx.t("attributes_list"), ...attributes.map((a) => `- ${a.id}: ${a.name} ${attrValue(a, scores[a.id]!)}${a.about ? ` (${a.about})` : ""}`)] : []),
      ].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const { asked, answers, open, buying, pointBuy, attributes, scores, profile, words } = await current(ctx);
      if (!asked) return [];
      const at = (place: "focus" | "ideas", block: BlockInput) => ({ place, block });
      if (open) return [
        at("focus", { type: "card", title: open.title, rows: open.options.map(({ name, about }) => ({ name, value: about })) }),
        at("focus", { type: "choices", options: open.options.map(({ id, name }) => ({ label: name, call: "character@1/choose", input: { option: id } })) }),
      ];
      if (buying && pointBuy) {
        return [at("focus", {
          type: "form", title: { key: "allocate_title" }, call: "character@1/allocate", nest: "scores",
          budget: { total: pointBuy.budget, exact: pointBuy.exact, ...(pointBuy.costs ? { costs: pointBuy.costs } : {}) },
          fields: attributes.map((a) => ({ kind: "number" as const, name: a.id, label: a.name, value: scores[a.id]!, min: pointBuy.costs ? a.base : a.min, max: a.max, base: a.base, display: a.formula, ...(a.about ? { note: a.about } : {}) })),
          submit: { key: "finish_allocate" },
        })];
      }
      if (words === null) {
        const defaults = ctx.settings.profile?.presets?.[0]?.fields ?? {};
        const fields = profileFieldsOf(ctx).map((f) => {
          const value = f.default ?? defaults[f.id] ?? "";
          return f.options
            ? { kind: "select" as const, name: f.id, label: f.label, value: value || f.options[0]!, options: f.options.map((v) => ({ value: v, label: v })) }
            : { kind: "text" as const, name: f.id, label: f.label, value, ...(f.placeholder ? { placeholder: f.placeholder } : {}) };
        });
        const quick = [
          ...(ctx.settings.profile?.presets ?? []).map((p) => ({ label: p.label, call: "character@1/describe", input: { fields: p.fields } })),
          { label: { key: "skip_start" }, call: "character@1/describe", input: { skip: true } },
        ];
        return [
          at("ideas", { type: "form", title: { key: "profile_title" }, submit: { key: "profile_submit" }, call: "character@1/describe", nest: "fields", fields }),
          at("ideas", { type: "choices", options: quick }),
        ];
      }
      const rows = [
        ...profileEntries(profileFieldsOf(ctx), profile).map(([name, value]) => ({ name, value })),
        ...answers.map(({ title, option }) => ({ name: title, value: option.name })),
        ...attributes.map((a) => ({ name: a.name, value: attrValue(a, scores[a.id]!), share: (scores[a.id]! - a.min) / (a.max - a.min) })),
      ];
      return chunk(rows).map((part, i) => ({
        place: "panel" as const,
        block: { type: "card" as const, title: { key: "title" }, ...(i === 0 && words ? { text: words } : {}), rows: part },
      }));
    },
  });
