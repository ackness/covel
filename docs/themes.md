# Themes

Covel V3 ships pure-data structural Theme Packs in `themes/<id>/` (and external packs under `~/.covel-v3/packs/`). Themes contain only JSON, CSS, fonts, and images—never scripts. Because theme stylesheets load **unlayered** after the app's Tailwind `@layer utilities`, any theme can restyle every visible surface, card, control, and layout cleanly with **zero `!important`**.

## Built-in Theme Packs

Five handcrafted dual-mode (`dark` and `light`) structural Theme Packs ship with localized manifests in `en`, `zh`, `ja`, and `ru`:

| Theme ID | Title | Bound World | Declarative `settings` |
| --- | --- | --- | --- |
| `default` | Studio | *(default / fallback)* | `accent` (`violet`/`ocean`/`emerald`/`amber`), `density` (`comfortable`/`compact`/`spacious`), `stageFraming` (`card`/`cinematic`/`minimal`) |
| `ink-mist` | Ink & Mist | `mistport` | `proseIndent` (boolean), `inkTone` (`teal`/`slate`/`sepia`), `marginalia` (boolean) |
| `lantern-chronicle` | Lantern Chronicle | `lantern-barrow` | `chronicleRules` (boolean), `lanternGlow` (`0..35%`), `parchmentTone` (`ember`/`oak`/`moss`) |
| `midnight-dossier` | Midnight Dossier | `last-train` | `signalAccent` (`amber`/`cyan`/`crimson`), `gridTexture` (boolean), `cornerStyle` (`sharp`/`crisp`/`soft`) |
| `breeze-stage` | Breeze Stage | `haruka-academy` | `glassBlur` (`0..32px`), `sceneryDim` (`10..75%`), `dialogueFrame` (`glass`/`cinema`/`ribbon`) |

## Package Layout & Declarative `settings`

Each theme folder contains `theme.json`, `theme.css`, and optional local images/fonts served at `/themes/<id>/<file>`:

```json
{
  "title": { "en": "Lantern Chronicle", "zh": "提灯纪事", "ja": "灯火年代記", "ru": "Хроника фонаря" },
  "modes": ["dark", "light"],
  "settings": {
    "lanternGlow": {
      "type": "number",
      "label": { "en": "Lantern glow warmth", "zh": "灯火晕染强度" },
      "min": 0, "max": 35, "step": 1, "unit": "%", "default": 18,
      "cssVar": "--theme-glow"
    },
    "chronicleRules": {
      "type": "boolean",
      "label": { "en": "Double-rule chronicle borders", "zh": "双线纪事装饰框" },
      "default": true,
      "attr": "data-theme-rules"
    }
  }
}
```

- **`modes`**: optional array of `"dark"` / `"light"` (defaults to `["dark"]`; the first entry is the default mode).
- **`settings`**: optional map of up to **32** declarative controls (keys `/^[a-z][a-zA-Z0-9-]{0,31}$/`, reserved prototype keys rejected, unique targets). Each entry requires localized `label`, optional `description`, and **exactly one** DOM target on `<html>`:
  - `cssVar`: `/^--theme-[a-z0-9-]{1,40}$/`
  - `attr`: `/^data-theme-[a-z0-9-]{1,40}$/`
- **Supported types**:
  - `boolean`: `default` (`true`/`false`; written as `"true"`/`"false"`).
  - `number`: finite `min`, `max`, `default` (`min <= default <= max`), optional positive `step` (aligned from origin `0`; misaligned defaults or overrides are ignored/rejected), optional `unit` (`""`, `"px"`, `"rem"`, `"em"`, `"%"`).
  - `enum`: `options` (1–32 unique slugs `/^[a-z0-9-]{1,32}$/`), `default`, optional `optionLabels` (localized per option).
  - `color`: safe CSS color (`#rgb`, `#rrggbb`, numeric `rgb()`/`hsl()`; URLs and CSS syntax are rejected).
- The Settings and Game Settings UIs render a theme's `settings` automatically via compact `SchemaForm` with live DOM preview and per-scope reset—no per-theme frontend code is ever required.

## World Bindings, Scoped Overrides & Fallback

