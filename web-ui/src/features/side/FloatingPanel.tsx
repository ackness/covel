import { GripVertical, Minimize2, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { IconButton } from "@/components/ui/button.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

const MARGIN = 12;
const MIN_W = 280;
const MIN_H = 220;
const MAX_W = 680;
const MAX_H = 760;
const MIN_FLOAT_VH = 160;

type Rect = { x: number; y: number; w: number; h: number };

function viewportBounds() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const availW = Math.max(0, vw - MARGIN * 2);
  const availH = Math.max(0, vh - MARGIN * 2);
  const minW = Math.min(MIN_W, availW);
  const minH = Math.min(MIN_H, availH);
  const maxW = Math.max(minW, Math.min(MAX_W, availW));
  const maxH = Math.max(minH, Math.min(MAX_H, availH));
  return { vw, vh, minW, minH, maxW, maxH };
}

function clampRect(rect: Rect): Rect {
  const { vw, vh, minW, minH, maxW, maxH } = viewportBounds();
  const w = Math.round(Math.max(minW, Math.min(maxW, rect.w)));
  const h = Math.round(Math.max(minH, Math.min(maxH, rect.h)));
  const x = Math.round(Math.max(MARGIN, Math.min(Math.max(MARGIN, vw - w - MARGIN), rect.x)));
  const y = Math.round(Math.max(MARGIN, Math.min(Math.max(MARGIN, vh - h - MARGIN), rect.y)));
  return { x, y, w, h };
}

function defaultRect(dockedWidth = 0): Rect {
  const { vw, vh, minW, minH } = viewportBounds();
  const w = Math.min(360, Math.max(minW, vw - MARGIN * 2));
  const h = Math.min(360, Math.max(minH, vh - 116));
  const rtl = getComputedStyle(document.documentElement).direction === "rtl";
  const offset = dockedWidth > 0 ? dockedWidth + 16 : 24;
  const x = rtl ? MARGIN + offset : vw - w - offset;
  const y = 64;
  return clampRect({ x, y, w, h });
}

function resizeRect(start: Rect, rawW: number, rawH: number, rtl: boolean): Rect {
  if (!rtl) return clampRect({ ...start, w: rawW, h: rawH });
  const { minW, maxW } = viewportBounds();
  const rightEdge = start.x + start.w;
  const rtlMaxW = Math.max(minW, Math.min(maxW, rightEdge - MARGIN));
  const w = Math.round(Math.max(minW, Math.min(rtlMaxW, rawW)));
  return clampRect({ ...start, x: rightEdge - w, w, h: rawH });
}

export type FloatingPanelProps = {
  title: string;
  pluginId: string;
  dockedWidth?: number;
  onDock: () => void;
  children: ReactNode;
};

/**
 * Draggable, resizable detachable floating panel hosting any live side-panel tab.
 * Uses CSS custom properties via CSSOM (`--float-x/y/w/h`) so zero JSX inline styles or `<style>` tags exist (0 CSP issues).
 */
