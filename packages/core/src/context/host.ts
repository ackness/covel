/**
 * Builds the host agent's messages for caching:
 * - system: host rules + one tagged block per package (marked [world] when it
 *   has a start) holding always notes, states with rules, playbook summaries,
 *   and item/ability index. Identical every turn while the library is unchanged.
 * - history: recent stories as user/assistant pairs (up to 8 turns), older ones
 *   as their summaries.
 * - user: current values, must-happen lines, relevant searched material (max 6
 *   items), secret sentences to watch, private plan, and players' actions last.
 */
import { hostRules } from "../agents/prompts.js";
import type { CreateSearchFn, SearchDoc } from "../deps.js";
import type { Draft, GameState } from "../state/index.js";
import type {
  CharacterItem,
  Item,
  Library,
  ModelMessage,
  NoteItem,
  PackageInfo,
  PlaybookItem,
  PlayerAction,
  StateItem,
  TriggerItem,
} from "../types.js";
import {
  formatSpecSummary,
  formatValue,
  joinWithinBudget,
  neutralizeTags,
  truncateText,
  wrapPackageBlock,
} from "./wrap.js";

const RECENT_TURNS = 8;
const MAX_RELEVANT_ITEMS = 6;

const BUDGET = {
  pkgAlways: 4_000,
  pkgStates: 4_000,
  pkgPlaybooks: 2_000,
  pkgIndex: 4_000,
  systemTotal: 32_000,
  earlierSummaries: 3_000,
  historyTurn: 4_000,
  values: 4_000,
  tells: 2_000,
  material: 6_000,
  secretTriggers: 2_000,
  plan: 2_000,
  actions: 4_000,
} as const;

function itemTypeLabel(item: Item): string {
  return item.type === "other" ? item.typeName : item.type;
}

function secretTag(secret: boolean): string {
  return secret ? " [secret]" : "";
}

function formatStateLine(state: StateItem): string {
  const parts = [
    `${state.ref} (${neutralizeTags(state.name)})${secretTag(state.secret)}:`,
    formatSpecSummary(state.spec),
  ];
  if (state.each) parts.push(`each ${state.each}`);
  if (state.byCode) parts.push("by code only");
  if (state.rule) parts.push(`— ${neutralizeTags(state.rule)}`);
  return `- ${parts.join(" | ")}`;
}

function formatPackageSystemSection(
  pkg: PackageInfo,
  library: Library,
): string {
  const items = [...library.items.values()].filter(
    (item) => item.package === pkg.id,
  );
  const abilities = [...library.abilities.values()].filter(
    (ability) => ability.package === pkg.id,
  );

  const sections: string[] = [];
  if (pkg.description) {
    sections.push(neutralizeTags(pkg.description));
  }

  const alwaysNotes = items.filter(
    (item): item is NoteItem => item.type === "note" && item.always,
  );
  if (alwaysNotes.length > 0) {
    const lines = alwaysNotes.map(
      (note) =>
        `### ${neutralizeTags(note.name)} (${note.ref})${secretTag(note.secret)}\n${neutralizeTags(note.text)}`,
    );
    sections.push(
      `## Always\n${joinWithinBudget(lines, BUDGET.pkgAlways)}`,
    );
  }

  const states = items.filter(
    (item): item is StateItem => item.type === "state",
  );
  if (states.length > 0) {
    sections.push(
      `## States\n${joinWithinBudget(states.map(formatStateLine), BUDGET.pkgStates)}`,
    );
  }

  const playbooks = items.filter(
    (item): item is PlaybookItem => item.type === "playbook",
  );
  if (playbooks.length > 0) {
    const lines = playbooks.map(
      (pb) =>
        `- ${pb.ref} (${neutralizeTags(pb.name)})${secretTag(pb.secret)}: ${neutralizeTags(pb.summary)}`,
    );
    sections.push(
      `## Playbooks\n${joinWithinBudget(lines, BUDGET.pkgPlaybooks)}`,
    );
  }

  const indexLines: string[] = [];
  for (const item of items) {
    if (item.type === "note" && item.always) continue;
    if (item.type === "state" || item.type === "playbook") continue;
    if (item.type === "trigger" || item.type === "type") continue;
    indexLines.push(
      `- ${item.ref} [${itemTypeLabel(item)}]: ${neutralizeTags(item.name)}${secretTag(item.secret)}`,
    );
  }
  for (const ability of abilities) {
    const desc = truncateText(
      neutralizeTags(ability.description).replace(/\s+/g, " "),
      120,
      "...",
    );
    indexLines.push(`- ${ability.ref} [ability]: ${desc}`);
  }
  if (indexLines.length > 0) {
    sections.push(
      `## Index\n${joinWithinBudget(indexLines, BUDGET.pkgIndex)}`,
    );
  }

  const body =
    sections.length > 0 ? sections.join("\n\n") : "(no items)";
  return wrapPackageBlock(pkg.id, body, {
    isWorld: pkg.start !== undefined,
    name: `${pkg.name} (${pkg.id})`,
  });
}

