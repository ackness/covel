/**
 * Builds the keeper agent's messages for ONE uncovered story at a time.
 * Never includes secret items, secret states, their names, secret characters,
 * secret triggers, tells, the plan, or change reasons.
 */
import { KEEPER_RULES } from "../agents/prompts.js";
import type { Draft, GameState, StoryTurn } from "../state/index.js";
import type {
  CharacterItem,
  ModelMessage,
  StateItem,
  TriggerItem,
} from "../types.js";
import {
  formatSpecSummary,
  formatValue,
  joinWithinBudget,
  neutralizeTags,
  truncateText,
  wrapStoryBlock,
} from "./wrap.js";

const BUDGET = {
  states: 4_000,
  characters: 3_000,
  recorded: 2_000,
  triggers: 2_000,
  story: 6_000,
} as const;

export function getWatchablePublicTriggers(draft: Draft): TriggerItem[] {
  return draft
    .allItems()
    .filter((item): item is TriggerItem => {
      if (item.type !== "trigger" || item.secret) return false;
      if (typeof item.when !== "string") return false;
      const status = draft.triggerStatus(item.ref);
      return !(item.once && status.firedEver);
    })
    .sort((a, b) => a.ref.localeCompare(b.ref));
}

export function buildKeeperMessages(
  state: GameState,
  draft: Draft,
  story: StoryTurn,
  publicTriggers: readonly TriggerItem[],
): readonly ModelMessage[] {
  const all = draft.allItems();
  const publicChars = all.filter(
    (item): item is CharacterItem => item.type === "character" && !item.secret,
  );
  const secretRefs = new Set(
    all.filter((item) => item.secret).map((item) => item.ref),
  );

  const sections: string[] = [];

  // 1. Editable states (non-secret, not byCode) with values and rules
  const editableStates = all.filter(
    (item): item is StateItem =>
      item.type === "state" && !item.secret && !item.byCode,
  );
  if (editableStates.length > 0) {
    const lines = editableStates.map((st) => {
      const rulePart = st.rule ? ` — ${neutralizeTags(st.rule)}` : "";
      if (st.each === "character") {
        const vals = publicChars.map(
          (c) =>
            `${neutralizeTags(c.name)} (${c.ref}): ${formatValue(draft.getWhole(st, c.ref))}`,
        );
        const valText =
          vals.length > 0
            ? vals.join(", ")
            : `default ${formatValue(st.initial)}`;
        return `- ${st.ref} (${neutralizeTags(st.name)}) [${formatSpecSummary(st.spec)}, each character]: ${valText}${rulePart}`;
      }
      return `- ${st.ref} (${neutralizeTags(st.name)}) [${formatSpecSummary(st.spec)}]: ${formatValue(draft.getWhole(st))}${rulePart}`;
    });
    sections.push(
      `# States\n${joinWithinBudget(lines, BUDGET.states, (n) => `... (${n} more states omitted)`)}`,
    );
  }

  // 2. Known non-secret characters
  if (publicChars.length > 0) {
    const lines = publicChars.map((ch) => {
      const blurb = ch.text
        ? `: ${truncateText(neutralizeTags(ch.text).replace(/\s+/g, " "), 120, "...")}`
        : "";
      return `- ${ch.ref} (${neutralizeTags(ch.name)})${blurb}`;
    });
    sections.push(
      `# Known characters\n${joinWithinBudget(lines, BUDGET.characters, (n) => `... (${n} more characters omitted)`)}`,
    );
  }

  // 3. Done changes from this story's turn or later (excluding secrets, and WITHOUT reasons)
  const recordedLines: string[] = [];
  const relevantTurns = [...state.changesByTurn.keys()]
    .filter((t) => t >= story.turn)
    .sort((a, b) => a - b);
  for (const t of relevantTurns) {
    for (const rec of state.changesByTurn.get(t) ?? []) {
      if (rec.by.kind === "keeper") continue;
      if (secretRefs.has(rec.change.state)) continue;
      if (rec.change.key && secretRefs.has(rec.change.key)) continue;
      const target = [
        rec.change.state,
        rec.change.key ? `[${rec.change.key}]` : "",
        ...rec.change.path.map((p) => `.${p}`),
      ].join("");
      recordedLines.push(
        `- Turn ${t}: ${target} ${formatValue(rec.change.before)} -> ${formatValue(rec.change.after)}`,
      );
    }
  }
  if (recordedLines.length > 0) {
    sections.push(
      `# Already recorded\n${joinWithinBudget(recordedLines, BUDGET.recorded, (n) => `... (${n} more entries omitted)`)}`,
    );
  }

  // 4. Non-secret sentence triggers ("Did this happen?")
  if (publicTriggers.length > 0) {
    const lines = publicTriggers.map(
      (t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`,
    );
    sections.push(
      `# Did this happen?\n${joinWithinBudget(lines, BUDGET.triggers, (n) => `... (${n} more items omitted)`)}`,
    );
  }

  // 5. The single story to record
  sections.push(
    `# Story (turn ${story.turn})\n${wrapStoryBlock(
      story.turn,
      truncateText(story.text, BUDGET.story, "... (truncated)"),
    )}`,
  );

  return [
    { role: "system", text: KEEPER_RULES },
    { role: "user", text: sections.join("\n\n") },
  ];
}
