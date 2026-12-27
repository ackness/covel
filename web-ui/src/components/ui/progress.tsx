import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * Styled native `<progress>` preserving Covel theme and world CSS selectors
 * (e.g. `themes/book/theme.css` `progress` and `worlds/mistport/style.css` `.row:not(:has(progress))`).
 */
export function Progress({
  className,
  value = 0,
  trend,
  ...props
}: Omit<ComponentProps<"progress">, "value" | "max"> & {
  value?: number;
  trend?: "up" | "down";
}) {
  const pct = Math.max(0, Math.min(100, (value ?? 0) <= 1 ? (value ?? 0) * 100 : (value ?? 0)));
  return (
    <progress
      data-slot="progress"
      data-trend={trend}
      max={100}
      value={pct}
      className={cn("covel-progress", className)}
      {...props}
    />
  );
}
