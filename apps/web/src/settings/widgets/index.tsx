import { SecretInput } from "@/components/ui/secret-input.js";
import { Switch } from "@/components/ui/switch.js";
import { useSettingsWritable } from "../use-settings-save.js";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff } from "lucide-react";
import type { SettingEntry, WidgetKind } from "@covel/settings";
import { Button } from "@/components/ui/button.js";
import { Label } from "@/components/ui/label.js";
import {
  resolveSettingEntryText,
  resolveSettingOptionText,
  resolveSettingValueText,
} from "../framework-i18n.js";
import {
  useServerSettingState,
  useSetting,
  useSettingOverride,
} from "../use-settings.js";

/** Controls take their shape and colours from the active theme. */
const CONTROL_CLASS =
  "rounded-(--radius-control) border border-(--rule-color) bg-(--surface-page) text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-(--accent-primary) focus:ring-1 focus:ring-(--accent-primary) disabled:cursor-not-allowed disabled:opacity-50";

export interface InheritedSettingValue {
  readonly value: unknown;
  /** The name of what supplies the value, for the player: a world's name. */
  readonly source: string;
}

/**
 * The value in force for a key the player has not set, when it is not the
 * registered default: a world's own default for one of its plugins. The pane
 * that knows the world provides it, keyed by setting key.
 */
export const InheritedSettingValues = createContext<
  ReadonlyMap<string, InheritedSettingValue>
>(new Map());

/** `useSetting`, reading the inherited value while the player has set none. */
function useEffectiveSetting<T>(
  entry: SettingEntry,
): [T, (value: T) => Promise<void>] {
  const [stored, setValue] = useSetting<T>(entry.key);
  const [overridden] = useSettingOverride(entry.key);
  const inherited = useContext(InheritedSettingValues).get(entry.key);
  return [!overridden && inherited ? (inherited.value as T) : stored, setValue];
}

/**
 * A setting the server holds (`scope: "server"`) can be changed only where
 * the server says so, and not before it has answered: the control is locked
 * until then, so it never offers a choice the server would refuse. `note`
 * tells the player why, or that the value is shared.
 */
function useSettingLock(entry: SettingEntry): {
  locked: boolean;
  note: string | null;
} {
  const { t } = useTranslation();
  const writable = useSettingsWritable();
  const state = useServerSettingState(entry.key);
  if (!writable) return { locked: true, note: null };
  if (!state) return { locked: false, note: null };
  if (state.status === "pending") {
    return {
      locked: true,
      note: t(
        "settings.serverSetting.pending",
        "Asking the server for its value…",
      ),
    };
  }
  if (state.status === "unavailable") {
    return {
      locked: true,
      note: t(
        "settings.serverSetting.unavailable",
        "The server did not answer, so this cannot be changed now.",
      ),
    };
  }
  if (!state.settable) {
    return {
      locked: true,
      note:
        state.source === "env"
          ? t(
              "settings.serverSetting.fixedByDeployment",
              "This deployment fixes the value.",
            )
          : t(
              "settings.serverSetting.operatorOnly",
              "The operator of this server sets this.",
            ),
    };
  }
  return {
    locked: false,
    note: t(
      "settings.serverSetting.shared",
      "Saved on the server: every browser that uses it gets the same value.",
    ),
  };
}

function inferWidget(entry: SettingEntry): WidgetKind {
  if (entry.widget) return entry.widget;
  if (entry.backend === "keys" || entry.secret) return "secret";
  if (entry.options) return "select";
  if (typeof entry.default === "boolean") return "toggle";
  if (typeof entry.default === "number") return "number";
  if (typeof entry.default === "string") return "text";
  return "custom";
}

export function SettingWidget({
  entry,
  labelAccessory,
}: {
  entry: SettingEntry;
  labelAccessory?: React.ReactNode;
}) {
  const widget = inferWidget(entry);
  switch (widget) {
    case "toggle":
      return <ToggleWidget entry={entry} />;
    case "select":
      return <SelectWidget entry={entry} />;
    case "slider":
      return <SliderWidget entry={entry} />;
    case "number":
      return <NumberWidget entry={entry} />;
    case "secret":
      return <SecretWidget entry={entry} labelAccessory={labelAccessory} />;
    case "textarea":
      return <TextareaWidget entry={entry} />;
    case "text":
      return <TextWidget entry={entry} />;
    case "custom":
      return <CustomWidgetPlaceholder entry={entry} />;
    case "json":
    default:
      return <JsonWidget entry={entry} />;
  }
}

