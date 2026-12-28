import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Textarea({
  className,
  autoGrow = false,
  ...props
}: ComponentProps<"textarea"> & { autoGrow?: boolean }) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex min-h-[2.5rem] w-full min-w-0 rounded-sm border border-input bg-[var(--input-bg)] px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-ring focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
        autoGrow && "covel-autogrow",
        className,
      )}
      {...props}
    />
  );
}
