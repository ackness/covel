import { ChevronDown, ChevronUp } from "lucide-react";
import { CardHeader } from "@/components/ui/card.js";
import type { CollapsibleCardHeaderProps } from "./types.js";

export function CollapsibleCardHeader({
  expanded,
  onToggle,
  contentId,
  level = 3,
  children,
  summary,
  className,
}: CollapsibleCardHeaderProps) {
  const trigger = (
    <button
      type="button"
      className="group/hdr flex min-h-6 w-full items-center justify-between gap-3 rounded-(--radius-control) text-left focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-controls={contentId}
    >
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        {children}
      </span>
      {expanded ? (
        <ChevronUp className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover/hdr:text-foreground" />
      ) : (
        <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover/hdr:text-foreground" />
      )}
    </button>
  );

  return (
    <CardHeader
      className={
        className
          ? `space-y-0 px-4 py-3.5 sm:px-5 ${className}`
          : "space-y-0 px-4 py-3.5 sm:px-5"
      }
    >
      {level === 2 ? (
        <h2 className="ui-title m-0 text-[15px] leading-snug">{trigger}</h2>
      ) : (
        <h3 className="ui-title m-0 text-[15px] leading-snug">{trigger}</h3>
      )}
      {!expanded && summary && (
        <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
          {summary}
        </p>
      )}
    </CardHeader>
  );
}
