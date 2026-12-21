import type { ReactNode } from "react";
import type * as api from "@/services/api.js";

export interface SessionPrepScreenProps {
  world: api.WorldSummary;
  plugins: api.PluginSummary[];
  presets: api.PresetSummary[];
  llmConfig?: api.LlmConfigResponse | null;
  /** Last session-creation error, surfaced while the getting-ready screen stays mounted. */
  startError?: string | null;
  onBack: () => void;
  onStart: (
    plugins?: string[],
    loreOverride?: string,
    excludedPlugins?: string[],
    seatRole?: import("@covel/shared").SeatRole,
    saveName?: string,
    packId?: string,
  ) => Promise<void> | void;
  onResume: (session: api.SessionRecord) => Promise<void> | void;
  onDeleteSession: (sessionId: string) => Promise<void>;
  settingsOpen: boolean;
  onSettingsOpenChange: (v: boolean) => void;
  settingsInitialKey?: string;
}

export type PrepSectionStatus = "idle" | "loading" | "success" | "error";

export interface CollapsibleCardHeaderProps {
  expanded: boolean;
  onToggle: () => void;
  contentId: string;
  level?: 2 | 3;
  children: ReactNode;
  summary?: ReactNode;
  className?: string;
}
