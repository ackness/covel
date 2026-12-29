import type { ReactNode } from "react";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { isModelFailure, noticeDetail } from "@/lib/headless.ts";
import type { SessionNotice } from "./session.ts";

type Props = {
  notice: SessionNotice;
  canConfigureModels: boolean;
  onOpenSettings: (target?: boolean | string) => void;
  onResumeIdle: () => void;
  t: (key: string) => string;
};

export function SessionNoticeAlert({ notice, canConfigureModels, onOpenSettings, onResumeIdle, t }: Props) {
  const variant = notice.kind === "error" || notice.kind === "offline" ? "destructive" : "warning";
  let action: ReactNode;
  let body: ReactNode;

  if (notice.kind === "offline") {
    body = t("offline");
  } else if (notice.kind === "idle") {
    body = t("session_idle");
    action = <Button variant="secondary" size="xs" onClick={onResumeIdle}>{t("continue")}</Button>;
  } else if (notice.kind === "model_lost") {
    body = t("session_model_lost");
    if (canConfigureModels || notice.withContinue) {
      action = (
        <div className="flex items-center gap-1.5">
          {canConfigureModels ? (
            <Button variant="secondary" size="xs" onClick={() => onOpenSettings(true)}>{t("settings")}</Button>
          ) : null}
          {notice.withContinue ? (
            <Button variant="outline" size="xs" onClick={onResumeIdle}>{t("continue")}</Button>
          ) : null}
        </div>
      );
    }
  } else {
    const label = t(notice.failure.code);
    const detail = noticeDetail(notice.failure, label, notice.extra);
    const modelErr = isModelFailure(notice.failure);
    const stoppedOpening = notice.failure.code === "cancelled" && Boolean(notice.fromResume) && Boolean(notice.retry);
    const showModels = modelErr && canConfigureModels;
    const showRetry = Boolean(notice.retry) && (notice.failure.retryable || modelErr);
    body = <span className="block max-h-20 overflow-y-auto whitespace-pre-wrap break-words">{label}{detail ? ` \u00b7 ${detail}` : ""}</span>;
    if (stoppedOpening) {
      action = <Button variant="secondary" size="xs" onClick={notice.retry}>{t("continue")}</Button>;
    } else if (showModels || showRetry) {
      action = (
        <div className="flex items-center gap-1.5">
          {showModels ? (
            <Button variant="secondary" size="xs" onClick={() => onOpenSettings("models")}>{t("models")}</Button>
          ) : null}
          {showRetry ? (
            <Button variant={showModels ? "outline" : "secondary"} size="xs" onClick={notice.retry}>{t("retry")}</Button>
          ) : null}
        </div>
      );
    }
  }

  return <Alert variant={variant} action={action}>{body}</Alert>;
}
