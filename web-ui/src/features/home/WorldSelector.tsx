import { AlertTriangle, Check, Pencil } from "lucide-react";
import type { WorldInfo } from "@/api/client.ts";
import { PanelSection } from "@/components/patterns.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

export function WorldSelector({
  worlds,
  selectedId,
  onSelect,
}: {
  worlds: WorldInfo[];
  selectedId: string | undefined;
  onSelect: (worldId: string) => void;
}) {
  const { t } = useApp();
  if (worlds.length <= 1) return null;

  return (
    <PanelSection title={t("worlds")}>
      <nav aria-label={t("worlds")} data-slot="world-selector" className="worlds @container/worlds">
        <div className="grid grid-cols-1 gap-3 @sm/worlds:grid-cols-2 @3xl/worlds:grid-cols-4">
          {worlds.map((item) => {
            const selected = item.id === selectedId;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={selected}
                aria-current={selected ? "true" : undefined}
                data-slot="world-card"
                data-world-id={item.id}
                onClick={() => onSelect(item.id)}
                className={cn(
                  "group/card flex cursor-pointer flex-col overflow-hidden rounded-lg border bg-card text-start shadow-[var(--card-shadow)] transition-[border-color,box-shadow,transform] duration-[var(--dur-fast)] ease-[var(--ease-out)] active:scale-[0.985]",
                  selected
                    ? "border-primary ring-2 ring-primary/25 shadow-[var(--shadow-md)]"
                    : "border-border hover:border-input hover:shadow-[var(--shadow-md)]",
                )}
              >
                <div className="relative aspect-[16/10] w-full overflow-hidden bg-secondary">
                  {item.cover ? (
                    <img
                      src={`/worlds/${item.cover}`}
                      alt=""
                      loading="lazy"
                      className="size-full object-cover transition-transform duration-300 ease-[var(--ease-out)] group-hover/card:scale-[1.03]"
                    />
                  ) : (
                    <div
                      aria-hidden="true"
                      className="flex size-full items-end bg-gradient-to-br from-primary/18 via-secondary to-card p-3"
                    >
                      <span className="covel-tabular text-xs font-medium text-muted-foreground">{item.id}</span>
                    </div>
                  )}
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-[var(--thumb-scrim)] opacity-75"
                  />
                  <div className="absolute end-2 top-2 flex items-center gap-1">
                    {item.editable ? (
                      <Badge variant="secondary" className="bg-popover/90 backdrop-blur-xs">
                        <Pencil className="size-2.5" aria-hidden="true" />
                      </Badge>
                    ) : null}
                    {item.problem ? (
                      <Badge variant="destructive" className="bg-popover/95">
                        <AlertTriangle className="size-3" aria-hidden="true" />
                      </Badge>
                    ) : null}
                    {selected ? (
                      <span
                        aria-hidden="true"
                        className="flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-[var(--shadow-sm)]"
                      >
                        <Check className="size-3" />
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-1 flex-col gap-1 p-3">
                  <span className="line-clamp-1 text-sm font-semibold tracking-tight text-foreground">
                    {item.title}
                  </span>
                  {item.summary ? (
                    <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{item.summary}</p>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      </nav>
    </PanelSection>
  );
}
