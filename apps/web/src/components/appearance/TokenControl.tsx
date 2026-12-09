import { importCssImages } from "@/lib/import-image.js";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import { resolveI18nText } from "@covel/shared";
import { toSwatchHex, isValidCssColor } from "@/theme-system/color.js";
import type { ThemeScheme } from "@/theme-system/types.js";
import type { AppearanceOverrides } from "@/theme-system/overrides.js";
import {
  formatLength,
  parseLength,
  FONT_STACKS,
  type TokenSpec,
} from "@/theme-system/token-schema.js";

/** How long the control stays quiet before writing through to the store. */
const COMMIT_DELAY_MS = 200;

interface TokenControlProps {
  readonly spec: TokenSpec;
  readonly scheme: ThemeScheme;
  /** Value from the theme when nothing is overridden. */
  readonly themeDefault: string;
  /** Player override, or null when the theme value is in effect. */
  readonly override: string | null;
  readonly onCommit: (value: string) => void | Promise<void>;
  readonly onReset: () => void | Promise<void>;
  readonly onError?: () => void;
  /** Read after a commit settles, before React has necessarily rendered it. */
  readonly readOverride?: () => string | null;
  /** A store refresh can repaint even when this token's scalar is unchanged. */
  readonly overrideSnapshot?: AppearanceOverrides;
}

/**
 * Drag-to-preview, commit-on-settle.
 *
 * A range input fires on every frame; persisting each one would write
 * localStorage 60×/second. So the draft paints straight onto `<html>` for
 * instant feedback and only the settled value reaches the store — which then
 * re-applies the exact same property, making the handoff invisible.
 */
function useLiveValue(
  spec: TokenSpec,
  scheme: ThemeScheme,
  committed: string,
  override: string | null,
  onCommit: (value: string) => void | Promise<void>,
  onReset: () => void | Promise<void>,
  onError?: () => void,
  readOverride?: () => string | null,
  overrideSnapshot?: AppearanceOverrides,
) {
  const [draft, setDraft] = useState<string | null>(null);
  const live = useRef<{
    edit: number;
    draft: string | null;
    saving: boolean;
    active: boolean;
  }>({ edit: 0, draft: null, saving: false, active: false });
  const saved = useRef({ override, readOverride });
  saved.current = { override, readOverride };
  const pending = useRef<{
    timer: ReturnType<typeof setTimeout>;
    commit: () => void;
  } | null>(null);
  const cancel = useCallback(() => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  }, []);
  const flush = useCallback(() => {
    const commit = pending.current?.commit;
    cancel();
    commit?.();
  }, [cancel]);

  // Each scheme/mount owns its callbacks. Cleanup still saves a pending edit
  // in its original scheme, but its eventual rejection cannot paint a new one.
  useEffect(() => {
    const scope = { edit: 0, draft: null, saving: false, active: true };
    live.current = scope;
    setDraft(null);
    return () => {
      scope.active = false;
      flush();
    };
  }, [scheme, flush]);

  useEffect(() => {
    // An earlier save/rollback may change committed while a newer preview is
    // still pending. Only that preview's own terminal callback may discard it.
    if (live.current.draft !== null) {
      if (!/https?:/i.test(live.current.draft))
        document.documentElement.style.setProperty(
          spec.name,
          live.current.draft,
        );
      return;
    }
    if (live.current.saving) return;
    cancel();
    setDraft(null);
  }, [committed, overrideSnapshot, spec.name, cancel]);

  function paint(value: string | null): void {
    if (value === null)
      document.documentElement.style.removeProperty(spec.name);
    else document.documentElement.style.setProperty(spec.name, value);
  }

  function persist(operation: () => void | Promise<void>, edit: number): void {
    const scope = live.current;
    scope.saving = true;
    let result: void | Promise<void>;
    try {
      result = operation();
    } catch (error) {
      result = Promise.reject(error);
    }
    void Promise.resolve(result).then(
      () => {
        if (!scope.active || scope.edit !== edit) return;
        scope.saving = false;
        scope.draft = null;
        setDraft(null);
        // A fulfilled helper can ignore or normalize the draft without a
        // store notification. Paint the confirmed value, not the preview.
        const latest = saved.current;
        paint(latest.readOverride ? latest.readOverride() : latest.override);
      },
      () => {
        if (!scope.active) return;
        onError?.();
        if (scope.edit !== edit) {
          // Store rollback subscribers may have repainted the confirmed value.
          // Restore the newer preview, never the failed edit's old baseline.
          if (scope.draft !== null || scope.saving) paint(scope.draft);
          return;
        }
        scope.saving = false;
        scope.draft = null;
        setDraft(null);
        const latest = saved.current;
        paint(latest.readOverride ? latest.readOverride() : latest.override);
      },
    );
  }

  function preview(next: string): void {
    const edit = ++live.current.edit;
    live.current.draft = next;
    setDraft(next);
    if (!/https?:/i.test(next)) paint(next);
    cancel();
    pending.current = {
      timer: setTimeout(flush, COMMIT_DELAY_MS),
      commit: () => {
        const scope = live.current;
        persist(
          () =>
            /https:/i.test(next)
              ? importCssImages(next).then((imported) => {
                  if (scope.edit === edit) return onCommit(imported);
                })
              : onCommit(next),
          edit,
        );
      },
    };
  }

  function reset(): void {
    cancel();
    const edit = ++live.current.edit;
    live.current.draft = null;
    setDraft(null);
    paint(null);
    persist(onReset, edit);
  }

  return { value: draft ?? committed, preview, flush, reset };
}

