import { useSyncExternalStore } from "react";

function subscribeHash(callback: () => void): () => void {
  addEventListener("hashchange", callback);
  return () => removeEventListener("hashchange", callback);
}

const getHash = (): string => location.hash;

/** Subscribes to `location.hash` via React 19 `useSyncExternalStore` without tearing and decodes the active game or studio id once. */
export function useRouteHash(): { hash: string; encodedGameId: string | null; gameId: string | null; isStudio: boolean } {
  const hash = useSyncExternalStore(subscribeHash, getHash, () => "");
  const isStudio = hash.startsWith("#/studio/") && hash.length > 9;
  const encodedGameId = isStudio ? hash.slice(9) : (hash.startsWith("#/") && hash.length > 2 ? hash.slice(2) : null);
  let gameId = encodedGameId;
  if (encodedGameId) {
    try { gameId = decodeURIComponent(encodedGameId); } catch {}
  }
  return { hash, encodedGameId, gameId, isStudio };
}