function FieldShell({
  entry,
  controlId,
  inline = false,
  labelAccessory,
  error,
  children,
}: {
  entry: SettingEntry;
  controlId?: string;
  /** Put the control beside the text instead of under it. */
  inline?: boolean;
  labelAccessory?: React.ReactNode;
  error?: string;
  children:
    React.ReactNode | ((a11y: { describedBy?: string }) => React.ReactNode);
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const description = resolveSettingEntryText(entry, "description", locale);
  const inherited = useContext(InheritedSettingValues).get(entry.key);
  const [overridden] = useSettingOverride(entry.key);
  const lock = useSettingLock(entry);
  const range =
    typeof entry.min === "number" && typeof entry.max === "number"
      ? t("settings.valueRange", {
          min: entry.min.toLocaleString(locale),
          max: entry.max.toLocaleString(locale),
        })
      : "";
  const hasMeta = Boolean(
    description || range || (inherited && !overridden) || lock.note,
  );
  const descId = settingDescriptionId(entry.key);
  const errorId = settingErrorId(entry.key);
  const describedBy =
    [hasMeta ? descId : undefined, error ? errorId : undefined]
      .filter(Boolean)
      .join(" ") || undefined;
  const text = (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Label
          id={settingLabelId(entry.key)}
          htmlFor={controlId}
          className="text-[13px] font-medium leading-snug text-foreground"
        >
          {resolveSettingEntryText(entry, "label", locale)}
        </Label>
        {labelAccessory}
        {!lock.locked && <UseDefaultButton entry={entry} />}
      </div>
      {hasMeta && (
        <div id={descId} className="space-y-1">
          {(description || range) && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {[description, range].filter(Boolean).join(" ")}
            </p>
          )}
          {inherited && !overridden && (
            <p className="text-xs leading-relaxed text-(--accent-primary)">
              {t("settings.followsWorldDefault", { world: inherited.source })}
            </p>
          )}
          {lock.note && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {lock.note}
            </p>
          )}
        </div>
      )}
      {error && (
        <p
          id={errorId}
          role="alert"
          className="text-xs leading-relaxed text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
  const content =
    typeof children === "function" ? children({ describedBy }) : children;
  if (inline) {
    return (
      <div className="flex items-start justify-between gap-4">
        {text}
        {content}
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {text}
      {content}
    </div>
  );
}

/**
 * A value the player set stays in force over a world's or a plugin's default
 * until it is cleared, so every set value needs a way back.
 */
function UseDefaultButton({ entry }: { entry: SettingEntry }) {
  const { t } = useTranslation();
  const [overridden, restoreDefault] = useSettingOverride(entry.key);
  const { locked } = useSettingLock(entry);
  if (!overridden || entry.secret || entry.backend === "keys") return null;
  return (
    <button
      type="button"
      disabled={locked}
      onClick={() => void restoreDefault()}
      className="inline-flex min-h-6 items-center rounded-(--radius-control) text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
    >
      {t("settings.useDefault")}
    </button>
  );
}

/**
 * Edit text locally and write the setting when the field is left. A write per
 * key press validates every half-typed value, so "30" could not become "300"
 * through "3", and each key press saved the whole settings file.
 */
function useDraft(stored: string, commit: (draft: string) => void) {
  const [draft, setDraft] = useState<string | null>(null);
  const latest = useRef({ draft, commit });
  useEffect(() => {
    latest.current = { draft, commit };
  });
  // Escape closes the dialog and unmounts the field without a blur.
  useEffect(
    () => () => {
      const pending = latest.current;
      if (pending.draft !== null) pending.commit(pending.draft);
    },
    [],
  );
  return {
    text: draft ?? stored,
    setDraft,
    flush: () => {
      if (draft === null) return;
      setDraft(null);
      commit(draft);
    },
  };
}

function validateNumberDraft(
  entry: SettingEntry,
  draft: string,
  t: TFunction,
  locale: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (draft.trim() === "") {
    return {
      ok: false,
      error: t("settings.numberRequired", "Enter a number."),
    };
  }
  const value = Number(draft);
  if (!Number.isFinite(value)) {
    return {
      ok: false,
      error: t("settings.numberInvalid", "Enter a valid number."),
    };
  }
  if (typeof entry.min === "number" && value < entry.min) {
    return {
      ok: false,
      error: t("settings.numberMin", "Must be at least {{min}}.", {
        min: entry.min.toLocaleString(locale),
      }),
    };
  }
  if (typeof entry.max === "number" && value > entry.max) {
    return {
      ok: false,
      error: t("settings.numberMax", "Must be at most {{max}}.", {
        max: entry.max.toLocaleString(locale),
      }),
    };
  }
  if (!entry.schema.safeParse(value).success) {
    return {
      ok: false,
      error: t("settings.numberWhole", "Enter a whole number."),
    };
  }
  return { ok: true, value };
}

function useNumberDraft(entry: SettingEntry) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const [value, setValue] = useEffectiveSetting<number>(entry);
  const [draft, setDraftState] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>(undefined);
  const stored = String(value ?? "");
  const latest = useRef({
    draft,
    value,
    setValue,
    entry,
    t,
    locale,
  });
  useEffect(() => {
    latest.current = { draft, value, setValue, entry, t, locale };
  });
  useEffect(() => {
    setDraftState(null);
    setError(undefined);
  }, [value]);
  useEffect(
    () => () => {
      const pending = latest.current;
      if (pending.draft === null) return;
      const check = validateNumberDraft(
        pending.entry,
        pending.draft,
        pending.t,
        pending.locale,
      );
      if (check.ok && check.value !== pending.value) {
        void pending.setValue(check.value);
      }
    },
    [],
  );
  const setDraft = (nextText: string) => {
    setDraftState(nextText);
    if (error) {
      const check = validateNumberDraft(entry, nextText, t, locale);
      if (check.ok) setError(undefined);
    }
  };
  const flush = (explicitDraft?: string) => {
    const raw = explicitDraft ?? draft;
    if (raw === null) return;
    const check = validateNumberDraft(entry, raw, t, locale);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setError(undefined);
    setDraftState(null);
    if (check.value !== value) void setValue(check.value);
  };
  return {
    value,
    text: draft ?? stored,
    error,
    setDraft,
    flush,
  };
}

function blurOnEnter(event: React.KeyboardEvent<HTMLInputElement>): void {
  if (event.key === "Enter") event.currentTarget.blur();
}

function settingControlId(key: string, suffix?: string): string {
  return `setting-${key}${suffix ? `-${suffix}` : ""}`;
}

function settingLabelId(key: string): string {
  return `${settingControlId(key)}-label`;
}

function settingDescriptionId(key: string): string {
  return `${settingControlId(key)}-desc`;
}

function settingErrorId(key: string): string {
  return `${settingControlId(key)}-error`;
}

function TextWidget({ entry }: { entry: SettingEntry }) {
  const [value, setValue] = useEffectiveSetting<string>(entry);
  const controlId = settingControlId(entry.key);
  const draft = useDraft(value ?? "", (text) => {
    if (text !== value) void setValue(text);
  });
  const { locked } = useSettingLock(entry);
  return (
    <FieldShell entry={entry} controlId={controlId}>
      {({ describedBy }) => (
        <input
          id={controlId}
          type="text"
          disabled={locked}
          aria-describedby={describedBy}
          value={draft.text}
          onChange={(e) => draft.setDraft(e.target.value)}
          onBlur={draft.flush}
          onKeyDown={blurOnEnter}
          className={`w-full px-3 py-2 ${CONTROL_CLASS}`}
        />
      )}
    </FieldShell>
  );
}

function NumberWidget({ entry }: { entry: SettingEntry }) {
  const draft = useNumberDraft(entry);
  const controlId = settingControlId(entry.key);
  const { locked } = useSettingLock(entry);
  return (
    <FieldShell entry={entry} controlId={controlId} error={draft.error}>
      {({ describedBy }) => (
        <input
          id={controlId}
          type="number"
          disabled={locked}
          min={entry.min}
          max={entry.max}
          step={entry.step}
          aria-invalid={Boolean(draft.error) || undefined}
          aria-describedby={describedBy}
          value={draft.text}
          onChange={(e) => draft.setDraft(e.target.value)}
          onBlur={() => draft.flush()}
          onKeyDown={blurOnEnter}
          className={`w-40 max-w-full px-3 py-2 font-mono ${CONTROL_CLASS} ${
            draft.error
              ? "border-destructive focus:border-destructive focus:ring-destructive"
              : ""
          }`}
        />
      )}
    </FieldShell>
  );
}

function ToggleWidget({ entry }: { entry: SettingEntry }) {
  const [value, setValue] = useEffectiveSetting<boolean>(entry);
  const controlId = settingControlId(entry.key);
  const { locked } = useSettingLock(entry);
  return (
    <FieldShell entry={entry} controlId={controlId} inline>
      {({ describedBy }) => (
        <Switch
          id={controlId}
          aria-labelledby={settingLabelId(entry.key)}
          aria-describedby={describedBy}
          checked={Boolean(value)}
          disabled={locked}
          onCheckedChange={(next) => void setValue(next)}
          className="mt-0.5 shrink-0"
        />
      )}
    </FieldShell>
  );
}

function SelectWidget({ entry }: { entry: SettingEntry }) {
  const [value, setValue] = useEffectiveSetting<string>(entry);
  const { i18n } = useTranslation();
  const controlId = settingControlId(entry.key);
  const { locked } = useSettingLock(entry);
  const options = entry.options ?? [];
  // A server operator may fix a value the options do not offer.
  const unlisted =
    typeof value === "string" &&
    value !== "" &&
    !options.some((opt) => opt.value === value);
  return (
    <FieldShell entry={entry} controlId={controlId}>
      {({ describedBy }) => (
        <select
          id={controlId}
          value={value ?? ""}
          disabled={locked}
          aria-describedby={describedBy}
          onChange={(e) => void setValue(e.target.value)}
          className={`w-full px-3 py-2 sm:w-72 ${CONTROL_CLASS}`}
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {resolveSettingOptionText(entry, opt, i18n.language)}
            </option>
          ))}
          {unlisted && (
            <option value={value}>
              {resolveSettingValueText(entry, value, i18n.language)}
            </option>
          )}
        </select>
      )}
    </FieldShell>
  );
}

