import { Suspense, type ReactElement } from "react";
import { lazyWithRetry } from "@/lib/lazy-with-retry.js";
import { useSearch } from "@tanstack/react-router";

// Lazy-load the debug page tree (trace/cost/session panels, ~a dozen modules)
// so it never lands in the main app chunk — /debug is a dev-only surface the
// homepage and session view never touch. See R-18 (main-chunk trimming).
const DebugRoutePage = lazyWithRetry(() =>
  import("./debug/-debug-route-page.js").then((m) => ({
    default: m.DebugRoutePage,
  })),
);

export function DebugPage(): ReactElement {
  const { sid, view, pluginId } = useSearch({ from: "/debug" });
  return (
    <Suspense fallback={null}>
      <DebugRoutePage sid={sid} view={view} pluginId={pluginId} />
    </Suspense>
  );
}
