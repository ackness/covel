# Theme Packs & Safe Mode

Theme Packs live in `themes/<id>/` (or `~/.covel/packs/`) and contain only JSON, CSS, fonts, and images—never scripts. Because theme stylesheets load **unlayered** after Tailwind `@layer utilities`, any theme can restyle layouts, typography, and surfaces cleanly with **zero `!important`**.

## Built-in Theme Packs

Six dual-mode (`dark` and `light`) Theme Packs ship with localized manifests in `en`, `zh`, `ja`, and `ru`:

| Theme ID | Title | Bound World | Declarative `settings` |
| --- | --- | --- | --- |
| `default` | Studio | *(Safe Mode / fallback)* | `accent` (`violet`/`ocean`/`emerald`/`amber`), `density` (`comfortable`/`compact`/`spacious`), `stageFraming` (`card`/`cinematic`/`minimal`), `homeLayout` (`cinema`/`editorial`/`workbench`) |
| `gallery` | Gallery | *(default global & public)* | `tone` (`monochrome`/`coastal`/`limestone`/`iron`/`slate`), `glassBlur` (`0..32px`), `sceneryBackdrop` (boolean) |
| `ink-mist` | Ink & Mist | `mistport` | `proseIndent` (boolean), `inkTone` (`teal`/`slate`/`sepia`), `marginalia` (boolean) |
| `lantern-chronicle` | Lantern Chronicle | `lantern-barrow` | `chronicleRules` (boolean), `lanternGlow` (`0..35%`), `parchmentTone` (`ember`/`oak`/`moss`) |
| `midnight-dossier` | Midnight Dossier | `last-train` | `signalAccent` (`amber`/`cyan`/`crimson`), `gridTexture` (boolean), `cornerStyle` (`sharp`/`crisp`/`soft`) |
| `breeze-stage` | Breeze Stage | `haruka-academy` | `glassBlur` (`0..32px`), `sceneryDim` (`10..75%`), `dialogueFrame` (`glass`/`cinema`/`ribbon`) |

Each world theme pairs a distinct Home hierarchy, reading layout, choice geometry, Stage frame, and restrained ambient motion (`ink-mist` Editorial folio + `mist-drift`, `lantern-chronicle` double-rule RPG chronicle + `lantern-flicker`, `midnight-dossier` dispatch workbench + `signal-pulse`, `breeze-stage` frosted-glass cinema VN + `breeze-shimmer`).

## Package layout & declarative `settings`

Each theme folder contains `theme.json`, `theme.css`, and optional images/fonts served at `/themes/<id>/<file>`:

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

- **`modes`**: optional array of `"dark"` / `"light"` (defaults to `["dark"]`; the first entry is the default).
- **`settings`**: up to **32** declarative controls (keys `/^[a-z][a-zA-Z0-9-]{0,31}$/`, prototype keys rejected, unique targets). Each requires localized `label`, optional `description`, and **exactly one** `<html>` target: `cssVar` (`/^--theme-[a-z0-9-]{1,40}$/`) or `attr` (`/^data-theme-[a-z0-9-]{1,40}$/`).
- **Control types**: `boolean` (`"true"`/`"false"`), `number` (finite `min`/`max`/`default`, optional `step` aligned to `0`, `unit` in `""|"px"|"rem"|"em"|"%"`), `enum` (`1..32` unique slugs + optional `optionLabels`), and `color` (`#rgb`, `#rrggbb`, numeric `rgb()`/`hsl()`).
- Settings and Game Settings render `settings` automatically via `SchemaForm` with live DOM preview and per-scope reset—no custom frontend code needed.

## World bindings, scoped overrides & custom themes

Bind a theme inside `world.json`:

```json
{
  "theme": "lantern-chronicle",
  "style": "style.css",
  "themeSettings": { "chronicleRules": true, "lanternGlow": 22, "parchmentTone": "ember" },
  "themePresets": { "gallery": { "tone": "limestone" } }
}
```

- **Override precedence** (broadest → narrowest):
  1. Theme & mode: Global → This World → This Save. Toggling dark/light in **General** or the shell bar updates the active overriding scope; **Appearance** can reset any scope back to inherit.
  2. Declarative `themeSettings`: `theme.json` defaults → `world.json` `themePresets[<active-theme>]` & `themeSettings` (when that theme is active) → Global → This World → This Save.
- **Typography retention & fallback**: switching themes clears theme-specific color overrides while keeping typography (`font`, `fontSize`, `lineHeight`, `spacing`). Missing theme IDs fall back to `default` with a one-time notice.
- **Custom themes**: save, export, and import pure JSON themes (`covelTheme: 1`) in **Settings → Appearance**. Scripts, `@import`, external `url()`, and `data:` URIs are rejected.

