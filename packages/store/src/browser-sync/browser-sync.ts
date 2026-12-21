import {
  isJsonValue,
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_SETTLEMENT_NAMESPACE,
  HIDDEN_PLUGIN_DATA_NAMESPACE_PREFIX,
  dimensionRecordSchema,
  dimensionSettlementReceiptSchema,
  isHiddenPluginDataNamespace,
} from "@covel/shared";
import { checkpointDomainsSchema } from "./checkpoint-domains-schema.js";
import type {
  CharacterRecord,
  CharacterSchemaRecord,
  EventRecord,
  InteractionRecordRow,
  LorebookEntryRecord,
  MessageRecord,
  PluginDataRecord,
  PlayerInputRecord,
  RuntimeOutputRecord,
  RuntimeExportRecord,
  SessionRecord,
  SessionSummaryRecord,
  SetupAttemptRecord,
  SnapshotRecord,
  SuspensionRecord,
  ToolCallRecordRow,
  TraceEventRecord,
  TurnMessageRecord,
  TurnResultRecord,
  WorldRevisionRecord,
  SessionWorldBindingRecord,
  SessionSeedCompletionRecord,
  WorldRecord,
  JobStatusRecord,
  LogicalTurnLedgerRecord,
} from "../types.js";

/** Persistence targets supported by the browser-authoritative contract. */
export const PERSISTENCE_PROFILES = [
  "browser-private",
  "desktop",
  "cloud",
] as const;

export type PersistenceProfile = (typeof PERSISTENCE_PROFILES)[number];

/**
 * The largest checkpoint upload the server accepts, as the size of the JSON
 * request body. A checkpoint travels whole, so a session past it cannot go on.
 */
export const BROWSER_CHECKPOINT_MAX_BYTES = 64 * 1024 * 1024;

/** Schema version of the browser checkpoint envelope. */
export const BROWSER_CHECKPOINT_SCHEMA_VERSION = 4 as const;

export type BrowserCheckpointSchemaVersion =
  typeof BROWSER_CHECKPOINT_SCHEMA_VERSION;

/**
 * A JSON-safe, versioned snapshot of all durable session domains.
 *
 * The explicit domain arrays keep this contract independent from a concrete
 * DataStore implementation while retaining the existing record shapes.
 */
export interface BrowserCheckpoint {
  readonly schemaVersion: BrowserCheckpointSchemaVersion;
  readonly sessionId: string;
  readonly profile: PersistenceProfile;
  readonly session: SessionRecord;
  readonly world: WorldRecord | null;
  readonly messages: ReadonlyArray<MessageRecord>;
  readonly turnMessages: ReadonlyArray<TurnMessageRecord>;
  readonly turnResults: ReadonlyArray<TurnResultRecord>;
  readonly toolCalls: ReadonlyArray<ToolCallRecordRow>;
  readonly runtimeOutputs: ReadonlyArray<RuntimeOutputRecord>;
  readonly interactions: ReadonlyArray<InteractionRecordRow>;
  readonly events: ReadonlyArray<EventRecord>;
  readonly traceEvents: ReadonlyArray<TraceEventRecord>;
  readonly characterSchema: CharacterSchemaRecord | null;
  readonly characters: ReadonlyArray<CharacterRecord>;
  readonly pluginData: ReadonlyArray<PluginDataRecord>;
  readonly lorebookEntries: ReadonlyArray<LorebookEntryRecord>;
  readonly sessionSummaries: ReadonlyArray<SessionSummaryRecord>;
  readonly playerInputs: ReadonlyArray<PlayerInputRecord>;
  readonly suspensions: ReadonlyArray<SuspensionRecord>;
  readonly snapshots: ReadonlyArray<SnapshotRecord>;
  /** Private execution state. Never include these domains in a player archive. */
  readonly worldRevision: WorldRevisionRecord | null;
  readonly worldBinding: SessionWorldBindingRecord | null;
  readonly seedCompletions: ReadonlyArray<SessionSeedCompletionRecord>;
  readonly logicalTurnLedger: ReadonlyArray<LogicalTurnLedgerRecord>;
  readonly setupAttempts: ReadonlyArray<SetupAttemptRecord>;
  readonly jobStatus: ReadonlyArray<JobStatusRecord>;
  readonly runtimeExports: ReadonlyArray<RuntimeExportRecord>;
  readonly revision: number;
  readonly actionId: string;
  readonly committedAt: string;
}

/** A client commit envelope carrying the base and target checkpoint revisions. */
export interface SessionCommit {
  readonly baseRevision: number;
  readonly revision: number;
  readonly actionId: string;
  readonly checkpoint: BrowserCheckpoint;
}

/** The action of a browser save's revision 1: the server's first export. */
export function initialBrowserCheckpointActionId(sessionId: string): string {
  return `local:create:${sessionId}`;
}

export class BrowserSyncValidationError extends Error {
  readonly code = "browser_sync_validation";

  constructor(message: string) {
    super(message);
    this.name = "BrowserSyncValidationError";
  }
}

export class RevisionConflictError extends Error {
  readonly code = "revision_conflict";