export function TokenControl({
  spec,
  scheme,
  themeDefault,
  override,
  onCommit,
  onReset,
  onError,
  readOverride,
  overrideSnapshot,
}: TokenControlProps) {
  const { t, i18n } = useTranslation();
  const committed = override ?? themeDefault;
  const { value, preview, flush, reset } = useLiveValue(
    spec,
    scheme,
    committed,
    override,
    onCommit,
    onReset,
    onError,
    readOverride,
    overrideSnapshot,
  );
  const resetToken = reset;
  const label = resolveI18nText(spec.label, i18n.language) ?? spec.name;
  const labelId = useId();
  const hint = spec.hint ? resolveI18nText(spec.hint, i18n.language) : null;

  return (
    // Deliberately not `.ui-band`: that atom is display:block and paints an
    // accent bar per row, which reads as noise across 45 stacked controls.
    <div
      onBlur={flush}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-(--rule-color) py-3 last:border-b-0"
    >
      <div className="min-w-0 flex-[1_1_9rem] space-y-0.5">
        <div className="flex items-center gap-1.5">
          {override !== null && (
            <span
              aria-hidden
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ background: "var(--accent-primary)" }}
            />
          )}
          <span id={labelId} className="wrap-break-word text-sm font-medium">
            {label}
          </span>
        </div>
        {hint && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {hint}
          </p>
        )}
      </div>

      <div className="flex max-w-full min-w-0 items-center gap-1.5">
        <TokenInput
          spec={spec}
          value={value}
          label={label}
          labelId={labelId}
          onPreview={preview}
          onReset={resetToken}
        />
        <button
          type="button"
          onClick={resetToken}
          disabled={override === null}
          aria-label={t("appearance.resetToken")}
          title={t("appearance.resetToken")}
          className="shrink-0 p-1 text-muted-foreground transition-opacity hover:text-foreground disabled:pointer-events-none disabled:opacity-0"
        >
          <RotateCcw className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

interface TokenInputProps {
  readonly spec: TokenSpec;
  readonly value: string;
  readonly label: string;
  readonly labelId: string;
  readonly onPreview: (value: string) => void;
  readonly onReset: () => void;
}

