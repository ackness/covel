# World Data

This page documents the World Content v2 (`schemaVersion: 2`) package layout, data contracts, visibility isolation, immutable revisions, and session binding model. World authors use this page to look up file formats and validation diagnostics; plugin authors exposing data contracts should also read [Plugin Fields](./plugins.md).

If this is your first world, start with [Your First World](../worlds/first-world.md). To pre-populate quests, items, and affinity, see [Starting Quests, Items and Affinity](../recipes/starting-content.md); for point-buy and dice checks, see [Point-Buy and Dice Checks](../recipes/point-buy.md).

<a id="data-receivers"></a>

## Selecting receivers from content

Worlds select gameplay only through `plugins`. The host reads records and declarations from the world revision and derives data-receiver needs from the records that actually exist—without importing plugin code, running scripts, reading image bytes, or granting permissions.

Capability requirements and data requirements stay separate:

- `contract:` gameplay references and dimension definitions (`world.dimensions@1`) use `requiredContracts`.
- Other contract records use `requiredDataContracts`, satisfied only by plugins declaring `contributes.data.<namespace>.accepts`. Publishing a schema, output, or service contract does not substitute for a receiver declaration.

Selection rules:

- Already-selected eligible receivers take priority; when a player explicitly selects multiple receivers, all of them receive the data.
- When none is selected yet, only a unique eligible receiver is auto-added; multiple candidates require player choice.
- Under `selectionPolicy: "explicit-only"` (such as the bundled `narrative-only` pack), the host skips world recommendations, data inference, and global defaults, keeping only explicit requests and their required dependencies.
- Under the `standard` policy, automatic receiver inference checks the full transitive dependency closure so a data receiver never pulls in presentation runtimes, conflicting narrators, or `setup` steps when no setup flow is selected.
- Missing, ambiguous, disabled, or pending-approval receivers never block session start or narration; they produce non-fatal notices (`worldDataNotices` / `dataNotices`). Public sources may include `publicLabel`; hidden sources always use generic wording.

## Declarative data receivers

