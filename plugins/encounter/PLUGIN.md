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
contracts:
  combat-settlement@1:
    schema: ./schemas/combat-settlement.schema.json
contributes:
  data:
    foes:
      visibility: public
      readMode: readonly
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
          leaves it at that many hit points or fewer, and `initiative` adds to
          its initiative d20. `onHit` gives its hit a condition (poisoned,
          frightened or prone) unless the player's saving throw with the
          `save` attribute reaches `dc`. D&D-like numbers: a weak foe has 7
          to 11 hit points, AC 12, attack +4 and 1d6+2 damage; a save DC is
          10 to 13.
        example: ./examples/foes.json
        translatablePaths:
          - name
          - description
        references:
          - path: onHit.save
            to: character-attribute
            type: number
    combat:
      visibility: public
      readMode: readonly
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
          adds to armor class, which starts at `armorClass` (10), and to
          initiative unless `initiativeAttribute` names another. `hp` is
          the hit point attribute (default hp), and its `max` the most hit
          points unless `maxHpAttribute` names an attribute that holds each
          character's own maximum. A short rest spends hit dice:
          `hitDice` (2) dice of `hitDie` (1d8) between long rests, each plus
          the modifier of `restAttribute`. Attributes are ability scores
          ((score - 10) / 2 rounded down) unless `rating: value`. The player
          adds `proficiency` (2) to attacks; without an equipped weapon a hit
          does `unarmed` damage (1). `downed` says what happens at 0 hit
          points. Weapons and armor come from equipped items' `effects.damage`
          and `effects.armor`, and healing items from `effects.heal`.
        example: ./examples/rules.json
        translatablePaths:
          - downed
        references:
          - path: attackAttributes[]
            to: character-attribute
            type: number
          - path: armorAttribute
            to: character-attribute
            type: number
          - path: initiativeAttribute
            to: character-attribute
            type: number
          - path: restAttribute
            to: character-attribute
            type: number
          - path: maxHpAttribute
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
        foes of the note's list, `rest` when the player rests somewhere safe,
        or `use` when the player uses a healing item. While a fight is on,
        emit it exactly once every turn before the prose, with `attack` when
        the player attacks (target, attribute, edge, and hit as the note's
        table gives it) or `use` for a healing item instead, and `end` only
        when the player gets away or talk stops the fight. Do not report
        damage, conditions or hit points: the system applies them.
  hooks:
    - PreToolUse
    - PostToolUse
    - ReviewAgentOutput
  ui:
    message:
      - ./runtimes/recorder/ui/round-message.json
    right:
      - ./runtimes/recorder/ui/encounter-panel.json
---

Encounter decides fights with dice instead of the narrative model, D&D style. Before each turn the `tactician` runtime reads the world's foes (`encounter.foes@1`) and rules (`encounter.rules@1`), the fight that is on, the player character's sheet, what it has equipped (`effects.damage` and `effects.armor` of items that `inventory.bag@2` reports) and the healing items it carries (`effects.heal`), and tells the story through `story-context@1`. With no fight on, the note lists the foes the story may start one with and what a short rest, a long rest or each healing item gives. In a fight it rolls the round: the player's attack (two d20 for advantage and disadvantage, and the damage dice), each standing foe's attack and saving throw, and the healing dice, and lists every result, so the story only chooses the player's action, the target, the attribute and any edge.

An attack is a d20 plus the attack bonus (the attribute's modifier plus proficiency for the player, the foe's `attack` for a foe) against armor class; a natural 20 always hits and rolls the damage dice twice, and a natural 1 always misses. The player's damage adds the attribute's modifier, and a hit does at least 1. A fight opens with initiative, a d20 plus the initiative modifier on each side; the foes that beat the player (ties go to the player) attack before the player's action every round, and the others after it. A foe's `onHit` calls for a saving throw, a d20 plus the save attribute's modifier against its `dc`; a failure leaves the player poisoned or frightened (disadvantage on attacks until the fight ends) or prone (the foes' attacks have advantage until the player stands up at its next action). Advantage and disadvantage cancel.

The story sends one `combat.round` receipt; a `PreToolUse` guard sends back a receipt whose `hit` is not what the dice give. The `recorder` resolves it. A round is the faster foes' attacks, the player's action (an attack, or a healing item taken from the bag through `inventory.change@1`), then the other standing foes' attacks. A foe at 0 hit points is defeated and one at or below its `morale` flees. The fight ends when no foe stands, when the player is downed at 0 hit points, or by the receipt's `end` (fled, after the foes' attacks; parley, without the later ones). With no fight on, a rest or a healing item restores hit points: a player at 0 comes to with 1, a short rest spends hit dice until hit points are full, and a long rest restores all hit points and gives back up to half the hit dice (at least one). It keeps the fight in its `encounter` data and the hit dice left in its `vigor` data, writes the player's hit points as a `character.upsert` patch, and shows the turn in the chat and the Encounter panel.