## CSS tokens & `data-slot` catalog

Every visible UI primitive and container carries a semantic `data-slot="..."` attribute and relies on CSS tokens. Plugin blocks carry `data-plugin="<id>"` (keep unknown plugins visible and preserve native `<progress>` inside meters). Ambient `@keyframes` animations MUST animate `transform`/`opacity` only and respect `@media (prefers-reduced-motion: reduce)`.

- **Surface & border tokens**: `--ground`, `--page-bg`, `--surface`, `--raised`, `--dialog-bg`, `--rail-bg`, `--header-bg`, `--input-bg`, `--hover-bg`, `--line`, `--line-strong`, `--scrim`, `--home-scrim`, `--thumb-scrim`, `--focus-ring`, `--shadow-sm`, `--shadow-md`, `--shadow-lg`, `--card-shadow`.
- **Ink & accent tokens**: `--text`, `--muted`, `--accent`, `--accent-2`, `--accent-bg`, `--on-accent`, `--em-color`, `--fill`, `--track`, `--good`, `--warn`, `--danger`, `--said-bg`, `--said-line`.
- **Typography, layout & motion**: `--sans`, `--serif`, `--display`, `--mono`, `--font-ui`, `--font-story`, `--font-mono`, `--story-font`, `--story-size`, `--story-leading`, `--story-gap`, `--story-width`, `--measure`, `--panel-width`, `--gutter`, `--radius-sm`, `--radius`, `--radius-lg`, `--dur-fast`, `--dur-base`, `--dur-slow`, `--dur-overlay`, `--ease-out`.
- **Stage tokens (`--stage-*`)**: `--stage-radius`, `--stage-border`, `--stage-scrim`, `--stage-hud-bg`, `--stage-hud-border`, `--stage-hud-text`, `--stage-hud-blur`, `--stage-box-bg`, `--stage-box-border`, `--stage-box-blur`, `--stage-box-text`, `--stage-box-radius`, `--stage-box-shadow`, `--stage-speaker-bg`, `--stage-speaker-text`.
- **Document state attributes**: `html[data-mode="dark"|"light"]`, `html[data-theme="<id>"]`, `html[data-theme-home-layout="cinema"|"editorial"|"workbench"]`, `html[data-state="working"|"choice"|"failed"|"idle"]`, `html[data-width="narrow"|"normal"|"wide"]`, `html[data-safe-mode="1"]`, `html[data-theme-*]`, `[data-trend="up"|"down"]`, and `[data-plugin="<id>"]`.

