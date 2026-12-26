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
import { Textarea } from "@/components/ui/textarea.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import type { ChooseHandler } from "./Prose.tsx";

export type ReadableForm = Extract<ReadableBlock, { type: "form" }>;
type FormField = ReadableForm["fields"][number];
type NumberField = Extract<FormField, { kind: "number" }>;
type FormValues = Record<string, string | number>;

const EMPTY_SELECT = "__covel_empty__";

/** Deterministic JSON serialization with sorted object keys for stable React keys and baseline signatures. */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

/**
 * Generates stable React keys for a ViewBlock list so prepending cards/text on SSE never shifts FormBlock keys
 * and wipes in-progress user drafts.
 */
export function viewBlockKeys(items: readonly { plugin: string; block: ReadableBlock }[], prefix = ""): string[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base =
      item.block.type === "form"
        ? `${prefix}form:${item.plugin}:${item.block.call}:${item.block.nest ?? ""}:${stableJson(item.block.input)}`
        : `${prefix}${item.block.type}:${item.plugin}`;
    const ord = seen.get(base) ?? 0;
    seen.set(base, ord + 1);
    return `${base}#${ord}`;
  });
}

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
    stableJson(form.input),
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

type FieldDomain = {
  empty: boolean;
  min: number;
  max: number;
  start: number;
  step: number;
};

/**
 * Computes the exact legal integer grid for a number field intersecting `[field.min, field.max]`,
 * the native HTML step grid `field.min + k * step`, and (when `costs` is set) `[base, base + costs.length - 1]`.
 */
function legalFieldDomain(field: NumberField, costs?: readonly number[]): FieldDomain {
  const step = Math.max(1, Math.trunc(field.step));
  const base = field.base ?? field.min;
  if (costs && costs.length === 0) {
    return { empty: true, min: field.min, max: field.max, start: field.min, step };
  }
  const rawLo = costs ? Math.max(field.min, base) : field.min;
  const rawHi = costs ? Math.min(field.max, base + costs.length - 1) : field.max;
  const gridMin = field.min + Math.max(0, Math.ceil((rawLo - field.min) / step)) * step;
  const gridMax = field.min + Math.floor((rawHi - field.min) / step) * step;
  if (rawLo > rawHi || gridMin > gridMax) {
    return { empty: true, min: field.min, max: field.max, start: field.min, step };
  }
  if (costs) return { empty: false, min: gridMin, max: gridMax, start: gridMin, step };
  const clampedBase = Math.max(gridMin, Math.min(gridMax, base));
  const start = gridMin + Math.floor((clampedBase - gridMin) / step) * step;
  return { empty: false, min: gridMin, max: gridMax, start, step };
}

function isLegalFieldValue(field: NumberField, value: number, domain: FieldDomain): boolean {
  return (
    !domain.empty &&
    Number.isInteger(value) &&
    value >= domain.min &&
    value <= domain.max &&
    (value - field.min) % domain.step === 0
  );
}

function fieldCost(field: NumberField, value: number, costs?: readonly number[]): number {
  const base = field.base ?? field.min;
  if (!costs) return value - base;
  const idx = value - base;
  if (idx < 0 || idx >= costs.length) return Number.NaN;
  return costs[idx]!;
}

function formatModifier(score: number): string {
  const mod = Math.floor((score - 10) / 2);
  return mod >= 0 ? `+${mod}` : String(mod);
}

function verifyBudgetSolution(
  nums: readonly NumberField[],
  domains: readonly FieldDomain[],
  values: FormValues,
  total: number,
  exact: boolean,
  costs?: readonly number[],
): boolean {
  let spent = 0;
  for (let i = 0; i < nums.length; i++) {
    const f = nums[i]!;
    const dom = domains[i]!;
    const val = Number(values[f.name]);
    if (!isLegalFieldValue(f, val, dom)) return false;
    const cost = fieldCost(f, val, costs);
    if (!Number.isFinite(cost)) return false;
    spent += cost;
  }
  return exact ? spent === total : spent <= total;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}

