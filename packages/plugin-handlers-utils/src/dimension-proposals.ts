import { z } from "zod";
import {
  DIMENSION_MAX_UPDATES,
  dimensionsJsonEqual,
  dimensionIdSchema,
  dimensionJsonSchema,
  dimensionRecordSchema,
  dimensionSourceSchema,
  validateDimensionValue,
  worldDimensionsSchema,
  resolveWorldDimensionsLocale,
} from "./dimension-schemas.js";
import {
  dimensionTransitionStateSchema,
  validateWorldDimensionTransitionCycles,
} from "./dimension-transition-schemas.js";
import type {
  DimensionRecord,
  DimensionUpdatePayload,
} from "./dimension-types.js";
import type { PluginProposalFor } from "./plugin-api.js";

export const dimensionInitializePayloadSchema = z.strictObject({
  definitions: worldDimensionsSchema,
});
export const dimensionUpdatePayloadSchema: z.ZodType<DimensionUpdatePayload> = z
  .strictObject({
    updates: z
      .array(
        z.strictObject({
          id: dimensionIdSchema,
          expectedVersion: z.number().int().positive(),
          value: dimensionJsonSchema,
          reason: z.string().max(2000).optional(),
          transitionState: dimensionTransitionStateSchema.optional(),
        }),
      )
      .max(DIMENSION_MAX_UPDATES)
      .refine(
        (updates) =>
          new Set(updates.map((update) => update.id)).size === updates.length,
        { message: "Duplicate dimension update ID" },
      ),
    source: dimensionSourceSchema.optional(),
    readVersions: z
      .record(dimensionIdSchema, z.number().int().positive())
      .optional(),
    settlement: z.enum(["no-change", "manual", "skipped"]).optional(),
  })
  .superRefine((payload, ctx) => {
    if (payload.source && !payload.readVersions)
      ctx.addIssue({
        code: "custom",
        path: ["readVersions"],
        message: "Settlement requires read versions",
      });
    if (payload.updates.length === 0 && !(payload.source && payload.settlement))
      ctx.addIssue({
        code: "custom",
        path: ["updates"],
        message: "Empty updates require an explicit settlement",
      });
    if (payload.settlement && !payload.source)
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message: "Settlement requires a source",
      });
    if (
      (payload.settlement === "no-change" ||
        payload.settlement === "skipped") &&
      payload.updates.length > 0
    )
      ctx.addIssue({
        code: "custom",
        path: ["updates"],
        message: "No-change/skip cannot change values",
      });
  });

export class DimensionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DimensionConflictError";
  }
}

export class DimensionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DimensionValidationError";
  }
}

export { dimensionsJsonEqual } from "./dimension-schemas.js";

/**
 * Shared domain materialization for tool previews and the commit boundary.
 *
 * `locale` is the session's content locale. Declarations may arrive with the
 * world package's locale maps; a session stores one language, so they are
 * resolved here, whichever plugin path proposed them.
 */
export function materializeDimensionRecords(
  base: Readonly<Record<string, DimensionRecord>>,
  proposal: PluginProposalFor<"dimension.initialize" | "dimension.update">,
  locale?: string,
): Readonly<Record<string, DimensionRecord>> {
  const records: Record<string, DimensionRecord> = structuredClone(base);
  if (proposal.type === "dimension.initialize") {
    const definitions = resolveWorldDimensionsLocale(
      dimensionInitializePayloadSchema.parse(proposal.payload).definitions,
      locale,
    );
    for (const [id, definition] of Object.entries(definitions)) {
      const existing = records[id];
      if (existing && !dimensionsJsonEqual(existing.definition, definition))
        throw new DimensionConflictError(`Dimension definition changed: ${id}`);
      if (!existing)
        records[id] = {
          definition,
          value: structuredClone(definition.initialValue),
          version: 1,
        };
    }
    // A previously unresolved edge can close a cycle across initializations.
    const [cycle] = validateWorldDimensionTransitionCycles(
      Object.fromEntries(
        Object.entries(records).map(([id, record]) => [id, record.definition]),
      ),
    );
    if (cycle) throw new DimensionValidationError(cycle.message);
    return records;
  }
  const payload = dimensionUpdatePayloadSchema.parse(proposal.payload);
  for (const [id, version] of Object.entries(payload.readVersions ?? {})) {
    if (records[id]?.version !== version)
      throw new DimensionConflictError(
        `Dimension read version conflict: ${id}`,
      );
  }
  for (const update of payload.updates) {
    const existing = records[update.id];
    if (!existing)
      throw new DimensionValidationError(`Unknown dimension: ${update.id}`);
    if (existing.version !== update.expectedVersion)
      throw new DimensionConflictError(
        `Dimension version conflict: ${update.id}`,
      );
    if (
      payload.source &&
      existing.lastTrackedSource &&
      payload.source.turnNumber < existing.lastTrackedSource.turnNumber
    )
      throw new DimensionConflictError(`Stale dimension source: ${update.id}`);
    // A write in play is in the session's language: no locale maps.
    const issues = validateDimensionValue(
      existing.definition.schema,
      update.value,
      { localized: "resolved" },
    );
    if (issues.length)
      throw new DimensionValidationError(
        `Invalid dimension ${update.id}: ${issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
      );
    const nextTransitionState =
      update.transitionState !== undefined
        ? structuredClone(update.transitionState)
        : existing.transitionState;
    const changed =
      !dimensionsJsonEqual(existing.value, update.value) ||
      !dimensionsJsonEqual(existing.transitionState, nextTransitionState);
    records[update.id] = dimensionRecordSchema.parse({
      ...existing,
      value: structuredClone(update.value),
      version: existing.version + (changed ? 1 : 0),
      ...(payload.source ? { lastTrackedSource: payload.source } : {}),
      ...(nextTransitionState !== undefined
        ? { transitionState: nextTransitionState }
        : {}),
    });
  }
  return records;
}
