import { useEffect, useState, type ReactNode, type SyntheticEvent } from "react";
import { imageSrc, isAssetId, isAssetReady, waitForAsset, type AssetMeta } from "@/lib/assets.ts";
import { cn } from "@/lib/utils";

/**
 * Renders a world image immediately or tracks a pending `asset-...` id via the shared ref-counted poller,
 * swapping smoothly to the ready image once bytes arrive and cancelling cleanly on unmount.
 */
export function AssetImage({
  assetRef,
  alt = "",
  className,
  loadingLabel,
  failedLabel,
  fallback,
  onLoad,
  onError,
  onAnimationEnd,
  "data-slot": dataSlot,
}: {
  assetRef: string;
  alt?: string;
  className?: string;
  loadingLabel: string;
  failedLabel: string;
  fallback?: ReactNode | ((failed: boolean) => ReactNode);
  onLoad?: (event: SyntheticEvent<HTMLImageElement>) => void;
  onError?: () => void;
  onAnimationEnd?: () => void;
  "data-slot"?: string;
}) {
  const isAsset = isAssetId(assetRef);
  const readyNow = !isAsset || isAssetReady(assetRef);
  const [resolved, setResolved] = useState<{ ref: string; meta: AssetMeta } | null>(null);

  useEffect(() => {
    if (readyNow) return;
    const abort = new AbortController();
    let mounted = true;
    void waitForAsset(assetRef, abort.signal, () => mounted).then((info) => {
      if (mounted && info) {
        setResolved({ ref: assetRef, meta: info });
        if (info.status === "failed") onError?.();
      }
    });
    return () => {
      mounted = false;
      abort.abort();
    };
  }, [assetRef, readyNow, onError]);

  if (!isAsset) {
    const src = imageSrc(assetRef);
    return src ? <img src={src} alt={alt} data-slot={dataSlot} onLoad={onLoad} onError={onError} onAnimationEnd={onAnimationEnd} className={className} /> : null;
  }

  const meta: AssetMeta = readyNow
    ? { id: assetRef, status: "ready" }
    : resolved?.ref === assetRef
      ? resolved.meta
      : { id: assetRef, status: "pending" };

  if (meta.status === "ready") {
    return (
      <img
        src={imageSrc(assetRef)}
        alt={alt || meta.label || ""}
        data-slot={dataSlot}
        data-asset-id={assetRef}
        data-state="ready"
        onLoad={onLoad}
        onError={onError}
        onAnimationEnd={onAnimationEnd}
        className={cn("anim-backdrop", className)}
      />
    );
  }
  const failed = meta.status === "failed";
  if (fallback) {
    return <>{typeof fallback === "function" ? fallback(failed) : fallback}</>;
  }
  return (
    <div
      data-slot={dataSlot}
      data-asset-id={assetRef}
      data-state={meta.status}
      aria-busy={!failed}
      className={cn(
        "flex min-h-24 items-center justify-center rounded-md border border-dashed border-border px-4 py-6 text-xs text-muted-foreground",
        failed ? "bg-secondary" : "covel-shimmer",
        className,
      )}
    >
      <span>{failed ? failedLabel : loadingLabel}</span>
    </div>
  );
}
