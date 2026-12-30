---
name: create-world
description: Create a Covel world pack or extension from a user concept, validate it with covel pack check, and play through one turn with fixed answers. Use when the user asks to create a new world, setting, scenario, or world extension.
---

# Create a Covel world

Turn the user's concept into a playable world pack (or extension of an existing world). Keep [`docs/authors.md`](../../../docs/authors.md) and [`docs/reference/plugins.md`](../../../docs/reference/plugins.md) as the single source of truth for plugins, fields, visibility, secrets, and translations—do not invent or duplicate rules here.

## Workflow

1. **Understand the idea.** Identify the opening situation, the first concrete decision left open to the player, and what changes during play. Ask at most one or two brief clarifying questions if the concept is vague; pick folder/entry ids yourself (letters, digits, hyphens, underscores).
2. **Read [`docs/authors.md`](../../../docs/authors.md) and [`docs/reference/plugins.md`](../../../docs/reference/plugins.md)** (plus relevant guides under `docs/mechanics/` and [`docs/packs.md`](../../../docs/packs.md) for Pack Studio / `covel pack create|revise|translate`). Follow the visibility matrix, secret-handling rules, and semantic plugin order (`official.plot` → `official.time` → `official.watch` → `official.actors`). Inspect the four differentiated bundled worlds under [`worlds/`](../../../worlds/) (`mistport`, `lantern-barrow`, `last-train`, `haruka-academy`) for complete bilingual references covering scenes, ambient `.ogg` music, relations, world time, ongoing watches, and check systems.
3. **Start from [`templates/world/`](../../../templates/world/).**
   - Copy `templates/world/` into the target pack folder (by default `~/.covel/packs/<id>`, or the path the user requested).
   - Edit `world.json` (`title`, `summary`, `main`, optional `first`, `cover`, `cast`, `theme`/`style`/`themeSettings`, `plugins`, and `settings`) and the referenced markdown/JSON files. Remove unused plugins and their settings (note `official.persona` auto-enables only when `official.character` is absent and a non-empty persona name or text is configured).
   - For an extension of an existing world, keep only `title`, `extends`, optional `plugins`, and growing `settings` entries as shown in [`docs/authors.md`](../../../docs/authors.md).
   - Keep ids, references, numbers, and stage counts identical across every language file you include. Keep a one-line skeleton for off-stage key NPCs in `world.md` (or `always: true` lore), and put secret reveals only in a hidden plot point's `tell`—never in lore, titles, or opening prose.
4. **Run the pack check.** Using `covel` (or `node cli/pack.ts` from the repository root):
   ```sh
   covel pack check <folder>
   ```
   Pass `--packs <parent> --games <temp-db>` when testing outside `~/.covel/packs`. Fix every diagnostic until the command exits `0` with `OK: <folder>`.
5. **Play once with fixed answers.** Always pass a temporary `--games <temp-db>` path so trial runs never touch the user's default saves database. Verify the opening, character setup (if enabled), one player action, and `/undo` in each supported language (interactively via `covel play`, or scriptably via `covel new` / `covel view` / `covel call` / `covel play --stdio`):
   ```sh
   # Standalone world:
   covel play --demo --new --world <folder> --games <temp-db> --language en
   # Extension pack (pass the base world id and --with <extension-folder>):
   covel play --demo --new --world <base-world> --with <folder> --games <temp-db> --language en
   ```
   (Repeat with `--language zh` or any other translation you wrote, adding `--packs <parent>` when testing outside `~/.covel/packs`.)
6. **Keep tests lean and summarize.** For bundled repo worlds, add assertions to the parameterized loop in `tests/worlds.test.ts` (and `tests/browser/official-worlds.spec.ts`, sharing `--public` servers for visual/layout smoke only) rather than creating a new per-world test file. Report the world location, enabled plugins, languages included, and the check/play results, and ask what the user wants to adjust.
