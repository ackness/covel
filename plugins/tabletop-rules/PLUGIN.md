---
version: 0.1.0
displayName: Ability Checks
description: >-
  Lets you spend starting points on your hero's abilities, then rolls dice for
  ability checks and keeps the results.
author:
  name: Covel Contributors
  url: https://github.com/ackness/covel
license: MIT
contracts:
  tabletop-check@1:
    schema: ./schemas/tabletop-check.schema.json
contributes:
  ui:
    right:
      - ./runtimes/check/ui/check-panel.json
  data:
    system:
      visibility: public
      readMode: readonly
      schema: ./schemas/check-system.schema.json
      description: >-
        How checks are rolled and read in this world. The ability check panel
        uses the same system as Dice Check.
      accepts:
        - check.system@1
      authoring:
        title: Check system
        summary: Chooses the dice and the rules every check of this world uses.
        hint: >-
          The same file Dice Check reads: one object with `id: system`, a
          `resolution` (`total`, `under` or `pool`) and its fields. See
          Dice Check's hint for the fields.
        example: ./examples/check-system.json
    rules:
      visibility: public
      readMode: readonly
      schema: ./schemas/rules.schema.json
      description: How many starting points a player spends on abilities, and which ones.
      accepts:
        - tabletop-rules.rules.initial@1
      authoring:
        title: Starting ability points
        hint: >-
          Write one object with `id: creation`, a point `budget` and the
          `attributes` the player may raise, and optionally a `costs` table
          (entry i is the total cost of base + i, as in D&D point buy). Each attribute `id` must be a
          bounded integer attribute with `category: abilities` in the world's
          `characterSchema`. `base` is the starting value and `max` the cap.
          `label` is a plain string; supply other languages as a locale variant
          of this file.
        example: ./examples/rules.json
        translatablePaths:
          - attributes[].label
        references:
          - path: attributes[].id
            to: character-attribute
            type: number
            within: [base, max]
  forms:
    - point-buy
---

Optional deterministic tabletop rules, using the public third-party plugin API. The ability check panel rolls and resolves by the world's check system (`check.system@1`) through `@covel/plugin-handlers-utils/dice`, the same rules as Dice Check; without one it rolls 1d20 plus a modifier scaled to 0..10 against DC 8/12/16/20. A system with `edge` adds an advantage/disadvantage choice to the form.