function TokenInput({
  spec,
  value,
  label,
  labelId,
  onPreview,
  onReset,
}: TokenInputProps) {
  switch (spec.control) {
    case "color":
      return (
        <ColorInput
          value={value}
          label={label}
          labelId={labelId}
          onPreview={onPreview}
        />
      );
    case "length":
      return (
        <LengthInput
          spec={spec}
          value={value}
          label={label}
          labelId={labelId}
          onPreview={onPreview}
        />
      );
    case "number":
      return (
        <NumberInput
          spec={spec}
          value={value}
          labelId={labelId}
          onPreview={onPreview}
        />
      );
    case "font":
      return (
        <PresetInput
          value={value}
          label={label}
          labelId={labelId}
          onPreview={onPreview}
          onReset={onReset}
          options={spec.options ?? FONT_STACKS}
          previewFont
        />
      );
    case "css":
      return (
        <PresetInput
          value={value}
          label={label}
          labelId={labelId}
          onPreview={onPreview}
          onReset={onReset}
          options={spec.options ?? []}
        />
      );
    case "select":
    default:
      return (
        <SelectInput
          spec={spec}
          value={value}
          labelId={labelId}
          onPreview={onPreview}
        />
      );
  }
}

const FIELD_CLASS =
  "border border-(--rule-color) bg-(--surface-page) px-2 py-1 text-[11px] font-mono outline-none focus:ring-1 focus:ring-(--accent-primary) rounded-(--radius-control)";

function ColorInput({
  value,
  label,
  labelId,
  onPreview,
}: {
  value: string;
  label: string;
  labelId: string;
  onPreview: (value: string) => void;
}) {
  const { t } = useTranslation();
  const errorId = useId();
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const swatch = toSwatchHex(value) ?? "#000000";
  const valid = !text.trim() || isValidCssColor(text);
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <input
          type="color"
          value={swatch}
          onChange={(event) => onPreview(event.target.value)}
          aria-label={t("appearance.colorPickerAria", {
            label,
            defaultValue: "{{label}} — color picker",
          })}
          className="h-6 w-8 cursor-pointer rounded-(--radius-control) border border-(--rule-color) bg-transparent p-0.5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-(--accent-primary)"
        />
        <input
          type="text"
          value={text}
          aria-labelledby={labelId}
          aria-invalid={valid ? undefined : true}
          aria-describedby={valid ? undefined : errorId}
          spellCheck={false}
          onChange={(event) => {
            setText(event.target.value);
            // Only push valid colours through; an in-progress "oklch(" must not
            // wipe the live value mid-keystroke.
            if (isValidCssColor(event.target.value))
              onPreview(event.target.value);
          }}
          className={`${FIELD_CLASS} w-40 ${valid ? "" : "border-(--accent-danger) text-(--accent-danger) focus:ring-(--accent-danger)"}`}
        />
      </div>
      {!valid && (
        <p
          id={errorId}
          role="alert"
          className="text-right text-[11px] leading-snug text-(--accent-danger)"
        >
          {t(
            "appearance.colorInvalid",
            "Enter a valid CSS color (e.g. #1a2b3c or oklch(60% 0.1 240)).",
          )}
        </p>
      )}
    </div>
  );
}

function LengthInput({
  spec,
  value,
  label,
  labelId,
  onPreview,
}: {
  spec: TokenSpec;
  value: string;
  label: string;
  labelId: string;
  onPreview: (value: string) => void;
}) {
  const { t } = useTranslation();
  const unit = spec.unit ?? "rem";
  const min = spec.min ?? 0;
  const max = spec.max ?? 1;
  const step = spec.step ?? 0.05;
  const parsed = parseLength(value, unit);
  // A computed value in another unit (or a clamp()) cannot drive a slider;
  // the text field still accepts it verbatim.
  const amount = parsed ?? min;

  return (
    <div className="flex items-center gap-2">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={amount}
        aria-label={t("appearance.sliderAria", {
          label,
          defaultValue: "{{label}} — slider",
        })}
        disabled={parsed === null}
        onChange={(event) =>
          onPreview(formatLength(Number(event.target.value), unit))
        }
        className="w-28 accent-(--accent-primary)"
      />
      <input
        type="text"
        value={value}
        aria-labelledby={labelId}
        spellCheck={false}
        onChange={(event) => onPreview(event.target.value)}
        className={`${FIELD_CLASS} w-20 text-center`}
      />
    </div>
  );
}

