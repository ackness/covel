import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { TOTAL_STEPS } from "./constants.js";
import type { OnboardingStep } from "./types.js";

export function StepIndicator({ step }: { step: OnboardingStep }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground" aria-live="polite">
        {t("onboarding.progress", { current: step + 1, total: TOTAL_STEPS })}
      </p>
      <ol className="flex gap-2" aria-label={t("onboarding.guide")}>
        {["language", "introLabel", "modelsLabel", "playLabel"].map(
          (label, index) => {
            const completed = index < step;
            const current = index === step;
            return (
              <li
                key={label}
                aria-current={current ? "step" : undefined}
                className={`flex-1 border-t-2 pt-1.5 text-xs ${
                  current
                    ? "border-primary font-medium text-primary"
                    : completed
                      ? "border-primary/60 text-foreground"
                      : "border-border text-muted-foreground"
                }`}
              >
                <span className="inline-flex items-center gap-1">
                  {completed && (
                    <>
                      <Check aria-hidden="true" className="size-3 shrink-0" />
                      <span className="sr-only">
                        {t("onboarding.stepCompleted")}:{" "}
                      </span>
                    </>
                  )}
                  <span>{t(`onboarding.${label}`)}</span>
                </span>
              </li>
            );
          },
        )}
      </ol>
    </div>
  );
}
