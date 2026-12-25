import { cva, type VariantProps } from "class-variance-authority";
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

const alertVariants = cva(
  "flex items-start gap-2.5 rounded-md border px-3.5 py-2.5 text-sm leading-relaxed",
  {
    variants: {
      variant: {
        info: "border-info/35 bg-info/10 text-foreground [&_svg]:text-info",
        warning: "border-warning/40 bg-warning/10 text-foreground [&_svg]:text-warning",
        destructive: "border-destructive/40 bg-destructive/10 text-destructive [&_svg]:text-destructive",
        success: "border-success/40 bg-success/10 text-foreground [&_svg]:text-success",
      },
    },
    defaultVariants: {
      variant: "info",
    },
  },
);

const ICONS = {
  info: Info,
  warning: AlertTriangle,
  destructive: AlertCircle,
  success: CheckCircle2,
} as const;

export type AlertProps = ComponentProps<"div"> &
  VariantProps<typeof alertVariants> & {
    title?: ReactNode;
    action?: ReactNode;
    hideIcon?: boolean;
  };

/** Tier 2 notification: persistent inline contextual banner with semantic icon and optional action. */
export function Alert({ className, variant = "info", title, action, hideIcon = false, children, ...props }: AlertProps) {
  const tone = variant ?? "info";
  const Icon = ICONS[tone];
  return (
    <div
      data-slot="alert"
      role={tone === "destructive" ? "alert" : "status"}
      aria-live={tone === "destructive" ? "assertive" : "polite"}
      className={cn(alertVariants({ variant: tone }), className)}
      {...props}
    >
      {!hideIcon ? <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" /> : null}
      <div className="min-w-0 flex-1 space-y-0.5">
        {title ? <AlertTitle>{title}</AlertTitle> : null}
        {children ? <div className="text-xs leading-relaxed text-muted-foreground">{children}</div> : null}
      </div>
      {action ? <div className="flex shrink-0 items-center gap-1.5">{action}</div> : null}
    </div>
  );
}

export function AlertTitle({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="alert-title" className={cn("font-medium text-foreground", className)} {...props} />;
}

export function AlertDescription({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="alert-description" className={cn("text-xs leading-relaxed text-muted-foreground", className)} {...props} />;
}