/**
 * Pure system prompt for the host. Depends only on the immutable Library and
 * language, so it stays byte-for-byte identical across turns for prompt caching.
 */
export function buildHostSystemMessage(
  library: Library,
  language: string,
): string {
  const rules = hostRules(language);
  if (library.packages.length === 0) return rules;

  const packageBlocks = library.packages.map((pkg) =>
    formatPackageSystemSection(pkg, library),
  );
  const packagesBudget = Math.max(2_000, BUDGET.systemTotal - rules.length);
  const packagesText = joinWithinBudget(
    packageBlocks,
    packagesBudget,
    (n) => `... (${n} package blocks omitted; use look to find their items)`,
  );
  return `${rules}\n\n${packagesText}`;
}

function formatActionLines(
  actions: readonly PlayerAction[],
  draft: Draft,
): string {
  if (actions.length === 0) return "(no player action)";
  return actions
    .map((action) => {
      if (!action.character) return neutralizeTags(action.text);
      const item = draft.getItem(action.character);
      const label = item ? `${neutralizeTags(item.name)} (${item.ref})` : action.character;
      return `${label}: ${neutralizeTags(action.text)}`;
    })
    .join("\n");
}

function buildHistoryMessages(
  state: GameState,
  draft: Draft,
): ModelMessage[] {
  if (state.stories.length === 0) return [];

  const split = Math.max(0, state.stories.length - RECENT_TURNS);
  const older = state.stories.slice(0, split);
  const recent = state.stories.slice(split);

  let earlierBlock = "";
  if (older.length > 0) {
    const lastOlderTurn = older.at(-1)!.turn;
    const summaryLines: string[] = [];
    const coveredBySummary = new Set<number>();

    const sortedSummaries = [...state.summaries.entries()]
      .filter(([turn]) => turn <= lastOlderTurn)
      .sort(([a], [b]) => a - b);

    let prevCovered = 0;
    for (const [turn, summary] of sortedSummaries) {
      const start = prevCovered + 1;
      const label = start < turn ? `Turns ${start}-${turn}` : `Turn ${turn}`;
      summaryLines.push(`- ${label}: ${neutralizeTags(summary)}`);
      for (let t = start; t <= turn; t++) coveredBySummary.add(t);
      prevCovered = turn;
    }

    for (const story of older) {
      if (!coveredBySummary.has(story.turn)) {
        summaryLines.push(
          `- Turn ${story.turn}: ${truncateText(neutralizeTags(story.text), 200, "...")}`,
        );
      }
    }

    if (summaryLines.length > 0) {
      earlierBlock = `# Earlier turns\n${joinWithinBudget(summaryLines, BUDGET.earlierSummaries)}\n\n`;
    }
  }

  const messages: ModelMessage[] = [];
  for (let i = 0; i < recent.length; i++) {
    const story = recent[i]!;
    const userBody = truncateText(
      formatActionLines(story.actions, draft),
      BUDGET.historyTurn,
    );
    messages.push({
      role: "user",
      text: i === 0 && earlierBlock ? `${earlierBlock}${userBody}` : userBody,
    });
    messages.push({
      role: "assistant",
      text: truncateText(story.text, BUDGET.historyTurn),
      toolCalls: [],
    });
  }

  return messages;
}

