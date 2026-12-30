import { z } from "zod";
import { defineContract, type Json } from "./contract.ts";

/** The contracts the kernel itself relies on. */

const json = z.json() as z.ZodType<Json, Json>;

/**
 * Text for players. A string is shown as it is: the story itself, or a name.
 * A key stands for one of the plugin's own texts and becomes words only when somebody reads it,
 * in the language of that reader.
 */
export const textSchema = z.union([
  z.string(),
  z.object({ key: z.string(), values: z.record(z.string(), z.union([z.string(), z.number()])).optional() }),
]);
export type Text = z.infer<typeof textSchema>;

/** A call a player can make by picking an option. */
export const safeProp = (k: string) => k.length > 0 && !(k in {}) && k !== "prototype";
const safeKey = z.string().min(1).refine(safeProp, "unsafe key");
const safeWebUrl = (src: string) => /^https?:\/\/(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:]+\])(?::\d{1,5})?(?:[/?#][^\s\x00-\x1f\x7f]*)?$/i.test(src);
const safeRecord = z.custom<Record<string, Json>>((v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every(safeProp)), "unsafe key").pipe(z.record(safeKey, json));
const optionOf = <T extends z.ZodType>(text: T) =>
  z.object({
    label: text, call: z.string(), input: json, repeat: z.boolean().optional(),
    description: text.optional(), image: z.string().min(1).optional(),
  });
const coordinate = z.number().min(0).max(100);
const index = z.int().min(0);
const choicesOf = <T extends z.ZodType>(text: T) =>
  z.object({
    type: z.literal("choices"), options: z.array(optionOf(text)).max(100),
    layout: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("grid"), columns: z.int().min(2).max(4).optional() }),
      z.strictObject({ kind: z.literal("hand") }),
      z.strictObject({
        kind: z.literal("spatial"),
        nodes: z.array(z.strictObject({
          x: coordinate, y: coordinate, label: text, current: z.boolean().optional(), option: index.optional(),
        })).min(1).max(40),
        edges: z.array(z.tuple([index, index])).max(80).optional(),
      }),
    ]).optional(),
  }).refine(({ layout, options }) => {
    if (layout?.kind !== "spatial") return true;
    const { nodes, edges } = layout;
    const bound = new Set<number>();
    for (const { option } of nodes) {
      if (option === undefined) continue;
      if (option >= options.length || bound.has(option)) return false;
      bound.add(option);
    }
    return !edges || edges.every(([a, b]) => a !== b && a < nodes.length && b < nodes.length);
  }, "invalid spatial choice reference");
const formFieldOf = <T extends z.ZodType>(text: T) =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("number"), name: safeKey, label: text, value: z.int(), min: z.int(), max: z.int(), step: z.int().min(1).default(1), base: z.int().optional(), display: z.enum(["score", "value", "range"]).optional(), note: text.optional() }).refine((f) => f.min <= f.max, "min must not exceed max"),
    z.object({ kind: z.literal("select"), name: safeKey, label: text, value: z.string(), options: z.array(z.object({ value: z.string(), label: text })).min(1).max(100) }),
    z.object({ kind: z.literal("text"), name: safeKey, label: text, value: z.string().default(""), placeholder: text.optional() }),
  ]);
const blockOf = <T extends z.ZodType>(text: T) =>
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), text }),
    z.object({
      type: z.literal("card"),
      title: text,
      /** A picture of the world, as "world/file". */
      image: z.string().optional(),
      media: z.object({ kind: z.enum(["image", "audio", "video", "web"]), src: z.string().min(1), alt: text.optional(), title: text.optional() })
        .refine((m) => m.kind !== "web" || safeWebUrl(m.src), "web media src must be an http(s) URL").optional(),
      text: text.optional(),
      /** `share` is how full something is, from 0 to 1; a client may draw a bar. */
      rows: z.array(z.object({ name: text, value: text, share: z.number().min(0).max(1).optional() })).max(100).default([]),
    }),
    choicesOf(text),
    z.object({
      type: z.literal("form"), title: text.optional(), submit: text, call: z.string(),
      input: safeRecord.default({}), nest: safeKey.optional(), inline: z.boolean().default(false),
      budget: z.object({ total: z.int().min(1), exact: z.boolean().default(true), costs: z.array(z.int().min(0)).min(2).optional() }).optional(),
      fields: z.array(formFieldOf(text)).min(1).max(40).refine((fs) => new Set(fs.map((f) => f.name)).size === fs.length, "duplicate field name"),
    }),
    z.object({
      type: z.literal("sound"),
      /** Audio as "world/file" or a stored asset id. */
      asset: z.string().min(1),
      /** Repeat until replaced or gone; false plays once. */
      loop: z.boolean().default(false),
    }),
  ]);
