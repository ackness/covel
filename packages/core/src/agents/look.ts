/** Host `look` tool: read an item, state path, call runtime or story, or search everything. */
import {
  oneLine,
  fitFairShare,
  fitPackageBlock,
  fitStoryBlock,
  formatHeldList,
  formatHolderLabel,
  formatPlaceLabel,
  formatSpecSummary,
  formatStateValues,
  formatValue,
  itemSearchDoc,
  neutralizeTags,
  truncateText,
  wrapPackageBlock,
} from "../context/index.js";
import { fieldsToJsonSchema, locate, unresolved } from "../items/index.js";
import { createSearch, type SearchDoc } from "../search.js";
import {
  cmpRef,
  formatUnresolved,
  heldBy,
  holdersOf,
  placeOf,
  type Draft,
  type GameState,
} from "../state/index.js";
import {
  PLAYER,
  type CharacterItem,
  type Item,
  type Json,
  type Library,
  type Runtime,
  type StateItem,
} from "../types.js";
import { isRecord } from "../values.js";
import { isRunnableRuntime, type RuntimeRegistry } from "./runtimes.js";
import { formatLookMemory } from "./acts.js";

const LOOK_LIMIT = 8;
const LOOK_BUDGET = 6_000;
const TURN_REF = /^turn\s+(\d+)$/i;

export interface LookContext {
  readonly draft: Draft;
  readonly state: GameState;
  readonly registry: RuntimeRegistry;
  readonly activeRuntimes: Set<string>;
}

type LookPart =
  | { readonly kind: "pkg"; readonly id: string; readonly body: string }
  | { readonly kind: "text"; readonly text: string };

function itemBody(
  item: Item,
  draft: Draft,
  chars: readonly CharacterItem[],
  extra?: string,
): string {
  const locked = item.type === "thing" && item.byOwner ? " [locked]" : "";
  const secret = item.secret ? " [secret]" : "";
  const parts = [
    `${item.ref} (${oneLine(item.name)}) [${item.type === "other" ? item.typeName : item.type}]${locked}${secret}`,
  ];
  if (item.type === "playbook" && item.summary)
    parts.push(`Summary: ${neutralizeTags(item.summary)}`);
  if (item.type === "character" && item.acts)
    parts.push(`Acts: ${neutralizeTags(item.acts)}`);
  if (item.type === "state") {
    parts.push(
      `Spec: ${formatSpecSummary(item.spec)}${item.each ? ` | each ${item.each}` : ""}${item.byOwner ? " | locked" : ""}`,
    );
    if (item.rule) parts.push(`Rule: ${neutralizeTags(item.rule)}`);
    parts.push(`Value: ${formatStateValues(item, draft, chars)}`);
  }
  if (extra) parts.push(extra);
  if (item.text) parts.push(neutralizeTags(item.text));
  if (Object.keys(item.data).length > 0)
    parts.push(`Data: ${formatValue(item.data)}`);
  return parts.join("\n");
}

const fitLookParts = (parts: readonly LookPart[], budget: number): string =>
  fitFairShare(
    parts,
    (p) =>
      p.kind === "pkg" ? wrapPackageBlock(p.id, p.body).length : p.text.length,
    (p, share) =>
      p.kind === "pkg"
        ? fitPackageBlock(p.id, p.body, {}, share)
        : truncateText(p.text, share),
    budget,
  ).join("\n\n");

function findCallRuntime(
  lib: Library,
  reg: RuntimeRegistry,
  raw: string,
): Runtime | undefined {
  const direct = reg.byToolName.get(raw);
  if (direct) return direct;
  const res = lib.resolveRuntime(raw);
  if (!res.ok) return undefined;
  const rt = lib.runtimes.get(res.ref);
  return rt?.at === "call" && isRunnableRuntime(rt) ? rt : undefined;
}

function pushAbout(
  parts: LookPart[],
  lib: Library,
  targetRef: string,
  draft: Draft,
  chars: readonly CharacterItem[],
): void {
  const about = lib.about(targetRef);
  if (about.length === 0) return;
  parts.push({ kind: "text", text: "About:" });
  for (const a of about)
    parts.push({ kind: "pkg", id: a.package, body: itemBody(a, draft, chars) });
}

