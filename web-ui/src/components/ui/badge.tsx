import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium transition-colors",
  {
    variants: {
      variant: {
        default: "border-primary/30 bg-primary/14 text-[color-mix(in_srgb,var(--accent)_82%,var(--text))]",
        secondary: "border-border bg-secondary text-secondary-foreground",
        outline: "border-input bg-transparent text-muted-foreground",
        destructive: "border-destructive/40 bg-destructive/12 text-[color-mix(in_srgb,var(--danger)_82%,var(--text))]",
        success: "border-success/40 bg-success/12 text-[color-mix(in_srgb,var(--good)_82%,var(--text))]",
        warning: "border-warning/40 bg-warning/12 text-[color-mix(in_srgb,var(--warn)_82%,var(--text))]",
      },
    },
    defaultVariants: {
      variant: "secondary",
    },
  },
);

export type BadgeProps = ComponentProps<"span"> & VariantProps<typeof badgeVariants>;

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}
