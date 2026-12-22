/** Builds keeper messages from a restricted public library view (no secrets, no reasons). */
import { KEEPER_RULES } from "../agents/prompts.js";
import {
  packageOf,
  type Draft,
  type GameState,
  type StoryTurn,
} from "../state/index.js";
import type {
  CharacterItem,
  Library,
  ModelMessage,
  StateItem,
  TriggerItem,
} from "../types.js";
import {
  capName,
  countedSection,
  fitStoryBlock,
  formatSpecSummary,
  formatStateValues,
  formatValue,
  neutralizeTags,
  renderTriggerSection,
  section,
  STATES_BUDGET,
  truncateText,
} from "./wrap.js";

export function buildKeeperMessages(
  keeperLib: Library,
  state: GameState,
  draft: Draft,
  story: StoryTurn,
  publicTriggers: readonly TriggerItem[],
): {
  readonly messages: readonly ModelMessage[];
  readonly watched: readonly TriggerItem[];
  /** States that did not fit, so nobody can record changes of them. */
  readonly unseenStates: number;
} {
  const items = [...keeperLib.items.values()];
  const chars = items.filter((i): i is CharacterItem => i.type === "character");
  const players = new Set(state.players);
  // The list may be cut, so those the keeper needs most come first.
  const rank = (ch: CharacterItem) =>
    players.has(ch.ref) ? 0 : story.text.includes(ch.name) ? 1 : 2;
  const known = [...chars].sort((a, b) => rank(a) - rank(b));
  const states = items.filter((i): i is StateItem => i.type === "state");
  const omit = (label: string) => (n: number) =>
    `... (${n} more ${label} omitted)`;

  const { start, packages } = draft.library;
  const world = packages.find((p) => start && p.id === packageOf(start));

  const recorded = states
    .filter((st) => (state.createdIn.get(st.ref) ?? 0) >= story.turn)
    .map((st) => `- Turn ${state.createdIn.get(st.ref)}: ${st.ref} is new`);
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

  const triggerBlock = renderTriggerSection(
    "# Did this happen?",
    publicTriggers,
    2_000,
    omit("items"),
  );

  const stateBlock = countedSection(
    "# States",
    states.map((st) => {
      const meta = `${formatSpecSummary(st.spec)}${st.each ? ", each character" : ""}`;
      const rule = st.rule
        ? ` — ${truncateText(neutralizeTags(st.rule), 400, "...")}`
        : "";
      return `- ${st.ref} (${capName(st.name)}) [${meta}]: ${formatStateValues(st, draft, chars)}${rule}`;
    }),
    STATES_BUDGET,
    omit("states"),
  );

  const parts = [
    world &&
      `# World\n${[world.name, world.description]
        .filter(Boolean)
        .map((t) => neutralizeTags(t!))
        .join(": ")}`,
    stateBlock.text,
    section(
      "# Known characters",
      known.map((ch) => {
        const tag = players.has(ch.ref) ? " [player]" : "";
        const blurb = ch.text
          ? `: ${truncateText(neutralizeTags(ch.text).replace(/\s+/g, " "), 120, "...")}`
          : "";
        return `- ${ch.ref} (${capName(ch.name)})${tag}${blurb}`;
      }),
      3_000,
      omit("characters"),
    ),
    section("# Already recorded", recorded, 2_000, omit("entries")),
    triggerBlock.text,
    `# Story (turn ${story.turn})\n${fitStoryBlock(story.turn, story.text, 6_000, "... (truncated)")}`,
  ].filter((p): p is string => Boolean(p));

  return {
    messages: [
      { role: "system", text: KEEPER_RULES },
      { role: "user", text: parts.join("\n\n") },
    ],
    watched: triggerBlock.watched,
    unseenStates: states.length - stateBlock.count,
  };
}
