/**
 * Backend-agnostic canonical row→record mappers for the world domain.
 */

import type {
  WorldRecord,
  WorldRevisionRecord,
  SessionWorldBindingRecord,
} from "../../types.js";
import type { JsonReader } from "./json-reader.js";

export interface WorldRow {
  id: string;
  currentRevisionId: string | null;
  name: string;
  description: string;
  lore: string | null;
  tags: unknown;
  locale: string | null;
  metadata: unknown;
  createdAt: string;
  updatedAt: string | null;
}

export function toWorldRecord(row: WorldRow, json: JsonReader): WorldRecord {
  const metadata = json.read(row.metadata) as
    Record<string, unknown> | undefined;
  return {
    id: row.id,
    currentRevisionId: row.currentRevisionId ?? undefined,
    name: row.name,
    description: row.description,
    lore: row.lore ?? undefined,
    tags: json.read(row.tags) as string[] | undefined,
    locale: row.locale ?? undefined,
    metadata,
    dimensions: metadata?.dimensions as WorldRecord["dimensions"],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? undefined,
  };
}

type RevisionJsonColumn =
  | "manifest"
  | "availableLocales"
  | "publicContent"
  | "narratorContent"
  | "hiddenContent";
export type WorldRevisionRow = Omit<WorldRevisionRecord, RevisionJsonColumn> &
  Record<RevisionJsonColumn, unknown>;

export function toWorldRevisionRecord(
  row: WorldRevisionRow,
  json: JsonReader,
): WorldRevisionRecord {
  return {
    ...row,
    manifest: json.readRequired(
      row.manifest,
    ) as WorldRevisionRecord["manifest"],
    availableLocales: json.readRequired(row.availableLocales) as string[],
    publicContent: json.readRequired(
      row.publicContent,
    ) as WorldRevisionRecord["publicContent"],
    narratorContent: json.readRequired(
      row.narratorContent,
    ) as WorldRevisionRecord["narratorContent"],
    hiddenContent: json.readRequired(
      row.hiddenContent,
    ) as WorldRevisionRecord["hiddenContent"],
  };
}
export type WorldBindingRow = Omit<
  SessionWorldBindingRecord,
  "receiverBindings" | "dimensionProviderPluginId" | "loreOverride"
> & {
  receiverBindings: unknown;
  dimensionProviderPluginId: string | null;
  loreOverride: string | null;
};
export function toSessionWorldBinding(
  row: WorldBindingRow,
  json: JsonReader,
): SessionWorldBindingRecord {
  return {
    ...row,
    receiverBindings: json.readRequired(
      row.receiverBindings,
    ) as SessionWorldBindingRecord["receiverBindings"],
    dimensionProviderPluginId: row.dimensionProviderPluginId ?? undefined,
    loreOverride: row.loreOverride ?? undefined,
  };
}