  constructor(
    readonly sessionId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `Revision conflict for session ${sessionId}: expected base revision ${expectedRevision}, received ${actualRevision}`,
    );
    this.name = "RevisionConflictError";
  }
}

export class ActionIdConflictError extends Error {
  constructor(
    readonly sessionId: string,
    readonly actionId: string,
  ) {
    super(
      `Action id ${actionId} was already committed for session ${sessionId}`,
    );
    this.name = "ActionIdConflictError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new BrowserSyncValidationError(`${label} must be an object`);
  }
  return value;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BrowserSyncValidationError(`${label} must be a non-empty string`);
  }
  return value;
}

function requireRevision(value: unknown, label: string, minimum = 1): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new BrowserSyncValidationError(
      `${label} must be a safe integer greater than or equal to ${minimum}`,
    );
  }
  return value as number;
}

function requireCommittedAt(value: unknown): string {
  const committedAt = requireNonEmptyString(value, "committedAt");
  if (!Number.isFinite(Date.parse(committedAt))) {
    throw new BrowserSyncValidationError(
      "committedAt must be a valid timestamp",
    );
  }
  return committedAt;
}

export function isPersistenceProfile(
  value: unknown,
): value is PersistenceProfile {
  return (
    typeof value === "string" &&
    (PERSISTENCE_PROFILES as readonly string[]).includes(value)
  );
}

export function assertPersistenceProfile(
  value: unknown,
): asserts value is PersistenceProfile {
  if (!isPersistenceProfile(value)) {
    throw new BrowserSyncValidationError(
      `profile must be one of: ${PERSISTENCE_PROFILES.join(", ")}`,
    );
  }
}

function requireProfile(value: unknown): PersistenceProfile {
  assertPersistenceProfile(value);
  return value;
}

export interface ValidateBrowserCheckpointOptions {
  /**
   * Whether server-exported `_runtime_jobs` rows are allowed in top-level
   * `checkpoint.pluginData`. Defaults to `true` so server exports and browser
   * vault reconciliation keep working; untrusted checkpoint uploads without a
   * matching server head must pass `false`.
   */
  readonly allowRuntimeJobs?: boolean;
}

const RUNTIME_JOB_NAMESPACES = new Set([
  "_runtime_jobs",
  "_runtime_job_control",
]);

/**
 * Top-level framework bookkeeping rows exported by `exportSessionCheckpoint`
 * (`listPluginDataSessionScope`) that are not durable jobs and never belong
 * inside snapshots (mirroring `snapshots.ts`).
 */
const SESSION_BOOKKEEPING_NAMESPACES = new Set(["_logs"]);

function validateCheckpointPluginData(
  rows: readonly PluginDataRecord[],
  context: {
    readonly activePlugins: readonly string[];
    readonly dimensionProvider: unknown;
    readonly allowRuntimeJobs: boolean;
    readonly allowSessionBookkeeping: boolean;
  },
): void {
  for (const row of rows) {
    if (!row.namespace.startsWith("_")) continue;
    if (
      row.namespace === DIMENSION_DATA_NAMESPACE ||
      row.namespace === DIMENSION_SETTLEMENT_NAMESPACE
    ) {
      if (
        typeof context.dimensionProvider !== "string" ||
        row.pluginId !== context.dimensionProvider ||
        !context.activePlugins.includes(context.dimensionProvider)
      ) {
        throw new BrowserSyncValidationError(
          "Protected dimension rows require the bound active provider",
        );
      }
      const parsed =
        row.namespace === DIMENSION_DATA_NAMESPACE
          ? dimensionRecordSchema.safeParse(row.value)
          : dimensionSettlementReceiptSchema.safeParse(row.value);
      if (!parsed.success) {
        throw new BrowserSyncValidationError(
          `Invalid protected dimension record: ${row.key}`,
        );
      }
      continue;
    }
    if (
      isHiddenPluginDataNamespace(row.namespace) &&
      row.namespace.length > HIDDEN_PLUGIN_DATA_NAMESPACE_PREFIX.length
    ) {
      continue;
    }
    if (
      SESSION_BOOKKEEPING_NAMESPACES.has(row.namespace) &&
      context.allowSessionBookkeeping
    ) {
      continue;
    }
    if (RUNTIME_JOB_NAMESPACES.has(row.namespace) && context.allowRuntimeJobs) {
      continue;
    }
    throw new BrowserSyncValidationError(
      `Reserved plugin-data namespace "${row.namespace}" cannot be loaded from a browser checkpoint`,
    );
  }
}

