import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { SettingEntry } from "@covel/settings";
import { SettingWidget } from "@/settings/widgets/index.js";
import { useSettingsStore } from "@/settings/use-settings.js";
import { ProposalReviewBar } from "./ProposalReviewBar.js";
import {
  createReadingProposalHost,
  proposeExpandUpdates,
  type ProposeResult,
  type ReadingProposalHost,
} from "./reading-commands.js";

const activeHosts = new Set<ReadingProposalHost>();

/** Only propose to a single mounted Reading pane. Approval stays in the UI. */
export function proposeReadingChange(input: unknown): ProposeResult {
  const [host] = activeHosts;
  if (!host || activeHosts.size !== 1) {
    return { accepted: false, status: "invalid", code: "host_inactive" };
  }
  return proposeExpandUpdates(host, input);
}

export function ReadingSettingWidget({ entry }: { entry: SettingEntry }) {
  const store = useSettingsStore();
  const dialogInstanceId = useId();
  const host = useMemo(
    () => createReadingProposalHost(store, { dialogInstanceId }),
    [store, dialogInstanceId],
  );
  const field = useRef<HTMLFieldSetElement>(null);
  const reviewFocused = useRef(false);

  useLayoutEffect(() => {
    const detach = host.attach();
    activeHosts.add(host);
    return () => {
      activeHosts.delete(host);
      detach();
    };
  }, [host]);

  const { applying, proposal } = useSyncExternalStore(
    host.subscribe,
    host.getState,
    host.getState,
  );
  // A replacement may arrive in the same render as expiry. Never carry
  // a held key or pointer gesture over to the next suggestion.
  const pendingId =
    proposal?.status === "pending" ? proposal.requestId : undefined;
  useLayoutEffect(() => {
    if (reviewFocused.current) {
      reviewFocused.current = false;
      if (document.activeElement === document.body) {
        field.current?.querySelector<HTMLElement>('[role="switch"]')?.focus();
      }
    }
  }, [pendingId]);

  return (
    <div className="space-y-2">
      <fieldset
        ref={field}
        disabled={applying}
        className="min-w-0"
        onClickCapture={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest("button")
          ) {
            host.invalidateForHumanEdit();
          }
        }}
      >
        <SettingWidget entry={entry} />
      </fieldset>
      <div
        aria-live="polite"
        aria-atomic="true"
        onFocusCapture={() => {
          reviewFocused.current = true;
        }}
        onBlurCapture={() => {
          reviewFocused.current = false;
        }}
      >
        <ProposalReviewBar
          key={pendingId}
          host={host}
          proposal={proposal}
          applying={applying}
        />
      </div>
    </div>
  );
}
