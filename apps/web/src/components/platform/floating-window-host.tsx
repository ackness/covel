import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Minimize2, Maximize2, X } from "lucide-react";
import { PluginPanel } from "@/components/session/plugin-panel.js";
import { resolveDisplayText } from "@/lib/i18n-text.js";
import { isImeComposing } from "@/lib/ime-composition.js";
import {
  closePluginWindow,
  focusPluginWindow,
  toggleMinimizePluginWindow,
  usePlatformUiState,
  type OpenFloatingWindow,
} from "@/lib/platform-ui-events.js";
import type { UISlotEntry, UISlotSpec } from "@/services/api.js";
import { InstancePluginPanel } from "./instance-panel-host.js";

const VIEWPORT_GUTTER = 12;

/** Esc in a field belongs to the field, not to the window around it. */
function isTextEntry(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
  );
}
const MINIMIZED_HEIGHT = 44;
const FLOATING_Z_BASE = 35;
const FLOATING_Z_MAX = 44;

function clampWindowPosition(
  pos: { x: number; y: number },
  width: number,
  height: number,
  minimized: boolean,
): { x: number; y: number } {
  if (typeof window === "undefined") return pos;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const effectiveWidth = Math.min(width, Math.max(0, vw - VIEWPORT_GUTTER * 2));
  const effectiveHeight = minimized
    ? Math.min(MINIMIZED_HEIGHT, Math.max(0, vh - VIEWPORT_GUTTER * 2))
    : Math.min(height, Math.max(0, vh - VIEWPORT_GUTTER * 2));
  const maxX = Math.max(VIEWPORT_GUTTER, vw - effectiveWidth - VIEWPORT_GUTTER);
  const maxY = Math.max(
    VIEWPORT_GUTTER,
    vh - effectiveHeight - VIEWPORT_GUTTER,
  );
  return {
    x: Math.min(Math.max(VIEWPORT_GUTTER, pos.x), maxX),
    y: Math.min(Math.max(VIEWPORT_GUTTER, pos.y), maxY),
  };
}

function FloatingWindowItem({
  win,
  index,
  zOrder,
  isTop,
  spec,
  scope,
}: {
  readonly win: OpenFloatingWindow;
  readonly index: number;
  readonly zOrder: number;
  readonly isTop: boolean;
  readonly spec: UISlotSpec;
  readonly scope: "instance" | "session";
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;

  const width = Math.min(Math.max(spec.defaultWidth ?? 400, 240), 960);
  const height = Math.min(Math.max(spec.defaultHeight ?? 320, 180), 720);

  const [pos, setPos] = useState(() =>
    clampWindowPosition(
      {
        x: 24 + (index % 4) * 28,
        y: 72 + (index % 4) * 28,
      },
      width,
      height,
      win.minimized,
    ),
  );

  useEffect(() => {
    const clamp = () => {
      setPos((prev) => {
        const next = clampWindowPosition(prev, width, height, win.minimized);
        return next.x === prev.x && next.y === prev.y ? prev : next;
      });
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [width, height, win.minimized]);

  const dragStartRef = useRef<{
    pointerX: number;
    pointerY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const stopDrag = () => {
    dragStartRef.current = null;
  };

  const title =
    resolveDisplayText(spec.label, locale) || spec.id || win.pluginId;

  return (
    <section
      aria-label={title}
      data-testid={`floating-window-${win.key}`}
      tabIndex={-1}
      onMouseDown={() => {
        if (!isTop) focusPluginWindow(win.key);
      }}
      onFocus={() => {
        if (!isTop) focusPluginWindow(win.key);
      }}
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          !isImeComposing(e) &&
          !e.defaultPrevented &&
          !isTextEntry(e.target)
        ) {
          e.stopPropagation();
          closePluginWindow(win.key);
        }
      }}
      style={{
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        width: `${width}px`,
        height: win.minimized ? "auto" : `${height}px`,
        zIndex: zOrder,
        maxWidth: "calc(100vw - 24px)",
        maxHeight: "calc(100dvh - 24px)",
      }}
      className="fixed flex flex-col overflow-hidden rounded-lg border border-border bg-background/95 shadow-xl backdrop-blur-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <header
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          dragStartRef.current = {
            pointerX: e.clientX,
            pointerY: e.clientY,
            origX: pos.x,
            origY: pos.y,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const drag = dragStartRef.current;
          if (!drag) return;
          const dx = e.clientX - drag.pointerX;
          const dy = e.clientY - drag.pointerY;
          setPos(
            clampWindowPosition(
              { x: drag.origX + dx, y: drag.origY + dy },
              width,
              height,
              win.minimized,
            ),
          );
        }}
        onPointerUp={stopDrag}
        onPointerCancel={stopDrag}
        onLostPointerCapture={stopDrag}
        className="flex cursor-move items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 select-none"
      >
        <span className="min-w-0 truncate text-xs font-medium">{title}</span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => toggleMinimizePluginWindow(win.key)}
            aria-label={
              win.minimized
                ? t("platform.windowRestore", "Restore")
                : t("platform.windowMinimize", "Minimize")
            }
            className="inline-flex size-7 min-h-6 min-w-6 items-center justify-center rounded-(--radius-control) text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {win.minimized ? (
              <Maximize2 className="h-3.5 w-3.5" />
            ) : (
              <Minimize2 className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => closePluginWindow(win.key)}
            aria-label={t("common.close", "Close")}
            className="inline-flex size-7 min-h-6 min-w-6 items-center justify-center rounded-(--radius-control) text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>
      <div
        hidden={win.minimized}
        className={
          win.minimized ? "hidden" : "min-h-0 flex-1 overflow-y-auto p-3"
        }
      >
        {scope === "instance" ? (
          <InstancePluginPanel
            pluginId={win.pluginId}
            panelId={spec.id}
            spec={spec}
            fill
          />
        ) : (
          <PluginPanel
            pluginId={win.pluginId}
            panelId={spec.id}
            spec={spec as unknown as Record<string, unknown>}
            fill
          />
        )}
      </div>
    </section>
  );
}

