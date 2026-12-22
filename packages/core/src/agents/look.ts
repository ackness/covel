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
import type { CoreDeps, SearchDoc } from "../deps.js";
import { resolveItem, type Draft, type GameState } from "../state/index.js";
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
  readonly deps: CoreDeps;
  readonly registry: AbilityRegistry;
  readonly activeAbilities: Set<string>;
}

function formatFullItem(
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
  const hit = reg.byToolName.get(raw) ?? lib.abilities.get(raw);
  if (hit) return hit;
  const byName = [...lib.abilities.values()].filter((a) => a.name === raw);
  return byName.length === 1 ? byName[0] : undefined;
}

export function handleLook(input: Json, ctx: LookContext): string {
  if (!isRecord(input)) return "Error: look input must be an object.";
  const ref = typeof input.ref === "string" ? input.ref.trim() : "";
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const { draft, state, deps, registry, activeAbilities } = ctx;

  if (ref) {
    const ability = findAbility(draft.library, registry, ref);
    if (ability) {
      activeAbilities.add(ability.ref);
      const toolName = registry.toolNameOf.get(ability.ref) ?? ability.name;
      return truncateText(
        wrapPackageBlock(
          ability.package,
          [
            `Ability: ${ability.ref} (tool: ${toolName})`,
            `Description: ${neutralizeTags(ability.description)}`,
            `Input: ${formatValue(deps.fieldsToJsonSchema(ability.input))}`,
          ].join("\n"),
        ),
        LOOK_BUDGET,
      );
    }

    const res = resolveItem(draft.library, draft.state.created, ref, {
      lenient: true,
    });
    if (!res.ok) {
      if (res.reason === "ambiguous")
        return `Ambiguous ref "${ref}". Use one of: ${res.candidates.join(", ")}`;
      const hint =
        res.candidates.length > 0
          ? ` Did you mean: ${res.candidates.join(", ")}?`
          : "";
      return `Not found: "${ref}".${hint}`;
    }

    const all = draft.allItems();
    const chars = all.filter((i): i is CharacterItem => i.type === "character");
    const item = draft.getItem(res.ref)!;
    const blocks = [formatFullItem(item, draft, chars)];
    const aboutItems = draft.about(item.ref);
    if (aboutItems.length > 0) {
      blocks.push(
        "About:\n" +
          aboutItems.map((a) => formatFullItem(a, draft, chars)).join("\n"),
      );
    }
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

  if (query) {
    const docs: SearchDoc[] = [];
    const meta = new Map<
      string,
      { type: string; secret: boolean; excerpt: string; ability?: string }
    >();

    for (const item of draft.allItems()) {
      const doc = itemSearchDoc(item);
      docs.push(doc);
      meta.set(item.ref, {
        type: item.type === "other" ? item.typeName : item.type,
        secret: item.secret,
        excerpt: doc.text || item.name,
      });
    }
    for (const a of draft.library.abilities.values()) {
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

    const hits = deps.createSearch(docs)(query, LOOK_LIMIT);
    if (hits.length === 0) return `No matches for "${query}".`;
    const lines = hits.map((hit) => {
      const info = meta.get(hit.ref)!;
      if (info.ability) activeAbilities.add(info.ability);
      const display = info.ability ?? hit.ref;
      const excerpt = truncateText(
        neutralizeTags(info.excerpt).replace(/\s+/g, " "),
        160,
        "...",
      );
      return `- ${display} [${info.type}]${info.secret ? " [secret]" : ""}: ${excerpt}`;
    });
    return truncateText(lines.join("\n"), LOOK_BUDGET);
  }

  return "Error: look requires either ref or query.";
}
