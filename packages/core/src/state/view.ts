/** Player-facing game view without secrets or author problems. */
import { restrictLibrary } from "../items/index.js";
import {
  PLAYER,
  type CharacterItem,
  type Item,
  type Json,
  type Library,
  type PlaceItem,
  type StateItem,
  type ThingItem,
} from "../types.js";
import {
  copyItem,
  copyJson,
  readStateValue,
  type Ending,
  type GameState,
  type Notice,
  type StoryTurn,
} from "./fold.js";
import { heldBy, libraryInPlay, placeOf } from "./things.js";

export interface HeldThing {
  readonly thing: ThingItem;
  readonly count: number;
}

export interface GameView {
  readonly turn: number;
  readonly values: Readonly<Record<string, Json>>;
  readonly characters: readonly CharacterItem[];
  readonly place?: PlaceItem;
  readonly things: readonly HeldThing[];
  readonly revealed: readonly Item[];
  readonly ending?: Ending;
  readonly notices: readonly Notice[];
  readonly stories: readonly StoryTurn[];
  readonly choices: readonly string[];
}

export function buildView(library: Library, state: GameState): GameView {
  const full = libraryInPlay(library, state);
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

  // Resolve the true place first so a secret place never falls back to a public one.
  const truePlace = placeOf(PLAYER, full, state);
  const placeItem = truePlace ? pub.items.get(truePlace) : undefined;
  const place = placeItem?.type === "place" ? copyItem(placeItem) : undefined;

  const things = heldBy(PLAYER, full, state)
    .filter(({ thing }) => pub.items.has(thing.ref))
    .map(({ thing, count }) => ({
      thing: copyItem(pub.items.get(thing.ref) as ThingItem),
      count,
    }));

  const revealed = state.revealed
    .map((ref) => pub.items.get(ref))
    .filter((i): i is Item => i !== undefined)
    .map(copyItem);

  return {
    turn: state.turn,
    values,
    characters: chars.map(copyItem),
    ...(place ? { place } : {}),
    things,
    revealed,
    ...(state.ending ? { ending: { ...state.ending } } : {}),
    notices: state.notices.map((n) => ({ turn: n.turn, text: n.text })),
    stories: state.stories.map((s) => ({
      turn: s.turn,
      actions: s.actions.map((a) => ({ ...a })),
      text: s.text,
      choices: [...s.choices],
    })),
    choices: [...(state.stories.at(-1)?.choices ?? [])],
  };
}
