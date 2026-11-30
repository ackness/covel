### Added

- **Interactive form budgets and number controls.** Registered `FormBudget` in the shared plugin UI catalog and extended `create-form` with optional `description`, `budget` (`total`, `mode`, `label`, `fields` with `base` and `weight`), and per-field `description` and numeric `control` (`input`, `stepper`, `slider`). `tabletop-rules` uses these primitives to show live remaining points, clear base-value rules, attribute descriptions, and budget-aware `−`/`+` steppers during character allocation. Reference: [UI components](../reference/ui-components.md) and [tools](../reference/tools.md#create-form).

### Changed

- **Context-panel tabs default to a vertical rail.** Built-in `book`, `stage`, and `panel` layout presets now default `panelTabs` to `"rail"` (matching `classic`) so sessions with many plugin panels show tabs vertically without horizontal overflow, while preserving `PanelStatus` above tab content on non-classic presets. Custom themes can still set `panelTabs: "bar"`. Reference: [theme packages](../reference/theme-packages.md).

### Fixed

- **Notifications leave the right-side panel clickable.** In desktop sessions, notices appear to the left of the open panel.
