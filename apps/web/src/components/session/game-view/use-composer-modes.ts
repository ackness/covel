import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { primarySeat, type BaseActionKind } from "@covel/shared";
import { emitToast } from "@/lib/toast-channel.js";
import { sessionCharacters } from "@/lib/session-characters.js";
import type { SessionRecord } from "@/services/api.js";
import { useSession } from "@/stores/session-store.js";
import type { ActionFields } from "@/stores/session-store/composer-actions.js";
import {
  characterSwitcherOf,
  composerSeat,
  deriveComposerModes,
  modeAcceptsInput,
  type CharacterSwitcherModel,
  type ComposerMode,
} from "./composer-modes.js";

type FieldValues = Readonly<Record<string, unknown>>;

export interface ComposerDraft {
  readonly kind?: string;
  readonly fields?: FieldValues;
  readonly drafts?: string;
}

/** What the composer and the stage free input share about modes. */
export interface ComposerModes {
  readonly modes: readonly ComposerMode[];
  readonly mode: ComposerMode;
  readonly selectKind: (kind: string) => void;
  /** Values of the selected mode's fields, by property name. */
  readonly fieldValues: FieldValues;
  readonly setFieldValue: (name: string, value: unknown) => void;
  /** Changes whenever the field inputs must start over from `fieldValues`. */
  readonly fieldsKey: string;
  /**
   * Takes back a stopped submission's mode, fields and the queued selections
   * that rode ahead of it, which go out again with the next submission.
   */
  readonly restore: (restored: ComposerDraft) => void;
  readonly switchDraft?: () => void;
  readonly switcher: CharacterSwitcherModel | null;
  readonly switchCharacter: (characterId: string) => Promise<void>;
  /** Whether a submission with this text can be sent in the selected mode. */
  readonly acceptsInput: (text: string) => boolean;
  /**
   * Send the text in the selected mode, with queued selections ahead of it.
   * Returns false, with the reason shown, when nothing was sent.
   */
  readonly submit: (text: string, drafts?: string) => boolean;
}

/**
 * Mode state for one composer surface. Which kinds the seat may submit comes
 * from the session's action-kind catalogue. Submission waits for that catalogue.
 */
