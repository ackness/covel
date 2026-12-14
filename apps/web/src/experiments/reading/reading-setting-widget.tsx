import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { SettingEntry } from "@covel/settings";
import { useTranslation } from "react-i18next";
import { requestConfirm } from "@/lib/confirm-channel.js";
import { dismissNotice, pushNotice } from "@/lib/notice-center.js";
import { SettingWidget as BaseSettingWidget } from "@/settings/widgets/index.js";
import { useSettingsStore } from "@/settings/use-settings.js";
import { ProposalReviewBar } from "./ProposalReviewBar.js";
import {
  READING_TARGET_KEY,
  createReadingProposalHost,
  getExpandUpdates,
  proposeExpandUpdates,
} from "./reading-commands.js";
import {
  useReadingDialogContext,
  type ReadingExperimentVariant,
} from "./reading-context.js";
import { READING_LABELS } from "./reading-labels.js";

function TargetReadingWidget({
  entry,
  labelAccessory,
}: {
  readonly entry: SettingEntry;
  readonly labelAccessory?: React.ReactNode;
}) {
  const store = useSettingsStore();
  const { i18n } = useTranslation();
  const widgetMountId = useId();
  const { open, dialogInstanceId, variant, cleanMeasure, remountDialog } =
    useReadingDialogContext();
  const hostGenerationId = `${dialogInstanceId}:${widgetMountId}`;
  const requestSeq = useRef(0);
  const [confirmCount, setConfirmCount] = useState(0);
  const localeRef = useRef(i18n.language);
  localeRef.current = i18n.language;

  const host = useMemo(
    () =>
      createReadingProposalHost(store, {
        dialogInstanceId: hostGenerationId,
        getLocale: () => localeRef.current,
      }),
    [store, hostGenerationId],
  );

  // StrictMode-safe attach/detach lifecycle: never subscribe in render or
  // permanently dispose on Effect cleanup.
  useEffect(() => {
    if (!open) {
      host.invalidateOnContextLeave();
      return;
    }
    return host.attach();
  }, [open, host]);

  const state = useSyncExternalStore(
    host.subscribe,
    host.getState,
    host.getState,
  );

  const currentRead = getExpandUpdates(store);

  const generateProposal = () => {
    const snapshot = getExpandUpdates(store);
    if (!snapshot.writable) return;
    requestSeq.current += 1;
    const nextValue = !snapshot.value;
    const requestId = `${hostGenerationId}-req-${requestSeq.current}`;
    proposeExpandUpdates(host, { value: nextValue, requestId });
  };

  return (
    <div
      data-exp-variant={variant}
      data-testid="exp-reading-root"
      className="space-y-2"
    >
      <div
        onClickCapture={(event) => {
          const target = event.target;
          if (!(target instanceof Element)) return;
          const button = target.closest("button");
          if (!button) return;
          if (state.applying) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          host.invalidateForHumanEdit();
        }}
      >
        <BaseSettingWidget entry={entry} labelAccessory={labelAccessory} />
      </div>

      <ProposalReviewBar
        key={
          state.proposal
            ? `${state.proposal.dialogInstanceId}:${state.proposal.requestId}`
            : "none"
        }
        host={host}
        proposal={state.proposal}
        applying={state.applying}
      />

      {import.meta.env.VITE_READING_CLEAN_MEASURE !== "1" && !cleanMeasure && (
        <ReadingExperimentDriver
          variant={variant}
          hostGenerationId={hostGenerationId}
          status={state.lastStatus}
          applyCount={state.applyCount}
          confirmCount={confirmCount}
          readValue={currentRead.value}
          readWritable={currentRead.writable}
          readOverridden={currentRead.overridden}
          onGenerate={generateProposal}
          onPushCard={() => {
            pushNotice({
              key: "exp-reading-card",
              kind: "card",
              tone: "info",
              title: READING_LABELS.driverCardTitle,
              body: READING_LABELS.driverCardBody,
              detail: "exp-reading-card-detail",
              onDismiss: () => dismissNotice("exp-reading-card"),
            });
          }}
          onOpenConfirm={() => {
            void requestConfirm({
              title: READING_LABELS.driverConfirmTitle,
              message: READING_LABELS.driverConfirmMessage,
              confirmLabel: READING_LABELS.driverConfirmAccept,
              cancelLabel: READING_LABELS.driverConfirmCancel,
            }).then((approved) => {
              if (approved) setConfirmCount((count) => count + 1);
            });
          }}
          onRemountDialog={remountDialog}
        />
      )}
    </div>
  );
}

function ReadingExperimentDriver({
  variant,
  hostGenerationId,
  status,
  applyCount,
  confirmCount,
  readValue,
  readWritable,
  readOverridden,
  onGenerate,
  onPushCard,
  onOpenConfirm,
  onRemountDialog,
}: {
  readonly variant: ReadingExperimentVariant;
  readonly hostGenerationId: string;
  readonly status: string;
  readonly applyCount: number;
  readonly confirmCount: number;
  readonly readValue: boolean;
  readonly readWritable: boolean;
  readonly readOverridden: boolean;
  readonly onGenerate: () => void;
  readonly onPushCard: () => void;
  readonly onOpenConfirm: () => void;
  readonly onRemountDialog: () => void;
}) {
  return (
    <div
      data-agent-hidden=""
      data-testid="exp-reading-panel"
      data-exp-variant={variant}
      data-exp-host-id={hostGenerationId}
      data-exp-read-value={String(readValue)}
      data-exp-read-writable={String(readWritable)}
      data-exp-read-overridden={String(readOverridden)}
      className="flex flex-wrap items-center gap-2 rounded-(--radius-control) border border-dashed border-border px-2.5 py-1.5 text-[11px] text-muted-foreground"
      aria-label={READING_LABELS.driverGroupLabel}
    >
      <button
        type="button"
        data-testid="exp-generate-proposal"
        onClick={onGenerate}
        className="rounded-(--radius-control) border border-border bg-background px-2 py-0.5 text-foreground hover:bg-accent"
      >
        {READING_LABELS.driverGenerate}
      </button>
      <button
        type="button"
        data-testid="exp-push-persistent-card"
        onClick={onPushCard}
        className="rounded-(--radius-control) border border-border bg-background px-2 py-0.5 text-foreground hover:bg-accent"
      >
        {READING_LABELS.driverPushCard}
      </button>
      <button
        type="button"
        data-testid="exp-open-confirm"
        onClick={onOpenConfirm}
        className="rounded-(--radius-control) border border-border bg-background px-2 py-0.5 text-foreground hover:bg-accent"
      >
        {READING_LABELS.driverOpenConfirm}
      </button>
      <button
        type="button"
        data-testid="exp-remount-dialog"
        onClick={onRemountDialog}
        className="rounded-(--radius-control) border border-border bg-background px-2 py-0.5 text-foreground hover:bg-accent"
      >
        {READING_LABELS.driverRemountDialog}
      </button>
      <span data-testid="exp-variant-label">{variant}</span>
      <span data-testid="exp-status">{status}</span>
      <span data-testid="exp-apply-count">{applyCount}</span>
      <span data-testid="exp-confirm-count">{confirmCount}</span>
    </div>
  );
}

export function SettingWidget({
  entry,
  labelAccessory,
}: {
  entry: SettingEntry;
  labelAccessory?: React.ReactNode;
}) {
  if (entry.key !== READING_TARGET_KEY) {
    return <BaseSettingWidget entry={entry} labelAccessory={labelAccessory} />;
  }
  return <TargetReadingWidget entry={entry} labelAccessory={labelAccessory} />;
}
