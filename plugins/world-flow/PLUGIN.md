---
version: 0.0.59
displayName: World Flow
description: >-
  Keeps a world’s authored story tracks moving one visible stage at a time and
  gives the story engine a concise brief for the current stage.
tags:
  - "data:world-data"
author:
  name: Covel Contributors
  url: https://github.com/ackness/covel
license: MIT
provides:
  - world.flow@1
contracts:
  world-flow@1:
    schema: ./schemas/world-flow.schema.json
contributes:
  data:
    flows:
      visibility: public
      readMode: readonly
      schema: ./schemas/flows.schema.json
      description: Authored story tracks and their ordered stages.
      accepts:
        - world.flow@1
      authoring:
        title: Story flows
        summary: Defines the visible stages that organize a world's main line.
        hint: >-
          Write one or more flows. Each stage has a title, a short narrator brief,
          an optional `when` condition, an optional `completeWhen` condition, goals,
          and tags. Stages are ordered and move forward one at a time. Conditions
          may read a world dimension, world time, the logical turn, or reference
          a reusable `world.conditions@1` record via `conditionRef`. Keep plugin
          IDs out of this file; other plugins may consume world-flow signals by
          contract or event.
        example: ./examples/flows.json
        generate: offer
        translatablePaths:
          - title
          - description
          - stages[].title
          - stages[].brief
          - stages[].goals[]
        references:
          - path: stages[].when.**.dimension
            to: world-dimension
            within: [path]
            values: [equals, notEquals, "in[]"]
          - path: stages[].completeWhen.**.dimension
            to: world-dimension
            within: [path]
            values: [equals, notEquals, "in[]"]
          - path: stages[].when.**.conditionRef
            to: world-condition
          - path: stages[].completeWhen.**.conditionRef
            to: world-condition
  datasets:
    progress:
      schema: ./schemas/progress.schema.json
      key: flowId
      ops: [set]
  events:
    - topic: world-flow.stage-entered
      schema: ./schemas/stage-entered.event.json
      description: >-
        Emitted when an authored world flow enters its next ordered stage. The
        payload identifies the flow and stage without naming a consuming plugin.
  ui:
    right:
      - ./ui/world-flow-panel.json
---

# World Flow

World Flow turns authored story tracks into a small, shared progression layer. A
world package supplies `data/flows.yaml`; this plugin evaluates the conditions,
keeps one progress row per flow, and provides the current stage to the narrator
through `story-context@1`. It does not own quests, dimensions, combat, scenes or
inventory. Those plugins remain independent consumers of the world state and
the `world-flow.stage-entered` event.

The context runtime runs before the story. The advance runtime runs during audit,
after ordinary post-turn state updates. A flow never moves backward and never
skips more than one stage in one turn.
