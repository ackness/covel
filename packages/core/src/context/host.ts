/** Builds host messages for prompt caching (fair-share static system + history + turn user). */
import { hostRules } from "../agents/prompts.js";
import { isRunnableRuntime } from "../agents/runtimes.js";
import { normalizeSentence } from "../items/index.js";
import { createSearch } from "../search.js";
import {
  openingStock,
  placeOf,
  type Draft,
  type GameState,
  type HeldTrigger,
} from "../state/index.js";
import {
  activeForbidTriggers,
  eventsInReach,
  hasEffectFields,
  heldEventTriggers,
  isPrevTurnLateFired,
  prevStepSentenceInTurn,
} from "../triggers/index.js";
import {
  MINE,
  PLAYER,
  type Addition,
  type CharacterItem,
  type Item,
  type Library,
  type ModelMessage,
  type NoteItem,
  type PackageInfo,
  type PlaybookItem,
  type PlayerAction,
  type StateItem,
  type TriggerItem,
} from "../types.js";
import {
  buildHoldingLines,
  buildLocationLines,
  describeLogEventsForHost,
  EVENTS_BUDGET,
  fitPackageBlocks,
  formatActionForContext,
  formatEventLine,
  formatEventPlaces,
  formatHeldLine,
  formatSpecSummary,
  formatStateValues,
  formatValue,
  itemSearchDoc,
  neutralizeTags,
  oneLine,
  PLACES_BUDGET,
  section,
  STATES_BUDGET,
  THINGS_BUDGET,
  truncateText,
  uniqueForbids,
} from "./wrap.js";

const RECENT_TURNS = 8;
/** Looking something up costs the host another round, so whatever it may need is given up front. */
const PLAYER_RELEVANT = 10;
const MAX_RELEVANT = 16;
const SYSTEM_BUDGET = 32_000;

const typeOf = (i: Item) => (i.type === "other" ? i.typeName : i.type);
const secretTag = (s: boolean) => (s ? " [secret]" : "");
const isWorld = (pkg: PackageInfo) => pkg.kind === "world";
const isSearchable = (i: Item) =>
  !(i.type === "note" && i.always) &&
  i.type !== "trigger" &&
  i.type !== "type" &&
  i.type !== "view" &&
  i.type !== "runtime";

