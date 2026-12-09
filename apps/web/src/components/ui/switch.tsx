import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

const sizes = {
  default: "h-5 w-9",
  sm: "h-4 w-7",
};

const thumbSizes = {
  default: "size-4 group-data-[state=checked]/switch:translate-x-4",
  sm: "size-3 group-data-[state=checked]/switch:translate-x-3",
};

function Switch({
  checked,
  onCheckedChange,
  size = "default",
  disabled,
  onClick,
  className,
  type = "button",
  ...props
}: Omit<ComponentProps<"button">, "role" | "aria-checked"> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  size?: keyof typeof sizes;
}) {
  const state = checked ? "checked" : "unchecked";

  return (
    <button
      type={type}
      role="switch"
      aria-checked={checked}
      data-slot="switch"
      data-state={state}
      data-size={size}
      data-disabled={disabled ? "" : undefined}
      disabled={disabled}
      className={cn(
        "group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full border p-px shadow-xs transition-colors outline-none after:absolute after:-inset-2 after:content-[''] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-transparent data-[state=checked]:bg-primary data-[state=unchecked]:border-border/70 data-[state=unchecked]:bg-input dark:data-[state=unchecked]:border-white/15 motion-reduce:transition-none",
        sizes[size],
        className,
      )}
      {...props}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || disabled) return;
        onCheckedChange(!checked);
      }}
    >
      <span
        aria-hidden="true"
        data-slot="switch-thumb"
        data-state={state}
        className={cn(
          "pointer-events-none block rounded-full shadow-xs ring-0 transition-transform group-data-[state=unchecked]/switch:translate-x-0 group-data-[state=checked]/switch:bg-primary-foreground group-data-[state=unchecked]/switch:bg-card dark:group-data-[state=unchecked]/switch:bg-foreground motion-reduce:transition-none",
          thumbSizes[size],
        )}
      />
    </button>
  );
}

export { Switch };
