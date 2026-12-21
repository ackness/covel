### Breaking

- **World packages now use World Content v2 (`schemaVersion: 2`).** Replace `data/world.data.yaml`, `data/`, `characters/characters.json`, `media/`, and inline `<!-- narrator-only -->` blocks in `WORLD.md` with `narrator.md`, `content/*.yaml`, `hidden/*.yaml`, `assets/` (plus optional `assets/manifest.yaml`), and `locales/<locale>/`. Logical records are keyed by `(worldId, contract@major, key)` across kernel contracts (`world.dimensions@1`, `world.characters@1`, `world.lorebook@1`, `world.conditions@1`, `world.assets@1`) and plugin-accepted contracts. Existing development worlds, sessions, and snapshots must be recreated. See [World Data](../en/reference/world-data.md).
- **Plugin data receiver declarations replace source descriptors and world projections.** `authoring.source`, `authoring.characterField`, and `contributes.worldProjections` are removed, along with the three media-asset index contracts (`character.portrait-assets@1`, `stage.scene-assets@1`, `stage.music-assets@1`). Declare `visibility`, `readMode` (`readonly` or `seed`), optional `lorebook`, `assets`, `authoring.translatablePaths`, and expanded `authoring.references` on `contributes.data.<namespace>`. See [Plugins](../en/reference/plugins.md).
- **Row-by-row session world-data sync endpoints and ledger are removed.** `world_data_import_ledger`, `POST /api/worlds/:id/sync-data`, and `POST /api/worlds/:id/sync-dimensions` are retired. SQL schema version bumps to `11` and browser checkpoint version bumps to `4`; existing databases and private checkpoints must be recreated. See [API](../en/reference/api.md) and [Transactions](../en/reference/transactions.md).

### Added

- **Immutable world revisions and Trial-R2 snapshot forks.** Published worlds are stored as content-addressed rows in `world_revisions`, sessions bind to a revision in `session_world_bindings`, and one-time seed imports record `session_seed_completions`. `POST /api/sessions/:id/fork` accepts `targetWorldRevisionId` and `dryRun` to test a newer revision on a forked session while leaving the parent session on its bound revision.
- **Author raw-content endpoint and reverse-reference warnings.** `GET /api/worlds/:id/content` (requiring `world.write`, `Cache-Control: no-store`) exposes the raw current `WorldRevisionRecord`, while `GET /api/worlds/:id` returns only public content. `PATCH /api/worlds/:id` publishes a new revision and returns non-blocking `reverseReferenceWarnings`.
- **Reusable conditions, deterministic dimension transitions, and display hints.** Worlds can define named conditions in `world.conditions@1` and reference them via `conditionRef`. Dimension schemas accept `x-format` hints (`percent`, `meter`, `badge`, `countdown`, `boolean-flag`) and bounded deterministic `transitions` (with fractional remainder accumulators), settled atomically alongside `x-derive`.
- **Whitelist-only locale overlays.** `applyLocaleOverlay` supports `allowedPaths` (`translatablePaths`) so locale overlays cannot alter enums, IDs, or condition values.

### Changed

- **Three-valued condition evaluation and graceful degradation.** Conditions across the SDK, `world-flow`, `story-events`, `core-quest`, and dimension transitions evaluate to `"true" | "false" | "undecided"`. Missing dimensions, fields, or optional receivers degrade to `"undecided"` with non-blocking warnings instead of HTTP 500 errors.
- **Explicit-only selection for `narrative-only`.** The `narrative-only` pack in `packs/builtin.yaml` sets `selectionPolicy: "explicit-only"` so data-inferred or world-recommended plugins are never added automatically.
- **Unified asset resolution and narrator secret isolation.** `character.portraits@1`, `stage.scenes@1`, and `stage.music-tracks@1` resolve `{ assetId }` directly from `assets/`. `narrator.md` is composed server-side for narrator prompts only, and `character-blueprint` isolates narrator-only secrets into the hidden `character.secrets@1` contract.
- **All four bundled worlds migrated to v2.** `last-train`, `lantern-barrow`, `mistport`, and `haruka-academy` now use the v2 layout. `last-train` adds reusable `walkers-not-walking` in `world.conditions@1` and deterministic battery drain and cutoff transitions.

### Removed

- **Retired `world.data.yaml` schema reference pages.** Removed `docs/reference/schema/world-data-descriptor.md` and `docs/en/reference/schema/world-data-descriptor.md`.
