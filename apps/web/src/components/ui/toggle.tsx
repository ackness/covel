import { useState, type ComponentProps } from "react";

import { cn } from "@/lib/utils";

const variants = {
  default: "bg-transparent",
  outline:
    "border border-input bg-transparent hover:bg-accent hover:text-accent-foreground",
};

const sizes = {
  default: "h-9 px-3",
  sm: "h-8 px-2",
  lg: "h-10 px-3",
};

function Toggle({
  className,
  variant = "default",
  size = "default",
  pressed,
  defaultPressed = false,
  onPressedChange,
  disabled,
  onClick,
  ...props
}: ComponentProps<"button"> & {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
  pressed?: boolean;
  defaultPressed?: boolean;
  onPressedChange?: (pressed: boolean) => void;
}) {
  const [uncontrolledPressed, setUncontrolledPressed] =
    useState(defaultPressed);
  const isPressed = pressed ?? uncontrolledPressed;

  return (
    <button
      type="button"
      aria-pressed={isPressed}
      data-state={isPressed ? "on" : "off"}
      data-disabled={disabled ? "" : undefined}
      disabled={disabled}
      className={cn(
        "inline-flex items-center justify-center rounded-(--radius-control) text-sm font-medium ring-offset-background transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 data-[state=on]:bg-accent data-[state=on]:text-accent-foreground",
        variants[variant],
        sizes[size],
        className,
      )}
      {...props}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || disabled) return;
        const nextPressed = !isPressed;
        if (pressed === undefined) setUncontrolledPressed(nextPressed);
        onPressedChange?.(nextPressed);
      }}
    />
  );
}

export { Toggle };
