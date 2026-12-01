import { createContext, type ReactNode } from "react";

/** Host render slots only. Never add session records, stores or credentials here. */
export interface PluginViewSession {
  readonly sessionId: string;
  readonly renderMessages: (content: "story" | "pending") => ReactNode;
  readonly renderComposer: () => ReactNode;
  /**
   * The same entry the session menu uses: it only opens the host dialog.
   * Choosing a snapshot, naming a save, confirming and operator or session
   * authorization all stay inside that dialog.
   */
  readonly openSnapshots: () => void;
}

export const PluginViewSessionContext = createContext<PluginViewSession | null>(
  null,
);
