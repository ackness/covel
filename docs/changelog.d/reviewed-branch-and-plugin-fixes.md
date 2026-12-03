### Breaking

- **SQLite and PostgreSQL development databases at schema version 9 or earlier must be recreated.** Schema 10 stores the parent execution boundary for each branch. This applies even when no branches were created; see [storage](../en/internals/storage.md#capabilities-and-migrations).

### Fixed

- **Branch history and retries respect the route that was visible at the fork.** Executions appended to an ancestor later no longer enter a child's timeline, and a manual or queued retry cannot use an execution from a different route.

- **A branch switch no longer leaves a partially updated conversation.** The Web client reads the branch summary and view at one epoch, keeps the old conversation on a transient failure, and retries before accepting more input.
- **Reloaded or expired configuration flows no longer complete from late results.** Form submissions, device polling and loopback callbacks preserve the terminal state. Completing a flow refreshes its provider sources once; reading the result does not refresh them again.
- **Plugin removal no longer waits indefinitely for a nested secret operation.** During removal, a callback that holds one key can finish using it; a request for another key fails instead of blocking cleanup.

### Security

- **Removing or upgrading a plugin no longer reveals concealed snapshot exports.** New revisions remember their visibility at publication; snapshots without a marker keep those values for restore but never show them to players.

- **Provider-source connection tests no longer display upstream or plugin error text.** The probe reports the failure kind and HTTP status when available.
- **A completed grant update can no longer be overwritten by an older cache read.** Permission checks keep the newly published decision when concurrent reads finish out of order.
