import type { I18nText } from "./extension-points.js";
import type { JsonValue } from "./types.js";

export type DimensionValueType =
  "string" | "number" | "integer" | "boolean" | "null" | "object" | "array";

/** Optional display formatting hint for UI panels. */
export type DimensionValueFormat =
  "percent" | "meter" | "badge" | "countdown" | "boolean-flag";

/** The supported, closed JSON Schema vocabulary for authored dimension values. */
export interface DimensionValueSchema {
  readonly type?: DimensionValueType | readonly DimensionValueType[];
  /** Display label; may be localized. */
  readonly title?: I18nText;
  readonly description?: string;
  readonly enum?: readonly JsonValue[];
  readonly const?: JsonValue;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly items?: DimensionValueSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly properties?: Readonly<Record<string, DimensionValueSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | DimensionValueSchema;
  readonly "x-i18n"?: boolean;
  /** Display labels for scalar enum members, keyed by `String(member)`. */
  readonly "x-enumLabels"?: Readonly<Record<string, I18nText>>;
  /** Optional UI display hint. */
  readonly "x-format"?: DimensionValueFormat;
  /** The value is computed from the world clock; no model writes it. */
  readonly "x-derive"?: DimensionDerivation;
}

/** One label of a derivation: the first range that holds the number gives the value. */
export interface DimensionDerivationRange {
  /** Inclusive lower bound. Left out: no lower bound. */
  readonly from?: number;
  /** Inclusive upper bound. Left out: no upper bound. */
  readonly to?: number;
  readonly value: string | number | boolean;
}

/**
 * A value that code computes from the world clock: `start + perUnit * source`,
 * kept inside `min` / `max`. With `ranges` the value is the label of the first
 * range that holds that number.
 */
export interface DimensionDerivation {
  readonly source: "clock.elapsedSinceStart";
  readonly start?: number;
  readonly perUnit?: number;
  readonly min?: number;
  readonly max?: number;
  readonly ranges?: readonly DimensionDerivationRange[];
}

export type DimensionTransitionPathInput = string | readonly (string | number)[];

export type DimensionTransitionRef =
  | { readonly dimension: string; readonly path?: DimensionTransitionPathInput }
  | {
      readonly self: true | DimensionTransitionPathInput;
      readonly path?: DimensionTransitionPathInput;
    }
  | {
      readonly prev: true | DimensionTransitionPathInput;
      readonly path?: DimensionTransitionPathInput;
    }
  | { readonly clock: "elapsedSinceStart" | "deltaElapsed" };

export type DimensionTransitionOperatorFields =
  | { readonly equals: JsonValue }
  | { readonly notEquals: JsonValue }
  | { readonly in: readonly JsonValue[] }
  | { readonly gte: number }
  | { readonly gt: number }
  | { readonly lte: number }
  | { readonly lt: number }
  | { readonly exists: boolean };

export type DimensionTransitionConditionLeaf = DimensionTransitionRef &
  DimensionTransitionOperatorFields;

export type DimensionTransitionCondition =
  | { readonly all: readonly DimensionTransitionCondition[] }
  | { readonly any: readonly DimensionTransitionCondition[] }
  | { readonly not: DimensionTransitionCondition }
  | DimensionTransitionConditionLeaf;

export type DimensionTransitionLiteral = string | number | boolean | null;

