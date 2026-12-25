# From a story to a playable world

Give this page and the author's prose to the person or agent making the pack. Work from the Covel folder with Node 26 and pnpm installed.

## Start with the first decision

Read the prose once for what the player knows at the start. Write down where they are, what just changed, and a choice they can make now. In a mountain post cut off by snow, the first choice might be whether to burn the last coal. Leave the outcome open.

Read it again for things that can change. Give each one a single owner. A bag of coins belongs in items. Trust that rises after a kindness belongs on the sheet. A road that reopens on day six is a plot point. Keep the reasons behind a betrayal aside until you know what should reveal them.

Start with [mist-harbour](../worlds/mist-harbour/world.json) or see [mistport](../worlds/mistport/world.json) for a larger example. The folder name is the pack id. Use letters, digits, hyphens and underscores.

```sh
pnpm install --frozen-lockfile
mkdir -p ~/.covel-v3/packs
cp -R worlds/mist-harbour ~/.covel-v3/packs/pass
```

Edit the copy's `world.json`. Set `title` and optional `summary` by language, e.g. `{"en":"The Pass","zh":"山口"}`. Both are public. Optional `cover` names a PNG, JPG or WebP file. See [themes](../README.md#themes) for `theme` and `style`.

List the plugins you need in `plugins`. Set `main` to `official.narrator`. To ask character questions first, include `official.character` and set `first` to its id. Put each plugin's settings under its full id in `settings`. Remove unused settings when you remove a plugin.

## Who sees each field?

These are the direct readers. The narrator may repeat anything it learns. The bookkeeper reads each passage and decides which tools to call. Players can also inspect local files and saves.

| Plugin and fields | Player | Narrator | Bookkeeper |
| --- | --- | --- | --- |
| `official.narrator` · `world` | Story | Background, voice, rules and opening scene | Passage |
| `official.character` · `questions[]` with `id`, `title`, `options[]` | Title and choices | Answered titles | Answered titles |
| Each option has an `id` unique across questions, `name`, optional `about`, `tell`, `items[]` | Name and about, items once chosen | Chosen name, about, tell and free description | Chosen name and about |
| `official.items` · `start[]` and character items with `name`, optional `about`, positive `count` (default 1) | All held items | Same | Same plus generated ids |
| `official.lore` · `entries[]` with `id`, `name`, `text`, optional aliases `keys[]`, `always`, `person`, `about`, `image` | For a person once mentioned, name, about and image | Name and text on matching name or alias, or from the start with `always: true` | — |
| `official.sheet` · `values[]` with `id`, `name`, `rule`, `start`, optional `hidden`, `forward` | Name, value and changes unless hidden | Name and current value, even hidden | Id, name, rule, hidden status and value |
| Number fields `min`, `max`, optional `health`, or ordered `stages[]` | Range or current stage if visible | Range or current stage | Range or all stages and current one |
| `official.plot` · `points[]` with `id`, `when` and/or `if`, optional `after[]`, `cancels[]`, `tell` | — | Tell once reached | Eligible ids and when clauses |
| Optional `quest` and `goal` together, optional `about` | All three and status once prerequisites hold | Outstanding quest names and goals | Quest names |
| `official.bookkeeper` · no settings | Results of tools | Updated facts next passage | Passage, facts and tools |
| `official.journal` · no settings | Notes | — | Notes and ids |
| `official.guide` · no settings | Suggestions from one extra request per passage | — | — |
| `official.checks` · optional `kinds[]`, `costs[]`, `harder[]` | Roll, modifiers, harder reason, result and cost | Dice rules, active penalties, outcome and settled cost | Attempt tool and check kinds |
| `official.combat` · no settings | Enemy, health and actions | Fight result | Start tool |
| `official.author` · no settings | Proposed additions for approval | Accepted content follows its plugin | Same |

Use integers for numbers. For stages, `start` is a zero-based index. `forward: true` prevents going backwards. Mark one visible number with a nonnegative minimum as `health: true` to carry wounds between fights. Write a precise `rule` giving both the trigger and amount.

A setting can use `{"file":{"en":"world.en.md","zh":"world.zh.md"}}`. A JSON file supplies a value such as a whole list. Other files supply text. Files cannot reference further files. Use `{"image":"keeper.webp"}` for a lore picture. Keep assets beside the manifest. Translate words, including stage names in conditions. Keep ids, order, references and numbers stable. Missing translations fall back to English.

Include `official.bookkeeper` for model-driven changes, `official.items` to keep character items and `official.plot` for goals. Players can also take on quests during play.

## Goals and secrets

For example, put these in `official.plot.points` with `tide` and `trust` defined on the sheet.

