import { useContext } from "react";
import { useTranslation } from "react-i18next";
import type { ComponentRenderer } from "@json-render/react";
import {
  sessionMessagesPropsSchema,
  sessionComposerPropsSchema,
} from "@covel/shared";
import { PluginViewSessionContext } from "@/components/session/plugin-view-session-context.js";
import { useActiveSessionId } from "./session-context.js";

function useLiveView() {
  const context = useContext(PluginViewSessionContext);
  const sessionId = useActiveSessionId();
  return context?.sessionId === sessionId ? context : null;
}

function Unavailable() {
  const { t } = useTranslation();
  return (
    <p role="status" className="p-3 text-sm text-muted-foreground">
      {t("session.liveViewUnavailable")}
    </p>
  );
}

export const SessionMessages: ComponentRenderer = ({ element }) => {
  const host = useLiveView();
  const parsed = sessionMessagesPropsSchema.safeParse(element.props ?? {});
  if (!host || !parsed.success) return <Unavailable />;
  return (
    <PluginViewSessionContext.Provider value={null}>
      {host.renderMessages(parsed.data.content)}
    </PluginViewSessionContext.Provider>
  );
};

export const SessionComposer: ComponentRenderer = ({ element }) => {
  const host = useLiveView();
  if (
    !host ||
    !sessionComposerPropsSchema.safeParse(element.props ?? {}).success
  )
    return <Unavailable />;
  return (
    <PluginViewSessionContext.Provider value={null}>
      {host.renderComposer()}
    </PluginViewSessionContext.Provider>
  );
};

/**
 * The declarative entry to the host snapshots dialog. It carries no state,
 * no parameters and no `on`/`watch` binding: only the host `onClick` opens
 * the dialog, so a spec can never create, name or fork a save silently.
 */
export const SessionSnapshotsButton: ComponentRenderer = ({ element }) => {
  const { t } = useTranslation();
  const host = useLiveView();
  // Validation rejects `on` and `watch` for this component; the runtime gate
  // repeats it because json-render executes `watch` on state changes, and
  // only a real click may open the dialog.
  if (
    !host ||
    !sessionComposerPropsSchema.safeParse(element.props ?? {}).success ||
    element.on !== undefined ||
    element.watch !== undefined
  )
    return <Unavailable />;
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1.5 rounded-(--radius-control) border border-border bg-transparent px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/40 hover:bg-foreground/5"
      onClick={() => host.openSnapshots()}
    >
      {t("session.menuSnapshots")}
    </button>
  );
};
