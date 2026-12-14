import { useTranslation } from "react-i18next";
import { getReadingLabels } from "./reading-labels.js";
import type {
  ProposalSnapshot,
  ReadingProposalHost,
} from "./reading-commands.js";

export function ProposalReviewBar({
  host,
  proposal,
  applying,
  onAfterApply,
}: {
  readonly host: ReadingProposalHost;
  readonly proposal: ProposalSnapshot | null;
  readonly applying: boolean;
  readonly onAfterApply?: () => void;
}) {
  const { i18n } = useTranslation();
  if (!proposal || proposal.status !== "pending") return null;

  const labels = getReadingLabels(i18n.language);
  const { requestId, dialogInstanceId } = proposal;
  const fromLabel = proposal.baseValue ? labels.valueOn : labels.valueOff;
  const toLabel = proposal.proposedValue ? labels.valueOn : labels.valueOff;

  return (
    <div
      data-agent-hidden=""
      data-testid="exp-proposal-review-bar"
      data-exp-request-id={requestId}
      data-exp-dialog-id={dialogInstanceId}
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-(--radius-control) border border-(--accent-primary) bg-(--surface-inset) px-3 py-2 text-xs"
    >
      <div className="min-w-0 space-y-0.5">
        <div className="font-medium text-foreground">
          {labels.reviewHeading}
        </div>
        <div className="text-muted-foreground">
          <span>{labels.reviewSourceLabel}</span>
          {" · "}
          <span>
            {fromLabel} {labels.arrow} {toLabel}
          </span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          data-testid="exp-apply-proposal"
          disabled={applying}
          onClick={() => {
            void host.apply(requestId, dialogInstanceId).then(() => {
              onAfterApply?.();
            });
          }}
          className="inline-flex min-h-7 items-center rounded-(--radius-control) bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          {applying ? labels.reviewApplying : labels.reviewApply}
        </button>
        <button
          type="button"
          data-testid="exp-reject-proposal"
          disabled={applying}
          onClick={() => {
            host.reject(requestId, dialogInstanceId);
          }}
          className="inline-flex min-h-7 items-center rounded-(--radius-control) border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          {labels.reviewReject}
        </button>
      </div>
    </div>
  );
}