Active [declarative plugins](./plugin-installation.md#declarative-plugins) can receive matching world data via `contributes.data.<namespace>` without code approval. Data remains owned by the receiving package, and its `schema`, key, and `ops` constraints apply equally to runtime writes and session binding.

`contributes.worldProjections`, `authoring.source`, and `authoring.characterField` are removed. Plugin code no longer runs during import to project world data.

<a id="world-package"></a>

## World package layout

A **minimal world package** needs only two files:

- `world.yaml`: manifest. Required fields are `name`, `summary`, and `defaultLocale` (`schemaVersion` is optional and defaults to `2`).
- `WORLD.md`: player-visible world lore.

The world ID defaults to the directory name; set `id` in `world.yaml` (lowercase letters, digits, and `-`, starting with a letter) only when it differs.

**Full v2 layout:**

```text
worlds/my-world/
├── world.yaml                 # manifest (no worldData descriptor path)
├── WORLD.md                   # public world prose (visible to players and models)
├── narrator.md                # optional: narrator-only prose (never sent to Web or public views)
├── content/*.yaml             # public typed records (.yaml / .yml / .json, organized freely)
├── hidden/*.yaml              # hidden typed records (physically isolated)
├── assets/                    # unified host-managed media (images, audio)
│   ├── manifest.yaml          # optional: asset manifest (id, path, kind, category, mime, size, sha256)
│   ├── gallery/
│   ├── portraits/
│   ├── scenes/
│   └── music/
└── locales/<locale>/          # optional: sparse whitelist-only text overlays mirroring root paths
    ├── world.yaml
    ├── WORLD.md
    ├── narrator.md
    ├── content/*.yaml
    └── hidden/*.yaml
```

Example `world.yaml`:

```yaml
# yaml-language-server: $schema=../../packages/shared/schemas/world-manifest.schema.json
schemaVersion: 2
name: My World
summary: An example world.
defaultLocale: en-US
plugins:
  - pack:traditional-story
  - plugin:affinity
defaultViewMode: stage
```

Full field tables live in the generated [World manifest](./schema/world-manifest.md) and [World dimensions](./schema/world-dimensions.md) references. The legacy `data/world.data.yaml` descriptor is retired.

### Record envelope and identity

Each file under `content/` or `hidden/` holds a list of records (or a single record object). Every record uses the same envelope:

```yaml
- contract: world.characters@1
  key: npc-dara-quinn
  order: 0
  value:
    id: npc-dara-quinn
    name: Dara Quinn
    type: npc
    description: Line 4 train operator.
```

- **Logical identity** is `(worldId, contract@major, key)`. `sourcePath` is retained only for authoring diagnostics, never as part of identity.
- `key` is the authoritative identifier matching `^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$` (never `__proto__`, `prototype`, or `constructor`). When `value.id` is present, it must equal `key`.
- `order` is optional and specifies author-defined sort order (finite number).
- `visibility` (`public` / `hidden`) is structurally fixed by directory domain (`content/` vs `hidden/`), persisted in `world_revisions`, and unaffected by installed plugins or locale overlays.
- Duplicate `(contract, key)` entries or cross-domain collisions between `content/` and `hidden/` fail publication (4xx, zero writes).

**Five kernel contracts:**

| Contract             | Domain   | Purpose                                                                      |
| -------------------- | -------- | ---------------------------------------------------------------------------- |
| `world.dimensions@1` | `public` | Dynamic world dimensions, initial values, update rules, `x-format`, transitions |
| `world.characters@1` | `public` | Domain character records (without narrator-only secrets)                     |
| `world.lorebook@1`   | `public` | Constant or keyword-triggered world lorebook entries                         |
| `world.conditions@1` | `public` / `hidden` | Named reusable conditions referenced via same-domain `conditionRef` |
| `world.assets@1`     | `public` | Host-managed `assets/` manifest entries                                      |

<a id="hidden-data-visibility-hidden"></a>

### Four visibility domains and isolation

World Content v2 separates four domains across storage, APIs, and prompt assembly:

| Domain             | Source                                           | Who can read it                                                                                                                                    |
| ------------------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public             | `world.yaml`, `WORLD.md`, `content/`, `assets/`  | `GET /api/worlds/:id`, `GET /api/sessions/:id/view`, `WorldModelView.worldRecord`, `SessionContextSnapshot.world.extra` (allowlist fields)         |
| Narrator prose     | `narrator.md` and its locale overlays            | Composed server-side with `binding.loreOverride ?? publicLore` for narrator prompts only; never sent to Web or public views                        |
| Hidden records     | `hidden/` and its locale overlays                | Only active authorized receivers explicitly bound to `(contract, visibility: "hidden")` (via their own `_hidden.<namespace>` view); never broadcast to public receivers or written to characters/lorebook |
| Author raw editing | Full `WorldRevisionRecord`                       | Only `GET /api/worlds/:id/content` requiring `world.write` (`Cache-Control: no-store`)                                                             |

Public and hidden records cannot reference each other across domains; `conditionRef` lookups against `world.conditions@1` are strictly same-domain in both directions (`public -> public`, `hidden -> hidden`). `@covel/create` public generation steps exclude hidden records and `narrator.md`. Player-facing exports and archives strip `hiddenContent` and `narratorContent`; only authorized private workspace checkpoints (`BROWSER_CHECKPOINT_SCHEMA_VERSION = 4`) retain the bound revision needed to resume play.

<a id="narrator-only-lore-narrator-only"></a>

### Narrator-only prose (`narrator.md`)

Inline `<!-- narrator-only -->` comment blocks inside `WORLD.md` are retired in v2. Put hidden threads, answers, pacing guidance, and GM notes in `narrator.md` (and `locales/<locale>/narrator.md`):

- `WORLD.md` holds only player-visible lore.
- `narrator.md` is stored in `world_revisions.narrator_content` and merged only during server-side narrator prompt assembly, never exposed to Web or public APIs.
- Submitting public `lore` containing inline `<!-- narrator-only -->` markers to `POST /api/worlds` or `PATCH /api/worlds/:id` returns 422.
- Lore has an estimated 8,000-token budget (1 token per CJK character, ~4 other characters per token); exceeding it emits a `prompt-size` warning in `pnpm validate:world`.

<a id="dynamic-world-dimensions-dimensions"></a>

### Dynamic world dimensions (`dimensions`)

Dimensions represent tracked world state that changes during play, such as flood level, battery reserve, reputation, or exploration progress. Declarations live in `content/dimensions.yaml` as `world.dimensions@1` records; **current values** belong to each session and never write back to the world revision.

<a id="declaration-format"></a>

#### Declaration format

```yaml
# worlds/last-train/content/dimensions.yaml (excerpt)
- contract: world.dimensions@1
  key: floodline
  order: 0
  value:
    name: Floodline
    description: Minutes until the water reaches the battery boxes under the car floor, and how deep it is now.
    schema:
      type: object
      properties:
        minutesRemaining:
          type: integer
          title: Minutes left
          minimum: 0
          maximum: 150
          x-derive:
            source: clock.elapsedSinceStart
            start: 150
            perUnit: -1
            min: 0
            max: 150
          x-format: countdown
        stage:
          type: string
          title: Water
          enum: [trackbed, ankle, knee, battery]
          x-enumLabels:
            trackbed: Over the track bed
            ankle: Ankle-deep
            knee: Knee-deep
            battery: At the battery boxes
          x-derive:
            source: clock.elapsedSinceStart
            start: 150
            perUnit: -1
            min: 0
            ranges:
              - { from: 91, value: trackbed }
              - { from: 41, value: ankle }
              - { from: 1, value: knee }
              - { value: battery }
          x-format: badge
        carEmpty:
          type: boolean
          title: Everyone off the train
          x-format: boolean-flag
      required: [minutesRemaining, stage, carEmpty]
      additionalProperties: false
    initialValue:
      minutesRemaining: 150
      stage: trackbed
      carEmpty: false
    updateRule: Set carEmpty to true only when the narrative shows every passenger has left the train. Never set it back to false.
```

<a id="value-checks-and-translation"></a>

#### Display hints and deterministic transitions

Alongside the existing JSON Schema subset, `x-i18n`, `x-enumLabels`, and `x-derive`, v2 adds:

1. **`x-format` display hints**: `percent`, `meter`, `badge`, `countdown`, or `boolean-flag`. These affect panel rendering only, never validation or stored values.
2. **`transitions` deterministic rules**: Up to 16 bounded AST rules per dimension (`id`, `description?`, `when?`, `set[]`), settled atomically alongside `x-derive` by `world-init/dimension-clock`:
   - Expressions support literals, `ref` (`dimension`, `self`, `prev`, `clock`), `add` / `sub` / `mul` / `div` / `min` / `max` / `sum`, `clamp`, `round` / `floor` / `ceil` / `trunc`, `match`, and `applyRate` with fractional remainder accumulation.
   - `applyRate` persists fractional residue in `DimensionRecord.transitionState.remainders[key]`, making arbitrary time splits (such as 10+20 or 7+23 minutes) exact and retries idempotent.
   - `when` uses three-valued condition logic; if any referenced dimension or field is missing, that transition is skipped atomically (no partial writes). Cross-dimension dependency graphs must be acyclic; static validation rejects cycles.

See the generated [World dimensions](./schema/world-dimensions.md) field table for every keyword, and [Dynamic Dimensions](./dynamic-dimensions.md) for runtime behavior.

<a id="three-ways-for-authors-to-declare-dimensions"></a>
<a id="two-ways-for-authors-to-declare-dimensions"></a>
<a id="dimension-sources"></a>

#### Dimension sources

World packages declare dimensions exclusively as `world.dimensions@1` records under `content/*.yaml`; `world.yaml` has no `dimensions` field. Editing or saving a world publishes updated dimensions inside a new immutable revision `R2`.

### Reusable conditions and three-valued logic

Worlds can declare named conditions in `content/*.yaml` using `world.conditions@1`:

```yaml
# worlds/last-train/content/conditions.yaml
- contract: world.conditions@1
  key: walkers-not-walking
  value:
    description: Theo's group is no longer simply walking ahead.
    condition:
      dimension: walkers
      path: position
      notEquals: walking
```

Reference it with `{ conditionRef: walkers-not-walking }` inside `world.flow@1`, `story.events@1`, `quests@1`, or any condition tree. `conditionRef` is strictly same-domain in both directions (`public -> public` and `hidden -> hidden`; cross-domain references in either direction are rejected).

The SDK (`@covel/plugin-handlers-utils/conditions`), `world-flow`, `story-events`, `core-quest`, and dimension `transitions` share three-valued evaluation (`"true" | "false" | "undecided"`):

- A missing dimension, path, or field evaluates to `"undecided"` (including under `not`, where `not("undecided") === "undecided"`).
- `all` short-circuits on `"false"`; `any` short-circuits on `"true"`.
- `conditionFingerprint` changes whenever condition logic or localized judge text changes, invalidating stale caches during trial forks.
- Missing dimensions or optional receivers degrade to `"undecided"` with non-blocking warnings rather than HTTP 500 errors.

### Unified assets and `{ assetId }`

v2 retires the three media-asset index contracts (`character.portrait-assets@1`, `stage.scene-assets@1`, `stage.music-assets@1`). All images and audio live under `assets/` and are indexed by the host as `world.assets@1` (with an optional `assets/manifest.yaml`):

```yaml
# worlds/last-train/assets/manifest.yaml (excerpt)
assets:
  - id: portraits/dara-quinn.webp
    path: assets/portraits/dara-quinn.webp
    kind: image
    category: portrait
    mime: image/webp
    size: 336250
    sha256: 90767687f3a8e7b122f96baee6a0a971981471fd7c9eb0043e60c7c385f68ac6
    title: Dara Quinn
```

- Plugins accepting media references declare `assets: { kinds, refPaths, maxBytes? }` directly on `contributes.data.<namespace>`.
- Records reference media logically via `{ assetId: "portraits/dara-quinn.webp" }` instead of repeating 64-character SHA-256 hashes.
- On session creation, the host materializes and pins only assets referenced by active authorized plugins (plus cover and gallery), rolling back pins on failure.

<a id="language-files-namelocaleext"></a>

### Whitelist-only locale overlays (`locales/<locale>/`)

Sparse locale overlays live under `locales/<locale>/`, mirroring the root layout (for example, `locales/zh-CN/content/dimensions.yaml` or `locales/en-US/narrator.md`):

- Overlay directories must use full BCP-47 locale tags (such as `en-US` or `zh-CN`); bare language codes like `en` are rejected.
- **Whitelist enforcement**: Receiving plugins list permitted dot/`[]` paths in `contributes.data.<namespace>.authoring.translatablePaths`. When `allowedPaths` is passed to `applyLocaleOverlay`, translation is deny-by-default—any overlay leaf outside the whitelist (enums, stable IDs, condition operands) is rejected and reported so translations cannot corrupt logic values (such as turning `walking` into `back-on-train`).
- Within dimension values, only nodes annotated with `x-i18n: true` may be translated.

<a id="import-by-convention-no-descriptor"></a>
<a id="import-by-convention"></a>

## Immutable revisions, session bindings, and Trial-R2 fork

World Content v2 replaces `world_data_import_ledger` and row-by-row sync with immutable revisions and session bindings:

| Table                      | Scope   | Purpose                                                                                                                                   |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `world_revisions`          | global  | Immutable content-addressed revisions (`id`, `world_id`, `content_digest`, `manifest`, `public_content`, `narrator_content`, `hidden_content`) |
| `session_world_bindings`   | session | Binds `(worldId, worldRevisionId = R, locale, receiverBindings, dimensionProviderPluginId, loreOverride)`                                 |
| `session_seed_completions` | session | One-time seed markers `(sessionId, pluginId, contract, namespace, worldRevisionId)`                                                       |

<a id="world-records-and-world-packages"></a>
<a id="loading-at-startup-and-reconciling-seed--reconcile"></a>

### Publication and read modes

1. **Publication (`world_revisions`)**: Every load, import, or `PATCH /api/worlds/:id` validates record identity, contract schemas, cross-domain collisions, dependency cycles, and whitelist overlays, computes `contentDigest` across all domains and locale overlays, writes an immutable revision row, and updates `worlds.current_revision_id`. When deleting a dimension still referenced by transitions, flows, or events, `PATCH` returns non-blocking `reverseReferenceWarnings`.
2. **`readonly` mode**: Static definitions (such as `world.flow@1`, `world.rules@1`, `story.events@1`, `character.blueprints@1`, `character.secrets@1`, `stage.scenes@1`, `stage.music-tracks@1`) are never duplicated into `plugin_data`. Runtimes read them directly from `R` through the bound read-through facade, which re-checks plugin authorization on every read.
3. **`seed` mode**: Mutable initial state (such as `quests@1`, `items@1`, `affinity@1`, `character.portraits@1`, `world.dimensions@1`, `world.characters@1`, `world.lorebook@1`) is written once in the session creation transaction alongside `session_seed_completions`. Later world edits, plugin toggles, or forks never overwrite claimed mutable state.

- **Updating or re-publishing a world**: Editing or re-importing a world creates a new immutable revision `R2` while retaining `R` in `world_revisions` for every session still bound to `R`. Low-level `store.deleteWorld` and revision garbage collection never remove a revision still referenced by `session_world_bindings`.
- **Player-initiated world deletion**: `DELETE /api/worlds/:id` and BrowserVault `deleteWorld` explicitly cascade-delete that world's sessions before removing unreferenced revisions (matching the UI's "Delete world and its sessions" confirmation).

