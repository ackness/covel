# Narrative and Memory

This page explains how the story is written, how you get suggestions after it, and how a long game remembers what happened earlier. "Storyteller" and "Chat Storyteller" are two ways to tell the story that replace each other, so a game uses only one of them.

| Plugin                                   | In short                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Storyteller (`narrator`)                 | Tells the story like a novel, one scene per turn.                                                                              |
| Chat Storyteller (`chat-mode-narrator`)  | Tells the story mostly through character dialogue, for chat-style play.                                                        |
| Action Suggestions (`guide`)             | After each part of the story, recaps what came before, points out the choice in front of you, and offers actions to pick from. |
| Alternative Replies (`branch-reply`)     | Writes several other versions of the same turn, and you pick one.                                                              |
| Story Memory (`memory`)                  | Remembers the plot, the scene, character relationships and the player character's state.                                       |
| Long-Story Memory (`history-compaction`) | Shortens very old messages into a summary, so a long game stays within the model's length limit.                               |

## Pick a way to tell the story

`narrator` and `chat-mode-narrator` do the same job: they write the next part of the story based on your action. A session has one storytelling plugin, so they cannot be on at the same time. Pick one.

Each plugin saves its own Perspective setting. Future narration uses the setting for the storyteller selected in that save.

|                 | Storyteller (`narrator`)                                      | Chat Storyteller (`chat-mode-narrator`)                                  |
| --------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Reads like      | A 200 to 400 character novel passage                          | A conversation, with characters taking turns to speak                    |
| Good for        | Exploration, investigation, adventure, and other long stories | Romance, everyday life, roleplay, and other play that relies on chatting |
| Matching packs  | Classic Story, Budget                                         | Dialogue                                                                 |
| Works best with | Nothing else                                                  | Stage Scene (`scene-stage`) and Action Suggestions (`guide`)             |

How to choose:

- If you are not sure, use the gameplay pack the world recommends. The world has already chosen one for you.
- If you want to read a story and value description and reasoning, choose "Storyteller".
- If you want characters to talk back and forth with you, and you want to see portraits and a stage, choose "Chat Storyteller".
- If you want to keep model costs down, choose the "Budget" pack. It uses "Storyteller" and has no extra model calls for things like action suggestions.

> [!NOTE]
> Both narrators write `cues.scene` when the location changes and `cues.mood` when the mood changes, following any mood list supplied in context. Unchanged cues are omitted. A character lookup with no match returns a not-found error and the closest names; the model can retry a listed name or leave the fact unknown. A tool's `staged` notice means the change commits at turn end and may still be rejected. The narrator should continue without repeating the notice or calling again for the same change.
>
> Either narrator can run on its own. Stage Scene adds the stage presentation and Action Suggestions adds suggested actions; the story still works without them.