function buildPackageBody(pkg: PackageInfo, lib: Library): string {
  const items = [...lib.items.values()].filter((i) => i.package === pkg.id);
  const callRuntimes = [...lib.runtimes.values()].filter(
    (r) => r.package === pkg.id && r.at === "call" && isRunnableRuntime(r),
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
              `${s.ref} (${oneLine(s.name)})${secretTag(s.secret)}: ${formatSpecSummary(s.spec)}`,
              s.each ? `each ${s.each}` : "",
              s.byOwner ? "locked" : "",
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
            `### ${oneLine(n.name)} (${n.ref})${secretTag(n.secret)}\n${neutralizeTags(n.text)}`,
        ),
    ),
    heading(
      "## Playbooks",
      items
        .filter((i): i is PlaybookItem => i.type === "playbook")
        .map(
          (p) =>
            `- ${p.ref} (${oneLine(p.name)})${secretTag(p.secret)}: ${neutralizeTags(p.summary)}`,
        ),
    ),
    heading("## Index", [
      ...items
        .filter(
          (i) => isSearchable(i) && i.type !== "state" && i.type !== "playbook",
        )
        .map(
          (i) =>
            `- ${i.ref} [${typeOf(i)}]: ${oneLine(i.name)}${i.type === "thing" && i.byOwner ? " [locked]" : ""}${i.type === "character" && i.acts ? " [acts]" : ""}${secretTag(i.secret)}`,
        ),
      ...callRuntimes.map(
        (r) => `- ${r.ref} [runtime]: ${oneLine(r.description ?? "", 120)}`,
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
  const all = [...library.items.values()];
  const rules = hostRules(language, {
    hasThings: all.some((i) => i.type === "thing"),
    hasPlaces: all.some((i) => i.type === "place"),
    hasEvents: [...library.triggers.values()].some(
      (t) => t.event !== undefined,
    ),
    hasEffects: hasEffectFields(library),
    hasMinds: all.some((i) => i.type === "character" && Boolean(i.acts)),
  });
  if (library.packages.length === 0) return rules;

  const entries = library.packages.map((pkg) => ({
    id: pkg.id,
    body: buildPackageBody(pkg, library),
    opts: { isWorld: isWorld(pkg), name: pkg.name, showId: true },
  }));
  const fitted = fitPackageBlocks(
    entries,
    Math.max(0, SYSTEM_BUDGET - rules.length - 2),
  );
  return `${rules}\n\n${fitted.join("\n\n")}`;
}

function buildNewlyAddedBlock(
  additions: readonly Addition[],
  library: Library,
  language: string,
): string | undefined {
  if (additions.length === 0) return undefined;
  if (!library.packages.some((p) => p.id === MINE)) return undefined;
  const lines: string[] = [];
  for (const add of additions) {
    for (const raw of add.items) {
      if (raw.type === "rule") {
        const norm =
          typeof raw.text === "string" ? normalizeSentence(raw.text) : "";
        const lockRule = norm
          ? add.lock.rules.find((r) => normalizeSentence(r.sentence) === norm)
          : undefined;
        // The whole sentence is only true while every part of it is in effect.
        const triggers =
          lockRule?.items?.filter((it) => it.type === "trigger") ?? [];
        const inEffect = triggers.every((it) => {
          const ref =
            typeof it.replaces === "string"
              ? it.replaces.trim()
              : `${MINE}#${String(it.id).trim()}`;
          return library.triggers.get(ref)?.package === MINE;
        });
        if (triggers.length === 0 || !inEffect) continue;
        const sentence = oneLine(raw.text as string, 240);
        if (sentence)
          lines.push(`- [rule]${secretTag(raw.secret === true)} ${sentence}`);
        continue;
      }
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const ref = id ? `${MINE}#${id}` : "";
      const item = ref ? library.items.get(ref) : undefined;
      if (!item) continue;
      const atPart =
        item.type === "character" && item.at
          ? ` (at ${oneLine(library.items.get(item.at)?.name ?? item.at)})`
          : "";
      const desc = item.text.trim() ? ` — ${oneLine(item.text, 240)}` : "";
      lines.push(
        `- ${item.ref} [${typeOf(item)}]: ${oneLine(item.name)}${atPart}${item.type === "thing" && item.byOwner ? " [locked]" : ""}${secretTag(item.secret)}${desc}`,
      );
    }
  }
  if (lines.length === 0) return undefined;
  const trimmedLang = language.trim().toLowerCase();
  const zh =
    trimmedLang.startsWith("zh") ||
    (!trimmedLang && /\p{Script=Han}/u.test(lines.join("")));
  return section(
    zh ? "# 这一局刚加了" : "# Newly added in this game",
    [
      zh
        ? "这一局刚加了：请在接下来的故事里自然带出来。"
        : "Newly added in this game; weave these naturally into the story:",
      ...lines,
    ],
    2_000,
  );
}

function formatActions(actions: readonly PlayerAction[], lib: Library): string {
  return actions
    .map((a) => ({ a, raw: formatActionForContext(a, lib) }))
    .filter((x) => x.raw.trim().length > 0)
    .map(({ a, raw }) => {
      if (!a.character) return neutralizeTags(raw);
      const item = lib.items.get(a.character);
      return `${item ? `${oneLine(item.name)} (${item.ref})` : a.character}: ${neutralizeTags(raw)}`;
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
            return `- Turn ${s.turn}: ${sum ? neutralizeTags(sum) : oneLine(s.text, 200)}`;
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
  const entries = [...byPkg.entries()].map(([pkgId, pkgItems]) => {
    const pkg = library.packages.find((p) => p.id === pkgId);
    const body = pkgItems
      .map((i) =>
        [
          `### ${oneLine(i.name)} (${i.ref}) [${typeOf(i)}]${i.type === "thing" && i.byOwner ? " [locked]" : ""}${secretTag(i.secret)}`,
          i.type === "playbook" && i.summary
            ? `Summary: ${neutralizeTags(i.summary)}`
            : "",
          i.type === "character" && i.acts
            ? `Acts: ${neutralizeTags(i.acts)}`
            : "",
          i.text ? neutralizeTags(i.text) : "",
          Object.keys(i.data).length > 0 ? `Data: ${formatValue(i.data)}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n\n");
    return {
      id: pkgId,
      body,
      opts: { isWorld: pkg ? isWorld(pkg) : false, name: pkg?.name },
    };
  });
  const heading = "# Relevant material";
  const blocks = fitPackageBlocks(entries, 6_000 - heading.length - 1);
  return `${heading}\n${blocks.join("\n\n")}`;
}

export function buildHostMessages(opts: {
  readonly baseLibrary: Library;
  readonly state: GameState;
  readonly draft: Draft;
  readonly language: string;
  readonly actions: readonly PlayerAction[];
  readonly opening?: { readonly startItem: Item; readonly playerLine?: string };
  readonly spokenLines?: string;
  readonly mindReplies?: string;
}): {
  readonly messages: readonly ModelMessage[];
  readonly held: readonly {
    readonly trigger: TriggerItem;
    readonly held: HeldTrigger;
  }[];
  readonly events: readonly TriggerItem[];
} {
  const { baseLibrary, state, draft, language, actions, opening } = opts;
  const all = [...draft.library.items.values()];
  const chars = all.filter((i): i is CharacterItem => i.type === "character");

  const selected: Item[] = opening ? [opening.startItem] : [];
  const search = createSearch(all.filter(isSearchable).map(itemSearchDoc));
  const add = (refs: readonly string[], cap: number) => {
    for (const ref of refs) {
      if (selected.length >= cap) return;
      const item = draft.library.items.get(ref);
      if (item && !selected.includes(item)) selected.push(item);
    }
  };
  const pull = (query: string, cap: number) =>
    add(
      search(query, cap).map((hit) => hit.ref),
      cap,
    );
  const here = placeOf(PLAYER, draft.library, draft.state);
  const onStage = here
    ? [
        here,
        ...chars
          .filter((c) => placeOf(c.ref, draft.library, draft.state) === here)
          .map((c) => c.ref),
      ]
    : [];
  if (opening) {
    add(onStage, MAX_RELEVANT);
    pull(`${opening.startItem.text} ${opening.playerLine ?? ""}`, MAX_RELEVANT);
  } else {
    pull(
      actions.map((a) => formatActionForContext(a, draft.library)).join(" "),
      PLAYER_RELEVANT,
    );
    add(onStage, MAX_RELEVANT);
    pull(state.stories.at(-1)?.text ?? "", MAX_RELEVANT);
  }

  const playerRefs = [
    ...new Set([
      ...draft.state.players,
      ...actions.flatMap((a) => (a.character ? [a.character] : [])),
    ]),
  ];
  const playerLines = playerRefs
    .map((ref) => draft.library.items.get(ref))
    .filter((i): i is CharacterItem => i?.type === "character")
    .map((ch) => {
      const blurb = ch.text.trim() ? `: ${oneLine(ch.text, 300)}` : "";
      return `- ${ch.ref} (${oneLine(ch.name)})${blurb}`;
    });

  const createdLines = [...draft.state.created.keys()]
    .reverse()
    .map((ref) => draft.library.items.get(ref))
    .filter((i): i is Item => i !== undefined)
    .map(
      (i) =>
        `- ${i.ref} [${typeOf(i)}]: ${oneLine(i.name)}${i.type === "thing" && i.byOwner ? " [locked]" : ""}${secretTag(i.secret)}`,
    );

  const locationLines = buildLocationLines(
    draft.library,
    draft.library,
    draft.state,
    { showSecret: true },
  );
  const holdingLines = buildHoldingLines(
    draft.library,
    draft.library,
    draft.state,
    { showTags: true },
  );

  const newlySecretToPlayer = new Set<string>();
  for (const ref of draft.state.pendingFirstForPlayer) {
    const raw = baseLibrary.items.get(ref) ?? draft.state.created.get(ref);
    if (
      raw?.type === "thing" &&
      raw.secret &&
      openingStock(raw, PLAYER, draft.state) === 0
    ) {
      newlySecretToPlayer.add(ref);
    }
  }
  const pending = describeLogEventsForHost(
    draft.state.pendingForHost,
    draft.library,
    draft.state,
    newlySecretToPlayer,
  );
  const held = heldEventTriggers(draft);
  const events = eventsInReach(draft);
  const forbids = uniqueForbids(activeForbidTriggers(draft));

  const settleFirstBlock =
    held.length > 0
      ? [
          "# Settle first",
          "Confirm with settle whether each event actually happened in the turn noted (pick a case if it has cases and none is chosen yet):",
          ...held.map(({ trigger, held: info }) =>
            formatHeldLine(
              trigger,
              info,
              prevStepSentenceInTurn(trigger, info.turn, draft),
            ),
          ),
        ].join("\n")
      : undefined;

  const eventsBlock = section(
    "# Events",
    events.map(({ trigger, places }) => {
      const line = formatEventLine(trigger, {
        prevLateFired: isPrevTurnLateFired(trigger, draft),
      });
      return places
        ? `${line} [only once the player is ${formatEventPlaces(places, draft.library, true)}: call move in the same reply as settle]`
        : line;
    }),
    EVENTS_BUDGET,
    (n) => `... (${n} more events omitted)`,
  );

  const notNowBlock =
    forbids.length > 0
      ? section(
          "# Not now",
          [
            "Do not let these happen in the story while conditions hold:",
            ...forbids.map((f) => `- ${f.text}${secretTag(f.secret)}`),
          ],
          2_000,
          (n) => `... (${n} more restrictions omitted)`,
        )
      : undefined;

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
          return `- ${st.ref} (${oneLine(st.name)})${secretTag(st.secret)}: ${formatStateValues(st, draft, chars)}${extra}`;
        }),
      STATES_BUDGET,
    ),
    section("# Where everyone is", locationLines, PLACES_BUDGET),
    section("# Who has what", holdingLines, THINGS_BUDGET),
    section("# Created during play", createdLines, 1_500),
    buildNewlyAddedBlock(
      draft.state.pendingMineAdditions,
      draft.library,
      language,
    ),
    pending.mustHappen.length > 0
      ? `# Must happen\n${pending.mustHappen.join("\n")}`
      : undefined,
    pending.effects.length > 0
      ? `# Happened unseen\nAlready recorded. The players do not know of these; do not tell or hint at them:\n${pending.effects.join("\n")}`
      : undefined,
    pending.refused.length > 0
      ? `# Did not take effect\nThese events could not take effect; weave the failure naturally into the story:\n${pending.refused.join("\n")}`
      : undefined,
    settleFirstBlock,
    eventsBlock,
    notNowBlock,
    formatMaterial(selected, baseLibrary),
    draft.state.plan?.trim()
      ? `# Your plan\n${truncateText(neutralizeTags(draft.state.plan), 2_000)}`
      : undefined,
    opening
      ? `# Opening\n${truncateText(["Begin the story using the opening material above.", opening.playerLine ? neutralizeTags(opening.playerLine) : ""].filter(Boolean).join("\n"), 4_000)}`
      : `# Players' actions\n${truncateText(formatActions(actions, draft.library) || "(no player action)", 4_000)}`,
    opts.spokenLines,
    opts.mindReplies,
  ].filter((s): s is string => Boolean(s));

  return {
    messages: [
      { role: "system", text: buildHostSystemMessage(draft.library, language) },
      ...buildHistory(draft.state, draft.library),
      { role: "user", text: sections.join("\n\n") },
    ],
    held,
    events: events.flatMap((e) => (e.places ? [] : [e.trigger])),
  };
}
