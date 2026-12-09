import { formatDice, parseDice } from "@covel/plugin-handlers-utils/dice";

const DEFAULT_NOTATION = "1d20";

/**
 * Parse bounded dice notation (`NdM`, keep highest or lowest, a bonus)
 * without performing any random work.
 *
 * @param {unknown} input
 */
export function parseDiceNotation(input) {
  const notation =
    input === undefined || input === null || input === ""
      ? DEFAULT_NOTATION
      : typeof input === "string"
        ? input.trim()
        : "";
  const parsed = parseDice(notation);
  return parsed.ok
    ? { ok: true, notation: formatDice(parsed.spec), spec: parsed.spec }
    : parsed;
}
