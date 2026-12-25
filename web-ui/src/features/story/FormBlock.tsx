import type { Json, ReadableBlock } from "#kernel";
import { RotateCcw, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ActionBar } from "@/components/ActionBar.tsx";
import { NumberStepper } from "@/components/NumberStepper.tsx";
import { SearchField } from "@/components/SearchField.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import type { ChooseHandler } from "./Prose.tsx";

export type ReadableForm = Extract<ReadableBlock, { type: "form" }>;
type FormField = ReadableForm["fields"][number];
type NumberField = Extract<FormField, { kind: "number" }>;
type FormValues = Record<string, string | number>;

const EMPTY_SELECT = "__covel_empty__";

function formPayload(form: ReadableForm, values: FormValues): Json {
  const out: Record<string, Json> = {};
  for (const field of form.fields) {
    out[field.name] = values[field.name] ?? field.value;
  }
  return form.nest ? { ...form.input, [form.nest]: out } : { ...form.input, ...out };
}

function initialValuesOf(fields: readonly FormField[]): FormValues {
  const out: FormValues = {};
  for (const field of fields) out[field.name] = field.value;
  return out;
}

function baselineSignature(form: ReadableForm): string {
  return JSON.stringify([
    form.call,
    form.nest ?? "",
    form.input,
    form.budget ?? null,
    form.fields.map((f) =>
      f.kind === "number"
        ? [f.name, f.kind, f.value, f.min, f.max, f.step, f.base ?? null]
        : f.kind === "select"
          ? [f.name, f.kind, f.value, f.options.map((o) => o.value)]
          : [f.name, f.kind, f.value],
    ),
  ]);
}

function effectiveBounds(field: NumberField, costs?: readonly number[]): { min: number; max: number; start: number } {
  const base = field.base ?? field.min;
  if (!costs) {
    const start = Math.max(field.min, Math.min(field.max, base));
    return { min: field.min, max: field.max, start };
  }
  const min = Math.max(field.min, base);
  const max = Math.max(min, Math.min(field.max, base + costs.length - 1));
  return { min, max, start: min };
}

function fieldCost(field: NumberField, value: number, costs?: readonly number[]): number {
  const base = field.base ?? field.min;
  if (!costs) return value - base;
  if (costs.length === 0) return 0;
  const idx = Math.max(0, Math.min(costs.length - 1, value - base));
  return costs[idx] ?? 0;
}

function formatModifier(score: number): string {
  const mod = Math.floor((score - 10) / 2);
  return mod >= 0 ? `+${mod}` : String(mod);
}

/** Local balanced allocator (round-robin greedy + exact DP fallback) requiring zero server calls. */
function solveBalancedBudget(form: ReadableForm): FormValues {
  const out = initialValuesOf(form.fields);
  const budget = form.budget;
  if (!budget) return out;

  const { total, exact, costs } = budget;
  const nums = form.fields.filter((f): f is NumberField => f.kind === "number");
  for (const f of nums) {
    const { start } = effectiveBounds(f, costs);
    out[f.name] = start;
  }

  let spent = nums.reduce((sum, f) => sum + fieldCost(f, Number(out[f.name]), costs), 0);
  let remaining = total - spent;

  // Balanced round-robin upgrades (always raises the lowest attribute whose next step fits).
  for (let guard = 0; guard < 1000 && remaining > 0; guard++) {
    let best: { field: NumberField; nextVal: number; delta: number; cur: number } | null = null;
    for (const f of nums) {
      const { max } = effectiveBounds(f, costs);
      const cur = Number(out[f.name]);
      const nextVal = cur + f.step;
      if (nextVal > max) continue;
      const delta = fieldCost(f, nextVal, costs) - fieldCost(f, cur, costs);
      if (delta <= remaining && (best === null || cur < best.cur)) {
        best = { field: f, nextVal, delta, cur };
      }
    }
    if (!best) break;
    out[best.field.name] = best.nextVal;
    remaining -= best.delta;
  }

  if (remaining === 0 || (!exact && remaining >= 0)) return out;

  // Exact DP fallback for non-linear cost tables where greedy leaves a remainder.
  const maxDrop = nums.reduce((s, f) => s + (costs ? 0 : Math.max(0, (f.base ?? f.min) - f.min)), 0);
  let dp = new Map<number, number[]>([[0, []]]);
  for (const f of nums) {
    const { min, max } = effectiveBounds(f, costs);
    const next = new Map<number, number[]>();
    for (const [acc, chosen] of dp) {
      for (let v = min; v <= max; v += f.step) {
        const sum = acc + fieldCost(f, v, costs);
        if (sum <= total + maxDrop && !next.has(sum)) next.set(sum, [...chosen, v]);
      }
    }
    dp = next;
  }
  const hit =
    dp.get(total) ??
    (!exact ? [...dp.entries()].filter(([k]) => k <= total).sort((a, b) => b[0] - a[0])[0]?.[1] : undefined);
  if (hit) {
    nums.forEach((f, idx) => {
      out[f.name] = hit[idx]!;
    });
  }
  return out;
}