```json
[
  { "id": "cross", "quest": "Over the river", "goal": "Cross the bridge",
    "about": "The ferry has stopped.", "when": "The player reached the far bank." },
  { "id": "flood", "if": { "tide": ["flood"], "trust": { "min": 3 } },
    "tell": "The ferryman cut the bridge ropes.", "cancels": ["cross"] }
]
```

All `if` conditions must hold. Stage lists accept any listed name. Numeric `min` and `max` are inclusive. With `when`, the bookkeeper must also recognize the event. Without it, the point fires automatically when eligible. Each point fires once. `after` requires all named points to have happened. `cancels` rules out unfinished points.

Keep the reveal solely in a secret point's `tell`. Omit `quest` and `goal`. Give the trigger an innocuous id and describe observable evidence in `when`. Keep the answer out of lore, character descriptions, hidden values, titles and opening instructions. Even “don't mention who cut the ropes” can spoil the surprise.

To extend an existing world, create another folder such as `visitors` containing this `world.json`.

```json
{ "title": { "en": "Visitors" }, "extends": "mistport",
  "settings": { "official.lore": { "entries": [
    { "id": "piper", "name": "Piper", "text": "Piper repairs the tide bell." }
  ] } } }
```

Extensions can enable additional plugins and append fresh ids to growing lists (lore entries, sheet values and plot points). A save keeps the settings it started with. Start fresh after editing.

## When a rule needs code

Use the sheet if a model can judge when to change a value. Write a plugin for exact rules. In this example, each player passage advances the day, even with fixed answers. On day two the plot completes a goal in the same step.

Do not leave a clock to the model alone. In a real game of 45 turns a method "time passes" was called four times and only a day and a half went by. Count the player's passages as below, and let a method only add to that.

Make `~/.covel-v3/packs/watch/` and put these five files inside it. A world and plugin can share a folder.

`world.json`
```json
{
  "title": { "en": "The Watch", "zh": "守夜" },
  "main": "official.narrator",
  "plugins": ["official.narrator", "ann.clock", "official.plot"],
  "settings": {
    "official.narrator": { "world": "You keep watch at a snowbound pass. Each action takes a day." },
    "official.plot": { "points": [
      { "id": "relief", "quest": "The Watch", "goal": "Stay until dawn",
        "if": { "day": { "min": 2 } }, "tell": "The relief party arrives." }
    ] }
  }
}
```

`plugin.json`
```json
{ "id": "ann.clock", "uses": ["changes@1"], "title": { "en": "Clock", "zh": "时钟" },
  "summary": { "en": "One day per turn.", "zh": "每回合过一天。" } }
```

`index.ts`
```ts
import { z } from "zod";
import { definePlugin, every, view } from "#kernel";
import { changes } from "#contracts/changes";
import { review } from "#contracts/review";
import { values } from "#contracts/values";

export default definePlugin({
  id: "ann.clock",
  state: { day: z.int().default(1) },
  uses: { listeners: every(changes) },
})
  .provide(values, {
    values: async (_, ctx) => ({ day: await ctx.state.get("day") }),
  })
  .provide(review, {
    async review({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      const before = await ctx.state.get("day");
      const now = before + 1;
      await ctx.state.set("day", now);
      for (const listener of ctx.use.listeners)
        await listener.changed({ id: "day", before, now });
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const text = { key: "today", values: { day: await ctx.state.get("day") } };
      return [{ place: "panel" as const, block: { type: "text" as const, text } }];
    },
  });
```

`texts/en/texts.json`
```json
{ "today": "Day {day}" }
```

`texts/zh/texts.json`
```json
{ "today": "第 {day} 天" }
```

Import only `#kernel`, `#contracts/*`, `zod` and relative modules inside your folder. Await every call. Write only your own state. Return all tracked integers and stage names by unique id from `values@1/values(null)`. After writing, notify every `changes@1` listener. Use `facts@1/tell` for facts the narrator needs and `facts@1/check` for bookkeeper rules. Use `ctx.t` for model text, keys and values for players. Keep the same ICU placeholders in translations.

## Check, then play

Run from the repository. Skip trust for data-only packs. List each contract you call once in `plugin.json` under `uses`, including those called through `every`. Review the code and requested access before typing `yes`. Changes to code, texts or requested contracts require fresh consent. Calls to `model@1` may cost money. `facts@1` and `values@1` may reveal story secrets.

