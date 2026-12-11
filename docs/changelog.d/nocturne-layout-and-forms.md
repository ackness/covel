### Changed

- **Nocturne no longer looks like Stage with new colours.** It now navigates from a left icon rail, lists worlds as cards, and shows the scene art as a framed chapter banner over its drifting night light instead of a full-bleed backdrop. Inline forms (such as character creation) get a lit glass card, violet-tinted fields and a gradient submit button; in Stage they become a dark glass plate with a lamp-light submit button instead of near-black fields and a white button. Layout options: [theme packages](../reference/theme-packages.md).

### Added

- **Themes can style inline forms.** The hooks `.ui-form`, `.ui-form-header` and `.ui-form-submit` mark a plugin form's frame, title bar and submit button, and stepper buttons now carry `.ui-input-shell` like the fields. See [theme packages](../reference/theme-packages.md).

### Fixed

- **The title bar of inline forms no longer collapses into a dark strip.** It carried a divider class that set its height to zero, so in every theme the title overlapped a narrow band at the top of the form. A list footer had the same fault.
