import { autoAdvanceLimitSchema } from "./session-settings.js";
import { saveNameSchema } from "./session-save-name.js";
import { viewModeSchema } from "./view-mode.js";
import { z } from "zod";
import type {
  ActionRequestValidation,
  ActionRequest,
  WorldCreateRequest,
  WorldPatchRequest,
  SuspensionSummary,
} from "../types/api-contract.js";
import type {
  PluginRuntimeSummary,
  PluginSummary,
  WorldPluginPlan,
} from "../types/plugin-api.js";
import { canonicalizeLocale } from "@covel/plugin-handlers-utils";
import {
  pluginUserSettingSpecSchema,
  stageSchema,
  triggerConfigSchema,
} from "./plugin-schemas.js";
import { i18nTextSchema, worldDimensionsSchema } from "./world.js";
import { packageCreditFields } from "./package-info.js";
import { turnActionRequestsSchema } from "./action.js";
import { pluginSourceTrustSchema } from "./trusted-sources.js";
import { presentationBudgetSchema } from "./presentation.js";

export { MAX_PLAYER_MESSAGE_CHARS } from "./action.js";

export const ACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const SAFE_WORLD_ID_PATTERN = /^[a-z0-9_-]{1,64}$/i;
const ACTION_TYPES = [
  "submit_actions",
  "start_session",
  "retry_runtime",
  "retry_failed_runtimes",
  "retry_turn",
] as const;

function requiredActionString(
  field: string,
  maxLength: number,
  pattern?: RegExp,
) {
  let schema = z
    .string()
    .min(1, { message: `${field} must be a non-empty string` })
    .max(maxLength, {
      message: `${field} must be at most ${maxLength} characters`,
    });
  if (pattern) {
    schema = schema.regex(pattern, {
      message: `${field} has an invalid format`,
    });
  }
  return schema;
}

const actionModelSchema = requiredActionString("model", 256).refine(
  (value) =>
    [...value].every((character) => {
      const codePoint = character.codePointAt(0)!;
      return codePoint > 0x1f && codePoint !== 0x7f;
    }),
  { message: "model has an invalid format" },
);

const actionBase = {
  requestId: requiredActionString("requestId", 128, ACTION_ID_PATTERN),
  sessionId: requiredActionString("sessionId", 256, ACTION_ID_PATTERN),
  model: actionModelSchema.optional(),
  expectedBranchEpoch: z
    .number()
    .int()
    .min(0)
    .refine(Number.isSafeInteger, {
      message: "expectedBranchEpoch must be a non-negative integer",
    })
    .optional(),
};

const actionRecoveryPayload = {
  recoverFromTurnId: requiredActionString(
    "recoverFromTurnId",
    128,
    ACTION_ID_PATTERN,
  ).optional(),
};

export const actionRequestSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...actionBase,
      type: z.literal("submit_actions"),
      // Seats, kinds, actors and fields are checked against the session on
      // the server; an interaction answer against its committed interaction.
      payload: z
        .object({
          actions: turnActionRequestsSchema,
          inputMessageId: requiredActionString(
            "inputMessageId",
            128,
            ACTION_ID_PATTERN,
          ).optional(),
          branchFromNodeId: requiredActionString(
            "branchFromNodeId",
            128,
            ACTION_ID_PATTERN,
          ).optional(),
          beforeNodeId: requiredActionString(
            "beforeNodeId",
            128,
            ACTION_ID_PATTERN,
          ).optional(),
          discardUnsettled: z.boolean().optional(),
          ...actionRecoveryPayload,
        })
        .strict()
        .refine(
          (payload) =>
            payload.beforeNodeId === undefined ||
            payload.branchFromNodeId !== undefined,
          { message: "beforeNodeId requires branchFromNodeId" },
        ),
    })
    .strict(),
  z
    .object({
      ...actionBase,
      type: z.literal("start_session"),
      payload: z
        .object({
          loreOverride: z
            .string()
            .max(500_000, {
              message:
                "start_session.loreOverride must be at most 500000 characters",
            })
            .optional(),
          ...actionRecoveryPayload,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...actionBase,
      type: z.literal("retry_runtime"),
      payload: z
        .object({
          runtimeId: requiredActionString(
            "retry_runtime.runtimeId",
            200,
            ACTION_ID_PATTERN,
          ),
          retryFromTurnId: requiredActionString(
            "retry_runtime.retryFromTurnId",
            256,
            ACTION_ID_PATTERN,
          ).optional(),
          ...actionRecoveryPayload,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...actionBase,
      type: z.literal("retry_failed_runtimes"),
      payload: z
        .object({
          runtimeIds: z
            .array(requiredActionString("runtimeIds", 200, ACTION_ID_PATTERN))
            .min(1)
            .max(20)
            .refine((ids) => new Set(ids).size === ids.length, {
              message: "runtimeIds must be unique",
            })
            .transform((ids) => [...ids].sort()),
          retryFromTurnId: requiredActionString(
            "retry_failed_runtimes.retryFromTurnId",
            256,
            ACTION_ID_PATTERN,
          ),
          ...actionRecoveryPayload,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...actionBase,
      type: z.literal("retry_turn"),
      payload: z.object(actionRecoveryPayload).strict(),
    })
    .strict(),
]);

export function validateActionRequest(raw: unknown): ActionRequestValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const rawType = (raw as Record<string, unknown>).type;
  if (!ACTION_TYPES.includes(rawType as (typeof ACTION_TYPES)[number])) {
    return {
      ok: false,
      error: `Unsupported action type: ${String(rawType)}`,
    };
  }
  const result = actionRequestSchema.safeParse(raw);
  if (!result.success) {
    return {
      ok: false,
      error: result.error.issues[0]?.message ?? "Invalid action request",
    };
  }
  return { ok: true, value: result.data as ActionRequest };
}

export const apiErrorResponseSchema = z
  .object({
    error: z.string(),
    code: z
      .string()
      .regex(/^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/u)
      .optional(),
    details: z.unknown().optional(),
  })
  .strict();

/** Canonical collection envelope used by ordinary list endpoints. */
export function apiListResponseSchema<Item extends z.ZodType>(item: Item) {
  return z
    .object({
      items: z.array(item),
      nextCursor: z.string().nullable().optional(),
    })
    .strict();
}

const effectiveTurnCompletionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("await") }).strict(),
  z
    .object({
      mode: z.literal("detached"),
      settle: z.boolean().optional(),
      maxSettleWaitMs: z.number().int().positive().optional(),
      maxQueueMs: z.number().int().positive().optional(),
      maxExecutionMs: z.number().int().positive().optional(),
    })
    .strict(),
]);