function SliderWidget({ entry }: { entry: SettingEntry }) {
  const { t, i18n } = useTranslation();
  const draft = useNumberDraft(entry);
  const min = entry.min ?? 0;
  const max = entry.max ?? 1;
  const step = entry.step ?? 0.1;
  const rangeId = settingControlId(entry.key);
  const numberId = settingControlId(entry.key, "number");
  const position = draft.text.trim() === "" ? NaN : Number(draft.text);
  const clampedPosition = Number.isFinite(position)
    ? Math.min(max, Math.max(min, position))
    : (draft.value ?? min);
  const { locked } = useSettingLock(entry);
  const label = resolveSettingEntryText(entry, "label", i18n.language);
  return (
    <FieldShell entry={entry} controlId={rangeId} error={draft.error}>
      {({ describedBy }) => (
        <div className="flex items-center gap-2">
          <input
            id={rangeId}
            type="range"
            disabled={locked}
            min={min}
            max={max}
            step={step}
            aria-invalid={Boolean(draft.error) || undefined}
            aria-describedby={describedBy}
            value={clampedPosition}
            onChange={(e) => draft.setDraft(e.target.value)}
            onPointerUp={() => draft.flush()}
            onKeyUp={() => draft.flush()}
            onBlur={() => draft.flush()}
            className="flex-1 accent-(--accent-primary) disabled:cursor-not-allowed disabled:opacity-50"
          />
          <input
            id={numberId}
            aria-label={t("settings.sliderNumericLabel", "{{label}} value", {
              label,
            })}
            type="number"
            disabled={locked}
            min={min}
            max={max}
            step={step}
            aria-invalid={Boolean(draft.error) || undefined}
            aria-describedby={describedBy}
            value={draft.text}
            onChange={(e) => draft.setDraft(e.target.value)}
            onBlur={() => draft.flush()}
            onKeyDown={blurOnEnter}
            className={`w-20 px-2 py-1.5 text-center font-mono ${CONTROL_CLASS} ${
              draft.error
                ? "border-destructive focus:border-destructive focus:ring-destructive"
                : ""
            }`}
          />
        </div>
      )}
    </FieldShell>
  );
}