/** Local balanced allocator (O(n^2) linear water-fill / non-linear round-robin greedy + pruned exact DP fallback). */
function solveBalancedBudget(form: ReadableForm): FormValues | null {
  const budget = form.budget;
  if (!budget) return initialValuesOf(form.fields);

  const { total, exact, costs } = budget;
  const nums = form.fields.filter((f): f is NumberField => f.kind === "number");
  const domains = nums.map((f) => legalFieldDomain(f, costs));
  if (domains.some((d) => d.empty)) return null;

  const out = initialValuesOf(form.fields);
  for (let i = 0; i < nums.length; i++) out[nums[i]!.name] = domains[i]!.start;

  let spent = 0;
  for (let i = 0; i < nums.length; i++) spent += fieldCost(nums[i]!, Number(out[nums[i]!.name]), costs);
  let remaining = total - spent;

  if (!costs) {
    if (remaining < 0) {
      spent = 0;
      for (let i = 0; i < nums.length; i++) {
        const f = nums[i]!;
        const dom = domains[i]!;
        out[f.name] = dom.min;
        spent += fieldCost(f, dom.min, undefined);
      }
      remaining = total - spent;
    }
    // Bulk balanced water-filling in O(n^2) regardless of budget magnitude (even total = 10_000+).
    while (remaining > 0) {
      const active: number[] = [];
      for (let i = 0; i < nums.length; i++) {
        const dom = domains[i]!;
        const cur = Number(out[nums[i]!.name]);
        if (cur + dom.step <= dom.max && dom.step <= remaining) active.push(i);
      }
      if (active.length === 0) break;
      const share = Math.floor(remaining / active.length);
      let progressed = false;
      for (const i of active) {
        const f = nums[i]!;
        const dom = domains[i]!;
        const cur = Number(out[f.name]);
        const maxSteps = Math.floor((dom.max - cur) / dom.step);
        const targetSteps = Math.min(maxSteps, Math.floor(share / dom.step), Math.floor(remaining / dom.step));
        if (targetSteps > 0) {
          const add = targetSteps * dom.step;
          out[f.name] = cur + add;
          remaining -= add;
          progressed = true;
        }
      }
      if (!progressed) {
        let bestIdx = -1;
        for (const i of active) {
          const dom = domains[i]!;
          const cur = Number(out[nums[i]!.name]);
          if (cur + dom.step <= dom.max && dom.step <= remaining) {
            if (bestIdx < 0 || cur < Number(out[nums[bestIdx]!.name])) bestIdx = i;
          }
        }
        if (bestIdx < 0) break;
        const f = nums[bestIdx]!;
        const dom = domains[bestIdx]!;
        out[f.name] = Number(out[f.name]) + dom.step;
        remaining -= dom.step;
      }
    }
  } else {
    // Balanced round-robin upgrades over strictly legal non-linear cost grid points.
    for (let guard = 0; guard < 1000 && remaining > 0; guard++) {
      let best: { field: NumberField; nextVal: number; delta: number; cur: number } | null = null;
      for (let i = 0; i < nums.length; i++) {
        const f = nums[i]!;
        const dom = domains[i]!;
        const cur = Number(out[f.name]);
        const nextVal = cur + dom.step;
        if (nextVal > dom.max) continue;
        const delta = fieldCost(f, nextVal, costs) - fieldCost(f, cur, costs);
        if (delta > 0 && delta <= remaining && (best === null || cur < best.cur)) {
          best = { field: f, nextVal, delta, cur };
        }
      }
      if (!best) break;
      out[best.field.name] = best.nextVal;
      remaining -= best.delta;
    }
  }

  if (verifyBudgetSolution(nums, domains, out, total, exact, costs)) return out;

  // Compute exact suffix minimum reachable cost so linear scans stop monotonically instead of scanning O(max).
  const fieldMinCost = nums.map((f, i) => {
    const dom = domains[i]!;
    if (!costs) return fieldCost(f, dom.min, undefined);
    let minC = Infinity;
    for (let v = dom.min; v <= dom.max; v += dom.step) {
      const c = fieldCost(f, v, costs);
      if (c < minC) minC = c;
    }
    return minC;
  });
  if (!costs && exact) {
    const minTotal = fieldMinCost.reduce((sum, c) => sum + c, 0);
    const stepGcd = domains.reduce((acc, dom) => (dom.max > dom.min ? gcd(acc, dom.step) : acc), 0);
    if (total < minTotal || (stepGcd === 0 ? total !== minTotal : (total - minTotal) % stepGcd !== 0)) return null;
  }
  const suffixMinCost = new Array<number>(nums.length).fill(0);
  for (let i = nums.length - 2; i >= 0; i--) {
    suffixMinCost[i] = suffixMinCost[i + 1]! + fieldMinCost[i + 1]!;
  }

  let dp = new Map<number, number[]>([[0, []]]);
  for (let i = 0; i < nums.length; i++) {
    const f = nums[i]!;
    const dom = domains[i]!;
    const tailMin = suffixMinCost[i]!;
    const next = new Map<number, number[]>();
    for (const [acc, chosen] of dp) {
      for (let v = dom.min; v <= dom.max; v += dom.step) {
        const sum = acc + fieldCost(f, v, costs);
        if (sum + tailMin > total) {
          if (!costs) break;
          continue;
        }
        if (!next.has(sum)) next.set(sum, [...chosen, v]);
      }
    }
    dp = next;
    if (dp.size === 0) return null;
  }

  const hit =
    dp.get(total) ??
    (!exact ? [...dp.entries()].filter(([k]) => k <= total).sort((a, b) => b[0] - a[0])[0]?.[1] : undefined);
  if (!hit) return null;
  const solved = initialValuesOf(form.fields);
  nums.forEach((f, idx) => {
    solved[f.name] = hit[idx]!;
  });
  return verifyBudgetSolution(nums, domains, solved, total, exact, costs) ? solved : null;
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
  const [unsolvableSig, setUnsolvableSig] = useState<string | null>(null);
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

  const domains = useMemo(() => {
    const map = new Map<string, FieldDomain>();
    for (const f of numberFields) map.set(f.name, legalFieldDomain(f, budget?.costs));
    return map;
  }, [budget?.costs, numberFields]);

  const hasEmptyDomain = useMemo(() => {
    for (const dom of domains.values()) {
      if (dom.empty) return true;
    }
    return false;
  }, [domains]);

  const allNumbersValid = useMemo(
    () =>
      numberFields.every((f) => {
        const dom = domains.get(f.name)!;
        return isLegalFieldValue(f, Number(values[f.name] ?? f.value), dom);
      }),
    [domains, numberFields, values],
  );

  const spent = useMemo(() => {
    if (!budget || !allNumbersValid) return 0;
    return numberFields.reduce((sum, f) => {
      const val = Number(values[f.name] ?? f.value);
      const cost = fieldCost(f, val, budget.costs);
      return Number.isFinite(cost) ? sum + cost : sum;
    }, 0);
  }, [allNumbersValid, budget, numberFields, values]);

  const remaining = budget ? budget.total - spent : 0;
  const budgetValid = !budget || (allNumbersValid && (budget.exact ? remaining === 0 : remaining >= 0));
  const autoFillFailed = unsolvableSig === baseSig;

  /* O(n) feasibility pre-check on render; full allocation runs only when Auto-fill is clicked. */
  const budgetFeasible = useMemo(() => {
    if (!budget) return true;
    if (hasEmptyDomain) return false;
    let minSpent = 0;
    let maxSpent = 0;
    let stepGcd = 0;
    for (const f of numberFields) {
      const dom = domains.get(f.name)!;
      if (!budget.costs) {
        minSpent += fieldCost(f, dom.min, undefined);
        maxSpent += fieldCost(f, dom.max, undefined);
        if (dom.max > dom.min) stepGcd = gcd(stepGcd, dom.step);
      } else {
        let lo = Infinity;
        let hi = -Infinity;
        for (let v = dom.min; v <= dom.max; v += dom.step) {
          const c = fieldCost(f, v, budget.costs);
          if (c < lo) lo = c;
          if (c > hi) hi = c;
        }
        minSpent += lo;
        maxSpent += hi;
      }
    }
    if (minSpent > budget.total) return false;
    if (budget.exact) {
      if (maxSpent < budget.total) return false;
      if (!budget.costs && (stepGcd === 0 ? budget.total !== minSpent : (budget.total - minSpent) % stepGcd !== 0)) {
        return false;
      }
    }
    return true;
  }, [budget, domains, hasEmptyDomain, numberFields]);

  const dirty = useMemo(
    () => block.fields.some((f) => String(values[f.name] ?? f.value) !== String(f.value)),
    [block.fields, values],
  );

  const atBudgetBase = useMemo(() => {
    if (!budget) return !dirty;
    if (hasEmptyDomain) return true;
    return block.fields.every((f) =>
      f.kind === "number"
        ? Number(values[f.name] ?? f.value) === domains.get(f.name)!.start
        : String(values[f.name] ?? f.value) === String(f.value),
    );
  }, [block.fields, budget, dirty, domains, hasEmptyDomain, values]);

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
    if (!allNumbersValid || !budgetValid || (isValueOnly && !dirty)) return;
    submitValues(values);
  };

  const handleReset = () => {
    if (budget) {
      if (hasEmptyDomain) return;
      const reset: FormValues = initialValuesOf(block.fields);
      for (const f of numberFields) reset[f.name] = domains.get(f.name)!.start;
      setDraft({ sig: baseSig, values: reset });
    } else {
      setDraft({ sig: baseSig, values: initialValuesOf(block.fields) });
    }
  };

  const handleAutoFill = () => {
    if (!budget || !budgetFeasible) return;
    const solved = solveBalancedBudget(block);
    if (!solved) {
      setUnsolvableSig(baseSig);
      return;
    }
    setUnsolvableSig(null);
    setDraft({ sig: baseSig, values: solved });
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

  const canSubmit = !disabled && !submitting && allNumbersValid && budgetValid && (!isValueOnly || dirty);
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

    const longText = !block.inline && (field.name === "look" || field.name === "note" || String(field.value ?? "").length > 28);
    return (
      <div key={field.name} data-slot="form-field" data-field={field.name} className="min-w-0 space-y-1">
        <span className="block truncate text-[11px] font-medium text-muted-foreground">{field.label}</span>
        {longText ? (
          <Textarea
            autoGrow
            rows={2}
            value={strVal}
            disabled={disabled || submitting}
            placeholder={field.placeholder}
            aria-label={field.label}
            onChange={(e) => setFieldValue(field.name, e.target.value)}
            className="min-h-[3.25rem] w-full min-w-0 px-2.5 py-1.5 text-xs"
          />
        ) : (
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
        )}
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
              const dom = domains.get(field.name)!;
              const val = Number(values[field.name] ?? field.value);
              const valLegal = isLegalFieldValue(field, val, dom);
              const canStepUp = !dom.empty && val + dom.step <= dom.max;
              const nextCost =
                valLegal && canStepUp
                  ? fieldCost(field, val + dom.step, budget.costs) - fieldCost(field, val, budget.costs)
                  : Number.NaN;
              const incBlocked = dom.empty || !canStepUp || (Number.isFinite(nextCost) && nextCost > remaining);
              const hintNode = (
                <span className="inline-flex items-center gap-1.5">
                  {field.display === "score" ? (
                    <Badge data-slot="score-modifier" variant="outline" className="covel-tabular px-1.5 py-0 text-[11px]">
                      {formatModifier(val)}
                    </Badge>
                  ) : null}
                  {budget.costs && canStepUp && Number.isFinite(nextCost) ? (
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
                    min={dom.min}
                    max={dom.max}
                    step={dom.step}
                    disabled={disabled || submitting || dom.empty}
                    incrementDisabled={incBlocked}
                    aria-label={field.label}
                    hint={field.display === "score" || (budget.costs && canStepUp && Number.isFinite(nextCost)) ? hintNode : undefined}
                    onChange={(next) => {
                      if (dom.empty) return;
                      const snapped = dom.min + Math.round((next - dom.min) / dom.step) * dom.step;
                      const clamped = Math.max(dom.min, Math.min(dom.max, snapped));
                      setFieldValue(field.name, clamped);
                    }}
                  />
                </div>
              );
            })}
          </div>

          {!budgetFeasible || autoFillFailed ? (
            <p role="status" data-slot="form-unsolvable" className="text-xs text-destructive">
              {t("invalid_input")}
            </p>
          ) : null}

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
                  disabled={disabled || submitting || !budgetFeasible || autoFillFailed}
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

      <div className={cn("min-w-0", !block.inline && numberFields.length === 0 && block.fields.length >= 2 ? "grid grid-cols-1 gap-2 sm:grid-cols-2" : "flex flex-col gap-2")}>
        {block.fields.map((field, idx) => {
          if (field.kind === "number") {
            const dom = domains.get(field.name)!;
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
                  min={dom.min}
                  max={dom.max}
                  step={dom.step}
                  disabled={disabled || submitting || dom.empty}
                  aria-label={field.label}
                  onChange={(next) => {
                    if (dom.empty) return;
                    const snapped = dom.min + Math.round((next - dom.min) / dom.step) * dom.step;
                    setFieldValue(field.name, Math.max(dom.min, Math.min(dom.max, snapped)));
                  }}
                />
              </div>
            );
          }

          const spanFull = !block.inline && numberFields.length === 0 && block.fields.length % 2 === 1 && idx === block.fields.length - 1;
          return spanFull ? <div key={field.name} className="min-w-0 sm:col-span-2">{renderNonNumberField(field)}</div> : renderNonNumberField(field);
        })}
      </div>

      {hasEmptyDomain ? (
        <p role="status" data-slot="form-unsolvable" className="text-xs text-destructive">
          {t("invalid_input")}
        </p>
      ) : null}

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
