### Changed

- **Polished the world-select home screen across every appearance preset.** All four world-list layouts (`showcase`, `cards`, `list`, and `covers`) now use landscape artwork framing, theme-matched radii, scrims, and translucent/editorial surfaces (eliminating harsh dark frames in Aurora and harmonizing sepia/indigo scrims in Paper and Abyss), world-specific accent tints, optional `pluginPitch` taglines, container-aware balanced grids, a unified toolbar with filtered counts and one-click search reset, and resume spotlights across every layout.
- **Refined the Stage showcase layout.** Replaced cropped portrait thumbnails with landscape poster cards, added multi-layer protective scrims for both dark and bright world artwork, added onboarding and keyboard arrow navigation, and loaded above-the-fold gallery thumbnails eagerly to prevent blank frames.

### Fixed

- **Classic cover cards now offer Continue for resumable sessions.** `WorldCard` (used by `paper`, `modern`, `abyss`, and `aurora`) previously omitted resume buttons for worlds with active sessions.
