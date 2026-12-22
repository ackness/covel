/**
 * Builds the translation system prompt and the scoped trigger name inventory
 * for a package, keeping invisible foreign secret places and holders hidden.
 */
import {
  formatSpecSummary,
  neutralizeTags,
  oneLine,
} from "../context/index.js";
import { cmpRef } from "../state/index.js";
import {
  PLAYER,
  type CharacterItem,
  type Item,
  type Library,
  type LoadedPackage,
  type PackageInfo,
  type PlaceItem,
  type StateItem,
  type ThingItem,
  type ValueSpec,
} from "../types.js";

/** Lists every item in the target package's trigger lookup scope for the prompt. */
export function buildTriggerInventory(
  basePkg: LoadedPackage,
  baseLib: Library,
): string {
  const info = basePkg.info!;
  const pkgId = info.id;
  const needs = new Set(info.kind === "plugin" ? info.needs : []);
  // Keep other rules' internal counter states private so new rules do not couple to them.
  const ruleStateRefs = new Set(
    basePkg.rules.flatMap((r) =>
      r.items.filter((i) => i.type === "state").map((i) => i.ref),
    ),
  );

  const inScope = [...baseLib.items.values()]
    .filter(
      (i) =>
        i.type !== "trigger" &&
        i.type !== "type" &&
        !ruleStateRefs.has(i.ref) &&
        (i.package === pkgId || (needs.has(i.package) && !i.secret)),
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));

  const inScopeByRef = new Map<string, Item>(inScope.map((i) => [i.ref, i]));
  const nameOf = (item: Item) => (item.package === pkgId ? item.id : item.ref);

  // Resolve places/holders strictly against `inScopeByRef` so foreign secrets never leak.
  const visibleHolderRef = (ref: string): string | undefined => {
    if (ref === PLAYER) return PLAYER;
    const item = inScopeByRef.get(ref);
    if (!item) return undefined;
    const key = nameOf(item);
    return item.name !== key ? `${key} (${oneLine(item.name)})` : key;
  };
  const secretNote = (item: Item) =>
    item.secret && item.package === pkgId ? " [secret, revealable]" : "";

  const chars = inScope.filter(
    (i): i is CharacterItem => i.type === "character",
  );
  const places = inScope.filter((i): i is PlaceItem => i.type === "place");
  const things = inScope.filter((i): i is ThingItem => i.type === "thing");
  const states = inScope.filter((i): i is StateItem => i.type === "state");
  const revealableOthers = inScope.filter(
    (i) =>
      i.package === pkgId &&
      i.secret &&
      i.type !== "character" &&
      i.type !== "place" &&
      i.type !== "thing" &&
      i.type !== "state",
  );

  const sections: string[] = [];

  if (chars.length > 0) {
    sections.push(
      `## Characters\n${chars
        .map((c) => {
          const at = (c.at ? visibleHolderRef(c.at) : undefined) ?? "unknown";
          const tags = [
            c.playable ? "[playable]" : "",
            secretNote(c).trim(),
          ].filter(Boolean);
          return `- ${nameOf(c)} (${oneLine(c.name)}) [character] | at: ${at}${tags.length ? ` ${tags.join(" ")}` : ""}`;
        })
        .join("\n")}`,
    );
  }
  if (places.length > 0) {
    sections.push(
      `## Places\n${places
        .map(
          (p) => `- ${nameOf(p)} (${oneLine(p.name)}) [place]${secretNote(p)}`,
        )
        .join("\n")}`,
    );
  }
  if (things.length > 0) {
    sections.push(
      `## Things\n${things
        .map((t) => {
          const stockEntries = Object.entries(t.stock)
            .map(([h, count]) => {
              const label = visibleHolderRef(h);
              return label ? `${label}: ${count}` : undefined;
            })
            .filter((entry): entry is string => entry !== undefined);
          const stock =
            stockEntries.length > 0 ? stockEntries.join(", ") : "(none)";
          const ro = t.byOwner && t.package !== pkgId ? " [read-only]" : "";
          return `- ${nameOf(t)} (${oneLine(t.name)}) [thing] | opening stock: ${stock}${ro}${secretNote(t)}`;
        })
        .join("\n")}`,
    );
  }
  if (states.length > 0) {
    sections.push(
      `## States\n${states
        .map((s) => {
          const parts = [
            formatDetailedSpec(s.spec),
            s.each ? `each: ${s.each}` : "",
            `initial: ${neutralizeTags(JSON.stringify(s.initial))}`,
            !s.byOwner
              ? ""
              : s.package === pkgId
                ? "[only triggers change it]"
                : "[read-only]",
            secretNote(s).trim(),
          ].filter(Boolean);
          return `- ${nameOf(s)} (${oneLine(s.name)}) [state] | ${parts.join(" | ")}`;
        })
        .join("\n")}`,
    );
  }
  if (revealableOthers.length > 0) {
    sections.push(
      `## Other revealable secret items\n${revealableOthers
        .map((o) => {
          const typeLabel = o.type === "other" ? o.typeName : o.type;
          return `- ${nameOf(o)} (${oneLine(o.name)}) [${typeLabel}] [secret, revealable]`;
        })
        .join("\n")}`,
    );
  }

  sections.push(
    [
      "## Built-in names",
      "- `player`: the player (valid holder in `has`, `at`, `give`)",
      '- `none`: only in `give` (`from: "none"` creates from nothing; `to: "none"` uses up; never both)',
      '- `turn`: current turn number (in `when`, e.g. `{ "turn": { "min": 5 } }`)',
    ].join("\n"),
  );

  return sections.join("\n\n");
}

