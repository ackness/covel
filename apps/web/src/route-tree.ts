import {
  createRoute,
  lazyRouteComponent,
  redirect,
} from "@tanstack/react-router";
import type { SessionPanel } from "@/lib/nav-events.js";
import { Route as rootRoute } from "./routes/__root.js";
import { validateDebugSearch } from "./routes/debug/-debug-search.js";

// The app opens on the world list; the showcase is a separate site.
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: (): void => {
    throw redirect({ to: "/session", replace: true });
  },
});

interface SessionSearchParams {
  sid?: string;
  panel?: SessionPanel;
}

const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/session",
  validateSearch: (search: Record<string, unknown>): SessionSearchParams => ({
    sid: typeof search.sid === "string" && search.sid ? search.sid : undefined,
    panel:
      search.panel === "plugins" || search.panel === "images"
        ? search.panel
        : undefined,
  }),
  component: lazyRouteComponent(
    () => import("./routes/session.js"),
    "SessionPage",
  ),
});

const debugRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/debug",
  validateSearch: validateDebugSearch,
  component: lazyRouteComponent(() => import("./routes/debug.js"), "DebugPage"),
});

export const routeTree = rootRoute.addChildren([
  indexRoute,
  sessionRoute,
  debugRoute,
]);
