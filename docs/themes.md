# Themes

The web page supports interchangeable theme packages in `themes/<id>/` (or alongside external packs under `~/.covel-v3/packs/`). Each theme is data only—no scripts.

## Package layout

- `theme.json`: `{ "title": { "en": "...", "zh": "...", "ja": "..." }, "modes": ["dark", "light"] }` (`modes` is optional and defaults to `["dark"]`; the first entry is the default mode).
- `theme.css`: loaded after the default Panel look, so it only overrides what differs. Optional pictures and fonts placed beside it are served at `/themes/<id>/<file>`.

Bundled themes: `panel` (dark/light), `book` (light/dark), `stage`, and `nocturne`.

## World stylesheets

A world can bind a theme and adapt it by adding `"theme": "stage"` and `"style": "style.css"` (file name only) to `world.json`. The world stylesheet loads after that theme and is skipped whenever the player chooses a different theme from Settings.

## CSS tokens and selectors

Themes and world stylesheets style the page through:

- **Custom properties:** `--ground`, `--text`, `--muted`, `--accent`, `--accent-2`, `--em-color`, `--good`, `--danger`, `--surface`, `--raised`, `--line`, `--line-strong`, `--hover-bg`, `--focus-ring`, `--card-shadow`, `--gutter`, `--radius`, `--story-width`, `--panel-width`, `--sans`, `--serif`, `--display`, and related surface/scrim tokens.
- **Classes:** `.backdrop`, `.home`, `.hero`, `.action`, `.games`, `.worlds`, `.game`, `.reading`, `.story`, `.to-end`, `.prose`, `.said`, `.editing`, `.stop`, `.message`, `.focus`, `.ideas`, `.choices`, `.card`, `.drawer`, `.row`.
- **State and data attributes:** `data-state` on `<html>` (`working`, `choice`, `failed`, `idle`), `data-mode` (`dark`, `light`), `data-width` (`narrow`, `normal`, `wide`), `data-trend` on `.row` and `progress` (`up`, `down`), and `data-plugin="<id>"` on every block in the side panel and focus area (such as `official.sheet`, `official.plot`, `official.items`, `official.lore`, `official.journal`, `official.combat`, `official.guide`). Leave unknown plugins visible.
