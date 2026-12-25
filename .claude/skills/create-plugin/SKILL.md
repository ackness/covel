---
name: create-plugin
description: Create a Covel V3 game plugin using the three concepts (plugin, contract, step), starting from templates/plugin, verifying consent and pack checks in the QuickJS sandbox, and playing one turn. Use when a mechanic needs deterministic code beyond world data.
---

# Create a Covel V3 plugin

Build a focused game plugin that runs cleanly in Covel V3's QuickJS sandbox. Keep [`docs/authors.md`](../../../docs/authors.md) (and [`dev/spec.md`](../../../dev/spec.md) when needed) as the single source of truth—do not duplicate schema or contract tables here.

## Workflow

1. **Check whether world data is enough.** If `official.sheet` values (with `stages` and `forward`), `official.plot` points (with `if` and `after`), `official.items`, or `official.lore` can express the rule, use `create-world` instead of writing code.
2. **Read [`docs/authors.md`](../../../docs/authors.md) and inspect `contracts/`.** Name the plugin, the contracts it provides, the contracts it uses (such as `values@1`, `changes@1`, `facts@1`, `decision@1`, `assets@1`), and what each step stores before writing code. Keep plugins isolated (no cross-plugin imports; only JSON crosses contract borders; every call is async) and emit standard blocks (including `form` and `card.media`) rather than expecting custom client code.
3. **Start from [`templates/plugin/`](../../../templates/plugin/).**
   - Copy `templates/plugin/` into the target pack folder (by default `~/.covel-v3/packs/<id>`, or a folder the user specifies).
   - Update `plugin.json` (`id`, every called contract in `uses`, localized `title` and `summary`), `index.ts`, `texts/<lang>/texts.json`, and a minimal `world.json` for checking.
   - Import only `#kernel`, `#contracts/*`, `zod`, and relative files inside the pack folder. Keep all lasting data in plugin state, all text in `texts/<lang>/` with matching ICU placeholders, and `index.ts` free of Node/network/filesystem APIs.
4. **Type-check, trust, and run the pack check.** Use a temporary `--games` path when testing so you do not touch the user's saves:
   - Optionally type-check `index.ts` with `pnpm exec tsc -p <folder>` using the standalone `tsconfig.json` from `docs/authors.md`.
   - Review the code and declared `uses` contracts, then record consent and check:
     ```sh
     node cli/pack.ts trust <plugin-id> --packs <parent> --games <temp-db>
     node cli/pack.ts check <folder> --packs <parent> --games <temp-db>
     ```
   - Fix every diagnostic until `check` exits `0` with no output.
5. **Play once with fixed answers and keep tests in L1.** Confirm the plugin's state change, view output, and `/undo` across every supported language (`node cli/play.ts --demo --new --world <folder> --packs <parent> --games <temp-db> --language en`). For in-repo plugins, cover rules and invariants in fast L1 `storageMemory()` unit tests using `tests/plugin-harness.ts` instead of duplicating SQLite/CLI/Playwright boilerplate.
6. **Summarize.** Report the plugin folder, contracts provided/used, check and play results, and any remaining questions.
