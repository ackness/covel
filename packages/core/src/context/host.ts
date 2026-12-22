/** Builds host messages for prompt caching (fair-share static system + history + turn user). */
import { hostRules } from "../agents/prompts.js";
import { createSearch } from "../search.js";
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
  fitPackageBlock,
  formatSpecSummary,
  formatStateValues,
  formatValue,
  itemSearchDoc,
  neutralizeTags,
  section,
  truncateText,
  watchableSentenceTriggers,
  wrapPackageBlock,
} from "./wrap.js";

const RECENT_TURNS = 8;
const PLAYER_RELEVANT = 4;
const MAX_RELEVANT = 6;
const SYSTEM_BUDGET = 32_000;

const typeOf = (i: Item) => (i.type === "other" ? i.typeName : i.type);
const secretTag = (s: boolean) => (s ? " [secret]" : "");
const isWorld = (pkg: PackageInfo, lib: Library) =>
  lib.start !== undefined && packageOf(lib.start) === pkg.id;
const isSearchable = (i: Item) =>
  !(i.type === "note" && i.always) &&
  i.type !== "trigger" &&
  i.type !== "type" &&
  i.type !== "view";

function buildPackageBody(pkg: PackageInfo, lib: Library): string {
  const items = [...lib.items.values()].filter((i) => i.package === pkg.id);
  const abilities = [...lib.abilities.values()].filter(
    (a) => a.package === pkg.id,
  );
  const heading = (title: string, lines: readonly string[]) =>
    lines.length > 0 ? `${title}\n${lines.join("\n")}` : undefined;

  const parts = [
    pkg.description ? neutralizeTags(pkg.description) : undefined,
    heading(
      "## States",
      items
        .filter((i): i is StateItem => i.type === "state")
        .map(
          (s) =>
            `- ${[
              `${s.ref} (${neutralizeTags(s.name)})${secretTag(s.secret)}: ${formatSpecSummary(s.spec)}`,
              s.each ? `each ${s.each}` : "",
              s.byCode ? "by code only" : "",
              s.rule ? `— ${neutralizeTags(s.rule)}` : "",
            ]
              .filter(Boolean)
              .join(" | ")}`,
        ),
    ),
    heading(
      "## Always",
      items
        .filter((i): i is NoteItem => i.type === "note" && i.always)
        .map(
          (n) =>
            `### ${neutralizeTags(n.name)} (${n.ref})${secretTag(n.secret)}\n${neutralizeTags(n.text)}`,
        ),
    ),
    heading(
      "## Playbooks",
      items
        .filter((i): i is PlaybookItem => i.type === "playbook")
        .map(
          (p) =>
            `- ${p.ref} (${neutralizeTags(p.name)})${secretTag(p.secret)}: ${neutralizeTags(p.summary)}`,
        ),
    ),
    heading("## Index", [
      ...items
        .filter(
          (i) => isSearchable(i) && i.type !== "state" && i.type !== "playbook",
        )
        .map(
          (i) =>
            `- ${i.ref} [${typeOf(i)}]: ${neutralizeTags(i.name)}${secretTag(i.secret)}`,
        ),
      ...abilities.map(
        (a) =>
          `- ${a.ref} [ability]: ${truncateText(neutralizeTags(a.description).replace(/\s+/g, " "), 120, "...")}`,
      ),
    ]),
  ].filter((p): p is string => Boolean(p));

  return parts.join("\n\n") || "(no items)";
}

/**
 * Pure system prompt for the host; identical every turn while library is unchanged.
 * Shares the 32,000-character budget fairly across packages from short to long.
 */
export function buildHostSystemMessage(
  library: Library,
  language: string,
): string {
  const rules = hostRules(language);
  if (library.packages.length === 0) return rules;

  const raw = library.packages.map((pkg) => {
    const opts = {
      isWorld: isWorld(pkg, library),
      name: `${pkg.name} (${pkg.id})`,
    };
    const body = buildPackageBody(pkg, library);
    const fullLen = wrapPackageBlock(pkg.id, body, opts).length;
    return { id: pkg.id, body, opts, fullLen };
  });

  const sepOverhead = (raw.length - 1) * 2;
  let remaining = Math.max(
    1_000,
    SYSTEM_BUDGET - rules.length - 2 - sepOverhead,
  );
  let left = raw.length;
  const order = raw
    .map((_, i) => i)
    .sort((a, b) => raw[a]!.fullLen - raw[b]!.fullLen || a - b);
  const fitted: string[] = Array.from({ length: raw.length }, () => "");

  for (const idx of order) {
    const entry = raw[idx]!;
    const share = Math.floor(Math.max(0, remaining) / left);
    const text = fitPackageBlock(entry.id, entry.body, entry.opts, share);
    fitted[idx] = text;
    remaining -= text.length;
    left--;
  }

  return `${rules}\n\n${fitted.join("\n\n")}`;
}

function formatActions(actions: readonly PlayerAction[], lib: Library): string {
  return actions
    .filter((a) => a.text.trim().length > 0)
    .map((a) => {
      if (!a.character) return neutralizeTags(a.text);
      const item = lib.items.get(a.character);
      return `${item ? `${neutralizeTags(item.name)} (${item.ref})` : a.character}: ${neutralizeTags(a.text)}`;
    })
    .join("\n");
}

