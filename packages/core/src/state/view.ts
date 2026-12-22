/** Player-facing game view without secrets or author problems. */
import type { CharacterItem, Json, Library, StateItem } from "../types.js";
import { copyItem, copyJson, type GameState, type StoryTurn } from "./fold.js";
import { allItemsOf, readStateWholeValue } from "./resolve.js";

export interface GameView {
  readonly turn: number;
  readonly values: Readonly<Record<string, Json>>;
  readonly characters: readonly CharacterItem[];
  readonly stories: readonly StoryTurn[];
  readonly choices: readonly string[];
}

export function buildView(library: Library, state: GameState): GameView {
  const all = allItemsOf(library, state.created);
  const publicChars = all.filter(
    (i): i is CharacterItem => i.type === "character" && !i.secret,
  );
  const valueEntries: [string, Json][] = all
    .filter((i): i is StateItem => i.type === "state" && !i.secret)
    .map((st) => [
      st.ref,
      st.each === "character"
        ? Object.fromEntries(
            publicChars.map((ch) => [
              ch.ref,
              copyJson(
                readStateWholeValue(st, state.values, state.eachValues, ch.ref),
              ),
            ]),
          )
        : copyJson(readStateWholeValue(st, state.values, state.eachValues)),
    ]);

  return {
    turn: state.turn,
    values: Object.fromEntries(valueEntries),
    characters: publicChars.map(copyItem),
    stories: state.stories.map((s) => ({
      turn: s.turn,
      actions: s.actions.map((a) => ({ ...a })),
      text: s.text,
      choices: [...s.choices],
    })),
    choices: [...(state.stories.at(-1)?.choices ?? [])],
  };
}
