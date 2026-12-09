import { useId, useState } from "react";
import { worldDimensionsSchema, type WorldDimensions } from "@covel/shared";
import { Button } from "@/components/ui/button.js";
import { Label } from "@/components/ui/label.js";
import { useTranslation } from "react-i18next";

/** Author declarations, not session values. Validation is the same as world.yaml. */
export function DimensionsJsonEditor({
  dimensions,
  onChange,
  draft: controlledDraft,
  onDraftChange,
  externalError,
  hasUnappliedChanges,
}: {
  dimensions: WorldDimensions;
  onChange: (dimensions: WorldDimensions) => void;
  draft?: string;
  onDraftChange?: (draft: string) => void;
  externalError?: string | null;
  hasUnappliedChanges?: boolean;
}) {
  const { t } = useTranslation();
  const errorId = useId();
  const [localDraft, setLocalDraft] = useState(() =>
    JSON.stringify(dimensions, null, 2),
  );
  const draft = controlledDraft ?? localDraft;
  const [localError, setLocalError] = useState<string | null>(null);
  const displayError = localError ?? externalError ?? null;
  const unapplied =
    hasUnappliedChanges ?? draft !== JSON.stringify(dimensions, null, 2);

  function apply() {
    try {
      onChange(worldDimensionsSchema.parse(JSON.parse(draft)));
      setLocalError(null);
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor="dimension-declarations">
          {t("world.dimensionDefinitions", "World state definitions (JSON)")}
        </Label>
        {unapplied && (
          <span
            role="status"
            className="rounded-(--radius-control) border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground"
          >
            {t("world.unappliedJsonEdits", "Unapplied edits")}
          </span>
        )}
      </div>
      <textarea
        id="dimension-declarations"
        aria-invalid={Boolean(displayError) || undefined}
        aria-describedby={displayError ? errorId : undefined}
        className="min-h-96 w-full rounded border bg-background p-3 font-mono text-xs"
        value={draft}
        onChange={(event) => {
          setLocalError(null);
          setLocalDraft(event.target.value);
          onDraftChange?.(event.target.value);
        }}
      />
      {displayError && (
        <p
          id={errorId}
          role={localError ? "alert" : undefined}
          className="text-sm text-destructive"
        >
          {displayError}
        </p>
      )}
      <Button type="button" onClick={apply}>
        {t("world.applyDimensions", "Apply definitions")}
      </Button>
    </div>
  );
}