- **World bindings (`world.json`)**: a world may declare `"theme": "<id>"`, optional `"style": "style.css"` (file name only, loaded after that theme when active), and optional `"themeSettings": { ... }` (up to 32 keys validated against the bound theme's declared `settings`):

```json
{
  "theme": "lantern-chronicle",
  "style": "style.css",
  "themeSettings": { "chronicleRules": true, "lanternGlow": 22, "parchmentTone": "ember" }
}
```
- **Scoped overrides (Global / This World / This Save)**: players can customize theme, color mode, typography/color overrides (`font`, `fontSize`, `lineHeight`, `spacing`, `ground`, `surface`, `text`, `accent`), and declarative `themeSettings` globally or scoped to a specific world or save. Precedence runs from broadest to narrowest:
  1. Theme & mode: Global -> This World -> This Save (and custom theme base/mode when selected). Toggling dark/light in **General** settings or the shell bar updates the effective active scope when a world/save scope overrides `mode`, and **Appearance** can reset a scope back to inherit.
  2. Declarative `themeSettings`: `theme.json` defaults -> `world.json` `themeSettings` (when the bound theme is active) -> Global -> This World -> This Save (child scopes store overridden keys only so parent changes keep cascading).
- **Typography retention & fallback**: switching themes strips theme-specific color overrides while keeping the player's typography overrides (`font`, `fontSize`, `lineHeight`, `spacing`). Missing or deleted theme IDs automatically fall back to `default` with a one-time notice.
- **Custom themes**: players can save, export, and import custom themes as pure JSON (`covelTheme: 1`) in **Settings → Appearance**. Imports strictly validate tokens and reject scripts, `@import`, external `url()`, and `data:` URIs.

## CSS Tokens & Full-App `data-slot` Contract

Every visible UI primitive and feature container carries a semantic `data-slot="..."` attribute, relies on semantic CSS tokens (zero hardcoded hex/rgb or inline styles blocking overrides), and keeps plugin-emitted content tagged with `data-plugin="<id>"`.

- **Core design tokens**:
  - Surfaces & borders: `--ground`, `--page-bg`, `--surface`, `--raised`, `--dialog-bg`, `--rail-bg`, `--header-bg`, `--input-bg`, `--hover-bg`, `--line`, `--line-strong`, `--scrim`, `--home-scrim`, `--thumb-scrim`, `--focus-ring`, `--shadow-sm`, `--shadow-md`, `--shadow-lg`, `--card-shadow`.
  - Ink & semantic accents: `--text`, `--muted`, `--accent`, `--accent-2`, `--accent-bg`, `--on-accent`, `--em-color`, `--fill`, `--track`, `--good`, `--warn`, `--danger`, `--said-bg`, `--said-line`.
  - Typography, layout & motion: `--sans`, `--serif`, `--display`, `--mono`, `--font-ui`, `--font-story`, `--font-mono`, `--story-font`, `--story-size`, `--story-leading`, `--story-gap`, `--story-width`, `--measure`, `--panel-width`, `--gutter`, `--radius-sm`, `--radius`, `--radius-lg`, `--dur-fast`, `--dur-base`, `--dur-slow`, `--dur-overlay`, `--ease-out`.
- **Stage tokens (`--stage-*`)**: `--stage-radius`, `--stage-border`, `--stage-scrim`, `--stage-hud-bg`, `--stage-hud-border`, `--stage-hud-text`, `--stage-hud-blur`, `--stage-box-bg`, `--stage-box-border`, `--stage-box-blur`, `--stage-box-text`, `--stage-box-radius`, `--stage-box-shadow`, `--stage-speaker-bg`, `--stage-speaker-text`.
- **Document & state attributes**: `html[data-mode="dark"|"light"]`, `html[data-theme="<id>"]`, `html[data-state="working"|"choice"|"failed"|"idle"]`, `html[data-width="narrow"|"normal"|"wide"]`, `html[data-safe-mode="1"]`, `html[data-theme-*]`, `[data-trend="up"|"down"]`, and `[data-plugin="<id>"]` (keep unknown plugins visible and preserve native `<progress>` inside meters).

| Area | `data-slot` Hooks (verified against `web-ui/src/`) |
| --- | --- |
| **Shell & Navigation** | `shell`, `backdrop`, `desktop-rail`, `mobile-nav`, `topbar` |
| **Home & Worlds** | `home`, `home-view`, `home-hero`, `world-selector`, `world-card`, `world-problem`, `getting-ready`, `ready-radiogroup`, `saves-list`, `save-row`, `fork-lineage`, `model-guide`, `model-config-error`, `no-model-banner`, `start-error`, `restore-error` |
| **Game, Story & Forks** | `game-layout`, `reading-column`, `story-feed`, `prose-block`, `said-block`, `turn-actions`, `fork-step-btn`, `fork-save-item`, `focus-area`, `ideas-bar`, `choice-list`, `choice-btn`, `editing-banner`, `draft-undo-bar`, `composer`, `composer-input`, `composer-send` |
| **Plugin Forms (`FormBlock`)** | `form-block`, `point-buy`, `point-buy-row`, `budget-badge`, `score-modifier`, `form-field`, `form-unsolvable`, `form-reset`, `form-auto-fill`, `form-clear`, `form-submit` |
| **Visual-Novel Stage** | `stage`, `stage-viewport`, `stage-backdrop`, `stage-cast`, `stage-actor`, `stage-portrait`, `stage-dialogue`, `stage-nameplate`, `stage-speaker`, `stage-topbar`, `stage-controls` |
| **Side & Floating Panel** | `side-panel`, `side-resize-handle`, `side-tabs`, `tab-unread`, `side-card`, `card-row`, `panel-pop-out`, `floating-panel`, `floating-panel-header`, `floating-panel-drag`, `floating-panel-body`, `floating-panel-reset`, `floating-panel-dock`, `floating-panel-resize`, `floating-placeholder`, `relations-graph`, `relations-expand`, `relations-dialog`, `relations-loading`, `relations-error` |
| **World Author & Editor** | `world-author`, `author-error`, `world-editor`, `world-editor-dialog`, `editor-language`, `editor-status` |
| **Settings & Game Settings** | `appearance-tab`, `appearance-scope`, `appearance-mode`, `appearance-preview`, `theme-settings-section`, `game-theme-settings`, `provider-presets`, `schema-form` |
| **UI Kit & Overlays** | `number-stepper`, `number-stepper-input`, `number-stepper-hint`, `segmented-control`, `segmented-control-item`, `action-bar`, `action-bar-start`, `action-bar-dirty`, `action-bar-end`, `secret-input`, `search-field`, `keycap`, `setting-row`, `panel-section`, `surface-card`, `meter-bar`, `empty-state`, `confirm-dialog`, `confirm-overlay`, `dialog-content`, `sheet-content`, `toast`, `toast-viewport`, `error-overlay` |
| **Safe Mode & Rescue** | `safe-mode-banner`, `theme-trial-banner`, `settings-trigger` |

## Four-Layer Zero-Code Theme Safe Mode & Rescue

External or custom themes can never lock a player out of the interface:

1. **URL Safe Mode (`?safe=1` or `?safe=true`)**: boots with external/custom theme and world `<link data-theme>` tags removed and overrides cleared (`html[data-safe-mode="1"]`), displaying `[data-slot="safe-mode-banner"]` with actions to reset to `default`, open Settings → Packs/Appearance, or exit Safe Mode.
2. **Keyboard Emergency Escape**: pressing `Escape` **5 times within 2 seconds** outside text inputs, textareas, or editable elements immediately triggers Safe Mode, unloads external/custom theme stylesheets and overrides, and reveals `safe-mode-banner`.
3. **15-Second Confirm-or-Auto-Revert Trial**: switching to any external (`!builtin`) theme pack or saving an edited custom theme opens `[data-slot="theme-trial-banner"]` with a 15-second countdown to **Keep** or **Revert**; reaching `0` automatically reverts to the previous safe theme. Built-in themes apply immediately without a countdown.
4. **300ms DOM Visibility Sentinel**: 300ms after applying an external or custom theme, the client inspects `<main>` and `[data-slot="settings-trigger"]`. If either is hidden (`display: none`, `visibility: hidden`, `opacity < 0.05`), collapsed (`< 8×8px`), or pushed off-screen, the app immediately unloads the theme, reverts to `default`, activates Safe Mode, and shows a recovery notice.
