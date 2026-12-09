---
version: 0.1.0
displayName: Encounter
description: >-
  Fights decided by dice, D&D style: attack rolls against armor class,
  damage, hit points, and foes that fall or flee.
author:
  name: Covel Contributors
  url: https://github.com/ackness/covel
license: MIT
contributes:
  data:
    foes:
      schema: ./schemas/foe.schema.json
      description: The foes the story can start a fight with.
      accepts:
        - encounter.foes@1
      authoring:
        title: Foes
        summary: Lets the story start fights that dice decide.
        hint: >-
          List a few foes. Each has an `id` the story names it by, a `name`,
          a short `description`, hit points `hp`, an `armorClass` (AC), an
          `attack` bonus added to its d20 and the `damage` of a hit (dice
          such as 1d6+2, or a number). `morale` makes it flee once a hit
          leaves it at that many hit points or fewer. D&D-like numbers: a weak
          foe has 7 to 11 hit points, AC 12, attack +4 and 1d6+2 damage.
        example: ./examples/foes.json
        source:
          path: data/foes.yaml
    combat:
      schema: ./schemas/rules.schema.json
      description: How fights work in this world.
      accepts:
        - encounter.rules@1
      authoring:
        title: Fight rules
        summary: Says which attributes fight and what happens at 0 hit points.
        hint: >-
          Write one object with `id: rules`. `attackAttributes` lists the
          attribute ids an attack may use and `armorAttribute` the one that
          adds to armor class, which starts at `armorClass` (10). `hp` is
          the hit point attribute (default hp). Attributes are ability scores
          ((score - 10) / 2 rounded down) unless `rating: value`. The player
          adds `proficiency` (2) to attacks; without an equipped weapon a hit
          does `unarmed` damage (1). `downed` says what happens at 0 hit
          points. Weapons and armor come from equipped items' `effects.damage`
          and `effects.armor`.
        example: ./examples/rules.json
        source:
          path: data/encounter.yaml
        references:
          - path: attackAttributes[]
            to: character-attribute
            type: number
          - path: armorAttribute
            to: character-attribute
            type: number
          - path: hp
            to: character-attribute
            type: number
  events:
    - topic: combat.round
      schema: ./schemas/combat-round.event.json
      description: >-
        Emission condition: only as the turn's fight note says. With no fight
        on, emit it once with `start` when the story turns into a fight with
        foes of the note's list. While a fight is on, emit it exactly once
        every turn before the prose, with `attack` when the player attacks
        (target, attribute, edge, and hit as the note's table gives it) and
        `end` only when the player gets away or talk stops the fight. Do not
        report damage or hit points: the system applies them.
  hooks:
    - PreToolUse
  ui:
    message:
      - ./runtimes/recorder/ui/round-message.json
    right:
      - ./runtimes/recorder/ui/encounter-panel.json
---

Encounter decides fights with dice instead of the narrative model, D&D style. Before each turn the `tactician` runtime reads the world's foes (`encounter.foes@1`) and rules (`encounter.rules@1`), the fight that is on, the player character's sheet and what it has equipped (`effects.damage` and `effects.armor` of items that `inventory.bag@2` reports), and tells the story through `story-context@1`. With no fight on, the note lists the foes the story may start one with. In a fight it rolls the round: the player's attack (two d20 for advantage and disadvantage, and the damage dice) and each standing foe's attack, and lists every result, so the story only chooses the target, the attribute and any edge.

An attack is a d20 plus the attack bonus (the attribute's modifier plus proficiency for the player, the foe's `attack` for a foe) against armor class; a natural 20 always hits and rolls the damage dice twice, and a natural 1 always misses. The player's damage adds the attribute's modifier, and a hit does at least 1. The story sends one `combat.round` receipt; a `PreToolUse` guard sends back a receipt whose `hit` is not what the dice give. The `recorder` resolves the round: the player's attack, then each foe still standing attacks the player. A foe at 0 hit points is defeated and one at or below its `morale` flees. The fight ends when no foe stands, when the player is downed at 0 hit points, or by the receipt's `end` (fled, after the foes' attacks; parley, without them). It keeps the fight in its `encounter` data, writes the player's hit points as a `character.upsert` patch, and shows the round in the chat and the Encounter panel.