<a id="preflight-and-sync"></a>

### Preflight and Trial-R2 fork (replacing sync)

`POST /api/worlds/:id/sync-data` and `POST /api/worlds/:id/sync-dimensions` are retired.

- **Preflight**: `POST /api/worlds/:id/world-data/preflight` accepts a session ID or proposed plugins, exclusions, `packId`, and `locale`, returning `{ imported, targets, planned, worldRevisionId, diagnostics }` without writing.
- **Trial-R2 fork**: After publishing a new revision `R2` mid-session, call `POST /api/sessions/:id/fork`:

```json
{
  "fromSnapshotId": "<snap-id>",
  "saveName": "Trial R2",
  "targetWorldRevisionId": "<rev-r2>",
  "dryRun": false
}
```

- `dryRun: true` returns `200` with `{ eligible, targetWorldRevisionId, issues }` and writes nothing.
- Incompatible structural or visibility changes (such as a deleted active `stageId` or receiver/visibility conflicts) return `409` with the same shape.
- On success (`201`), the child session binds to `R2`:
  - `readonly` definitions switch to `R2`;
  - `session_seed_completions` are copied (no re-seeding);
  - `world-flow` progress reconciles by `stageId`;
  - `story-events` caches (`_hidden.judgments`, `_hidden.armed`, `_hidden.pending_options`) whose `conditionFingerprint` changed are invalidated, while revealed events and claimed rewards persist;
  - the parent session remains untouched on `R`.

