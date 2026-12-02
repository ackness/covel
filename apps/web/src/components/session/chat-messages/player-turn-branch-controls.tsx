import { useId, useRef, useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, GitBranch } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button.js";
import { isImeComposing } from "@/lib/ime-composition.js";
import type { TurnNodeBranchInfo } from "@/lib/branch-tree.js";
import type { StreamMessage } from "@/stores/session-store/types.js";
import type { SessionActions } from "@/stores/session-store/context.js";

export interface PlayerTurnBranchControlsProps {
  info: TurnNodeBranchInfo;
  message: StreamMessage;
  disabled: boolean;
  onSwitch: SessionActions["switchBranch"];
  onBranch: SessionActions["branchFromNodeWithActions"];
}

export function PlayerTurnBranchControls({
  info,
  message,
  disabled,
  onSwitch,
  onBranch,
}: PlayerTurnBranchControlsProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const editorId = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  const {
    node,
    siblingCount,
    siblingIndex,
    prevTargetNodeId,
    nextTargetNodeId,
    parentNodeId,
  } = info;
  const { inputSummary } = node;
  const actions = inputSummary?.actions ?? message.actions ?? [];
  const original = actions[0];
  const editable =
    inputSummary?.kind === "editable-text" ||
    (!inputSummary &&
      (actions.length === 0 ||
        (actions.length === 1 &&
          !!original?.text &&
          !original.fields &&
          !original.interaction)));
  const route = {
    turn: node.logicalTurn,
    current: siblingIndex + 1,
    total: siblingCount,
  };
  const close = () => {
    setDraft(null);
    editButton.current?.focus();
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft?.trim();
    if (!text || disabled) return;
    if (
      await onBranch(parentNodeId, node.id, [
        {
          kind: original?.kind ?? "say",
          text,
          ...(original?.actorId ? { actorId: original.actorId } : {}),
          ...(original?.seatId ? { seatId: original.seatId } : {}),
          ...(original?.fields ? { fields: original.fields } : {}),
        },
      ])
    )
      close();
  };
  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-1 text-xs text-muted-foreground">
        {siblingCount > 1 && (
          <div
            className="flex items-center gap-1"
            data-testid="turn-route-switcher"
          >
            {(
              [
                [prevTargetNodeId, ChevronLeft, "prevRouteAria"],
                [nextTargetNodeId, ChevronRight, "nextRouteAria"],
              ] as const
            ).map(([target, Icon, key], index) => (
              <span key={key} className="contents">
                {index === 1 && (
                  <span className="tabular-nums" aria-hidden="true">
                    {route.current} / {route.total}
                  </span>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="min-h-6 min-w-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  aria-label={t(`session.branches.${key}`, route)}
                  disabled={disabled || !target}
                  onClick={() => target && void onSwitch(target)}
                >
                  <Icon aria-hidden="true" />
                </Button>
              </span>
            ))}
          </div>
        )}
        <Button
          ref={editButton}
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-6 px-2 text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-fine:opacity-0 group-hover/player:opacity-100 group-focus-within/player:opacity-100"
          disabled={disabled}
          aria-expanded={editable ? draft !== null : undefined}
          aria-label={t(
            editable
              ? "session.branches.editAria"
              : "session.branches.beforeAria",
            route,
          )}
          onClick={() =>
            editable
              ? setDraft(
                  (current) =>
                    current ?? inputSummary?.content ?? message.content,
                )
              : void onSwitch(parentNodeId)
          }
        >
          <GitBranch aria-hidden="true" />
          {t(editable ? "session.branches.edit" : "session.branches.before")}
        </Button>
      </div>
      {draft !== null && (
        <form
          className="w-full max-w-xl space-y-2 rounded-(--radius-control) border border-border bg-background p-3"
          onSubmit={(event) => void submit(event)}
        >
          <label className="sr-only" htmlFor={editorId}>
            {t("session.branches.editAria", route)}
          </label>
          <textarea
            ref={(element) => {
              if (element && document.activeElement === editButton.current)
                element.focus();
            }}
            id={editorId}
            aria-describedby={`${editorId}-hint`}
            className="min-h-24 w-full rounded-(--radius-control) border border-input bg-background p-2 text-sm"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey
              )
                return;
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              } else if (event.key === "Escape" && !disabled) {
                event.preventDefault();
                event.stopPropagation();
                close();
              }
            }}
          />
          <p id={`${editorId}-hint`} className="text-xs text-muted-foreground">
            {t("session.branches.editHint", route)}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              disabled={disabled}
              onClick={close}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              disabled={disabled || !draft.trim()}
            >
              {t("session.branches.submit")}
            </Button>
          </div>
        </form>
      )}
    </>
  );
}
