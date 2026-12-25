import type { ComponentProps, ReactNode } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Progress } from "@/components/ui/progress.tsx";
import { cn } from "@/lib/utils";

/** Labeled setting row: title + optional description on the left, control aligned right (stacks cleanly on phone). */
export function SettingRow({
  label,
  description,
  control,
  htmlFor,
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  htmlFor?: string;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4", className)}>
      <div className="min-w-0 flex-1 space-y-0.5">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block text-sm font-medium text-foreground">
            {label}
          </label>
        ) : (
          <div className="text-sm font-medium text-foreground">{label}</div>
        )}
        {description ? <p className="text-xs leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">{control}</div>
    </div>
  );
}

/** Section container with uppercase-free crisp heading, optional trailing action, and consistent vertical rhythm. */
export function PanelSection({
  title,
  description,
  action,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("space-y-3", className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-sm font-semibold tracking-tight text-foreground">{title}</h3>
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** Layered surface card honoring V3's surface/raised hierarchy and hairline borders. */
export function SurfaceCard({
  level = "surface",
  interactive = false,
  className,
  ...props
}: ComponentProps<"div"> & { level?: "surface" | "raised"; interactive?: boolean }) {
  return (
    <div
      data-slot="surface-card"
      className={cn(
        "rounded-md border border-border p-3.5 shadow-[var(--shadow-sm)]",
        level === "raised" ? "bg-secondary" : "bg-card",
        interactive &&
          "cursor-pointer transition-[border-color,background-color,box-shadow,transform] duration-[var(--dur-fast)] ease-[var(--ease-out)] hover:border-input hover:bg-secondary/70 active:scale-[0.985]",
        className,
      )}
      {...props}
    />
  );
}

/** Centered empty-state block with muted icon, concise title, helper copy, and optional action. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border px-4 py-8 text-center", className)}>
      {icon ? <div className="text-muted-foreground [&_svg]:size-5">{icon}</div> : null}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description ? <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">{description}</p> : null}
      {action ? <div className="pt-1">{action}</div> : null}
    </div>
  );
}

const STATUS_STYLE = {
  idle: { badge: "outline", dot: "bg-muted-foreground" },
  active: { badge: "default", dot: "bg-primary" },
  success: { badge: "success", dot: "bg-success" },
  warning: { badge: "warning", dot: "bg-warning" },
  danger: { badge: "destructive", dot: "bg-destructive" },
  info: { badge: "secondary", dot: "bg-info" },
} as const;

/** Compact semantic status badge with dot indicator. */
export function StatusBadge({
  tone = "idle",
  children,
  className,
}: {
  tone?: keyof typeof STATUS_STYLE;
  children: ReactNode;
  className?: string;
}) {
  const style = STATUS_STYLE[tone];
  return (
    <Badge variant={style.badge} className={className}>
      <span className={cn("size-1.5 rounded-full", style.dot)} aria-hidden="true" />
      {children}
    </Badge>
  );
}

/** Labeled stat/HP/clock/affinity meter with tabular-nums readout and subtle up/down trend highlight. */
export function MeterBar({
  label,
  valueText,
  share,
  trend,
  className,
}: {
  label: string;
  valueText: string;
  share?: number;
  trend?: "up" | "down";
  className?: string;
}) {
  return (
    <div className={cn("space-y-1", className)} data-trend={trend}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="truncate text-muted-foreground">{label}</span>
        <span
          className={cn(
            "covel-tabular shrink-0 font-medium text-foreground transition-colors",
            trend === "up" && "text-success",
            trend === "down" && "text-destructive",
          )}
        >
          {valueText}
        </span>
      </div>
      {share !== undefined ? (
        <Progress
          value={share}
          aria-label={label}
          indicatorClassName={cn(trend === "up" && "bg-success", trend === "down" && "bg-destructive")}
        />
      ) : null}
    </div>
  );
}

/** Consistent header for modals and sheets. */
export function ModalHeader({
  title,
  description,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("space-y-0.5 border-b border-border px-5 py-3.5 pe-12", className)}>
      <h2 className="text-base font-semibold tracking-tight text-foreground">{title}</h2>
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
    </div>
  );
}

/** Consistent footer bar for dialog/sheet/form actions. */
export function ActionFooter({
  children,
  status,
  className,
}: {
  children: ReactNode;
  status?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3", className)}>
      <div className="min-w-0 text-xs text-muted-foreground">{status}</div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}
