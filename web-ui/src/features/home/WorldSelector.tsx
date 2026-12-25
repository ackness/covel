import { AlertTriangle, Check, Pencil } from "lucide-react";
import type { WorldInfo } from "@/api/client.ts";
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
    <section data-slot="home-worlds" className="covel-home-worlds space-y-3">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("worlds")}</h2>
      <nav aria-label={t("worlds")} data-slot="world-selector" className="worlds @container/worlds">
        <div className="covel-world-grid">
          {worlds.map((item) => {
            const selected = item.id === selectedId;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={selected}
                data-slot="world-card"
                data-world-id={item.id}
                onClick={() => onSelect(item.id)}
                className={cn(
                  "covel-world-card group/card flex cursor-pointer flex-col gap-2 text-start transition-[transform,opacity] duration-[var(--dur-fast)] ease-[var(--ease-out)] active:scale-[0.985]",
                  !selected && "opacity-85 hover:opacity-100",
                )}
              >
                <div
                  data-slot="world-card-media"
                  className={cn(
                    "relative aspect-[16/10] w-full overflow-hidden rounded-md bg-secondary transition-[box-shadow,border-color] duration-[var(--dur-fast)] ease-[var(--ease-out)]",
                    selected
                      ? "ring-2 ring-primary ring-offset-2 ring-offset-background shadow-[var(--shadow-md)]"
                      : "ring-1 ring-border/75 group-hover/card:ring-input",
                  )}
                >
                  {item.cover ? (
                    <img
                      src={`/worlds/${item.cover}`}
                      alt=""
                      loading="lazy"
                      className="size-full object-cover transition-transform duration-[var(--dur-slow)] ease-[var(--ease-out)] group-hover/card:scale-[1.04]"
                    />
                  ) : (
                    <div
                      aria-hidden="true"
                      className="flex size-full items-end bg-gradient-to-br from-primary/18 via-secondary to-card p-3"
                    >
                      <span className="covel-tabular text-xs font-medium text-muted-foreground">{item.id}</span>
                    </div>
                  )}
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

                <span
                  data-slot="world-card-label"
                  className={cn(
                    "line-clamp-1 px-0.5 text-sm tracking-tight transition-colors",
                    selected ? "font-semibold text-foreground" : "font-medium text-muted-foreground group-hover/card:text-foreground",
                  )}
                >
                  {item.title}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </section>
  );
}
