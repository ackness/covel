import type { ComponentRenderer } from "@json-render/react";
import { useId } from "react";
import { useStateStore } from "@json-render/react";
import { useTranslation } from "react-i18next";
import { Minus, Plus } from "lucide-react";
import { clsx } from "clsx";
import { useI18nResolver } from "./helpers.js";

export interface FormBudgetFieldSpec {
  readonly name: string;
  readonly base?: number;
  readonly weight?: number;
  /** costs[i] is the total cost of the value base + i; overrides weight. */
  readonly costs?: readonly number[];
}

export interface FormBudgetSpec {
  readonly total: number;
  readonly mode?: "exact" | "max";
  readonly label?: string;
  readonly fields: readonly FormBudgetFieldSpec[];
  readonly statePrefix?: string;
}

function parseBudgetSpec(raw: unknown): FormBudgetSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.total !== "number" ||
    !Number.isFinite(record.total) ||
    record.total < 0 ||
    !Array.isArray(record.fields) ||
    record.fields.length === 0
  ) {
    return null;
  }
  const fields: FormBudgetFieldSpec[] = [];
  for (const item of record.fields) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (typeof entry.name !== "string" || !entry.name) return null;
    const base =
      typeof entry.base === "number" && Number.isFinite(entry.base)
        ? entry.base
        : 0;
    const weight =
      typeof entry.weight === "number" &&
      Number.isFinite(entry.weight) &&
      entry.weight > 0
        ? entry.weight
        : 1;
    const costs =
      Array.isArray(entry.costs) &&
      entry.costs.length > 0 &&
      entry.costs.every(
        (cost) =>
          typeof cost === "number" && Number.isFinite(cost) && cost >= 0,
      )
        ? (entry.costs as number[])
        : undefined;
    fields.push({
      name: entry.name,
      base,
      weight,
      ...(costs ? { costs } : {}),
    });
  }
  return {
    total: record.total,
    mode: record.mode === "max" ? "max" : "exact",
    label: typeof record.label === "string" ? record.label : undefined,
    fields,
    statePrefix:
      typeof record.statePrefix === "string" ? record.statePrefix : "/form/",
  };
}

/**
 * Points a field holding `value` uses. A cost table is read at the nearest
 * entry (values outside it cost what its first or last entry does, since the
 * field's own min and max keep values in range); otherwise the cost is linear.
 */
function fieldCost(field: FormBudgetFieldSpec, value: number): number {
  const base = field.base ?? 0;
  if (field.costs) {
    const index = Math.min(
      field.costs.length - 1,
      Math.max(0, Math.round(value - base)),
    );
    return field.costs[index] ?? 0;
  }
  return (value - base) * (field.weight ?? 1);
}

function computeBudgetUsage(
  budget: FormBudgetSpec,
  get: (path: string) => unknown,
): { spent: number; remaining: number } {
  const prefix = budget.statePrefix ?? "/form/";
  let spent = 0;
  for (const field of budget.fields) {
    const path = field.name.startsWith("/")
      ? field.name
      : `${prefix}${field.name}`;
    const raw = get(path);
    const numeric =
      typeof raw === "number" && Number.isFinite(raw) ? raw : (field.base ?? 0);
    spent += fieldCost(field, numeric);
  }
  const roundedSpent = Math.round(spent * 1e6) / 1e6;
  const remaining = Math.round((budget.total - roundedSpent) * 1e6) / 1e6;
  return { spent: roundedSpent, remaining };
}