<a id="target-uri"></a>
<a id="contract-resolution-and-preflight"></a>

## Contract resolution and target routing

v2 replaces descriptor URIs such as `to: world:metadata.*` and `to: contract:*+lorebook` with a plain `contract` field on each record envelope. The host routes records using active plugins' `contributes.data.<namespace>`:

- `accepts` selects which contracts the namespace receives;
- `visibility` (`public` / `hidden`) selects the permitted directory domain;
- `readMode` (`readonly` / `seed`) selects bound read-through vs one-time seeding;
- `lorebook: true` (`visibility: "public"` only) projects records into the session lorebook as well.

<a id="receivers-that-join-after-the-game-starts"></a>

### Receivers that join after the game starts

When a plugin that has not yet received this session's world data is enabled (`PUT /api/sessions/:id/plugins/:pluginId`), `readonly` bindings take effect immediately against `R`, and `seed` bindings run once if not yet recorded in `session_seed_completions`. Existing completion markers are never overwritten, so toggling a plugin off and on never resets progress.

<a id="worldir-and-plugin-projections"></a>

## WorldIR (runtime extraction only)

Import-time `contributes.worldProjections` is removed. `world-ir` now handles runtime post-turn fact extraction only: it reads `narrative-engine@2` output and publishes `world-ir@2`, consumed with `required: false` by `codex`, `core-quest`, `affinity`, `inventory`, and `npc-graph`. Static world rules live directly in `content/rules.yaml` as `world.rules@1` records (accepted by `living-world-rules` with `lorebook: true`).

