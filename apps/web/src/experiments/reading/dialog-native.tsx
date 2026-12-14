import { useMemo, type ComponentProps } from "react";
import {
  Dialog as BaseDialog,
  DialogClose,
  DialogContent as BaseDialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import {
  ReadingDialogContext,
  useDialogGeneration,
  type ReadingExperimentVariant,
} from "./reading-context.js";

function resolveVariant(): ReadingExperimentVariant {
  const raw = import.meta.env.VITE_READING_CASE;
  if (raw === "native" || raw === "dialog-radix" || raw === "dialog-base") {
    return raw;
  }
  return "native";
}

function Dialog({
  open = false,
  onOpenChange,
  children,
  ...props
}: ComponentProps<typeof BaseDialog>) {
  const variant = resolveVariant();
  const cleanMeasure = import.meta.env.VITE_READING_CLEAN_MEASURE === "1";

  // Symmetric CLEAN mode for dialog-radix: direct pass-through with zero
  // experiment context or instrumentation (matches dialog-base CLEAN).
  if (cleanMeasure && variant === "dialog-radix") {
    return (
      <BaseDialog open={open} onOpenChange={onOpenChange} {...props}>
        {children}
      </BaseDialog>
    );
  }

  return (
    <InstrumentedRadixDialog
      open={open}
      onOpenChange={onOpenChange}
      variant={variant}
      cleanMeasure={cleanMeasure}
      {...props}
    >
      {children}
    </InstrumentedRadixDialog>
  );
}

function InstrumentedRadixDialog({
  open = false,
  onOpenChange,
  variant,
  cleanMeasure,
  children,
  ...props
}: ComponentProps<typeof BaseDialog> & {
  readonly variant: ReadingExperimentVariant;
  readonly cleanMeasure: boolean;
}) {
  const { dialogInstanceId, remountSeq, remountDialog } = useDialogGeneration(
    Boolean(open),
    variant,
  );

  const ctx = useMemo(
    () => ({
      open: Boolean(open),
      dialogInstanceId,
      variant,
      cleanMeasure,
      remountDialog,
    }),
    [open, dialogInstanceId, variant, cleanMeasure, remountDialog],
  );

  return (
    <ReadingDialogContext.Provider value={ctx}>
      <BaseDialog
        key={remountSeq}
        open={open}
        onOpenChange={onOpenChange}
        {...props}
      >
        {children}
      </BaseDialog>
    </ReadingDialogContext.Provider>
  );
}

function DialogContent({
  children,
  ...props
}: ComponentProps<typeof BaseDialogContent>) {
  const cleanMeasure = import.meta.env.VITE_READING_CLEAN_MEASURE === "1";
  const variant = resolveVariant();
  if (cleanMeasure && variant === "dialog-radix") {
    return <BaseDialogContent {...props}>{children}</BaseDialogContent>;
  }
  return (
    <BaseDialogContent data-exp-dialog-impl="radix" {...props}>
      {children}
    </BaseDialogContent>
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
};
