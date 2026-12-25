import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export type SegmentOption<T extends string = string> = {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
};

export type SegmentedControlProps<T extends string = string> = {
  options: readonly SegmentOption<T>[];
  value: T;
  onValueChange: (next: T) => void;
  "aria-label": string;
  size?: "sm" | "md";
  fullWidth?: boolean;
  disabled?: boolean;
  className?: string;
};

/** Accessible radiogroup segmented switcher with RTL-aware arrow-key roving focus. */
export function SegmentedControl<T extends string = string>({
  options,
  value,
  onValueChange,
  "aria-label": ariaLabel,
  size = "md",
  fullWidth = false,
  disabled = false,
  className,
}: SegmentedControlProps<T>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const enabledIndices = options
    .map((opt, idx) => (!disabled && !opt.disabled ? idx : -1))
    .filter((idx) => idx >= 0);

  const activeIdx = options.findIndex((opt) => opt.value === value && !disabled && !opt.disabled);
  const focusableIdx = activeIdx >= 0 ? activeIdx : (enabledIndices[0] ?? -1);

  const selectIndex = (nextIdx: number) => {
    const opt = options[nextIdx];
    if (!opt || disabled || opt.disabled) return;
    refs.current[nextIdx]?.focus();
    if (opt.value !== value) onValueChange(opt.value);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
    if (enabledIndices.length <= 1) return;
    const rtl = typeof getComputedStyle === "function" && getComputedStyle(event.currentTarget).direction === "rtl";
    const pos = enabledIndices.indexOf(currentIdx);
    if (pos < 0) return;
    let targetPos: number | undefined;
    if (event.key === "ArrowRight") targetPos = (pos + (rtl ? -1 : 1) + enabledIndices.length) % enabledIndices.length;
    else if (event.key === "ArrowLeft") targetPos = (pos + (rtl ? 1 : -1) + enabledIndices.length) % enabledIndices.length;
    else if (event.key === "ArrowDown") targetPos = (pos + 1) % enabledIndices.length;
    else if (event.key === "ArrowUp") targetPos = (pos - 1 + enabledIndices.length) % enabledIndices.length;
    else if (event.key === "Home") targetPos = 0;
    else if (event.key === "End") targetPos = enabledIndices.length - 1;
    if (targetPos === undefined) return;
    event.preventDefault();
    selectIndex(enabledIndices[targetPos]!);
  };

  return (
    <div
      data-slot="segmented-control"
      data-size={size}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={cn(
        "inline-flex min-w-0 items-center gap-0.5 rounded-md border border-border bg-secondary/75 p-0.5",
        fullWidth && "flex w-full",
        disabled && "opacity-60",
        className,
      )}
    >
      {options.map((option, idx) => {
        const checked = option.value === value;
        const itemDisabled = disabled || Boolean(option.disabled);
        return (
          <button
            key={option.value}
            ref={(el) => {
              refs.current[idx] = el;
            }}
            data-slot="segmented-control-item"
            data-state={checked ? "active" : "inactive"}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={itemDisabled}
            tabIndex={idx === focusableIdx ? 0 : -1}
            onClick={() => selectIndex(idx)}
            onKeyDown={(event) => handleKeyDown(event, idx)}
            className={cn(
              "inline-flex min-w-0 cursor-pointer select-none items-center justify-center gap-1.5 rounded-sm font-medium transition-[background-color,color,box-shadow] duration-[var(--dur-fast)] ease-[var(--ease-out)] disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5 [&_svg]:shrink-0",
              fullWidth && "flex-1",
              size === "sm" ? "h-7 px-2 text-xs" : "h-8 px-2.5 text-xs sm:text-sm",
              checked
                ? "bg-popover text-foreground shadow-[var(--shadow-sm)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.icon ? <span aria-hidden="true">{option.icon}</span> : null}
            <span className="truncate">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
