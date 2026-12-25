import { ExternalLink, Film, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AssetImage } from "@/components/AssetImage.tsx";
import { openLightboxFromElement } from "@/components/MediaLightbox.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { isAssetId } from "@/lib/assets.ts";
import { getSoundVolume, soundSrc } from "@/lib/sound.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

export type CardMedia = { kind: "image" | "audio" | "video" | "web"; src: string; alt?: string; title?: string };

const WORLD_VIDEO = /^[\w-]+\/[\w-]+(?:\.[\w-]+)*\.(?:mp4|webm|ogg)$/i;
const videoSrc = (ref: string): string | null =>
  isAssetId(ref) ? `/assets/${encodeURIComponent(ref)}` : WORLD_VIDEO.test(ref) ? `/worlds/${ref}` : null;

export function safeHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

const tr = (t: (k: string) => string, key: string, fallback: string) => {
  const val = t(key);
  return val === key ? fallback : val;
};

/** Unified themeable renderer for plugin/world image, audio, video, and safe http(s) web link cards. */
export function MediaView({
  media, fallbackAlt = "", loadingLabel, failedLabel, className,
}: {
  media: CardMedia; fallbackAlt?: string; loadingLabel: string; failedLabel: string; className?: string;
}) {
  const { t } = useApp();
  const [playing, setPlaying] = useState(false);
  const duckedRef = useRef(false);

  const setDuck = (active: boolean) => {
    setPlaying(active);
    if (duckedRef.current === active) return;
    duckedRef.current = active;
    window.dispatchEvent(new CustomEvent("covel:media-duck", { detail: { active } }));
  };
  useEffect(() => () => { if (duckedRef.current) window.dispatchEvent(new CustomEvent("covel:media-duck", { detail: { active: false } })); }, []);

  if (media.kind === "image") {
    const label = media.alt || media.title || fallbackAlt;
    return (
      <div data-slot="media-view" data-kind="image" className={className}>
        <button type="button" data-slot="lightbox-trigger" aria-label={label || undefined} onClick={(e) => openLightboxFromElement(e.currentTarget, label)} className="block w-full cursor-zoom-in overflow-hidden rounded-sm border border-border/60 bg-secondary/40 p-0 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <AssetImage assetRef={media.src} alt={label} data-slot="media-image" loadingLabel={loadingLabel} failedLabel={failedLabel} className="aspect-[16/10] w-full object-cover object-[center_20%]" />
        </button>
      </div>
    );
  }
  if (media.kind === "audio") {
    const src = soundSrc(media.src);
    if (!src) return null;
    const label = media.title || media.alt || fallbackAlt || tr(t, "media_audio", "Audio");
    return (
      <div data-slot="media-view" data-kind="audio" className={cn("space-y-1.5 rounded-sm border border-border/60 bg-secondary/40 p-2.5", className)}>
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Volume2 className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">{label}</span>
        </div>
        <audio controls preload="metadata" src={src} data-slot="media-audio" data-playing={playing ? "true" : undefined} aria-label={label} onPlay={(e) => { e.currentTarget.volume = getSoundVolume(); setDuck(true); }} onPause={() => setDuck(false)} onEnded={() => setDuck(false)} className="h-8 w-full" />
      </div>
    );
  }
  if (media.kind === "video") {
    const src = videoSrc(media.src);
    if (!src) return null;
    const label = media.title || media.alt || fallbackAlt || tr(t, "media_video", "Video");
    return (
      <div data-slot="media-view" data-kind="video" className={cn("overflow-hidden rounded-sm border border-border/60 bg-secondary/40", className)}>
        <video controls playsInline preload="metadata" src={src} data-slot="media-video" data-playing={playing ? "true" : undefined} aria-label={label} onPlay={(e) => { e.currentTarget.volume = getSoundVolume(); setDuck(true); }} onPause={() => setDuck(false)} onEnded={() => setDuck(false)} className="aspect-video max-h-80 w-full bg-background/80 object-contain" />
        {media.title ? <div className="flex items-center gap-1.5 border-t border-border/50 px-2.5 py-1.5 text-xs text-muted-foreground"><Film className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{media.title}</span></div> : null}
      </div>
    );
  }
  const parsed = safeHttpUrl(media.src);
  if (!parsed) return null;
  const label = media.title || media.alt || parsed.hostname;
  return (
    <div data-slot="media-view" data-kind="web" className={className}>
      <a href={parsed.href} target="_blank" rel="noopener noreferrer" data-slot="media-web" className="flex items-center justify-between gap-2.5 rounded-sm border border-border/70 bg-secondary/40 px-3 py-2 text-xs transition-colors hover:border-primary/50 hover:bg-secondary/70">
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="block truncate font-medium text-foreground">{label}</span>
          <Badge variant="secondary" className="max-w-full truncate font-normal">{parsed.hostname}</Badge>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-primary">
          <span>{tr(t, "media_open_link", "Open link")}</span>
          <ExternalLink className="size-3.5" aria-hidden="true" />
        </span>
      </a>
    </div>
  );
}
