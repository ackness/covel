---
description: >-
  Rolls this round of the fight before the story, or tells the story which
  foes it can fight and what a rest or a healing item gives.
schedule:
  stage: pre-turn
io:
  storyContext:
    select: /storyContext
    priority: high
function: {}
---

Deterministic and model-free. It reads the world's foes and fight rules, the fight that is on (`plugin_data[encounter][current]`), the hit dice left (`plugin_data[vigor][<character id>]`), the acting player character and, from the single provider of `inventory.bag@2`, what it carries: the equipped weapon with the best mean `effects.damage`, the equipped armor with the best `effects.armor`, and every item with `effects.heal`.

- Without a fight on, it rolls the initiative d20 of a fight the story may start, the hit dice of a short rest and each healing item's dice. The note (`story-context@1`) lists the foes, says to emit `combat.round` with `start` when the story turns into a fight with them, and gives what each rest and healing item would leave the player with. A player at 0 hit points cannot start a fight.
- In a fight it rolls the round with `ctx.random` (`lib/rules.js`): two d20 and the damage dice of the player's attack (and a second set for a critical hit), two d20, the damage and a saving throw d20 for each standing foe, and the healing dice. The note gives the initiative order, the attacks of the foes faster than the player, the result of every attack the story could choose (each standing foe, each attack attribute, with and without advantage or disadvantage, with the player's conditions counted), each healing item, then the other foes' attacks with the hit points and conditions they would leave.

The output's private `plan` holds the turn for the recorder of this package, and a copy stays in memory for the `PreToolUse` guard. Without foes and a fight, or without a player character with a hit point attribute, the runtime says nothing.
