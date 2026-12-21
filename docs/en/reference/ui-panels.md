# Front-End Panel Architecture

This page explains where plugin content appears in the session screen and how it is shown: the right-side panels, plugin cards in chat messages, stage mode, and the status display at the top. Anyone who writes plugin UI or maintains the front end needs it.

The basic idea has one rule. A plugin describes its UI in a JSON document (called a **UI spec** below), and the framework finds it, connects the data, and draws it. A plugin does not write React code.

- For what each component is and which properties it has, see the [component catalogue](./ui-components.md).
- For how to build a panel, see [plugin UI](../plugins/ui.md).

> [!NOTE]
> The DashScope / OpenAI image generation and MiMo TTS described here come from the [official community plugin repository](https://github.com/covel-ai/covel-plugins). They show up, with their tools and UI, after you install them and authorize them in a session.

## UI without server code

JSON panels, templates, views and composer modes can ship in a [declarative package](./plugin-installation.md#declarative-plugins). Classic `.js` files in a valid webview asset plan run only in the browser sandbox and grant no server-code permission. `bridge: session` still needs independent read consent for the current spec, HTML and multi-file asset digest. Denial or revocation leaves the ordinary game UI usable; script changes require consent for new content. Host back/default controls stay outside the iframe. CSP, message-source validation and per-action restrictions remain; page writes require separate capability consent; independent main/composer replacement follows the same content consent.

Preparation and session plugin rows disclose model use and actual agent triggers before enable. UI-only packages have no model notice. The notice grants no sandbox capability.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│  Header: Session ID | Phase | Execution Status                  │
├──────────────────────────┬──────────────────┬───────────────────┤
│  Center: Message Area    │                  │  Right: Plugin    │
│  ────────────────────    │                  │  Panels           │
│                          │                  │  ──────────       │
│  - Turn messages         │                  │  vertical bar     │
│  - Plugin message surface│                  │  ┌──┐             │
│  - Prose / Form / Alert  │                  │  │  │ World       │
│  - Guide / Codex         │                  │  │  │ Character   │
│                          │                  │  │  │ World Data  │
│                          │                  │  │..│ (more)      │
│                          │                  │  └──┘             │
│  Player Input            │                  │  Panel Content    │
│  [Your action...]   [→]  │                  │  (json-render)    │
└──────────────────────────┴──────────────────┴───────────────────┘
```

The navigation position and the vertical icon bar on the right in the diagram show the `classic` layout. Theme packages can change these structures with `layout`: an icon navigation on the left, text tabs, a scene picture that fills the session area, and so on. See [theme packages §3.1](./theme-packages.md#31-layout-presets-layout).

A layout changes only where things are placed. How panels are found, grouped and ordered, and how data flows, do not change with the layout. A plugin declares `ui.right` / `ui.message` once, and every layout renders it from the same spec.

## Session Toolbar, Player Status and Scene HUD

The session toolbar and status display read the World Model and public kernel UI slots, without reading plugins' private namespaces directly. Plugins supply slot values, so the same interface works across worlds and plugin combinations. A display item is hidden when its data is absent.

| Shown content                   | Data source                                                                                                                                                                                                                             |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| World name, turn count          | `WorldRecord.name`, `SessionRecord.completedPlayerTurns`                                                                                                                                                                                |
| Current scene name              | `name` in the `stage.backdrop@1` slot                                                                                                                                                                                                   |
| Player stat gauges              | Session World Model: the primary seat’s current character (see [Seats](./world-model.md#seats)), plus attributes in the character schema with `category: "stats"`, `type: "number"`, and both `min` and `max` declared; up to 4 items   |
| Carried items                   | String items of the `type: "array"` attributes with `category: "equipment"` on the same player character record, merged in schema order                                                                                                 |
| Characters on stage (scene HUD) | The actors in `stage.cast@1` who have not left (up to 3), with avatars from `character.visual@1` looked up by character ID; only the name is shown when there is no picture                                                             |
| "Speaking" marker               | The last paragraph with a speaker in the latest story; it matches an actor on stage by character ID when the segment has `speakerId`, otherwise by `displayName`. Only committed segment names and resolved speaker identities are used |
| Chapter banner                  | In a layout with `backdrop: "banner"`, the world header image, the world name and the first three tags, shown above the first message                                                                                                   |
| Status summary                  | The `session.summary@1` slot: a few lines that any plugin can provide and that should be seen at a glance, such as the current goal, the time and the inventory. See [Session summary](#session-summary) below                          |

Where this content goes:

- In a layout with `panelTabs: "bar"`, the player name, stat gauges and carried items are fixed below the tabs of the right-side panel.
- In a layout with `backdrop: "scene"`, they are drawn together with the characters on stage, over the lower-left corner of the scene picture. This area is called the scene HUD.
- The scene HUD needs a session area that is wide enough (about 66rem). When it is not wide enough, the HUD gives way to the story bar, and the status is shown in the right-side panel instead. The two never appear at the same time.
- With `backdrop: "scene"` and a scene name, the toolbar shows the scene name as a large title, and the world name and turn count are shrunk into one line above it.

How world authors and plugin authors get content to appear here:

- To show a value as a gauge, declare it as a `stats` attribute with a range in the character schema. A `stats` number with no declared range is shown as a line of numbers, up to 4 items.
- To make an item appear in carried items, declare it as a string array of the `equipment` category.
- Neither of these needs plugin UI.
- A plugin's own data (quests, inventory, time) does not go into character records. It appears in the same place through the `session.summary@1` slot.

To the right of the toolbar are the "Read / Stage" switch (with a trailing ▾ that lists plugin pages when there are any), the "Menu" and the "Side panel" toggle. "Waiting for you · N" is a status chip on the left of the toolbar.

The "Menu" has three sections:

- **This game**: "This game's settings…" (saves, the plugins in this game and a collapsed "Advanced" block, opened as a drawer that replaces the old left rail), "Start over" (asks first, then returns to this world's start screen without deleting the save) and "Export save".
- **Preferences**: the background-music switch and volume (marked as applying to all games, shown only when the world has music), "This game's theme" (shown only when a plugin provides themes, with "Restore default appearance") and "Settings…".
- **Developer**: shown only when "Developer mode" is on, with the detailed view, raw view, debug traces and Database. If developer mode is turned off while a session is on the detailed or raw view, it returns to Read.

The top bar holds only "World", "Games", "Settings" and the bell. "Games" appears only while a game is open; "Debugger" appears only in developer mode. Dark mode and the interface language are in Settings.

## Notice center

Everything the app tells the player goes through one channel with three looks. Nothing full-width sits between the session header and the story, so the backdrop runs from the header down to the composer.

| Look        | When                                                                                                                                                              | Where                                               | When it goes                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Toast       | A one-shot result: exported, save failed, network error                                                                                                           | Top-right, under the app bar and the session header | Fades after 3 s (errors 6 s); hover or keyboard focus pauses it; at most 3 at once, older ones fall into the bell history          |
| Card        | Something the player has to handle: a plugin waiting for approval, a failed preparation, an interrupted turn, problems with world data, a theme that did not load | The same place, stacked above toasts                | Never times out; removed automatically when the problem is gone. The × only collapses it: it stays in the bell and can be restored |
| Status chip | Something in progress: auto-advance 2/5                                                                                                                           | A small chip in the session header                  | Gone when the state ends; selecting it runs its action (for example, stop advancing)                                               |

- **The bell.** The bell in the app bar or at the bottom of the left navigation rail counts cards that are still open, including collapsed ones. The popover opens toward the side with more room, stays within the window, and scrolls when its content is too long to fit. It lists open cards first. Select one to restore and focus it. A card that changed while collapsed adds a ring around the count. Below are the latest 50 history entries per scope ("This game" or "All"): toasts, resolved cards, and background failures that only go to history, each with a time and copyable detail.
- **Background failures that only reach the bell.** Failed context compaction, failed post-commit fan-out, aborted hooks, dropped sub-agent writes, gateway and fetch failures, and failed commands do not pop up. They leave one plain line in the bell history with the raw payload as copyable detail. With "Developer view" on in Settings they also show as toasts.
- **What stays elsewhere.** Notices that belong to one turn stay in the story: the error box in a turn, the execution timeline, the "N actions from this turn did not take effect" footer (it no longer also pops up a toast), the line of feedback under the composer. Notices that belong to the settings dialog stay in the dialog, because a modal dialog blocks anything outside it. Confirmation dialogs and the overlays for "the whole app is unavailable" are not part of the notice center.
- **Host controls.** The notice area carries `data-covel-host-controls`, so plugin themes cannot restyle it. Notices sit below the app bar, the session header, the plugin page bar and any open page permissions menu. On desktop, notices appear to the left of the open right-side panel, leaving its tabs clickable. On a phone the area spans the width with a 16px gutter.
- **Layers.** Cards are drawn inside the app, under the session header's menus, popovers and dialogs, so an open menu is never hidden by a card. Toasts stay only a few seconds and often report an action taken inside a dialog, so they are attached to the page body and sit above everything.
- **Failed panel actions.** The calling UI displays an error once for `invokeRuntime`, `invokePluginAction`, `invokeCommand` and `emitEvent`, including HTTP 500/503 and network failures. The RPC HTTP layer does not add a second generic error toast; business failures still use the existing result notices.
- **Who publishes.** Each feature in a session registers its own notice while its condition holds and withdraws it when the condition ends. `emitToast(kind, message, detail?)` still works and publishes a one-shot toast.

## Navigation Across Pages

Another page can jump into a session with a parameter and ask for a panel to be opened:

```text
/session?sid=<sessionId>&panel=plugins|images
```

- This request is used only once. After the session is restored and `GameView` has mounted, the page handles the request and removes the `panel` parameter from the address.
- On a phone, the request is not swallowed by the drawer: the page waits until the drawer and the asynchronously loaded UI specs are both ready, and only then selects the target panel.
- The Images panel (a right-panel tab, also reachable by the `?panel=images` link) opens only a right-panel spec declaring top-level `navTarget: "images"`; icons do not assign navigation destinations. If several panels declare it, the first by `groupOrder` and load order wins. Undeclared panels remain manually accessible; community image plugins must add this field to their gallery spec. After a successful load, a missing target (including an explicitly requested plugin panel) clears the request and shows “This panel is not available in this session.” Later spec reloads do not replay it. A failed load retains the request until the player retries loading.
- When the session ID changes, the session view is rebuilt as a whole. This keeps drafts and panel selections from mixing with the previous session.
- The debug page switches its data by the `sid` in the address. When you return to the session from the debug page, the ID currently being viewed also takes priority.

## Right Panels (Plugin-Driven)

The right-side panels are the main place where plugins show their state. First, some behavior that players can see directly:

- The session view keeps the tabs, the specs and the interaction state. On a phone, closing the drawer and opening it again keeps them.
- When a panel fails to load, the error and a retry button are shown. A panel that loaded successfully before stays on screen.
- Read-only plugin cards in past turns are mounted only when they are expanded.
- The execution status shows why a runtime was skipped. After the subscription drops, you can retry it by hand. When a normal action stream ends, the background subscription is restored; this does not count as a network reconnect.
- The local display cache for execution steps merges updates that arrive within 250ms into one update. It keeps at most the latest 500 lines, and it saves what has not yet been written when you leave the session. Real recovery still depends on the server's execution records.
- When the selection, the font, a menu or the size of a container changes, the tab bar keeps the current tab visible. Horizontal text tabs are centered. The vertical icon bar scrolls only as far as needed to show the selected item.

### Design Principles

- **A plugin's status panel is declared by `ui.right`.** It appears together with the built-in "World" document entry from the framework. The raw "Database" tab appears only after you turn on Developer mode. See below. Lorebook has only an HTTP API. See the note at the end of the [World document](#world-document-framework-owned-tab) section.
- **The framework does not know specific plugins.** It finds panels through `/api/ui-specs`.
- **It renders with json-render.** A plugin provides a JSON spec, and the framework provides a fixed set of components (the catalog).
- **The data comes from pluginData.** When plugin data changes, the server sends a `plugin-data.changed` SSE event, and the panel updates.

### Panel Discovery Flow

```
session created → GET /api/ui-specs?sessionId=<id>
  → server filters by the session's active set (session plugin scope)
  → { right: [...], message: [...], view: [...], diagnostics: [...] }
  → tabs are generated from right[] (icon + label)
  → each tab maps to one json-render Renderer
  → pluginData[pluginId][namespace] is injected as state
```

> [!NOTE]
> A request without `sessionId` returns every plugin in the registry snapshot. It is used for startup and debugging. `right-panel.tsx` clears its state when you switch sessions and fetches again with the new sessionId, so no tabs from the previous session are left behind.

When you switch sessions, these things also happen:

- The selected group, the sub-panels and their local UI state are reset together.
- Plugin data is loaded with the target sessionId, so a response from an old session cannot be written into the current one.
- When the selected plugin group is removed, the view goes back to the "World" document.
- The vertical navigation can scroll on its own, and the narrow-screen overlay can hold a very long list of panels.

**The Database tab belongs to Developer mode.** It lists, row by row and as stored, every public plugin row, including content that is written only for the narrator to see, such as secrets on a character card. So it does not appear in the play screen by default.

- When the player turns on "Developer mode" (`ui.developerView`, off by default) under "Advanced" at the bottom of "General" in Settings, an extra "Database" tab appears in the right-side panel, together with the storage line, raw IDs, plugin step counts and the raw-data box in the "Waiting for you" dialog.
- When it is turned off, the tab and its content are removed together, and an `open-database` navigation request goes back to the "World" document.
- The `/debug` page always shows the full view.

The Database panel's manual refresh, its retry after a failure, and its automatic refresh triggered by status events all use one request lifecycle. After the session or the refresh version changes, data and errors from old requests are ignored. They also cannot change the loading state of the current request.

### Currently Registered Panels

The second column is the panel ID, which is the `id` in the UI spec. Every right-side panel of a built-in plugin must be listed in this table (a test checks this).

<!-- prettier-ignore -->
| Plugin/runtime | Panel ID | Icon | group | Data namespace | Description |
| --- | --- | --- | --- | --- | --- |
| affinity | affinity | heart | affinity | affinity | Affinity panel (two-way player↔NPC score bar + tier badge + reason for the latest change) |
| char-creator | character | users | character | session.characters | Character list (its type is defined by the current character schema) |
| character-blueprint | character-presence | image | character-art | presence | Character portrait gallery (`PortraitGallery`, read-only display, the player can upload to replace an avatar, `alwaysRender`) |
| codex | codex | book-open | codex | entries | Knowledge codex |
| core-quest | core-quest | scroll-text | core-quest | quests | Quest log (in progress, with a checklist of objectives / completed / failed groups) |
| dice-check | dice-check-panel | dices | (none) | checks | Check records (a reverse-order list of receipts: dice formula / success or failure colors / critical emphasis / the cost a failure paid, `alwaysRender`) |
| dice-check | dice-check-clocks | skull | (none) | clock-progress | Clocks (failure clocks defined by the world: progress bar + `filled/segments` badge, with the consequence shown once full) |
| encounter | encounter-panel | swords | (none) | encounter | Encounter (the current or last fight: round, your hit point bar and conditions, each foe's hit point bar and status, and the result once it ends) |
| inventory | inventory | backpack | inventory | items | Inventory (equipped group + backpack list, quantity badge + tags pill, `alwaysRender`) |
| dashscope-image-gen · openai-image-gen | `<plugin>-gallery` | image | image-studio | images | Story illustration gallery (`MediaGallery`, `alwaysRender`); each of the two image plugins has its own, and both group IDs are `image-studio`. Both provide the single-provider extension point `media.image-flow@1`, so only one of them can be enabled in the same session |
| dashscope-image-gen · openai-image-gen | `<plugin>-jobs` | loader | image-studio | \_jobs | Generation job view (`JobList`, `alwaysRender`) |
| dashscope-image-gen · openai-image-gen | `<plugin>-trigger` | wand | image-studio | (none) | "Generate image" manual trigger button (`expectsBackgroundFollower`, `alwaysRender`) |
| mimo-tts | mimo-tts-audio-tab | headphones | tts-studio | tracks | Narration voice playlist (`AudioPlayer`, `alwaysRender`) |
| living-world-rules | living-world-rules | book-marked | world-data | rules | World rules (long-term settings / taboos, read-only; seeded by the world-data import, a sub-tab of the `world-data` group) |
| memory | memory | brain | (none) | blocks | Memory blocks. The memory plugin updates its own memory blocks in a background job after the turn, and the panel displays them |
| npc-graph | npc-graph | network | npc-graph | nodes + edges | NPC relationship graph (force-directed visualization) |
| scene-stage | scene-stage | image | scene-stage | stage | Current scene stage (read-only): scene name + day/night badge + `sourceLabel` status text (shows "No background" when the scene is not in the registry) |
| scene-stage | scene-cast | users-round | scene-stage | active-cast | Characters on stage in the current scene (read-only, only name + role; the internal selection signal stays in plugin_data, `alwaysRender`) |
| tabletop-rules | tabletop-rules | dices | (none) | checks | Attribute check entry button (calls `tabletop-rules/check` to open the check form, `alwaysRender`) |
| world-flow | world-flow | route | world-data | progress | Current story-flow stage, brief and goals |
| world-init | world-overview | map | world-data | session.dimensions | Current value and version of any dimension (read-only during play), plus pending settlement recovery (`alwaysRender`) |
| world-init | world-schema | sliders-horizontal | world-data | session.characterSchema | Character attribute schema |
| world-time | world-time | calendar-days | (none) | clock | Current world time (`/current/display` + reason for the change) |
| world-time | time-definition | calendar-days | (none) | definitions | Time rules (the current calendar definition, read-only; when there is no definition, it explains the default calendar) |

Notes on some groups:

- **The `world-data` group** (group name "World Data") brings together three specs: `world-overview` and `world-schema` from `world-init`, and `living-world-rules` from `living-world-rules`. They form one outer tab, and horizontal sub-tabs switch between the overview, the attributes and the world rules. The `WorldDimensions` in the overview reads the public current values of the session directly. It does not build them from `entries` or the world's initial values. A dimension also no longer has a copy in a constant lorebook.
- **The `character` group** is the character list from `char-creator`. It reads `session.characters` from the session's World Model, which is the live state of the current save. A world's characters are imported from its character file into the World Model, and a plugin's data about a character (such as the roleplay notes of `character-blueprint`) is stored in the plugin's own namespace, keyed by the character's ID. Characters are created and imported through the World Model. Plugins do not copy characters to each other.
- **The `npc-graph`** panel uses `dataSource.bindings` to connect its own `nodes` and `edges` namespaces into the panel state. It then passes them as properties to `GraphCanvas`, which draws the relationship graph (`react-force-graph-2d`, loaded on demand).
- **The `memory`** package registers the `prompt.segment@1` and `memory.block-definitions@1` services and a right-side panel. `runtimes/extract/RUNTIME.md` reads the frozen `turn-digest@1` and, as a background job with `settle: true`, updates this plugin's `blocks` namespace. The panel reads these blocks directly. Its prompt segment is at the turn level and sits in the turn context after the history. In a session where this plugin is disabled, extraction does not run, the next turn does not wait for its job, and no memory is injected.

### Dynamic Dimensions Overview and Corrections

The `WorldDimensions` component shows the current values of the world's dimensions. The generic `SessionDimensionsPanel` connects it to `dimensions` and `dimensionSettlements` in the session snapshot, along with trusted provider and recovery metadata. It does not take a different branch for each dimension ID.

Each public dimension item is `{name,description?,schema,value,version}`. The panel shows the name, the stable ID and the version of the value. It does not show the initial value or the maintenance rules.

- **Display.** Scalars are shown directly. Objects are shown field by field. Arrays, or objects keyed by dynamic names, can be shown as rows and columns according to the schema's properties, with column headers taken from `title` or the field name.
- **Read-only and editing.** The dimension panel in the play screen is read-only. Only the pending settlement recovery card can be acted on. Field editing (`allowValueEditing`) is turned on only in the session data view of the debug page. When it is on, the basic schema supports field editing and adding or removing array items and named records. Complex nested values have a clear JSON editing entry.
- **Validation.** The client and the submit boundary share `validateDimensionValue`. Missing values, nullable values and out-of-range errors are not fixed by forcing a type conversion. `x-i18n` nodes are shown in the right locale. Plain JSON does not try to guess translations.
- **Saving.** A save sends the `expectedVersion` from when editing started. It sends a runtime RPC through the host-specified `editorRuntimeId`, and does not bypass the reserved namespace to write directly. When a conflict happens, the panel refreshes the current value and shows an error. The player checks it and submits again. Nothing is overwritten silently.
- **Pending settlement card (pending).** The card shows the logical turn of the source and the reason for the failure. It offers three actions: retry, mark as handled manually, and mark as skipped. Retry calls `trackerRuntimeId` directly and includes the receipt `sourceTurnId`. The last two are written as final states by the editor against `source.resultId`. An ordinary saved value does not clear a pending state.
- **When editing is disabled.** While a turn is running or a request is being processed, the edit buttons are disabled. After an action, the session view is fetched again to check the committed values and receipts. The `submitted` value returned by the runtime is not treated as saved to the database.
- **When there is no recovery entry.** If there is no trusted recovery entry, the panel is read-only. It does not fall back to the author's initial value.

Do not confuse the two editors:

- The world author's editor edits the full, open definition map. It allows any legal ID. The nine genre structures are only optional templates.
- The debug page edits the current values of a session. It cannot create new definitions or change schemas.

For the raw declaration format, the rebuild requirements for development data, and the recovery calls, see [World Data](./world-data.md#dynamic-world-dimensions-dimensions) and [API](./api.md#dimension-editing-and-recovery-of-pending-settlements). Hidden events currently have no editor for their triggers or payloads (#97).

### World Document (Framework-Owned Tab)

The "World" tab is provided by the framework itself. It sits next to the plugin tabs, but `/api/ui-specs` does not affect it.

- **Data source**: the current world record’s `lore` and editions in `metadata`. `localizedWorldText` selects the session’s content language; changing the UI language during play does not change it. World loading and import populate the store. See [Session language](./i18n.md#the-session-language-is-locked-at-creation) for edition selection and fallback.
- **Interaction**: rendered as Markdown (`@/components/ui/markdown`, `react-markdown` + `remark-gfm`). When `lore` is empty, `description` is shown. If that is also empty, "No world document" (`worldDocumentEmpty`) is shown.
- **Narrator-only text**: content between `<!-- narrator-only -->` and `<!-- /narrator-only -->` is not shown (`playerVisibleLore`, in `@covel/shared`). When the whole file is marked, it is treated as an empty `lore`. The "World Document" on the getting-ready screen and the world detail page use the same function. For how to write it, see [World Data](./world-data.md#narrator-only-lore-narrator-only).
- **Implementation**: `apps/web/src/components/session/world-document-panel.tsx`. It is mounted in `right-panel.tsx` as the `world` tab, and `game-view.tsx` passes the world summary and session language; the panel then loads the full record by world ID.
- **Isolation rule**: the code of this tab belongs to the framework. It depends only on the public fields of `WorldRecord` and does not know any plugin ID.

> [!IMPORTANT]
> Hiding `narrator-only` content is to avoid spoilers, not to keep secrets. The full text is still in `WorldRecord.lore`.

> [!NOTE]
> The Lorebook is still served by the HTTP API (`GET/PATCH/DELETE /api/sessions/:id/lorebook[/:entryId]`). No built-in interface uses it at the moment. When it needs to be shown, a plugin can build its own view with a `ui.right` JSON spec.

### How to Declare a Panel

A plugin lists the paths of its JSON files under `contributes.ui.right` in `PLUGIN.md`:

```yaml
# PLUGIN.md
contributes:
  ui:
    right:
      - ./ui/my-panel.json
```

When this page says `ui.right`, `ui.message`, `ui.view` or `ui.segment`, it means these keys under `contributes.ui`. These four placements use panel/template schemas; `ui.theme` uses the [separate theme schema](./theme-packages.md#restricted-themes-supplied-by-plugins); a right panel can also select the stage decision area with `surfaces`, and story paragraph templates are described in [Segment templates](#segment-templates). Other placements, including the removed `left`, are ignored with a log message at load and reported as unknown fields by `pnpm validate:plugin`.

### JSON Spec Format

`description` is an optional translatable description. `bridge: "session"` is only for a `webview` in `ui.view`; see [Plugin views](#plugin-views) for scope and consent.

```json
{
  "specVersion": 1,
  "id": "world-entries",
  "group": "world-data",
  "groupLabel": "World Data",
  "label": "Entries",
  "icon": "book-marked",
  "dataSource": { "namespace": "entries" },
  "emptyState": {
    "message": "World entries not yet generated, waiting for initialization…"
  },
  "view": {
    "component": "Accordion",
    "repeat": { "statePath": "/entries", "key": "key" },
    "children": [
      {
        "component": "Section",
        "props": { "title": { "$item": "key" }, "icon": "chevron-right" },
        "children": [
          {
            "component": "JsonView",
            "props": { "value": { "$item": "value" } }
          }
        ]
      }
    ]
  }
}
```

Key fields:

| Field                  | Description                                                                                                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `specVersion`          | The version of the UI spec. It can be left out, and then it is treated as v1. A version higher than the server supports is rejected. See [Spec validation and versions](#spec-validation-and-versions)                                                        |
| `id`                   | The unique identifier of the panel                                                                                                                                                                                                                            |
| `group`                | Panels with the same `group` are merged into one outer tab                                                                                                                                                                                                    |
| `groupLabel`           | The name of the merged outer tab. Optional; when left out, the `label` of the first spec is used                                                                                                                                                              |
| `label`                | The panel's own name, shown on its sub-tab                                                                                                                                                                                                                    |
| `shortLabel`           | The short name used on the tab bar. Optional. See [activity-bar short labels](#activity-bar-short-labels)                                                                                                                                                     |
| `icon`                 | The icon name (Lucide, kebab-case). Only the icons the framework allows can be used. For the full list, see [Component catalogue / Display](./ui-components.md#display)                                                                                       |
| `dataSource.source`    | Generic read-only session source: `session.characters` (keyed by character ID) or `session.characterSchema` (the schema itself, with attributes at `/attributes`). Takes precedence over `namespace`; missing data is an empty object.                        |
| `dataSource.namespace` | Which data the panel reads: `pluginData[pluginId][namespace]`. `_jobs` is a special value, see below                                                                                                                                                          |
| `dataSource.bindings`  | Optional. Connects up to 8 more of the plugin's own namespaces, see below                                                                                                                                                                                     |
| `emptyState.message`   | The hint shown when the data is empty. See [Empty state rendering](#empty-state-rendering)                                                                                                                                                                    |
| `view`                 | The interface itself: a tree built from catalog components. The web interface runs only this declarative kind of spec. Interface declarations that are not JSON, such as `.tsx` or `.js`, are not supported. The API gives a diagnostic and removes that item |

Session sources update from complete snapshots and committed character/schema events without a plugin-owned copy. World Model fields such as characters, character schema and dimensions remain separate at the top level. Invalid dimension snapshots show a local panel notice; the opening scene still shows the world name and tags.

**`_jobs`: a virtual data source for background jobs.** When `dataSource.namespace` is set to `_jobs`, the panel receives this plugin's background manual jobs and event jobs (mapped from `_runtime_jobs`). They are keyed by jobId, and each value contains:

- `status`: `pending` / `done` / `failed`
- `runtimeId`, `turnId`, `startedAt`, `completedAt`, `durationMs`
- `message`, `error`, `reason`, `runtimeResults`, `deferredJobs`

`message` appears only on prompt generation jobs queued with `expectsBackgroundFollower`. While it is running, it reads "Generating image prompt". After it is queued behind other jobs, it reads "Image job queued". It is shown in the player's language.

**`dataSource.bindings`: connecting more of your own data.** For example:

```json
{ "nodes": "characters", "edges": "relations" }
```

- The panel receives the data of these two namespaces in the current session under `/sources/nodes` and `/sources/edges`, and refers to them with `$state`.
- Both the names and the namespaces must be fixed strings. They cannot point to another plugin.
- When you switch sessions, these values are refreshed together with the data source. A namespace that does not exist is an empty object.
- The main `namespace` still decides the panel's ordinary data, and whether the panel counts as "empty".

### Spec Validation and Versions

A UI spec is **untrusted plugin input**. Its rules exist once: `pluginUiSpecIssues` in `@covel/shared` (`packages/shared/src/schemas/ui-spec.ts`). `pnpm validate:plugin`, the ZIP install and `/api/ui-specs` all use it when they load a panel, so a spec that passes the check is not dropped in the game for its format.

- **Versions.** `specVersion` can be left out, and then it is treated as v1. A version higher than the host supports (currently `CURRENT_UI_SPEC_VERSION = 1`) is rejected. This way, an old host that meets a new plugin package reports a clear error instead of drawing a broken panel.
- **`webview`.** Single-file `entry` points to an `.html` file in the package of at most 512 KiB; views also support [multi-file pages](#multi-file-pages); `height` is an integer from 80 to 800. `surfaces` can only be `panel` and `stage`. A `webview` without `bridge: "session"` cannot bind `dataSource.source` (`session.characters` or `session.characterSchema`), and its bridge RPC responses are serialized to a bounded public outcome with internal trace and hidden keys stripped.
- **Data ownership.** `pluginId`, `sourcePlugin` and `sourcePluginId` can only name this plugin's ID; `dataSource.bindings` can only be fixed namespaces of this plugin, at most 8.
- **Either `view` or `webview`, not both.** Each spec must declare `view` (an object) or `webview` (an HTML document). If both are present or both are missing, validation fails.
- **Recursive validation of `view`.** The checks cover `component` / `type`, `children`, named `slots`, `repeat`, and the structure of the action bindings in `on` / `watch`. Component names must be in the shared `PLUGIN_UI_COMPONENT_NAMES`. An unknown component produces a diagnostic with its path on the server. `props` and directive expressions are not restricted. They are parsed at runtime by the components and json-render, so plugins can extend the shape of their data.
- **Declarations that are not JSON.** `contributes.ui` accepts only `.json` files. `pnpm validate:plugin` and installation reject any other file; at load such an entry gets a diagnostic, and the other valid JSON specs from the same plugin are still shown. The browser never runs a plugin's component file.
- **When a custom component is needed.** Declare `webview.entry` and provide a separate HTML file. Or compose catalog components and bind the framework's actions. The browser does not import a plugin's `.tsx` / `.js` modules directly; multi-file pages may load classic `.js` scripts from their published root.
- **One bad spec does not break the whole response.** A spec that fails validation is removed from where it sits, and the top-level `diagnostics[]` of the response gives the specific diagnostic:

  ```ts
  { pluginId, runtimeId, slot, specIndex, specId?, issues: [{ path, message, code }] }
  ```

  It says which plugin, which field and what the problem is, instead of a vague "Invalid panel spec".

- **How the front end uses these diagnostics.** `right-panel.tsx` prints the diagnostics to the console in development mode. The local fallback message in `plugin-panel.tsx` also includes the spec name and the specific reason: a missing `view`, a `view` that is not an object, or a conversion failure.

UI declarations come from the registry snapshot taken at startup. Static assets are loaded on demand and cached by snapshot. A GET request only reads and filters by the session's active set. It does not scan the plugin directory, and it does not write UI definitions into `plugin_data` (see [api.md](./api.md#get-apiui-specs) for details).

When static assets are read, the real path is checked after symbolic links are resolved. A link that points inside the plugin root is allowed. A link that points to a file or directory outside the root is rejected. When a spec cannot be read or breaks a rule, only that spec is removed, with an explanation in `diagnostics[]` and in the server log; the plugin's other panels are still shown.

### Activity-Bar Short Labels

What name a tab shows depends on the layout's `panelTabs`.

**`panelTabs: "bar"` (horizontal text tabs)**

- Tabs show `shortLabel`. When none is declared, the full `groupLabel` / `label` is shown, without truncation.
- When not all tabs fit, the tab bar can scroll horizontally, and the mouse wheel can scroll it too. The truncated side fades out, and the selected tab stays in the middle.
- At the end of the tab bar there is one more "All panels" button. Clicking it opens a grid of all tabs with their full names.

**`panelTabs: "rail"` (vertical icon bar on the right, activity-bar)**

Each tab has only a very narrow space for text. When no `shortLabel` is declared, the framework cuts `groupLabel` (or `label`) mechanically:

- Chinese text with 2 or more characters → take the **first two characters** (for example, the Chinese for "Core Memory" is cut to its first two characters)
- Several English words → take the first letter of each word, capitalized, up to 3 ("Core Memory" → "CM")
- Anything else → take the first 4 characters

When a cut-off name is not recognizable, or it clashes with another tab's name, declare `shortLabel` at the top level of the spec:

```json
{
  "label": "Core Memory",
  "shortLabel": "Memory"
}
```

```yaml
# locales/zh.yaml
messages:
  Core Memory: 核心记忆
  Memory: 记忆
```

The merge rule is the same as for `groupLabel`: within the same `group`, the first one declared is used. We recommend that every spec in a group sets the same `shortLabel`, so the result does not depend on the loading order.

**Who owns the interface text.** A plugin's group names, short labels, panel labels, buttons and form fields are written in `plugins/<id>/ui/*.json` (in English), and translations are written in `plugins/<id>/locales/<locale>.yaml`. The framework's own i18n dictionary holds only the framework's navigation, system buttons and common status text. When several plugins share one `group`, each plugin's spec should set a matching `groupLabel`. The short label on the tab is decided by the first `shortLabel` in the group.

Implementation: `compactTabLabel()` and `aggregateSpecsIntoGroups()` in `apps/web/src/lib/plugin-panel-tabs.ts`.

### Empty State Rendering

When a panel's namespace has no data (`Object.keys(data).length === 0`), `PluginPanel` does not render the `view`. It shows a single centered italic hint line instead.

**Which sentence is shown**: first the `emptyState.message` declared by the spec. When none is declared, an automatically generated line is used: "`<panel name>` has no data yet, waiting for the game to progress…".

**How to write it**: write the English in the spec, and put the translation in `locales/<locale>.yaml`. See [plugin UI text rules](#plugin-ui-text-rules) below.

```json
"emptyState": {
  "message": "No characters yet…"
}
```

**Convention**: every right-side panel that renders from namespace data **must** declare `emptyState.message`, and the hint must fit the panel's own business. Do not use a generic line. Examples from the built-in panels (English text; each one has a Chinese translation in its locale file):

| Panel spec             | Empty-state hint                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `character-panel.json` | No characters yet. They appear here once the character creation flow is done…                  |
| `codex-panel.json`     | No codex entries yet. They appear here as the story goes on…                                   |
| `memory-panel.json`    | Memory blocks are not set up yet. They fill in automatically after the first turn…             |
| `npc-graph-panel.json` | No characters or faction relations found yet. They appear as the story goes on…                |
| `world-schema.json`    | The character attribute schema is not generated yet. It appears once the world is initialized… |

**`alwaysRender: true` is the exception.** Some panels do not render from namespace data. For example, the `WorldDimensions` in `world-overview.json` reads the session context directly. `MediaGallery` and `JobList` can handle empty lists themselves. Such a spec explicitly declares `"alwaysRender": true` at the top level. The framework only reads that field; it does not enable it automatically by component name. These specs **may leave out `emptyState.message`**, because `PluginPanel` never reaches the empty-state step. See [UI components](./ui-components.md#structured-list-props-and-actions) for component props.

**Implementation**: the `PluginPanel` component in `apps/web/src/components/session/plugin-panel.tsx` (the `isEmpty` check and the `alwaysRender` short-circuit).

### Plugin UI Text Rules

A UI spec is written in one language only: English. Text in other languages goes in the `messages` section of the plugin's `locales/<locale>.yaml` file. On the left is the original English text from the spec, and on the right is the translation:

```json
// ui/codex-panel.json
{
  "label": "Codex",
  "shortLabel": "Codex",
  "emptyState": { "message": "No codex entries yet." },
  "view": {
    "component": "Text",
    "props": { "content": "{{count}} entries collected" }
  }
}
```

```yaml
# locales/zh.yaml
messages:
  Codex: 知识图鉴
  shortLabel|Codex: 图鉴
  No codex entries yet.: 图鉴暂无词条。
  "{{count}} entries collected": 共 {{count}} 条记录
```

Rules:

- **Which properties count as text.** Properties named `label`, `title`, `content`, `message`, `text`, `description`, `placeholder`, `footer`, `tooltip`, `hint`, `help`, `summary` or `subtitle`, and properties whose names end in `Label`, `Title`, `Message`, `Text`, `Placeholder`, `Description`, `Hint` or `Tooltip` (`shortLabel`, `groupLabel`, `searchPlaceholder`, `emptyMessage`, and so on).
- **Translations apply only to these properties.** So a translation file cannot change component names, actions or data paths. The contents of `on` (action parameters), `dataSource` and `watch` are data, and they are not translated.
- **Display labels for data values.** `$map.labels` values and string fallbacks are text too; see [Value-label mapping](./ui-components.md#value-label-mapping). Text inside row templates follows the same rules.
- **When the same English sentence needs two translations**, put the property name and `|` in front of the key. `shortLabel|Codex` applies only to `shortLabel`, and `Codex` is used everywhere else.
- **Text with no translation is shown in English.** Placeholders in a translation (such as `{{count}}`) must match the original.
- **When the English original changes, the old translation no longer matches.** The interface falls back to English, and `pnpm validate:plugin` reports the translation as an error. You do not need to record separately whether a translation is out of date.
- **A spec must not use inline `{ "zh": …, "en": … }` values, and it must not contain Chinese.** `pnpm validate:plugin` and `pnpm check:i18n` reject them.
- **Every interface text of a built-in plugin must have a Chinese translation** (checked by `pnpm check:i18n`). Text that is the same as the English can be repeated as it is. Text with no letters (symbols, numbers) does not need one.

**What the front end receives.** The loader compiles the translations into `I18nText` (`string | Record<LocaleTag, string>`) and passes them to the front end. So `GET /api/ui-specs` still returns values such as `{ "en": "Codex", "zh": "知识图鉴" }`. For the shared resolution rules and fallback order, see [Internationalization](./i18n.md). Components must not decide the locale themselves.

**The front-end resolver.** `resolveI18n(value, locale?)` and `useI18nResolver()` are exported by `apps/web/src/lib/catalog/helpers.tsx`, and the renderers import them from this module directly. All built-in ComponentRenderers call this hook to subscribe to language changes, so when the language switches, the json-render subtree re-renders automatically.

**Validation.** `pnpm check:i18n` runs two scans: `check-no-chinese-literal` (application code) and `check-plugin-i18n`. The second one checks two kinds of content:

- Labels that a player can see, in plugin JSON, manifests and handlers.
- Text sent to the model: in plugins and templates, the descriptions of tools and parameters must be in English.

The files and line counts where Chinese appears in framework source are recorded in the `FRAMEWORK_CHINESE_LINES` table in the script. Any addition or change must update this table explicitly.

### json-render Binding Cheat Sheet

| Need                                       | How to write it                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Read state                                 | `{ "$state": "/path" }`                                                                           |
| Read and write state                       | `{ "$bindState": "/path" }`                                                                       |
| Iterate over a state array                 | `repeat: { "statePath": "/path", "key": "id" }` (a top-level field of the element, **not props**) |
| Iterate over a sub-array inside repeat     | `repeat: { "statePath": { "$item": "items" }, "key": "id" }`                                      |
| Read a field of the current item           | `{ "$item": "field" }` (the field name has no leading slash)                                      |
| Read and write a field of the current item | `{ "$bindItem": "field" }`                                                                        |
| Current index                              | `{ "$index": true }`                                                                              |
| Named slots                                | `"slots": { "header": [{ "component": "Text" }], "content": [{ "component": "Stack" }] }`         |
| Dynamic values and text                    | `{ "$math": "add", "a": 1, "b": 2 }`, `{ "$concat": ["HP ", { "$state": "/hp" }] }`               |

> [!NOTE]
> `repeat.statePath` accepts an absolute state path string that starts with `/`, or, in a nested repeat, `{ "$item": "field" }`. It is not `{ "$state": ... }`. An item's field name cannot have a leading slash: `$item: "key"` is correct, and `$item: "/key"` is wrong. The same holds for `$bindItem`. `pnpm validate:plugin` and the ZIP install check these forms. The error gives the spec file and the path of the node.

**How panel state stays in sync when external data changes.** A panel compares two external data snapshots, one before and one after, and syncs only the parts that differ:

- Deleted fields, and derived indexes that become invalid when an array gets shorter, are cleared. Empty objects are kept.
- `/_invoking` and `/sources` are replaced as a whole, so buttons become usable again after a call finishes.
- For fields whose external value did not change, the player's local edits made with `$bindState` are kept. Draft fields that are not taken by external data are kept too. The same rule applies when a cached panel is reused after switching panels.
- State paths are escaped with JSON Pointer: a `~` in a field name is written as `~0`, and a `/` is written as `~1`.

**How arrays are checked for changes.** Arrays (including the automatically generated `/entries`) are judged by their external content:

- A new array with the same content keeps the existing local edits. When the content or order really changes, the whole array is replaced.
- A recursive comparison checks at most 32 levels. A deep subtree that cannot be confirmed as the same within this range is treated as changed, so the cost of the traversal has a limit.
- An object field whose name is a number is still treated as an object key. It is not quietly taken as an array index.

**Button state and interaction locks.**

- The selected state and the "calling" state of a button are updated from the latest state that the action's dynamic parameters read.
- When panel interaction is locked, the JSON rendering area cannot be used with the mouse or keyboard. The action handler also checks the lock, so a callback that was kept cannot get around the interface lock.
- The lock works like this: `inert` and `aria-disabled` are set on an ancestor container, and the check in the action handler is kept too. While locked, the browser skips keyboard focus on the controls inside, and user input is blocked.
- The catalog's Input / Textarea / Select link localized labels with unique IDs. Switch uses a native button that does not submit forms, and it supports Tab, Space and Enter.
- Control accessibility does not get around the panel lock. No general disabled field has been added to the spec.

### Standard Directives

A directive is a small calculation written in the spec, such as "join these two values". All json-render Providers the framework holds share the same set of directives: the right-side plugin panels, the plugin message surface, and the message blocks bound to a turn.

A directive can be written in any dynamic value position in component props, and it can also be written in `on.<event>.params`. So the parsed result that an action triggered by a button or an input receives matches what is shown.

| Directive    | Use                                                                           |
| ------------ | ----------------------------------------------------------------------------- |
| `$format`    | Format a number, date, currency or percent                                    |
| `$math`      | Add, subtract, multiply, divide, modulo, min/max, rounding and absolute value |
| `$concat`    | Join several dynamic values                                                   |
| `$count`     | Get the length of a string or array                                           |
| `$truncate`  | Truncate text                                                                 |
| `$pluralize` | Choose zero / one / other text by count                                       |
| `$join`      | Join array elements                                                           |

`$t` is not open yet. A plugin's natural-language text goes in text properties and is translated by `locales/<locale>.yaml`, so there are not two sources of translation alongside the existing i18next resources. Strings in directive parameters (for example, the fragments of `$concat`) are not in the translation scope. Text that needs translating should go in a text property.

```json
{
  "component": "Button",
  "props": {
    "label": { "$concat": ["Items: ", { "$count": { "$state": "/entries" } }] }
  },
  "on": {
    "click": {
      "action": "invokeCommand",
      "params": {
        "command": "bag",
        "args": {
          "pageSize": { "$math": "max", "a": 1, "b": { "$state": "/pageSize" } }
        }
      }
    }
  }
}
```

### Development Debugging

A development build mounts the json-render Devtools only on the right-side plugin panel that is currently active.

- Press `Cmd/Ctrl+Shift+J` to open the Spec, State, Actions, Stream and Pick debug panels.
- When you switch to another right-side sub-panel, the inspection target switches with it.
- Plugin message surfaces in the message stream do not mount Devtools, so several instances do not fight over the same shortcut.
- In development, the Devtools load on demand and are not included in the production build.

### Automatic `entries` Array

Plugin data `pluginData[pluginId][namespace]` has the shape `{ key: value }`. The framework derives a `/entries` array from it, in the form `[{ key, value }, ...]`, for `repeat` to iterate over.

The original keys can still be read directly with `$state: "/someKey"`. Both ways can be used at the same time.

### Multiple Panels and Groups (Shared Across Plugins)

**`group` is a global string that can be shared across plugins.** Several plugins, or several specs of the same plugin, that have the same `group` value are merged into one outer tab, and their specs switch with horizontal sub-tabs.

```
┌──────┬──────────────────────────────┐
│ [W]  │ World Data                   │  ← outer tab (group="world-data")
│ [C]  │ [Overview] [Attributes] [Rules]... │  ← sub-tabs (several specs / plugins)
│ [B]  │ ┌──────────────────────────┐ │
└──────┤ │ (current sub-tab content)    │ │
       └──────────────────────────────┘
```

**Two typical uses**:

- Several panels of one plugin: `world-overview` and `world-schema` from `world-init` both declare `group: "world-data"`.
- Combining across plugins: `world-init` provides the overview and attributes, and `living-world-rules` provides the world rules. They all declare `group: "world-data"`, and they are automatically gathered into the same outer tab.

**Merge rules**:

| Field                                               | Behavior                                                                                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Same `group`                                        | Merged into one outer tab (switched with horizontal sub-tabs)                                                                                 |
| Different `group` or omitted                        | Separate outer tab (fallback key is `${pluginId}::${specId}`)                                                                                 |
| `groupLabel` / `shortLabel` / `icon` / `groupOrder` | On conflict, the **first declarer wins**, in the order `/api/ui-specs` returns them (the plugin load order)                                   |
| `groupOrder`                                        | Sort order of the outer tab in the activity bar (smaller numbers first, default 500)                                                          |
| `navTarget`                                         | Optional; only `"images"` is supported. Each spec declares its own destination for Images navigation. Omitted specs stay manually selectable. |

**Naming convention**: a group name shared across plugins works like a CSS class name. Authors add their own namespace prefix to avoid conflicts, for example `core.character` or `myorg.combat`. The framework does not add prefixes automatically.

When several plugins share a group, provider switch buttons show each plugin's localized `displayName`, falling back to its ID when no name is available. Every group name follows this rule; a panel's `label` / `shortLabel` does not change the provider name.

**Implementation**: `aggregateSpecsIntoGroups()` in `apps/web/src/lib/plugin-panel-tabs.ts`. It is a pure function and can be tested on its own (see the Playwright smoke test).

### Ordering

- Outer tabs are sorted by `groupOrder`. The sort is stable: tabs with the same `groupOrder` keep their load order.
- Sub-tabs appear in the order in which their specs were added.
- The selection and render state of a sub-panel are identified by `(pluginId, spec.id)`. After reordering, the selected panel is still the same one.
- When the selected panel is removed, the view goes back to the first item of the group.
- Different plugins can use the same `spec.id`. They do not share local UI state.

## Message Area

### Two Rendering Paths

The message area has two paths that run side by side. They use the same json-render catalog.

1. **Turn message path**: `chat-messages.tsx` reads `turn_messages` and SSE events, converts them into json-render specs with `messageToSpec()`, and renders them with `MessageBlockRenderer`. The specific blocks and base components are split under `apps/web/src/components/session/chat-messages/`.
2. **Plugin message path**: in the same file, in the `block.type === "plugin_message"` branch, `ui.message` is discovered through `/api/ui-specs?sessionId=`, and then `PluginPanel` and `plugin_data` render the plugin message surface.

| Path           | Content it carries now                                                                                                                                                                                           | Where it is implemented                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Turn message   | Narrative text, player input, `interaction.requested` forms and choices, notifications                                                                                                                           | `apps/web/src/components/session/chat-messages.tsx`, `apps/web/src/components/session/chat-messages/` |
| Plugin message | Guide suggestion cards, the codex summary for this turn, the dice-check result block, the core-quest change block, the affinity toast, the inventory gain/loss toast, and other plugins' custom message surfaces | `apps/web/src/components/session/chat-messages.tsx` (the `plugin_message` branch)                     |

**Updates for each turn are folded by default.** In the parsed view (`parsed`), the read-only plugin cards of each turn are merged into one collapsed entry, "Turn updates · N". Its summary previews the titles of the first three cards. This keeps the narrative in the main space.

- Folded: `ui.render`, `ui-spec`, and notifications at level info / success, such as codex discoveries, achievements and status changes.
- Not folded: forms, options, confirmations, images, and warning and error notifications.
- Plugin message surfaces (`plugin_message`) stay expanded in the current turn. After a later player message, the disclosure shows the provider’s localized name and “expand to review”, falling back to “Plugin content” when no name is available. Checks, quest updates and suggestions follow the same rule.
- Players can turn on "Open turn updates by default" (`ui.expandTurnUpdates`) under Settings → General → Preferences → Reading, so they are expanded by default.
- The `detailed` and `raw` views do not fold.
- The theme package's `layout.turnNotes` decides where these updates go: `fold` is the default behavior described above; `inline` expands the latest turn by default; `margin` puts them in a side margin next to the story text when the session area is wide enough.

See `apps/web/src/components/session/chat-messages/turn-updates.tsx` for the implementation.

**Choices look the same everywhere.** Anything the player chooses from is finally rendered as `.ui-choice`:

- `ChoiceList` / `Choice` in a plugin spec;
- The kernel's choice message block (the `choice` block, which the framework turns into a `ChoiceList`);
- The reply variants of `CandidateList` (one click adopts that version; "Draft / Send" is a secondary action below it);
- The decision panel of the stage view.

So choices look the same in every style scheme. A new plugin follows automatically as long as it uses one of these paths.

**Choosing with number keys.** Choices in the current turn can be picked with number keys: pressing 1–9 is the same as clicking the nth choice on the screen.

- When a turn has several groups of choices, the numbers run continuously, with the ones that appear first coming first. The numbers drawn match the keys pressed.
- Disabled choices keep their numbers, but they do not respond.
- No response in these cases: focus is in an input box, a modifier key is held, a dialog or menu is open, or the turn is still running.
- The decision panel of the stage view supports this too.

See `apps/web/src/hooks/use-choice-hotkeys.ts` for the implementation. The numbers are CSS counters (see the `.ui-choice` section of `apps/web/src/styles/ui-components.css`).

### Message Block Declarations

A plugin uses `ui.message` to declare how a block in the message area is rendered:

```yaml
contributes:
  ui:
    message:
      - ./ui/guide-block.json
```

> [!IMPORTANT]
> **A message block appears only after it has data.** A `ui.message` block is rendered only after data has been written into the `message` namespace it declares. So a plugin whose writes can be triggered only by a button inside the block never starts: there is no data on the first screen, the block does not appear, and the button cannot be clicked. `branch-reply` was completely invisible in its early days for this reason.
>
> The write that makes the block appear for the first time must come from a path that is **not manual**: an `auto` runtime (which writes the first data after reading the narrative engine's output), an upstream runtime's `plugin.data` proposal, or a world-data import. `branch-reply` is an `auto` runtime (the default trigger, `stage: post-turn`, after the narrative engine) to write candidate[0]. See [plugins.md § representative implementations](./plugins.md#representative-implementations) for details.

**Turn binding (`__turnId`).** The turn a message block is attached to is decided by `__turnId` in the `message` namespace. There are two ways to write it:

| Style           | How to write it                                                                                           | Result                                                                                | Example                |
| --------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------- |
| Namespace level | Write `__turnId` at the top level of the namespace                                                        | The whole namespace is one block, overwritten each turn, keeping only the latest turn | core-quest's `changes` |
| Record level    | Write one record per turn, with the key being the turn ID and the value carrying `__turnId` (or `turnId`) | One block per turn, and the history can be reviewed                                   | dice-check's `checks`  |

When rendering, keys that start with `__` do not go into the block's `state`.

When a recovery retry happens, the kernel (`packages/runtime/src/commit/plugin-message-turn.ts`) rewrites the `__turnId` that points to this execution to the source turn being recovered. This way, the card belongs to the content of the recovered segment.

### Form Submission Flow

A form needs a turn ID and an interaction submission handler. If either is missing, the UI asks the player to reopen the session and retry, and keeps the entered values. It does not send the field JSON as a player message or mark the form submitted.

A form that appears during execution is temporarily disabled and becomes interactive in place when execution ends. Execution-state changes do not reset entered values.

```
Player fills in the form → clicks the submit button
  → submitInteraction():
    1. POST /api/actions (`submit_actions`, an answering action): in one operation,
       the server saves the answer, fills in narrativeTemplate and starts the follow-up turn
    2. SSE `interaction.submitted`: the form is marked as submitted; unless the interaction
       declares `submitBehavior.echoFilledNarrative: false`, the natural-language text is echoed
    3. On the same stream, the follow-up turns are handled by the relevant plugin, which reads
       `player.lastFormValues` and completes its business writes
```

### Action Guide Interaction

```
The guide analyzes the narrative → `generate-guide` writes to `plugin_data[message]`
  → `ui.message` renders a situation recap, the current decision, and 3–4 short lines
    (stage mode also shows them through `stage.choices@1`)
  → the player clicks a suggestion and it goes to the pending-send area
  → InputBar sends the pending draft and typed input together
```

### Segment Templates

With `ui.segment` a plugin can draw the paragraphs of a committed story differently, for example add a name tag and an avatar to one character's lines. A template only displays: it is a json-render view with no actions, no plugin data and no sandboxed page.

```yaml
# PLUGIN.md
contributes:
  ui:
    segment:
      - ./ui/dialogue-nameplate.json
```

```json
{
  "id": "dialogue-nameplate",
  "match": { "kind": "dialogue" },
  "view": {
    "component": "Stack",
    "children": [
      {
        "component": "Badge",
        "props": { "label": { "$state": "/segment/speaker" } }
      },
      {
        "component": "Text",
        "props": { "content": { "$state": "/segment/text" } }
      }
    ]
  }
}
```

- **`match` (required).** `kind` names segment kinds (`narration` / `dialogue` / `action`); `speaker` names a character ID or the name as written in the segment. Write either or both; when both are given, both must match. Each is one value or a list of 1–16 values, and a name has 1–80 characters. Narration has no speaker, so a `speaker` rule never matches narration.
- **How speakers compare.** First with the segment's `speakerId`, then with its `speaker` name after trimming. World characters have stable IDs, so an ID targets a world's character; a plugin that does not know IDs can use names.
- **Which template draws a segment.** The most specific matching template wins: `kind + speaker` beats `speaker` alone, which beats `kind` alone; at the same level, a match by ID beats a match by name. Remaining ties go to the plugin order that `/api/ui-specs?sessionId=` returns, then to declaration order. Only plugins runnable in the session contribute templates, as with `ui.message`.
- **State a template reads.** `/segment` is the committed segment `{ kind, text, speaker?, speakerId? }`; `/index` is its position (from 0); `/character` is `{ id, name, type }` when `speakerId` names a session character; `/visual` is that character's `character.visual@1` slot value when the host has it. No plugin data, settings or other IDs.
- **Reveal policy.** A template may add top-level `reveal: { mode: "segments", intervalMs?: number }` using the [shared Reveal policy](./ui-components.md#complete-content-reveal). After normal per-segment template selection, the first matched template with explicit `reveal` in story order chooses the whole message group policy; an explicit `instant` wins too. No explicit policy means instant. The host supplies durable message/revision identity, and only newly committed live delivery is eligible. Stage uses the same policy over complete committed segments; its rendering remains host-owned.
- **Where templates apply.** Only in the chat view's `parsed` and `detailed` modes, and only to committed stories with `segments`. When some segment matches, or a non-narration segment names a speaker, the story renders segment by segment: matched segments through their template, the rest in the default rendering. The default shows the speaker's name and portrait above non-narration segments that name a speaker. It uses the character portrait projected for the current session and falls back to a person icon. Templates that fail to render use the same default. When no segment matches and no non-narration segment names a speaker, the message renders as plain narrative. The stage dialog and the `raw` view never use templates (the `raw` JSON shows `segments`).
- **Host operation failure notice.** The persistent footer renders outside segment templates in parsed and detailed chat. A missing plugin or a template replacing the body cannot suppress it. Stage keeps the current story's notice visible during presentation and while choices/input are available; history uses the regular chat footer. It neither gates input nor restarts presentation. Plugin theme isolation: [Theme packages](./theme-packages.md#selecting-in-a-session). Raw mode includes only the validated structured count. Wording follows the current UI language while story text and session content locale remain fixed; there are no dismiss, retry or details controls. Fully custom sandbox views remain outside host chat, with no additional bridge fields or capabilities. Field: [Message API](./api.md#get-apisessionsidmessages).
- **Which components a template can use.** The available display components are: `Reveal`, `Stack`, `Row`, `Grid`, `Separator`, `Text`, `Badge`, `Icon`, `TagList`, `Source`, `Image`, `CharacterAvatar`, `Media`, `AudioPlayer`, `Card`, `CardList`, `EntryCard`, `StatBar`, `Progress`, `Accordion`, `Section`, `JsonView`, `EntryList`, `Prose`, `PlayerMessage`, `Alert`. Components that send messages, call runtimes, take input or read session data (such as `CandidateList`, `Button`, `Choice`, form and input components, `SceneCastList`, `CharacterFieldsView` and the galleries) are not available. Media always resolves in the current session, and a `sessionId` prop has no effect.
- **Template avatars.** `CharacterAvatar.characterId` must equal the resolved `/character/id`, usually bound as `{ "$state": "/character/id" }`; an equal literal ID is also valid. It uses only that speaker’s projected `/visual/avatar`, with no slot, session, plugin-data or service lookup. An unresolved speaker, missing ID or missing portrait renders no avatar while text remains readable. Other character IDs show no avatar; `sessionId`, `ref`, `visual` and similar props cannot change the source. Both thumbnail and preview resolve in the explicit host session. Local enlargement and dismissal are host display interactions; plugin `on` / `watch`, RPC, input, upload and message actions remain forbidden. Changing session, speaker or portrait closes the former preview.
- **When something fails.** A template that fails to render falls back to the default text for that segment only. A malformed template (a missing or empty `match`; `webview`, `dataSource`, `surfaces`, `group*`, `shortLabel`, `navTarget`, `alwaysRender` or `bridge`; an `on` / `watch` binding in the view; a component outside the list above) is an error in `pnpm validate:plugin` and installation; at load it becomes a diagnostic with its declared path, and the plugin's other templates still apply.
- `ui.segment` derives no capability (like `ui.view`): templates run no code and read no data.

### Composer Modes

The composer does not only send a "say". It shows input modes from the session's **action kind catalogue** ([`GET /api/sessions/:id/action-kinds`](./api.md#action-kind-catalogue)), and what it submits is an action of the selected kind.

- **Modes come from the catalogue; there is nothing extra to declare.** A mode is a kind the composer's seat may submit now, except `command`: slash commands keep the `/` input and work in every mode. The composer acts for the primary seat (the first human-controlled player seat), or the first human-controlled seat when there is no primary seat. `seatId` is sent only when that seat is not the primary seat.
- **Order.** `say` comes first, then the other allowed base kinds, then plugin kinds in catalogue order. The mode picker is hidden when only one mode is left. Until the catalogue is read, only `say` is offered. The catalogue follows the active plugins: it is read again when a plugin is enabled or disabled, when a reconnect recovers, and whenever the plugin list is reloaded. When a read fails the old catalogue is dropped and only `say` is offered, so a kind that is no longer available is not shown, and no error toast appears. The selected mode lives in the page only. When the selected kind leaves the catalogue the selection falls back to the first mode, and it does not return to the old kind and its fields if the catalogue comes back.
- **Names.** Base kinds use the interface language's `session.actionKind.<kind>`. Plugin kinds use `contributes.actionKinds[].display.label`, `display.icon` (an unknown icon name shows no icon) and `display.placeholder` for the input's placeholder.
- **Text rule.** A kind with `text: required` cannot be sent without text. An `optional` kind may be sent with fields alone. A kind with `none` (for example `advance`) has no text input; one button labelled with the kind sends it.
- **Fields.** A kind that declares `schema` shows its fields under the input, drawn with the same input components as forms. Only a subset of JSON Schema is supported for `fields`: the root is `type: object` and `properties` are flat. Each is a `string` (a dropdown with `enum`, a multi-line input when `maxLength` is above 200), a `number` / `integer` (`minimum` / `maximum` become the range) or a `boolean` (a checkbox). `title` is the label (the property name otherwise), `description` is the placeholder and `required` decides which fields are mandatory. Numbers are submitted as numbers and booleans as booleans. A checkbox that was never touched shows unchecked and is validated and sent as `false`, so a required boolean does not need to be checked and unchecked first. An empty required field shows "Please fill in required fields" and nothing is sent. The server still validates `fields` in full. **A schema outside this subset hides the mode.** The kind stays usable through interactions, and `pnpm validate:plugin` warns.
- **Queued selections.** In `say` mode the queued selections and the typed text become one `say`, and the request is exactly what it was before modes. In any other mode the submission is two actions: the queued selections as a `say`, then the action of the selected kind. When the selected kind needs text and there is none, nothing is sent (the send button is off) and the queued selections stay; they are never turned into a plain `say`.
- **While a turn executes.** Steering carries text only, so only `say` can interject mid-turn. In other modes the send button is off until the turn ends and the composer says "Available after this turn". Slash commands work in every mode, and during a turn the send button stays on for a complete slash command.
- **A turn stopped before it started.** The typed text, the selected mode and the field values all return to the composer. What returns is what the player typed, not the merged text or the field summary the bubble showed: queued selections stay apart from the typed text and go out first as a `say` on the next send, so sending again produces exactly the same actions. If you have changed modes, edited fields or started another structured action, the composer keeps both drafts separately. Choose **Switch draft** to return to the other one.
- **Current character.** When the composer's seat binds two or more characters and the selected mode is taken as a character (`actor: true`), a current-character selector appears above the input. Switching calls `PATCH /api/sessions/:id/seats/:seatId`. On success the seats are updated, so the status panel and the scene HUD follow at once, and the next turn's actor is the character chosen. On failure the server's reason is shown and the old selection stays. The selector is off while a turn executes, because the request waits for the session lock. A message sent while a switch is still under way waits for it, so the bubble and the server use the same character. In browser-private mode the request runs inside the session workspace, or the next checkpoint upload would undo the switch. The request carries no `actorId`; the actor is always the seat's current character.
- **Stage free input.** The stage's free input shares the same modes, fields and character selector with the composer and submits through the same path. The decision panel's option buttons still send `say`.
- **Labels on player messages.** A player message is labelled "Player" by default. When the message recorded its actions, the label becomes "character · kind", joined with commas for several actions. It stays "Player" when the seat binds one character and the message is a plain `say` or a slash command, and for older messages that recorded no actions.

## Stage Mode (Stage View)

Stage mode is a visual-novel style screen: a scene background, character portraits, and a reader for complete committed stories.

It is the fourth way to present a session, `viewMode: "stage"`. It sits next to `parsed` / `detailed` / `raw`, and you switch to it in the `GameViewHeader` at the top. When you enter the stage, the three parts of the message area (`ChatMessages`, `PendingDraftsBar` and `MessageComposer`) are all replaced by a full-screen stage. `GameViewHeader` stays.

- **When it renders**: `viewMode === "stage" && (session.phase === "playing" || hasSubmittedForm(...))`. The character creation form is still completed in the original message stream. Once it is submitted, the stage opens right away, and a "Generating" status is shown until the first part of the narrative arrives.
- **Initial value**: a world package can set `defaultViewMode: stage` at the top level of `world.yaml` (it goes into `WorldRecord.metadata.defaultViewMode`). Then the session opens in stage mode the **first time** it is mounted. After the player switches the view in the header, the player's choice wins. This choice is not saved. The initial mode can also be `parsed` or `plugin:<pluginId>:<viewId>`; bridge views request consent first, as described below. See [world-data.md](./world-data.md#world-package).

### Layers and Data Sources

The stage has five layers. All are absolutely positioned, and their `z-index` values are set in tiers. The DOM order is Backdrop → Sprites → Hud → Dialog → Choices, and all of them sit inside one bounded `relative` container.

The stage reads the server's `ui.slot@1` projection. Each provider builds the generic slot values from its own data, domain events and the World Model. The front end does not assemble the stage from plugin namespaces on its own.

| Layer        | Data source                                                       | Front-end use                                                                                                   |
| ------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Backdrop** | `stage.backdrop@1`                                                | Shows the background, the scene name and the status; falls back to the world's visuals when there is no picture |
| **Sprites**  | `stage.cast@1`, with `character.visual@1` indexed by character ID | Position, highlight, portraits, and a placeholder when there is no picture                                      |
| **Hud**      | `stage.backdrop@1`                                                | Shows the name, the variant and the source status                                                               |
| **Dialog**   | The latest story text and its `segments`                          | Complete segments, reader navigation and per-segment speaker names                                              |
| **Choices**  | `stage.choices@1` and the pending interaction choice block        | Situation recap, decision question, options (`.ui-choice`) and free text input                                  |

**Reading and the decision panel.**

- The complete committed story remains in the reader. Without a matching opt-in policy, all text is instant; the shared [Reveal](./ui-components.md#complete-content-reveal) primitive supplies optional segment presentation. The old character typewriter and final-click gate are removed.
- Choices and input appear as soon as execution allows them. Reading position, Show all and Auto-play never delay actions. During execution the previous committed story remains visible with progress and Stop.
- Previous paragraph, Next paragraph and Read again move only the reader's position without changing focus. Auto-play advances this position, not server turns. Markdown blocks remain complete, including code fences containing blank lines. Names come from committed segment speakers.
- Restored history, reload and switching views show complete text instantly. The response panel retains scene/context, decision, suggestions, free input and plugin extensions.
- Optional recap and turn-scoped choices retain their existing slot rules: no inferred recap from story text; unknown or stale turn-scoped suggestions stay hidden, and committed retries resolve to the source turn.

**Previews and caching of slots.**

- While an execution is in progress, stage slots can receive preview events. After submission, the server recalculates them and caches the result. When the session is restored, the submitted slots are read again.
- `watch` listens only to the provider's own namespaces. A preview is discarded when it fails or is cancelled. Private plugin data is never handed to the stage directly.
- The server's slot cache keeps up to 256 sessions, in least-recently-used order. A session that is handling a request, queuing a projection or dispatching an event is never evicted. During concurrent work the cache may briefly go over the limit; idle entries are reclaimed once the work finishes.
- A read gets its result before the session state is released. So a cache eviction cannot make a projection that already succeeded return an empty result.

**Portrait highlight.** Each actor in `stage.cast@1` can have an optional `active` flag. As soon as one actor explicitly sets it, each one is shown with its own boolean. When all of them are left out, the first actor who has not left the scene is highlighted by default.

**Speaker name tags.**

- Name tags come from the `segments` of the committed story message (see [story output of `narrative-engine@2`](./plugins.md#story-output)): each paragraph is one segment, and its name tag is that segment's `speaker`. At commit the kernel replaces each speaker it can resolve with the character's current name. No plugin needs to provide data for name tags.
- Name tags come from the resolved `segments` of committed `narrative.completed`. The client never resolves names itself.
- A character name tag is not shown for narration, for a segment without a speaker, or for an old message or prose story without `segments`. An actor's focus does not take part in speaker attribution.

**Size and portraits.**

- On narrow screens the decision panel takes up to 60% of the area below the stage. On wide screens it takes 65%. It always stays inside the stage.
- The recap is folded by default. Click "Current context" to expand it. The recap, the question and the options share one scrollable content area. The free text input is always visible.
- Portraits fade out at the bottom. On narrow screens the position is raised so the face shows above the decision panel. On wide screens the original position height is kept.
- When there is a character picture, no name badge is layered on top. When there is no picture, the name placeholder is kept.

### Background Fallback Chain (`resolveBackdrop`)

The input is the value of a `stage.backdrop@1` slot, which matches `stageBackdropSchema`. `label` is used only for the status text and does not affect the fallback.

| Tier       | When it triggers                           | What it shows                                                                          |
| ---------- | ------------------------------------------ | -------------------------------------------------------------------------------------- |
| `scene`    | The slot `ref` is a `MediaRef`             | Renders the scene picture (a 600ms crossfade when the picture changes)                 |
| `hero`     | The slot is missing, or has no valid `ref` | The world's header image (`worldVisual().image`, which is the `cover` in `world.yaml`) |
| `gradient` | A theoretical last fallback                | The world's accent gradient (the selector does not currently return it)                |

### History Drawer and Form Modal

- **History drawer**: the History button on the Hud opens a Radix `Dialog`. Inside is the full `<ChatMessages viewMode="parsed">`, wrapped in `flex h-[80vh] flex-col`. So you can still look back and scroll through all the parsed messages while in the stage.
- **Form modal**: the stage dialog takes only options and free text. So when a **form-type** interaction block that has not been submitted yet appears in the messages (`extractPendingFormMessages`), the stage opens a `Dialog` and uses `MessageBlockRenderer` to let the player fill it in. It closes automatically after submission.

Implementation: `apps/web/src/components/session/stage/` (`StageView.tsx` does the assembly. The others are `Stage{Backdrop,Sprites,Hud,Dialog,Choices}.tsx`, `stage-selectors.ts` and the shared `lib/reveal/` renderer).

## Plugin views

A plugin view fills the story column. Players choose a page from the header’s “Plugin pages” menu, which lists the pages of active session plugins with the plugin name as secondary text. A host bar shows the view and plugin names. While a page is open, neither the header’s Text nor Stage toggle is selected, and clicking either leaves the page. The host draws no separate “Back to default view” button or control strip, and plugins cannot hide the header.

Declare spec files in the root `PLUGIN.md`:

```yaml
contributes:
  ui:
    view: [./ui/story-view.json]
```

```json
{
  "id": "story",
  "label": "Story reader",
  "description": "Read the current story",
  "webview": { "entry": "./story-view.html" },
  "bridge": "session"
}
```

Write source text in English and translations under `messages` in `locales/<locale>.yaml`. See [session-view-probe](../../../tests/third-party/session-view-probe/README.md).

- `id` and `label` are required. `id` matches `^[a-z][a-z0-9-]{0,63}$` and is unique within the plugin. The first duplicate wins; later declarations produce diagnostics.
- Declare exactly one of `view` and `webview`. Optional fields are `icon`, `description`, `dataSource`, `emptyState` and `alwaysRender`. A declarative page without data can use `alwaysRender: true`.
- `surfaces`, `group`, `groupLabel`, `groupOrder`, `shortLabel` and `navTarget` are not allowed here; they route panels and stage surfaces.
- The mode is `plugin:<pluginId>:<viewId>`, for example `plugin:session-view-probe:story`. World and pack `defaultViewMode` accept this format, `parsed` and `stage`. Authors can select `detailed` and `raw` manually only.
- On initial discovery, show the host default. During discovery refreshes within the same session, including UI language changes, changes to other plugins and temporary request failures, retain loaded, authorized pages, their menu and local display state. Clear only the affected selection when its plugin is disabled, successful discovery confirms its removal, permission is revoked or rendering fails. Never reuse another session's view list. The host default is `stage` only when the world's default is exactly `stage`, otherwise `parsed`; a plugin view is never a fallback target.
- The choice lasts for the current mount and is not saved per session. Plugin pages do not use stage immersion. Every page is the same kind of page, and the host input box sits below it by default; `composer: false` or an embedded `SessionComposer` hides it, as described below.

### Live session components

An ordinary declarative `ui.view` can compose `SessionMessages` and `SessionComposer` for the host's public story, pending interactions and current role's input, and `SessionSnapshotsButton` for the same "Snapshots and forks" entry as the session menu. Community and bundled packages use the same API. Exact props, counts and placement limits are in [Live session view components](./ui-components.md#live-session-view-components).

`SessionSnapshotsButton` is only a button that opens the host dialog: it has no parameters, declaring `on` or `watch` is a validation error, and mounting or data updates never trigger it. Snapshot choice, save naming, confirmation and session/operator-token checks all stay inside the dialog; a plugin cannot create or fork a save silently through it, nor read snapshot content. The boundary of save copies is in [Live session view components](./ui-components.md#live-session-view-components).

The host supplies render slots for the current session only. Messages, settings, credentials and action callbacks are never added to `/data`, `/sources`, JSON state or browser messages. Story uses public parsed rendering of complete committed messages, without execution detail or reasoning. Pending is determined against complete history and submitted identities before filtering: unanswered forms, choices and confirmations that no later player message has superseded. Suggestions are optional. Interactions retain real validation and rejection feedback.

Both public message regions retain current-turn row metadata. Choice lists in the same region share consecutive numbering for the current turn and support number keys; stale choices do not consume current numbers. Clicking or using a number key to answer a required choice sends its current turn, interaction and option through the existing interaction submission path. It never becomes free text or a local-only submitted marker. Suggestions can still enter the draft queue. Execution details, reasoning and asset administration remain unmounted.

Input shares the session's single controller: changing views preserves text, mode, fields, queued choices and restored stopped input; busy refusal retains drafts. An unavailable catalogue or identity, ended session, blocked opening or mandatory interaction cannot send a fallback Say. Direct and textless Advance retain existing player-action validation and persist only through normal commit. Opening a view changes no role, narrator perspective or policy. When a page embeds `SessionComposer`, the host does not show a second input box below it; leaving the page restores the draft and mode.

The host header, the Read/Stage toggle, Stop, Begin and recovery remain outside plugin layout. A view error does not own story execution. Messages and blocks mask live context to prevent recursive feeds or composers; snapshots and debug panels have no such capability. Webviews receive no live context; their consent, content hashes and bridge capabilities remain separate.

<a id="sandbox-main-view-and-composer"></a>

### The input box on a page

The host input box appears below every plugin page by default; a page declares nothing. A page that handles input itself hides it in one of two ways, and two input boxes never appear together:

- Write `"composer": false` in the `contributes.ui.view` spec. Only `false` is meaningful and the field is omitted by default; any other value, or the field in `ui.right` and other placements, produces a `composer` field diagnostic while the rest loads.
- A declarative page embeds `SessionComposer` (see [Live session components](#live-session-components)). No field is needed; the host stops showing its own box.

```json
{
  "id": "input",
  "label": "Adventure input",
  "composer": false,
  "bridge": "session",
  "capabilities": ["submitAction", "submitInteraction", "invokeRuntime"],
  "webview": { "root": "./ui/app", "entry": "index.html" }
}
```

While the host input box is hidden and a turn is running, “Stop” appears beside the busy indicator in the header, so a player can always stop the turn from outside the page. The page choice lasts only for the current mount and session visit; content consent persists on this device. The default UI remains usable while loading or awaiting consent.

Pages retain a minimum usable height, with the host input box outside that space. When recovery notices and other content stack on a phone, the session center column scrolls vertically so the page, input box and host controls remain reachable. Page permission menus revoke one capability or all, and stay inside the viewport horizontally. The `data-covel-host-controls` marker and its descendants belong to the host and must be excluded from theme selectors. Fixed positioning, high z-index and iframe focus cannot cross the clipping boundary.

When a page cannot mount or render, the host returns to the read view and shows a notice naming the page. Choosing the page again from the “Plugin pages” menu retries.

### Multi-file pages

Pages are plugin views; there is no `contributes.ui.pages`. Only `contributes.ui.view` accepts `webview.root`; right panels and message blocks keep single-file HTML. Pages fill the story column; the input box rules are above.

Authors declare this in the spec:

```json
{
  "id": "console",
  "label": "Console",
  "webview": { "root": "./ui/console/", "entry": "pages/index.html" },
  "bridge": "session"
}
```

`root` is relative to the package root, regardless of the spec JSON directory. `entry` is relative to `root` and must end in `.html`. Neither may be absolute or contain a `..` segment; `root` cannot be `.`, `./` or the package root. Without `root`, `entry` stays relative to the spec file.

Authoring and API output have separate shapes: single-file output is `webview: { html, height? }`; multi-file output is `webview: { url, height? }`. The URL is `/plugin-assets/<pluginId>/<digest>/<entry>`, with each segment encoded separately. Multi-file pages load directly into a `sandbox="allow-scripts"` iframe, without `srcdoc` or an outer frame host.

<!-- prettier-ignore -->
| Publication rule | Limit |
| --- | --- |
| HTML | Only the declared entry is published; other `.html` files are omitted. Static planning does not apply the inline HTML limit of 512 KiB; entry responses are capped at 2 MiB and return 404 above it |
| Classic scripts, styles, data | `.js`, `.css`, `.json`, `.txt` |
| Images and font files | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.svg`, `.woff2`, `.woff`; font files may be published but pages cannot load their URLs, as explained below |
| Other types | `.mjs`, `.wasm`, `.map`, extensionless files and other types are omitted; extensions are compared in lowercase |
| Hidden files and links | Names starting with `.`, `node_modules`, symlinks, Windows junctions and special files are omitted at every depth; links are never followed |
| Reserved name | `__covel__` at any depth is an error; it belongs to the host bridge script |
| Root check | Direct `PLUGIN.md`, `RUNTIME.md` or `.covel-install.json` entries are rejected; the root cannot be the package root |
| Count and size | At most 512 published files, 32 MiB total, 8 MiB per file; exact boundary values are valid |

Every eligible file in the root is publicly downloadable. Keep keys, server code and private data out of it. Files outside the listing always return 404. See the [asset API](./api.md#get-plugin-assetspluginiddigest).

The entry response CSP is:

<!-- prettier-ignore -->
| Directive | Value |
| --- | --- |
| `default-src` | `'none'` |
| `script-src` | `'self'` |
| `style-src` | `'self' 'unsafe-inline'` |
| `img-src` | `'self' data: blob:` |
| `font-src` | `'self' data:` |
| `connect-src` / `frame-src` / `form-action` / `base-uri` / `object-src` | `'none'` |
| `sandbox` | `allow-scripts` |
| `frame-ancestors` | `'self'` |

Use classic external scripts such as `<script src="app.js"></script>`, without modules, inline scripts, event attributes or `eval`. Inline styles are allowed; network requests are blocked. Embed custom fonts as `data:font/woff2;base64,...` (or WOFF) in CSS `@font-face`. Font URL requests use CORS, and the sandboxed document has an opaque origin, so even relative `.woff` / `.woff2` URLs are cross-origin. Font asset responses send no CORS allow headers, so those URLs cannot load. `font-src 'self' data:` is unchanged; publishing a font file does not make its URL usable. `'self'` uses the browser-visible origin, supporting Vite and reverse proxies without a path-prefix restriction. The route checks the published listing for containment. The main page's `frame-src 'self'` limits iframe navigation; `/api` separately rejects opaque origins and embedded destinations. See the [security boundary](../internals/security.md#plugin-pages-loaded-by-url).

The host injects the classic bridge script `__covel__/bridge-<hash8>.js` after the entry's `<head>`. Without a head it uses `<html>`, the doctype, or the document start, in that order; nested entries receive the appropriate `../` prefix. Authors do not copy the script. Using parsed HTML locations, the host sets `crossorigin="anonymous"` on external scripts in the entry and on the bridge. Verified public JavaScript responses send `Access-Control-Allow-Origin: *`, without allowing credentials. Otherwise the browser mutes classic-script errors in the opaque origin, and Promise rejections in click callbacks can produce no `unhandledrejection` event. External scripts created at runtime should also set `crossOrigin = "anonymous"`. Other assets, missing files and APIs receive no such CORS permission. Views use the lifecycle below. Ordinary URL panels that do not fall back keep their existing failure overlay: a credential-free HEAD distinguishes an expired digest (404) from other failures, late ready may clear that overlay, and Retry reloads declarations and remounts the iframe.

The digest is the first 32 lowercase hexadecimal characters of SHA-256 over JSON lines of `[relativePath, size, sha256(content)]`, sorted by relative path. It is computed on the first registry projection and recomputed on re-registration. Production files should change only on restart; old file copies are not retained. After re-registration old digest URLs return 404 and the new URL works. Every read verifies length and SHA-256 through the same bounded O_NOFOLLOW handle, then serves that buffer; same-length edits receive a no-store 404 before GET, HEAD or 304 success. Entry HTML uses `Cache-Control: no-cache` and must revalidate on every reuse; its ETag includes the bridge script hash. A host upgrade therefore returns HTML referencing the new bridge even when plugin files and the URL are unchanged. Other assets, including the bridge script with its hashed filename, keep a one-year immutable cache.

Per-capability consent for `bridge: "session"` is unchanged. The whole-spec consent hash includes the URL, whose digest covers every published file; any file change invalidates old consent. A session-reading page is not mounted before consent. Page writes are described below; view selection remains mount-local. In development, an unapproved server-code plugin may need a restart to recompute its digest.

### Consent before reading a session

Only a `webview` in `contributes.ui.view` can declare `bridge: "session"`. Optional `capabilities` lists at most five distinct additional capabilities. Unknown capabilities, other placements, JSON views and a missing session bridge produce field diagnostics and remove only that feature. `session` is inferred from the bridge and is not written in the list. Plural `surfaces` still only routes panels and stage content and is unrelated to pages.

Until every requested grant has persisted, the page is not mounted, receives no projection and cannot invoke methods. A world default opens the same dialog with `parsed` / `stage` underneath. The dialog names the plugin, page and each capability. While saving, “No thanks” (back to the read view) and Stop remain available. Builtin or trusted source, declarative classification and server-code approval never replace page consent.

<!-- prettier-ignore -->
| Capability | Meaning |
| --- | --- |
| `session` | Read public story and input context; inferred |
| `submitAction` | Submit player actions |
| `submitInteraction` | Answer current pending interactions |
| `invokeRuntime` | Run the owning plugin's manual runtimes |
| `abortExecution` | Stop execution in the current session |
| `openPanel` | Open the owning plugin's declared panels |

Replacing content or switching sessions closes the old iframe's connection. The page stays unmounted while new content is being hashed or awaiting consent. Already authorized content also gets a new iframe in another session; the old page receives no state from the new session.

SettingsStore saves device-local records at `ui.pluginViewConsent.<pluginId>.<hash>.<capability>`, retaining the `.session` read suffix. The hash is SHA-256 of canonical JSON for the entire resolved spec, including capabilities, inline HTML or a URL digest covering every resource. Changed content asks again; an old reading grant adds no capabilities. Pending optimistic notifications do not grant access. “View permissions” can revoke one capability or all permissions, immediately stopping delivery and dispatch and returning to the default even if persistence fails. Refresh from another window can revoke access too.

<a id="sessionprojection-version-1"></a>

<a id="sessionprojection-version-2"></a>

<a id="sessionprojection-version-3"></a>

### SessionProjection (version 4)

Read the `session` field of the state object exposed on `window.covel`, or subscribe with `window.covel.subscribe`. Top-level state contains only `session`, `locale` and host `theme`, without ordinary panel `data`, `sources`, `jobs`, `context` or own-plugin KV.

When another client commits a turn, the host also refreshes messages and the turn count and pushes the updated projection. The page does not need to reload.

<!-- prettier-ignore -->
| Field | Content |
| --- | --- |
| `version` | Always `4`; earlier versions are rejected |
| `phase` / `turn` / `executing` | `setup` or `playing`, committed player-turn count, execution state |
| `messages[]` | `{seq, role, text, lines?, truncated?}`, public stories and player messages without blocks |
| `drafts[]` | `{state, text, lines?, truncated?}`, story drafts not yet committed; `state` is `writing`, `revising` (voided and being rewritten, empty `text`) or `accepted` (only the commit is missing). Follows the player's "Show the story as it is written" setting and is empty when they chose "Once the turn is saved" |
| `pending[]` | `{seq,interaction,handle?}`, public display and an opaque answer handle for this frame |
| `input.seats[]` | Human seats' `{id,role,characterIds,currentCharacterId?,allowed}`; public associations only, without user/account identity |
| `input.kinds[]` | Currently permitted `{kind,label,text,actor,fields?}`; fields contain public JSON Schema display vocabulary, without executable validators |
| `characters[]` | `id`, `name`, `type`, optional `aliases`, `description`; no arbitrary `fields` or private knowledge |
| `slots[]` | `{slot,key?,value}`, validated against kernel slot schemas; media retains only opaque `{id,mime,size}` references |

`lines[]` holds a story's display lines `{kind, text, speaker?, speakerId?}`, the same lines the host stage reads one by one: `kind` is `narration`, `dialogue` or `action`, and `speakerId` is the resolved speaking character's `id`, to match against `characters[]`. They appear only when the story has segments whose texts, joined by blank lines, equal `text` exactly; split other stories at blank lines yourself.

An `interaction` is `form`, `choice`, `confirmation` or `unavailable`. Forms expose title, submit label and field names, types, labels, placeholders, required flags, defaults, numeric bounds and options. Choices expose `choices[].{id,label,description?}`; confirmations expose prompt and confirm/cancel labels. Internal block/turn/interaction references, `meta`, action maps and server validators remain with the host. Handles belong to the current frame attempt and interaction, expiring on answer, replacement, eviction or departure. Custom JSON UI and unsupported/oversized interactions expose `unavailable` without a handle; a host button opens the ordinary interaction interface. Optional suggestions remain with the host.

Ordinals are keyed by durable message ID, allocated on first observation and never reused within a bridge instance. Older loaded history may receive larger ordinals; render array order rather than sorting by `seq`. The projection does not read plugin data, results, operations, reasoning, steps, native provider continuations or compacted summaries. Upstream concealed provenance remains authoritative; deleting keys cannot make arbitrary text public. Invalid projection withholds session state, without a raw fallback.

<!-- prettier-ignore -->
| Content | Limit and handling |
| --- | --- |
| Messages | Last 200, 256 KiB total of text and display lines; 32 KiB each with `truncated:true` when cut |
| Characters | At most 100, each 8 KiB serialized; oversized entries skipped |
| Pending interactions | At most 8, each 16 KiB; oversized display becomes `unavailable` without a handle |
| Drafts | At most 4, 32 KiB each with `truncated:true` when cut |
| Display lines | 64 KiB serialized per message or draft; omitted when larger or when the text was cut. Message lines count toward the 256 KiB total |

KiB counts UTF-8 bytes. The bridge sends complete state snapshots, with no append channel: `messages` contains committed messages only, and each draft update replaces `drafts` in a new snapshot. Version 4 adds `drafts`; host and page must upgrade together. A draft is the same unreviewed story text the chat shows (see [story drafts](./plugins.md#story-drafts)), without turn, runtime or plugin identity; once the story commits it leaves `drafts` and its text appears in `messages`. Execution starts immediately on action admission. The host retains the previous story, progress, Stop and failure/retry controls outside immersive plugin views. Safe rejection codes display “Revising response”; tool arguments and review feedback never enter the page projection.

### Page failure and recovery

Inline HTML and URL views wait for ready from frame mount, with an 8-second deadline independent of load events. The shared script reports uncaught errors, unhandled Promise rejections and application script resource failures through a fixed page-error signal on the existing port, without error text, stacks or URLs. Script resource errors are captured even when they do not bubble; image load failures do not trigger page fallback. Normal pagehide/unload does not report a page error; the host detects navigation through load and heartbeat checks. Load failure, a connected element navigating again, React render errors and invalid required public projection also retire the attempt.

After ready, the host sends increasing ping probes every 5 seconds while visible; the script replies with the matching pong on the same port. Three unanswered probes trigger fallback. Hidden tabs do not accumulate missed probes; returning resets probes and grants 8 seconds of grace. This measures the document event loop, not model/RPC duration, and cannot recover a browser-wide renderer freeze.

Failure closes ports and timers before returning to the read view. A host notice names the page; permissions can still be revoked from the page menu. Late ready, HEAD and RPC callbacks cannot revive the attempt. Retry is the player choosing the page again: the host checks current content consent before creating a new frame. Normal action/runtime refusals are not page failures; never automatically replay mutations. Server-admitted work may settle normally without replying to the retired page.

### Page requests and safe outcomes

Use the existing MessagePort and `window.covel.invoke(method, params)`. Strict schemas reject undeclared fields. Pages cannot select actors, source, session/turn references, plugin identity, HTTP paths, tokens, proposals or model/provider overrides.

<!-- prettier-ignore -->
| Method | Parameters and behaviour |
| --- | --- |
| `submitAction` | `{kind,text?,fields?,seatId?}` uses normal input admission, seat-switch waits, workspace and SSE. The server derives actor and `source:player`. Slash text remains a player action, without the composer's command-RPC shortcut. Normal running turns return busy; automatic advancement uses interrupt-and-submit. Required interactions and setup gates refuse input |
| `submitInteraction` | `{handle,values}` resolves current host references and uses normal interaction submission to save the answer and start its follow-up on one stream. Field refusal preserves editing. Duplicate/stale handles cannot submit; local `submitBlock` never substitutes for persistence |
| `invokeRuntime` | `{runtimeId,payload?}` targets only a currently active own manual runtime, excluding subagent-only targets. Uses ordinary RPC approvals, workspace, proposal validation, hooks and commit. No action/command/event RPC |
| `abortExecution` | `{}` stops execution in the leased session, including while busy; it does not undo committed rounds. Host Stop needs no page grant |
| `openPanel` | `{panelId}` opens only a currently declared own-plugin panel, without extra read/write authority |

Outcomes contain only `{status,code?,issues?}`. Status is `accepted`, `committed`, `rejected` or `unavailable`. Accepted means normal admission, including background admission, and does not establish saved gameplay. A sync runtime returns committed only after the normal response establishes commit and target success. Fixed codes are `invalid-request`, `permission-denied`, `busy`, `stale`, `already-answered`, `field-invalid`, `runtime-refused`, `failed`. At most 32 field issues contain `{field?,code:"invalid"}`. Raw RPC, outputs/effects, proposals, job IDs, approval data, paths and exception strings never cross the port. This interface does not offer `setUiState`; pages may retain drafts in memory for their own lifetime.

Each connection allows eight calls in flight and 128 KiB serialized request bytes. Seen IDs cannot execute again. A connection remembers at most 4096 IDs, then refuses new calls until explicit frame reconstruction instead of evicting old IDs. Closing rejects deliverable page promises and drops late replies. Timeouts never automatically resend mutations. This is not exactly-once across reloads.

Session navigation, plugin disable, content replacement, revocation, return and unmount retire the lease. The host rechecks ownership after awaits and before approval retries. Mutations and approval grants recheck the lease after credential lookup, immediately before HTTP dispatch; revocation or navigation during that lookup prevents dispatch. A stale approval may still be denied to clean up the request. Normal input also rechecks the caller after seat-switch, automatic-stop and workspace waits. Work already dispatched may settle normally, without replying to the retired frame.

There is no media-byte/blob channel. Views use the recovery rules below; ordinary non-session panels keep their separate data and action contract.

## Component Catalogue

The component catalogue is on its own page: [ui-components.md](./ui-components.md). There are currently 50 components. The `covelRegistry` exported by `apps/web/src/lib/catalog.tsx` is the authority.

## Data Flow

### Right-Panel Data Flow

```
plugin local tool / builtin tool / function handler proposes plugin_data writes
  → proposal validation and execution commit
  → store write
  → eventBus emits plugin-data.changed
  → pushed to the front end over SSE
  → pluginData store updates
  → json-render Renderer re-renders automatically
```

### Message Area Data Flow

```
Turn runs → each Runtime runs behind the stage barrier and the DAG inside each stage
  → SSE event stream:
    narrative.completed → the full narrative message
    interaction.requested → interaction block (form / choice)
    execution.started/completed → execution step status
    plugin-data.changed → plugin data update
  → chat-messages renders the turn messages
  → the `plugin_message` branch of the same component renders `ui.message`
```

## Extension Guide (Third-Party Plugins)

None of the three steps below requires changing framework code.

To add a right-side panel:

1. Add `./ui/my-panel.json` under `contributes.ui.right` in `PLUGIN.md`.
2. Create `ui/my-panel.json`, and write a json-render spec with the components in the catalog.
3. Write to `plugin_data` in a local tool, a builtin tool or a function handler.
4. The framework discovers the panel automatically and generates the tab. After that, whenever the plugin data changes, the panel updates with it.

To add a plugin message surface:

1. Add `./ui/my-block.json` under `contributes.ui.message` in `PLUGIN.md`.
2. Create `ui/my-block.json`.
3. Write to `plugin_data[pluginId][message]` in a runtime or a tool.
4. The `plugin_message` branch of `chat-messages.tsx` discovers the spec automatically and renders it.

To add an interaction block bound to a turn:

1. A function returns `effects.interactions`, or a tool returns a pending `interaction.request` proposal. An agent requests interaction through tools such as `create-form` or `create-choices`.
2. The kernel validates and commits it. An identically named field in business `output` alone has no effect.
3. `chat-messages.tsx` renders the form, choice or confirmation UI through `messageToSpec()`.

### Gameplay Completion and Reading Order

**Reading order.**

- Within one turn, story messages come before the plugin message surfaces. This holds even when a plugin message surface arrives first during committed delivery or data recovery.
- The message order is decided by which turn a message belongs to, not by client timestamps.

**Failures must be visible.**

- After the task chip is collapsed, an execution failure is still visible, along with the affected runtime and its original retry action.
- A turn that only partly completed must not look like it finished cleanly.

**Sending.**

- The input box can submit only the queued choices, without typing anything.
- The main send button and the choice bar both send the queued actions together with the typed text.
- When an interaction RPC is rejected, the form stays editable. It never falls back to sending the form fields as an unvalidated story message.

**Other.**

- The panel-size callback uses the size it is given. It does not query constraints actively while the panel is registering a change.
- Body text uses the current theme's tokens in both light and dark modes.

## Plugin-Provided Components and Stage Mounting

When the components in the catalog are not enough, a plugin can bring its own HTML. In the JSON spec, `webview` is used instead of `view`, and only one of the two can be written:

```json
{ "webview": { "entry": "./widget.html", "height": 280 } }
```

- **What the component can do.** Through the message bridge it receives the current style scheme (`theme` and the `--covel-*` CSS variables), and it can call actions such as `emitEvent` and `draftMessage`.
- **Enlarging.** Every plugin panel in the right-side panel can be "enlarged" to show in a large dialog.
- **Showing on the stage.** A `ui.right` spec can declare `surfaces: ["panel", "stage"]`. When it is not written, it shows only in the right-side panel.
- **Player confirmation and loading failures.** A stage plugin panel’s `sendMessage` fills the input for the player to edit and send. The stage reuses the session’s loaded panel definitions. If loading fails, it shows a message and Retry while the player can still use the input.
- **Isolation.** Single-file HTML sits in two sandboxed opaque-origin frames; views can also use [multi-file pages](#multi-file-pages):
  - The outer layer is the static document `/plugin-frame.html` in the web build. It is loaded by URL, so it has its own CSP and does not inherit the main page's policy (the main page does not allow inline scripts). Its CSP stops the plugin document from navigating itself to a network address, and the port is handed over only once.
  - The inner layer is the plugin's HTML. It keeps inline scripts and the `window.covel` data / action bridge. The structure of the component code and of the business state belongs to the plugin.

For the policies of both layers and the validation of the bridge, see [security.md](../internals/security.md#plugin-html). For the full protocol, resource limits and examples, see the [plugin extension contract](./plugin-extensions.md#custom-components-and-mounting).

## Kernel UI Slots

Kernel UI slots are a few fixed positions on the screen, such as the stage background, the characters on stage and the status summary. A plugin does not draw these positions directly. Instead, it provides data, and the framework draws them.

**How to provide one.** A plugin declares a provider for `ui.slot@1` in `contributes.extensions`, and registers a handler in its server `entry`. `slot` chooses which slot to fill:

- `stage.backdrop@1`
- `stage.cast@1`
- `stage.choices@1`
- `character.visual@1`
- `session.summary@1`
- `stage.music@1`

**How several providers combine.**

- Providers run in the order they declare, and then in the order of plugin ID / provider ID.
- A handler receives `{ slot, previous, events }`, and it can use `ctx.pluginData` within its own scope and the kernel's `ctx.world` view.
- The host validates each provider's output against the slot's model.
- A failed provider is skipped. It cannot replace the valid value before it.

**When it is recalculated.**

- `watch` lists the provider's own namespaces. When one of these namespaces has a commit, the projection is invalidated and recalculated, with a 50 ms debounce.
- `preview` lists the validated domain event topics. A provider can give a preview based on these events before the commit.
- A preview is temporary and belongs only to the current turn. It is discarded when the turn completes, fails or is cancelled. It never replaces the committed cache.
- A result that arrives after a terminal event is discarded.

**Character pictures.**

- The character picture provider returns `{ characters: CharacterVisualModel[] }`. This includes art that was imported before the character was created.
- The provider is responsible for normalizing the IDs. The host emits one keyed `character.visual@1` snapshot for each `characterId`.
- The front end looks them up with exactly the same key. It does not guess the plugin namespace or the suffix of an ID.
- The stage, avatars, the portrait gallery and the list of characters on stage all read these slots.

### Stage Slot Values

These are the return values for the four stage slots, defined in `packages/shared/src/extension-points/ui-slot.ts`. Each provider returns the object for its declared `slot`, without bundling the four objects together. Return `previous` when there is no change, or `null` to clear the slot.

The four slot objects, and the actor, `visual` and choice objects below, accept only the listed fields. An invalid output skips that provider and keeps the previous valid value; it does not reject the whole session. `I18nText` is a string or a map from locale to string. `MediaRef` is a reference returned by the [media store](./media-store.md), not a path or a bare URL.

#### `stage.backdrop@1`

Every field is optional. `{}` is also valid.

| Field     | Type                 | Required | Meaning                                                                                                                |
| --------- | -------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `sceneId` | string               | No       | Scene identifier                                                                                                       |
| `name`    | string               | No       | Scene name shown in the HUD                                                                                            |
| `ref`     | MediaRef             | No       | Current background image; when absent, use the [background fallback chain](#background-fallback-chain-resolvebackdrop) |
| `variant` | `"day"` or `"night"` | No       | Day/night marker. The HUD shows a moon only for `night`, otherwise a sun. Other enum values are not accepted           |
| `label`   | I18nText             | No       | Extra status text in the HUD; does not affect background fallback                                                      |
| `preload` | MediaRef[]           | No       | Images to preload; the schema has no item limit, and the client skips references whose MIME type is not `image/*`      |

#### `stage.cast@1`

The value is `{ actors, retainWhenEmpty, exitTransition? }`. The first two fields are required.

On an actual location change, built-in Scene Stage clears existing direction actors before applying new cues. Preview and commit use the same scene identity and ordering. Existing direction state with no new entries yields empty actors and `retainWhenEmpty: false`, preventing old-location portraits from remaining. Without direction state, the original cast provider remains in use.

<!-- prettier-ignore -->
| Field             | Type                                   | Required | Meaning                                                                                                                                                  |
| ----------------- | -------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actors`          | Array of the objects below, at most 64 | Yes      | Actors currently on stage; an empty array is valid                                                                                                       |
| `retainWhenEmpty` | boolean                                | Yes      | When `actors` is empty, `true` keeps the previous portraits without highlights; `false` clears them after departure completes. The schema has no default |
| `exitTransition` | `"none"` / `"fade"` | No | Policy for departures inferred from successive lists; omission or `"none"` cuts immediately, `"fade"` requests a short host fade |

Removing an actor changes the authoritative slot immediately. Omitted `exitTransition` or `"none"` cuts the inferred departure immediately; only `"fade"` lets the client retain the previously displayed image, name, variant framing and old lane for one 300ms fade; its former entrance `transition` is not an exit instruction. A loaded image stays displayed until departure completes, without reloading or flashing a placeholder when departure begins. Up to four current actors and four outgoing images can coexist. Outgoing images do not consume current capacity or enter the new layout; they sit below current actors, are inactive, hidden from assistive technology and non-interactive. Faster replacements evict the oldest outgoing images first.

The list policy controls only inferred departures; delivered explicit exits remain independent, and switching the policy off clears only inferred departures. Built-in Scene Stage cast and direction providers both explicitly return `exitTransition: "fade"`, without a storage migration. Other providers that omit it now cut immediately instead of the former automatic fade. Stage shares its host keyed lifecycle with display-only [EntryList](./ui-components.md#data); this exposes no custom CSS, durations, scripts or callbacks.

A delivered `exiting: true` uses its requested `transition`, defaulting only an omitted value to `fade`. Fade takes 300ms, slides 320ms and dissolve 360ms; `none` and reduced motion cut immediately. Committed omission preserves an ongoing explicit exit without replaying it or changing it to fade. Matching outer animation completion removes it, with cleanup within 500ms if events are lost; re-entry cancels the old departure. Instructions never delivered to the renderer cannot be recovered from cast differences.

Retention requires unique nonempty character keys. Blank or duplicate keys cut immediately for that update, without guessing identity. Reordering does not trigger exits, and repeated snapshots do not renew cleanup deadlines.

Only a still-present valid slot with `actors: []` and `retainWhenEmpty: true` retains the former current lineup without highlights; explicit exits never become that sticky lineup. An empty value with `false` finishes departures once or cuts immediately according to the list policy, then stays empty. A missing or invalid slot, cleared projection during recovery, session change or unmount immediately discards local memory; a fresh mount shows only current actors. Outgoing images never enter snapshots, UI slots, the session bridge or model context, delay a turn or submit writes.

Each actor:

| Field         | Type                                                                          | Required | Meaning                                                                                              |
| ------------- | ----------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `characterId` | Non-empty string                                                              | Yes      | Character ID; uses the same ID to read `character.visual@1`                                          |
| `displayName` | Non-empty string                                                              | Yes      | Display name                                                                                         |
| `type`        | string                                                                        | No       | Character type                                                                                       |
| `description` | string                                                                        | No       | Character description                                                                                |
| `active`      | boolean                                                                       | No       | Whether to highlight this actor; if all actors omit it, highlight the first actor who is not exiting |
| `exiting`     | boolean                                                                       | No       | Whether the actor is exiting                                                                         |
| `visual`      | `{ variantId?: string, outfit?: string, expression?: string, pose?: string }` | No       | Requested portrait variant; all four fields are optional                                             |
| `position`    | `left` / `center-left` / `center` / `center-right` / `right`                  | No       | Requested position                                                                                   |
| `transition`  | `none` / `fade` / `slide-left` / `slide-right` / `dissolve`                   | No       | Portrait transition; the client uses `fade` when omitted                                             |

<a id="stagedialogue1"></a>

Per-paragraph attribution is stored in story message `segments`; the `stage.dialogue@1` slot has been removed. See [Story output](./plugins.md#story-output).

#### `stage.choices@1`

| Field      | Type                                   | Required | Meaning                                                                                       |
| ---------- | -------------------------------------- | -------- | --------------------------------------------------------------------------------------------- |
| `turnId`   | string                                 | No       | When set, the choices apply only to the matching story turn; omitting it leaves them unscoped |
| `scene`    | I18nText                               | No       | Scene text in the decision panel                                                              |
| `recap`    | I18nText                               | No       | "Current context" recap; hidden when omitted or empty                                         |
| `decision` | I18nText                               | No       | The question to decide now                                                                    |
| `choices`  | Array of the objects below, at most 64 | Yes      | Choices; an empty array is valid                                                              |

Each choice:

| Field   | Type             | Required | Meaning                                                                                       |
| ------- | ---------------- | -------- | --------------------------------------------------------------------------------------------- |
| `id`    | Non-empty string | Yes      | Choice identifier                                                                             |
| `text`  | string           | Yes      | Text displayed and used for the player's message; the client trims it and skips blank choices |
| `label` | I18nText         | No       | Extra description; does not replace `text`                                                    |

See [Stage mode](#stage-mode-stage-view) for turn matching, the default decision question and free input.

### Stage Music

`stage.music@1` stores "what music should be playing behind the session right now":

```ts
{ trackId?, title?, ref?, loop?, volume?, fadeMs? }
```

It is a state, not a command.

- The client plays `ref` (an `audio/*` media reference).
- When `trackId` changes, the track changes with a crossfade.
- When the value has no `ref`, it stays silent.
- So after a page refresh, a session restore or a fork, you hear the same music. When a provider gives the same track again, it is not replayed from the beginning.

Details:

- `loop` defaults to true. `volume` (0–1) is the volume the author set for this track. The player's own volume and mute switch apply on top of it.
- A provider with nothing to say returns `previous`. This lets several plugins share the slot in declared order: one plays the world's own tracks, and another fills in a generated track where the world has none.
- Playback is handled by the client. When another sound is playing on the page (for example, a narration line), it lowers the music. It pauses when the page is hidden. When the browser does not allow automatic sound, it waits for the first click or key press before starting.
- The player's switches are in the session header and in "Settings → General" (`audio.musicEnabled`, `audio.musicVolume`).

The built-in `soundtrack` plugin fills this slot with the world's own tracks. It records the mood (`music.cue`) and the scene (`scene.set`), and it chooses a track when the slot is projected. See [world-data.md](./world-data.md#background-music).

### Session Summary

`session.summary@1` holds what a plugin wants the player to see at a glance: the current goal, the time, and what the player is carrying.

The client shows it where the current layout keeps its status: below the text-tab panel, or on the scene HUD. So a plugin declares it once and does not need to know what the layout is.

**Shape of the value.** `{ entries: SessionSummaryEntry[] }`, up to 16 entries. Each has an `id`, a `label` (`I18nText`) and a `kind`:

| `kind`  | Fields                                | Drawn as                                                                          |
| ------- | ------------------------------------- | --------------------------------------------------------------------------------- |
| `text`  | `value` (`I18nText`), `tone?`         | A label and a line of text                                                        |
| `meter` | `value`, `max`, `min?` (0), `tone?`   | A label, a gauge and `value / max`                                                |
| `list`  | `items` (`I18nText[]`, ≤24), `total?` | A label and a row of small tags; when `total` is larger, `+N` is shown at the end |

`tone` is `info`, `success`, `warning` or `danger`.

**Rules for writing it.**

- Providers form a chain: each provider returns the entries that came before it, plus its own. `appendSummaryEntries(previous, entries)` from `@covel/plugin-handlers-utils` does this.
- Prefix each entry ID with the plugin's own name, for example `inventory.items`. A later entry with the same `id` replaces the earlier one.
- Keep it short: one to three entries per plugin. Leave the details to the plugin's own panel.

```yaml
contributes:
  extensions:
    - point: ui.slot@1
      id: summary
      slot: session.summary@1
      order: 20 # lower runs first and shows first
      watch:
        - quests # own namespaces whose commits refresh the summary
```

```js
import { appendSummaryEntries, labelText } from "@covel/plugin-handlers-utils";

export default function (covel) {
  covel.provideExtension("ui.slot@1", "summary", {
    async handler({ previous }, ctx) {
      const quests = await ctx.pluginData.list("quests");
      return appendSummaryEntries(previous, [
        {
          id: "quest.current",
          kind: "text",
          // English here; `locales/<locale>.yaml` translates it under `messages`.
          label: labelText(ctx, "Objective"),
          value: quests[0]?.value?.name ?? "",
        },
      ]);
    },
  });
}
```

The built-in `world-time` (current time), `core-quest` (the next unfinished objective and its progress) and `inventory` (carried items) all provide entries this way.

**Several rules on data ownership.**

- A panel's data binding and the `pluginId` field of an action can point only to the plugin that owns the panel. The loader rejects targets that point to another plugin or that are computed at runtime.
- To share data between plugins, use a kernel slot or the World Model.
- A component that needs kernel data before its own namespace has records can bind a session source with `dataSource.source`. A component that reads session context itself must set `alwaysRender: true`.
- Panels in past messages render from their saved `stateOverride`. They do not subscribe to live namespaces, tasks or the whole session context. A collapsed past card is not mounted.
- Live plugin namespaces have only one source of truth on the front end: the external plugin-data store. The session reducer keeps only the `message` namespace needed to build snapshots of past message cards, along with the derived persistent task execution steps. Updates to unrelated namespaces do not replace the session context's values.

### Suspended Resume Panel

After an agent runtime calls `suspend`, a "Waiting for you · N" chip appears on the left of the session toolbar. Clicking it opens the "Waiting for you" dialog (`suspensions-panel.tsx`).

Each card uses `reason` as its title, and it picks the answer control from `resumeSchema` (`suspension-input.ts`):

| `resumeSchema`                                                      | Control                                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `boolean`                                                           | Yes / No buttons                                                                                                               |
| `enum`, or `const` in `oneOf`                                       | Option buttons                                                                                                                 |
| `string`                                                            | Text box                                                                                                                       |
| Object schema compiled from `suspend.fields`                        | Form controls labelled with each property's `title`; answer keys are field names                                               |
| An object / number schema that the dimension value editor can cover | A form (reusing `DimensionValueEditor`)                                                                                        |
| No schema, or no control can cover it                               | A raw JSON text box inside the "Advanced" collapsible section in Developer mode; otherwise one line of explanation and Abandon |

### Loading Older Messages and Execution Status

- When loading an earlier page while scrolling up fails, a translated failure message and a "Retry" button appear at the top of the message area. The message disappears after a successful load.
- When the execution timeline meets a runtime status that the client does not recognize, it shows a neutral "Unknown status" label and logs it once to the console. It is never drawn as "completed".

## Manual performers and orchestration location

Turn Policy declares Choose actors through the generic action catalogue in both composers. Its strict flat fields object requires one multiline actors string, avoiding unsupported arrays. Players and hosts may use it; spectators retain Advance. The framework recognises no bundled wire ID. Orchestration under Loaded Plugins groups the provider and three limits, linking to the provider's own settings for algorithm-specific fields. See [session orchestration settings](../builtin/features.md#session-orchestration-settings) for automatic resolution with one provider, selection with multiple providers, and clearing stale selections.

## Presentation data and slot degradation

UI slots consume committed owned presentation state. Missing public story, assets or allowance, and generation failures leave story and composer usable, degrading only the display. Presentation cannot publish UI proposals and adds no components or provider-selection controls. See [presentation runtimes](./plugins.md#presentation-runtimes).

## Separate theme placement

`contributes.ui.theme` has its own strict schema. It executes no view/webview, reads no session and requests no bridge. Bitmap roots have no HTML entry and remain separate from page listings. A broken theme produces only its own diagnostic; valid panels and themes remain discoverable. Styles mount only after an explicit **Session theme** choice. Narrative text and a separate decorative plane receive the restricted palette; host bars, settings, approvals, composer and recovery controls stay outside those nodes. Views and themes are selected independently; theme selection changes neither content consent nor the write protocol. Existing sandbox snapshots receive only the session’s safe palette/identity and host fonts/radii, without CSS, resource listings or setting entries. See [plugin themes](./theme-packages.md#restricted-themes-supplied-by-plugins).

## Instance UI slots and session micro-slots

Alongside session right panels and full-column views, Platform v2 adds two strict json-render placement groups under `contributes.ui`:

- **Instance slots** (requires `scope: instance` or `scope: both`): `settingsSection` (rendered inside a declared settings `sectionGroup`, prohibiting webviews and secret/session bindings), `appPage` (instance application sub-page), and `topbarStatus` (top bar status pill).
- **Session micro-slots and windows**: `composerAction`, `messageAction`, `messageBelow`, and named `window` specs, dispatching declarative `action`, `command`, `openFlow`, or `openWindow` triggers through the host.

## Declarative Config Flows

Plugins needing external OAuth sign-in, device-code polling, or credential import (such as `provider.source@1` sources) declare flow IDs in `contributes.flows` and register a step machine via `covel.registerConfigFlow`. Supported step kinds (`CONFIG_FLOW_STEP_KINDS`) are `form`, `browser` (paired with `loopbackCallback`), `device`, `import`, `confirm`, `done`, and `error`. Host views launch the generic wizard dialog via `openPluginConfigFlow`; completion automatically notifies settings panes and refreshes provider-source summaries while secrets remain solely inside the host [secret vault](./glossary.md#secret-vault).

A `composerAction` can use `openFlow` to launch a flow in the same package and `params` to pass its initial values. When the wizard is dismissed during startup, the host cancels the run as soon as the start response arrives.
