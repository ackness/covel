/**
 * Builds the host agent's messages for caching:
 * - system: host rules + one tagged block per package (marked [world] when it
 *   owns library.start) with always notes, states + rules, playbook summaries,
 *   and item/ability index. Identical every turn while the library is unchanged.
 * - history: up to 8 recent stories as user/assistant pairs, older ones as summaries.
 * - user: current values, must-happen lines, searched material (at most 6 items),
 *   secret sentences to watch, private plan, and players' actions last.
 */
import { hostRules } from "../agents/prompts.js";
import type { CreateSearchFn, SearchDoc } from "../deps.js";
import { packageOf, type Draft, type GameState } from "../state/index.js";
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

const typeLabel = (item: Item) =>
  item.type === "other" ? item.typeName : item.type;
const secretMark = (secret: boolean) => (secret ? " [secret]" : "");

function isWorldPackage(pkg: PackageInfo, library: Library): boolean {
  if (library.start) return packageOf(library.start) === pkg.id;
  return pkg.start !== undefined;
}

function formatStateLine(state: StateItem): string {
  const parts = [
    `${state.ref} (${neutralizeTags(state.name)})${secretMark(state.secret)}:`,
    formatSpecSummary(state.spec),
  ];
  if (state.each) parts.push(`each ${state.each}`);
  if (state.byCode) parts.push("by code only");
  if (state.rule) parts.push(`— ${neutralizeTags(state.rule)}`);
  return `- ${parts.join(" | ")}`;
}