function formatCurrentValues(draft: Draft): string {
  const all = draft.allItems();
  const states = all.filter((item): item is StateItem => item.type === "state");
  if (states.length === 0) return "";

  const characters = all.filter(
    (item): item is CharacterItem => item.type === "character",
  );
  const lines: string[] = [];

  for (const state of states) {
    const isSession = !draft.library.items.has(state.ref);
    const extraRule =
      isSession && state.rule
        ? ` | ${formatSpecSummary(state.spec)} — ${neutralizeTags(state.rule)}`
        : "";
    if (state.each === "character") {
      const charRefs = new Set<string>(characters.map((c) => c.ref));
      const stored = draft.eachValues.get(state.ref);
      if (stored) {
        for (const key of stored.keys()) charRefs.add(key);
      }
      if (charRefs.size === 0) {
        lines.push(
          `- ${state.ref} (${neutralizeTags(state.name)})${secretTag(state.secret)}: default ${formatValue(state.initial)}${extraRule}`,
        );
      } else {
        const entries = [...charRefs].map((charRef) => {
          const charItem = draft.getItem(charRef);
          const charLabel = charItem ? neutralizeTags(charItem.name) : charRef;
          return `${charLabel}: ${formatValue(draft.getWhole(state, charRef))}`;
        });
        lines.push(
          `- ${state.ref} (${neutralizeTags(state.name)})${secretTag(state.secret)}: ${entries.join(", ")}${extraRule}`,
        );
      }
    } else {
      lines.push(
        `- ${state.ref} (${neutralizeTags(state.name)})${secretTag(state.secret)}: ${formatValue(draft.getWhole(state))}${extraRule}`,
      );
    }
  }

  return `# Current values\n${joinWithinBudget(lines, BUDGET.values)}`;
}

function formatItemForMaterial(item: Item): string {
  const parts = [
    `### ${neutralizeTags(item.name)} (${item.ref}) [${itemTypeLabel(item)}]${secretTag(item.secret)}`,
  ];
  if (item.type === "playbook" && item.summary) {
    parts.push(`Summary: ${neutralizeTags(item.summary)}`);
  }
  if (item.text) parts.push(neutralizeTags(item.text));
  if (Object.keys(item.data).length > 0) {
    parts.push(`Data: ${formatValue(item.data)}`);
  }
  return parts.join("\n");
}

function formatMaterialByPackage(
  items: readonly Item[],
  library: Library,
): string {
  if (items.length === 0) return "";
  const worldPkgs = new Set(
    library.packages.filter((p) => p.start !== undefined).map((p) => p.id),
  );
  const byPkg = new Map<string, Item[]>();
  for (const item of items) {
    let list = byPkg.get(item.package);
    if (!list) {
      list = [];
      byPkg.set(item.package, list);
    }
    list.push(item);
  }
  const blocks: string[] = [];
  for (const [pkgId, pkgItems] of byPkg) {
    const pkgInfo = library.packages.find((p) => p.id === pkgId);
    const body = pkgItems.map(formatItemForMaterial).join("\n\n");
    blocks.push(
      wrapPackageBlock(pkgId, body, {
        isWorld: worldPkgs.has(pkgId),
        ...(pkgInfo ? { name: pkgInfo.name } : {}),
      }),
    );
  }
  return `# Relevant material\n${joinWithinBudget(blocks, BUDGET.material)}`;
}

export function getWatchableSecretTriggers(draft: Draft): TriggerItem[] {
  return draft.allItems().filter((item): item is TriggerItem => {
    if (item.type !== "trigger" || !item.secret) return false;
    if (typeof item.when !== "string") return false;
    const status = draft.triggerStatus(item.ref);
    return !(item.once && status.firedEver);
  });
}

