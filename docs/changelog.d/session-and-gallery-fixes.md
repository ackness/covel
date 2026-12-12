### Fixed

- **Generated images keep their gallery references.** The [image generation helper](../reference/image-generation.md) now returns one final record per image.
- **Going back while opening a fork keeps the current session open.** A late lookup can no longer replace the session you returned to.
- **Stopped actions keep their own fields.** Use [Switch draft](../reference/ui-panels.md) to recover an action without overwriting a new recipient or message.
- **World data sync keeps projected lorebook entries up to date.** A [nullable metadata field](../reference/world-data.md) no longer looks like a player edit on SQL stores.
- **A new turn waits for eligible background work.** Jobs queued during [session admission](../internals/flow.md) can receive the incoming request's model configuration before the server decides to skip them.