<a id="world-character-schema"></a>

## World character schema

Top-level `characterSchema` in `world.yaml` defines non-reserved character `types` (excluding `player`) and `attributes`. Sessions copy `characterSchema` from their bound revision `R`; editing the world affects only new sessions or trial forks.

<a id="domain-characters-and-plugin-character-cards"></a>
<a id="one-character-file-per-world"></a>

## Characters, roleplay notes, and secrets

Character records use `world.characters@1` under `content/*.yaml` (typically `content/characters.yaml`). Roleplay notes and secrets are no longer embedded inside a `blueprint` field on the character record; they are separate contracts sharing the same `key` (`characterId`):

| Contract                 | Directory  | Visibility and purpose                                                                 |
| ------------------------ | ---------- | -------------------------------------------------------------------------------------- |
| `world.characters@1`     | `content/` | Public character profile (`id`, `name`, `aliases`, `type`, `description`, `fields`)    |
| `character.blueprints@1` | `content/` | Public roleplay notes (voice, personality, dialogue examples, scenario defaults)       |
| `character.secrets@1`    | `hidden/`  | Narrator-only character secrets accepted by `character-blueprint`'s hidden namespace   |

<a id="roleplay-notes-blueprint"></a>

### Roleplay notes and `character.secrets@1`

`character-blueprint` declares `blueprints` (`public`, `readonly`, `character.blueprints@1`), `secrets` (`hidden`, `readonly`, `character.secrets@1`), and `presence` (`public`, `seed`, `character.portraits@1`). Public profiles and narrator-only secrets remain cleanly isolated.