export const blockSchema = blockOf(textSchema);
export type Block = z.infer<typeof blockSchema>;
export type BlockInput = z.input<typeof blockSchema>;

const readableSchema = blockOf(z.string());
/** A block in the words of one language. */
export type ReadableBlock = z.infer<typeof readableSchema>;

export function renderBlock(block: Block, words: (text: Text) => string): ReadableBlock {
  switch (block.type) {
    case "text":
      return { type: "text", text: words(block.text) };
    case "card": {
      const { text, media, ...card } = block;
      return {
        ...card,
        title: words(card.title),
        ...(text !== undefined && { text: words(text) }),
        ...(media && { media: { kind: media.kind, src: media.src, ...(media.alt !== undefined && { alt: words(media.alt) }), ...(media.title !== undefined && { title: words(media.title) }) } }),
        rows: card.rows.map((row) => ({ ...row, name: words(row.name), value: words(row.value) })),
      };
    }
    case "choices": {
      const { layout, options } = block;
      const readable = layout?.kind === "spatial"
        ? { ...layout, nodes: layout.nodes.map((node) => ({ ...node, label: words(node.label) })) }
        : layout;
      return {
        type: "choices", ...(readable && { layout: readable }),
        options: options.map(({ description, ...option }) => ({
          ...option, label: words(option.label), ...(description !== undefined && { description: words(description) }),
        })),
      };
    }
    case "form": {
      const { title, fields, ...form } = block;
      return {
        ...form,
        ...(title !== undefined && { title: words(title) }),
        submit: words(form.submit),
        fields: fields.map((f) => {
          if (f.kind === "number") { const { note, ...r } = f; return { ...r, label: words(f.label), ...(note !== undefined && { note: words(note) }) }; }
          if (f.kind === "select") return { ...f, label: words(f.label), options: f.options.map((o) => ({ ...o, label: words(o.label) })) };
          const { placeholder, ...r } = f; return { ...r, label: words(f.label), ...(placeholder !== undefined && { placeholder: words(placeholder) }) };
        }),
      };
    }
    case "sound":
      return { ...block };
  }
}

export const shownSchema = z.object({ plugin: z.string(), block: blockSchema });
export type Shown = z.infer<typeof shownSchema>;

