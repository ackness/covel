import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export type KeyCapProps = ComponentProps<"kbd"> & {
  size?: "xs" | "sm";
};

/** Crisp keyboard shortcut badge (e.g. 1, Esc, Ctrl+Enter). */
export function KeyCap({ size = "sm", className, ...props }: KeyCapProps) {
  return (
    <kbd
      data-slot="keycap"
      data-size={size}
      className={cn(
        "covel-tabular inline-flex shrink-0 select-none items-center justify-center rounded-sm border border-border bg-secondary/85 font-medium text-muted-foreground shadow-[inset_0_-1px_0_var(--line)]",
        size === "xs" ? "min-w-4 px-1 py-0 text-[10px] leading-4" : "min-w-5 px-1.5 py-0.5 text-[11px] leading-none",
        className,
      )}
      {...props}
    />
  );
}