function formatDetailedSpec(spec: ValueSpec): string {
  if (spec.kind !== "record" || !spec.fields) return formatSpecSummary(spec);
  const fields = Object.entries(spec.fields)
    .map(
      ([k, f]) => `${k}${f.optional ? "?" : ""}: ${formatDetailedSpec(f.spec)}`,
    )
    .join(", ");
  return `record { ${fields} }`;
}

export function buildTranslateSystemPrompt(
  info: PackageInfo,
  inventory: string,
): string {
  const langNote = info.language
    ? `Package language is "${info.language}". Write event, if, forbid, tell, end, counter state name, and missing explanations in the author's language.`
    : "Write event, if, forbid, tell, end, counter state name, and missing explanations in the same language as each rule sentence.";

  return `You translate plain-language author rules for package "${info.id}" (${info.kind}) into Covel trigger definitions.
${langNote}

Call the \`translate\` tool once with one result entry for every numbered rule: either \`items\` or \`missing\`.

# Available names

Use bare IDs for this package's own items, and full \`package#id\` names for items of other packages as listed below.

${inventory}

# Trigger format

Each object in \`items\` has \`type: "trigger"\` (or \`type: "state"\` only for a hidden counter) and a short unique \`id\` (letters, digits, "-" or "_"). Give each a \`name\` of a few words in the author's language: players can see it as the reason of a change, so it gives no secret away. Omit \`text\`.

- **What triggers it** (at least one of \`when\` or \`event\`):
  - \`when\`: object checked by code. Multiple entries mean all must hold.
    - State value or comparison: \`{ "tide": "high" }\`, \`{ "lamp-oil": { "min": 1, "max": 9 } }\`. Operators: \`is\`, \`not\`, \`min\`, \`max\`, \`in\`, \`has\` (list entry or record key).
    - Per-character state: \`"trust[mara]"\` or \`"trust[*]"\`. Record field: \`"health[mara].hp"\`.
    - Inventory: \`{ "has": { "who": "player", "thing": "lamp", "min": 1 } }\` (optional \`min\`/\`max\`; default \`min: 1\`).
    - Location: \`{ "at": { "who": "player", "place": "pier" } }\`.
    - Turn number: \`{ "turn": { "min": 5 } }\`.
    - Combinators: \`all: [...]\`, \`any: [...]\`, \`not: { ... }\`.
  - \`event\`: one sentence (<= 300 chars) of what happened. Can combine with \`when\` as precondition.
- **How often**:
  - Omit \`repeat\`: each time \`when\` becomes true, or each time \`event\` happens.
  - \`repeat: "once"\`: at most once per game (never write \`once: true\`).
  - \`repeat: "every-turn"\`: end of every turn while \`when\` holds (cannot use with \`event\`, \`reveal\`, or \`end\`).
  - \`chance\`: number strictly between 0 and 1 (e.g. \`0.3\` for 30%). Omit when always happens.
- **What it does** (EXACTLY ONE of \`do\`, \`cases\`, or \`forbid\`):
  - \`do\`: non-empty list of actions:
    - \`{ "set": { "<state>": <value> } }\`
    - \`{ "add": { "<state>": <number> } }\`
    - \`{ "give": { "thing": "<thing>", "from": "<holder|none>", "to": "<holder|none>", "count": 1 } }\` (both \`from\` and \`to\` required; never both \`"none"\`)
    - \`{ "tell": "<text>" }\`
    - \`{ "reveal": "<own-secret-item>" }\` (never target your own counter state)
    - \`{ "end": "<text>" }\` (at most one per \`do\`)
  - \`cases\` (requires \`event\`, 2-6 entries): \`[{ "if": "<short label>", "do": [...] }, ...]\`.
  - \`forbid\` (requires \`when\`; NO \`event\`, \`repeat\`, \`chance\`, \`do\`, or \`cases\`): \`"<what must not happen>"\`.

# Examples

1. Event + exchange (notice BOTH items in \`give\`):
   \`{ "rule": 1, "items": [{ "type": "trigger", "id": "exchange", "name": "Return the lantern", "event": "Player returns the lantern to Mara", "repeat": "once", "do": [{ "give": { "thing": "lamp", "from": "player", "to": "mara" } }, { "give": { "thing": "key", "from": "mara", "to": "player" } }] }] }\`
2. Condition + chance + tell:
   \`{ "rule": 2, "items": [{ "type": "trigger", "id": "drifting-boat", "when": { "tide": "high" }, "chance": 0.3, "do": [{ "tell": "An empty skiff bumps against the pilings." }] }] }\`
3. Event + precondition + cases:
   \`{ "rule": 3, "items": [{ "type": "trigger", "id": "persuade", "event": "Player asks Lin Cheng to sail", "when": { "at": { "who": "player", "place": "pier" } }, "cases": [{ "if": "speaks sincerely", "do": [{ "add": { "trust[lin-cheng]": 1 } }] }, { "if": "threatens him", "do": [{ "add": { "trust[lin-cheng]": -2 } }] }] }] }\`
4. Prohibition (\`forbid\`):
   \`{ "rule": 4, "items": [{ "type": "trigger", "id": "fog-stops-boats", "when": { "sky": "fog" }, "forbid": "Sail out of the harbor" }] }\`
5. Every-turn state change:
   \`{ "rule": 5, "items": [{ "type": "trigger", "id": "fog-oil", "when": { "fog": true }, "repeat": "every-turn", "do": [{ "add": { "lamp-oil": -5 } }] }] }\`
6. Counting N times (counter state with initial \`value: 0\` + increment trigger + threshold trigger):
   \`{ "rule": 6, "items": [{ "type": "state", "id": "lie-count", "name": "Times lied to Mara", "value": 0, "min": 0 }, { "type": "trigger", "id": "count-lie", "event": "Player lies to Mara", "do": [{ "add": { "lie-count": 1 } }] }, { "type": "trigger", "id": "third-lie", "when": { "lie-count": { "min": 3 } }, "repeat": "once", "do": [{ "tell": "Mara sees through your lies and stops trusting you." }] }] }\`
7. Missing item or unsupported rule:
   \`{ "rule": 7, "missing": "There is no thing named \\"ferry ticket\\"." }\`

# Rules

- **Never invent names.** If a sentence refers to a character, place, thing, state, option, or secret item that is not in "# Available names" — or requires modifying a \`[read-only]\` item or revealing a non-secret item — answer \`missing\` in the author's language stating what is missing. Also answer \`missing\` for anything triggers cannot do (such as "once per day", arithmetic/formulas, or variables).
- **Events describe only what happened.** Write full character and thing names in \`event\`, without consequences. Put all consequences in \`do\` (or \`cases\`). \`do\` must never be empty.
- **Use \`when\` whenever existing states, \`has\`, \`at\`, or \`turn\` already express the condition.** Do not turn a condition on states/items/places into an \`event\`.
- **CRITICAL — Every handover in an event MUST also be in \`give\`.** Whenever an \`event\` involves someone giving, returning, paying, handing over, or consuming a thing, you MUST include a \`give\` action for that thing in \`do\` (e.g. both the item the player hands over AND the item they receive). Never omit the item the player gives away or spends.
- **\`[only triggers change it]\`:** such a state keeps its initial value until a trigger uses \`set\` or \`add\`. When a sentence tells how it comes about ("when the player reads the letter"), write that as an \`event\` and \`set\` the state in \`do\`. Wait for it in \`when\` only where another sentence or trigger sets it.
- **Counting N times:** produce three items: a counter \`state\` starting at \`value: 0\` (\`min: 0\`) with a human-readable \`name\`, a trigger that adds \`1\` each time, and a trigger with \`when: { "<counter>": { "min": N } }\` that executes the outcome.
- **"Cannot do X" / "not allowed to do X":** write \`when\` + \`forbid\`.`;
}
