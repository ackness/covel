import { RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

const LIGHTBOX_EVENT = "covel:lightbox";
const MIN_ZOOM = 50;
const MAX_ZOOM = 400;
const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z)));

export type LightboxMedia = { src: string; alt?: string };

/** Opens the active MediaLightbox for any ready image URL without prop-drilling across panels. */
export function openMediaLightbox(src: string, alt = ""): void {
  if (src) window.dispatchEvent(new CustomEvent<LightboxMedia>(LIGHTBOX_EVENT, { detail: { src, alt } }));
}

/** Opens the lightbox from the ready `<img>` inside a clickable trigger (no-op for pending/failed placeholders). */
export function openLightboxFromElement(el: HTMLElement, fallbackAlt = ""): void {
  const img = el.querySelector("img");
  const src = img?.getAttribute("src") || img?.currentSrc || "";
  if (src) openMediaLightbox(src, img?.alt || fallbackAlt);
}

/** Reusable Radix Dialog image lightbox with smooth wheel zoom, drag panning, double-click fit/200%, and keyboard controls. */
export function MediaLightbox({ media, onClose }: { media: LightboxMedia | null; onClose: () => void }) {
  const { t } = useApp();
  const [zoom, setZoom] = useState(100);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const [imgEl, setImgEl] = useState<HTMLImageElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; px: number; py: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);

  const reset = useCallback(() => (setZoom(100), setPan({ x: 0, y: 0 })), []);
  const stepZoom = useCallback((delta: number) => setZoom((prev) => {
    const next = clampZoom(prev + delta);
    if (next <= 100) setPan({ x: 0, y: 0 });
    return next;
  }), []);
  useEffect(() => reset(), [media?.src, reset]);
  useLayoutEffect(() => {
    if (!imgEl) return;
    imgEl.style.setProperty("--lb-scale", String(zoom / 100));
    imgEl.style.setProperty("--lb-tx", `${pan.x}px`);
    imgEl.style.setProperty("--lb-ty", `${pan.y}px`);
  }, [imgEl, zoom, pan, media?.src]);
  useEffect(() => {
    if (!stageEl || !media) return;
    const onWheel = (e: WheelEvent) => (e.preventDefault(), stepZoom(e.deltaY < 0 ? 25 : -25));
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", onWheel);
  }, [stageEl, media, stepZoom]);

  useEffect(() => {
    if (!media) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "+" || e.key === "=") (e.preventDefault(), stepZoom(50));
      else if (e.key === "-" || e.key === "_") (e.preventDefault(), stepZoom(-50));
      else if (e.key === "0") (e.preventDefault(), reset());
      else if (zoom > 100 && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
        const d = 48;
        setPan((p) => ({
          x: Math.max(-600, Math.min(600, p.x + (e.key === "ArrowLeft" ? d : e.key === "ArrowRight" ? -d : 0))),
          y: Math.max(-600, Math.min(600, p.y + (e.key === "ArrowUp" ? d : e.key === "ArrowDown" ? -d : 0))),
        }));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [media, zoom, stepZoom, reset]);

  return (
    <Dialog open={media !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-slot="media-lightbox" closeLabel={t("lightbox_close")} className="max-h-[92dvh] w-[min(94vw,64rem)] max-w-none overflow-hidden">
        <DialogHeader className="flex-row items-center justify-between gap-2 pe-10">
          <DialogTitle className="truncate text-sm">{media?.alt || t("lightbox_close")}</DialogTitle>
          <div className="flex shrink-0 items-center gap-1">
            <IconButton variant="ghost" size="icon-sm" data-slot="lightbox-zoom-out" aria-label={t("lightbox_zoom_out")} disabled={zoom <= MIN_ZOOM} onClick={() => stepZoom(-50)}><ZoomOut aria-hidden="true" /></IconButton>
            <span data-slot="lightbox-zoom-level" className="covel-tabular min-w-11 text-center text-xs text-muted-foreground">{zoom}%</span>
            <IconButton variant="ghost" size="icon-sm" data-slot="lightbox-zoom-in" aria-label={t("lightbox_zoom_in")} disabled={zoom >= MAX_ZOOM} onClick={() => stepZoom(50)}><ZoomIn aria-hidden="true" /></IconButton>
            <IconButton variant="ghost" size="icon-sm" data-slot="lightbox-reset" aria-label={t("lightbox_reset")} disabled={zoom === 100 && pan.x === 0 && pan.y === 0} onClick={reset}><RotateCcw aria-hidden="true" /></IconButton>
          </div>
        </DialogHeader>
        <div
          ref={setStageEl}
          onPointerDown={(e) => {
            if (e.button !== 0 || zoom <= 100) return;
            suppressClickRef.current = false;
            dragRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y, moved: false };
          }}
          onPointerMove={(e) => {
            const d = dragRef.current;
            if (!d) return;
            const dx = e.clientX - d.x, dy = e.clientY - d.y;
            if (!d.moved && Math.hypot(dx, dy) > 4) {
              d.moved = true;
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragging(true);
            }
            if (d.moved) setPan({ x: Math.max(-600, Math.min(600, d.px + dx)), y: Math.max(-600, Math.min(600, d.py + dy)) });
          }}
          onPointerUp={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
            suppressClickRef.current = Boolean(dragRef.current?.moved);
            dragRef.current = null;
            setDragging(false);
          }}
          onPointerCancel={() => (dragRef.current = null, suppressClickRef.current = false, setDragging(false))}
          className={cn("flex h-[min(78dvh,44rem)] min-h-48 select-none items-center justify-center overflow-hidden bg-background/60 p-4 touch-none", zoom > 100 && (dragging ? "cursor-grabbing" : "cursor-grab"))}
        >
          {media ? (
            <img
              ref={setImgEl}
              src={media.src}
              alt={media.alt ?? ""}
              draggable={false}
              data-slot="lightbox-image"
              data-zoom={zoom}
              onClick={() => {
                if (suppressClickRef.current) { suppressClickRef.current = false; return; }
                if (zoom === 100) setZoom(200);
                else reset();
              }}
              className={cn("covel-lightbox-img max-h-[72dvh] max-w-full origin-center rounded-sm object-contain", !dragging && "transition-transform duration-[var(--dur-fast)] ease-[var(--ease-out)]", zoom <= 100 && "cursor-zoom-in")}
            />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Host mounted in GameView listening for `covel:lightbox` image clicks across Story and Side panels. */
export function MediaLightboxHost() {
  const [media, setMedia] = useState<LightboxMedia | null>(null);
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<LightboxMedia>).detail;
      if (detail?.src) setMedia(detail);
    };
    window.addEventListener(LIGHTBOX_EVENT, onOpen);
    return () => window.removeEventListener(LIGHTBOX_EVENT, onOpen);
  }, []);
  return <MediaLightbox media={media} onClose={() => setMedia(null)} />;
}
