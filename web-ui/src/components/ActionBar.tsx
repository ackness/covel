import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type ActionBarProps = {
  start?: ReactNode;
  end?: ReactNode;
  dirty?: boolean;
  dirtyLabel?: ReactNode;
  sticky?: boolean;
  className?: string;
};

/** Unified footer/toolbar action bar with start/reset + dirty cue and trailing primary CTA alignment. */
export function ActionBar({ start, end, dirty = false, dirtyLabel, sticky = false, className }: ActionBarProps) {
  return (
    <div
      data-slot="action-bar"
      data-dirty={dirty ? "true" : undefined}
      className={cn(
        "flex flex-wrap items-center justify-between gap-2",
        sticky && "sticky bottom-0 border-t border-border bg-popover/95 pt-3 backdrop-blur-sm",
        className,
      )}
    >
      <div data-slot="action-bar-start" className="flex min-w-0 flex-wrap items-center gap-2">
        {dirty && dirtyLabel ? (
          <span
            data-slot="action-bar-dirty"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-warning"
          >
            <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
            <span>{dirtyLabel}</span>
          </span>
        ) : null}
        {start}
      </div>
      {end ? (
        <div data-slot="action-bar-end" className="ms-auto flex flex-wrap items-center justify-end gap-2">
          {end}
        </div>
      ) : null}
    </div>
  );
}
