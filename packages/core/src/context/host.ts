/** Builds host messages for prompt caching (static system + history + turn user). */
import { hostRules } from "../agents/prompts.js";
import type { CreateSearchFn } from "../deps.js";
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
} from "../types.js";
import {
  formatSpecSummary,
  formatStateValues,
  formatValue,
  itemSearchDoc,
  joinWithinBudget,
  neutralizeTags,
  truncateText,
  watchableSentenceTriggers,
  wrapPackageBlock,
} from "./wrap.js";

const RECENT_TURNS = 8;
const MAX_RELEVANT = 6;
const B = {
  pkg: 4_000,
  playbooks: 2_000,
  system: 32_000,
  earlier: 3_000,
  turn: 4_000,
  tells: 2_000,
  material: 6_000,
} as const;

const typeOf = (i: Item) => (i.type === "other" ? i.typeName : i.type);
const secretMark = (s: boolean) => (s ? " [secret]" : "");
const isWorld = (pkg: PackageInfo, lib: Library) =>
  lib.start ? packageOf(lib.start) === pkg.id : pkg.start !== undefined;

function formatPackageBlock(pkg: PackageInfo, library: Library): string {
  const items = [...library.items.values()].filter((i) => i.package === pkg.id);
  const abilities = [...library.abilities.values()].filter(
    (a) => a.package === pkg.id,
  );
  const sections: string[] = pkg.description
    ? [neutralizeTags(pkg.description)]
    : [];

  const always = items.filter(
    (i): i is NoteItem => i.type === "note" && i.always,
  );
  if (always.length > 0) {
    sections.push(
      `## Always\n${joinWithinBudget(
        always.map(
          (n) =>
            `### ${neutralizeTags(n.name)} (${n.ref})${secretMark(n.secret)}\n${neutralizeTags(n.text)}`,
        ),
        B.pkg,
      )}`,
    );
  }

  const states = items.filter((i): i is StateItem => i.type === "state");
  if (states.length > 0) {
    const lines = states.map(
      (s) =>
        `- ${[
          `${s.ref} (${neutralizeTags(s.name)})${secretMark(s.secret)}: ${formatSpecSummary(s.spec)}`,
          s.each ? `each ${s.each}` : "",
          s.byCode ? "by code only" : "",
          s.rule ? `— ${neutralizeTags(s.rule)}` : "",
        ]
          .filter(Boolean)
          .join(" | ")}`,
    );
    sections.push(`## States\n${joinWithinBudget(lines, B.pkg)}`);
  }

  const playbooks = items.filter(
    (i): i is PlaybookItem => i.type === "playbook",
  );
  if (playbooks.length > 0) {
    sections.push(
      `## Playbooks\n${joinWithinBudget(
        playbooks.map(
          (p) =>
            `- ${p.ref} (${neutralizeTags(p.name)})${secretMark(p.secret)}: ${neutralizeTags(p.summary)}`,
        ),
        B.playbooks,
      )}`,
    );
  }

  const index = [
    ...items
      .filter(
        (i) =>
          !(i.type === "note" && i.always) &&
          i.type !== "state" &&
          i.type !== "playbook" &&
          i.type !== "trigger" &&
          i.type !== "type",
      )
      .map(
        (i) =>
          `- ${i.ref} [${typeOf(i)}]: ${neutralizeTags(i.name)}${secretMark(i.secret)}`,
      ),
    ...abilities.map(
      (a) =>
        `- ${a.ref} [ability]: ${truncateText(neutralizeTags(a.description).replace(/\s+/g, " "), 120, "...")}`,
    ),
  ];
  if (index.length > 0)
    sections.push(`## Index\n${joinWithinBudget(index, B.pkg)}`);

  return wrapPackageBlock(pkg.id, sections.join("\n\n") || "(no items)", {
    isWorld: isWorld(pkg, library),
    name: `${pkg.name} (${pkg.id})`,
  });
}

/** Pure system prompt for the host; identical every turn while library is unchanged. */
export function buildHostSystemMessage(
  library: Library,
  language: string,
): string {
  const rules = hostRules(language);
  if (library.packages.length === 0) return rules;
  const blocks = library.packages.map((pkg) =>
    formatPackageBlock(pkg, library),
  );
  return `${rules}\n\n${joinWithinBudget(
    blocks,
    Math.max(2_000, B.system - rules.length),
    (n) => `... (${n} package blocks omitted; use look to find their items)`,
  )}`;
}

function formatActions(actions: readonly PlayerAction[], draft: Draft): string {
  if (actions.length === 0) return "(no player action)";
  return actions
    .map((a) => {
      if (!a.character) return neutralizeTags(a.text);
      const item = draft.getItem(a.character);
      return `${item ? `${neutralizeTags(item.name)} (${item.ref})` : a.character}: ${neutralizeTags(a.text)}`;
    })
    .join("\n");
}

