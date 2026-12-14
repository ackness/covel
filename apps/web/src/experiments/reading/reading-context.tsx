import { createContext, useCallback, useContext, useId, useState } from "react";

export type ReadingExperimentVariant =
  "" | "native" | "dialog-radix" | "dialog-base";

export interface ReadingDialogContextValue {
  readonly open: boolean;
  readonly dialogInstanceId: string;
  readonly variant: ReadingExperimentVariant;
  readonly cleanMeasure: boolean;
  readonly remountDialog: () => void;
}

const DEFAULT_DIALOG_CONTEXT: ReadingDialogContextValue = {
  open: true,
  dialogInstanceId: "default",
  variant:
    (import.meta.env.VITE_READING_CASE as
      ReadingExperimentVariant | undefined) ?? "native",
  cleanMeasure: import.meta.env.VITE_READING_CLEAN_MEASURE === "1",
  remountDialog: () => undefined,
};

export const ReadingDialogContext = createContext<ReadingDialogContextValue>(
  DEFAULT_DIALOG_CONTEXT,
);

export function useReadingDialogContext(): ReadingDialogContextValue {
  return useContext(ReadingDialogContext);
}

/**
 * Derives a unique, StrictMode-safe host generation identifier per dialog
 * instance, open/close cycle, and remount sequence (no ref mutations in render
 * or state updaters).
 */
export function useDialogGeneration(
  open: boolean,
  variant: ReadingExperimentVariant,
): {
  readonly dialogInstanceId: string;
  readonly remountSeq: number;
  readonly remountDialog: () => void;
} {
  const reactId = useId();
  const [gen, setGen] = useState(() => ({
    prevOpen: open,
    openSeq: open ? 1 : 0,
    remountSeq: 0,
  }));

  if (open !== gen.prevOpen) {
    setGen((curr) =>
      curr.prevOpen === open
        ? curr
        : {
            prevOpen: open,
            openSeq: open ? curr.openSeq + 1 : curr.openSeq,
            remountSeq: curr.remountSeq,
          },
    );
  }

  const remountDialog = useCallback(() => {
    setGen((curr) => ({
      ...curr,
      remountSeq: curr.remountSeq + 1,
    }));
  }, []);

  return {
    dialogInstanceId: `settings-${variant}-${reactId}-${gen.openSeq}-${gen.remountSeq}`,
    remountSeq: gen.remountSeq,
    remountDialog,
  };
}
