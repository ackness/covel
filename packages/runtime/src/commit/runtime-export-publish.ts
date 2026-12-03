/**
 * Persistent `recordAs` export publishing.
 *
 * A runtime that declares `output.recordAs` publishes each successful result as
 * a session-scoped, read-only, cross-plugin, versioned export. Publishing runs
 * INSIDE `finalizeExecution`'s transaction, so a rolled-back execution never
 * leaves an orphan export and a committed one lands its export atomically with
 * the domain writes.
 *
 * The export boundary is always enforced: the value must pass the declared
 * `output.schema` before it is published. A handler whose outcome stayed
 * "success" but whose value fails the schema keeps its success outcome — only
 * the export is withheld, with an `export-schema-invalid` diagnostic. No
 * per-export failure (schema-invalid, revision race, store error) is
 * allowed to roll back an otherwise-committed execution, so every branch of
 * the publisher swallows and continues. Only a declared export with no schema
 * to check it against fails the commit (`publishCommittedExports`), so a
 * declared export is never dropped silently.
 */

import { createHash } from "node:crypto";
import type {
  JsonValue,
  RuntimeExportRecord,
  RuntimeManifest,
  RuntimeResult,
} from "@covel/shared";
import { validateOutput } from "@covel/tools";
import {
  canonicalizeMediaRefs,
  type MediaCanonicalization,
  type MediaOwnershipStore,
} from "../media/canonicalize-media-refs.js";

type Schema = Readonly<Record<string, unknown>>;

/** The store surface the publisher needs — satisfied by DataStore and StoreTransaction alike. */
interface ExportSink {
  savepoint?<T>(fn: (sink: ExportSink) => Promise<T>): Promise<T>;
  getLatestRuntimeExport(
    sessionId: string,
    producerRuntimeId: string,
    recordAs: string,
  ): Promise<RuntimeExportRecord | null>;
  appendRuntimeExport(record: RuntimeExportRecord): Promise<boolean>;
}

/** The result fields read when publishing a committed runtime export. */
type PublishableResult = Pick<
  RuntimeResult,
  "status" | "runtimeId" | "runId" | "output" | "canonicalValue"
>;

/** Per-runtime `recordAs` declaration plus producer provenance. */
export interface ExportDecl {
  readonly recordAs: string;
  readonly pluginId: string;
  readonly pluginVersion: string;
  /** `io.concealed` from the execution's runtime manifest. */
  readonly concealed: boolean;
}

export interface PublishExecutionExportsArgs {
  readonly sink: ExportSink;
  readonly sessionId: string;
  readonly results: readonly PublishableResult[];
  /** The runtime's `output.recordAs` declaration, or `undefined` if it has none. */
  readonly declFor: (runtimeId: string) => ExportDecl | undefined;
  /** Loads the runtime's declared `output.schema` (containment-checked by the loader). */
  readonly loadOutputSchema: (runtimeId: string) => Promise<Schema | undefined>;
  /** Publish instant — shared with the session-clock write so a series is monotonic in time. */
  readonly committedAt: string;
  /**
   * Canonicalize + ownership-check the export value's MediaRefs before it is
   * persisted: the transient `url` is stripped and each
   * ref is proven owned, so a consumer reads a canonical value with no second
   * pass. A rejection withholds the export (like `export-schema-invalid`) —
   * never rolls back the committed execution. Absent ⇒ no media processing.
   */
  readonly canonicalize?: (value: JsonValue) => Promise<MediaCanonicalization>;
}

/**
 * Canonical JSON with sorted object keys, so a schema's digest is stable
 * regardless of key order in the source file. Schemas are plain JSON, so this
 * narrow serialiser is sufficient; a MediaRef-aware canonicaliser is only
 * needed once export VALUES (not schemas) carry media refs (media wave).
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

const schemaDigests = new WeakMap<Schema, string>();

function digestOf(schema: Schema): string {
  let digest = schemaDigests.get(schema);
  if (!digest) {
    digest = createHash("sha256").update(canonicalJson(schema)).digest("hex");
    schemaDigests.set(schema, digest);
  }
  return digest;
}

/**
 * Publish an export revision for every `status: success` result whose runtime
 * declares `output.recordAs`. Runs to completion regardless of individual
 * failures; never throws (see file header). `revision` is the current max for
 * `(producerRuntimeId, recordAs)` + 1, read and written in the same store scope
 * — a lost race (append returns `false`) is re-read and retried once.
 */
