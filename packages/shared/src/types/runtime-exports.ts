/**
 * Runtime-export contract type for the runtime-scheduling redesign.
 *
 * `output.recordAs` publishes a successful runtime result as a session-scoped,
 * read-only, cross-plugin, versioned persistent export. Consumers read the
 * latest committed revision that was frozen at execution start (see
 * `getLatestRuntimeExport`'s `atOrBefore`), so a producer that publishes a new
 * revision mid-plan does not change what an already-running consumer observes.
 *
 * The record is immutable: a publication creates the next `revision`.
 *
 * Identity / idempotency key: `(sessionId, producerRuntimeId, recordAs,
 * revision)`. `revision` is a per-`(producerRuntimeId, recordAs)` counter that
 * increases monotonically from 1; a re-insert of an existing key is a no-op.
 * `producerPluginId`, `pluginVersion`, `schemaDigest` and `resultId` are
 * provenance metadata (which plugin/version produced it, the value's schema
 * digest, and the originating runtime-result id) and do not participate in the
 * key.
 */

import type { JsonValue } from "./runtime-scheduling.js";

export interface RuntimeExportRecord {
  readonly sessionId: string;
  readonly producerPluginId: string;
  readonly producerRuntimeId: string;
  readonly recordAs: string;
  readonly revision: number;
  readonly pluginVersion: string;
  readonly schemaDigest: string;
  readonly resultId: string;
  readonly value: JsonValue;
  readonly committedAt: string;
  /**
   * The producer runtime's `io.concealed` declaration frozen at publish time.
   * Written on every new publish; absent on rows and snapshots captured before
   * the field existed. Player-facing reads never infer it from the current
   * registry alone: only an explicit `false` can be shown.
   */
  readonly concealed?: boolean;
}