/** FormBudget — live remaining-points / resource-pool readout bound to form state. */
export const FormBudget: ComponentRenderer = ({ element }) => {
  const { t } = useTranslation();
  const resolve = useI18nResolver();
  const { get } = useStateStore();
  const budget = parseBudgetSpec(element.props);
  if (!budget) return null;

  const { spent, remaining } = computeBudgetUsage(budget, get);
  const label = resolve(budget.label) || t("form.remainingPoints");
  const isOver = remaining < 0;
  const isComplete = remaining === 0;
  const ratio =
    budget.total > 0
      ? Math.min(100, Math.max(0, (spent / budget.total) * 100))
      : 100;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="form-budget"
      className={clsx(
        "rounded-(--radius-control) border px-3.5 py-2.5 space-y-2 transition-colors",
        isOver
          ? "border-destructive/60 bg-destructive/10"
          : isComplete
            ? "border-(--accent-success)/50 bg-(--accent-success)/10"
            : "border-border bg-muted/40",
      )}
    >
      <div className="flex items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-medium text-foreground">{label}</span>
          {isComplete && (
            <span className="text-[11px] font-medium text-(--accent-success)">
              {t("form.budgetComplete")}
            </span>
          )}
          {isOver && (
            <span className="text-[11px] font-medium text-destructive">
              {t("form.budgetOver", { count: Math.abs(remaining) })}
            </span>
          )}
        </div>
        <span
          data-testid="form-budget-remaining"
          className={clsx(
            "font-mono text-sm font-semibold tabular-nums shrink-0",
            isOver
              ? "text-destructive"
              : isComplete
                ? "text-(--accent-success)"
                : "text-foreground",
          )}
        >
          {remaining} / {budget.total}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-border/60">
        <div
          className={clsx(
            "h-full transition-all duration-150",
            isOver
              ? "bg-destructive"
              : isComplete
                ? "bg-(--accent-success)"
                : "bg-(--accent-primary)",
          )}
          style={{ width: `${ratio}%` }}
        />
      </div>
    </div>
  );
};

// ── Message Components (for chat area rendering) ─────────────────

/** Prose — renders narrative text as styled paragraphs. */
export const Prose: ComponentRenderer = ({ element }) => {
  const content = (element.props?.content as string) ?? "";
  const paragraphs = content.split(/\n\n+/).filter(Boolean);

  return (
    <div className="ui-narrative space-y-5 max-w-(--story-max-width)">
      {paragraphs.map((p, i) => (
        <p key={i}>
          {p.split(/(\*\*[^*]+\*\*)/).map((segment, j) =>
            segment.startsWith("**") && segment.endsWith("**") ? (
              <strong key={j} className="font-semibold">
                {segment.slice(2, -2)}
              </strong>
            ) : (
              segment
            ),
          )}
        </p>
      ))}
    </div>
  );
};

/** PlayerMessage — renders player's input message (right-aligned bubble).
 *  In Paper, follows Variant A's editorial "YOU" convention: left-aligned
 *  with a 2px accent bar and a mono uppercase eyebrow. */
export const PlayerMessage: ComponentRenderer = ({ element }) => {
  const { t } = useTranslation();
  const content = (element.props?.content as string) ?? "";
  return (
    <div className="ui-player-message-row flex justify-end">
      <div className="ui-message-player max-w-[80%] px-4 py-2.5 text-sm leading-relaxed">
        <span className="ui-eyebrow mb-1 block text-primary">
          {t("interaction.playerLabel", "You")}
        </span>
        <span className="text-[14px] leading-[1.6]">{content}</span>
      </div>
    </div>
  );
};

/** Alert — renders notifications (info, success, warning, error). */
export const Alert: ComponentRenderer = ({ element }) => {
  const resolve = useI18nResolver();
  const level = (element.props?.level as string) ?? "info";
  const title = resolve(element.props?.title);
  const message = resolve(element.props?.message);

  const toneMap: Record<string, "success" | "warning" | "danger" | "info"> = {
    success: "success",
    warning: "warning",
    error: "danger",
    info: "info",
  };
  const textColorMap: Record<string, string> = {
    success: "text-(--accent-success)",
    warning: "text-(--accent-warning)",
    error: "text-(--accent-danger)",
    info: "text-(--accent-secondary)",
  };

  return (
    <div
      role={level === "error" || level === "warning" ? "alert" : "status"}
      className="ui-band text-sm"
      data-tone={toneMap[level]}
    >
      {title && (
        <div
          className={clsx(
            "ui-eyebrow font-medium text-[11px] mb-1",
            textColorMap[level],
          )}
        >
          {title}
        </div>
      )}
      {message && (
        <div className="text-[13px] leading-[1.55] text-foreground/90">
          {message}
        </div>
      )}
    </div>
  );
};

