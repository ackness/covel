import {
  currentCharacterOf,
  seatCharacterIds,
  type Seat,
  type SeatCharacter,
  type TurnAction,
} from "@covel/plugin-handlers-utils";
import type { BaseActionKind } from "../types/action.js";

/**
 * The base kinds an interaction answer may have and still render as its text
 * alone: the defaults of choices (`say`) and forms (`act`). An answer declared
 * as a plugin kind is labelled, so both the model and the chat bubble know what
 * it was.
 */
const PLAIN_ANSWER_KINDS: ReadonlySet<string> = new Set<BaseActionKind>([
  "say",
  "act",
]);

/**
 * True for a single player's ordinary input: every action comes from one
 * player seat that binds at most one character, is taken as that character (or
 * as none), and is a plain `say`, a slash command or a `say` / `act`
 * interaction answer. The model renders it as the texts alone, and the chat
 * bubble needs no "who and how" label.
 */
export function isSinglePlayerInput(
  actions: readonly TurnAction[],
  seats: readonly Seat[],
  characters: readonly SeatCharacter[],
): boolean {
  const seatId = actions[0]?.seatId;
  if (seatId === undefined) return true;
  if (actions.some((action) => action.seatId !== seatId)) return false;
  const seat = seats.find((candidate) => candidate.id === seatId);
  if (!seat || seat.role !== "player") return false;
  if (seatCharacterIds(seat, characters, seats).length > 1) return false;
  const current = currentCharacterOf(seat, characters, seats)?.id;
  return actions.every(
    (action) =>
      (action.actorId === undefined || action.actorId === current) &&
      (action.interaction !== undefined
        ? PLAIN_ANSWER_KINDS.has(action.kind)
        : action.kind === "command" ||
          (action.kind === "say" && action.fields === undefined)),
  );
}

export {
  publicInteraction,
  publicInteractionSchema,
  readBlockInteractionRef,
  type PublicInteraction,
} from "./public-interaction.js";