/** Validate and narrow an unknown value received from storage or a wire. */
export function validateBrowserCheckpoint(
  value: unknown,
  options?: ValidateBrowserCheckpointOptions,
): BrowserCheckpoint {
  const checkpoint = requireRecord(value, "checkpoint");
  if (checkpoint.schemaVersion !== BROWSER_CHECKPOINT_SCHEMA_VERSION) {
    throw new BrowserSyncValidationError(
      `schemaVersion must be ${BROWSER_CHECKPOINT_SCHEMA_VERSION}`,
    );
  }

  const sessionId = requireNonEmptyString(checkpoint.sessionId, "sessionId");
  const profile = requireProfile(checkpoint.profile);
  const domains = checkpointDomainsSchema.safeParse(checkpoint);
  if (!domains.success) {
    const issue = domains.error.issues[0]!;
    const path = issue.path.reduce<string>(
      (label, key) =>
        typeof key === "number"
          ? `${label}[${key}]`
          : `${label}${label ? "." : ""}${String(key)}`,
      "",
    );
    throw new BrowserSyncValidationError(`${path} ${issue.message}`);
  }
  if (domains.data.session.id !== sessionId) {
    throw new BrowserSyncValidationError(
      "session.id must match checkpoint.sessionId",
    );
  }
  const revision = requireRevision(checkpoint.revision, "revision");
  const actionId = requireNonEmptyString(checkpoint.actionId, "actionId");
  const committedAt = requireCommittedAt(checkpoint.committedAt);
  const normalized: BrowserCheckpoint = {
    schemaVersion: BROWSER_CHECKPOINT_SCHEMA_VERSION,
    sessionId,
    profile,
    ...domains.data,
    // Browser worlds retain localized text beyond the historical store type;
    // the client resolves those fields before uploading a server checkpoint.
    world: domains.data.world as WorldRecord | null,
    revision,
    actionId,
    committedAt,
  };

  if (!isJsonValue(normalized)) {
    throw new BrowserSyncValidationError(
      "checkpoint domains must contain JSON-serialisable values",
    );
  }
  validateCheckpointPluginData(normalized.pluginData, {
    activePlugins: normalized.session.activePlugins,
    dimensionProvider: normalized.session.metadata?._dimensionProviderPluginId,
    allowRuntimeJobs: options?.allowRuntimeJobs ?? true,
    allowSessionBookkeeping: true,
  });
  for (const snapshot of normalized.snapshots) {
    validateCheckpointPluginData(snapshot.payload.pluginData, {
      activePlugins: snapshot.payload.session.activePlugins,
      dimensionProvider: snapshot.payload.session.dimensionProviderPluginId,
      allowRuntimeJobs: false,
      allowSessionBookkeeping: false,
    });
  }
  return normalized;
}

/** Validate and narrow an unknown client commit. */
export function validateSessionCommit(value: unknown): SessionCommit {
  const commit = requireRecord(value, "commit");
  const baseRevision = requireRevision(commit.baseRevision, "baseRevision", 0);
  const revision = requireRevision(commit.revision, "revision");
  const actionId = requireNonEmptyString(commit.actionId, "actionId");
  const checkpoint = validateBrowserCheckpoint(commit.checkpoint);

  if (revision !== baseRevision + 1) {
    throw new BrowserSyncValidationError(
      "revision must equal baseRevision + 1",
    );
  }
  if (checkpoint.revision !== revision || checkpoint.actionId !== actionId) {
    throw new BrowserSyncValidationError(
      "checkpoint revision and actionId must match the commit metadata",
    );
  }

  return { baseRevision, revision, actionId, checkpoint };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
      .join(",")}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error("Cannot serialize a non-JSON value");
  }
  return serialized;
}

function sameCheckpoint(
  left: BrowserCheckpoint,
  right: BrowserCheckpoint,
): boolean {
  return stableJson(left) === stableJson(right);
}

/**
 * Apply a validated commit without mutating either input.
 *
 * A repeated identical action is idempotent. Reusing an action id for a
 * different checkpoint is rejected, and every new action must use the current
 * revision as its base and advance the checkpoint by exactly one.
 */
export function applySessionCommit(
  current: BrowserCheckpoint | null,
  commit: SessionCommit,
): BrowserCheckpoint {
  return applyValidatedSessionCommit(
    current === null ? null : validateBrowserCheckpoint(current),
    validateSessionCommit(commit),
  );
}

/**
 * {@link applySessionCommit} for inputs that already passed
 * `validateBrowserCheckpoint` / `validateSessionCommit`, such as a checkpoint
 * a store validated when it wrote it. Validation walks the whole checkpoint,
 * so a caller holding validated values skips repeating it on every commit.
 */
export function applyValidatedSessionCommit(
  previous: BrowserCheckpoint | null,
  next: SessionCommit,
): BrowserCheckpoint {
  const sessionId = next.checkpoint.sessionId;

  if (previous === null) {
    if (next.baseRevision !== 0) {
      throw new RevisionConflictError(sessionId, 0, next.baseRevision);
    }
    return next.checkpoint;
  }

  if (
    previous.sessionId !== next.checkpoint.sessionId ||
    previous.profile !== next.checkpoint.profile
  ) {
    throw new BrowserSyncValidationError(
      "commit sessionId and profile must match the current checkpoint",
    );
  }

  if (previous.actionId === next.actionId) {
    if (
      next.baseRevision === previous.revision - 1 &&
      sameCheckpoint(previous, next.checkpoint)
    ) {
      return previous;
    }
    throw new ActionIdConflictError(sessionId, next.actionId);
  }

  if (next.baseRevision !== previous.revision) {
    throw new RevisionConflictError(
      sessionId,
      previous.revision,
      next.baseRevision,
    );
  }

  return next.checkpoint;
}
