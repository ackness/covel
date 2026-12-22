/** Host `look` tool: read one item/ability in full or search items, abilities and stories. */
import {
  formatSpecSummary,
  formatStateValues,
  formatValue,
  itemSearchDoc,
  neutralizeTags,
  truncateText,
  wrapPackageBlock,
} from "../context/index.js";
import { fieldsToJsonSchema, unresolved } from "../items/index.js";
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
import type { AbilityRegistry } from "./ability.js";

const LOOK_LIMIT = 8;
const LOOK_BUDGET = 6_000;

export interface LookContext {
  readonly draft: Draft;
  readonly state: GameState;
  readonly registry: AbilityRegistry;
  readonly activeAbilities: Set<string>;
}

function formatItem(
  item: Item,
  draft: Draft,
  chars: readonly CharacterItem[],
): string {
  const parts = [
    `${item.ref} (${neutralizeTags(item.name)}) [${item.type === "other" ? item.typeName : item.type}]${item.secret ? " [secret]" : ""}`,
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
  if (item.text) parts.push(neutralizeTags(item.text));
  if (Object.keys(item.data).length > 0)
    parts.push(`Data: ${formatValue(item.data)}`);
  return wrapPackageBlock(item.package, parts.join("\n"));
}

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

export function handleLook(input: Json, ctx: LookContext): string {
  if (!isRecord(input)) return "Error: look input must be an object.";
  const ref = typeof input.ref === "string" ? input.ref.trim() : "";
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const { draft, state, registry, activeAbilities } = ctx;
  const lib = draft.library;

  if (ref) {
    const ability = findAbility(lib, registry, ref);
    if (ability) {
      activeAbilities.add(ability.ref);
      const toolName = registry.toolNameOf.get(ability.ref) ?? ability.name;
      return truncateText(
        wrapPackageBlock(
          ability.package,
          `Ability: ${ability.ref} (tool: ${toolName})\nDescription: ${neutralizeTags(ability.description)}\nInput: ${formatValue(fieldsToJsonSchema(ability.input))}`,
        ),
        LOOK_BUDGET,
      );
    }

    const res = lib.resolve(ref);
    if (!res.ok) return formatUnresolved(unresolved("item", ref, res));

    const all = [...lib.items.values()];
    const chars = all.filter((i): i is CharacterItem => i.type === "character");
    const item = lib.items.get(res.ref)!;
    const blocks = [formatItem(item, draft, chars)];
    const aboutItems = lib.about(item.ref);
    if (aboutItems.length > 0)
      blocks.push(
        "About:\n" +
          aboutItems.map((a) => formatItem(a, draft, chars)).join("\n"),
      );
    if (item.type === "character") {
      const charStates = all.filter(
        (i): i is StateItem => i.type === "state" && i.each === "character",
      );
      if (charStates.length > 0) {
        blocks.push(
          "Character states:\n" +
            charStates
              .map(
                (st) =>
                  `- ${st.ref} (${neutralizeTags(st.name)})${st.secret ? " [secret]" : ""}: ${formatValue(draft.getWhole(st, item.ref))}`,
              )
              .join("\n"),
        );
      }
    }
    return truncateText(blocks.join("\n\n"), LOOK_BUDGET);
  }

  if (!query) return "Error: look requires either ref or query.";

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
    const key = `turn#${s.turn}`;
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
