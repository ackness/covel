import type { ComponentProps, ReactNode } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Progress } from "@/components/ui/progress.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { cn } from "@/lib/utils";

/** Labeled setting row: title + optional description on the left, control aligned right (stacks cleanly on phone). */
export function SettingRow({
  label,
  description,
  control,
  htmlFor,
  compact = false,
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  htmlFor?: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      data-slot="setting-row"
      data-compact={compact ? "true" : undefined}
      className={cn(
        "flex flex-col sm:flex-row sm:items-center sm:justify-between",
        compact ? "gap-1.5 py-1.5 sm:gap-3" : "gap-2 py-2.5 sm:gap-4",
        className,
      )}
    >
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
    <section data-slot="panel-section" className={cn("w-full min-w-0 space-y-3", className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** Layered surface card honoring Covel's surface/raised hierarchy and hairline borders. */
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
        "rounded-md border border-transparent p-3.5 shadow-[var(--card-shadow)]",
        level === "raised" ? "bg-secondary" : "bg-card",
        interactive &&
          "cursor-pointer transition-[border-color,background-color,box-shadow,transform] duration-[var(--dur-fast)] ease-[var(--ease-out)] hover:border-input hover:bg-secondary/70 active:scale-[0.98]",
        className,
      )}
      {...props}
    />
  );
}

/** Layout-matched shimmering placeholder rows for async sections and dialogs. */
export function ListSkeleton({ label, rows = 3, className }: { label: string; rows?: number; className?: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className={cn("space-y-2.5", className)}>
      <span className="sr-only forced-colors:not-sr-only forced-colors:block forced-colors:text-xs">{label}</span>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="covel-shimmer h-14 w-full rounded-md" />)}
    </div>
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
    <div data-slot="empty-state" className={cn("flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border px-4 py-8 text-center", className)}>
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
    <div data-slot="meter-bar" className={cn("space-y-1", className)} data-trend={trend}>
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
        <Progress value={share} trend={trend} aria-label={label} />
      ) : null}
    </div>
  );
}

/** Shared toggle grid for optional extra plugins in both GettingReady and WorldEditor. */
export function ExtraPluginList({
  legend,
  plugins,
  selected,
  onToggle,
  disabled,
  gridClassName,
}: {
  legend: string;
  plugins: readonly { id: string; title: string; summary?: string }[];
  selected: ReadonlySet<string>;
  onToggle: (id: string, on: boolean) => void;
  disabled?: boolean;
  gridClassName: string;
}) {
  if (plugins.length === 0) return null;
  return (
    <fieldset className="space-y-2 border-0 p-0">
      <legend className="text-xs font-medium text-muted-foreground">{legend}</legend>
      <div className={cn("grid grid-cols-1 gap-2", gridClassName)}>
        {plugins.map((plugin) => {
          const enabled = selected.has(plugin.id);
          return (
            <label
              key={plugin.id}
              title={plugin.summary}
              className={cn(
                "flex cursor-pointer items-center justify-between gap-2 rounded-sm border px-3 py-2 text-xs transition-colors",
                enabled
                  ? "border-primary/40 bg-primary/8 text-foreground"
                  : "border-border bg-secondary/40 text-muted-foreground hover:border-input hover:text-foreground",
              )}
            >
              <span className="truncate font-medium">{plugin.title}</span>
              <Switch checked={enabled} disabled={disabled} onCheckedChange={(v) => onToggle(plugin.id, v)} aria-label={plugin.title} />
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
