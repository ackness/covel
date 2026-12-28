import { lazy, useMemo, type ComponentType, type LazyExoticComponent } from "react";

/** Creates a fresh `React.lazy` instance whenever `retryKey` increments so failed chunks can re-fetch cleanly. */
export function useRetryableLazy<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
  retryKey: number,
): LazyExoticComponent<ComponentType<P>> {
  return useMemo(
    () =>
      lazy(async () => {
        const mod = await loader();
        if (!mod?.default) throw new Error("View module failed to load");
        return mod;
      }),
    [loader, retryKey],
  );
}
