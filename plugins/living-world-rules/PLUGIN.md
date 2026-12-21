---
version: 0.0.40
displayName: World Rules
description: >-
  Shows the lasting rules of the world, such as taboos and customs, and keeps
  the story following them.
tags:
  - "data:world-data"
  - "data:lorebook"
author:
  name: Covel Contributors
  url: https://github.com/ackness/covel
license: MIT
provides:
  - living-world-rules@1
  - world-info@1
contributes:
  data:
    rules:
      visibility: public
      readMode: readonly
      lorebook: true
      schema: ./schemas/rules.schema.json
      description: Lasting rules of the world, such as taboos and customs.
      accepts:
        - world.rules@1
      authoring:
        title: World rules
        hint: >-
          Write one rule for each fact the narrative must never contradict. Each
          rule needs `schemaVersion: 1`, an `id` and `content`. `kind` is
          `constant`, `triggered` or `evolving`; `category` is `character`,
          `scene`, `relationship`, `world` or `style`. State the rule and its
          consequence in plain sentences. Do not restate values that a dimension
          already tracks.
        example: ./examples/rules.json
        translatablePaths:
          - title
          - content
          - keys[]
  ui:
    right:
      - ./ui/living-world-rules-panel.json
---

# Living World Rules

The lasting rules of a world. A world package supplies them through its
`world.rules@1` content records (with `lorebook: true`, so each rule also
becomes a lorebook entry that the narrative reads), and the right panel shows
them read-only. The package has no runtime: rules are authored in the world
package, not edited during play.
