/** Preparing the opening turn and validating public playable player characters. */
import { parseCreated, restrictLibrary } from "./items/index.js";
import type { Draft } from "./state/index.js";
import type { CharacterItem, Item, Library, PlayerAction } from "./types.js";

export type OpeningPlayer =
  | { readonly name: string; readonly text: string }
  | { readonly character: string };

export interface PreparedOpening {
  readonly startItem: Item;
  readonly playerLine?: string;
  readonly actions: readonly PlayerAction[];
}

export function resolvePlayableCharacter(
  raw: string,
  library: Library,
): CharacterItem {
  const pub = restrictLibrary(library, (i) => !i.secret);
  const res = pub.resolve(raw, undefined, ["character"]);
  if (!res.ok)
    throw new Error(`Unknown or unavailable player character "${raw}"`);
  const item = pub.items.get(res.ref)!;
  if (item.type !== "character" || !item.playable)
    throw new Error(`Character "${raw}" is not a playable character`);
  return item;
}

export function prepareOpening(
  draft: Draft,
  startRef: string,
  player: OpeningPlayer | undefined,
): PreparedOpening {
  const startItem = draft.library.items.get(startRef);
  if (!startItem) throw new Error(`Start item "${startRef}" is missing`);

  if (player && "character" in player) {
    const ch = resolvePlayableCharacter(player.character, draft.library);
    draft.push({ type: "player", character: ch.ref });
    return {
      startItem,
      playerLine: `Player character: ${ch.name} (${ch.ref})`,
      actions: [{ character: ch.ref, text: "" }],
    };
  }
  if (player && "name" in player) {
    if (!player.name.trim())
      throw new Error("Player character needs a non-empty name");
    const created = parseCreated(
      {
        type: "character",
        name: player.name,
        text: player.text,
        playable: true,
        secret: false,
      },
      (ref) => draft.library.items.has(ref),
    );
    if (!created.ok) throw new Error(created.reason);
    draft.push({ type: "create", by: { kind: "setup" }, item: created.item });
    draft.push({ type: "player", character: created.item.ref });
    const suffix = player.text ? ` — ${player.text}` : "";
    return {
      startItem,
      playerLine: `Player character: ${created.item.name} (${created.item.ref})${suffix}`,
      actions: [{ character: created.item.ref, text: player.text }],
    };
  }
  return { startItem, actions: [] };
}

export function normalizeActions(
  actions: readonly PlayerAction[],
  library: Library,
  players: readonly string[] = [],
): PlayerAction[] {
  const solo = players.length === 1 ? players[0] : undefined;
  return actions.map((a) => {
    const speech =
      a.speech !== undefined
        ? a.speech
            .filter(
              (s) => typeof s?.words === "string" && s.words.trim().length > 0,
            )
            .map((s) => {
              const words = s.words.trim();
              const to =
                typeof s.to === "string" && s.to.trim().length > 0
                  ? s.to.trim()
                  : undefined;
              return to !== undefined ? { words, to } : { words };
            })
        : undefined;
    const extra = speech !== undefined ? { speech } : {};
    if (a.character !== undefined) {
      return {
        character: resolvePlayableCharacter(a.character, library).ref,
        text: a.text,
        ...extra,
      };
    }
    return solo !== undefined
      ? { character: solo, text: a.text, ...extra }
      : { text: a.text, ...extra };
  });
}
