/**
 * Backend-agnostic canonical row→record mapper for runtime exports.
 *
 * Column names already match the camelCase record fields. `value` is the only
 * JSON column: a required `JsonValue` stored in a nullable column, read through
 * the injected {@link JsonReader}'s `readRequired` (PG `null` / SQLite `"null"`
 * → `null`), matching `plugin_data.value`. `concealed` is the 0/1 publish-time
 * `io.concealed` marker: SQL NULL means the row was written before the marker
 * existed (or was restored from a pre-marker snapshot) and surfaces as an
 * absent optional field, never as a guess either way.
 */

import type { RuntimeExportRecord } from "../../types.js";
import type { JsonReader } from "./json-reader.js";

export interface RuntimeExportRow {
  sessionId: string;
  producerPluginId: string;
  producerRuntimeId: string;
  recordAs: string;
  revision: number;
  pluginVersion: string;
  schemaDigest: string;
  resultId: string;
  value: unknown;
  committedAt: string;
  concealed: number | null;
}

export function toRuntimeExportRecord(
  row: RuntimeExportRow,
  json: JsonReader,
): RuntimeExportRecord {
  return {
    sessionId: row.sessionId,
    producerPluginId: row.producerPluginId,
    producerRuntimeId: row.producerRuntimeId,
    recordAs: row.recordAs,
    revision: row.revision,
    pluginVersion: row.pluginVersion,
    schemaDigest: row.schemaDigest,
    resultId: row.resultId,
    value: json.readRequired(row.value) as RuntimeExportRecord["value"],
    committedAt: row.committedAt,
    ...(row.concealed === 0 || row.concealed === 1
      ? { concealed: row.concealed === 1 }
      : {}),
  };
}
