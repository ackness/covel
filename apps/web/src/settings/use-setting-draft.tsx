import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button.js";

interface DraftState {
  identity: string;
  observed: string;
  saved: string;
  base: string;
  draft: string;
  pending: readonly { value: string }[];
}

function initialDraft(value: string, identity: string): DraftState {
  return {
    identity,
    observed: value,
    saved: value,
    base: value,
    draft: value,
    pending: [],
  };
}

function reconcile(state: DraftState): DraftState {
  if (
    state.pending.length === 0 &&
    (state.draft === state.base || state.draft === state.saved)
  ) {
    return { ...state, base: state.saved, draft: state.saved };
  }
  return state;
}

/** Keep an unfinished edit visible when another window changes its base. */
export function useSettingDraft(value: string, identity = "") {
  const [state, setState] = useState(() => initialDraft(value, identity));
  if (state.identity !== identity) {
    setState(initialDraft(value, identity));
  } else if (state.observed !== value) {
    setState(reconcile({ ...state, observed: value, saved: value }));
  }
  const conflict =
    state.base !== state.saved &&
    state.draft !== state.saved &&
    !state.pending.some((submission) => submission.value === state.saved);

  const commit = async (save: (next: string) => Promise<boolean>) => {
    if (conflict) return;
    const next = state.draft.trim();
    const latest = state.pending.at(-1)?.value ?? state.saved;
    if (next === latest) {
      setDraft(next);
      return;
    }
    const submission = { value: next };
    setState((previous) => ({
      ...previous,
      draft: next,
      pending: [...previous.pending, submission],
    }));
    let saved = false;
    try {
      saved = await save(next);
    } finally {
      setState((previous) => {
        if (!previous.pending.includes(submission)) return previous;
        return reconcile({
          ...previous,
          // Save confirmation may arrive before or after the prop echoes; advance base only on success.
          saved:
            saved && previous.saved === previous.base ? next : previous.saved,
          base: saved ? next : previous.base,
          pending: previous.pending.filter((item) => item !== submission),
        });
      });
    }
  };
  const setDraft = (draft: string) =>
    setState((previous) => reconcile({ ...previous, draft }));
  return {
    draft: state.draft,
    conflict,
    commit,
    setDraft,
    reset: () =>
      setState((previous) => ({
        ...previous,
        base: previous.saved,
        draft: previous.saved,
        pending: [],
      })),
  };
}

export function SettingsDraftConflict({ onReload }: { onReload: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="space-y-2 text-xs text-destructive">
      <p>
        {t("settings.draftConflict", {
          defaultValue:
            "This setting changed in another window. Your draft has been kept. Reload the saved value before editing again.",
        })}
      </p>
      <Button type="button" variant="outline" size="sm" onClick={onReload}>
        {t("settings.reloadSavedValue", { defaultValue: "Reload saved value" })}
      </Button>
    </div>
  );
}
