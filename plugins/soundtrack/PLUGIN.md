---
version: 0.0.8
displayName: Soundtrack
description: >-
  Plays the world's background music and switches tracks as the scene and mood
  of the story change.
author:
  name: Covel Contributors
  url: https://github.com/ackness/covel
license: MIT
contributes:
  extensions:
    - prompt.segment@1/music-moods
    - point: ui.slot@1
      id: music
      slot: stage.music@1
      watch:
        - state
        - tracks
      preview:
        - music.cue
        - scene.set
  events:
    - topic: music.cue
      schema: ./schemas/music-cue.event.json
      description: >-
        Emit only when the prompt lists music moods for this world. Emit when
        the mood of the story clearly changes to one of the listed moods, with
        that mood written exactly as listed. Emit at most once per turn. Do
        not emit while the mood stays the same. The mood `silence` stops the
        music.
  data:
    tracks:
      visibility: public
      readMode: readonly
      assets:
        kinds: [audio]
        refPaths:
          - tracks[].media.assetId
        maxBytes: 15728640
      schema: ./schemas/tracks.schema.json
      description: Track list imported from world packages.
      accepts:
        - stage.music-tracks@1
      authoring:
        title: Track list
        hint: >-
          One record that names each track, its audio asset reference under
          `assets/`, and when it plays: in which scenes, for which moods, or as
          the theme of the world. The moods are your own words; `moods` at the
          top says when each applies.
        example: ./examples/tracks.json
        translatablePaths:
          - tracks[].title
          - tracks[].scenes[]
          - moods[].when
---

Soundtrack chooses background music from the tracks a world ships. Its post-turn `story-cues` runtime reads the optional `narrative-engine@2` story input and records `cues.scene` and known `cues.mood` values. It does not activate a narrator. The `scene` and `cue` event runtimes still accept `scene.set` and `music.cue` as overrides. The choice goes to `stage.music@1`; the app plays it. Executable runtimes live under `runtimes/`.
