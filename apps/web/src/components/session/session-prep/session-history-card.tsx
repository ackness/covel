import { History, Loader2, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { SaveNameForm } from "../save-name-form.js";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Card, CardContent } from "@/components/ui/card.js";
import type * as api from "@/services/api.js";
import {
  formatSessionDate,
  orderedSaveHistory,
  forkSourceLabel,
  saveTitle,
  sessionSaveLabel,
  sessionStatusLabel,
  sessionTurnLabel,
} from "@/lib/session-display.js";
import { CollapsibleCardHeader } from "./collapsible-card-header.js";

interface SessionHistoryCardProps {
  sessions: api.SessionRecord[];
  onRename: (id: string, name: string) => Promise<void>;
  status?: "loading" | "success" | "error";
  onRetry?: () => void;
  expanded: boolean;
  onToggle: () => void;
  onResume: (session: api.SessionRecord) => void;
  /** Session id currently being resumed — locks its Resume button. */
  resumingId?: string | null;
  /** Session id being deleted — locks the delete buttons until it settles. */
  deletingId?: string | null;
  onRequestDelete: (session: api.SessionRecord) => void;
}

export function SessionHistoryCard({
  sessions,
  onRename,
  status = "success",
  onRetry,
  expanded,
  onToggle,
  onResume,
  resumingId,
  deletingId,
  onRequestDelete,
}: SessionHistoryCardProps) {
  const { t, i18n } = useTranslation();
  const [editingId, setEditingId] = useState<string>();
  if (sessions.length === 0 && status === "success") return null;

  return (
    <Card className="ui-prep-card">
      <CollapsibleCardHeader
        expanded={expanded}
        onToggle={onToggle}
        contentId="session-history-content"
        level={2}
        summary={
          status === "success"
            ? t("session.historySummary", { count: sessions.length })
            : undefined
        }
      >
        <History className="h-4 w-4 text-(--accent-primary)" aria-hidden />
        {t("session.history", "Saved games")}
        {status === "success" && (
          <Badge
            variant="outline"
            className="ml-0.5 border-(--rule-color) bg-(--surface-inset)/65 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground"
          >
            {sessions.length}
          </Badge>
        )}
      </CollapsibleCardHeader>
      {(expanded || status !== "success") && (
        <CardContent
          id="session-history-content"
          className="space-y-2 px-4 pb-5 pt-1 sm:px-5"
        >
          {status === "loading" && (
            <p role="status" className="text-sm text-muted-foreground">
              {t("common.loading")}
            </p>
          )}
          {status === "error" && (
            <div role="alert" className="space-y-2">
              <p className="text-sm text-destructive">
                {t("session.historyLoadFailed")}
              </p>
              <Button variant="outline" size="sm" onClick={onRetry}>
                {t("common.retry")}
              </Button>
            </div>
          )}
          {orderedSaveHistory(sessions).map(({ session, depth }) => (
            <div
              key={session.id}
              style={{ marginInlineStart: `${Math.min(depth, 4)}rem` }}
              className="flex flex-wrap items-center justify-between gap-2 rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset)/35 px-4 py-3 transition-colors hover:bg-(--surface-inset)/70"
            >
              <div className="flex min-w-0 flex-auto items-center gap-3">
                <div
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    session.status === "active"
                      ? "bg-green-500"
                      : "bg-muted-foreground"
                  }`}
                />
                <div className="min-w-0">
                  <span className="text-sm font-medium wrap-anywhere">
                    {saveTitle(t, session)}
                  </span>
                  {session.forkOrigin && (
                    <p className="text-xs wrap-anywhere text-muted-foreground">
                      {forkSourceLabel(t, session, sessions)}
                    </p>
                  )}
                  <div className="mt-0.5 flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className="text-xs">
                      {sessionStatusLabel(t, session.status)} ·{" "}
                      {sessionTurnLabel(t, session.completedPlayerTurns)}
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      {formatSessionDate(
                        session.createdAt,
                        i18n.resolvedLanguage ?? i18n.language,
                      )}
                    </span>
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  variant="outline"
                  size="sm"
                  className="text-xs"
                  disabled={Boolean(resumingId)}
                  onClick={() => onResume(session)}
                >
                  {resumingId === session.id && (
                    <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" />
                  )}
                  {resumingId === session.id
                    ? t("session.resuming", "Resuming…")
                    : t(
                        session.status === "ended"
                          ? "session.openSave"
                          : "session.resume",
                      )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("session.renameSaveAria", {
                    name: saveTitle(t, session),
                  })}
                  onClick={() => {
                    setEditingId(session.id);
                  }}
                >
                  <Pencil data-icon="inline-start" />
                  {t("session.renameSave")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs text-muted-foreground hover:text-destructive h-8 w-8 p-0"
                  aria-label={t("session.deleteSessionAria", {
                    label: sessionSaveLabel(
                      t,
                      i18n.resolvedLanguage ?? i18n.language,
                      session,
                    ),
                  })}
                  disabled={Boolean(deletingId)}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRequestDelete(session);
                  }}
                >
                  {deletingId === session.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                </Button>
              </div>
              {editingId === session.id && (
                <SaveNameForm
                  initialName={session.saveName}
                  onCancel={() => setEditingId(undefined)}
                  onSave={async (name) => {
                    await onRename(session.id, name);
                    setEditingId(undefined);
                  }}
                />
              )}
            </div>
          ))}
        </CardContent>
      )}
    </Card>
  );
}
