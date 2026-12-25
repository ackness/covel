import { useSyncExternalStore } from "react";

function subscribeHash(callback: () => void): () => void {
  addEventListener("hashchange", callback);
  return () => removeEventListener("hashchange", callback);
}

const getHash = (): string => location.hash;

/** Subscribes to `location.hash` via React 19 `useSyncExternalStore` without tearing and decodes the active game id once. */
export function useRouteHash(): { hash: string; encodedGameId: string | null; gameId: string | null } {
  const hash = useSyncExternalStore(subscribeHash, getHash, () => "");
  const encodedGameId = hash.startsWith("#/") && hash.length > 2 ? hash.slice(2) : null;
  let gameId = encodedGameId;
  if (encodedGameId) {
    try { gameId = decodeURIComponent(encodedGameId); } catch {}
  }
  return { hash, encodedGameId, gameId };
}