export const main = defineContract("main@1", {
  methods: {
    respond: {
      description: "Answer what the player said.",
      input: z.object({ text: z.string().min(1) }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    takeOver: {
      description: "Go on after a handoff; the first one starts the game.",
      input: z.object({ data: json }),
      output: z.null(),
      effect: "write",
      callers: ["kernel"],
    },
  },
});

/**
 * Status: live player state pinned at the top of the side column.
 * Panel: what stays beside the story. Focus: what the player has to deal with before anything else.
 * Ideas: what they could say, for them to change or ignore; not shown while something has the focus.
 * Scene: stage backdrop (first card) and people present (further cards); ignored by clients without a stage.
 */
export const placeSchema = z.enum(["status", "panel", "focus", "ideas", "scene"]);
export type Place = z.infer<typeof placeSchema>;

export const view = defineContract("view@1", {
  methods: {
    show: {
      description: "What the player sees between steps.",
      input: z.null(),
      output: z.array(z.object({ place: placeSchema, block: blockSchema })),
      effect: "read",
    },
  },
});

const lists = z.record(z.string(), z.record(z.string(), z.array(json)));
const settings = z.record(z.string(), z.record(z.string(), json));
export const kernel = defineContract("kernel@1", {
  methods: {
    goto: {
      description: "Continue from an earlier step. Nothing is deleted.",
      input: z.object({ step: z.int().min(0) }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    undo: {
      description: "Go back to before the last thing the player did.",
      input: z.null(),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    change: {
      description: "Switch plugins on or off, add entries to growing lists, and update player settings. Everything else stays fixed.",
      input: z.object({
        on: z.array(z.string()).default([]),
        off: z.array(z.string()).default([]),
        /** By plugin and by the name of the list. */
        add: lists.default({}),
        /** By plugin and by field name, only for settings marked `.meta({ player: true })`. */
        set: settings.default({}),
      }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    additions: {
      description: "Lists that can grow. Optionally check proposed entries against the full settings without saving.",
      input: lists.nullable(),
      output: z.array(z.object({
        plugin: z.string(), list: z.string(), description: z.string(), schema: json,
        known: z.array(z.object({ id: z.string().optional(), name: z.string().optional() })),
      })),
      effect: "read",
    },
    handoff: {
      description: "Let another plugin answer the player; without `to`, give it back.",
      input: z.object({ to: z.string().optional(), data: json }),
      output: z.null(),
      effect: "write",
    },
    tools: {
      description: "Methods a model may call in this game.",
      input: z.null(),
      output: z.array(z.object({ name: z.string(), description: z.string(), input: json })),
      effect: "read",
    },
    useTool: {
      description: "Call one of those methods on behalf of a model.",
      input: z.object({ name: z.string(), input: json }),
      output: json,
      effect: "write",
    },
  },
});

export const stepSchema = z.object({
  v: z.literal(1),
  seq: z.int().min(0),
  /** The step this one continues from. Undo and branches are only this. */
  parent: z.int().min(0).nullable(),
  time: z.string(),
  call: z.object({
    name: z.string(),
    input: json,
    from: z.object({ type: z.enum(["player", "kernel"]), id: z.string() }),
    /** Chosen by the client. A stored request never runs twice. */
    request: z.string().optional(),
  }),
  result: json,
  changes: z.array(
    z.discriminatedUnion("op", [
      z.object({ plugin: z.string(), key: z.string(), op: z.literal("set"), value: json }),
      z.object({ plugin: z.string(), key: z.string(), op: z.literal("append"), value: json }),
      z.object({ plugin: z.string(), key: z.string(), op: z.literal("put"), entry: safeKey, value: json }),
      z.object({ plugin: z.string(), key: z.string(), op: z.literal("del"), entry: safeKey, value: z.null().default(null) }),
    ]),
  ),
  shows: z.array(shownSchema).refine((xs) => xs.every(({ block }) => block.type !== "choices" && block.type !== "form"), "choices and forms belong in views"),
});
export type Step = z.infer<typeof stepSchema>;
export type Change = Step["changes"][number];

export const debug = defineContract("debug@1", {
  scope: "host",
  methods: {
    record: {
      description: "Gets every call after it ends, including failed ones, with what went in and out.",
      input: z.object({
        time: z.string(),
        game: z.string(),
        /** The number the next stored step gets. Reads and failed steps store none, so numbers can repeat. */
        step: z.int(),
        id: z.int(),
        /** The call that made this one. */
        parent: z.int().nullable(),
        plugin: z.string(),
        name: z.string(),
        input: json,
        result: json,
        ms: z.number(),
      }),
      output: z.null(),
      effect: "write",
    },
  },
});

export const storage = defineContract("storage@1", {
  scope: "host",
  methods: {
    append: {
      description: "Atomically match the log generation and length before adding a step.",
      input: z.object({ game: z.string(), expected: z.int().min(0), generation: z.string().nullable(), step: stepSchema }),
      output: z.null(),
      effect: "write",
    },
    head: {
      description: "Current generation and step count in one snapshot, or null if absent.",
      input: z.object({ game: z.string() }),
      output: z.object({ generation: z.string().nullable(), length: z.int().positive() }).nullable(),
      effect: "read",
    },
    list: {
      description: "Every stored game, its origin and when it last changed, newest first.",
      input: z.null(),
      output: z.array(z.object({ game: z.string(), time: z.string(), origin: json, title: z.string().optional() })),
      effect: "read",
    },
    read: {
      description: "All steps of a game, oldest first; empty when it does not exist.",
      input: z.object({ game: z.string() }),
      output: z.object({ generation: z.string().nullable(), steps: z.array(stepSchema) }),
      effect: "read",
    },
    rename: {
      description: "Set or clear the display title of a game.",
      input: z.object({ game: z.string(), title: z.string() }),
      output: z.null(),
      effect: "write",
    },
    remove: {
      description: "Delete all steps of a game.",
      input: z.object({ game: z.string() }),
      output: z.null(),
      effect: "write",
    },
    restore: {
      description: "Add all steps of a new game atomically.",
      input: z.object({ game: z.string(), generation: z.string(), steps: z.array(stepSchema).min(1) }),
      output: z.null(),
      effect: "write",
      optional: true,
    },
  },
});