function NumberInput({
  spec,
  value,
  labelId,
  onPreview,
}: {
  spec: TokenSpec;
  value: string;
  labelId: string;
  onPreview: (value: string) => void;
}) {
  const min = spec.min ?? 0;
  const max = spec.max ?? 1;
  const step = spec.step ?? 0.05;
  const numeric = Number(value);
  const amount = Number.isFinite(numeric) ? numeric : min;

  return (
    <div className="flex items-center gap-2">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={amount}
        aria-labelledby={labelId}
        onChange={(event) => onPreview(event.target.value)}
        className="w-28 accent-(--accent-primary)"
      />
      <span className={`${FIELD_CLASS} w-20 text-center tabular-nums`}>
        {Number(amount.toFixed(3))}
      </span>
    </div>
  );
}

function SelectInput({
  spec,
  value,
  labelId,
  onPreview,
}: {
  spec: TokenSpec;
  value: string;
  labelId: string;
  onPreview: (value: string) => void;
}) {
  const { i18n } = useTranslation();
  const options = spec.options ?? [];
  const known = options.some((option) => option.value === value.trim());

  return (
    <select
      aria-labelledby={labelId}
      value={known ? value.trim() : ""}
      onChange={(event) => onPreview(event.target.value)}
      className={`${FIELD_CLASS} w-40`}
    >
      {!known && <option value="">{value || "—"}</option>}
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {resolveI18nText(option.label, i18n.language) ?? option.value}
        </option>
      ))}
    </select>
  );
}

/**
 * Preset dropdown paired with a free-text field: the list covers the common
 * choices, the field keeps every CSS value the token legally accepts (a font
 * stack the player has installed, a `url(...)` backdrop).
 *
 * The empty option means "follow the theme" and clears the override rather
 * than writing one. A theme's own value is a resolved stack that will rarely
 * string-match a preset, so the dropdown is a chooser, not a readout — the
 * text field is what shows what is actually in effect.
 */
function PresetInput({
  value,
  label,
  labelId,
  onPreview,
  onReset,
  options,
  previewFont = false,
}: {
  value: string;
  label: string;
  labelId: string;
  onPreview: (value: string) => void;
  onReset: () => void;
  options: readonly { value: string; label: unknown }[];
  previewFont?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const matched = options.find((option) => option.value === value.trim());

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <select
        aria-label={t("appearance.presetAria", {
          label,
          defaultValue: "{{label}} — preset",
        })}
        value={matched?.value ?? ""}
        onChange={(event) => {
          if (!event.target.value) {
            onReset();
            return;
          }
          onPreview(event.target.value);
        }}
        className={`${FIELD_CLASS} w-36 max-w-full min-w-0 flex-[1_1_7rem]`}
      >
        <option value="">{t("appearance.followTheme")}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {resolveI18nText(option.label as never, i18n.language) ??
              option.value}
          </option>
        ))}
      </select>
      <input
        type="text"
        aria-labelledby={labelId}
        value={text}
        spellCheck={false}
        onChange={(event) => {
          setText(event.target.value);
          onPreview(event.target.value);
        }}
        style={previewFont ? { fontFamily: value } : undefined}
        className={`${FIELD_CLASS} w-40 max-w-full min-w-0 flex-[1_1_8rem]`}
      />
    </div>
  );
}
