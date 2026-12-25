import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium transition-colors",
  {
    variants: {
      variant: {
        default: "border-primary/30 bg-primary/14 text-primary",
        secondary: "border-border bg-secondary text-secondary-foreground",
        outline: "border-input bg-transparent text-muted-foreground",
        destructive: "border-destructive/40 bg-destructive/12 text-destructive",
        success: "border-success/40 bg-success/12 text-success",
        warning: "border-amber-500/40 bg-amber-500/12 text-amber-500",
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
