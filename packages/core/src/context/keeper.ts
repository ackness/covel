/**
 * Builds the keeper agent's messages. Never includes secret items, secret
 * states, their names, secret characters, secret triggers, tells, or the plan.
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

const MAX_UNKEPT_STORIES = 3;

const BUDGET = {
  states: 4_000,
  characters: 3_000,
  recorded: 2_000,
  triggers: 2_000,
  storyEach: 6_000,
} as const;

export function getWatchablePublicTriggers(draft: Draft): TriggerItem[] {
  return draft.allItems().filter((item): item is TriggerItem => {
    if (item.type !== "trigger" || item.secret) return false;
    if (typeof item.when !== "string") return false;
    const status = draft.triggerStatus(item.ref);
    return !(item.once && status.firedEver);
  });
}

export function getUncoveredStories(state: GameState): StoryTurn[] {
  if (state.unkeptTurns.length === 0) return [];
  const turnSet = new Set(state.unkeptTurns.slice(-MAX_UNKEPT_STORIES));
  return state.stories.filter((story) => turnSet.has(story.turn));
}

export function buildKeeperMessages(
  state: GameState,
  draft: Draft,
): readonly ModelMessage[] {
  const stories = getUncoveredStories(state);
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

  // 3. Already recorded changes in covered turns (excluding anything touching secrets)
  const recordedLines: string[] = [];
  for (const story of stories) {
    const turnChanges = state.changesByTurn.get(story.turn) ?? [];
    for (const rec of turnChanges) {
      if (secretRefs.has(rec.change.state)) continue;
      if (rec.change.key && secretRefs.has(rec.change.key)) continue;
      const target = [
        rec.change.state,
        rec.change.key ? `[${rec.change.key}]` : "",
        ...rec.change.path.map((p) => `.${p}`),
      ].join("");
      recordedLines.push(
        `- Turn ${story.turn} (${rec.by.kind}): ${target} ${formatValue(rec.change.before)} -> ${formatValue(rec.change.after)} (${neutralizeTags(rec.change.why)})`,
      );
    }
  }
  if (recordedLines.length > 0) {
    sections.push(
      `# Already recorded\n${joinWithinBudget(recordedLines, BUDGET.recorded, (n) => `... (${n} more entries omitted)`)}`,
    );
  }

  // 4. Non-secret sentence triggers ("Did this happen?")
  const publicTriggers = getWatchablePublicTriggers(draft);
  if (publicTriggers.length > 0) {
    const lines = publicTriggers.map(
      (t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`,
    );
    sections.push(
      `# Did this happen?\n${joinWithinBudget(lines, BUDGET.triggers, (n) => `... (${n} more items omitted)`)}`,
    );
  }

  // 5. Stories to record
  const storyBlocks = stories.map((story) =>
    wrapStoryBlock(
      story.turn,
      truncateText(story.text, BUDGET.storyEach, "... (truncated)"),
    ),
  );
  sections.push(`# Stories\n${storyBlocks.join("\n\n")}`);

  return [
    { role: "system", text: KEEPER_RULES },
    { role: "user", text: sections.join("\n\n") },
  ];
}