<a id="character-presence-portraits"></a>

## Character presence portraits

Portrait records use `character.portraits@1` (typically `content/portraits.yaml`) and reference files under `assets/portraits/`:

```yaml
- contract: character.portraits@1
  key: npc-dara-quinn
  order: 0
  value:
    schemaVersion: 1
    characterId: npc-dara-quinn
    displayName: Dara Quinn
    avatar:
      assetId: portraits/dara-quinn.webp
    sprite:
      assetId: portraits/dara-quinn.webp
    visuals:
      defaultVariant: default
      variants:
        - id: default
          outfit: operator
          expression: steady
          pose: radio
          sprite:
            assetId: portraits/dara-quinn.webp
```

For the full generation workflow, see [Character Portraits](../worlds/portraits.md).

<a id="scene-backgrounds"></a>

## Scene backgrounds

Scene records use `stage.scenes@1` (typically `content/scenes.yaml`), accepted by `scene-stage` (`public`, `readonly`, `assets`), with `day` and `night` images referencing `{ assetId }`. See [Scene Pictures](../worlds/scenes.md) for location matching rules.

<a id="background-music"></a>

## Background music

Track records use `stage.music-tracks@1` (typically `content/music.yaml`), accepted by `soundtrack` (`public`, `readonly`, `assets`). `cover`, `accentColor`, and `themeMusic` in `world.yaml` also point to paths or logical IDs under `assets/`.

<a id="images-visible-before-a-session"></a>

### Images visible before a session

World list and detail views serve only public `assets/gallery/` files (plus `cover` and `themeMusic` from `world.yaml`), rejecting symlinks and path traversal. Hidden content and `narrator.md` are never exposed on these routes.

