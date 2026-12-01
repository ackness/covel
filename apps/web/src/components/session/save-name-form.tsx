import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MAX_SAVE_NAME_LENGTH } from "@covel/shared/session";
import { Button } from "@/components/ui/button.js";

export function SaveNameForm({
  initialName,
  onSave,
  onCancel,
}: {
  initialName?: string;
  onSave: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initialName ?? "");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);

  async function save() {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setFailed(false);
    try {
      await onSave(draft);
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <form
      className="flex w-full flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label className="flex min-w-0 grow flex-col gap-1 text-xs">
        {t("session.saveName")}
        <input
          autoFocus
          className="ui-input-shell w-full px-2 py-1.5"
          maxLength={MAX_SAVE_NAME_LENGTH}
          value={draft}
          disabled={saving}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <Button size="sm" type="submit" disabled={saving}>
        {t("common.save")}
      </Button>
      <Button
        size="sm"
        type="button"
        variant="ghost"
        disabled={saving}
        onClick={onCancel}
      >
        {t("common.cancel")}
      </Button>
      {failed && (
        <p role="alert" className="w-full text-sm text-destructive">
          {t("session.renameFailed")}
        </p>
      )}
    </form>
  );
}