function readRef(ref: string, ctx: LookContext): string {
  const { draft, state, registry, activeRuntimes } = ctx;
  const lib = draft.library;

  // Earlier story ref: "turn 3" (same name search returns).
  const turnMatch = TURN_REF.exec(ref);
  if (turnMatch) {
    const turnNum = Number(turnMatch[1]);
    const story = state.stories.find((s) => s.turn === turnNum);
    if (!story) return `Not found: "${ref}".`;
    const sum = state.summaries.get(turnNum);
    const prefix = sum
      ? `Summary: ${truncateText(neutralizeTags(sum), 1_000, "...")}\n\n`
      : "";
    return `${prefix}${fitStoryBlock(story.turn, story.text, LOOK_BUDGET - prefix.length)}`;
  }

  const all = [...lib.items.values()];
  const chars = all.filter((i): i is CharacterItem => i.type === "character");
  const hasPlaces = all.some((i) => i.type === "place");
  const hasThings = all.some((i) => i.type === "thing");
  const parts: LookPart[] = [];

  const playerKeyword = ref.toLowerCase() === PLAYER;
  const res = playerKeyword ? undefined : lib.resolve(ref);
  const loc =
    res && !res.ok && (ref.includes("[") || ref.includes("."))
      ? locate(lib, ref)
      : undefined;

  if (playerKeyword) {
    if (hasPlaces || hasThings) {
      const details = [formatHolderLabel(PLAYER, lib, draft.state, true)];
      if (hasPlaces)
        details.push(
          `At: ${formatPlaceLabel(placeOf(PLAYER, lib, draft.state), lib, true)}`,
        );
      if (hasThings) {
        const carried = heldBy(PLAYER, lib, draft.state);
        details.push(
          `Carrying: ${carried.length > 0 ? formatHeldList(carried, true) : "nothing"}`,
        );
      }
      parts.push({ kind: "text", text: details.join("\n") });
    } else {
      const primary = draft.state.players[0];
      const ch = primary ? lib.items.get(primary) : undefined;
      parts.push(
        ch
          ? { kind: "pkg", id: ch.package, body: itemBody(ch, draft, chars) }
          : { kind: "text", text: "player: no character chosen yet." },
      );
    }
  } else if (res?.ok) {
    const item = lib.items.get(res.ref)!;
    parts.push({
      kind: "pkg",
      id: item.package,
      body: itemBody(item, draft, chars),
    });
    pushAbout(parts, lib, item.ref, draft, chars);
    if (item.type === "character") {
      const details: string[] = [];
      if (hasPlaces) {
        details.push(
          `At: ${formatPlaceLabel(placeOf(item.ref, lib, draft.state), lib, true)}`,
        );
      }
      if (hasThings) {
        const carried = heldBy(item.ref, lib, draft.state);
        details.push(
          `Carrying: ${carried.length > 0 ? formatHeldList(carried, true) : "nothing"}`,
        );
      }
      if (details.length > 0)
        parts.push({ kind: "text", text: details.join("\n") });

      const charStates = all.filter(
        (i): i is StateItem => i.type === "state" && i.each === "character",
      );
      if (charStates.length > 0) {
        parts.push({
          kind: "text",
          text:
            "Character states:\n" +
            charStates
              .map(
                (st) =>
                  `- ${st.ref} (${oneLine(st.name)})${st.secret ? " [secret]" : ""}: ${formatValue(draft.read(st, item.ref))}`,
              )
              .join("\n"),
        });
      }
      const memory = item.acts && formatLookMemory(item.ref, draft);
      if (memory) parts.push({ kind: "text", text: memory });
    } else if (item.type === "place") {
      const primary = draft.state.players[0];
      const people: string[] = [];
      if (placeOf(PLAYER, lib, draft.state) === item.ref)
        people.push(formatHolderLabel(PLAYER, lib, draft.state, true));
      for (const ch of [...chars].sort((a, b) => cmpRef(a.ref, b.ref))) {
        if (ch.ref === primary) continue;
        if (placeOf(ch.ref, lib, draft.state) === item.ref)
          people.push(formatHolderLabel(ch.ref, lib, draft.state, true));
      }
      const details = [
        `People here: ${people.length > 0 ? people.join(", ") : "nobody"}`,
      ];
      if (hasThings) {
        const here = heldBy(item.ref, lib, draft.state);
        details.push(
          `Things here: ${here.length > 0 ? formatHeldList(here, true) : "nothing"}`,
        );
      }
      parts.push({ kind: "text", text: details.join("\n") });
    } else if (item.type === "thing") {
      const holders = holdersOf(item, lib, draft.state);
      parts.push({
        kind: "text",
        text: `Held by: ${holders.length > 0 ? holders.map((h) => `${formatHolderLabel(h.holder, lib, draft.state, true)} x${h.count}`).join(", ") : "nobody"}`,
      });
    }
  } else if (loc?.ok) {
    const extra =
      loc.key !== "*"
        ? (() => {
            const val = draft.read(loc.state, loc.key, loc.path);
            return `${neutralizeTags(ref)}: ${val === undefined ? "empty" : formatValue(val)}`;
          })()
        : undefined;
    parts.push({
      kind: "pkg",
      id: loc.state.package,
      body: itemBody(loc.state, draft, chars, extra),
    });
    pushAbout(parts, lib, loc.state.ref, draft, chars);
  }

  const rt = findCallRuntime(lib, registry, ref);
  if (rt) {
    activeRuntimes.add(rt.ref);
    const toolName = registry.toolNameOf.get(rt.ref) ?? rt.id;
    parts.push({
      kind: "pkg",
      id: rt.package,
      body: `Runtime: ${rt.ref} (tool: ${toolName})\nDescription: ${neutralizeTags(rt.description ?? "")}\nInput: ${formatValue(fieldsToJsonSchema(rt.input))}`,
    });
  }

  if (parts.length > 0) return fitLookParts(parts, LOOK_BUDGET);
  if (loc && !loc.ok) return formatUnresolved(loc);
  return res && !res.ok ? formatUnresolved(unresolved("item", ref, res)) : "";
}

