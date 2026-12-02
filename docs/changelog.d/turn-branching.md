### Breaking

- **Deleting a turn with descendants now requires confirmation.** API clients must send `cascade: true` and the confirmed `expectedDeletedNodeIds` after checking the deletion scope with the player. A leaf still accepts an empty request body. See [Turn Branches](../en/reference/api.md#turn-branches).
- **Old queued runtime jobs cannot resume on an unknown route.** Let pending jobs finish before upgrading. If an old job still needs to run, trigger its original action again on the intended route; the server does not migrate version 1 execution payloads.

### Added

- **Story Routes (in-session turn branching).** Rewrite a past player turn in a server-saved game to try a different action from the same starting point. The original route stays saved. Switch routes below the player message or from **Menu → Story Routes**, where you can also name a route or confirm deletion of a turn and its continuations. See [Story Routes](../en/start/data-and-upgrade.md#story-routes) and [Turn Branches](../en/reference/api.md#turn-branches).

### Fixed

- **Cross-branch isolation for recovery, background jobs, and snapshot forks.** Switching branches clears recovery prompts from earlier epochs, scopes `executionSteps` to the active branch path and epoch, and blocks retries of background jobs queued on an earlier branch (`409 runtime_job_branch_mismatch`). Manual snapshots record the active branch's turn, and forking a snapshot captured on an inactive branch copies that branch's chat history, model history, and state. See [Turn Branches](../en/reference/api.md#turn-branches).

- Deleting a route preserves its saved snapshots. An interrupted rewrite restores the parent route on restart. Runtime retries and previous-turn failure summaries now use the selected route, not a sibling’s later turn.
