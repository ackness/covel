/** Builds keeper messages for ONE story, strictly excluding secrets and change reasons. */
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
  formatStateValues,
  formatValue,
  joinWithinBudget,
  neutralizeTags,
  truncateText,
  wrapStoryBlock,
} from "./wrap.js";

export function buildKeeperMessages(
  state: GameState,
  draft: Draft,
  story: StoryTurn,
  publicTriggers: readonly TriggerItem[],
): readonly ModelMessage[] {
  const all = draft.allItems();
  const publicChars = all.filter(
    (i): i is CharacterItem => i.type === "character" && !i.secret,
  );
  const secretRefs = new Set(all.filter((i) => i.secret).map((i) => i.ref));
  const sections: string[] = [];

  const editable = all.filter(
    (i): i is StateItem => i.type === "state" && !i.secret && !i.byCode,
  );
  if (editable.length > 0) {
    const lines = editable.map((st) => {
      const meta = `${formatSpecSummary(st.spec)}${st.each ? ", each character" : ""}`;
      const rule = st.rule ? ` — ${neutralizeTags(st.rule)}` : "";
      return `- ${st.ref} (${neutralizeTags(st.name)}) [${meta}]: ${formatStateValues(st, draft, publicChars)}${rule}`;
    });
    sections.push(
      `# States\n${joinWithinBudget(lines, 4_000, (n) => `... (${n} more states omitted)`)}`,
    );
  }

  if (publicChars.length > 0) {
    const lines = publicChars.map((ch) => {
      const blurb = ch.text
        ? `: ${truncateText(neutralizeTags(ch.text).replace(/\s+/g, " "), 120, "...")}`
        : "";
      return `- ${ch.ref} (${neutralizeTags(ch.name)})${blurb}`;
    });
    sections.push(
      `# Known characters\n${joinWithinBudget(lines, 3_000, (n) => `... (${n} more characters omitted)`)}`,
    );
  }

  const recorded: string[] = [];
  for (const t of [...state.changesByTurn.keys()]
    .filter((k) => k >= story.turn)
    .sort((a, b) => a - b)) {
    for (const rec of state.changesByTurn.get(t) ?? []) {
      if (rec.by.kind === "keeper" || secretRefs.has(rec.change.state))
        continue;
      if (rec.change.key && secretRefs.has(rec.change.key)) continue;
      const target =
        rec.change.state +
        (rec.change.key ? `[${rec.change.key}]` : "") +
        rec.change.path.map((p) => `.${p}`).join("");
      recorded.push(
        `- Turn ${t}: ${target} ${formatValue(rec.change.before)} -> ${formatValue(rec.change.after)}`,
      );
    }
  }
  if (recorded.length > 0) {
    sections.push(
      `# Already recorded\n${joinWithinBudget(recorded, 2_000, (n) => `... (${n} more entries omitted)`)}`,
    );
  }

  if (publicTriggers.length > 0) {
    sections.push(
      `# Did this happen?\n${joinWithinBudget(
        publicTriggers.map(
          (t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`,
        ),
        2_000,
        (n) => `... (${n} more items omitted)`,
      )}`,
    );
  }

  sections.push(
    `# Story (turn ${story.turn})\n${wrapStoryBlock(
      story.turn,
      truncateText(story.text, 6_000, "... (truncated)"),
    )}`,
  );

  return [
    { role: "system", text: KEEPER_RULES },
    { role: "user", text: sections.join("\n\n") },
  ];
}
