### Added

- **Plugin pages can offer a snapshots button.** A declarative `contributes.ui.view` may embed `SessionSnapshotsButton`, which opens the host's own Snapshots and forks dialog — the same entry as the session menu. The button takes no parameters, fires only on a real click, and every save decision stays inside the dialog, so a plugin can never create or fork a save silently. See [live session view components](../en/reference/ui-components.md#live-session-view-components).