export function FloatingWindowHost({
  scope,
  entries,
  sessionId,
}: {
  readonly scope: "instance" | "session";
  readonly entries: readonly UISlotEntry[];
  readonly sessionId?: string;
}) {
  const { openWindows } = usePlatformUiState();
  const zOrderByKey = useMemo(() => {
    const sorted = [...openWindows].sort((a, b) => a.zIndex - b.zIndex);
    const map = new Map<string, { zOrder: number; isTop: boolean }>();
    sorted.forEach((win, idx) => {
      map.set(win.key, {
        zOrder: Math.min(FLOATING_Z_MAX, FLOATING_Z_BASE + idx),
        isTop: idx === sorted.length - 1,
      });
    });
    return map;
  }, [openWindows]);

  const matched =
    openWindows.length === 0 || entries.length === 0
      ? []
      : openWindows.flatMap((win, index) => {
          const entry = entries.find((item) => item.pluginId === win.pluginId);
          const spec = entry?.specs.find((item) => {
            if (item.id !== win.windowId) return false;
            const specScope =
              item.windowScope === "instance" ? "instance" : "session";
            return specScope === scope;
          });
          return spec ? [{ win, index, spec }] : [];
        });

  const sessionWindowKeysRef = useRef<string[]>([]);
  sessionWindowKeysRef.current =
    scope === "session" ? matched.map(({ win }) => win.key) : [];

  useEffect(() => {
    if (scope !== "session") return;
    return () => {
      for (const key of sessionWindowKeysRef.current) {
        closePluginWindow(key);
      }
    };
  }, [scope, sessionId]);

  if (matched.length === 0) return null;

  return (
    <>
      {matched.map(({ win, index, spec }) => {
        const order = zOrderByKey.get(win.key) ?? {
          zOrder: FLOATING_Z_BASE,
          isTop: true,
        };
        return (
          <FloatingWindowItem
            key={win.key}
            win={win}
            index={index}
            zOrder={order.zOrder}
            isTop={order.isTop}
            spec={spec}
            scope={scope}
          />
        );
      })}
    </>
  );
}
