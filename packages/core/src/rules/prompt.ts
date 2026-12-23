/**
 * Builds the translation system prompt and the scoped trigger name inventory
 * for a package, keeping invisible foreign secret places and holders hidden.
 */
import {
  formatSpecSummary,
  neutralizeTags,
  oneLine,
} from "../context/index.js";
import { ruleCounterRefs } from "../items/index.js";
import { cmpRef } from "../state/index.js";
import {
  PLAYER,
  type CharacterItem,
  type Item,
  type Library,
  type LoadedPackage,
  type LoadedRule,
  type PackageInfo,
  type PlaceItem,
  type StateItem,
  type ThingItem,
  type TriggerItem,
  type TypeItem,
  type ValueSpec,
} from "../types.js";
import {
  describeRuleItems,
  mentionsAnySecret,
  pickPlainLanguage,
  secretLabel,
} from "./describe.js";

/** Lists every item in the target package's trigger lookup scope for the prompt. */
export function buildTriggerInventory(
  basePkg: LoadedPackage,
  baseLib: Library,
): string {
  const info = basePkg.info!;
  const pkgId = info.id;
  const needs = new Set(info.kind === "plugin" ? info.needs : []);
  // Keep other rules' internal counter states private so new rules do not couple to them.
  const ruleStateRefs = ruleCounterRefs(basePkg);

  const inScope = [...baseLib.items.values()]
    .filter(
      (i) =>
        i.type !== "trigger" &&
        i.type !== "type" &&
        i.type !== "view" &&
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
            c.acts && c.package === pkgId ? "[acts]" : "",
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
          return `- ${nameOf(t)} (${oneLine(t.name)}) [thing] | opening stock: ${stock}${secretNote(t)}`;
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
            s.byOwner ? "[only triggers change it]" : "",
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

/**
 * Lists public ordinary world triggers that a plugin in `needs` can target with
 * `replaces`. For multi-trigger counting rules, omits internal counter-increment
 * triggers and shows only the outcome trigger. Any sentence mentioning a secret
 * item (or any hand-written trigger without a sentence) falls back to secret-redacted
 * plain language.
 */
export function buildReplaceableWorldRules(
  basePkg: LoadedPackage,
  withPackages: readonly LoadedPackage[],
  baseLib: Library,
  originals: ReadonlyMap<string, TriggerItem>,
): string {
  const info = basePkg.info;
  if (!info || info.kind !== "plugin") return "";
  const needs = new Set(info.needs);
  const worlds = withPackages
    .filter((p) => p.info?.kind === "world" && needs.has(p.info.id))
    .sort((a, b) => cmpRef(a.info!.id, b.info!.id));
  if (worlds.length === 0) return "";

  const lines: string[] = [];
  for (const worldPkg of worlds) {
    const worldId = worldPkg.info!.id;
    const worldAllItems: Item[] = [
      ...worldPkg.items,
      ...[...baseLib.items.values()].filter((i) => i.package === worldId),
    ];

    const ruleByTriggerRef = new Map<string, LoadedRule>();
    const skippedCounterHelpers = new Set<string>();
    for (const rule of worldPkg.rules) {
      if (rule.status !== "confirmed") continue;
      const counters = new Set(
        rule.items.filter((i) => i.type === "state").map((i) => i.ref),
      );
      const triggers = rule.items.filter(
        (i): i is TriggerItem => i.type === "trigger",
      );
      for (const t of triggers) ruleByTriggerRef.set(t.ref, rule);
      if (counters.size > 0 && triggers.length > 1) {
        const helpers = triggers.filter((t) => {
          const actions = t.outcomes.flatMap((o) => o.do);
          return (
            actions.length > 0 &&
            actions.every(
              (a) =>
                (a.kind === "set" || a.kind === "add") &&
                (counters.has(a.state) ||
                  counters.has(`${worldId}#${a.state}`)),
            )
          );
        });
        if (helpers.length < triggers.length) {
          for (const h of helpers) skippedCounterHelpers.add(h.ref);
        }
      }
    }

    const candidates = [...originals.values()]
      .filter(
        (t) =>
          t.package === worldId &&
          !t.secret &&
          t.each === undefined &&
          !skippedCounterHelpers.has(t.ref),
      )
      .sort((a, b) => cmpRef(a.ref, b.ref));

    const lang = pickPlainLanguage(
      info.language ?? worldPkg.info!.language,
      worldPkg.info!.name,
    );
    const hiddenLabel = secretLabel(lang);

    const hasPrivateTell = (t: TriggerItem) =>
      t.outcomes.some((o) =>
        o.do.some((a) => a.kind === "tell" && a.to !== undefined),
      );
    for (const tr of candidates) {
      const safeName = mentionsAnySecret(tr.name, worldAllItems)
        ? hiddenLabel
        : oneLine(tr.name);
      const rule = ruleByTriggerRef.get(tr.ref);
      const canUseSentence =
        rule !== undefined &&
        !rule.secret &&
        !hasPrivateTell(tr) &&
        !rule.items.some((i) => i.type === "trigger" && hasPrivateTell(i)) &&
        !mentionsAnySecret(rule.sentence, worldAllItems);
      if (canUseSentence) {
        lines.push(
          `- ${tr.ref} (${neutralizeTags(safeName)}): ${neutralizeTags(oneLine(rule.sentence))}`,
        );
      } else {
        const plain = describeRuleItems([tr], {
          library: baseLib,
          package: worldPkg,
          packageId: worldId,
          language: lang,
          redactSecrets: true,
        });
        const indented = plain
          .split("\n")
          .map((l) => `  ${neutralizeTags(l)}`)
          .join("\n");
        lines.push(`- ${tr.ref} (${neutralizeTags(safeName)}):\n${indented}`);
      }
    }
  }

  return lines.length > 0
    ? `## Replaceable world rules\n${lines.join("\n")}`
    : "";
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

const WHEN_FORMAT = [
  "  - `when`: object checked by code. Multiple entries mean all must hold.",
  '    - State value or comparison: `{ "tide": "high" }`, `{ "lamp-oil": { "min": 1, "max": 9 } }`. Operators: `is`, `not`, `min`, `max`, `in`, `has` (list entry or record key).',
  '    - Per-character state: `"trust[mara]"` or `"trust[*]"`. Record field: `"health[mara].hp"`.',
  '    - Inventory: `{ "has": { "who": "player", "thing": "lamp", "min": 1 } }` (optional `min`/`max`; default `min: 1`).',
  '    - Location: `{ "at": { "who": "player", "place": "pier" } }`.',
  '    - Turn number: `{ "turn": { "min": 5 } }`.',
  "    - Combinators: `all: [...]`, `any: [...]`, `not: { ... }`.",
].join("\n");

const doActionsFormat = (forRule: boolean, hasOwnActs = false) =>
  [
    '    - `{ "set": { "<state>": <value> } }` (replaces the whole value; a list cannot be added to, so answer `missing` when a sentence needs that)',
    '    - `{ "add": { "<state>": <number> } }`',
    '    - `{ "give": { "thing": "<thing>", "from": "<holder|none>", "to": "<holder|none>", "count": 1 } }` (both `from` and `to` required; never both `"none"`)',
    '    - `{ "tell": "<text>" }`',
    ...(hasOwnActs
      ? [
          '    - `{ "tell": "<text>", "to": "<own-acts-character>" }` (privately tells one of this package\'s `[acts]` characters something only they know; never use `to` for characters without `[acts]` or from another package)',
        ]
      : []),
    forRule
      ? '    - `{ "reveal": "<own-secret-item>" }` (never target your own counter state)'
      : '    - `{ "reveal": "<own-secret-item>" }`',
    '    - `{ "end": "<text>" }` (at most one per `do`)',
  ].join("\n");

function formatOwnEventTables(tables: readonly TypeItem[]): string {
  if (tables.length === 0) return "";
  const lines = tables
    .slice()
    .sort((a, b) => cmpRef(a.ref, b.ref))
    .map((t) => {
      const ev = Object.entries(t.fields).find(([, f]) => f.means === "event");
      const effs = Object.entries(t.fields)
        .filter(([, f]) => f.means === "effect")
        .map(([k]) => `\`${k}\``);
      const evKind = ev?.[1].spec.kind === "list" ? "event list" : "event";
      const effPart =
        effs.length > 0 ? `; effect field(s): ${effs.join(", ")}` : "";
      return `- \`${t.id}\` (${oneLine(t.name)}): event field \`${ev![0]}\` (${evKind})${effPart}`;
    });
  return `## Own tables with event fields (for \`each\` triggers)\n${lines.join("\n")}`;
}

export function buildTranslateSystemPrompt(
  info: PackageInfo,
  inventory: string,
  replaceableRules = "",
  hasOwnActs = false,
  ownEventTables: readonly TypeItem[] = [],
): string {
  const langNote = info.language
    ? `Package language is "${info.language}". Write event, if, forbid, tell, end, counter state name, and missing explanations in the author's language.`
    : "Write event, if, forbid, tell, end, counter state name, and missing explanations in the same language as each rule sentence.";
  const hasReplaces = replaceableRules.trim().length > 0;
  const ownTablesSection = formatOwnEventTables(ownEventTables);
  const hasEach = ownTablesSection.length > 0;
  const fullInventory = [inventory, replaceableRules, ownTablesSection]
    .filter((s) => s.trim().length > 0)
    .join("\n\n");
  const replacesFormatLine = hasReplaces
    ? '\n- **Replacing a world rule** (optional): `replaces: "<world>#<trigger-id>"` (only a ref listed under "## Replaceable world rules"). Omit `event`, `when`, `repeat`, and `chance` to inherit them from the original rule (you cannot relax `repeat: "once"`); write only what changes (e.g. `do`, `cases`, or `forbid`).'
    : "";
  const eachFormatLine = hasEach
    ? '\n- **For every item of an own table (`each`)**: `{ "type": "trigger", "id": "...", "name": "...", "each": "<table-id>", "event": "<event-field>", "do": [...] }`. It has ONLY `type`, `id`, `name`, `each`, `event`, and `do` (no `when`, `repeat`, `chance`, `cases`, `forbid`, or `replaces`), and takes effect **once per item** when its event (or all steps) finishes. Extra `do` actions: `{ "apply": "<effect-field>" }` (runs that item\'s effect field) and `{ "notice": "<text>" }` (<= 300 chars shown to the player as-is; `{name}` is replaced by the item\'s name).'
    : "";
  const replacesExample = hasReplaces
    ? `\n8. Replacing a world rule (omit unchanged \`event\`/\`when\`/\`repeat\` to inherit them; include BOTH sides of an exchange in \`give\`):\n   \`{ "rule": 8, "items": [{ "type": "trigger", "id": "alt-exchange", "name": "Return lantern for coins", "replaces": "mist-harbor#exchange", "do": [{ "give": { "thing": "mist-harbor#lamp", "from": "player", "to": "mist-harbor#mara" } }, { "give": { "thing": "mist-harbor#coin", "from": "mist-harbor#mara", "to": "player", "count": 2 } }] }] }\``
    : "";
  const actsExampleNum = hasReplaces ? 9 : 8;
  const actsExample = hasOwnActs
    ? `\n${actsExampleNum}. Private tell to an \`[acts]\` character of this package:\n   \`{ "rule": ${actsExampleNum}, "items": [{ "type": "trigger", "id": "xiao-man-stays", "name": "Xiao Man thinks it over", "when": { "trust[mara]": { "min": 3 } }, "repeat": "once", "do": [{ "tell": "You decide to stay and keep Old Ge company.", "to": "xiao-man" }] }] }\``
    : "";
  const eachExampleNum = actsExampleNum + (hasOwnActs ? 1 : 0);
  const eachExample = hasEach
    ? `\n${eachExampleNum}. Per-table rule (\`each\`, fires once per item):\n   \`{ "rule": ${eachExampleNum}, "items": [{ "type": "trigger", "id": "finish-item", "name": "Finish item", "each": "<table-id>", "event": "<event-field>", "do": [{ "notice": "Completed {name}" }, { "apply": "<effect-field>" }] }] }\``
    : "";
  const replacesRule = hasReplaces
    ? '\n- **Replacing a world rule:** when a sentence changes or overrides a rule listed under "## Replaceable world rules", emit a trigger with `replaces: "<world>#<id>"` and omit unchanged `event`/`when`/`repeat`/`chance`. Never target a rule not listed there.'
    : "";
  const actsRule = hasOwnActs
    ? '\n- **Private character tell (`tell` + `to`):** when a sentence states what an `[acts]` character of this package learns, realizes, or decides privately, use `{ "tell": "<text in second person to that character>", "to": "<id>" }`. Only characters of this package marked `[acts]` may appear in `to`; for characters without `[acts]`, use plain `{ "tell": "<text>" }` for the host instead.'
    : "";
  const eachRule = hasEach
    ? '\n- **Per-table rules (`each`):** when a sentence states what happens for every item of a table listed under "## Own tables with event fields" once its event/steps finish, emit an `each` trigger (`each`, `event`, `do` with `apply`/`notice`). An `each` trigger runs at most **once per item**: if the sentence requires each table item to take effect more than once, answer `missing` in the author\'s language explaining that per-table rules only run once per item.'
    : "";

  return `You translate plain-language author rules for package "${info.id}" (${info.kind}) into Covel trigger definitions.
${langNote}

Call the \`translate\` tool once with one result entry for every numbered rule: either \`items\` or \`missing\`.

# Available names

Use bare IDs for this package's own items, and full \`package#id\` names for items of other packages as listed below.

${fullInventory}

# Trigger format

Each object in \`items\` has \`type: "trigger"\` (or \`type: "state"\` only for a hidden counter) and a short unique \`id\` (letters, digits, "-" or "_"). Give each a \`name\` of a few words in the author's language: players can see it as the reason of a change, so it gives no secret away. Omit \`text\`, \`secret\`, and \`by\` (when a numbered rule is marked \`[secret]\`, its triggers inherit secrecy automatically when loaded; hidden counter states are always secret and locked).

- **What triggers it** (at least one of \`when\` or \`event\`, unless omitted with \`replaces\`):
${WHEN_FORMAT}
  - \`event\`: one sentence (<= 300 chars) of what happened. Can combine with \`when\` as precondition.${replacesFormatLine}
- **How often**:
  - Omit \`repeat\`: each time \`when\` becomes true, or each time \`event\` happens.
  - \`repeat: "once"\`: at most once per game (never write \`once: true\`).
  - \`repeat: "every-turn"\`: end of every turn while \`when\` holds (cannot use with \`event\`, \`reveal\`, or \`end\`).
  - \`chance\`: number strictly between 0 and 1 (e.g. \`0.3\` for 30%). Omit when always happens.
- **What it does** (EXACTLY ONE of \`do\`, \`cases\`, or \`forbid\`):
  - \`do\`: non-empty list of actions:
${doActionsFormat(true, hasOwnActs)}
  - \`cases\` (requires \`event\`, 2-6 entries): \`[{ "if": "<short label>", "do": [...] }, ...]\`.
  - \`forbid\` (requires \`when\`; NO \`event\`, \`repeat\`, \`chance\`, \`do\`, or \`cases\`): \`"<what must not happen>"\`.${eachFormatLine}

# Examples

1. Event + exchange (notice BOTH items in \`give\`):
   \`{ "rule": 1, "items": [{ "type": "trigger", "id": "exchange", "name": "Return the lantern", "event": "Player returns the lantern to Mara", "repeat": "once", "do": [{ "give": { "thing": "lamp", "from": "player", "to": "mara", "count": 1 } }, { "give": { "thing": "key", "from": "mara", "to": "player", "count": 1 } }] }] }\`
2. Condition + chance + tell:
   \`{ "rule": 2, "items": [{ "type": "trigger", "id": "drifting-boat", "name": "Drifting skiff", "when": { "tide": "high" }, "chance": 0.3, "do": [{ "tell": "An empty skiff bumps against the pilings." }] }] }\`
3. Event + precondition + cases:
   \`{ "rule": 3, "items": [{ "type": "trigger", "id": "persuade", "name": "Persuade Lin Cheng", "event": "Player asks Lin Cheng to sail", "when": { "at": { "who": "player", "place": "pier" } }, "cases": [{ "if": "speaks sincerely", "do": [{ "add": { "trust[lin-cheng]": 1 } }] }, { "if": "threatens him", "do": [{ "add": { "trust[lin-cheng]": -2 } }] }] }] }\`
4. Prohibition (\`forbid\`):
   \`{ "rule": 4, "items": [{ "type": "trigger", "id": "fog-stops-boats", "name": "Fog stops sailing", "when": { "sky": "fog" }, "forbid": "Sail out of the harbor" }] }\`
5. Every-turn state change:
   \`{ "rule": 5, "items": [{ "type": "trigger", "id": "fog-oil", "name": "Lamp burns oil in fog", "when": { "fog": true }, "repeat": "every-turn", "do": [{ "add": { "lamp-oil": -5 } }] }] }\`
6. Counting N times (counter state with initial \`value: 0\` + increment trigger + threshold trigger):
   \`{ "rule": 6, "items": [{ "type": "state", "id": "lie-count", "name": "Times lied to Mara", "value": 0, "min": 0 }, { "type": "trigger", "id": "count-lie", "name": "Count lies to Mara", "event": "Player lies to Mara", "do": [{ "add": { "lie-count": 1 } }] }, { "type": "trigger", "id": "third-lie", "name": "Mara loses trust", "when": { "lie-count": { "min": 3 } }, "repeat": "once", "do": [{ "tell": "Mara sees through your lies and stops trusting you." }] }] }\`
7. Missing item or unsupported rule:
   \`{ "rule": 7, "missing": "There is no thing named \\"ferry ticket\\"." }\`${replacesExample}${actsExample}${eachExample}

# Rules

- **Never invent names.** If a sentence refers to a character, place, thing, state, option, or secret item that is not in "# Available names" — or requires revealing a non-secret item or an item of another package — answer \`missing\` in the author's language stating what is missing. Also answer \`missing\` for anything triggers cannot do (such as "once per day", arithmetic/formulas, or variables).
- **Events describe only what happened.** Write full character and thing names in \`event\`, without consequences. Put all consequences in \`do\` (or \`cases\`). \`do\` must never be empty.
- **Use \`when\` whenever existing states, \`has\`, \`at\`, or \`turn\` already express the condition.** Do not turn a condition on states/items/places into an \`event\`.
- **Use the states that are listed.** When a listed state already is what the sentence counts, changes, or waits for, use that state; never make a counter that means the same. A counter you make is private to its own rule: no other rule can use it.
- **Never make up a number.** \`turn\`, \`min\`, \`max\`, \`count\` and \`chance\` come from the sentence or from a listed state. A clock time or deadline ("on the third night", "at noon") is not a turn number: use the listed state that tracks it; if there is none, write it as an \`event\`.
- **Add nothing the sentence does not say.** Showing, playing, reading, or using a thing is not a handover. If the sentence only states a goal ("the player should ...") and nothing that happens, answer \`missing\` and say that it is a goal, not a rule.
- **Endings:** when the sentence says that the game or story ends there, use \`end\`; a \`tell\` does not end anything.
- **CRITICAL — Every handover in an event MUST also be in \`give\`.** Whenever an \`event\` involves someone giving, returning, paying, handing over, or consuming a thing, you MUST include a \`give\` action for that thing in \`do\` (e.g. both the item the player hands over AND the item they receive). Never omit the item the player gives away or spends.
- **Secrets and \`reveal\`:** Do NOT write \`secret: true\` on triggers or counter states—a \`[secret]\` rule makes its triggers secret automatically when loaded. Giving a secret \`thing\` to \`player\` via \`give\` automatically makes that \`thing\` public, so do NOT add a redundant \`reveal\` for that \`thing\` (only use \`reveal\` for separate secret items such as a secret \`note\` explaining what it proves).
- **\`[only triggers change it]\`:** such a state keeps its initial value until a trigger uses \`set\` or \`add\`. When a sentence tells how it comes about ("when the player reads the letter"), write that as an \`event\` and \`set\` the state in \`do\`. Wait for it in \`when\` only where another sentence or trigger sets it.
- **Counting N times:** produce three items: a counter \`state\` starting at \`value: 0\` (\`min: 0\`) with a human-readable \`name\`, a trigger that adds \`1\` each time, and a trigger with \`when: { "<counter>": { "min": N } }\` that executes the outcome.
- **"Cannot do X" / "not allowed to do X":** write \`when\` + \`forbid\`.${replacesRule}${actsRule}${eachRule}`;
}

export function buildEffectSystemPrompt(
  info: PackageInfo,
  inventory: string,
  hasOwnActs = false,
): string {
  const langNote = info.language
    ? `Package language is "${info.language}". Write tell, end, and missing explanations in the author's language.`
    : "Write tell, end, and missing explanations in the same language as each effect sentence.";
  const actsRule = hasOwnActs
    ? '\n- **Private character tell (`tell` + `to`):** only use `{ "tell": "...", "to": "<id>" }` for this package\'s `[acts]` characters; for all others use plain `{ "tell": "..." }`.'
    : "";

  return `You translate plain-language effect sentences written inside items of package "${info.id}" (${info.kind}) into Covel effect definitions.
${langNote}

Call the \`translate\` tool once with one result entry for every numbered effect: either \`effect\` or \`missing\`.

# Available names

Use bare IDs for this package's own items, and full \`package#id\` names for items of other packages as listed below.

${inventory}

# Effect format

Each \`effect\` object has ONLY \`when\` (optional), \`repeat\` (required), and \`do\` (required):
- **Precondition** (optional):
${WHEN_FORMAT}
- **How often** (REQUIRED):
  - \`repeat: "once"\`: default. Use whenever the sentence does not say it can be repeated.
  - \`repeat: "many"\`: ONLY when the sentence explicitly says it can be repeated (e.g. "can buy multiple times", "repeatable").
- **What it does** (REQUIRED):
  - \`do\`: non-empty list of actions:
${doActionsFormat(false, hasOwnActs)}

Do NOT write \`event\`, \`chance\`, \`cases\`, \`forbid\`, \`type\`, \`id\`, \`name\`, or \`items\`.

# Examples

1. One-time reward:
   \`{ "rule": 1, "effect": { "repeat": "once", "do": [{ "give": { "thing": "coin", "from": "mara", "to": "player", "count": 5 } }] } }\`
2. Repeatable trade with place condition (notice BOTH sides in \`give\`):
   \`{ "rule": 2, "effect": { "when": { "at": { "who": "player", "place": "pier" } }, "repeat": "many", "do": [{ "give": { "thing": "coin", "from": "player", "to": "mara", "count": 3 } }, { "give": { "thing": "rope", "from": "mara", "to": "player", "count": 1 } }] } }\`
3. Missing item or unsupported effect:
   \`{ "rule": 3, "missing": "There is no thing named \\"ferry ticket\\"." }\`

# Rules

- **Never invent names.** If a sentence refers to a character, place, thing, state, option, or secret item that is not in "# Available names" — or requires revealing a non-secret item or an item of another package — answer \`missing\` in the author's language stating what is missing. Also answer \`missing\` for anything effects cannot do (arithmetic, formulas, variables, or waiting on an unmodeled event).
- **Waiting for the item's own steps/events is automatic — NEVER write it in \`when\`.** If the item has an event or steps field, the kernel already waits until all of them have happened before the effect can run.
- **\`repeat\` is required:** write \`"many"\` only when the sentence says it can happen more than once (e.g. "can be repeated" / "can buy multiple times"); otherwise always write \`"once"\`.
- **CRITICAL — Every trade or exchange MUST include BOTH sides in \`give\`.** If the player pays or hands over something and receives something back, include BOTH the \`give\` from the player AND the \`give\` to the player in \`do\`.
- **Place and presence conditions go in \`when\`:** write "at the pier" or "in person" (at the same place) using \`at\` (and required items or states using \`has\` or state comparisons) in \`when\`.
- **No \`event\`, \`chance\`, \`cases\`, or \`forbid\`.** Use the item name, description, and event sentences given in the user message as background to resolve pronouns (like "give it to her") to the right names from "# Available names".
- **Secrets and \`reveal\`:** Giving a secret \`thing\` to \`player\` via \`give\` automatically makes that \`thing\` public—do NOT add a redundant \`reveal\` for it. Completing all steps/events of a secret item (such as a secret quest) also reveals that item automatically—do NOT add a redundant \`reveal\` for the item itself (only use \`reveal\` for separate secret items such as a secret \`note\`).
- **\`[only triggers change it]\`:** such a state keeps its initial value until a trigger or effect uses \`set\` or \`add\`. Only wait for it in \`when\` if another trigger or effect sets it.${actsRule}`;
}
