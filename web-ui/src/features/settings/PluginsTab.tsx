import { RotateCcw } from "lucide-react";
import { useState } from "react";
import { readPluginDefaults, writePluginDefaults } from "@/api/client.ts";
import { PanelSection, SurfaceCard } from "@/components/patterns.tsx";
import { SchemaForm } from "@/components/SchemaForm.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

export function PluginsTab({ syncRev }: { syncRev: number }) {
  const { info, t } = useApp();
  const { toast } = useToast();
  const [resetCounts, setResetCounts] = useState<Record<string, number>>({});

  if (!info) return null;

  const configurable = info.plugins.filter(
    (p) => p.playerSettings?.properties && Object.keys(p.playerSettings.properties).length > 0,
  );
  const allExtensions = info.worlds.flatMap((w) => w.extensions.map((ext) => ({ ...ext, worldTitle: w.title })));
  const saved = readPluginDefaults();

  return (
    <div className="space-y-6">
      {configurable.length > 0 ? (
        <PanelSection title={t("plugin_defaults")}>
          <div className="space-y-3">
            {configurable.map((p) => {
              const formKey = `${p.id}:${syncRev}:${resetCounts[p.id] ?? 0}`;
              return (
                <SurfaceCard key={p.id} className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <strong className="text-sm font-semibold text-foreground">{p.title}</strong>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        const latest = readPluginDefaults();
                        delete latest[p.id];
                        writePluginDefaults(latest);
                        setResetCounts((prev) => ({ ...prev, [p.id]: (prev[p.id] ?? 0) + 1 }));
                        toast({ title: t("reset_defaults"), variant: "success", durationMs: 2000 });
                      }}
                    >
                      <RotateCcw aria-hidden="true" />
                      {t("reset_defaults")}
                    </Button>
                  </div>
                  <SchemaForm
                    key={formKey}
                    schema={p.playerSettings!}
                    values={saved[p.id] ?? {}}
                    labels={p.labels}
                    onChange={(values) => {
                      const latest = readPluginDefaults();
                      latest[p.id] = values;
                      writePluginDefaults(latest);
                    }}
                  />
                </SurfaceCard>
              );
            })}
          </div>
        </PanelSection>
      ) : null}

      {configurable.length > 0 ? <Separator /> : null}

      <PanelSection title={t("plugins")}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {info.plugins.map((p) => (
            <SurfaceCard key={p.id} className="space-y-1 py-2.5">
              <div className="text-sm font-medium text-foreground">{p.title}</div>
              {p.summary ? <p className="text-xs leading-relaxed text-muted-foreground">{p.summary}</p> : null}
              {p.problem ? <Alert variant="destructive" className="mt-1.5 py-1.5">{p.problem}</Alert> : null}
            </SurfaceCard>
          ))}
        </div>
      </PanelSection>

      {allExtensions.length > 0 ? (
        <>
          <Separator />
          <PanelSection title={t("extensions")}>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {allExtensions.map((ext) => (
                <SurfaceCard key={`${ext.worldTitle}:${ext.id}`} className="space-y-1 py-2.5">
                  <div className="text-sm font-medium text-foreground">{`${ext.title} (${ext.worldTitle})`}</div>
                  {ext.summary ? <p className="text-xs leading-relaxed text-muted-foreground">{ext.summary}</p> : null}
                  {ext.problem ? <Alert variant="destructive" className="mt-1.5 py-1.5">{ext.problem}</Alert> : null}
                </SurfaceCard>
              ))}
            </div>
          </PanelSection>
        </>
      ) : null}
    </div>
  );
}
