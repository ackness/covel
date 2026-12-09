### Changed

- **Improved navigation, theming tokens, and responsive layout across the web interface.** Added mobile drawer navigation and compact desktop rail controls, aligned shared button/switch/dialog primitives and theme palette contrast across Paper, Modern, Abyss, and Aurora, and tightened mobile-safe scrolling and narrow-column wrapping in Settings, World Editor, the Debugger, and plugin UI panels.
- **Hardened keyboard accessibility, screen-reader semantics, and form validation.** Added accessible labels, live announcements, keyboard tab navigation, focus management, visible focus rings, `>= 24px` interactive target sizing, and inline field validation across Settings, plugin setup flows, World Editor tabs, the onboarding guide, the Stage reader, appearance controls, notification history, error boundaries, and the Debugger.

### Fixed

- **Fixed overlay stacking, narrow-viewport clipping, and silent editor data loss.** Portaled blocking reload and server-status overlays above open dialogs, clamped floating plugin windows inside the viewport on resize, fixed command-palette and Settings search ordering bugs, prevented silent discard of unapplied World Editor JSON edits and dirty raw settings tabs, and corrected the world-generation timeout hint.
