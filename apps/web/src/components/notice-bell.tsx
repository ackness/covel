import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Bell, Copy, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  NOTICE_ICONS,
  NOTICE_ICON_CLASS,
  copyText,
} from "@/components/ui/notice-parts.js";
import { useDismissibleMenu } from "@/hooks/use-dismissible-menu.js";
import {
  restoreNotice,
  useNotices,
  type NoticeHistoryItem,
} from "@/lib/notice-center.js";
import { cn } from "@/lib/utils";

type Group = "session" | "all";

const VIEWPORT_GUTTER_PX = 8;
const BELL_GAP_PX = 6;

function timeLabel(at: number, locale: string): string {
  try {
    return new Date(at).toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

/**
 * The bell in the app bar: every card that is still open (including ones the
 * player collapsed) and the recent history of toasts and quiet failures.
 */
export function NoticeBell({ sessionId }: { readonly sessionId?: string }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState<Group>(sessionId ? "session" : "all");
  const { containerRef, triggerRef } = useDismissibleMenu(open, setOpen, true);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);
  useLayoutEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) return;
    const container = containerRef.current;
    const dialog = dialogRef.current;
    if (!container || !dialog) return;

    const viewport = window.visualViewport;
    const updatePosition = () => {
      const anchor = container.getBoundingClientRect();
      const left = (viewport?.offsetLeft ?? 0) + VIEWPORT_GUTTER_PX;
      const top = (viewport?.offsetTop ?? 0) + VIEWPORT_GUTTER_PX;
      const right =
        left + (viewport?.width ?? window.innerWidth) - 2 * VIEWPORT_GUTTER_PX;
      const bottom =
        top + (viewport?.height ?? window.innerHeight) - 2 * VIEWPORT_GUTTER_PX;

      const above = Math.min(anchor.top - BELL_GAP_PX, bottom);
      const below = Math.max(anchor.bottom + BELL_GAP_PX, top);
      const spaceAbove = above - top;
      const spaceBelow = bottom - below;
      const opensAbove = spaceAbove > spaceBelow;
      dialog.style.setProperty(
        "--notice-bell-space",
        `${Math.max(0, spaceAbove, spaceBelow)}px`,
      );
      dialog.style.top = opensAbove ? "auto" : `${below - anchor.top}px`;
      dialog.style.bottom = opensAbove ? `${anchor.bottom - above}px` : "auto";

      dialog.style.maxWidth = `${Math.max(0, right - left)}px`;
      const width = dialog.getBoundingClientRect().width;
      dialog.style.left = `${Math.max(left, Math.min(anchor.right, right) - width) - anchor.left}px`;
    };

    updatePosition();
    if (!wasOpen) {
      (closeButtonRef.current ?? dialogRef.current)?.focus({
        preventScroll: true,
      });
    }
    window.addEventListener("resize", updatePosition);
    viewport?.addEventListener("resize", updatePosition);
    viewport?.addEventListener("scroll", updatePosition);
    return () => {
      window.removeEventListener("resize", updatePosition);
      viewport?.removeEventListener("resize", updatePosition);
      viewport?.removeEventListener("scroll", updatePosition);
    };
  }, [open, containerRef]);

  const cards = useNotices((state) => state.cards);
  const history = useNotices((state) => state.history);
  const unseen = cards.some((card) => card.changed);
  const effective: Group = sessionId ? group : "all";
  const rows = history
    .filter(
      (item) =>
        item.state !== "open" &&
        (effective === "all" || item.scope === sessionId),
    )
    .reverse();

  const openCard = (key: string) => {
    restoreNotice(key);
    setOpen(false);
    window.setTimeout(() => {
      for (const element of document.querySelectorAll<HTMLElement>(
        "[data-notice-key]",
      )) {
        if (element.dataset.noticeKey === key) {
          element.focus();
          break;
        }
      }
    }, 0);
  };

  const groupButton = (value: Group, label: string) => (
    <button
      type="button"
      aria-pressed={effective === value}
      onClick={() => setGroup(value)}
      className={cn(
        "min-h-6 rounded-(--radius-control) px-2.5 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        effective === value
          ? "bg-accent text-accent-foreground"
          : "text-muted-foreground hover:bg-muted/60",
      )}
    >
      {label}
    </button>
  );

  return (
    <div ref={containerRef} className="relative" data-covel-host-controls="">
      <Button
        ref={triggerRef}
        variant="ghost"
        size="icon"
        className="relative h-10 w-10 text-muted-foreground hover:bg-muted/40 hover:text-primary rounded-(--radius-control) lg:h-9 lg:w-9"
        aria-label={
          cards.length > 0
            ? t("notice.bell.openCount", { count: cards.length })
            : t("notice.bell.title")
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Bell className="h-4 w-4" />
        {cards.length > 0 && (
          <span
            data-testid="notice-bell-badge"
            className={cn(
              "absolute right-0.5 top-0.5 flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] leading-4 text-destructive-foreground",
              unseen && "ring-2 ring-primary",
            )}
          >
            {cards.length}
          </span>
        )}
      </Button>
      {open && (
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-label={t("notice.bell.title")}
          className="ui-dialog-shell absolute z-60 flex max-h-[min(32rem,70dvh,var(--notice-bell-space))] w-96 flex-col gap-2 overflow-y-auto p-3 text-sm"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border pb-1.5">
            <span className="text-xs font-medium">
              {t("notice.bell.title")}
            </span>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              aria-label={t("common.close")}
              title={t("common.close")}
              className="inline-flex min-h-6 min-w-6 items-center justify-center rounded-(--radius-control) text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          </div>
          {cards.length > 0 && (
            <section aria-label={t("notice.bell.open")}>
              <h2 className="mb-1 text-xs font-medium text-muted-foreground">
                {t("notice.bell.open")}
              </h2>
              <ul className="flex flex-col gap-1">
                {cards.map(({ notice, collapsed, changed }) => {
                  const Icon = NOTICE_ICONS[notice.tone];
                  return (
                    <li key={notice.key}>
                      <button
                        type="button"
                        onClick={() => openCard(notice.key)}
                        className="flex w-full items-start gap-2 rounded-(--radius-control) px-2 py-1.5 text-left hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Icon
                          aria-hidden="true"
                          className={cn(
                            "mt-0.5 size-4 shrink-0",
                            NOTICE_ICON_CLASS[notice.tone],
                          )}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block wrap-break-word font-medium">
                            {notice.title}
                          </span>
                          {collapsed && (
                            <span className="block text-xs text-muted-foreground">
                              {changed
                                ? t("notice.bell.updated")
                                : t("notice.bell.hidden")}
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          <section aria-label={t("notice.bell.history")}>
            <div className="mb-1 flex items-center justify-between gap-2">
              <h2 className="text-xs font-medium text-muted-foreground">
                {t("notice.bell.history")}
              </h2>
              {sessionId && (
                <div className="flex gap-1">
                  {groupButton("session", t("notice.bell.thisGame"))}
                  {groupButton("all", t("notice.bell.all"))}
                </div>
              )}
            </div>
            {rows.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">
                {t("notice.bell.empty")}
              </p>
            ) : (
              <ul className="flex flex-col gap-1">
                {rows.map((item) => (
                  <HistoryRow
                    key={item.id}
                    item={item}
                    time={timeLabel(item.at, i18n.language)}
                    copyLabel={t("toast.copy", "Copy detail")}
                    resolvedLabel={t("notice.bell.resolved")}
                  />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function HistoryRow({
  item,
  time,
  copyLabel,
  resolvedLabel,
}: {
  readonly item: NoticeHistoryItem;
  readonly time: string;
  readonly copyLabel: string;
  readonly resolvedLabel: string;
}) {
  const Icon = NOTICE_ICONS[item.tone];
  return (
    <li className="flex items-start gap-2 rounded-(--radius-control) px-2 py-1.5">
      <Icon
        aria-hidden="true"
        className={cn("mt-0.5 size-4 shrink-0", NOTICE_ICON_CLASS[item.tone])}
      />
      <div className="min-w-0 flex-1">
        <p className="wrap-break-word">{item.title}</p>
        {item.body && (
          <p className="wrap-break-word text-xs text-muted-foreground">
            {item.body}
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          {time}
          {item.state === "resolved" ? ` · ${resolvedLabel}` : ""}
        </p>
      </div>
      {item.detail && (
        <button
          type="button"
          onClick={() => void copyText(item.detail!)}
          title={copyLabel}
          aria-label={copyLabel}
          className="inline-flex min-h-6 min-w-6 items-center justify-center rounded-(--radius-control) p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Copy aria-hidden="true" className="size-3.5" />
        </button>
      )}
    </li>
  );
}
