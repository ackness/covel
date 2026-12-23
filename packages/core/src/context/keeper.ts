/** Builds keeper messages from a restricted public library view (no secrets, no reasons). */
import { keeperRules, keeperSummaryRules } from "../agents/prompts.js";
import {
  cmpRef,
  isAutoActor,
  type Draft,
  type StoryTurn,
} from "../state/index.js";
import {
  NONE,
  PLAYER,
  type AppliedChange,
  type CharacterItem,
  type Give,
  type Library,
  type ModelMessage,
  type PlaceItem,
  type StateItem,
} from "../types.js";
import {
  buildHoldingLines,
  buildLocationLines,
  countedSection,
  fitStoryBlock,
  formatSpecSummary,
  formatStateValues,
  formatValue,
  neutralizeTags,
  oneLine,
  section,
  STATES_BUDGET,
} from "./wrap.js";

export function buildKeeperMessages(
  keeperLib: Library,
  draft: Draft,
  story: StoryTurn,
  opts?: { readonly summaryOnly?: boolean },
): {
  readonly messages: readonly ModelMessage[];
  /** States that did not fit, so nobody can record changes of them. */
  readonly unseenStates: number;
} {
  const world = draft.library.packages.find((p) => p.kind === "world");
  const worldBlock =
    world &&
    `# World\n${[world.name, world.description]
      .filter(Boolean)
      .map((t) => neutralizeTags(t!))
      .join(": ")}`;
  const storyBlock = `# Story (turn ${story.turn})\n${fitStoryBlock(story.turn, story.text, 6_000, "... (truncated)")}`;

  if (opts?.summaryOnly) {
    const parts = [worldBlock, storyBlock].filter((p): p is string =>
      Boolean(p),
    );
    return {
      messages: [
        { role: "system", text: keeperSummaryRules() },
        { role: "user", text: parts.join("\n\n") },
      ],
      unseenStates: 0,
    };
  }

  const { state } = draft;
  const items = [...keeperLib.items.values()];
  const chars = items.filter((i): i is CharacterItem => i.type === "character");
  const places = items
    .filter((i): i is PlaceItem => i.type === "place")
    .sort((a, b) => cmpRef(a.ref, b.ref));
  const hasThings = items.some((i) => i.type === "thing");
  const hasPlaces = places.length > 0;
  const players = new Set(state.players);
  // The list may be cut, so those the keeper needs most come first.
  const rank = (ch: CharacterItem) =>
    players.has(ch.ref) ? 0 : story.text.includes(ch.name) ? 1 : 2;
  const known = [...chars].sort((a, b) => rank(a) - rank(b));
  const states = items.filter((i): i is StateItem => i.type === "state");
  const omit = (label: string) => (n: number) =>
    `... (${n} more ${label} omitted)`;

  const recorded = states
    .filter((st) => (state.createdIn.get(st.ref) ?? 0) >= story.turn)
    .map((st) => `- Turn ${state.createdIn.get(st.ref)}: ${st.ref} is new`);
  const visibleEnd = (ref: string) =>
    ref === PLAYER || ref === NONE || keeperLib.items.has(ref);

  const pushChange = (t: number, c: AppliedChange) => {
    if (!keeperLib.items.has(c.state)) return;
    if (c.key && !keeperLib.items.has(c.key)) return;
    const target =
      c.state +
      (c.key ? `[${c.key}]` : "") +
      c.path.map((p) => `.${p}`).join("");
    recorded.push(
      `- Turn ${t}: ${target} ${formatValue(c.before)} -> ${formatValue(c.after)}`,
    );
  };
  const pushGives = (t: number, gives: readonly Give[]) => {
    for (const g of gives) {
      if (
        !keeperLib.items.has(g.thing) ||
        !visibleEnd(g.from) ||
        !visibleEnd(g.to)
      )
        continue;
      recorded.push(
        `- Turn ${t}: give ${g.thing} x${g.count} (${g.from} -> ${g.to})`,
      );
    }
  };

  const prevTurn = story.turn - 1;
  if (prevTurn >= 1) {
    for (const { by, change, late } of state.changesByTurn.get(prevTurn) ?? [])
      if (isAutoActor(by) && late) pushChange(prevTurn, change);
    for (const { by, gives, late } of state.givesByTurn.get(prevTurn) ?? [])
      if (isAutoActor(by) && late) pushGives(prevTurn, gives);
  }

  const turns = [
    ...new Set([
      ...state.changesByTurn.keys(),
      ...state.givesByTurn.keys(),
      ...state.movesByTurn.keys(),
    ]),
  ]
    .filter((k) => k >= story.turn)
    .sort((a, b) => a - b);

  for (const t of turns) {
    for (const { by, change } of state.changesByTurn.get(t) ?? [])
      if (by.kind !== "keeper") pushChange(t, change);
    for (const { by, gives } of state.givesByTurn.get(t) ?? [])
      if (by.kind !== "keeper") pushGives(t, gives);
    for (const { by, who, to } of state.movesByTurn.get(t) ?? []) {
      if (by.kind === "keeper") continue;
      if (who !== PLAYER && !keeperLib.items.has(who)) continue;
      if (to !== NONE && !keeperLib.items.has(to)) continue;
      recorded.push(`- Turn ${t}: move ${who} -> ${to}`);
    }
  }

  const stateBlock = countedSection(
    "# States",
    states.map((st) => {
      const meta = `${formatSpecSummary(st.spec)}${st.each ? ", each character" : ""}`;
      const rule = st.rule ? ` — ${neutralizeTags(st.rule)}` : "";
      return `- ${st.ref} (${oneLine(st.name)}) [${meta}]: ${formatStateValues(st, draft, chars)}${rule}`;
    }),
    STATES_BUDGET,
    omit("states"),
  );

  const locationLines = buildLocationLines(keeperLib, draft.library, state, {
    showSecret: false,
    storyText: story.text,
  });
  const holdingLines = buildHoldingLines(keeperLib, draft.library, state, {
    showTags: false,
  });

  const parts = [
    worldBlock,
    stateBlock.text,
    section(
      "# Places",
      places.map((p) => `- ${p.ref} (${oneLine(p.name)})`),
      2_000,
      omit("places"),
    ),
    section("# Where everyone is", locationLines, 2_000, omit("characters")),
    section("# Who has what", holdingLines, 3_000, omit("holders")),
    section(
      "# Known characters",
      known.map((ch) => {
        const tag = players.has(ch.ref) ? " [player]" : "";
        const blurb = ch.text ? `: ${oneLine(ch.text, 120)}` : "";
        return `- ${ch.ref} (${oneLine(ch.name)})${tag}${blurb}`;
      }),
      3_000,
      omit("characters"),
    ),
    section("# Already recorded", recorded, 2_000, omit("entries")),
    storyBlock,
  ].filter((p): p is string => Boolean(p));

  return {
    messages: [
      { role: "system", text: keeperRules({ hasThings, hasPlaces }) },
      { role: "user", text: parts.join("\n\n") },
    ],
    unseenStates: states.length - stateBlock.count,
  };
}
