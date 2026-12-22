/** Player-facing game view without secrets or author problems. */
import { extendLibrary, restrictLibrary } from "../items/index.js";
import type { CharacterItem, Json, Library, StateItem } from "../types.js";
import {
  copyItem,
  copyJson,
  readStateValue,
  type GameState,
  type StoryTurn,
} from "./fold.js";

export interface GameView {
  readonly turn: number;
  readonly values: Readonly<Record<string, Json>>;
  readonly characters: readonly CharacterItem[];
  readonly stories: readonly StoryTurn[];
  readonly choices: readonly string[];
}

export function buildView(library: Library, state: GameState): GameView {
  const full =
    state.created.size > 0
      ? extendLibrary(library, [...state.created.values()])
      : library;
  const pub = restrictLibrary(full, (i) => !i.secret);
  const items = [...pub.items.values()];
  const chars = items.filter((i): i is CharacterItem => i.type === "character");

  const values = Object.fromEntries(
    items
      .filter((i): i is StateItem => i.type === "state")
      .map((st): [string, Json] => [
        st.ref,
        st.each === "character"
          ? Object.fromEntries(
              chars.map((c) => [
                c.ref,
                copyJson(readStateValue(st, state, c.ref)),
              ]),
            )
          : copyJson(readStateValue(st, state)),
      ]),
  );

  return {
    turn: state.turn,
    values,
    characters: chars.map(copyItem),
    stories: state.stories.map((s) => ({
      turn: s.turn,
      actions: s.actions.map((a) => ({ ...a })),
      text: s.text,
      choices: [...s.choices],
    })),
    choices: [...(state.stories.at(-1)?.choices ?? [])],
  };
}