function buildHistory(state: GameState, draft: Draft): ModelMessage[] {
  if (state.stories.length === 0) return [];
  const split = Math.max(0, state.stories.length - RECENT_TURNS);
  const older = state.stories.slice(0, split);
  const recent = state.stories.slice(split);

  const earlier =
    older.length > 0
      ? `# Earlier turns\n${joinWithinBudget(
          older.map((s) => {
            const sum = state.summaries.get(s.turn);
            return `- Turn ${s.turn}: ${sum ? neutralizeTags(sum) : truncateText(neutralizeTags(s.text), 200, "...")}`;
          }),
          B.earlier,
        )}\n\n`
      : "";

  return recent.flatMap((s, i): ModelMessage[] => {
    const user = truncateText(formatActions(s.actions, draft), B.turn);
    return [
      { role: "user", text: i === 0 && earlier ? `${earlier}${user}` : user },
      { role: "assistant", text: truncateText(s.text, B.turn), toolCalls: [] },
    ];
  });
}

function formatMaterial(items: readonly Item[], library: Library): string {
  if (items.length === 0) return "";
  const byPkg = new Map<string, Item[]>();
  for (const item of items) {
    const list = byPkg.get(item.package) ?? [];
    list.push(item);
    byPkg.set(item.package, list);
  }
  const blocks = [...byPkg.entries()].map(([pkgId, pkgItems]) => {
    const pkg = library.packages.find((p) => p.id === pkgId);
    const body = pkgItems
      .map((i) =>
        [
          `### ${neutralizeTags(i.name)} (${i.ref}) [${typeOf(i)}]${secretMark(i.secret)}`,
          i.type === "playbook" && i.summary
            ? `Summary: ${neutralizeTags(i.summary)}`
            : "",
          i.text ? neutralizeTags(i.text) : "",
          Object.keys(i.data).length > 0 ? `Data: ${formatValue(i.data)}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n\n");
    return wrapPackageBlock(pkgId, body, {
      isWorld: pkg ? isWorld(pkg, library) : false,
      name: pkg?.name,
    });
  });
  return `# Relevant material\n${joinWithinBudget(blocks, B.material)}`;
}

export interface HostMessagesOptions {
  readonly library: Library;
  readonly state: GameState;
  readonly draft: Draft;
  readonly language: string;
  readonly actions: readonly PlayerAction[];
  readonly createSearch: CreateSearchFn;
  readonly opening?: { readonly startItem: Item; readonly playerLine?: string };
}

export function buildHostMessages(
  options: HostMessagesOptions,
): readonly ModelMessage[] {
  const { library, state, draft, language, actions, createSearch, opening } =
    options;
  const all = draft.allItems();
  const states = all.filter((i): i is StateItem => i.type === "state");
  const chars = all.filter((i): i is CharacterItem => i.type === "character");
  const sections: string[] = [];

  if (states.length > 0) {
    const lines = states.map((st) => {
      const extra =
        !library.items.has(st.ref) && st.rule
          ? ` | ${formatSpecSummary(st.spec)} — ${neutralizeTags(st.rule)}`
          : "";
      return `- ${st.ref} (${neutralizeTags(st.name)})${secretMark(st.secret)}: ${formatStateValues(st, draft, chars)}${extra}`;
    });
    sections.push(`# Current values\n${joinWithinBudget(lines, B.turn)}`);
  }

  if (state.pendingTells.length > 0) {
    sections.push(
      `# Must happen\n${joinWithinBudget(
        state.pendingTells.map((t) => `- ${neutralizeTags(t.text)}`),
        B.tells,
      )}`,
    );
  }

  const selected: Item[] = opening ? [opening.startItem] : [];
  const picked = new Set(selected.map((i) => i.ref));
  const query = [
    ...actions.map((a) => a.text),
    opening?.playerLine ?? "",
    opening?.startItem.text ?? "",
    state.stories.at(-1)?.text ?? "",
  ]
    .join(" ")
    .trim();
  if (query && selected.length < MAX_RELEVANT) {
    const docs = all
      .filter(
        (i) =>
          !picked.has(i.ref) &&
          !(i.type === "note" && i.always) &&
          i.type !== "trigger" &&
          i.type !== "type" &&
          i.type !== "view",
      )
      .map(itemSearchDoc);
    for (const hit of createSearch(docs)(
      query,
      MAX_RELEVANT - selected.length,
    )) {
      const item = draft.getItem(hit.ref);
      if (item && !picked.has(item.ref)) {
        selected.push(item);
        picked.add(item.ref);
      }
    }
  }
  const material = formatMaterial(selected, library);
  if (material) sections.push(material);

  const secrets = watchableSentenceTriggers(draft, true);
  if (secrets.length > 0) {
    sections.push(
      `# Secret sentences to watch\n${joinWithinBudget(
        secrets.map((t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`),
        B.tells,
      )}`,
    );
  }

  if (draft.state.plan?.trim()) {
    sections.push(`# Your plan\n${truncateText(draft.state.plan, B.tells)}`);
  }

  sections.push(
    opening
      ? `# Opening\n${truncateText(
          [
            "Begin the story using the opening material above.",
            opening.playerLine ?? "",
          ]
            .filter(Boolean)
            .join("\n"),
          B.turn,
        )}`
      : `# Players' actions\n${truncateText(formatActions(actions, draft), B.turn)}`,
  );

  return [
    { role: "system", text: buildHostSystemMessage(library, language) },
    ...buildHistory(state, draft),
    { role: "user", text: sections.join("\n\n") },
  ];
}