export type DimensionTransitionExpr =
  | DimensionTransitionLiteral
  | { readonly ref: DimensionTransitionRef }
  | { readonly add: readonly [DimensionTransitionExpr, DimensionTransitionExpr] }
  | { readonly sub: readonly [DimensionTransitionExpr, DimensionTransitionExpr] }
  | { readonly mul: readonly [DimensionTransitionExpr, DimensionTransitionExpr] }
  | { readonly div: readonly [DimensionTransitionExpr, DimensionTransitionExpr] }
  | { readonly min: readonly DimensionTransitionExpr[] }
  | { readonly max: readonly DimensionTransitionExpr[] }
  | { readonly sum: readonly DimensionTransitionExpr[] }
  | {
      readonly clamp: {
        readonly value: DimensionTransitionExpr;
        readonly min: number;
        readonly max: number;
      };
    }
  | { readonly round: DimensionTransitionExpr }
  | { readonly floor: DimensionTransitionExpr }
  | { readonly ceil: DimensionTransitionExpr }
  | { readonly trunc: DimensionTransitionExpr }
  | {
      readonly match: {
        readonly value: DimensionTransitionExpr;
        readonly cases: Readonly<Record<string, DimensionTransitionLiteral>>;
        readonly default?: DimensionTransitionLiteral;
      };
    }
  | {
      readonly applyRate: {
        readonly base: DimensionTransitionExpr;
        readonly delta: DimensionTransitionExpr;
        readonly remainderKey: string;
        readonly min?: number;
        readonly max?: number;
      };
    };

export interface DimensionTransitionAssignment {
  readonly path: readonly string[];
  readonly value: DimensionTransitionExpr;
}

export interface DimensionTransition {
  readonly id: string;
  readonly description?: I18nText;
  readonly when?: DimensionTransitionCondition;
  readonly set: readonly DimensionTransitionAssignment[];
}

export interface DimensionTransitionState {
  readonly lastElapsed?: number;
  readonly remainders?: Readonly<Record<string, number>>;
}

export interface WorldDimensionDefinition {
  readonly name: I18nText;
  readonly description?: I18nText;
  readonly schema: DimensionValueSchema;
  readonly initialValue: JsonValue;
  readonly updateRule?: I18nText;
  readonly transitions?: readonly DimensionTransition[];
}

export type WorldDimensions = Readonly<
  Record<string, WorldDimensionDefinition>
>;

export interface DimensionSource {
  readonly resultId: string;
  readonly turnNumber: number;
}

/** Definition and current value share one revision and one atomic stored record. */
export interface DimensionRecord {
  readonly definition: WorldDimensionDefinition;
  readonly value: JsonValue;
  readonly version: number;
  readonly lastTrackedSource?: DimensionSource;
  readonly transitionState?: DimensionTransitionState;
}

/** Public read contract deliberately excludes initial values, maintenance rules, and transition state. */
export interface DimensionSnapshotEntry {
  readonly name: I18nText;
  readonly description?: I18nText;
  readonly schema: DimensionValueSchema;
  readonly value: JsonValue;
  readonly version: number;
}

export type DimensionSnapshot = Readonly<
  Record<string, DimensionSnapshotEntry>
>;

export type DimensionSettlementStatus =
  "pending-settlement" | "settled" | "no-change" | "manual" | "skipped";

export interface DimensionSettlementReceipt {
  readonly source: DimensionSource;
  readonly status: DimensionSettlementStatus;
  readonly readVersions: Readonly<Record<string, number>>;
  readonly definitions: WorldDimensions;
  readonly sourceTurnId: string;
  readonly version: number;
  readonly error?: string;
}

export interface DimensionUpdate {
  readonly id: string;
  readonly expectedVersion: number;
  readonly value: JsonValue;
  readonly reason?: string;
  readonly transitionState?: DimensionTransitionState;
}

export interface DimensionInitializePayload {
  readonly definitions: WorldDimensions;
}

export interface DimensionUpdatePayload {
  readonly updates: readonly DimensionUpdate[];
  readonly source?: DimensionSource;
  readonly readVersions?: Readonly<Record<string, number>>;
  /** Empty updates still require an explicit successful or player resolution. */
  readonly settlement?: "no-change" | "manual" | "skipped";
}

export interface DimensionRecovery {
  readonly editorRuntimeId: string;
  readonly trackerRuntimeId: string;
}
export type DimensionSettlementSummary = Pick<
  DimensionSettlementReceipt,
  "source" | "status" | "sourceTurnId" | "error" | "version"
>;