export async function publishExecutionExports(
  args: PublishExecutionExportsArgs,
): Promise<void> {
  const {
    sink,
    sessionId,
    results,
    declFor,
    loadOutputSchema,
    committedAt,
    canonicalize,
  } = args;
  for (const result of results) {
    if (result.status !== "success") continue;
    const decl = declFor(result.runtimeId);
    if (!decl) continue;
    try {
      const schema = await loadOutputSchema(result.runtimeId);
      if (!schema) {
        // recordAs implies a schema (loader-enforced); a missing one here means
        // the producer could not be re-loaded. Withhold rather than publish an
        // unvalidated value.
        console.warn(
          `[runtime-export] ${result.runtimeId}: recordAs "${decl.recordAs}" has no loadable output.schema — export withheld`,
        );
        continue;
      }
      let value = (
        result.canonicalValue
          ? result.canonicalValue.value
          : (result.output ?? null)
      ) as JsonValue | undefined;
      if (value === undefined) {
        console.warn(
          `[runtime-export] ${result.runtimeId}: canonical value unavailable for recordAs "${decl.recordAs}" - export withheld`,
        );
        continue;
      }
      // Canonicalize BEFORE schema validation: the stored value
      // has its transient url stripped and every MediaRef proven owned. A media
      // rejection withholds the export without touching the domain outcome.
      if (canonicalize) {
        const canon = await canonicalize(value);
        if (canon.rejections.length > 0) {
          console.warn(
            `[runtime-export] ${result.runtimeId}: media rejected for recordAs "${decl.recordAs}" — export withheld: ${canon.rejections
              .map((r) => `${r.id}:${r.reason}`)
              .join("; ")}`,
          );
          continue;
        }
        value = canon.value;
      }
      const validation = validateOutput(value, schema);
      if (!validation.valid) {
        // export-schema-invalid: the value fails the producer's own schema (or
        // a consumer's expected shape). Domain outcome is untouched — only the
        // public export face is withheld.
        console.warn(
          `[runtime-export] ${result.runtimeId}: export-schema-invalid for recordAs "${decl.recordAs}": ${(
            validation.errors ?? []
          )
            .slice(0, 3)
            .join("; ")}`,
        );
        continue;
      }

      const schemaDigest = digestOf(schema);
      const resultId = result.runId;
      const build = (revision: number): RuntimeExportRecord => ({
        sessionId,
        producerPluginId: decl.pluginId,
        producerRuntimeId: result.runtimeId,
        recordAs: decl.recordAs,
        revision,
        pluginVersion: decl.pluginVersion,
        schemaDigest,
        resultId,
        value,
        committedAt,
        concealed: decl.concealed,
      });

      const append = async (target: ExportSink): Promise<boolean> => {
        const latest = await target.getLatestRuntimeExport(
          sessionId,
          result.runtimeId,
          decl.recordAs,
        );
        let inserted = await target.appendRuntimeExport(
          build((latest?.revision ?? 0) + 1),
        );
        if (!inserted) {
          // Lost the revision race: re-read and retry once within this scope.
          const again = await target.getLatestRuntimeExport(
            sessionId,
            result.runtimeId,
            decl.recordAs,
          );
          inserted = await target.appendRuntimeExport(
            build((again?.revision ?? 0) + 1),
          );
        }
        return inserted;
      };
      // Recover the transaction itself before swallowing an export failure:
      // catching a SQL error alone leaves PostgreSQL's transaction aborted.
      const inserted = sink.savepoint
        ? await sink.savepoint(append)
        : await append(sink);
      if (!inserted) {
        console.warn(
          `[runtime-export] ${result.runtimeId}: could not claim a revision for recordAs "${decl.recordAs}" — export skipped`,
        );
      }
    } catch (err) {
      // A publish failure must never sink an already-committed execution.
      console.warn(
        `[runtime-export] ${result.runtimeId}: export publish failed for recordAs "${decl.recordAs}":`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

/**
 * Each runtime's `recordAs` declaration, by runtime id. Resolved
 * independently of optional host services: missing schema dependencies must
 * never silently disable a declared export.
 */
export function exportDeclsOf(
  runtimes: readonly RuntimeManifest[],
): ReadonlyMap<string, ExportDecl> {
  const exportDeclByRuntime = new Map<string, ExportDecl>();
  for (const rt of runtimes) {
    const recordAs = rt.output?.recordAs;
    if (!recordAs) continue;
    exportDeclByRuntime.set(rt.name, {
      recordAs,
      pluginId: rt.pluginId,
      pluginVersion: rt.version ?? "0.0.0",
      concealed: rt.concealed === true,
    });
  }
  return exportDeclByRuntime;
}

/**
 * Publish the exports of an execution's committed results, inside its commit
 * transaction. Unlike a failure of one export, which never rolls back, a
 * successful result with a declared export and no output schema loader, or no
 * schema, fails the commit instead of dropping the export.
 */
export async function publishCommittedExports(
  sink: ExportSink,
  committedResults: readonly PublishableResult[],
  context: {
    readonly sessionId: string;
    readonly decls: ReadonlyMap<string, ExportDecl>;
    readonly loadOutputSchema?: (
      runtimeId: string,
    ) => Promise<Schema | undefined>;
    readonly mediaStore?: MediaOwnershipStore;
    /** The commit's session-clock time; the current time when absent. */
    readonly now?: string;
  },
): Promise<void> {
  const { sessionId, decls: exportDeclByRuntime } = context;
  const exportedResults = committedResults.filter(
    (result) =>
      result.status === "success" && exportDeclByRuntime.has(result.runtimeId),
  );
  if (exportedResults.length === 0) return;
  if (!context.loadOutputSchema) {
    throw new Error(
      "Cannot commit declared runtime exports without an output schema loader",
    );
  }
  const schemas = new Map<string, Readonly<Record<string, unknown>>>();
  for (const result of exportedResults) {
    const schema = await context.loadOutputSchema(result.runtimeId);
    if (!schema)
      throw new Error(
        `Missing output schema for runtime export ${result.runtimeId}`,
      );
    schemas.set(result.runtimeId, schema);
  }
  const mediaStore = context.mediaStore;
  await publishExecutionExports({
    sink,
    sessionId,
    results: committedResults,
    declFor: (runtimeId) => exportDeclByRuntime.get(runtimeId),
    loadOutputSchema: async (runtimeId) => schemas.get(runtimeId),
    committedAt: context.now ?? new Date().toISOString(),
    ...(mediaStore
      ? {
          canonicalize: (value) =>
            canonicalizeMediaRefs(value, { store: mediaStore, sessionId }),
        }
      : {}),
  });
}
