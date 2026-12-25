# Themes

The web page supports interchangeable theme packages in `themes/<id>/` (or alongside external packs under `~/.covel-v3/packs/`). Each theme is data only—no scripts.

## Package layout

- `theme.json`: `{ "title": { "en": "...", "zh": "...", "ja": "...", "ru": "..." }, "modes": ["dark", "light"] }` (`modes` is optional and defaults to `["dark"]`; the first entry is the default mode).
- `theme.css`: loaded after the default Panel look, so it only overrides what differs. Optional pictures and fonts placed beside it are served at `/themes/<id>/<file>`.

Bundled themes:

- `panel` (`dark`, `light`)
- `book` (`light`, `dark`)
- `stage` (`dark`)
- `nocturne` (`dark`)
- `abyss` (`dark`, `light`)
- `aurora` (`dark`, `light`)
- `modern` (`light`, `dark`)
- `paper` (`light`, `dark`)

## Appearance customization and custom themes

In **Settings → Appearance**, players can switch themes, toggle light/dark mode, adjust story typography and palette overrides (`font`, `fontSize`, `lineHeight`, `spacing`, `ground`, `surface`, `text`, `accent`), and save, export, or import custom themes as pure JSON. Custom theme imports validate tokens strictly and reject scripts, `@import`, external URLs, and data URIs.

## World stylesheets

A world can bind a theme and adapt it by adding `"theme": "stage"` and `"style": "style.css"` (file name only) to `world.json`. The world stylesheet loads after that theme and is skipped whenever the player chooses a different theme from Settings.

## CSS tokens and selectors

Themes and world stylesheets style the page through:

- **Custom properties:** `--ground`, `--page-bg`, `--text`, `--muted`, `--accent`, `--accent-2`, `--accent-bg`, `--on-accent`, `--em-color`, `--fill`, `--good`, `--danger`, `--surface`, `--raised`, `--rail-bg`, `--header-bg`, `--input-bg`, `--dialog-bg`, `--line`, `--line-strong`, `--hover-bg`, `--focus-ring`, `--card-shadow`, `--scrim`, `--home-scrim`, `--gutter`, `--radius`, `--measure`, `--story-font`, `--story-size`, `--story-leading`, `--story-gap`, `--story-width`, `--panel-width`, `--sans`, `--serif`, `--display`.
- **Classes:** `.backdrop`, `.home`, `.hero`, `.action`, `.games`, `.worlds`, `.game`, `.reading`, `.story`, `.to-end`, `.prose`, `.said`, `.editing`, `.stop`, `.message`, `.focus`, `.ideas`, `.choices`, `.card`, `.drawer`, `.row`.
- **State and data attributes:** `data-state` on `<html>` (`working`, `choice`, `failed`, `idle`), `data-mode` (`dark`, `light`), `data-width` (`narrow`, `normal`, `wide`), `data-trend` on `.row` and `progress` (`up`, `down`), and `data-plugin="<id>"` on every block in the side panel and focus area (such as `official.sheet`, `official.plot`, `official.time`, `official.items`, `official.lore`, `official.relations`, `official.journal`, `official.checks`, `official.combat`, `official.combat-dnd`, `official.scene`, `official.music`, `official.guide`). Leave unknown plugins visible.
