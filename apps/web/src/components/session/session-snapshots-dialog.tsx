import { useCallback, useEffect, useRef, useState } from "react";
import { GitFork, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MAX_SAVE_NAME_LENGTH } from "@covel/shared/session";
import type { CursorPage, PageCursor } from "@covel/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { emitToast } from "@/lib/toast-channel.js";
import {
  forkSourceLabel,
  sessionTurnLabel,
  suggestForkName,
} from "@/lib/session-display.js";
import { ApiError } from "@/services/api/request.js";
import type { SessionRecord, SessionSnapshotItem } from "@/services/api.js";
import { getDataService } from "@/services/data-service.js";

interface SessionSnapshotsDialogProps {
  readonly session: SessionRecord;
  readonly worldSessions: readonly SessionRecord[];
  readonly executing: boolean;
  readonly onClose: () => void;
  readonly onOpenFork: (sessionId: string) => void;
  readonly onViewSaves: () => void;
}

type SnapshotOperation = "load" | "save" | "fork" | "choose";

export function SessionSnapshotsDialog({
  session,
  worldSessions,
  executing,
  onClose,
  onOpenFork,
  onViewSaves,
}: SessionSnapshotsDialogProps) {
  const { t, i18n } = useTranslation();
  const sessionId = session.id;
  const [selected, setSelected] = useState<SessionSnapshotItem>();
  const [draft, setDraft] = useState("");
  const forkInFlight = useRef(false);
  const [page, setPage] = useState<CursorPage<SessionSnapshotItem>>({
    items: [],
    nextCursor: null,
  });
  const [pending, setPending] = useState<SnapshotOperation | null>("load");
  const loadGeneration = useRef(0);
  const [error, setError] = useState<{
    operation: SnapshotOperation;
    cause: unknown;
    cursor?: PageCursor;
  }>();
  const listedSave = worldSessions.find((save) => save.id === sessionId);
  const forkSource =
    listedSave && forkSourceLabel(t, listedSave, worldSessions);
  const writing = pending === "save" || pending === "fork";
  const disabled = executing || pending !== null;
  const format = new Intl.DateTimeFormat(
    i18n.resolvedLanguage ?? i18n.language,
    {
      dateStyle: "medium",
      timeStyle: "medium",
    },
  );

  const load = useCallback(
    async (cursor?: PageCursor) => {
      const generation = ++loadGeneration.current;
      setPending("load");
      setError(undefined);
      try {
        const result = await getDataService().listSessionSnapshots(
          sessionId,
          cursor,
        );
        if (generation !== loadGeneration.current) return;
        const items = [...result.items].reverse();
        setPage((current) => ({
          items: cursor ? [...current.items, ...items] : items,
          nextCursor: result.nextCursor,
        }));
      } catch (cause) {
        if (generation === loadGeneration.current)
          setError({ operation: "load", cause, cursor });
      } finally {
        if (generation === loadGeneration.current) setPending(null);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    void load();
    return () => {
      loadGeneration.current++;
    };
  }, [load]);

  async function saveSnapshot() {
    setPending("save");
    setError(undefined);
    try {
      const snapshot = await getDataService().createSessionSnapshot(sessionId);
      setPage((current) => ({
        ...current,
        items: [snapshot, ...current.items],
      }));
      emitToast("success", t("session.snapshots.saved"));
    } catch (cause) {
      setError({ operation: "save", cause });
    } finally {
      setPending(null);
    }
  }

  async function selectFork(snapshot: SessionSnapshotItem) {
    const generation = loadGeneration.current;
    setPending("choose");
    setError(undefined);
    try {
      const current = await getDataService().listSessions(session.worldId);
      if (generation !== loadGeneration.current) return;
      setDraft(
        suggestForkName(
          t,
          current.find((save) => save.id === sessionId) ?? session,
          current,
        ),
      );
      setSelected(snapshot);
    } catch (cause) {
      if (generation === loadGeneration.current)
        setError({ operation: "choose", cause });
    } finally {
      if (generation === loadGeneration.current) setPending(null);
    }
  }

  async function forkSnapshot(snapshotId: string) {
    if (disabled || forkInFlight.current) return;
    forkInFlight.current = true;
    const generation = loadGeneration.current;
    setPending("fork");
    setError(undefined);
    try {
      const fork = await getDataService().forkSessionFromSnapshot(
        sessionId,
        snapshotId,
        draft,
      );
      emitToast(
        fork.missingMediaCount ? "info" : "success",
        t("session.snapshots.forked"),
        fork.missingMediaCount
          ? t("session.snapshots.missingMedia", {
              total: fork.missingMediaCount,
            })
          : undefined,
      );
      if (generation !== loadGeneration.current) return;
      onClose();
      onOpenFork(fork.sessionId);
    } catch (cause) {
      setError({ operation: "fork", cause });
    } finally {
      forkInFlight.current = false;
      setPending(null);
    }
  }

  function cancelFork() {
    setSelected(undefined);
    setError(undefined);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !forkInFlight.current && !writing) {
          if (selected) cancelFork();
          else onClose();
        }
      }}
    >
      <DialogContent
        data-covel-host-controls=""
        data-testid="session-snapshots-dialog"
        showCloseButton={!writing}
        className="flex max-h-[min(42rem,calc(100dvh-1rem))] flex-col gap-0 overflow-hidden p-0"
      >
        <DialogHeader className="shrink-0 border-b border-border py-4 pl-4 sm:pl-6">
          <DialogTitle>
            {t(
              selected
                ? "session.snapshots.confirmTitle"
                : "session.snapshots.title",
            )}
          </DialogTitle>
          {!selected && forkSource && (
            <p className="text-sm font-medium wrap-anywhere">{forkSource}</p>
          )}
          <DialogDescription>
            {selected
              ? t("session.snapshots.confirmDescription", {
                  turn: sessionTurnLabel(t, selected.completedPlayerTurns),
                })
              : t("session.snapshots.description")}
          </DialogDescription>
        </DialogHeader>
        <div className="ui-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
          {error && (
            <div className="flex flex-col items-start gap-2">
              <p
                role="alert"
                className="text-sm wrap-break-word text-destructive"
              >
                {error.cause instanceof ApiError &&
                error.cause.code === "operator_token_required"
                  ? t("session.snapshots.operatorRequired")
                  : t(`session.snapshots.error.${error.operation}`)}
              </p>
              {error.operation === "load" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void load(error.cursor)}
                >
                  {t("session.snapshots.retry")}
                </Button>
              )}
            </div>
          )}
          {selected && (
            <form
              id="confirm-session-fork"
              onSubmit={(event) => {
                event.preventDefault();
                void forkSnapshot(selected.id);
              }}
            >
              <label className="flex flex-col gap-1 text-sm">
                {t("session.saveName")}
                <input
                  autoFocus
                  className="ui-input-shell px-2 py-1.5"
                  maxLength={MAX_SAVE_NAME_LENGTH}
                  value={draft}
                  disabled={writing}
                  onChange={(event) => setDraft(event.target.value)}
                />
              </label>
            </form>
          )}
          {!selected &&
            page.items.length === 0 &&
            !error &&
            pending !== "load" && (
              <p className="text-sm text-muted-foreground">
                {t("session.snapshots.empty")}
              </p>
            )}
          {!selected && page.items.length > 0 && (
            <ul className="divide-y divide-border">
              {page.items.map((snapshot) => {
                const timestamp = format.format(new Date(snapshot.createdAt));
                const kind = t(`session.snapshots.kind.${snapshot.kind}`);
                const turn = sessionTurnLabel(t, snapshot.completedPlayerTurns);
                return (
                  <li
                    key={snapshot.id}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-2"
                  >
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <strong className="text-sm">{turn}</strong>
                      <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                        <span>{kind}</span>
                        <time dateTime={snapshot.createdAt}>{timestamp}</time>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-auto min-h-9 max-w-36 py-1.5 whitespace-normal"
                      aria-label={t("session.snapshots.forkAria", {
                        timestamp,
                        kind,
                        turn,
                      })}
                      disabled={disabled}
                      onClick={() => void selectFork(snapshot)}
                    >
                      <GitFork data-icon="inline-start" />
                      {t("session.snapshots.fork")}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
          {!selected && page.nextCursor && error?.operation !== "load" && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="self-center"
              disabled={pending !== null}
              onClick={() => void load(page.nextCursor!)}
            >
              {t("session.snapshots.older")}
            </Button>
          )}
          {pending === "load" && (
            <p role="status" className="text-sm text-muted-foreground">
              {t("session.snapshots.loading")}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3 sm:px-6">
          {selected ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={writing}
                onClick={cancelFork}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="submit"
                form="confirm-session-fork"
                disabled={disabled}
              >
                {t("session.snapshots.confirmFork")}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="link"
                size="sm"
                className="mr-auto"
                disabled={writing}
                onClick={onViewSaves}
              >
                {t("session.snapshots.viewSaves")}
              </Button>
              {(executing || writing) && (
                <p
                  role="status"
                  className="mr-auto text-xs text-muted-foreground"
                >
                  {t(
                    writing
                      ? `session.snapshots.pending.${pending}`
                      : "session.snapshots.executing",
                  )}
                </p>
              )}
              <Button
                type="button"
                disabled={disabled}
                onClick={() => void saveSnapshot()}
              >
                <Save data-icon="inline-start" />
                {t("session.snapshots.save")}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
