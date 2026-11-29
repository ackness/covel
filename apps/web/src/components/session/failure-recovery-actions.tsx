import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button.js";
import { classifyActionableError } from "@/lib/actionable-error.js";
import { UnassignedTextModelContext } from "./provider-failure-notice.js";

/** Fix settings first when retrying the same request cannot address its cause. */
export function FailureRecoveryActions({
  error,
  errorKind,
  retryLabel,
  disabled,
  onRetry,
  onOpenSettings,
}: {
  error?: string;
  errorKind?: string;
  retryLabel: string;
  disabled?: boolean;
  onRetry?: () => void;
  onOpenSettings: (key: "llm.providers" | "llm.slots") => void;
}) {
  const { t } = useTranslation();
  const hasUnassignedTextModel = useContext(UnassignedTextModelContext);
  const kind = classifyActionableError(error, errorKind);
  const settingsFix = [
    "auth",
    "forbidden",
    "not-found",
    "rate-limited",
  ].includes(kind);
  return (
    <>
      {settingsFix && (
        <Button
          type="button"
          size="sm"
          disabled={disabled}
          onClick={() =>
            onOpenSettings(
              kind === "auth" && !hasUnassignedTextModel
                ? "llm.providers"
                : "llm.slots",
            )
          }
        >
          {t(
            hasUnassignedTextModel
              ? "session.recoveryAiRoles"
              : "session.recoveryModelSettings",
          )}
        </Button>
      )}
      {onRetry && (
        <Button
          type="button"
          size="sm"
          variant={settingsFix ? "outline" : "default"}
          disabled={disabled}
          onClick={onRetry}
        >
          {retryLabel}
        </Button>
      )}
    </>
  );
}
