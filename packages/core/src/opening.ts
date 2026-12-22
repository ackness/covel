/** Preparing the opening turn and validating public playable player characters. */
import type { ParseCreatedFn } from "./deps.js";
import { resolveItem, type Draft } from "./state/index.js";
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
  created: Draft["state"]["created"],
): CharacterItem {
  const res = resolveItem(library, created, raw, {
    lenient: true,
    isVisible: (i) => !i.secret,
    includeCandidates: false,
    expectedType: "character",
  });
  if (!res.ok)
    throw new Error(`Unknown or unavailable player character "${raw}"`);
  const item = library.items.get(res.ref) ?? created.get(res.ref);
  if (!item || item.type !== "character" || item.secret || !item.playable)
    throw new Error(`Character "${raw}" is not a public playable character`);
  return item;
}

export function prepareOpening(
  draft: Draft,
  startRef: string,
  player: OpeningPlayer | undefined,
  parseCreated: ParseCreatedFn,
): PreparedOpening {
  const startItem = draft.library.items.get(startRef);
  if (!startItem) throw new Error(`Start item "${startRef}" is missing`);

  if (player && "character" in player) {
    const ch = resolvePlayableCharacter(
      player.character,
      draft.library,
      draft.state.created,
    );
    return {
      startItem,
      playerLine: `Player character: ${ch.name} (${ch.ref})`,
      actions: [],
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
      (ref) => draft.hasItem(ref),
    );
    if (!created.ok) throw new Error(created.reason);
    draft.push({ type: "create", by: { kind: "setup" }, item: created.item });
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
  created: Draft["state"]["created"],
): PlayerAction[] {
  return actions.map((a) =>
    a.character === undefined
      ? { text: a.text }
      : {
          character: resolvePlayableCharacter(a.character, library, created)
            .ref,
          text: a.text,
        },
  );
}
