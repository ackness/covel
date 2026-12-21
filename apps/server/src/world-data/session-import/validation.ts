import { z } from "zod";
import { isRecord } from "../../lib/is-record.js";
export function lorebookPosition(value: Record<string, unknown>): string {
  if (typeof value.position === "string") return value.position;
  const coordinate = value.coordinate;
  if (isRecord(coordinate) && typeof coordinate.position === "string") {
    return coordinate.position;
  }
  return "after_plugin";
}

export function lorebookStrategy(
  value: Record<string, unknown>,
): "constant" | "selective" {
  if (value.strategy === "selective") return "selective";
  if (value.kind === "triggered") return "selective";
  return "constant";
}

const lorebookPositionSchema = z.enum([
  "before_plugin",
  "after_plugin",
  "at_depth",
]);

/** All stores accept finite fractional ordering values. */
const insertionOrderSchema = z.number().finite();

/**
 * A record of a `to: lorebook` source: its text, and the fields that say when
 * and where the entry is injected. Other values belong under `extra`.
 */
const lorebookRecordSchema = z.looseObject({
  content: z
    .string()
    .refine((text) => text.trim().length > 0, "must not be empty"),
  title: z.string().optional(),
  strategy: z.enum(["constant", "selective"]).optional(),
  kind: z.enum(["constant", "triggered"]).optional(),
  keys: z.array(z.string()).optional(),
  position: lorebookPositionSchema.optional(),
  coordinate: z
    .looseObject({ position: lorebookPositionSchema.optional() })
    .optional(),
  insertionOrder: insertionOrderSchema.optional(),
  enabled: z.boolean().optional(),
  extra: z
    .looseObject({ scanDepth: z.number().int().min(0).max(20).optional() })
    .optional(),
});

const LOREBOOK_RECORD_FIELDS = [
  ...Object.keys(lorebookRecordSchema.shape),
  "extra",
];

function quoted(fields: readonly string[]): string {
  return fields.map((field) => `\`${field}\``).join(", ");
}

function issueLines(error: z.ZodError): string[] {
  return error.issues.map(
    (issue) => `\`${issue.path.join(".") || "(record)"}\`: ${issue.message}`,
  );
}

/**
 * A selective entry is injected when the player's message holds one of its
 * keys. Without a key it is never injected, and nothing else says so.
 */
function selectiveWithoutKey(value: Record<string, unknown>): boolean {
  return (
    lorebookStrategy(value) === "selective" &&
    !(
      Array.isArray(value.keys) &&
      value.keys.some((key) => typeof key === "string" && key.trim().length > 0)
    )
  );
}

const SELECTIVE_WITHOUT_KEY =
  "it is selective (`strategy: selective` or `kind: triggered`) and has no key, so it would never be injected";
const SELECTIVE_HINT =
  "Give the entry `keys` with at least one word that a player message can hold, or make it `strategy: constant` to inject it every turn.";

export interface LorebookRecordCheck {
  /** Why the record cannot become a lorebook entry; empty when it can. */
  readonly errors: readonly string[];
  /** What the record holds that the importer does not read. */
  readonly warnings: readonly string[];
  /** What to change, for the first of the findings. */
  readonly hint?: string;
}

/**
 * Check one value of a `to: lorebook` source. A text is an entry as it is. A
 * record needs `content`: one without it would be imported with its whole
 * JSON as the text of the entry, and injected like that every turn.
 */
export function checkLorebookRecord(
  value: unknown,
  keyField: string | undefined,
): LorebookRecordCheck {
  if (typeof value === "string")
    return value.trim().length > 0
      ? { errors: [], warnings: [] }
      : { errors: ["its text is empty"], warnings: [] };
  if (!isRecord(value))
    return {
      errors: ["it must be a mapping with `content`"],
      warnings: [],
      hint: "Write each entry as `- id: <name>` followed by `content: <text>`.",
    };
  const unread = Object.keys(value).filter(
    (field) => field !== keyField && !LOREBOOK_RECORD_FIELDS.includes(field),
  );
  const parsed = lorebookRecordSchema.safeParse(value);
  const errors = parsed.success ? [] : issueLines(parsed.error);
  if (selectiveWithoutKey(value)) errors.push(SELECTIVE_WITHOUT_KEY);

  if (errors.length === 0)
    return unread.length === 0
      ? { errors, warnings: [] }
      : {
          errors,
          warnings: [
            `${quoted(unread)} ${unread.length === 1 ? "is not a lorebook field and is" : "are not lorebook fields and are"} not imported`,
          ],
          hint: `A lorebook record has ${quoted(LOREBOOK_RECORD_FIELDS)}. Put other values under \`extra\`.`,
        };
  let hint =
    "A lorebook record has `content` (text), and may have `strategy` (constant or selective), `keys` (a list of words), `position` (before_plugin, after_plugin or at_depth), `insertionOrder` (a finite number) and `enabled` (true or false).";
  // A misspelled field is the usual reason for a missing one.
  if (typeof value.content !== "string" && unread.length > 0)
    hint = `The text of an entry is in \`content\`. This record has ${quoted(unread)}, which the importer does not read.`;
  else if (parsed.success) hint = SELECTIVE_HINT;
  return { errors, warnings: [], hint };
}

/**
 * Check the lorebook entry that a `+lorebook` destination makes of a contract
 * record. The shape of the record is the contract's; only what the entry is
 * built from is checked here.
 */
export function checkProjectedLorebookRecord(
  value: unknown,
): LorebookRecordCheck {
  if (!isRecord(value)) return { errors: [], warnings: [] };
  const errors: string[] = [];
  let hint: string | undefined;
  if (
    typeof value.insertionOrder === "number" &&
    !insertionOrderSchema.safeParse(value.insertionOrder).success
  ) {
    errors.push(
      `\`insertionOrder\` is ${value.insertionOrder}; the lorebook needs a finite number`,
    );
    hint =
      "Write `insertionOrder` as a finite number: entries are injected in ascending order of it.";
  }
  if (selectiveWithoutKey(value)) {
    errors.push(SELECTIVE_WITHOUT_KEY);
    hint ??= SELECTIVE_HINT;
  }
  return { errors, warnings: [], ...(hint ? { hint } : {}) };
}
