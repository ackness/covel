/**
 * `HandlerResult` — the plugin-facing return contract, plus the effect types
 * it carries.
 *
 * Every function handler returns this contract directly. Agent runtimes use
 * their own structured-output path and are materialized by the kernel. Four
 * discriminated outcomes on `outcome`.
 *
 * The persisted shape is `RuntimeResult` (`execution.ts`) — a parallel
 * "v2" persisted contract was drafted here and never wired, so it is gone.
 */

import type { JsonValue } from "./types.js";
import type { JobStatusState } from "./function-runtime.js";

/** A JSON Schema object (resume-form schema). Not structurally validated here. */
export type JsonSchema = Readonly<Record<string, unknown>>;

// ── Observability effects ────────────────────────────────────────

/**
 * The job business fields a handler reports through the observability channel.
 * A field subset of `JobStatusRecord`: the kernel injects the
 * identity (session / scope / plugin / runtime) and timestamp, so a handler
 * cannot forge another plugin's or runtime's job. Structurally identical to the
 * plugin-loader `ProgressEffect` (the live `ctx.progress.report` argument).
 */
export interface JobStatusEffect {
  readonly jobId: string;
  readonly state: JobStatusState;
  readonly progress?: number;
  readonly message?: string;
  readonly data?: JsonValue;
  readonly sequence: number;
}

/** One structured diagnostic surfaced by normalization / finalization. */
export interface RuntimeDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly data?: JsonValue;
}

/**
 * Effects a non-success outcome may carry. `skipped` / `failed` accept ONLY
 * these observation channels — any domain write in a non-success envelope is
 * stripped by the finalizer.
 */
export interface ObservabilityEffects {
  readonly jobStatus?: readonly JobStatusEffect[];
  readonly diagnostics?: readonly RuntimeDiagnostic[];
}

/**
 * A form a runtime offers through `effects.interactions` (the `create-form`
 * tool returns the same shape as `interaction`). The player's answer is
 * checked against `fields`, then against the `validation` the plugin
 * registered with `covel.registerFormValidator`.
 */
export type PluginFormInteraction = {
  readonly type: "form";
  readonly interactionId: string;
  readonly title: string;
  /** Short explanation shown above the fields, in the session's language. */
  readonly description?: string;
  /** Optional point-pool display metadata for live remaining-point feedback. */
  readonly budget?: {
    readonly total: number;
    readonly mode?: "exact" | "max";
    readonly label?: string;
    readonly fields: readonly {
      readonly name: string;
      readonly base?: number;
      readonly weight?: number;
    }[];
  };
  readonly fields: readonly { readonly [key: string]: JsonValue }[];
  readonly submitLabel: string;
  /** Text with `{{fieldName}}` placeholders; the submitted values fill it. */
  readonly narrativeTemplate?: string;
  readonly validation?: {
    readonly name: string;
    readonly data?: JsonValue;
  };
  readonly submitBehavior?: {
    readonly echoFilledNarrative?: boolean;
  };
  /**
   * The action kind the answer is submitted as: a base kind or a plugin kind
   * (`<pluginId>/<name>`). Defaults to `act`.
   */
  readonly actionKind?: string;
  /**
   * A note shown above the fields, in the session's language: why the player
   * sees this form again, for example because an earlier submission could not
   * be used. Leave it out on the first offer.
   */
  readonly notice?: string;
};

/**
 * Effects a `success` outcome may carry: the observation channels plus domain
 * writes. The kernel carries these separately from the business output through
 * scheduling and proposal normalization.
 */
export interface RuntimeEffects extends ObservabilityEffects {
  readonly events?: readonly JsonValue[];
  readonly interactions?: readonly (PluginFormInteraction | JsonValue)[];
  readonly ui?: readonly JsonValue[];
  readonly assetGenerations?: readonly JsonValue[];
  readonly pluginData?: readonly JsonValue[];
  readonly notifications?: readonly JsonValue[];
}

// ── Handler result (plugin return face) ──────────────────────────

/** Plugin return face: function returns directly; agent finalizer normalizes. */
export type HandlerResult =
  | {
      readonly outcome: "success";
      readonly value?: JsonValue;
      readonly effects?: RuntimeEffects;
      readonly completion?: "done" | "pending";
    }
  | {
      readonly outcome: "suspended";
      readonly reason: string;
      readonly resumeSchema?: JsonSchema;
    }
  | {
      readonly outcome: "skipped";
      readonly skipReason: string;
      readonly effects?: ObservabilityEffects;
    }
  | {
      readonly outcome: "failed";
      readonly error: string;
      readonly effects?: ObservabilityEffects;
    };
