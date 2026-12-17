### Fixed

- **Settings dialogs keep Escape and keyboard focus in the right place.** Pressing Escape in a confirmation prompt inside Settings now closes only that prompt, closing Settings returns focus to the button that opened it (or to the main menu button on a phone), and deferred dialog unmounts no longer pull focus back when focus has already moved to another dialog or control. See [settings store](../en/reference/settings-store.md).
- **Reading preference suggestions stay scoped to the active pane.** Leaving the reading preferences cancels pending suggestions before they can change the setting, and a later edit no longer makes an earlier successful save look like a failure.
- **Sending an unregistered slash line from a structured composer mode preserves unsent edits.** Only submitting in `say` mode clears the edited-draft guard, so structured fields stay protected from incoming draft restores.
