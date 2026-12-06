import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

function Label({ className, onMouseDown, ...props }: ComponentProps<"label">) {
  return (
    <label
      className={cn(
        "text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70",
        className,
      )}
      {...props}
      onMouseDown={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("button, input, select, textarea")
        )
          return;
        onMouseDown?.(event);
        if (!event.defaultPrevented && event.detail > 1) event.preventDefault();
      }}
    />
  );
}

export { Label };
