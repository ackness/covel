import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import { Slot } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium transition-[background-color,border-color,color,opacity,transform] duration-[var(--dur-fast)] ease-[var(--ease-out)] cursor-pointer select-none active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary: "border border-transparent [background:var(--accent-bg)] text-primary-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:opacity-92 disabled:border-border disabled:[background:var(--raised)] disabled:text-muted-foreground disabled:shadow-none disabled:opacity-80",
        secondary: "border border-border bg-secondary text-secondary-foreground hover:bg-accent hover:border-input",
        outline: "border border-input bg-transparent text-foreground hover:bg-accent",
        ghost: "border border-transparent bg-transparent text-foreground hover:bg-accent",
        destructive: "border border-destructive/40 bg-destructive/12 text-destructive hover:bg-destructive/20",
        link: "border-0 bg-transparent text-primary underline-offset-4 hover:underline active:scale-100",
      },
      size: {
        xs: "h-7 rounded-sm px-2 text-xs [&_svg]:size-3.5",
        sm: "h-8 rounded-sm px-2.5 text-xs [&_svg]:size-3.5",
        md: "h-9 px-3.5 text-sm",
        lg: "h-10 px-5 text-sm",
        icon: "size-9 p-0",
        "icon-sm": "size-7 rounded-sm p-0 [&_svg]:size-3.5",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "md",
    },
  },
);

export type ButtonProps = ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    loading?: boolean;
  };

export function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  disabled,
  type = "button",
  children,
  ...props
}: ButtonProps) {
  if (asChild) {
    return (
      <Slot.Root data-slot="button" className={cn(buttonVariants({ variant, size }), className)} {...props}>
        {children}
      </Slot.Root>
    );
  }
  const iconOnly = size === "icon" || size === "icon-sm";
  return (
    <button
      data-slot="button"
      data-loading={loading ? "true" : undefined}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading ? "true" : undefined}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    >
      {loading ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
      {loading && iconOnly ? null : children}
    </button>
  );
}

export type IconButtonProps = Omit<ButtonProps, "size" | "aria-label"> & {
  "aria-label": string;
  size?: "icon" | "icon-sm";
};

/** Accessible icon-only button enforcing an explicit `aria-label` at the type level. */
export function IconButton({ size = "icon", title, "aria-label": ariaLabel, ...props }: IconButtonProps) {
  return <Button size={size} aria-label={ariaLabel} title={title ?? ariaLabel} {...props} />;
}
