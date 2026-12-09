---
description: >-
  Applies the round the story reports: blows, hit points, and how the fight
  ends.
schedule:
  trigger:
    type: event
    topic: combat.round
io:
  inputs:
    plan:
      from:
        runtime: encounter/tactician
      select: /plan
      required: false
function: {}
---

It records the `combat.round` receipt against the tactician's plan of the same turn, and writes nothing when the receipt does not match it: a `start` with foe ids the world does not have, an attack on a foe that is not standing or with an attribute that is not listed, or a `hit` that is not what the dice give.

1. A `start` opens the fight with those foes (a repeated id is another foe of that kind, numbered).
2. A round resolves the player's attack, then the attack of each foe still standing, in order, unless `end` is `parley`. A foe at 0 hit points is defeated; one a hit leaves at or below its `morale` flees. At 0 hit points the player is downed. The fight ends when no foe stands, when the player is downed, or with `end`.
3. It writes the fight to `plugin_data[encounter][current]` (the Encounter panel), the round's lines to `plugin_data[message]` (key = turnId, bound to the turn's message), and the player's hit points as a `character.upsert` patch of the hit point attribute with the version the tactician read.
