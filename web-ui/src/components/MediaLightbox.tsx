import { RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useState } from "react";
import { IconButton } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

const LIGHTBOX_EVENT = "covel:lightbox";
const ZOOMS = [
  { pct: 100, cls: "scale-100" },
  { pct: 150, cls: "scale-150" },
  { pct: 200, cls: "scale-[2]" },
  { pct: 250, cls: "scale-[2.5]" },
] as const;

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

/** Reusable Radix Dialog image lightbox with discrete Tailwind zoom levels, keyboard +/-/0, and Esc restore. */
export function MediaLightbox({ media, onClose }: { media: LightboxMedia | null; onClose: () => void }) {
  const { t } = useApp();
  const [zoomIdx, setZoomIdx] = useState(0);

  useEffect(() => setZoomIdx(0), [media?.src]);

  useEffect(() => {
    if (!media) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "+" || e.key === "=") (e.preventDefault(), setZoomIdx((i) => Math.min(ZOOMS.length - 1, i + 1)));
      else if (e.key === "-" || e.key === "_") (e.preventDefault(), setZoomIdx((i) => Math.max(0, i - 1)));
      else if (e.key === "0") (e.preventDefault(), setZoomIdx(0));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [media]);

  const step = ZOOMS[zoomIdx]!;
  return (
    <Dialog open={media !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-slot="media-lightbox" closeLabel={t("lightbox_close")} className="max-h-[92dvh] w-[min(94vw,64rem)] max-w-none overflow-hidden">
        <DialogHeader className="flex-row items-center justify-between gap-2 pe-10">
          <DialogTitle className="truncate text-sm">{media?.alt || t("lightbox_close")}</DialogTitle>
          <div className="flex shrink-0 items-center gap-1">
            <IconButton variant="ghost" size="icon-sm" data-slot="lightbox-zoom-out" aria-label={t("lightbox_zoom_out")} disabled={zoomIdx <= 0} onClick={() => setZoomIdx((i) => Math.max(0, i - 1))}>
              <ZoomOut aria-hidden="true" />
            </IconButton>
            <span data-slot="lightbox-zoom-level" className="covel-tabular min-w-11 text-center text-xs text-muted-foreground">{step.pct}%</span>
            <IconButton variant="ghost" size="icon-sm" data-slot="lightbox-zoom-in" aria-label={t("lightbox_zoom_in")} disabled={zoomIdx >= ZOOMS.length - 1} onClick={() => setZoomIdx((i) => Math.min(ZOOMS.length - 1, i + 1))}>
              <ZoomIn aria-hidden="true" />
            </IconButton>
            <IconButton variant="ghost" size="icon-sm" data-slot="lightbox-reset" aria-label={t("lightbox_reset")} disabled={zoomIdx === 0} onClick={() => setZoomIdx(0)}>
              <RotateCcw aria-hidden="true" />
            </IconButton>
          </div>
        </DialogHeader>
        <div className="covel-scroll flex max-h-[78dvh] min-h-48 items-center justify-center bg-background/60 p-4">
          {media ? (
            <img
              src={media.src}
              alt={media.alt ?? ""}
              data-slot="lightbox-image"
              data-zoom={step.pct}
              onClick={() => setZoomIdx((i) => (i === 0 ? 2 : 0))}
              className={cn("max-h-[72dvh] max-w-full origin-center cursor-zoom-in rounded-sm object-contain transition-transform duration-[var(--dur-base)] ease-[var(--ease-out)]", zoomIdx > 0 && "cursor-zoom-out", step.cls)}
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
