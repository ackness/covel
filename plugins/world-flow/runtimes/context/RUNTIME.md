---
description: >-
  Gives the story the current stage of every authored world flow.
schedule:
  stage: pre-turn
io:
  inputs:
    worldTime:
      from:
        contract: world-time-context@1
      required: false
  output:
    contract: world-flow@1
    schema: contract:world-flow@1
  storyContext:
    select: /storyContext
    priority: high
    order: 30
function: {}
---

Reads the authored flow definitions and the committed progress rows. Give the
story a short, concrete brief for each active flow. Do not invent a stage when a
condition is not met.