export function FloatingPanel({ title, pluginId, dockedWidth = 0, onDock, children }: FloatingPanelProps) {
  const { t } = useApp();
  const panelRef = useRef<HTMLElement | null>(null);
  const [rect, setRect] = useState<Rect>(() => defaultRect(dockedWidth));
  const [moving, setMoving] = useState(false);
  const [resizing, setResizing] = useState(false);

  const dragRef = useRef<{ startX: number; startY: number; start: Rect } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; start: Rect; rtl: boolean } | null>(null);

  const applyRect = useCallback((next: Rect) => {
    setRect(clampRect(next));
  }, []);

  const resetPosition = useCallback(() => {
    setRect(defaultRect(dockedWidth));
  }, [dockedWidth]);

  /* Apply viewport-clamped geometry via CSSOM variables (100% strict-nonce CSP compliant). */
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    el.style.setProperty("--float-x", `${rect.x}px`);
    el.style.setProperty("--float-y", `${rect.y}px`);
    el.style.setProperty("--float-w", `${rect.w}px`);
    el.style.setProperty("--float-h", `${rect.h}px`);
  }, [rect]);

  useEffect(() => {
    const syncViewport = () => {
      if (window.innerHeight < MIN_FLOAT_VH) {
        onDock();
        return;
      }
      setRect((prev) => clampRect(prev));
    };
    syncViewport();
    window.addEventListener("resize", syncViewport);
    return () => window.removeEventListener("resize", syncViewport);
  }, [onDock]);

  return (
    <section
      ref={panelRef}
      role="region"
      aria-label={`${title} \u00b7 ${t("panel_floating")}`}
      data-slot="floating-panel"
      data-plugin={pluginId}
      data-dragging={moving || resizing ? "true" : undefined}
      className={cn(
        "@container/side fixed left-[var(--float-x)] top-[var(--float-y)] z-[var(--z-overlay)] hidden h-[var(--float-h)] w-[var(--float-w)] min-w-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border bg-popover/96 text-popover-foreground shadow-[var(--shadow-lg)] backdrop-blur-md lg:flex",
        (moving || resizing) && "select-none ring-1 ring-primary/45",
      )}
    >
      {/* Accessible Draggable Titlebar */}
      <header
        data-slot="floating-panel-header"
        className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-secondary/55 px-2.5 py-2"
      >
        <div
          role="group"
          tabIndex={0}
          aria-label={`${title} \u00b7 ${t("panel_floating")}`}
          data-slot="floating-panel-drag"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragRef.current = { startX: e.clientX, startY: e.clientY, start: rect };
            setMoving(true);
          }}
          onPointerMove={(e) => {
            const drag = dragRef.current;
            if (!drag) return;
            applyRect({
              ...drag.start,
              x: drag.start.x + (e.clientX - drag.startX),
              y: drag.start.y + (e.clientY - drag.startY),
            });
          }}
          onPointerUp={(e) => {
            if (!dragRef.current) return;
            const drag = dragRef.current;
            dragRef.current = null;
            setMoving(false);
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            applyRect({
              ...drag.start,
              x: drag.start.x + (e.clientX - drag.startX),
              y: drag.start.y + (e.clientY - drag.startY),
            });
          }}
          onPointerCancel={() => {
            dragRef.current = null;
            setMoving(false);
          }}
          onDoubleClick={resetPosition}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 40 : 16;
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              applyRect({ ...rect, x: rect.x - step });
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              applyRect({ ...rect, x: rect.x + step });
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              applyRect({ ...rect, y: rect.y - step });
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              applyRect({ ...rect, y: rect.y + step });
            } else if (e.key === "Home") {
              e.preventDefault();
              resetPosition();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onDock();
            }
          }}
          className="flex min-w-0 flex-1 cursor-grab items-center gap-1.5 rounded-sm px-1 py-0.5 touch-none active:cursor-grabbing"
        >
          <GripVertical className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-xs font-semibold tracking-tight text-foreground">{title}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <IconButton
            variant="ghost"
            size="icon-sm"
            data-slot="floating-panel-reset"
            aria-label={t("panel_reset_position")}
            onClick={resetPosition}
          >
            <RotateCcw aria-hidden="true" />
          </IconButton>
          <IconButton
            variant="ghost"
            size="icon-sm"
            data-slot="floating-panel-dock"
            aria-label={t("panel_dock")}
            onClick={onDock}
          >
            <Minimize2 aria-hidden="true" />
          </IconButton>
        </div>
      </header>

      <ScrollArea data-slot="floating-panel-body" className="min-h-0 min-w-0 flex-1 overflow-x-hidden px-3.5 py-3">
        <div className="min-w-0 space-y-3">{children}</div>
      </ScrollArea>

      {/* Bottom-end Corner Resize Handle */}
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label={t("panel_floating")}
        aria-valuemin={MIN_W}
        aria-valuemax={MAX_W}
        aria-valuenow={rect.w}
        data-slot="floating-panel-resize"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          const rtl = getComputedStyle(document.documentElement).direction === "rtl";
          resizeRef.current = { startX: e.clientX, startY: e.clientY, start: rect, rtl };
          setResizing(true);
        }}
        onPointerMove={(e) => {
          const rs = resizeRef.current;
          if (!rs) return;
          const dx = rs.rtl ? rs.startX - e.clientX : e.clientX - rs.startX;
          const dy = e.clientY - rs.startY;
          setRect(resizeRect(rs.start, rs.start.w + dx, rs.start.h + dy, rs.rtl));
        }}
        onPointerUp={(e) => {
          if (!resizeRef.current) return;
          const rs = resizeRef.current;
          resizeRef.current = null;
          setResizing(false);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          const dx = rs.rtl ? rs.startX - e.clientX : e.clientX - rs.startX;
          const dy = e.clientY - rs.startY;
          setRect(resizeRect(rs.start, rs.start.w + dx, rs.start.h + dy, rs.rtl));
        }}
        onPointerCancel={() => {
          resizeRef.current = null;
          setResizing(false);
        }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 40 : 16;
          const rtl = getComputedStyle(document.documentElement).direction === "rtl";
          if (e.key === "ArrowRight") {
            e.preventDefault();
            setRect(resizeRect(rect, rect.w + (rtl ? -step : step), rect.h, rtl));
          } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            setRect(resizeRect(rect, rect.w + (rtl ? step : -step), rect.h, rtl));
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setRect(resizeRect(rect, rect.w, rect.h + step, rtl));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setRect(resizeRect(rect, rect.w, rect.h - step, rtl));
          } else if (e.key === "Home") {
            e.preventDefault();
            resetPosition();
          }
        }}
        className="absolute bottom-0 end-0 flex size-5 cursor-nwse-resize touch-none items-end justify-end p-1 text-muted-foreground/70 hover:text-primary rtl:cursor-nesw-resize"
      >
        <span aria-hidden="true" className="block size-2 border-b-2 border-e-2 border-current" />
      </div>
    </section>
  );
}
