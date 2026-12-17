import { useOptionalSessionState } from "@/stores/session-store/context.js";

/**
 * Soft-bind to SessionContext: catalog renderers can be mounted in tests,
 * debug fixtures, and snapshot panels outside a SessionProvider.
 */
export function useActiveSessionId(): string {
  return useOptionalSessionState()?.session?.id ?? "";
}
