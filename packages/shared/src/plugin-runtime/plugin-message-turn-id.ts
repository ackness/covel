import { isRecord } from "../utils/is-record.js";

/** A plugin message can bind its row to a turn or use the row key as its turn ID. */
export function extractPluginMessageTurnId(
  key: string,
  value: unknown,
): string {
  if (!isRecord(value)) return key;
  return (
    (typeof value.__turnId === "string" && value.__turnId) ||
    (typeof value.turnId === "string" && value.turnId) ||
    key
  );
}
