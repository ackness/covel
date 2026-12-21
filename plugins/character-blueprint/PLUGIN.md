---
version: 0.0.40
displayName: Character Profiles
description: >-
  Keeps the world's character profiles, with each character's portrait and
  voice.
tags:
  - "data:world-data"
  - "data:characters"
  - "data:media-assets"
author:
  name: Covel Contributors
  url: https://github.com/ackness/covel
license: MIT
provides:
  - character-blueprint@1
contributes:
  extensions:
    - prompt.segment@1/character-notes
    - point: ui.slot@1
      id: visuals
      slot: character.visual@1
      watch:
        - presence
  data:
    blueprints:
      visibility: public
      readMode: readonly
      schema: ./schemas/blueprints.schema.json
      description: Roleplay notes of the world's characters, by character id.
      accepts:
        - character.blueprints@1
      authoring:
        title: Character profiles
        hint: >-
          Write one record per character keyed by that character's id. The
          character record already gives the character's name, description,
          type and fields: do not repeat them. The narrative reads the notes of
          the characters in the session, except the player's. It plays a
          character from `persona` (`summary`, `traits`, `goals`, `fears`,
          `voice`, `style`), from `rules` (at most three, highest `priority`
          first), from `dialogueExamples` (at most two) and from
          `scenarioDefaults.relationships`, whose targets are `player`, a
          character's id or the id of a dimension entry. `voice` says how the
          character speaks. Narrator-only secrets belong in `character.secrets@1`.
        example: ./examples/blueprint.json
        generate: default
        translatablePaths:
          - persona.summary
          - persona.traits[]
          - persona.goals[]
          - persona.fears[]
          - persona.voice
          - persona.style
          - rules[].text
          - dialogueExamples[].user
          - dialogueExamples[].character
          - scenarioDefaults.opening
          - scenarioDefaults.location
          - scenarioDefaults.schedule.schoolHours
          - scenarioDefaults.schedule.afterSchool
          - scenarioDefaults.relationships[].note
    secrets:
      visibility: hidden
      readMode: readonly
      schema: ./schemas/secrets.schema.json
      description: Narrator-only secrets of the world's characters, by character id.
      accepts:
        - character.secrets@1
      authoring:
        title: Character secrets
        hint: >-
          Write one hidden record per character keyed by that character's id
          with `secrets`: short facts known only to the narrator. They shape how
          the character behaves and are never exposed in public character views.
        translatablePaths:
          - secrets[]
    presence:
      visibility: public
      readMode: seed
      assets:
        kinds: [image]
        refPaths:
          - avatar.assetId
          - sprite.assetId
          - visuals.variants[].sprite.assetId
      schema: ./schemas/presence.schema.json
      description: Importable character media presence records.
      accepts:
        - character.portraits@1
      authoring:
        title: Character portraits list
        hint: >-
          Maps each character to portrait and sprite assets under `assets/`.
        translatablePaths:
          - displayName
          - style
        references:
          - path: characterId
            to: world-character
  ui:
    right:
      - ./ui/character-presence-panel.json
---

Character Profiles holds the roleplay notes, narrator-only secrets, and
portraits of the world's characters. A world supplies public roleplay notes via
`character.blueprints@1` and narrator-only secrets via hidden
`character.secrets@1` records, both keyed by the character's id; `presence`
references portrait and sprite assets under `assets/`. The notes and secrets
are read-only during play. The manual `presence` runtime stores a character's
portrait, sprite, voice, and visual variants, which the `character.visual@1`
slot projects onto the stage: the portrait panel calls it when the player
uploads a replacement portrait. A `prompt.segment@1` provider gives story
runtimes the roleplay notes and hidden secrets of each character in the session
(`<character-notes>`). This root `PLUGIN.md` is metadata only — executable
runtimes live under `runtimes/`.