function buildHistory(state: GameState, lib: Library): ModelMessage[] {
  if (state.stories.length === 0) return [];
  const split = Math.max(0, state.stories.length - RECENT_TURNS);
  const older = state.stories.slice(0, split);
  const earlier =
    older.length > 0
      ? (section(
          "# Earlier turns",
          older.map((s) => {
            const sum = state.summaries.get(s.turn);
            return `- Turn ${s.turn}: ${sum ? neutralizeTags(sum) : truncateText(neutralizeTags(s.text), 200, "...")}`;
          }),
          3_000,
        ) ?? "")
      : "";
  return state.stories.slice(split).flatMap((s, i): ModelMessage[] => {
    const user = truncateText(formatActions(s.actions, lib), 4_000);
    const text =
      [i === 0 ? earlier : "", user].filter(Boolean).join("\n\n") ||
      "(no player action)";
    return [
      { role: "user", text },
      { role: "assistant", text: truncateText(s.text, 4_000), toolCalls: [] },
    ];
  });
}

function formatMaterial(
  items: readonly Item[],
  library: Library,
): string | undefined {
  if (items.length === 0) return undefined;
  const byPkg = new Map<string, Item[]>();
  for (const item of items)
    byPkg.set(item.package, [...(byPkg.get(item.package) ?? []), item]);
  const blocks = [...byPkg.entries()].map(([pkgId, pkgItems]) => {
    const pkg = library.packages.find((p) => p.id === pkgId);
    const body = pkgItems
      .map((i) =>
        [
          `### ${neutralizeTags(i.name)} (${i.ref}) [${typeOf(i)}]${secretTag(i.secret)}`,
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
  return section("# Relevant material", blocks, 6_000);
}

export function buildHostMessages(opts: {
  readonly baseLibrary: Library;
  readonly state: GameState;
  readonly draft: Draft;
  readonly language: string;
  readonly actions: readonly PlayerAction[];
  readonly opening?: { readonly startItem: Item; readonly playerLine?: string };
}): readonly ModelMessage[] {
  const { baseLibrary, state, draft, language, actions, opening } = opts;
  const all = [...draft.library.items.values()];
  const chars = all.filter((i): i is CharacterItem => i.type === "character");

  const selected: Item[] = opening ? [opening.startItem] : [];
  const picked = new Set(selected.map((i) => i.ref));
  const search = createSearch(all.filter(isSearchable).map(itemSearchDoc));
  const pull = (query: string, cap: number) => {
    const q = query.trim();
    if (!q || selected.length >= cap) return;
    for (const hit of search(q, cap)) {
      if (selected.length >= cap) break;
      const item = draft.library.items.get(hit.ref);
      if (item && !picked.has(item.ref)) {
        selected.push(item);
        picked.add(item.ref);
      }
    }
  };
  if (opening) {
    pull(`${opening.startItem.text} ${opening.playerLine ?? ""}`, MAX_RELEVANT);
  } else {
    pull(actions.map((a) => a.text).join(" "), PLAYER_RELEVANT);
    pull(state.stories.at(-1)?.text ?? "", MAX_RELEVANT);
  }

  const playerRefs = [
    ...new Set([
      ...state.players,
      ...actions.flatMap((a) => (a.character ? [a.character] : [])),
    ]),
  ];
  const playerLines = playerRefs
    .map((ref) => draft.library.items.get(ref))
    .filter((i): i is CharacterItem => i?.type === "character")
    .map((ch) => {
      const blurb = ch.text.trim()
        ? `: ${truncateText(neutralizeTags(ch.text).replace(/\s+/g, " "), 300, "...")}`
        : "";
      return `- ${ch.ref} (${neutralizeTags(ch.name)})${blurb}`;
    });

  const createdLines = [...draft.state.created.values()]
    .reverse()
    .map(
      (i) =>
        `- ${i.ref} [${typeOf(i)}]: ${neutralizeTags(i.name)}${secretTag(i.secret)}`,
    );

  const sections = [
    section("# Player characters", playerLines, 2_000),
    section(
      "# Current values",
      all
        .filter((i): i is StateItem => i.type === "state")
        .map((st) => {
          const extra =
            !baseLibrary.items.has(st.ref) && st.rule
              ? ` | ${formatSpecSummary(st.spec)} — ${neutralizeTags(st.rule)}`
              : "";
          return `- ${st.ref} (${neutralizeTags(st.name)})${secretTag(st.secret)}: ${formatStateValues(st, draft, chars)}${extra}`;
        }),
      4_000,
    ),
    section("# Created during play", createdLines, 1_500),
    section(
      "# Must happen",
      state.pendingTells.map((t) => `- ${neutralizeTags(t.text)}`),
      2_000,
    ),
    formatMaterial(selected, baseLibrary),
    section(
      "# Secret sentences to watch",
      watchableSentenceTriggers(draft.library, draft, true).map(
        (t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`,
      ),
      2_000,
    ),
    draft.state.plan?.trim()
      ? `# Your plan\n${truncateText(draft.state.plan, 2_000)}`
      : undefined,
    opening
      ? `# Opening\n${truncateText(["Begin the story using the opening material above.", opening.playerLine ?? ""].filter(Boolean).join("\n"), 4_000)}`
      : `# Players' actions\n${truncateText(formatActions(actions, draft.library) || "(no player action)", 4_000)}`,
  ].filter((s): s is string => Boolean(s));

  return [
    { role: "system", text: buildHostSystemMessage(baseLibrary, language) },
    ...buildHistory(state, draft.library),
    { role: "user", text: sections.join("\n\n") },
  ];
}