export function useComposerModes({
  session,
  executing,
  onSendMessage,
}: {
  session: SessionRecord;
  executing: boolean;
  onSendMessage: (content: string) => boolean;
}): ComposerModes & {
  readonly ready: boolean;
  readonly editedDraft?: ComposerDraft;
} {
  const { t, i18n } = useTranslation();
  const {
    state: sessionState,
    submitComposerAction,
    switchSeatCharacter,
  } = useSession();
  const catalogue = sessionState.sessionActionKinds ?? null;
  const gameState = sessionState.gameState;
  const seats = session.seats;
  const seat = composerSeat(seats);
  const ready =
    !!catalogue &&
    !!seat &&
    seat.controller === "human" &&
    !!catalogue.seats.find((entry) => entry.seatId === seat.id)?.allowed.length;
  const language = i18n.language;
  const [selected, setSelected] = useState<{
    kind: string;
    values: FieldValues;
    generation: number;
    edited?: boolean;
    /** Selections taken back from a stopped submission, not yet sent again. */
    restoredDrafts?: string;
  }>({ kind: "say", values: {}, generation: 0 });

  const baseLabel = useCallback(
    (kind: BaseActionKind) => t(`session.actionKind.${kind}`),
    [t],
  );
  const modes = useMemo(
    () => deriveComposerModes({ catalogue, seats, language, baseLabel }),
    [catalogue, seats, language, baseLabel],
  );
  // A mode that left the catalogue gives way to the first one, and stays
  // gone if the catalogue comes back.
  const mode = modes.find((m) => m.kind === selected.kind) ?? modes[0]!;
  useEffect(() => {
    setSelected((current) =>
      modes.some((m) => m.kind === current.kind)
        ? current
        : {
            ...current,
            kind: modes[0]!.kind,
            values: {},
            generation: current.generation + 1,
          },
    );
  }, [modes]);
  // A checkbox shows unchecked until it is touched, and unchecked is `false`:
  // the value the form displays is the value that is validated and sent.
  const fieldValues = useMemo<FieldValues>(
    () => ({
      ...Object.fromEntries(
        mode.fields
          .filter((field) => field.control === "checkbox")
          .map((field) => [field.name, false]),
      ),
      ...(mode.kind === selected.kind ? selected.values : {}),
    }),
    [mode, selected.kind, selected.values],
  );

  const selectKind = useCallback((kind: string) => {
    setSelected((current) => ({
      ...current,
      kind,
      edited: true,
      values: {},
      generation: current.generation + 1,
    }));
  }, []);
  const setFieldValue = useCallback((name: string, value: unknown) => {
    setSelected((current) => ({
      ...current,
      edited: true,
      values: { ...current.values, [name]: value },
    }));
  }, []);
  const restore = useCallback(({ kind, fields, drafts }: ComposerDraft) => {
    if (!kind) return;
    setSelected((current) => ({
      kind,
      edited: true,
      values: fields ?? {},
      generation: current.generation + 1,
      ...(drafts ? { restoredDrafts: drafts } : {}),
    }));
  }, []);

  const characters = useMemo(
    () => sessionCharacters(gameState ?? {}),
    [gameState],
  );
  const switcher = useMemo(
    () => (mode.actor ? characterSwitcherOf(seats, characters) : null),
    [mode.actor, seats, characters],
  );
  const switchCharacter = useCallback(
    async (characterId: string) => {
      if (!switcher || executing) return;
      try {
        await switchSeatCharacter(switcher.seatId, characterId);
      } catch (error) {
        emitToast(
          "error",
          t("session.switchCharacterFailed", "Could not switch character"),
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    [executing, switchSeatCharacter, switcher, t],
  );

  const acceptsInput = useCallback(
    (text: string) => ready && modeAcceptsInput(mode, text),
    [mode, ready],
  );

  const submit = useCallback(
    (text: string, queued?: string): boolean => {
      if (
        !ready ||
        !catalogue?.seats
          .find((entry) => entry.seatId === seat?.id)
          ?.allowed.includes(text.startsWith("/") ? "command" : mode.kind)
      ) {
        emitToast("info", t("session.actionsLoading"));
        return false;
      }
      const admitted = (result: boolean) => {
        if (result !== false) return true;
        emitToast(
          "info",
          t("session.reasonSessionBusy", "This game is busy, please retry"),
        );
        return false;
      };
      const drafts =
        [selected.restoredDrafts, queued].filter(Boolean).join("\n") ||
        undefined;
      const joined = [drafts ?? "", text].filter(Boolean).join("\n");
      // Slash lines keep the command path in every mode, and a `say` is the
      // plain text request it always was.
      if (mode.kind === "say" || text.startsWith("/")) {
        if (!joined) return false;
        // The default player's text request names no seat, as it never has.
        // A seat the server cannot default to (a host-only session) rides
        // along, or the line is refused for lack of a player seat.
        const sent =
          seat && seat !== primarySeat(seats)
            ? submitComposerAction({
                kind: joined.startsWith("/") ? "command" : "say",
                text: joined,
                seatId: seat.id,
              })
            : onSendMessage(joined);
        if (!admitted(sent)) return false;
        setSelected(({ restoredDrafts: _sent, ...current }) => ({
          ...current,
          ...(mode.kind === "say" ? { edited: false } : {}),
        }));
        return true;
      }
      // The selected mode needs text it does not have: nothing is sent as
      // another kind, and the queued selections stay for a later submission.
      if (!modeAcceptsInput(mode, text)) return false;
      const missing = mode.fields.filter((field) => {
        if (!field.required) return false;
        const value = fieldValues[field.name];
        return (
          value === undefined ||
          value === null ||
          (typeof value === "string" && !value.trim()) ||
          (typeof value === "number" && !Number.isFinite(value))
        );
      });
      if (missing.length > 0) {
        emitToast(
          "error",
          t("form.requiredMissing", "Please fill in required fields"),
          new Intl.ListFormat(language, {
            style: "narrow",
            type: "unit",
          }).format(missing.map((field) => field.label)),
        );
        return false;
      }
      const fields = mode.fields.flatMap((field) => {
        const value = fieldValues[field.name];
        if (
          value === undefined ||
          value === null ||
          value === "" ||
          (typeof value === "number" && !Number.isFinite(value))
        )
          return [];
        return [[field.name, value] as const];
      });
      const trimmed = text.trim();
      const sent = submitComposerAction(
        {
          kind: mode.kind,
          ...(mode.text !== "none" && trimmed ? { text: trimmed } : {}),
          ...(fields.length > 0
            ? { fields: Object.fromEntries(fields) as ActionFields }
            : {}),
          ...(seat && seat !== primarySeat(seats) ? { seatId: seat.id } : {}),
        },
        drafts ? { drafts } : undefined,
      );
      if (!admitted(sent)) return false;
      setSelected(({ restoredDrafts: _sent, ...current }) => ({
        ...current,
        edited: false,
        values: {},
        generation: current.generation + 1,
      }));
      return true;
    },
    [
      selected.restoredDrafts,
      fieldValues,
      language,
      mode,
      onSendMessage,
      seats,
      submitComposerAction,
      t,
      ready,
      catalogue,
      seat,
    ],
  );

  return useMemo(
    () => ({
      ready,
      modes,
      mode,
      selectKind,
      fieldValues,
      setFieldValue,
      fieldsKey: `${mode.kind}:${selected.generation}`,
      editedDraft: selected.edited
        ? {
            kind: mode.kind,
            fields: selected.values,
            drafts: selected.restoredDrafts,
          }
        : undefined,
      restore,
      switcher,
      switchCharacter,
      acceptsInput,
      submit,
    }),
    [
      ready,
      modes,
      mode,
      selectKind,
      fieldValues,
      setFieldValue,
      selected,
      restore,
      switcher,
      switchCharacter,
      acceptsInput,
      submit,
    ],
  );
}
