### Changed

- **Personal quests are written after the story.** A promise or choice can lead to a quest in the next story. Plugins can use [`when` on an `after` runtime](../../packages/core/SPEC.md#when-a-runtime-runs-at) to skip work on quiet turns, and see how many steps of a quest are [`left`](../../packages/core/SPEC.md#function-runtimes-function).
