import { useTranslation } from "react-i18next";
import { resolveI18nText, type I18nText } from "@covel/shared";
import { Badge } from "@/components/ui/badge.js";
import { fmtTime } from "./-debug-helpers.js";
import type { DebugPageData } from "./-debug-page-data.js";
import {
  saveTitle,
  sessionStatusLabel,
  sessionTurnLabel,
} from "@/lib/session-display.js";

export function SessionSidebar({
  sessions,
  worldNames,
  selectedSessionId,
  onSelectSession,
}: {
  sessions: DebugPageData["sessions"];
  worldNames?: Readonly<Record<string, I18nText>>;
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();

  return (
    <div className="h-28 w-full shrink-0 border-b border-(--rule-color) flex flex-col min-h-0 ui-rail sm:h-auto sm:w-56 sm:border-b-0 sm:border-r">
      <div className="px-3 py-2 border-b border-(--rule-color)">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
          {t("debugger.sessions")}
        </h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="p-1.5 space-y-0.5">
          {sessions.length === 0 && (
            <p className="text-xs text-muted-foreground px-2 py-3">
              {t("debugger.noSessions")}
            </p>
          )}
          {sessions.map((session) => {
            const worldText = worldNames?.[session.worldId];
            const worldLabel = worldText
              ? resolveI18nText(worldText, i18n.language)
              : undefined;
            const displayTitle =
              [worldLabel, saveTitle(t, session)].filter(Boolean).join(" · ") ||
              session.worldId;
            return (
              <button
                key={session.id}
                type="button"
                onClick={() => onSelectSession(session.id)}
                aria-current={
                  selectedSessionId === session.id ? "page" : undefined
                }
                className={`w-full rounded-(--radius-control) text-left px-2.5 py-2 text-xs border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
                  selectedSessionId === session.id
                    ? "border-primary/40 bg-primary/5 text-foreground"
                    : "border-transparent hover:border-border hover:bg-muted/20 text-muted-foreground"
                }`}
              >
                <span className="flex items-center gap-1.5 mb-0.5">
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      session.status === "active"
                        ? "bg-emerald-600 dark:bg-emerald-400"
                        : "bg-zinc-500 dark:bg-zinc-400"
                    }`}
                  />
                  <span className="truncate font-medium text-xs text-foreground">
                    {displayTitle}
                  </span>
                </span>
                <span
                  className="mb-1 block truncate pl-3 font-mono text-[11px] text-muted-foreground"
                  title={session.id}
                >
                  {session.id}
                </span>
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="secondary" className="text-xs h-4 px-1">
                    {sessionStatusLabel(t, session.status)} ·{" "}
                    {sessionTurnLabel(t, session.completedPlayerTurns)}
                  </Badge>
                  <span title={session.createdAt}>
                    {fmtTime(session.createdAt, {
                      withMillis: false,
                      alwaysDate: true,
                    })}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
