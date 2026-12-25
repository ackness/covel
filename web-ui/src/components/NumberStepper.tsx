import { Minus, Plus } from "lucide-react";
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { IconButton } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils";

export type NumberStepperProps = {
  value: number;
  onChange: (next: number) => void;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  decrementDisabled?: boolean;
  incrementDisabled?: boolean;
  size?: "sm" | "md";
  inline?: boolean;
  id?: string;
  name?: string;
  "aria-label": string;
  decrementLabel?: string;
  incrementLabel?: string;
  hint?: ReactNode;
  className?: string;
};

function clampNumber(raw: number, min?: number, max?: number): number {
  let out = raw;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

/** Accessible numeric stepper with decrement/increment buttons, direct input, and optional live badge/hint. */
export function NumberStepper({
  value,
  onChange,
  min,
  max,
  step = 1,
  disabled = false,
  decrementDisabled = false,
  incrementDisabled = false,
  size = "md",
  inline = false,
  id,
  name,
  "aria-label": ariaLabel,
  decrementLabel,
  incrementLabel,
  hint,
  className,
}: NumberStepperProps) {
  const [text, setText] = useState(() => String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(String(value));
  }, [value, focused]);

  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const canDec = !disabled && !decrementDisabled && (min === undefined || value > min);
  const canInc = !disabled && !incrementDisabled && (max === undefined || value < max);
  const compact = size === "sm" || inline;

  const commitDelta = (delta: number) => {
    const raw = Math.round((value + delta) * 1e9) / 1e9;
    const next = clampNumber(raw, min, max);
    setText(String(next));
    if (next !== value) onChange(next);
  };

  const commitText = () => {
    const trimmed = text.trim();
    if (!trimmed) {
      setText(String(value));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const next = clampNumber(parsed, min, max);
    setText(String(next));
    if (next !== value) onChange(next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (canInc) commitDelta(safeStep);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (canDec) commitDelta(-safeStep);
    } else if (event.key === "Enter") {
      commitText();
    }
  };

  return (
    <div
      data-slot="number-stepper"
      data-size={compact ? "sm" : "md"}
      data-inline={inline ? "true" : undefined}
      className={cn("inline-flex max-w-full items-center gap-1.5", className)}
    >
      <div
        className={cn(
          "inline-flex items-center overflow-hidden rounded-sm border border-input bg-[var(--input-bg)] transition-colors focus-within:border-ring",
          disabled && "opacity-50",
        )}
      >
        <IconButton
          variant="ghost"
          size={compact ? "icon-sm" : "icon"}
          disabled={!canDec}
          aria-label={decrementLabel ?? `${ariaLabel} -`}
          className={cn("rounded-none border-e border-border/70", compact ? "size-7" : "size-8")}
          onClick={() => commitDelta(-safeStep)}
        >
          <Minus aria-hidden="true" />
        </IconButton>
        <input
          data-slot="number-stepper-input"
          id={id}
          name={name}
          type="number"
          inputMode={Number.isInteger(safeStep) ? "numeric" : "decimal"}
          min={min}
          max={max}
          step={safeStep}
          disabled={disabled}
          aria-label={ariaLabel}
          value={text}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            commitText();
          }}
          onKeyDown={handleKeyDown}
          onChange={(event) => {
            const raw = event.target.value;
            setText(raw);
            if (!raw.trim()) return;
            const parsed = Number(raw);
            if (Number.isFinite(parsed) && (min === undefined || parsed >= min) && (max === undefined || parsed <= max)) {
              if (parsed !== value) onChange(parsed);
            }
          }}
          className={cn(
            "covel-tabular bg-transparent text-center font-medium text-foreground outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
            compact ? "h-7 w-11 px-1 text-xs" : "h-8 w-14 px-1.5 text-sm",
          )}
        />
        <IconButton
          variant="ghost"
          size={compact ? "icon-sm" : "icon"}
          disabled={!canInc}
          aria-label={incrementLabel ?? `${ariaLabel} +`}
          className={cn("rounded-none border-s border-border/70", compact ? "size-7" : "size-8")}
          onClick={() => commitDelta(safeStep)}
        >
          <Plus aria-hidden="true" />
        </IconButton>
      </div>
      {hint ? (
        <span data-slot="number-stepper-hint" className="covel-tabular shrink-0 text-xs text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </div>
  );
}