/** FormField — a single form field (text input or select). */
export const FormField: ComponentRenderer = ({ element, bindings }) => {
  const { t } = useTranslation();
  const resolve = useI18nResolver();
  const fieldId = useId();
  const fieldType = (element.props?.fieldType as string) ?? "text";
  const label = resolve(element.props?.label);
  const description = resolve(element.props?.description);
  const placeholder = resolve(element.props?.placeholder);
  const required = element.props?.required as boolean;
  const options = element.props?.options as
    Array<{ value: string; label: unknown }> | undefined;
  const rawValue = element.props?.value;
  const value =
    typeof rawValue === "string" || typeof rawValue === "number"
      ? rawValue
      : "";
  const disabled = element.props?.disabled as boolean;
  const min =
    typeof element.props?.min === "number" && Number.isFinite(element.props.min)
      ? element.props.min
      : undefined;
  const max =
    typeof element.props?.max === "number" && Number.isFinite(element.props.max)
      ? element.props.max
      : undefined;
  const step =
    typeof element.props?.step === "number" &&
    Number.isFinite(element.props.step) &&
    element.props.step > 0
      ? element.props.step
      : undefined;
  const explicitControl = element.props?.control as
    "input" | "stepper" | "slider" | undefined;
  const fieldName =
    typeof element.props?.fieldName === "string"
      ? element.props.fieldName
      : undefined;
  const budget = parseBudgetSpec(element.props?.budget);
  // The server's refusal for this field, shown under it.
  const error =
    typeof element.props?.error === "string" && element.props.error
      ? element.props.error
      : undefined;
  const errorId = `${fieldId}-error`;
  const descId = `${fieldId}-desc`;
  const { get, set } = useStateStore();
  const bindPath = bindings?.value;

  const effectiveStep = step ?? 1;
  const numericValue =
    typeof rawValue === "number" && Number.isFinite(rawValue)
      ? rawValue
      : (min ?? 0);
  const numberControl: "input" | "stepper" | "slider" =
    explicitControl ??
    (fieldType === "number" &&
    !disabled &&
    min !== undefined &&
    max !== undefined &&
    Number.isInteger(min) &&
    Number.isInteger(max) &&
    Number.isInteger(effectiveStep)
      ? "stepper"
      : "input");

  const budgetFieldEntry =
    budget && fieldName
      ? budget.fields.find((entry) => entry.name === fieldName)
      : undefined;
  const budgetRemaining =
    budget && budgetFieldEntry
      ? computeBudgetUsage(budget, get).remaining
      : undefined;
  const nextCost = budgetFieldEntry
    ? fieldCost(budgetFieldEntry, numericValue + effectiveStep) -
      fieldCost(budgetFieldEntry, numericValue)
    : 0;

  const canDecrement =
    !disabled && (min === undefined || numericValue - effectiveStep >= min);
  const canIncrement =
    !disabled &&
    (max === undefined || numericValue + effectiveStep <= max) &&
    (budgetRemaining === undefined || budgetRemaining + 1e-9 >= nextCost);

  const adjustNumber = (delta: number) => {
    if (!bindPath || disabled) return;
    let next = Math.round((numericValue + delta) * 1e6) / 1e6;
    if (min !== undefined && next < min) next = min;
    if (max !== undefined && next > max) next = max;
    set(bindPath, next);
  };

  const fieldCls = clsx(
    "ui-input-shell w-full bg-background border px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring disabled:opacity-50 text-foreground placeholder:text-muted-foreground",
    error ? "border-destructive" : "border-border",
  );
  const describedBy =
    [description ? descId : undefined, error ? errorId : undefined]
      .filter(Boolean)
      .join(" ") || undefined;
  const errorProps = {
    "aria-invalid": error ? true : undefined,
    "aria-required": required || undefined,
    "aria-describedby": describedBy,
  };

  return (
    <div className="space-y-1.5">
      <span className="flex items-baseline justify-between gap-2">
        <label
          htmlFor={fieldId}
          className="ui-eyebrow text-xs text-muted-foreground"
        >
          {label}
          {required && (
            <span aria-hidden="true" className="text-destructive ml-0.5">
              *
            </span>
          )}
        </label>
        {fieldType === "number" && min !== undefined && max !== undefined && (
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {min}–{max}
          </span>
        )}
      </span>
      {description && (
        <p id={descId} className="text-xs leading-snug text-muted-foreground">
          {description}
        </p>
      )}
      {fieldType === "select" && options ? (
        <select
          id={fieldId}
          required={required}
          value={value}
          onChange={(e) => bindPath && set(bindPath, e.target.value)}
          disabled={disabled}
          className={fieldCls}
          {...errorProps}
        >
          <option value="">
            {placeholder ?? t("form.selectPrefix", { label })}
          </option>
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {resolve(opt.label) || opt.value}
            </option>
          ))}
        </select>
      ) : fieldType === "textarea" ? (
        <textarea
          id={fieldId}
          value={value}
          required={required}
          disabled={disabled}
          placeholder={placeholder}
          className={fieldCls}
          onChange={(e) => bindPath && set(bindPath, e.target.value)}
          {...errorProps}
        />
      ) : fieldType === "checkbox" ? (
        <span className="inline-flex min-h-6 min-w-6 items-center">
          <input
            id={fieldId}
            type="checkbox"
            checked={rawValue === true || rawValue === "true"}
            disabled={disabled}
            onChange={(e) => bindPath && set(bindPath, e.target.checked)}
            className="h-4 w-4 rounded-(--radius-control) border border-border accent-(--accent-primary) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            {...errorProps}
          />
        </span>
      ) : fieldType === "number" && numberControl === "stepper" && !disabled ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label={t("form.decrease", { label })}
            disabled={!canDecrement}
            onClick={() => adjustNumber(-effectiveStep)}
            className="ui-input-shell flex h-9 w-9 shrink-0 items-center justify-center rounded-(--radius-control) border border-border bg-background text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 disabled:cursor-not-allowed touch-manipulation"
          >
            <Minus className="h-4 w-4" aria-hidden="true" />
          </button>
          <input
            id={fieldId}
            type="number"
            min={min}
            max={max}
            step={step}
            required={required}
            value={value}
            onChange={(e) =>
              bindPath &&
              set(
                bindPath,
                e.target.value !== "" ? e.target.valueAsNumber : e.target.value,
              )
            }
            placeholder={placeholder}
            disabled={disabled}
            className={clsx(fieldCls, "text-center font-mono tabular-nums")}
            {...errorProps}
          />
          <button
            type="button"
            aria-label={t("form.increase", { label })}
            disabled={!canIncrement}
            onClick={() => adjustNumber(effectiveStep)}
            className="ui-input-shell flex h-9 w-9 shrink-0 items-center justify-center rounded-(--radius-control) border border-border bg-background text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 disabled:cursor-not-allowed touch-manipulation"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ) : fieldType === "number" && numberControl === "slider" && !disabled ? (
        <div className="flex items-center gap-3">
          <input
            id={fieldId}
            type="range"
            min={min}
            max={max}
            step={effectiveStep}
            value={numericValue}
            onChange={(e) => bindPath && set(bindPath, e.target.valueAsNumber)}
            className="flex-1 accent-(--accent-primary) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            {...errorProps}
          />
          <input
            type="number"
            aria-label={t("settings.sliderNumericLabel", "{{label}} value", {
              label,
            })}
            min={min}
            max={max}
            step={step}
            required={required}
            value={value}
            onChange={(e) =>
              bindPath &&
              set(
                bindPath,
                e.target.value !== "" ? e.target.valueAsNumber : e.target.value,
              )
            }
            disabled={disabled}
            className={clsx(
              fieldCls,
              "w-20 shrink-0 text-center font-mono tabular-nums",
            )}
            {...errorProps}
          />
        </div>
      ) : (
        <input
          id={fieldId}
          type={fieldType === "number" ? "number" : "text"}
          min={min}
          max={max}
          step={step}
          required={required}
          value={value}
          onChange={(e) =>
            bindPath &&
            set(
              bindPath,
              fieldType === "number" && e.target.value !== ""
                ? e.target.valueAsNumber
                : e.target.value,
            )
          }
          placeholder={placeholder}
          disabled={disabled}
          className={fieldCls}
          {...errorProps}
        />
      )}
      {error && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
};

/** SubmitButton — styled form submit button with disabled state. */
export const SubmitButton: ComponentRenderer = ({ element, emit }) => {
  const resolve = useI18nResolver();
  const label = resolve(element.props?.label);
  const disabled = element.props?.disabled as boolean;

  return (
    <button
      type="button"
      data-testid="interaction-submit"
      onClick={() => emit("click")}
      disabled={disabled}
      className={clsx(
        "ui-form-submit w-full py-3 text-sm font-medium rounded-(--radius-control) transition-colors tracking-[0.04em] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        disabled
          ? "bg-muted text-muted-foreground cursor-not-allowed"
          : "bg-foreground text-(--surface-page) hover:opacity-90",
      )}
    >
      {label}
    </button>
  );
};
