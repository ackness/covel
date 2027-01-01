import { AlertTriangle, Check, Pencil } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import type { WorldInfo } from "@/api/client.ts";
import { SearchField } from "@/components/SearchField.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

export function WorldSelector({
  worlds,
  selectedId,
  onSelect,
  controls,
}: {
  worlds: WorldInfo[];
  selectedId: string | undefined;
  onSelect: (worldId: string) => void;
  controls?: ReactNode;
}) {
  const { t } = useApp();
  const [query, setQuery] = useState("");
  const showSearch = worlds.length > 4;
  const visible = useMemo(() => {
    const q = showSearch ? query.trim().toLowerCase() : "";
    if (!q) return worlds;
    return worlds.filter((w) => w.title.toLowerCase().includes(q) || w.summary.toLowerCase().includes(q) || w.id.toLowerCase().includes(q));
  }, [worlds, query, showSearch]);

  if (worlds.length <= 1 && !controls) return null;

  return (
    <section data-slot="home-worlds" className="covel-home-worlds space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {worlds.length > 1 ? <h2 className="text-sm font-semibold text-muted-foreground">{t("worlds")}</h2> : <span />}
        <div className="flex flex-wrap items-center gap-2">
          {controls}
          {showSearch ? (
            <SearchField
              size="sm"
              value={query}
              placeholder={t("search_worlds")}
              aria-label={t("search_worlds")}
              clearLabel={t("clear")}
              onValueChange={setQuery}
              className="w-full sm:w-56"
            />
          ) : null}
        </div>
      </div>
      {worlds.length > 1 ? (
      <nav aria-label={t("worlds")} data-slot="world-selector" className="worlds @container/worlds">
        {visible.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-border/80 bg-card/50 px-3.5 py-2.5 text-xs text-muted-foreground">
            <span>{t("no_matching_worlds")}</span>
            <Button variant="ghost" size="xs" onClick={() => setQuery("")}>{t("clear")}</Button>
          </div>
        ) : (
        <div className="covel-world-grid">
          {visible.map((item) => {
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
                  "covel-world-card group/card relative flex cursor-pointer flex-col gap-1.5 text-start transition-[transform,opacity] duration-[var(--dur-fast)] ease-[var(--ease-out)] active:scale-[0.985]",
                  !selected && "opacity-85 hover:opacity-100",
                )}
              >
                <div
                  data-slot="world-card-media"
                  className={cn(
                    "relative aspect-[16/9] w-full overflow-hidden rounded-[var(--radius)] bg-secondary transition-[box-shadow,border-color] duration-[var(--dur-fast)] ease-[var(--ease-out)]",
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
                  <div aria-hidden="true" className="covel-world-card-scrim pointer-events-none absolute inset-x-0 bottom-0 h-3/5" />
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
                    "line-clamp-1 px-0.5 text-sm transition-colors",
                    selected ? "font-semibold" : "font-medium",
                  )}
                >
                  {item.title}
                </span>
              </button>
            );
          })}
        </div>
        )}
      </nav>
      ) : null}
    </section>
  );
}