/**
 * Interactive renderer for V3 `ReadableBlock` (`type: "form"`):
 * - Budgeted Point-Buy allocator (`character@1/allocate`: live remaining badge, progress bar, D&D modifiers,
 *   non-linear next-step cost hints, Reset, local balanced Auto-fill, single-flight submit).
 * - Compact 240px-safe inline forms (`sheet`, `items`, `checks`, `lore`, `plot`: NumberStepper, Select,
 *   SearchField, filter Clear, dirty check on value adjustments, Enter-to-submit, SSE draft stability).
 */
export function FormBlock({
  block,
  plugin,
  disabled = false,
  onChoose,
  className,
}: {
  block: ReadableForm;
  plugin?: string;
  disabled?: boolean;
  onChoose?: ChooseHandler;
  className?: string;
}) {
  const { t } = useApp();
  const baseSig = useMemo(() => baselineSignature(block), [block]);
  const [draft, setDraft] = useState<{ sig: string; values: FormValues }>(() => ({
    sig: baseSig,
    values: initialValuesOf(block.fields),
  }));
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /* Preserve in-progress local edits across unrelated SSE ticks; resync only when server baseline genuinely changes. */
  const values = draft.sig === baseSig ? draft.values : initialValuesOf(block.fields);
  useEffect(() => {
    if (draft.sig !== baseSig) {
      setDraft({ sig: baseSig, values: initialValuesOf(block.fields) });
    }
  }, [baseSig, block.fields, draft.sig]);

  const setFieldValue = (name: string, next: string | number) => {
    setDraft((prev) => ({
      sig: baseSig,
      values: { ...(prev.sig === baseSig ? prev.values : initialValuesOf(block.fields)), [name]: next },
    }));
  };

  const budget = block.budget;
  const isBudgeted = Boolean(budget);
  const isFilter = block.call.endsWith("/filter");
  const isValueOnly = !isBudgeted && block.call === "sheet@1/set";

  const numberFields = useMemo(
    () => block.fields.filter((f): f is NumberField => f.kind === "number"),
    [block.fields],
  );

  const spent = useMemo(() => {
    if (!budget) return 0;
    return numberFields.reduce((sum, f) => {
      const val = Number(values[f.name] ?? f.value);
      return sum + fieldCost(f, val, budget.costs);
    }, 0);
  }, [budget, numberFields, values]);

  const remaining = budget ? budget.total - spent : 0;
  const budgetValid = !budget || (budget.exact ? remaining === 0 : remaining >= 0);

  const dirty = useMemo(
    () => block.fields.some((f) => String(values[f.name] ?? f.value) !== String(f.value)),
    [block.fields, values],
  );

  const atBudgetBase = useMemo(() => {
    if (!budget) return !dirty;
    return block.fields.every((f) =>
      f.kind === "number"
        ? Number(values[f.name] ?? f.value) === effectiveBounds(f, budget.costs).start
        : String(values[f.name] ?? f.value) === String(f.value),
    );
  }, [block.fields, budget, dirty, values]);

  const hasActiveFilter = useMemo(() => {
    if (!isFilter) return false;
    return block.fields.some((f) => {
      const v = String(values[f.name] ?? f.value);
      if (f.kind === "text") return v.trim().length > 0;
      if (f.kind === "select") {
        const defaultOpt = f.options[0]?.value ?? "";
        return v !== "" && v !== "all" && v !== defaultOpt;
      }
      return false;
    });
  }, [block.fields, isFilter, values]);

  const submitValues = (nextValues: FormValues) => {
    if (disabled || submittingRef.current || !onChoose) return;
    submittingRef.current = true;
    setSubmitting(true);
    void Promise.resolve(onChoose({ call: block.call, input: formPayload(block, nextValues) })).finally(() => {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    });
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!budgetValid || (isValueOnly && !dirty)) return;
    submitValues(values);
  };

  const handleReset = () => {
    if (budget) {
      const reset: FormValues = initialValuesOf(block.fields);
      for (const f of numberFields) reset[f.name] = effectiveBounds(f, budget.costs).start;
      setDraft({ sig: baseSig, values: reset });
    } else {
      setDraft({ sig: baseSig, values: initialValuesOf(block.fields) });
    }
  };

  const handleAutoFill = () => {
    setDraft({ sig: baseSig, values: solveBalancedBudget(block) });
  };

  const handleClearFilter = () => {
    const cleared: FormValues = {};
    for (const f of block.fields) {
      if (f.kind === "text") cleared[f.name] = "";
      else if (f.kind === "select") cleared[f.name] = f.options[0]?.value ?? "";
      else cleared[f.name] = f.value;
    }
    setDraft({ sig: baseSig, values: cleared });
    submitValues(cleared);
  };

  const canSubmit = !disabled && !submitting && budgetValid && (!isValueOnly || dirty);
  const submitLabel = block.submit || t("form_apply");

  const renderNonNumberField = (field: Exclude<FormField, NumberField>) => {
    if (field.kind === "select") {
      const raw = String(values[field.name] ?? field.value);
      const hasCurrent = field.options.some((opt) => opt.value === raw);
      const current = hasCurrent ? raw : (field.options[0]?.value ?? "");
      return (
        <div key={field.name} data-slot="form-field" data-field={field.name} className="min-w-0 space-y-1">
          <span className="block truncate text-[11px] font-medium text-muted-foreground">{field.label}</span>
          <Select
            value={current === "" ? EMPTY_SELECT : current}
            disabled={disabled || submitting}
            onValueChange={(v) => setFieldValue(field.name, v === EMPTY_SELECT ? "" : v)}
          >
            <SelectTrigger aria-label={field.label} className="h-8 w-full min-w-0 px-2.5 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {field.options.map((opt) => (
                <SelectItem
                  key={opt.value === "" ? EMPTY_SELECT : opt.value}
                  value={opt.value === "" ? EMPTY_SELECT : opt.value}
                  className="text-xs"
                >
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      );
    }

    const strVal = String(values[field.name] ?? field.value);
    if (field.name === "query") {
      return (
        <div key={field.name} data-slot="form-field" data-field={field.name} className="min-w-0 space-y-1">
          <SearchField
            size="sm"
            value={strVal}
            disabled={disabled || submitting}
            placeholder={field.placeholder ?? field.label}
            aria-label={field.label}
            clearLabel={t("clear")}
            onValueChange={(next) => setFieldValue(field.name, next)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                if (canSubmit) submitValues({ ...values, [field.name]: strVal });
              }
            }}
          />
        </div>
      );
    }

    return (
      <div key={field.name} data-slot="form-field" data-field={field.name} className="min-w-0 space-y-1">
        <span className="block truncate text-[11px] font-medium text-muted-foreground">{field.label}</span>
        <Input
          value={strVal}
          disabled={disabled || submitting}
          placeholder={field.placeholder}
          aria-label={field.label}
          onChange={(e) => setFieldValue(field.name, e.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              if (canSubmit) submitValues({ ...values, [field.name]: strVal });
            }
          }}
          className="h-8 w-full min-w-0 px-2.5 text-xs"
        />
      </div>
    );
  };

  if (isBudgeted && budget) {
    return (
      <form
        data-slot="form-block"
        data-plugin={plugin}
        onSubmit={handleSubmit}
        className={cn(
          "card min-w-0 space-y-3 rounded-md border border-border bg-card p-3.5 shadow-[var(--card-shadow)] sm:p-4",
          className,
        )}
      >
        <div data-slot="point-buy" className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {block.title ? (
              <h2 className="min-w-0 break-words text-sm font-semibold tracking-tight text-foreground">
                {block.title}
              </h2>
            ) : (
              <span />
            )}
            <Badge
              data-slot="budget-badge"
              variant={remaining < 0 ? "destructive" : remaining === 0 ? "success" : "secondary"}
              className="covel-tabular shrink-0"
            >
              {remaining < 0
                ? t("budget_over", { count: -remaining })
                : t("budget_remaining", { count: remaining })}
            </Badge>
          </div>

          <progress
            className="covel-progress"
            max={budget.total}
            value={Math.min(budget.total, Math.max(0, spent))}
            aria-label={remaining < 0 ? t("budget_over", { count: -remaining }) : t("budget_remaining", { count: remaining })}
          />

          <div className="divide-y divide-border/60">
            {block.fields.map((field) => {
              if (field.kind !== "number") {
                return (
                  <div key={field.name} className="py-2 first:pt-0 last:pb-0">
                    {renderNonNumberField(field)}
                  </div>
                );
              }
              const { min, max } = effectiveBounds(field, budget.costs);
              const val = Number(values[field.name] ?? field.value);
              const canStepUp = val + field.step <= max;
              const nextCost = canStepUp
                ? fieldCost(field, val + field.step, budget.costs) - fieldCost(field, val, budget.costs)
                : 0;
              const incBlocked = !canStepUp || nextCost > remaining;
              const hintNode = (
                <span className="inline-flex items-center gap-1.5">
                  {field.display === "score" ? (
                    <Badge data-slot="score-modifier" variant="outline" className="covel-tabular px-1.5 py-0 text-[11px]">
                      {formatModifier(val)}
                    </Badge>
                  ) : null}
                  {budget.costs && canStepUp ? (
                    <span className="text-[11px] text-muted-foreground">
                      {t("form_next_cost", { count: nextCost })}
                    </span>
                  ) : null}
                </span>
              );

              return (
                <div
                  key={field.name}
                  data-slot="point-buy-row"
                  data-field={field.name}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-xs font-medium text-foreground sm:text-sm">{field.label}</div>
                    {field.note ? (
                      <p className="break-words text-[11px] leading-snug text-muted-foreground">{field.note}</p>
                    ) : null}
                  </div>
                  <NumberStepper
                    size="sm"
                    value={val}
                    min={min}
                    max={max}
                    step={field.step}
                    disabled={disabled || submitting}
                    incrementDisabled={incBlocked}
                    aria-label={field.label}
                    hint={field.display === "score" || (budget.costs && canStepUp) ? hintNode : undefined}
                    onChange={(next) => {
                      const clamped = Math.max(min, Math.min(max, Math.round(next)));
                      setFieldValue(field.name, clamped);
                    }}
                  />
                </div>
              );
            })}
          </div>

          <ActionBar
            className="border-t border-border/70 pt-2.5"
            start={
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  data-slot="form-reset"
                  disabled={disabled || submitting || atBudgetBase}
                  onClick={handleReset}
                >
                  <RotateCcw aria-hidden="true" />
                  {t("form_reset")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-slot="form-auto-fill"
                  disabled={disabled || submitting}
                  onClick={handleAutoFill}
                >
                  <Sparkles aria-hidden="true" />
                  {t("form_auto_fill")}
                </Button>
              </>
            }
            end={
              <Button
                type="submit"
                variant="primary"
                size="sm"
                data-slot="form-submit"
                loading={submitting}
                disabled={!canSubmit}
              >
                {submitLabel}
              </Button>
            }
          />
        </div>
      </form>
    );
  }

  return (
    <form
      data-slot="form-block"
      data-inline={block.inline ? "true" : undefined}
      data-plugin={plugin}
      onSubmit={handleSubmit}
      className={cn(
        "card min-w-0 space-y-2.5 overflow-hidden rounded-md border border-border bg-card p-3 shadow-[var(--card-shadow)]",
        className,
      )}
    >
      {block.title ? (
        <h2 className="break-words text-xs font-semibold tracking-tight text-foreground">{block.title}</h2>
      ) : null}

      <div className="flex min-w-0 flex-col gap-2">
        {block.fields.map((field) => {
          if (field.kind === "number") {
            const val = Number(values[field.name] ?? field.value);
            return (
              <div
                key={field.name}
                data-slot="form-field"
                data-field={field.name}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2"
              >
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={field.label}>
                  {field.label}
                </span>
                <NumberStepper
                  inline={block.inline}
                  size="sm"
                  value={val}
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  disabled={disabled || submitting}
                  aria-label={field.label}
                  onChange={(next) => setFieldValue(field.name, Math.round(next))}
                />
              </div>
            );
          }

          return renderNonNumberField(field);
        })}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
        {isFilter && hasActiveFilter ? (
          <Button
            variant="ghost"
            size="xs"
            data-slot="form-clear"
            disabled={disabled || submitting}
            onClick={handleClearFilter}
          >
            {t("clear")}
          </Button>
        ) : null}
        <Button
          type="submit"
          variant={block.inline ? "secondary" : "primary"}
          size="xs"
          data-slot="form-submit"
          loading={submitting}
          disabled={!canSubmit}
          title={isValueOnly && !dirty ? t("form_no_changes") : undefined}
        >
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
