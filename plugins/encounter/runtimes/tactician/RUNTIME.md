---
description: >-
  Rolls this round of the fight before the story, or tells the story which
  foes it can fight.
schedule:
  stage: pre-turn
io:
  storyContext:
    select: /storyContext
    priority: high
function: {}
---

Deterministic and model-free. It reads the world's foes and fight rules, the fight that is on (`plugin_data[encounter][current]`), the acting player character and, from the single provider of `inventory.bag@2`, its equipped items: the weapon with the best mean `effects.damage` and the armor with the best `effects.armor`.

- Without a fight on, the note (`story-context@1`) lists the foes, and says to emit `combat.round` with `start` when the story turns into a fight with them.
- In a fight it rolls the round with `ctx.random` (`lib/rules.js`): two d20 and the damage dice of the player's attack (and a second set for a critical hit), and the d20 and damage of each standing foe. The note gives the result of every attack the story could choose (each standing foe, each attack attribute, with and without advantage or disadvantage), then each foe's attack on the player with the hit points it would leave.

The output's private `plan` holds the round for the recorder of this package, and a copy stays in memory for the `PreToolUse` guard. Without foes and a fight, or without a player character with a hit point attribute, the runtime says nothing.
