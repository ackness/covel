import { useMemo, useSyncExternalStore } from "react";

export type ParsedRoute = {
  pathname: string;
  hash: string;
  encodedGameId: string | null;
  gameId: string | null;
  isStudio: boolean;
  notFound: boolean;
  badPath: string | null;
};

const notFoundRoute = (pathname: string, hash: string, badPath: string): ParsedRoute => ({
  pathname, hash, encodedGameId: null, gameId: null, isStudio: false, notFound: true, badPath,
});

function decodeSegment(raw: string): string | null {
  if (!raw || /[/\\?#]/.test(raw)) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return null; }
  if (!decoded || decoded === "." || decoded === ".." || /[/\\?#]/.test(decoded)) return null;
  return decoded;
}

/** Classifies `(pathname, hash)` into Home, Game, Studio, or an explicit 404 route with canonical segment encoding. */
export function parseRoute(pathname: string, hash: string): ParsedRoute {
  if (pathname !== "/") return notFoundRoute(pathname, hash, `${pathname}${hash}`);
  if (hash === "" || hash === "#" || hash === "#/" || hash === "#main-content") {
    return { pathname, hash, encodedGameId: null, gameId: null, isStudio: false, notFound: false, badPath: null };
  }
  if (!hash.startsWith("#/")) return notFoundRoute(pathname, hash, hash);
  const isStudio = hash.startsWith("#/studio/");
  const raw = hash.slice(isStudio ? 9 : 2);
  if (!isStudio && raw === "studio") return notFoundRoute(pathname, hash, hash);
  const decoded = decodeSegment(raw);
  if (!decoded) return notFoundRoute(pathname, hash, hash);
  return { pathname, hash, encodedGameId: encodeURIComponent(decoded), gameId: decoded, isStudio, notFound: false, badPath: null };
}

function subscribeRoute(callback: () => void): () => void {
  addEventListener("hashchange", callback);
  addEventListener("popstate", callback);
  addEventListener("covel:route", callback);
  return () => {
    removeEventListener("hashchange", callback);
    removeEventListener("popstate", callback);
    removeEventListener("covel:route", callback);
  };
}

const getRouteKey = (): string => `${location.pathname}\0${location.hash}`;

/** Subscribes to `location.pathname` and `location.hash` via React 19 `useSyncExternalStore` without tearing. */
export function useRouteHash(): ParsedRoute {
  const key = useSyncExternalStore(subscribeRoute, getRouteKey, () => "/\0");
  return useMemo(() => {
    const sep = key.indexOf("\0");
    return parseRoute(key.slice(0, sep), key.slice(sep + 1));
  }, [key]);
}
