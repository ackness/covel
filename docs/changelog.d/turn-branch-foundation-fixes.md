### Fixed

- **Turn branch groundwork.** Rebuilding state from persisted branch nodes now keeps their messages and applies state deletions correctly. Browser checkpoints no longer carry references to branch nodes they do not contain, and media cleanup protects files still used by a branch.
