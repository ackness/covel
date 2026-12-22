/** Builds keeper messages from a restricted public library view (no secrets, no reasons). */
import { KEEPER_RULES } from "../agents/prompts.js";
import type { Draft, GameState, StoryTurn } from "../state/index.js";
import type {
  CharacterItem,
  Library,
  ModelMessage,
  StateItem,
  TriggerItem,
} from "../types.js";
import {
  formatSpecSummary,
  formatStateValues,
  formatValue,
  neutralizeTags,
  section,
  truncateText,
  wrapStoryBlock,
} from "./wrap.js";

export function buildKeeperMessages(
  keeperLib: Library,
  state: GameState,
  draft: Draft,
  story: StoryTurn,
  publicTriggers: readonly TriggerItem[],
): readonly ModelMessage[] {
  const items = [...keeperLib.items.values()];
  const chars = items.filter((i): i is CharacterItem => i.type === "character");
  const players = new Set(state.players);
  const states = items.filter((i): i is StateItem => i.type === "state");
  const omit = (label: string) => (n: number) =>
    `... (${n} more ${label} omitted)`;

  const recorded: string[] = [];
  for (const t of [...state.changesByTurn.keys()]
    .filter((k) => k >= story.turn)
    .sort((a, b) => a - b)) {
    for (const { by, change: c } of state.changesByTurn.get(t) ?? []) {
      if (by.kind === "keeper" || !keeperLib.items.has(c.state)) continue;
      if (c.key && !keeperLib.items.has(c.key)) continue;
      const target =
        c.state +
        (c.key ? `[${c.key}]` : "") +
        c.path.map((p) => `.${p}`).join("");
      recorded.push(
        `- Turn ${t}: ${target} ${formatValue(c.before)} -> ${formatValue(c.after)}`,
      );
    }
  }

  const parts = [
    section(
      "# States",
      states.map((st) => {
        const meta = `${formatSpecSummary(st.spec)}${st.each ? ", each character" : ""}`;
        const rule = st.rule ? ` — ${neutralizeTags(st.rule)}` : "";
        return `- ${st.ref} (${neutralizeTags(st.name)}) [${meta}]: ${formatStateValues(st, draft, chars)}${rule}`;
      }),
      4_000,
      omit("states"),
    ),
    section(
      "# Known characters",
      chars.map((ch) => {
        const tag = players.has(ch.ref) ? " [player]" : "";
        const blurb = ch.text
          ? `: ${truncateText(neutralizeTags(ch.text).replace(/\s+/g, " "), 120, "...")}`
          : "";
        return `- ${ch.ref} (${neutralizeTags(ch.name)})${tag}${blurb}`;
      }),
      3_000,
      omit("characters"),
    ),
    section("# Already recorded", recorded, 2_000, omit("entries")),
    section(
      "# Did this happen?",
      publicTriggers.map(
        (t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`,
      ),
      2_000,
      omit("items"),
    ),
    `# Story (turn ${story.turn})\n${wrapStoryBlock(story.turn, truncateText(story.text, 6_000, "... (truncated)"))}`,
  ].filter((p): p is string => Boolean(p));

  return [
    { role: "system", text: KEEPER_RULES },
    { role: "user", text: parts.join("\n\n") },
  ];
}