function SecretWidget({
  entry,
  labelAccessory,
}: {
  entry: SettingEntry;
  labelAccessory?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useSetting<string>(entry.key);
  const [visible, setVisible] = useState(false);
  const { locked } = useSettingLock(entry);
  const controlId = settingControlId(entry.key);
  const draft = useDraft("", (text) => {
    if (text) void setValue(text);
  });
  return (
    <FieldShell
      entry={entry}
      controlId={controlId}
      labelAccessory={labelAccessory}
    >
      {({ describedBy }) => (
        <div className="flex gap-1">
          <SecretInput
            id={controlId}
            type={visible ? "text" : "password"}
            disabled={locked}
            aria-describedby={describedBy}
            value={draft.text}
            onChange={(e) => draft.setDraft(e.target.value)}
            onBlur={draft.flush}
            onKeyDown={blurOnEnter}
            placeholder={
              value
                ? t(
                    "settings.serverManagedKeyPlaceholder",
                    "Configured on this device; enter a value to replace",
                  )
                : "sk-..."
            }
            className={`min-w-0 flex-1 px-3 py-2 font-mono ${CONTROL_CLASS}`}
          />
          {Boolean(value) && (
            <Button
              variant="outline"
              disabled={locked}
              onClick={() => void setValue("")}
              className="shrink-0"
            >
              {t("settings.clear", "Clear")}
            </Button>
          )}
          <Button
            variant="outline"
            size="icon"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setVisible((v) => !v)}
            className="shrink-0"
            aria-label={
              visible ? t("settings.hide", "Hide") : t("settings.show", "Show")
            }
          >
            {visible ? (
              <EyeOff className="w-3.5 h-3.5" />
            ) : (
              <Eye className="w-3.5 h-3.5" />
            )}
          </Button>
        </div>
      )}
    </FieldShell>
  );
}

