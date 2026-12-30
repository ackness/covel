---
name: create-plugin
description: Create a Covel game plugin using the three concepts (plugin, contract, step), starting from templates/plugin, verifying consent and pack checks in the QuickJS sandbox, and playing one turn. Use when a mechanic needs deterministic code beyond world data.
---

# Create a Covel plugin

Build a focused game plugin that runs cleanly in Covel's QuickJS sandbox. Keep [`docs/plugins.md`](../../../docs/plugins.md), [`docs/reference/plugins.md`](../../../docs/reference/plugins.md), and [`dev/spec.md`](../../../dev/spec.md) as the single source of truth—do not duplicate schema or contract tables here.

## Workflow

1. **Check whether world data is enough.** If `official.sheet` values (`stages`, `forward`), `official.plot` points (`if`, `after`), `official.watch` (ongoing states, deadlines, absences), `official.time`, `official.checks`, `official.items`, `official.relations`, or `official.lore` can express the rule, use `create-world` (or Pack Studio, see [`docs/packs.md`](../../../docs/packs.md)) instead of writing code.
2. **Read [`docs/plugins.md`](../../../docs/plugins.md) and inspect `contracts/`.** Name the plugin, the contracts it provides, the contracts it uses (such as `values@1`, `changes@1`, `facts@1`, `signals@1`, `watch@1`, `persona@1`, `decision@1`, `assets@1`), and what each step stores before writing code:
   - Keep plugins isolated (no cross-plugin imports; only JSON crosses contract borders; every call is async) and emit standard blocks (`text`, `card` incl. `card.media`, `choices`, `form`, `sound`) rather than expecting custom client code.
   - Use `review@1` for independent parallel observers and `after@1` for sequential state writers/notifiers after the bookkeeper. Custom `main` narrators can emit `ctx.emit("narration", "generating_story" | "settling")`, honor `ctx.step.retry`, and use `CONTEXT_LIMIT` (`#contracts/model`) for deferred compaction recovery.
   - Enforce contract & lifecycle invariants up front: fail fast with `fail("invalid_input", ...)` when an input requires an absent optional contract (e.g. clock deadlines requiring `time@1`), pick the first non-empty provider in `every(...)` lists (`find(Boolean)`), filter `signals@1/changed` listeners explicitly by active transition `kind` (emitting `published` before immediate `expired`), and check live config before fallback in capability probes.
3. **Start from [`templates/plugin/`](../../../templates/plugin/).**
   - Copy `templates/plugin/` into the target pack folder (by default `~/.covel/packs/<id>`, or a folder the user specifies).
   - Update `plugin.json` (`id`, every called contract in `uses`, localized `title` and `summary`, plus optional catalog fields `version`, `covel`, `license`, `tags`), `index.ts`, `texts/<lang>/texts.json`, and a minimal `world.json` for checking.
   - Import only `#kernel`, `#contracts/*`, `zod`, and relative files inside the pack folder. Keep source pure ASCII, all lasting data in plugin state, all text in `texts/<lang>/` with matching ICU placeholders, and `index.ts` free of Node/network/filesystem APIs.
4. **Type-check, trust, and run the pack check.** Use a temporary `--games` path when testing so you do not touch the user's saves:
   - Optionally type-check `index.ts` with `pnpm exec tsc -p <folder>` using the standalone `tsconfig.json` from [`docs/plugins.md`](../../../docs/plugins.md).
   - Review the code and declared `uses` contracts, then record consent and check (using `covel` or `node cli/pack.ts`):
     ```sh
     covel pack trust <plugin-id> --packs <parent> --games <temp-db>
     covel pack check <folder> --packs <parent> --games <temp-db>
     ```
   - Fix every diagnostic until `check` exits `0` with `OK: <folder>`.
5. **Play once with fixed answers and keep tests lean in L1.** Confirm the plugin's state change, view output, custom `player` contract discovery (`covel inspect --game <id> --packs <parent> --games <temp-db> --json`), and `/undo` across every supported language (`covel play --demo --new --world <folder> --packs <parent> --games <temp-db> --language en`, or single-step `covel new` / `covel call` / `covel play --stdio`). For in-repo plugins, fold assertions into the matching existing domain test in fast L1 `storageMemory()` unit tests using `tests/plugin-harness.ts` (`createPluginHarness`) and compact local builders when 3+ cases share identical setups—never duplicate SQLite/CLI/Playwright boilerplate.
6. **Summarize.** Report the plugin folder, contracts provided/used, check and play results, and any remaining questions.
