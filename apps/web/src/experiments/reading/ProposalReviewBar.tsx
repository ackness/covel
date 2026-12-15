import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button.js";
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
  const { t } = useTranslation();
  const heading = useId();
  const description = useId();
  if (!proposal || proposal.status !== "pending") return null;
  const { requestId, dialogInstanceId } = proposal;

  return (
    <div
      data-agent-hidden=""
      role="group"
      aria-labelledby={heading}
      aria-describedby={description}
      aria-busy={applying}
      className="flex flex-wrap items-center justify-between gap-2 rounded-(--radius-control) border border-(--accent-primary) bg-(--surface-inset) px-3 py-2 text-xs"
    >
      <div className="min-w-0 space-y-0.5">
        <div id={heading} className="font-medium text-foreground">
          {t("settings.readingProposal.heading")}
        </div>
        <div id={description} className="text-muted-foreground">
          {proposal.proposedValue
            ? t("settings.readingProposal.enable")
            : t("settings.readingProposal.disable")}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          size="sm"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          aria-disabled={applying}
          onClick={() => {
            if (applying) return;
            const { attachToken } = host.getState();
            void host.apply(requestId, dialogInstanceId).then((receipt) => {
              const current = host.getState();
              if (
                receipt.ok &&
                current.active &&
                current.attachToken === attachToken &&
                current.proposal?.requestId === requestId
              ) {
                onAfterApply?.();
              }
            });
          }}
        >
          {applying
            ? t("settings.readingProposal.applying")
            : t("settings.readingProposal.apply")}
        </Button>
        <Button
          size="sm"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          variant="outline"
          aria-disabled={applying}
          onClick={() => {
            if (!applying) host.reject(requestId, dialogInstanceId);
          }}
        >
          {t("settings.readingProposal.reject")}
        </Button>
      </div>
    </div>
  );
}
