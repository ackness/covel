import type { Json } from "#kernel";
import { ChevronDown, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import type { Start, WorldInfo } from "@/api/client.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Label } from "@/components/ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

const DEFAULT_PACK = "__world_default__";

export type ReadySelection = {
  extensions: string[];
  customized: boolean;
  main?: string;
  plugins?: string[];
};

export function GettingReady({
  world,
  info,
  onChange,
}: {
  world: WorldInfo;
  info: Start;
  onChange: (next: ReadySelection) => void;
}) {
  const { t } = useApp();
  const defaultMain = world.main ?? "official.narrator";
  const defaultPlugins = world.plugins ?? [defaultMain];
  const defaultSet = new Set(defaultPlugins);

  const mainPlugins = info.plugins.filter((p) => p.slot === "main" || p.id === defaultMain);
  const combatPlugins = info.plugins.filter((p) => p.slot === "combat");
  const extraPlugins = info.plugins.filter((p) => !p.slot && p.id !== defaultMain);

  const [open, setOpen] = useState(false);
  const [chosenPack, setChosenPack] = useState<string>(DEFAULT_PACK);
  const [chosenMain, setChosenMain] = useState<string>(defaultMain);
  const [chosenPlugins, setChosenPlugins] = useState<Set<string>>(() => new Set(defaultPlugins));
  const [chosenExtensions, setChosenExtensions] = useState<Set<string>>(() => new Set());

  const computeCustom = (mainId: string, set: Set<string>): boolean =>
    mainId !== defaultMain || set.size !== defaultSet.size || [...set].some((id) => !defaultSet.has(id));

  const emit = (mainId: string, set: Set<string>, exts: Set<string>) => {
    const customized = computeCustom(mainId, set);
    onChange({
      extensions: [...exts],
      customized,
      ...(customized ? { main: mainId, plugins: [...set] } : {}),
    });
  };

  const customized = computeCustom(chosenMain, chosenPlugins);
  const hasAnyChange = customized || chosenExtensions.size > 0;
  const activePack = info.gameplayPacks.find((p) => p.id === chosenPack);
  const activeCombat = combatPlugins.find((p) => chosenPlugins.has(p.id))?.id ?? "";

  const handlePackChange = (value: string) => {
    setChosenPack(value);
    const pack = info.gameplayPacks.find((p) => p.id === value);
    const nextMain = pack ? pack.main : defaultMain;
    const nextPlugins = new Set(pack ? pack.plugins : defaultPlugins);
    setChosenMain(nextMain);
    setChosenPlugins(nextPlugins);
    emit(nextMain, nextPlugins, chosenExtensions);
  };

  const handleMainChange = (nextMain: string) => {
    setChosenPack(DEFAULT_PACK);
    const next = new Set(chosenPlugins);
    for (const p of mainPlugins) next.delete(p.id);
    next.add(nextMain);
    setChosenMain(nextMain);
    setChosenPlugins(next);
    emit(nextMain, next, chosenExtensions);
  };

  const handleCombatChange = (nextCombat: string) => {
    setChosenPack(DEFAULT_PACK);
    const next = new Set(chosenPlugins);
    for (const p of combatPlugins) next.delete(p.id);
    if (nextCombat) next.add(nextCombat);
    setChosenPlugins(next);
    emit(chosenMain, next, chosenExtensions);
  };

  const handleExtraToggle = (pluginId: string, checked: boolean) => {
    setChosenPack(DEFAULT_PACK);
    const next = new Set(chosenPlugins);
    if (checked) next.add(pluginId);
    else next.delete(pluginId);
    setChosenPlugins(next);
    emit(chosenMain, next, chosenExtensions);
  };

  const handleExtensionToggle = (extId: string, checked: boolean) => {
    const next = new Set(chosenExtensions);
    if (checked) next.add(extId);
    else next.delete(extId);
    setChosenExtensions(next);
    emit(chosenMain, chosenPlugins, next);
  };

  const handleReset = () => {
    const freshPlugins = new Set(defaultPlugins);
    const freshExts = new Set<string>();
    setChosenPack(DEFAULT_PACK);
    setChosenMain(defaultMain);
    setChosenPlugins(freshPlugins);
    setChosenExtensions(freshExts);
    emit(defaultMain, freshPlugins, freshExts);
  };

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-slot="getting-ready"
      className="rounded-md border border-border/85 bg-card/85 backdrop-blur-sm"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-start text-sm font-medium text-foreground transition-colors hover:bg-accent/50"
        >
          <span className="flex min-w-0 items-center gap-2">
            <SlidersHorizontal className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{t("customize_gameplay")}</span>
            {hasAnyChange ? (
              <Badge variant="default" className="shrink-0">
                {t("customized_badge")}
              </Badge>
            ) : null}
          </span>
          <ChevronDown
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-[var(--dur-fast)] ease-[var(--ease-out)]",
              open && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent>
        <div className="@container/ready space-y-5 border-t border-border px-4 py-4">
          {world.extensions.length > 0 ? (
            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">{t("extensions")}</div>
              <div className="grid grid-cols-1 gap-2 @md/ready:grid-cols-2">
                {world.extensions.map((ext) => {
                  const checked = chosenExtensions.has(ext.id);
                  const disabled = Boolean(ext.problem);
                  return (
                    <label
                      key={ext.id}
                      className={cn(
                        "flex items-start justify-between gap-3 rounded-sm border border-border bg-secondary/45 px-3 py-2.5 transition-colors",
                        !disabled && "cursor-pointer hover:border-input hover:bg-secondary/80",
                        disabled && "opacity-60",
                      )}
                    >
                      <span className="min-w-0 space-y-0.5">
                        <span className="block text-sm font-medium text-foreground">{ext.title}</span>
                        {ext.summary ? <span className="block text-xs text-muted-foreground">{ext.summary}</span> : null}
                        {ext.problem ? <span className="block text-xs text-destructive">{ext.problem}</span> : null}
                      </span>
                      <Switch
                        checked={checked}
                        disabled={disabled}
                        onCheckedChange={(v) => handleExtensionToggle(ext.id, v)}
                        aria-label={ext.title}
                      />
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="getting-ready-pack">{t("gameplay_pack")}</Label>
            <Select value={chosenPack} onValueChange={handlePackChange}>
              <SelectTrigger id="getting-ready-pack" aria-label={t("gameplay_pack")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_PACK}>{t("gameplay_default")}</SelectItem>
                {info.gameplayPacks.map((pack) => (
                  <SelectItem key={pack.id} value={pack.id}>
                    {pack.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {activePack?.summary ? (
              <p className="text-xs leading-relaxed text-muted-foreground">{activePack.summary}</p>
            ) : null}
          </div>

          {mainPlugins.length > 1 ? (
            <fieldset className="space-y-2 border-0 p-0">
              <legend className="text-xs font-medium text-muted-foreground">{t("narrator_slot")}</legend>
              <div role="radiogroup" aria-label={t("narrator_slot")} className="flex flex-wrap gap-2">
                {mainPlugins.map((plugin) => {
                  const selected = chosenMain === plugin.id;
                  return (
                    <button
                      key={plugin.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      title={plugin.summary}
                      onClick={() => handleMainChange(plugin.id)}
                      className={cn(
                        "cursor-pointer rounded-sm border px-3 py-1.5 text-xs font-medium transition-colors active:scale-[0.985]",
                        selected
                          ? "border-primary bg-primary/15 text-foreground ring-1 ring-primary/35"
                          : "border-border bg-secondary/50 text-muted-foreground hover:border-input hover:text-foreground",
                      )}
                    >
                      {plugin.title}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          ) : null}

          {combatPlugins.length > 0 ? (
            <fieldset className="space-y-2 border-0 p-0">
              <legend className="text-xs font-medium text-muted-foreground">{t("combat_slot")}</legend>
              <div role="radiogroup" aria-label={t("combat_slot")} className="flex flex-wrap gap-2">
                {[
                  { id: "", title: t("combat_none"), summary: "" },
                  ...combatPlugins,
                ].map((entry) => {
                  const selected = activeCombat === entry.id;
                  return (
                    <button
                      key={entry.id || "none"}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      title={entry.summary || undefined}
                      onClick={() => handleCombatChange(entry.id)}
                      className={cn(
                        "cursor-pointer rounded-sm border px-3 py-1.5 text-xs font-medium transition-colors active:scale-[0.985]",
                        selected
                          ? "border-primary bg-primary/15 text-foreground ring-1 ring-primary/35"
                          : "border-border bg-secondary/50 text-muted-foreground hover:border-input hover:text-foreground",
                      )}
                    >
                      {entry.title}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          ) : null}

          {extraPlugins.length > 0 ? (
            <fieldset className="space-y-2 border-0 p-0">
              <legend className="text-xs font-medium text-muted-foreground">{t("extra_plugins")}</legend>
              <div className="grid grid-cols-1 gap-2 @sm/ready:grid-cols-2 @2xl/ready:grid-cols-3">
                {extraPlugins.map((plugin) => {
                  const enabled = chosenPlugins.has(plugin.id);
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
                      <Switch
                        checked={enabled}
                        onCheckedChange={(v) => handleExtraToggle(plugin.id, v)}
                        aria-label={plugin.title}
                      />
                    </label>
                  );
                })}
              </div>
            </fieldset>
          ) : null}

          {hasAnyChange ? (
            <div className="flex justify-end pt-1">
              <Button variant="ghost" size="sm" onClick={handleReset}>
                <RotateCcw aria-hidden="true" />
                {t("reset_world_default")}
              </Button>
            </div>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Builds optional override fields for `POST /games` from the current GettingReady selection. */
export function readyOverrides(selection: ReadySelection): Record<string, Json> {
  return selection.customized && selection.main && selection.plugins
    ? { main: selection.main, plugins: selection.plugins }
    : {};
}
