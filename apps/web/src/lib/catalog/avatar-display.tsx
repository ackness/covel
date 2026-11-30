import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { MediaRef } from "@covel/shared";
import { Media } from "@/components/Media.js";
import { MediaPreviewDialog } from "@/components/MediaPreviewDialog.js";

/**
 * Top-anchored zoom factor for portrait avatars: square and landscape images
 * stay at 1x, while tall standing portraits zoom into the upper bust/head so
 * faces remain recognizable at small dialogue avatar sizes.
 */
function portraitAvatarScale(width: number, height: number): number {
  const ratio = height / width;
  return Math.min(1.75, 1 + Math.max(0, ratio - 1.2) * (0.56 / 0.3));
}

/** Public portrait presentation; callers own resolution and scope the React key. */
export function AvatarDisplay({
  avatar,
  sessionId,
  size = 28,
}: {
  readonly avatar: MediaRef;
  readonly sessionId: string;
  readonly size?: number;
}) {
  const [zoomed, setZoomed] = useState(false);
  const [scale, setScale] = useState(1);
  const { t } = useTranslation();
  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          setZoomed(true);
        }}
        className="inline-block shrink-0 overflow-hidden rounded-md border border-border cursor-zoom-in"
        style={{ width: size, height: size }}
        aria-label={t("characterPresence.enlarge")}
      >
        <span
          className="block h-full w-full origin-top"
          style={scale > 1 ? { transform: `scale(${scale})` } : undefined}
        >
          <Media
            src={avatar}
            sessionId={sessionId}
            alt=""
            aspectRatio="1/1"
            rounded="md"
            fit="cover"
            className="object-top"
            onImageLoad={({ width, height }) =>
              setScale(portraitAvatarScale(width, height))
            }
          />
        </span>
      </button>
      <MediaPreviewDialog
        mediaRef={zoomed ? avatar : null}
        sessionId={sessionId}
        aspectRatio="3/4"
        onClose={() => setZoomed(false)}
      />
    </>
  );
}