function formatPackageBlock(pkg: PackageInfo, library: Library): string {
  const items = [...library.items.values()].filter((i) => i.package === pkg.id);
  const abilities = [...library.abilities.values()].filter(
    (a) => a.package === pkg.id,
  );
  const sections: string[] = [];

  if (pkg.description) sections.push(neutralizeTags(pkg.description));

  const alwaysNotes = items.filter(
    (i): i is NoteItem => i.type === "note" && i.always,
  );
  if (alwaysNotes.length > 0) {
    const lines = alwaysNotes.map(
      (n) =>
        `### ${neutralizeTags(n.name)} (${n.ref})${secretMark(n.secret)}\n${neutralizeTags(n.text)}`,
    );
    sections.push(`## Always\n${joinWithinBudget(lines, BUDGET.pkgAlways)}`);
  }

  const states = items.filter((i): i is StateItem => i.type === "state");
  if (states.length > 0) {
    sections.push(
      `## States\n${joinWithinBudget(states.map(formatStateLine), BUDGET.pkgStates)}`,
    );
  }

  const playbooks = items.filter(
    (i): i is PlaybookItem => i.type === "playbook",
  );
  if (playbooks.length > 0) {
    const lines = playbooks.map(
      (pb) =>
        `- ${pb.ref} (${neutralizeTags(pb.name)})${secretMark(pb.secret)}: ${neutralizeTags(pb.summary)}`,
    );
    sections.push(
      `## Playbooks\n${joinWithinBudget(lines, BUDGET.pkgPlaybooks)}`,
    );
  }

  const indexLines: string[] = [];
  for (const item of items) {
    if (
      (item.type === "note" && item.always) ||
      item.type === "state" ||
      item.type === "playbook" ||
      item.type === "trigger" ||
      item.type === "type"
    )
      continue;
    indexLines.push(
      `- ${item.ref} [${typeLabel(item)}]: ${neutralizeTags(item.name)}${secretMark(item.secret)}`,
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
    sections.push(`## Index\n${joinWithinBudget(indexLines, BUDGET.pkgIndex)}`);
  }

  return wrapPackageBlock(
    pkg.id,
    sections.length > 0 ? sections.join("\n\n") : "(no items)",
    { isWorld: isWorldPackage(pkg, library), name: `${pkg.name} (${pkg.id})` },
  );
}

/** Pure system prompt for the host; byte-for-byte identical while library is unchanged. */
export function buildHostSystemMessage(
  library: Library,
  language: string,
): string {
  const rules = hostRules(language);
  if (library.packages.length === 0) return rules;
  const blocks = library.packages.map((pkg) =>
    formatPackageBlock(pkg, library),
  );
  const packagesText = joinWithinBudget(
    blocks,
    Math.max(2_000, BUDGET.systemTotal - rules.length),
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
    .map((a) => {
      if (!a.character) return neutralizeTags(a.text);
      const item = draft.getItem(a.character);
      const label = item
        ? `${neutralizeTags(item.name)} (${item.ref})`
        : a.character;
      return `${label}: ${neutralizeTags(a.text)}`;
    })
    .join("\n");
}

function buildHistoryMessages(state: GameState, draft: Draft): ModelMessage[] {
  if (state.stories.length === 0) return [];
  const split = Math.max(0, state.stories.length - RECENT_TURNS);
  const older = state.stories.slice(0, split);
  const recent = state.stories.slice(split);

  let earlierBlock = "";
  if (older.length > 0) {
    const lines = older.map((s) => {
      const sum = state.summaries.get(s.turn);
      const text = sum
        ? neutralizeTags(sum)
        : truncateText(neutralizeTags(s.text), 200, "...");
      return `- Turn ${s.turn}: ${text}`;
    });
    earlierBlock = `# Earlier turns\n${joinWithinBudget(lines, BUDGET.earlierSummaries)}\n\n`;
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
  const states = all.filter((i): i is StateItem => i.type === "state");
  if (states.length === 0) return "";
  const characters = all.filter((i): i is CharacterItem => i.type === "character");

  const lines = states.map((state) => {
    const isSession = !draft.library.items.has(state.ref);
    const extraRule =
      isSession && state.rule
        ? ` | ${formatSpecSummary(state.spec)} — ${neutralizeTags(state.rule)}`
        : "";
    if (state.each !== "character") {
      return `- ${state.ref} (${neutralizeTags(state.name)})${secretMark(state.secret)}: ${formatValue(draft.getWhole(state))}${extraRule}`;
    }
    const charRefs = new Set<string>(characters.map((c) => c.ref));
    const stored = draft.eachValues.get(state.ref);
    if (stored) for (const k of stored.keys()) charRefs.add(k);
    const valStr =
      charRefs.size === 0
        ? `default ${formatValue(state.initial)}`
        : [...charRefs]
            .map((charRef) => {
              const c = draft.getItem(charRef);
              return `${c ? neutralizeTags(c.name) : charRef}: ${formatValue(draft.getWhole(state, charRef))}`;
            })
            .join(", ");
    return `- ${state.ref} (${neutralizeTags(state.name)})${secretMark(state.secret)}: ${valStr}${extraRule}`;
  });
  return `# Current values\n${joinWithinBudget(lines, BUDGET.values)}`;
}

function formatMaterialByPackage(items: readonly Item[], library: Library): string {
  if (items.length === 0) return "";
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
    const body = pkgItems
      .map((item) => {
        const parts = [
          `### ${neutralizeTags(item.name)} (${item.ref}) [${typeLabel(item)}]${secretMark(item.secret)}`,
        ];
        if (item.type === "playbook" && item.summary)
          parts.push(`Summary: ${neutralizeTags(item.summary)}`);
        if (item.text) parts.push(neutralizeTags(item.text));
        if (Object.keys(item.data).length > 0)
          parts.push(`Data: ${formatValue(item.data)}`);
        return parts.join("\n");
      })
      .join("\n\n");
    blocks.push(
      wrapPackageBlock(pkgId, body, {
        isWorld: pkgInfo ? isWorldPackage(pkgInfo, library) : false,
        ...(pkgInfo ? { name: pkgInfo.name } : {}),
      }),
    );
  }
  return `# Relevant material\n${joinWithinBudget(blocks, BUDGET.material)}`;
}

export function getWatchableSecretTriggers(draft: Draft): TriggerItem[] {
  return draft
    .allItems()
    .filter((item): item is TriggerItem => {
      if (item.type !== "trigger" || !item.secret) return false;
      if (typeof item.when !== "string") return false;
      const status = draft.triggerStatus(item.ref);
      return !(item.once && status.firedEver);
    })
    .sort((a, b) => a.ref.localeCompare(b.ref));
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

  const sections: string[] = [];
  const valuesSection = formatCurrentValues(draft);
  if (valuesSection) sections.push(valuesSection);

  if (state.pendingTells.length > 0) {
    const lines = state.pendingTells.map((t) => `- ${neutralizeTags(t.text)}`);
    sections.push(`# Must happen\n${joinWithinBudget(lines, BUDGET.tells)}`);
  }

  const selected: Item[] = [];
  const selectedRefs = new Set<string>();
  if (opening) {
    selected.push(opening.startItem);
    selectedRefs.add(opening.startItem.ref);
  }

  const query = [
    ...actions.map((a) => a.text),
    opening?.playerLine ?? "",
    opening?.startItem.text ?? "",
    state.stories.at(-1)?.text ?? "",
  ]
    .join(" ")
    .trim();

  if (query && selected.length < MAX_RELEVANT_ITEMS) {
    const searchable = draft.allItems().filter(
      (item) =>
        !selectedRefs.has(item.ref) &&
        !(item.type === "note" && item.always) &&
        item.type !== "trigger" &&
        item.type !== "type" &&
        item.type !== "view",
    );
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
    for (const hit of createSearch(docs)(query, MAX_RELEVANT_ITEMS - selected.length)) {
      const item = draft.getItem(hit.ref);
      if (item && !selectedRefs.has(item.ref)) {
        selected.push(item);
        selectedRefs.add(item.ref);
      }
    }
  }

  const materialSection = formatMaterialByPackage(selected, library);
  if (materialSection) sections.push(materialSection);

  const secretTriggers = getWatchableSecretTriggers(draft);
  if (secretTriggers.length > 0) {
    const lines = secretTriggers.map(
      (t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`,
    );
    sections.push(
      `# Secret sentences to watch\n${joinWithinBudget(lines, BUDGET.secretTriggers)}`,
    );
  }

  if (draft.plan && draft.plan.trim()) {
    sections.push(`# Your plan\n${truncateText(draft.plan, BUDGET.plan)}`);
  }

  if (opening) {
    const lines = ["Begin the story using the opening material above."];
    if (opening.playerLine) lines.push(opening.playerLine);
    sections.push(`# Opening\n${truncateText(lines.join("\n"), BUDGET.actions)}`);
  } else {
    sections.push(
      `# Players' actions\n${truncateText(formatActionLines(actions, draft), BUDGET.actions)}`,
    );
  }

  messages.push({ role: "user", text: sections.join("\n\n") });
  return messages;
}