When [Bag](./rpg.md#bag-inventory) is active, both narrators can use `check-bag` to look up carried items. `change-inventory` stages purchases, trades, gifts or consumption before writing prose, with payment first. A refused call means the exchange does not happen. Without Bag, the tools are absent and narration continues as usual.

## Storyteller (`narrator`)

Continues the story from your latest action, describing the scene, how characters react, and the results. It writes one passage per turn, and usually ends on a cliffhanger, a question, or an action that is not finished yet. It writes only story text and does not list options. Action choices are handled by "Action Suggestions".

### What you will see

The story text in the chat area.

### When it is on

It is a core plugin (`kind: core`) and the default way to tell the story. The "Classic Story" and "Budget" gameplay packs both include it.

### What you can change

| Setting     | What it does                                                                                                                                                                                                                                                                           | Default                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Perspective | Who tells the story and how narration refers to your character: the player character in first person (I), second person (you) or third person (the character's name), an omniscient narrator, or a game master (DM) speaking to the players. Dialogue keeps each speaker's own person. | Player character, second person (you) |

A world can set a default for this setting in `pluginSettings`. Your own setting takes priority.

### Notes

The story appears after submission validation, perspective review and durable turn commit. Running, tool and “Revising response” progress stays visible while waiting, without draft text. A perspective rejection can be corrected inside the loop within the review budget, two corrections by default; rejected output is never saved. The omniscient narrator may not call characters "I" or "you"; the game-master perspective skips the person check. Text is instant by default; a UI plugin can opt into whole-segment reveal without delaying the player’s next action.

Possessive apostrophes in dialogue (such as `the guards’ keys`) and ambiguous single quote marks do not themselves request a perspective rewrite. Clear narration outside dialogue is still checked.

The story is written in segments: each one is narration, dialogue or action, and dialogue and action name who it is. The stage uses this to give each paragraph its speaker's name tag. When a name matches no character, the name tag shows that name as written.

### The character you play

The character sheet the Storyteller gives the model is the character **you are currently playing**, and the person check is anchored on it too (the omniscient and game-master perspectives do not centre on the player character). When a session has several player characters (you play more than one), the other player characters are listed with the supporting cast in the character profiles, tagged `[player]`. With one player character nothing changes. When a seat binds two or more characters, a current-character selector appears above the composer, or above free input in stage mode. For how the current character is chosen and switched, see [Seats](../reference/world-model.md#seats).

## Chat Storyteller (`chat-mode-narrator`)

Makes the story feel more like a conversation between characters. Each paragraph shows who is speaking, and the stage's name tags and "Speaking" marker follow the speaker.

### What you will see

The story text in the chat area, split by speaker. Portraits and the stage are shown by "Stage Scene". See [Stage](./stage.md).

### When it is on

Optional. The "Dialogue" gameplay pack includes it.

### What you can change

| Setting        | What it does                                                                           | Default                               |
| -------------- | -------------------------------------------------------------------------------------- | ------------------------------------- |
| Perspective    | Same as "Storyteller".                                                                 | Player character, second person (you) |
| Dialogue ratio | Roughly how much of a reply is character dialogue and inner reactions. Range 30 to 90. | 70                                    |
| Reply length   | Short, medium or long.                                                                 | Medium                                |

A world can preset these settings. For example, "Harukaze Academy: Salt Air, April" (遥风学园：海风与四月) sets the dialogue ratio to 80 and the reply length to short.

### Works with

- It works best with "Stage Scene" to supply the characters on stage, and "Action Suggestions" to supply scene hints. Without them it still tells the story, as plain dialogue narration with no stage.
- It cannot be on at the same time as "Storyteller".

### The character you play

As with "Storyteller": the character sheet and the person check follow the character you are currently playing, and the other player characters are listed in the character profiles, tagged `[player]`. See [Storyteller · The character you play](#the-character-you-play).

## Action Suggestions (`guide`)

Action suggestions retain the complete validated generation result. Retrying final confirmation does not write the suggestions again.

After each part of the story, recaps the relevant earlier events, explains the choice you are facing now, and then gives 3 to 4 short actions you can use right away.

### What you will see

- Classic Story shows a recap, the current choice and action buttons below the story. Expand “Your own action” to draft a different action.
- Dialogue: the actions also appear in the choice bar on the stage.

When you tap an action, it is only filled into the input box at the bottom. It is not sent. You can edit it, or write your own action and send it yourself.

### When it is on

Optional. The "Classic Story" and "Dialogue" gameplay packs include it. "Budget" does not. It adds one model call per turn, using the model of the `plugin` role. See [Connect a model](../start/models.md).

### Works with

It needs a storytelling plugin ("Storyteller" or "Chat Storyteller").

## Alternative Replies (`branch-reply`)

The same turn can be generated again, giving you several different versions. You pick the one you want. The version you pick replaces the original wording of that turn in the rest of the story.

### What you will see

A "Reply candidates" block appears below the story in the chat area. Each candidate is an option. Click it to use it. For the current turn you can also press the number keys. Under each candidate there are two smaller actions, "Draft" and "Send". The block also has "Regenerate", which asks for a new batch of versions.

Regenerating uses the model of the `fast` role. If no model is available, the original text is kept. No versions are made up.

### When it is on

Optional. The "Dialogue" gameplay pack includes it. For other modes, you can select it during preparation.

### Works with

It does not depend on a particular storytelling plugin. You can use it with either "Storyteller" or "Chat Storyteller".

## Story Memory (`memory`)

After each turn, it records the key points of the story automatically, and includes them when the story is written later. In a long game, it helps the model remember clues, promises and relationships between characters.

The player profile follows the source turn’s actor, falling back to the primary seat’s current character. Recall matching excludes only the primary seat’s current character’s name; other player characters’ names remain included.

### What you will see

The "Core Memory" panel on the right lists what is remembered, in blocks. There are four blocks by default: Plot so far, Your relationships, Current scene, and Your character. At the start of a game the panel is empty. It fills in after the first turn ends.

Each block is rewritten in full every turn, so it stores the "current state". Separately, up to 3 new facts can be recorded each turn, and old facts are never edited. When your later input mentions something related, the related old facts are brought back.

### When it is on

It is a core plugin (`kind: core`). The "Classic Story", "Dialogue" and "Budget" gameplay packs all recommend it.

Updating the memory takes one more model call. It runs in the background, so you do not have to wait for it. It uses the model of the `memory` role. See [Connect a model](../start/models.md). If an update fails, the story of that turn is still saved, and the update is tried again on the next turn.

> [!NOTE]
> Memory is summarized by a model. It may miss details that were mentioned only once, or misunderstand them. For state that must be exact, such as attributes and items, check their own panels. Do not rely only on memory.

### What world authors can preset

A world can add memory blocks for clues, relics, countdowns and other topics that suit its genre. The four default blocks remain; see [memory extensions](../reference/plugins.md#prompt-and-memory-extensions) for how definitions merge by `label`. The file is `content/memory.yaml`, with a `memory.blocks@1` record (`key: world`) whose `value` contains `id: world` and a `blocks` list (each item has `label`, `displayName`, and `extractionHint`; `icon` and `maxChars` are optional). Do not add a block for data that another dimension or plugin already records.

"Mistport: Quiet Fog" (雾港：雾静之时) includes such a file. For field details, see [World data reference](../reference/world-data.md).

## Long-Story Memory (`history-compaction`)

When a story gets longer, the early conversation can fill the length the model can read. This plugin condenses the older conversation into summaries in sections, and keeps the most recent turns exactly as they are.

### What you will see

Usually nothing. The original messages are still kept in the save. The model just sees the summary instead. A summary the model stopped before finishing counts as a failure, and a half summary never replaces the original conversation. If compaction fails three times in a row, the app tells you that the story's memory could not be condensed.

### When it is on

It is a core plugin (`kind: core`). No gameplay pack needs to list it. Compaction uses the model of the `fast` role. It has no settings you can change.

> [!NOTE]
> Summaries lose exact wording and small details, and numbers may be turned into rough figures. For details you need to remember exactly, use "Story Memory".

## Next

- Stage, portraits and scenes: [Stage](./stage.md)
- Change the model for a task: [Connect a model](../start/models.md)
- Preset data for a world: [Starting content](../recipes/starting-content.md)
- Back to the overview: [Built-in Plugins and Features](./index.md)

The story interface also provides the host’s [advancement and Stop controls](../start/first-session.md#while-the-story-advances-automatically). The story provider decides whether to request another round. The ensemble composition below can recommend continuation through its selected strategy; the host follows advice from the committed story.

## Ensemble dialogue and character actors

Without an eligible sub-agent target, Storyteller receives no delegation tools. If the tools omit the actor target required by a plan, it also narrates alone and yields to the player.

Chat Storyteller remains playable alone. With optional Character Voice (`character-agent`) and Who Speaks Next (`turn-policy`), a pre-turn function prepares the cast and the story agent delegates each character in plan order, combining accepted speech/actions and connective narration into one story. Parallel plans use one bounded `delegate-batch`; sequential plans retain single `delegate` calls. Successful contributions stay in plan order. Concurrent dispatch does not reduce actor model calls or token costs; director adds another model call. A failed actor loses its contribution. An empty, unavailable or entirely failed plan returns Storyteller-only play and user yield. Scripted tests establish transport and settlement, not real-model prose quality or semantic obedience.

Who Speaks Next offers one service; choose the algorithm in its own Strategy setting. It resolves automatically when it is the only provider. With other providers, choose a service in [Orchestration](./features.md#session-orchestration-settings).

| Strategy | Behaviour                                                                                                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| mention  | Present characters named in current actions or the last segment, in presence order; yields user.                                                                                                              |
| list     | Configured newline-separated names/aliases first, skipping known absent characters, then remaining names in stable order; empty configuration preserves presence order.                                       |
| random   | Samples present characters without replacement, excluding current action actors; previous segment speakers remain eligible.                                                                                   |
| manual   | In Choose actors, enter one exact name/alias per line in actors, at most 32 submitted names in total; deduplicates in submission order, with optional direction in action text.                               |
| director | Borrows the planner's text slot, including browser request bindings, for one structured plan; without a gateway or usable slot, uses mention with a reason; a failed model call yields Storyteller-only play. |

List/random may continue after a host direction or host/spectator/system advance. Ordinary player speech/actions yield user. Manual never replays an earlier selection. Unknown, ambiguous, raw-ID or absent names invalidate the whole batch; narration asks for corrected names and yields. Spectators cannot choose actors. Limits are in [settings](./features.md#session-orchestration-settings).

Actors receive only the selected public profile, bounded witnessed stories and deliberately supplied current observations. Missing history does not license invented conversations. Intent stays out of story, exports and cues. Silence or failure is not departure. The bundled actor has no bag tool; replacement actors retain [staged-operation semantics](../reference/tools.md#sub-agents-delegate).

The shared brief contains only current speech/actions and deliberately established scene narration. It does not replay a previous scene's private exchanges or omniscient narration. Policy selection keeps history; the runner supplies each actor's witnessed history separately. Stage presence informs both the planner's selection and the storyteller's descriptions without being copied into actor briefs.

The existing Storyteller already supports the game-master perspective. In a world file:

```yaml
pluginSettings:
  narrator:
    perspective: dm
```

The player's Perspective setting overrides this world default for subsequent narration while preserving player agency. Storyteller perspective and the human seat's role are independent choices.

## Game Master Panel (`dm-console`)

Choose Game Master Panel from the header's Plugin pages menu to see scene cast, pending interactions, story and input in the full story column; the page has its own input box, so the host shows no second one. Click Read or Stage in the header to leave; Stop and recovery remain available. Right panels stay accessible; page selection is not saved to the session.

Cast shows public scene actors only, with an empty state without a provider. It is not all known characters or actor eligibility. Pending interactions are already public unanswered, non-stale forms, choices and confirmations, without unrevealed plot or hidden event counts. Story omits tools, reasoning and execution detail.

Select an action permitted for the current role: Game masters can use Direct, Narrate and Advance; spectators can only Advance; players retain ordinary modes. Advance takes no text. Changing views preserves drafts, modes, fields and queued choices; refusal does not clear them. Opening the page changes no role, Storyteller perspective or policy.

Game Master and Spectator include the console; Ensemble recommends it. Defaults remain Read and Stage respectively. Ordinary Game Master still uses Storyteller and does not delegate NPCs. To host an ensemble, choose Game master during preparation and select actor/policy providers as needed; a sole policy provider resolves automatically. This package has no runtime, hard dependency or model cost of its own. Actions still use the selected story/auxiliary providers' model calls. Existing sessions can enable it explicitly; pack changes do not retrofit old choices.

When extending these bundled agents, follow the [output submission contract](../reference/plugins.md#agent-output-submission). Function runtimes continue returning their business value directly.
