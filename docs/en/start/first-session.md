# Your first game session

This page guides you through choosing a world, writing your first action, and checking that you can continue the saved game. When you finish, you will have a game that you can pick up again after restarting the app.

## Before you start

- You have [installed](./install.md) Covel and opened it.
- You have [connected a model](./models.md), and the connection test passed.

## 1. Choose a world

On the world selection screen, pick one of the built-in worlds. To read the background first, open the world details. When you are ready, click "Enter" on the card.

For a first game, these are good choices:

- To read a story: **Mistport: Quiet Fog** (雾港：雾静之时).
- To see portraits and scenes: **Harukaze Academy: Salt Air, April** (遥风学园：海风与四月).
- To use dice, quests, and a bag: **Last Train Under Calder** or **Lantern Barrow: Elegy of Greyreed**.

> [!NOTE]
> The interface language and the language of the world content are two different things. The interface language only decides the buttons and labels. The content language of a game is set when the game is created, and it must be a language version that the world already has.

## 2. Start from the getting-ready screen

After you click "Enter", you reach the getting-ready screen. "Start Game" is at the top, with the choice of who you play as beside it (Player, Game master or Spectator, each with a one-line hint). Below it, a line reads "Using: xxx · Change", which says which AI this game will use, and "Using the recommended settings".

- The world suggests a **mode**, which is a set of plugins that work well together. On your first game, keep the suggestion and click "Start Game".
- To add or remove plugins, edit the world document, or import and export the world state, open "Customize the start". It is folded by default.
- If the page says something is missing, fix it as the page asks. Usually the AI has no key yet; "Change" or "Set up" opens Settings → Models.
- Earlier saves are at the bottom of the page under "Saved games", folded by default.

When you are ready, click "Start Game".

## 3. Finish the opening

Before the story starts, the game may ask you to do a few things:

- **Create a character**: fill in or choose the name, background, and attributes of the main character.
- **Opening choices**: some worlds let you assign attribute points, or choose a starting situation.

These forms come from the plugins, and they differ from world to world. When you finish, the first passage of the story appears.

## 4. Write your action

Type what the main character does in the input box, and then send it. You can also click one of the action suggestions below the story text.

During one turn, you will see these things, in order:

1. The story text appears one character at a time.
2. After the story text is finished, the state keeps updating. Panels such as quests, bag, and affinity change accordingly.
3. "Turn complete" appears. The story and completed task results are saved; background tasks such as story memory may still be running.

> [!TIP]
> Wait for "Turn complete" before you send the next message. The story text being finished does not mean the turn is over. Plugins are still updating the state after it.

To change how the story is displayed, switch between Read and Stage.

## 5. Check that you can continue

Close Covel and open it again, then go back to the same world. The world list offers "Continue your last adventure"; click it to pick up from the last turn. The "Saved games" section at the bottom of the getting-ready screen also lists them.

If previous sessions fail to load, the getting-ready screen shows an error and a Retry button. Click Retry to load your saves again; you can still start a new game.

You have now been through a whole game: choose a world, check the play style, finish the opening, act, save, and continue.

## When a turn does not finish as expected

| What you see                                               | What happened                                                                        | What to do                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| "Stopped; turn not committed"                              | You stopped the generation part way, and this turn was not saved                     | Retry with the same input                                                                                              |
| The story text appeared, but some updates failed           | The story was generated, but the state update of one or more plugins did not succeed | Click "Retry failed tasks". Only the failed items are retried. The story text and the other completed results are kept |
| No story text at all                                       | The model did not respond, or the model does not support tool calls                  | Go back to [connect a model](./models.md) and test again. Or switch to a model that supports tool calls                |
| You cannot click "Start Game" on the getting-ready screen  | Some settings are still missing                                                      | Fill in each missing item as the page indicates                                                                        |

To see what each plugin did in a turn, expand the turn's execution details. The more complete trace is on the Debugger page.

## While the story advances automatically

When a story requests another round, the header shows an “Advancing 2 / 5” chip with the current round and limit (in Stage view it floats at the top left). Select the chip to stop further rounds; previously saved stories remain. You can also send a new line or action, a host action, or a spectator advance: it stops the current automatic advancement before submitting your new input. During an ordinary turn, dialogue still interjects into that turn.

Set “Automatic rounds” to `0` in Orchestration and save to turn it off. “Applies to your next input” means saving a setting does not change the advancement already in progress. See [session settings](../reference/api.md#auto-advance) for the range. Each round can call a model; closing the page or disconnecting does not stop server advancement, so use Stop. Refresh restores current progress without restarting a finished chain.

## Try an ensemble or spectator session

When the world allows it, choose the Ensemble or Spectator mode on the getting-ready screen. Configure both story and plugin [AI roles](./models.md) first:

1. Ensemble can keep the Player role. For a human GM, disable character creation and choose Game master. Choose Spectator for observation. Roles are chosen only when creating a new game.
2. For GM narration, select Game master in the **Storyteller**'s Perspective setting. This changes narration voice rather than your seat role.
3. After starting, open "This game's settings…" from Menu and expand "Advanced" to see "Speaking rules". When only the bundled provider is enabled, it resolves automatically with no provider-selection step. Open its settings to choose mention, list, random, manual, or director. Explicitly choose a service only when several providers are active.
4. Save actor, call, and automatic-round limits independently in Orchestration. Failed drafts remain editable while successful fields stay saved.
5. As host, submit a Direct action naming two present NPCs; list/random can request further beats. With manual strategy, select Choose actors and enter names or aliases in “Actors, one name per line”, then send. Spectators use Advance.
6. Use Stop advancement or fresh input to end the old automatic chain. Earlier committed stories remain. Reload preserves your role and saved limits without replaying old continuation advice.

| What you see                       | What to do                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Missing, ambiguous or stale policy | Storyteller-only play continues; enable a policy plugin or select/clear one in Orchestration                                       |
| Missing or failed actor            | That actor contributes nothing; other segments commit, or if every actor fails, control returns to the player                      |
| Invalid manual names               | Correct exact present names/aliases and resubmit; no partial dispatch occurs                                                       |
| Unavailable director               | Without a gateway it falls back to mention; AI-role/model failure falls back to Storyteller-only play. Check AI roles or switch strategy |

> [!NOTE]
> Mode packs select plugins and a world's default view for a new game. They do not overwrite saved views or choose roles, perspectives, or speaking strategies for you.

## Next steps

- To get more worlds and play styles: [install plugins and world packages](./packages.md)
- To learn where saves are kept and how to back them up: [data, backup, and upgrade](./data-and-upgrade.md)
- To make your own world: [your first world](../worlds/first-world.md)