const pluginRuntimeSummarySchema: z.ZodType<PluginRuntimeSummary> = z
  .object({
    presentation: z
      .strictObject({ budget: presentationBudgetSchema.required() })
      .optional(),
    id: z.string().min(1),
    runtimeType: z.enum(["agent", "function"]),
    stage: stageSchema.optional(),
    trigger: triggerConfigSchema,
    execution: z.enum(["sync", "background"]),
    turnCompletion: effectiveTurnCompletionSchema,
    subagentOnly: z.literal(true).optional(),
    model: z.string().optional(),
    outputKind: z.enum(["story", "system"]),
    outputContract: z.string().optional(),
  })
  .strict();

/** Registry-level plugin DTO returned by plugin discovery endpoints. */
export const pluginSummarySchema: z.ZodType<PluginSummary> = z
  .object({
    id: z.string().min(1),
    executionMode: z.enum(["declarative", "code", "unknown"]),
    executionDiagnostics: z
      .array(
        z
          .object({
            file: z.string(),
            field: z.string().optional(),
            message: z.string(),
          })
          .strict(),
      )
      .optional(),
    displayName: i18nTextSchema,
    description: i18nTextSchema,
    kind: z.enum(["core", "plugin"]),
    source: z.enum(["builtin", "community"]),
    trust: pluginSourceTrustSchema.optional(),
    hostState: z.enum(["discovered", "installed", "loaded", "error"]),
    error: z.string().optional(),
    registrationError: z
      .object({
        code: z.literal("plugin_registration_invalid"),
        registration: z.string(),
      })
      .strict()
      .optional(),
    disabledRuntimes: z
      .array(
        z
          .object({
            sourcePath: z.string(),
            message: z.string(),
            outputContract: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    ignoredFields: z
      .array(
        z
          .object({
            sourcePath: z.string(),
            field: z.string(),
            message: z.string(),
          })
          .strict(),
      )
      .optional(),
    runtimeCount: z.number().int().nonnegative(),
    version: z.string().optional(),
    ...packageCreditFields,
    provides: z.array(
      z.union([
        z.string(),
        z
          .object({ contract: z.string(), default: z.boolean().optional() })
          .strict(),
      ]),
    ),
    requires: z.array(z.string()),
    acceptsWorldData: z.array(z.string()).optional(),
    optional: z.array(z.string()),
    conflicts: z.array(z.string()),
    extensions: z.array(
      z
        .object({
          point: z.string(),
          id: z.string(),
          order: z.number().optional(),
          slot: z.string().optional(),
          watch: z.array(z.string()).optional(),
          preview: z.array(z.string()).optional(),
        })
        .strict(),
    ),
    eventTopics: z.array(z.string()),
    tags: z.array(z.string()),
    runtimes: z.array(pluginRuntimeSummarySchema),
    tools: z.array(
      z
        .object({
          id: z.string().min(1),
          kind: z.enum(["builtin", "local"]),
          runtimeId: z.string().optional(),
        })
        .strict(),
    ),
    userSettings: z.array(pluginUserSettingSpecSchema),
    languages: z
      .object({
        text: z.array(z.string()),
        instructions: z.array(z.string()),
      })
      .strict(),
  })
  .strict();

export const pluginPackSchema = z
  .object({
    selectionPolicy: z.enum(["standard", "explicit-only"]).optional(),
    id: z.string().min(1),
    label: i18nTextSchema,
    description: i18nTextSchema.optional(),
    requested: z.array(z.string()),
    recommended: z.array(z.string()),
    excluded: z.array(z.string()).optional(),
    tags: z.array(z.string()),
    reason: i18nTextSchema.optional(),
    source: z.enum(["builtin", "world"]),
    defaultViewMode: viewModeSchema.optional(),
  })
  .strict();

/** Server-resolved plugin-selection plan for one world. */
export const worldPluginPlanSchema: z.ZodType<WorldPluginPlan> = z
  .object({
    worldId: z.string().min(1),
    packs: z.array(pluginPackSchema),
    selection: z
      .object({
        requestedPluginIds: z.array(z.string()),
        requiredContracts: z.array(z.string()),
        requiredDataContracts: z.array(z.string()).optional(),
      })
      .strict(),
    selectedPackId: z.string().optional(),
    defaultPluginIds: z.array(z.string()),
    dataNotices: z
      .array(
        z
          .object({
            level: z.enum(["warning", "error"]),
            sourceId: z.string().optional(),
            publicLabel: z.string().optional(),
            code: z.string().optional(),
            message: z.string(),
          })
          .strict(),
      )
      .optional(),
    diagnostics: z
      .array(
        z
          .object({
            code: z.enum([
              "invalid-reference",
              "redundant-reference",
              "unknown-pack",
              "missing-plugin",
            ]),
            path: z.string().max(512),
            reference: z.string().max(256).optional(),
            pluginId: z.string().max(256).optional(),
            packId: z.string().max(256).optional(),
          })
          .strict(),
      )
      .max(256),
  })
  .strict();

/** Public suspension DTO; runtime continuation state never crosses the API. */
export const suspensionSummarySchema: z.ZodType<SuspensionSummary> = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    runtimeId: z.string().min(1),
    pluginId: z.string().min(1),
    reason: z.string().optional(),
    resumeSchema: z.unknown().optional(),
    createdAt: z.string().min(1),
  })
  .strict();

export const sseEnvelopeSchema = z
  .object({
    type: z.string().min(1),
    requestId: z.string(),
    traceId: z.string(),
    sessionId: z.string(),
    turnId: z.string(),
    flowId: z.string(),
    seq: z.number().int().nonnegative(),
    timestamp: z.string(),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

const worldLocaleSchema = z
  .string()
  .refine((value) => canonicalizeLocale(value) !== undefined, {
    message: "locale has an invalid format",
  })
  .transform((value) => canonicalizeLocale(value)!);

const worldMutableFields = {
  name: z.string().min(1, { message: "name (string) is required" }),
  description: z.string().optional(),
  lore: z.string().optional(),
  tags: z.array(z.string()).optional(),
  locale: worldLocaleSchema.optional(),
  dimensions: z.unknown().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
};

export const worldCreateRequestSchema: z.ZodType<WorldCreateRequest> = z
  .object({
    id: z
      .string()
      .regex(SAFE_WORLD_ID_PATTERN, {
        message: "id must match /^[a-z0-9_-]{1,64}$/i",
      })
      .optional(),
    ...worldMutableFields,
    createdAt: z.string().optional(),
  })
  .strict();

export const worldPatchRequestSchema: z.ZodType<WorldPatchRequest> = z
  .object({
    ...worldMutableFields,
  })
  .partial()
  .strict();

export const worldWireRecordSchema = z
  .object({
    currentRevisionId: z.string().min(1).optional(),
    id: z.string(),
    name: z.string(),
    description: z.string(),
    lore: z.string().optional(),
    tags: z.array(z.string()).optional(),
    locale: z.string().optional(),
    dimensions: worldDimensionsSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    createdAt: z.string(),
    updatedAt: z.string().optional(),
    updateAvailable: z.boolean().optional(),
  })
  .strict();

/** A world as the list endpoint returns it: no lore, no dimensions. */
export const worldSummarySchema = worldWireRecordSchema.omit({
  lore: true,
  dimensions: true,
});

/** Session creation preserves explicit opt-outs independently of resolved activation. */
export const createSessionRequestSchema = z.strictObject({
  autoAdvanceLimit: autoAdvanceLimitSchema.optional(),
  saveName: saveNameSchema.optional(),
  seatRole: z.enum(["player", "host", "spectator"]).optional(),
  id: z.string().optional(),
  worldId: z.string().optional(),
  plugins: z.array(z.string()).optional(),
  excludedPlugins: z.array(z.string()).optional(),
  locale: z.string().optional(),
  loreOverride: z.string().optional(),
});
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;
