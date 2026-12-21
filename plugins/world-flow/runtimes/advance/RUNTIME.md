---
description: >-
  Advances authored world flows after the turn and emits one stage signal per
  flow when a new stage begins.
schedule:
  stage: audit
io:
  inputs:
    worldTime:
      from:
        contract: world-time-evolution@1
      required: false
function: {}
---

Evaluate dimensions and time after the turn's state has settled. Move each flow
at most one stage, persist the player-facing progress row, and emit the stage
event only when the stage changed. Do not move a flow backward or decide a
player's response to the new stage.
