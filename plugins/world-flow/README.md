# World Flow

`world-flow` is a generic content-orchestration plugin for bundled and community
worlds. It gives authors a declarative way to describe a main-line progression
without putting plugin IDs or runtime instructions in the world lore.

- `data/flows.yaml` contains ordered tracks and stage conditions.
- `world-flow/context` gives the active stage to the story through
  `story-context@1`.
- `world-flow/advance` persists stage progress after each turn and emits
  `world-flow.stage-entered` when a new stage begins.
- `progress` is the plugin's player-facing state used by the Story Flow panel.

Stages are deliberately small. A stage is a narrative focus, not a replacement
for quests, dimensions or plugin-owned state. A world can use those systems for
the details and use World Flow to keep the player's current direction coherent.

Validation is covered by the world package validator and the plugin's unit tests.
