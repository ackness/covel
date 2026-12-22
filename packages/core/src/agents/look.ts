/** Host `look` tool: read an item, state path, ability or story, or search everything. */
import {
  capName,
  fitFairShare,
  fitPackageBlock,
  fitStoryBlock,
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
  formatUnresolved,
  type Draft,
  type GameState,
} from "../state/index.js";
import type {
  Ability,
  CharacterItem,
  Item,
  Json,
  Library,
  StateItem,
} from "../types.js";
import { isRecord } from "../values.js";
import type { AbilityRegistry } from "./abilities.js";

const LOOK_LIMIT = 8;
const LOOK_BUDGET = 6_000;
const TURN_REF = /^turn\s+(\d+)$/i;

export interface LookContext {
  readonly draft: Draft;
  readonly state: GameState;
  readonly registry: AbilityRegistry;
  readonly activeAbilities: Set<string>;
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
  const parts = [
    `${item.ref} (${capName(item.name)}) [${item.type === "other" ? item.typeName : item.type}]${item.secret ? " [secret]" : ""}`,
  ];
  if (item.type === "playbook" && item.summary)
    parts.push(`Summary: ${neutralizeTags(item.summary)}`);
  if (item.type === "state") {
    parts.push(
      `Spec: ${formatSpecSummary(item.spec)}${item.each ? ` | each ${item.each}` : ""}${item.byCode ? " | by code only" : ""}`,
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

function findAbility(
  lib: Library,
  reg: AbilityRegistry,
  raw: string,
): Ability | undefined {
  const direct = reg.byToolName.get(raw);
  if (direct) return direct;
  const res = lib.resolveAbility(raw);
  return res.ok ? lib.abilities.get(res.ref) : undefined;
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
  const { draft, state, registry, activeAbilities } = ctx;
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
  const parts: LookPart[] = [];

  const res = lib.resolve(ref);
  const loc =
    !res.ok && (ref.includes("[") || ref.includes("."))
      ? locate(lib, ref)
      : undefined;

  if (res.ok) {
    const item = lib.items.get(res.ref)!;
    parts.push({
      kind: "pkg",
      id: item.package,
      body: itemBody(item, draft, chars),
    });
    pushAbout(parts, lib, item.ref, draft, chars);
    if (item.type === "character") {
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
                  `- ${st.ref} (${neutralizeTags(st.name)})${st.secret ? " [secret]" : ""}: ${formatValue(draft.read(st, item.ref))}`,
              )
              .join("\n"),
        });
      }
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

  const ability = findAbility(lib, registry, ref);
  if (ability) {
    activeAbilities.add(ability.ref);
    const toolName = registry.toolNameOf.get(ability.ref) ?? ability.name;
    parts.push({
      kind: "pkg",
      id: ability.package,
      body: `Ability: ${ability.ref} (tool: ${toolName})\nDescription: ${neutralizeTags(ability.description)}\nInput: ${formatValue(fieldsToJsonSchema(ability.input))}`,
    });
  }

  if (parts.length > 0) return fitLookParts(parts, LOOK_BUDGET);
  if (loc && !loc.ok) return formatUnresolved(loc);
  return !res.ok ? formatUnresolved(unresolved("item", ref, res)) : "";
}

export function handleLook(input: Json, ctx: LookContext): string {
  if (!isRecord(input)) return "Error: look input must be an object.";
  const ref = typeof input.ref === "string" ? input.ref.trim() : "";
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (ref) return readRef(ref, ctx);
  if (!query) return "Error: look requires either ref or query.";

  const { draft, state, activeAbilities } = ctx;
  const lib = draft.library;
  const docs: SearchDoc[] = [];
  const meta = new Map<
    string,
    { type: string; secret: boolean; excerpt: string; ability?: string }
  >();

  for (const item of lib.items.values()) {
    const doc = itemSearchDoc(item);
    docs.push(doc);
    meta.set(item.ref, {
      type: item.type === "other" ? item.typeName : item.type,
      secret: item.secret,
      excerpt: doc.text || item.name,
    });
  }
  for (const a of lib.abilities.values()) {
    const key = `ability:${a.ref}`;
    docs.push({ ref: key, title: a.name, text: a.description });
    meta.set(key, {
      type: "ability",
      secret: false,
      excerpt: a.description,
      ability: a.ref,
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
        if (info.ability) activeAbilities.add(info.ability);
        const excerpt = truncateText(
          neutralizeTags(info.excerpt).replace(/\s+/g, " "),
          160,
          "...",
        );
        return `- ${info.ability ?? hit.ref} [${info.type}]${info.secret ? " [secret]" : ""}: ${excerpt}`;
      })
      .join("\n"),
    LOOK_BUDGET,
  );
}