| Area | `data-slot` Hooks (verified against `web-ui/src/`) |
| --- | --- |
| **Shell, Navigation & Palette** | `shell`, `backdrop`, `desktop-rail`, `mobile-nav`, `topbar`, `sound-toggle`, `docs-link`, `github-link`, `command-palette`, `command-palette-group`, `command-palette-item`, `command-palette-empty`, `not-found-view`, `not-found-path`, `not-found-home` |
| **Home, Worlds & Onboarding** | `home`, `home-view`, `home-backdrop`, `home-status`, `home-hero`, `home-hero-media`, `home-hero-body`, `home-cast`, `home-cast-item`, `home-gallery-controls`, `home-worlds`, `world-selector`, `world-card`, `world-card-media`, `world-card-label`, `world-problem`, `getting-ready`, `getting-ready-panel`, `ready-radiogroup`, `home-saves`, `saves-list`, `save-row`, `fork-lineage`, `model-guide`, `model-config-error`, `no-model-banner`, `start-error`, `restore-error`, `onboarding-trigger`, `onboarding-wizard`, `onboarding-step-lang`, `onboarding-step-model`, `onboarding-step-theme` |
| **Game, Story, Markdown & Media** | `game-layout`, `reading-column`, `reading-scene`, `scene-foreground`, `status-summary`, `story-feed`, `prose-block`, `said-block`, `reasoning-disclosure`, `turn-actions`, `alt-replies-btn`, `fork-step-btn`, `fork-save-item`, `history-trigger`, `history-dialog`, `focus-area`, `ideas-bar`, `choice-list`, `choice-btn`, `choice-grid`, `choice-hand`, `choice-map`, `choice-node`, `editing-banner`, `draft-undo-bar`, `composer-dock`, `composer`, `composer-input`, `composer-send`, `md-table`, `md-code-block`, `md-link`, `md-blocked-link`, `media-view`, `media-image`, `media-audio`, `media-video`, `media-web`, `media-lightbox`, `lightbox-trigger`, `lightbox-image`, `lightbox-zoom-in`, `lightbox-zoom-out`, `lightbox-zoom-level`, `lightbox-reset` |
| **Plugin Forms (`FormBlock`)** | `form-block`, `point-buy`, `point-buy-row`, `budget-badge`, `score-modifier`, `form-field`, `form-unsolvable`, `form-reset`, `form-auto-fill`, `form-clear`, `form-submit` |
| **Visual-Novel Stage** | `stage`, `stage-viewport`, `stage-backdrop`, `stage-cast`, `stage-actor`, `stage-sprite`, `stage-portrait`, `stage-dialogue`, `stage-nameplate`, `stage-speaker`, `stage-topbar`, `stage-controls`, `stage-immersive-toggle` |
| **Side & Floating Panel** | `side-panel`, `side-resize-handle`, `side-tabs`, `tab-unread`, `side-card`, `card-row`, `panel-pop-out`, `floating-panel`, `floating-panel-header`, `floating-panel-drag`, `floating-panel-body`, `floating-panel-reset`, `floating-panel-dock`, `floating-panel-resize`, `floating-placeholder`, `relations-graph`, `relations-zoom-controls`, `graph-zoom-in`, `graph-zoom-out`, `graph-zoom-level`, `graph-fit`, `relations-expand`, `relations-dialog`, `relations-loading`, `relations-error`, `studio-theme-preview`, `studio-world-workbench`, `studio-visual-panel`, `studio-world-preview`, `studio-file-editor`, `studio-book-drawer` |
| **World Author & Editor** | `world-author`, `author-error`, `world-editor`, `world-editor-dialog`, `editor-language`, `editor-status` |
| **Settings & Game Settings** | `appearance-tab`, `appearance-scope`, `appearance-mode`, `appearance-preview`, `theme-settings-section`, `game-theme-settings`, `provider-plugins`, `provider-presets`, `test-decision-btn`, `import-category-picker`, `dev-trace-toggle`, `dev-trace-detail`, `schema-form` |
| **Release notes** | `release-notes`, `release-nav`, `release-body` |
| **UI Kit & Overlays** | `number-stepper`, `number-stepper-input`, `number-stepper-hint`, `segmented-control`, `segmented-control-item`, `action-bar`, `action-bar-start`, `action-bar-dirty`, `action-bar-end`, `secret-input`, `search-field`, `keycap`, `setting-row`, `panel-section`, `surface-card`, `meter-bar`, `empty-state`, `confirm-dialog`, `confirm-overlay`, `dialog-content`, `sheet-content`, `toast`, `toast-viewport`, `error-overlay` |
| **UI Primitives (Radix / shadcn)** | `alert`, `alert-title`, `badge`, `button`, `collapsible`, `collapsible-trigger`, `collapsible-content`, `dialog`, `dialog-overlay`, `dialog-header`, `dialog-footer`, `dialog-title`, `dialog-description`, `dialog-close`, `dropdown-menu`, `dropdown-menu-trigger`, `dropdown-menu-content`, `dropdown-menu-item`, `dropdown-menu-separator`, `input`, `label`, `progress`, `scroll-area`, `select`, `select-trigger`, `select-value`, `select-content`, `select-group`, `select-label`, `select-item`, `separator`, `sheet`, `sheet-overlay`, `sheet-header`, `sheet-title`, `sheet-description`, `sheet-close`, `slider`, `slider-track`, `slider-range`, `slider-thumb`, `switch`, `switch-thumb`, `tabs`, `tabs-list`, `tabs-trigger`, `tabs-content`, `textarea` |
| **Safe Mode & Rescue** | `safe-mode-banner`, `theme-trial-banner`, `public-notice`, `public-notice-commit`, `public-notice-dismiss`, `settings-trigger` |

## Four-layer zero-code Safe Mode & rescue

External or custom themes can never lock players out of the UI:

1. **URL Safe Mode (`?safe=1` or `?safe=true`)**: boots with external/custom `<link data-theme>` stylesheets removed and overrides cleared (`html[data-safe-mode="1"]`), showing `[data-slot="safe-mode-banner"]`.
2. **Keyboard Emergency Escape**: pressing `Escape` **5 times within 2 seconds** outside editable inputs triggers Safe Mode immediately.
3. **15-second confirm-or-revert trial**: applying any external (`!builtin`) theme or saving a custom theme opens `[data-slot="theme-trial-banner"]` with a 15-second countdown; hitting `0` reverts automatically. Built-in themes apply immediately.
4. **300ms DOM visibility sentinel**: checks `<main>` and `[data-slot="settings-trigger"]` 300ms after applying an external or custom theme. If either is hidden (`display: none`, `visibility: hidden`, `opacity < 0.05`), collapsed (`< 8×8px`), or off-screen, Covel reverts to `default` and activates Safe Mode.