<a id="ai-generated-results-and-file-export"></a>

## AI generation and revision

Worlds generated by `@covel/create` follow the same v2 layout and contracts. Public generation steps never read or emit `hidden/` records or `narrator.md`; browser-saved worlds preserve top-level `world.publicContent`. Author editing endpoints (`POST /api/worlds`, `PATCH /api/worlds/:id`, requiring `world.write`) accept full top-level `publicContent`, `hiddenContent`, and `narratorContent` domains; omitted domains are preserved.

<a id="plugin-selection-pluginpolicy"></a>

## Plugin selection (`plugins`)

`plugins` in `world.yaml` is an ordered, prefixed list:

- `pack:<id>`: initial pack followed by alternate packs.
- `plugin:<id>`: standalone plugin request preserved when switching packs.
- `contract:<name>@<major>`: versioned capability requirement.

`pluginPitch` optionally overrides default card copy (`label`, `description`, `reason`). `narrative-only` in `packs/builtin.yaml` sets `selectionPolicy: "explicit-only"` so data-inferred or recommended plugins are never pulled in automatically.

<a id="built-in-example-worlds"></a>

## Built-in example worlds

All four bundled worlds use the v2 layout and pass `pnpm validate:world --strict` with zero diagnostics:

| World                   | Featured v2 capabilities                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worlds/last-train`     | Reusable `walkers-not-walking` (`world.conditions@1` + `conditionRef`), deterministic `battery.transitions` (`applyRate` remainders + `flood-cutoff`), `x-format` hints, bilingual overlays |
| `worlds/lantern-barrow` | `tabletop-rules.rules.initial@1`, `check.system@1`, `encounter.foes@1` / `encounter.rules@1`, hidden story events                                  |
| `worlds/mistport`       | Dark-fantasy investigation, `content/` + `hidden/` (`character-secrets.yaml` and `story-events.yaml`), isolated `narrator.md`                      |
| `worlds/haruka-academy` | Visual-novel stage, `stage.scenes@1` day/night backdrops, `character.portraits@1` `{ assetId }` variants, isolated character secrets               |

<a id="companion-plugin-data"></a>

## Companion plugin data

Run `pnpm describe:authoring` (with `--plugins <dir>` to include community packages) to list every installed plugin's declared data contracts, `readMode`, `visibility`, `translatablePaths`, and examples. Common built-in contracts:

<a id="check-system"></a>

- **Check system (`check.system@1`)**: accepted by `dice-check` / `tabletop-rules` (`public`, `readonly`).

<a id="encounter"></a>

- **Encounter (`encounter.foes@1`, `encounter.rules@1`)**: accepted by `encounter` (`public`, `readonly`).

<a id="check-consequences"></a>

- **Costs of failure (`check.consequences@1`, `check.clocks@1`)**: accepted by `dice-check` (`public`, `seed`).

<a id="static-validation-pnpm-validateworld"></a>

## Static validation (`pnpm validate:world`)

```bash
pnpm validate:world worlds/my-world
pnpm validate:world --strict --plugins ~/.covel/plugins ~/.covel/worlds/my-world
```

Validation reuses the publisher's static checks without creating sessions or executing plugin code:

- Record envelope shape, `(contract, key)` uniqueness, and cross-domain collision checks;
- `world.dimensions@1` schema, `x-format`, and acyclic `transitions` checks;
- `world.conditions@1` tree shape, depth/node bounds, and same-domain `conditionRef` checks;
- Plugin `authoring.references` pointing to attributes, dimensions, characters, assets, conditions, and contract records;
- Full BCP-47 locale tags and `translatablePaths` whitelist enforcement under `locales/<locale>/`;
- `assets/` file size, MIME, SHA-256, and path-containment checks;
- Estimated token budgets for lore and constant lorebook entries (`prompt-size` warnings).

## Public assets and display state

Presentation functions may read only their own package's declared public asset namespace and display state; `hidden` records and `_hidden.*` never enter projections. See [Presentation runtimes](./plugins.md#presentation-runtimes).