export function handleLook(input: Json, ctx: LookContext): string {
  if (!isRecord(input)) return "Error: look input must be an object.";
  const ref = typeof input.ref === "string" ? input.ref.trim() : "";
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (ref) return readRef(ref, ctx);
  if (!query) return "Error: look requires either ref or query.";

  const { draft, state, activeRuntimes } = ctx;
  const lib = draft.library;
  const docs: SearchDoc[] = [];
  const meta = new Map<
    string,
    { type: string; secret: boolean; excerpt: string; runtime?: string }
  >();

  for (const item of lib.items.values()) {
    if (item.type === "runtime") continue;
    const doc = itemSearchDoc(item);
    docs.push(doc);
    meta.set(item.ref, {
      type: item.type === "other" ? item.typeName : item.type,
      secret: item.secret,
      excerpt: doc.text || item.name,
    });
  }
  for (const rt of lib.runtimes.values()) {
    if (rt.at !== "call" || !isRunnableRuntime(rt)) continue;
    const key = `runtime:${rt.ref}`;
    const desc = rt.description ?? "";
    docs.push({ ref: key, title: rt.id, text: desc });
    meta.set(key, {
      type: "runtime",
      secret: false,
      excerpt: desc,
      runtime: rt.ref,
    });
  }
  for (const s of state.stories) {
    const key = `turn ${s.turn}`;
    const sum = state.summaries.get(s.turn) ?? "";
    docs.push({
      ref: key,
      title: `Turn ${s.turn}`,
      text: sum ? `${sum}\n${s.text}` : s.text,
    });
    meta.set(key, { type: "story", secret: false, excerpt: sum || s.text });
  }

  const hits = createSearch(docs)(query, LOOK_LIMIT);
  if (hits.length === 0) return `No matches for "${query}".`;
  return truncateText(
    hits
      .map((hit) => {
        const info = meta.get(hit.ref)!;
        if (info.runtime) activeRuntimes.add(info.runtime);
        const excerpt = truncateText(
          neutralizeTags(info.excerpt).replace(/\s+/g, " "),
          160,
          "...",
        );
        return `- ${info.runtime ?? hit.ref} [${info.type}]${info.secret ? " [secret]" : ""}: ${excerpt}`;
      })
      .join("\n"),
    LOOK_BUDGET,
  );
}