function TextareaWidget({ entry }: { entry: SettingEntry }) {
  const [value, setValue] = useEffectiveSetting<string>(entry);
  const controlId = settingControlId(entry.key);
  const draft = useDraft(value ?? "", (text) => {
    if (text !== value) void setValue(text);
  });
  const { locked } = useSettingLock(entry);
  return (
    <FieldShell entry={entry} controlId={controlId}>
      {({ describedBy }) => (
        <textarea
          id={controlId}
          disabled={locked}
          aria-describedby={describedBy}
          value={draft.text}
          onChange={(e) => draft.setDraft(e.target.value)}
          onBlur={draft.flush}
          rows={4}
          className={`w-full px-3 py-2 font-mono ${CONTROL_CLASS}`}
        />
      )}
    </FieldShell>
  );
}

function JsonWidget({ entry }: { entry: SettingEntry }) {
  const [value] = useSetting<unknown>(entry.key);
  return (
    <FieldShell entry={entry}>
      <pre className="max-h-48 overflow-auto rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset) p-2 font-mono text-[11px]">
        {JSON.stringify(value, null, 2)}
      </pre>
    </FieldShell>
  );
}

function CustomWidgetPlaceholder({ entry }: { entry: SettingEntry }) {
  // The theme-library widget used to be dispatched here. It now renders inside
  // the Appearance pane, which also filters `ui.themeManager` out of the nav —
  // so this branch had become unreachable.
  const { t } = useTranslation();
  return (
    <FieldShell entry={entry}>
      <div className="rounded-(--radius-control) border border-dashed border-(--rule-color) p-3 text-xs text-muted-foreground">
        {t("settings.customWidgetUnavailable")}
      </div>
    </FieldShell>
  );
}
