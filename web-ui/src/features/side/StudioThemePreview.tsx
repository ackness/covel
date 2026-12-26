import type { Json } from "#kernel";
import { useEffect, useMemo, useState } from "react";
import type { ThemeSettingMeta } from "@/api/client.ts";
import { SchemaForm } from "@/components/SchemaForm.tsx";
import { SegmentedControl } from "@/components/SegmentedControl.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { themeSettingsToSchema } from "@/lib/theme-rescue.ts";
import { useApp, type GameCallResult } from "@/state/app.tsx";

type ThemeStatus = {
  themeModes?: ("dark" | "light")[];
  themeSettings?: Record<string, ThemeSettingMeta>;
};

export function StudioThemePreview({
  encodedId,
  seen,
  callDirect,
}: {
  encodedId: string;
  seen: number;
  callDirect: (name: string, input: Json, at?: number) => Promise<GameCallResult>;
}) {
  const { language, safeMode, t } = useApp();
  const [modes, setModes] = useState<("dark" | "light")[]>(["dark", "light"]);
  const [specs, setSpecs] = useState<Record<string, ThemeSettingMeta> | undefined>(undefined);
  const [previewMode, setPreviewMode] = useState<"dark" | "light">("dark");
  const [values, setValues] = useState<Record<string, Json>>({});

  useEffect(() => {
    let alive = true;
    void callDirect("studio@1/status", null).then((res) => {
      if (!alive || !res.ok || !res.value || typeof res.value !== "object") return;
      const st = res.value as ThemeStatus;
      const nextModes: ("dark" | "light")[] = st.themeModes?.length ? st.themeModes : ["dark"];
      setModes(nextModes);
      setPreviewMode((cur) => (nextModes.includes(cur) ? cur : nextModes[0]!));
      setSpecs(st.themeSettings);
    });
    return () => { alive = false; };
  }, [encodedId, seen, callDirect]);

  const schemaBundle = useMemo(
    () => (specs && Object.keys(specs).length > 0 ? themeSettingsToSchema(specs) : null),
    [specs],
  );

  const effectiveValues = useMemo(() => {
    if (!specs) return {};
    return Object.fromEntries(
      Object.entries(specs).map(([k, spec]) => [k, Object.hasOwn(values, k) ? values[k]! : (spec.default as Json)]),
    );
  }, [specs, values]);

  const previewSrc = useMemo(() => {
    const params = new URLSearchParams({ language, mode: previewMode, v: String(seen) });
    if (safeMode) params.set("safe", "1");
    if (!safeMode && Object.keys(effectiveValues).length > 0) params.set("s", JSON.stringify(effectiveValues));
    return `/studio/${encodedId}/theme-preview?${params.toString()}`;
  }, [encodedId, language, previewMode, seen, safeMode, effectiveValues]);

  return (
    <section
      data-slot="side-card"
      className="card min-w-0 space-y-2.5 overflow-hidden rounded-md border border-border bg-card p-3 shadow-[var(--card-shadow)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold tracking-tight text-foreground">{t("studio_theme_preview")}</h2>
        {modes.length > 1 ? (
          <SegmentedControl
            size="sm"
            aria-label={t("studio_theme_preview")}
            value={previewMode}
            options={[
              { value: "dark", label: t("dark_mode") },
              { value: "light", label: t("light_mode") },
            ]}
            onValueChange={(next) => setPreviewMode(next as "dark" | "light")}
          />
        ) : null}
      </div>

      {safeMode ? <Alert variant="warning">{t("studio_theme_preview_safe")}</Alert> : null}

      {schemaBundle && !safeMode ? (
        <div className="rounded-sm border border-border/70 bg-secondary/25 px-2.5 py-1.5">
          <SchemaForm
            compact
            key={`${encodedId}:${seen}:${Object.keys(specs ?? {}).join(",")}`}
            schema={schemaBundle.schema}
            values={effectiveValues}
            labels={schemaBundle.labels}
            onChange={(next) => setValues(next)}
          />
        </div>
      ) : null}

      <iframe
        data-slot="studio-theme-preview"
        sandbox=""
        title={t("studio_theme_preview")}
        src={previewSrc}
        className="h-[28rem] w-full rounded-sm border border-border bg-background"
      />
    </section>
  );
}
