---
description: >-
  Applies what the story reports: a fight's round, a rest or a healing item,
  with hit points and how the fight ends.
schedule:
  trigger:
    type: event
    topic: combat.round
io:
  output:
    contract: combat-settlement@1
  inputs:
    operations:
      from:
        kernel: operations@1
    plan:
      from:
        runtime: encounter/tactician
      select: /plan
      required: false
function: {}
---

It records the `combat.round` receipt against the tactician's plan of the same turn, and writes nothing when the receipt does not match it: a `start` with foe ids the world does not have, an attack on a foe that is not standing or with an attribute that is not listed, a `hit` that is not what the dice give, a healing item the player does not carry, or an action after the player is downed.

1. A `start` opens the fight with those foes (a repeated id is another foe of that kind, numbered) and rolls initiative.
2. A round goes in initiative order: the foes faster than the player attack, the player stands up if prone and takes its action (an attack, or a healing item taken through `inventory.change@1`; when a bag operation of this turn in `operations@1` already removed that item, it is not taken again), then the other standing foes attack unless `end` is `parley`. A failed saving throw against a foe's `onHit` adds its condition. A foe at 0 hit points is defeated; one a hit leaves at or below its `morale` flees. At 0 hit points the player is downed. The fight ends when no foe stands, when the player is downed, or with `end`.
3. With no fight on, `rest` or `use` restores hit points; a rest also writes the hit dice left to `plugin_data[vigor][<character id>]`. A long rest restores all hit points and half the hit dice (at least one), as in the SRD.
4. It writes the fight to `plugin_data[encounter][current]` (the Encounter panel, with the id of the character who fights it), the turn's lines to `plugin_data[message]` (key = turnId, bound to the turn's message), and the player's hit points as a `character.upsert` patch of the hit point attribute with the version the tactician read.