External plugins run in a fresh QuickJS sandbox per method, without Node APIs, files or network. Keep all lasting data in state. Keep modules and texts under 1 MB combined. Settings labels take no arguments. Avoid reserved method names such as `then`, `toJSON` and `constructor`. Use JSON-compatible schemas without recursion. Custom checks run inside the sandbox when the method is called.
Outside plugins may use only `kernel@1/handoff` from `kernel@1`. Set `to` to your own plugin id or omit it to hand control back. Whoever takes the next turn may call a model, so the player is told that this can cost money.

```sh
node cli/pack.ts list
node cli/pack.ts trust ann.clock
node cli/pack.ts check ~/.covel-v3/packs/watch
node cli/play.ts --demo --new --world watch --language zh
```

Enter an action and look for `第 2 天` and the completed goal. Try `/undo` and `/quit`. For the earlier examples, check `pass` or `visitors` by folder, then use `--world pass` or `--world mistport --with visitors`. Both options also accept folders. Restart the web server to refresh its list.

`check` is silent on success. It tries the opening and one player turn with fixed answers. The checker knows every stage declared on a sheet. A custom provider returns only the current stage, so play through later transitions as well. Test other choices and secrets yourself. Use `--help` on either command. For a separate collection pass the same `--packs <parent>` and `--games <database>` to both commands. Consent lives beside that database.

Node strips types. To type-check separately, save this as `tsconfig.json` in the plugin folder. Replace `/path/to/covel` with the absolute repository path, then run `pnpm exec tsc -p ~/.covel-v3/packs/watch`.

```json
{ "compilerOptions": {
  "target": "es2024", "module": "preserve", "strict": true, "skipLibCheck": true,
  "allowImportingTsExtensions": true, "noEmit": true, "erasableSyntaxOnly": true,
  "paths": { "#kernel": ["/path/to/covel/kernel/index.ts"],
    "#contracts/*": ["/path/to/covel/contracts/*.ts"], "zod": ["/path/to/covel/node_modules/zod"] }
}, "include": ["index.ts"] }
```

| Message | What to check |
| --- | --- |
| `not trusted` or `not trusted (code changed)` | Review the current code, texts and requested contracts, then follow the printed trust command. |
| `duplicate id` or `already has` | Give every list entry a fresh id. |
| `Several plugins provide value day` | Choose one owner and remove the other counter. |
| `unknown value` or `unknown stage` | Check the provider, id and translated spelling. |
| `quest and goal belong together` | Supply both or omit both. |
| `has no text "today"` | Check the key and English file under `texts/en/`. |

## Failure costs and clocks

Failure clocks need no extra plugin: define each clock on `official.sheet` as a numeric value with `forward: true` (for example `start: 0`, `min: 0`, `max: 4`) and put its full-clock story consequence in `official.plot.points` with an `if` condition such as `{"exposure":{"min":4}}`. Then configure `official.checks` to settle one price on each failed check and raise matching difficulties once a clock fills.

```json
{
  "kinds": [
    { "id": "stamina", "about": "Enduring cold, wading, forcing heavy doors" },
    { "id": "wayfinding", "about": "Finding a route in the dark" }
  ],
  "costs": [
    { "id": "torch-lost", "kind": "wayfinding", "difficulty": "hard",
      "text": "Your torch slips into the black water.", "item": "item-1" },
    { "id": "soaked", "kind": "stamina",
      "text": "The water gets inside your clothes.", "value": "exposure", "by": 1 },
    { "id": "car-hears-it",
      "text": "Word of the setback spreads through the car.", "value": "panic", "by": 1 }
  ],
  "harder": [
    { "id": "cold", "if": { "exposure": { "min": 4 } },
      "kinds": ["stamina"], "reason": "Cold and wet", "steps": 1 }
  ]
}
```

- **Specificity and fallback:** a failed check settles at most one cost, trying the most specific match first (`kind`, then `difficulty`, then `outcome`, then list order). Partial successes (`cost`) pay no default failure cost unless a rule explicitly sets `"outcome": "cost"`. If a lost item is already gone or a clock is already full, `checks` skips it and tries the next matching cost.
- **Value and item targets:** a cost changes a numeric sheet value with `value` and `by` (default `1`), moves a staged sheet value with `value` and `to`, or removes an item with `item` and `count` (default `1`, matching `items@1/lose` ids such as `item-1`). Write the clock's sheet `rule` so the bookkeeper does not advance it again after a check event has already settled it.
- **Harder checks:** each `harder` entry uses the same `if` conditions as `official.plot` against `values@1`. Active entries add `steps` difficulty steps (`+4` target per step, capped at `19`) to matching `kinds` (or all checks when `kinds` is empty), show the reason on the roll card, and report it to the narrator once while active. All three lists (`kinds`, `costs`, `harder`) can grow in extensions and running games.