export interface HostMessagesOptions {
  readonly library: Library;
  readonly state: GameState;
  readonly draft: Draft;
  readonly language: string;
  readonly actions: readonly PlayerAction[];
  readonly createSearch: CreateSearchFn;
  readonly opening?: {
    readonly startItem: Item;
    readonly playerLine?: string;
  };
}

export function buildHostMessages(
  options: HostMessagesOptions,
): readonly ModelMessage[] {
  const { library, state, draft, language, actions, createSearch, opening } =
    options;

  const messages: ModelMessage[] = [
    { role: "system", text: buildHostSystemMessage(library, language) },
    ...buildHistoryMessages(state, draft),
  ];

  const turnSections: string[] = [];

  // 1. Current values
  const valuesSection = formatCurrentValues(draft);
  if (valuesSection) turnSections.push(valuesSection);

  // 2. Must-happen lines
  if (state.pendingTells.length > 0) {
    const tellLines = state.pendingTells.map(
      (tell) => `- ${neutralizeTags(tell.text)}`,
    );
    turnSections.push(
      `# Must happen\n${joinWithinBudget(tellLines, BUDGET.tells)}`,
    );
  }

  // 3. Relevant material (opening item + searched material, at most 6 items)
  const selectedItems: Item[] = [];
  const selectedRefs = new Set<string>();
  if (opening) {
    selectedItems.push(opening.startItem);
    selectedRefs.add(opening.startItem.ref);
  }

  const lastStoryText = state.stories.at(-1)?.text ?? "";
  const query = [
    ...actions.map((a) => a.text),
    opening?.playerLine ?? "",
    opening?.startItem.text ?? "",
    lastStoryText,
  ]
    .join(" ")
    .trim();

  if (query && selectedItems.length < MAX_RELEVANT_ITEMS) {
    const searchable = draft.allItems().filter((item) => {
      if (selectedRefs.has(item.ref)) return false;
      if (item.type === "note" && item.always) return false;
      if (item.type === "trigger" || item.type === "type" || item.type === "view")
        return false;
      return true;
    });
    const docs: SearchDoc[] = searchable.map((item) => ({
      ref: item.ref,
      title: item.name,
      text: [
        item.text,
        item.type === "state" && item.rule ? item.rule : "",
        item.type === "playbook" ? item.summary : "",
      ]
        .filter(Boolean)
        .join("\n"),
      keys: item.keys,
    }));
    const search = createSearch(docs);
    const hits = search(query, MAX_RELEVANT_ITEMS - selectedItems.length);
    for (const hit of hits) {
      const item = draft.getItem(hit.ref);
      if (item && !selectedRefs.has(item.ref)) {
        selectedItems.push(item);
        selectedRefs.add(item.ref);
      }
    }
  }

  const materialSection = formatMaterialByPackage(selectedItems, library);
  if (materialSection) turnSections.push(materialSection);

  // 4. Secret sentences to watch
  const secretTriggers = getWatchableSecretTriggers(draft);
  if (secretTriggers.length > 0) {
    const lines = secretTriggers.map(
      (t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`,
    );
    turnSections.push(
      `# Secret sentences to watch\n${joinWithinBudget(lines, BUDGET.secretTriggers)}`,
    );
  }

  // 5. Private plan
  if (draft.plan && draft.plan.trim()) {
    turnSections.push(
      `# Your plan\n${truncateText(draft.plan, BUDGET.plan)}`,
    );
  }

  // 6. Players' actions (always last)
  if (opening) {
    const openingLines = ["Begin the story using the opening material above."];
    if (opening.playerLine) openingLines.push(opening.playerLine);
    turnSections.push(
      `# Opening\n${truncateText(openingLines.join("\n"), BUDGET.actions)}`,
    );
  } else {
    turnSections.push(
      `# Players' actions\n${truncateText(formatActionLines(actions, draft), BUDGET.actions)}`,
    );
  }

  messages.push({ role: "user", text: turnSections.join("\n\n") });
  return messages;
}
