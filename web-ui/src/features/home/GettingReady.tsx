import type { Json } from "#kernel";
import { ChevronDown, RotateCcw, SlidersHorizontal, X } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";
import type { Start, WorldInfo } from "@/api/client.ts";
import { ExtraPluginList } from "@/components/patterns.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Label } from "@/components/ui/label.tsx";
import { SelectField } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { exclusivePeersOf, isPluginInSlot } from "@/lib/plugin-meta.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

const DEFAULT_PACK = "__world_default__";
const CUSTOM_PACK = "__custom__";

export type ReadyDraft = {
  pack: string;
  main: string;
  plugins: string[];
  extensions: string[];
};

export function defaultReady(world: WorldInfo): ReadyDraft {
  const main = world.main ?? "official.narrator";
  return {
    pack: DEFAULT_PACK,
    main,
    plugins: [...(world.plugins ?? [main])],
    extensions: [],
  };
}

function samePluginSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((id) => sb.has(id));
}

function resolvePackId(world: WorldInfo, packs: Start["gameplayPacks"], main: string, plugins: readonly string[]): string {
  const defaultMain = world.main ?? "official.narrator";
  const defaultPlugins = world.plugins ?? [defaultMain];
  if (main === defaultMain && samePluginSet(plugins, defaultPlugins)) return DEFAULT_PACK;
  const matched = packs.find((pack) => pack.main === main && samePluginSet(plugins, pack.plugins));
  return matched ? matched.id : CUSTOM_PACK;
}

function RadioPillGroup({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { id: string; title: string; summary?: string }[];
  value: string;
  onChange: (next: string) => void;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeIdx = Math.max(0, options.findIndex((o) => o.id === value));

  const move = (nextIdx: number) => {
    const target = options[nextIdx];
    if (!target) return;
    refs.current[nextIdx]?.focus();
    if (target.id !== value) onChange(target.id);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (options.length <= 1) return;
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    let next: number | undefined;
    if (event.key === "ArrowRight") next = (idx + (rtl ? -1 : 1) + options.length) % options.length;
    else if (event.key === "ArrowLeft") next = (idx + (rtl ? 1 : -1) + options.length) % options.length;
    else if (event.key === "ArrowDown") next = (idx + 1) % options.length;
    else if (event.key === "ArrowUp") next = (idx - 1 + options.length) % options.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = options.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    move(next);
  };

  return (
    <div role="radiogroup" aria-label={label} data-slot="ready-radiogroup" className="flex flex-wrap gap-2">
      {options.map((entry, idx) => {
        const selected = entry.id === value;
        return (
          <button
            key={entry.id || "none"}
            ref={(el) => {
              refs.current[idx] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={idx === activeIdx ? 0 : -1}
            title={entry.summary || undefined}
            onClick={() => move(idx)}
            onKeyDown={(event) => handleKeyDown(event, idx)}
            className={cn(
              "cursor-pointer rounded-sm border px-3 py-1.5 text-xs font-medium transition-colors duration-[var(--dur-fast)] ease-[var(--ease-out)] active:scale-[0.985]",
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
  );
}

function isCustomized(world: WorldInfo, draft: ReadyDraft): boolean {
  const defaultMain = world.main ?? "official.narrator";
  return draft.main !== defaultMain || !samePluginSet(draft.plugins, world.plugins ?? [defaultMain]);
}

export function GettingReady({
  world,
  info,
  value,
  onChange,
}: {
  world: WorldInfo;
  info: Start;
  value: ReadyDraft;
  onChange: (next: ReadyDraft) => void;
}) {
  const { t } = useApp();
  const defaultMain = world.main ?? "official.narrator";
  const defaultPlugins = world.plugins ?? [defaultMain];

  const mainPlugins = info.plugins.filter((p) => isPluginInSlot(p, "main") || p.id === defaultMain);
  const combatPlugins = info.plugins.filter((p) => isPluginInSlot(p, "combat"));
  const extraPlugins = info.plugins.filter((p) => !isPluginInSlot(p, "main") && !isPluginInSlot(p, "combat") && p.id !== defaultMain);

  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const chosenPlugins = new Set(value.plugins);
  const chosenExtensions = new Set(value.extensions);

  const customized = isCustomized(world, value);
  const hasAnyChange = customized || chosenExtensions.size > 0;
  const activePack = info.gameplayPacks.find((p) => p.id === value.pack);
  const activeCombat = combatPlugins.find((p) => chosenPlugins.has(p.id))?.id ?? "";

  const handlePackChange = (packId: string) => {
    if (packId === CUSTOM_PACK) return;
    const pack = info.gameplayPacks.find((p) => p.id === packId);
    onChange({
      pack: packId,
      main: pack ? pack.main : defaultMain,
      plugins: pack ? [...pack.plugins] : [...defaultPlugins],
      extensions: value.extensions,
    });
  };

  const handleMainChange = (nextMain: string) => {
    const next = new Set(chosenPlugins);
    for (const p of mainPlugins) next.delete(p.id);
    next.add(nextMain);
    const plugins = [...next];
    onChange({ pack: resolvePackId(world, info.gameplayPacks, nextMain, plugins), main: nextMain, plugins, extensions: value.extensions });
  };

  const handleCombatChange = (nextCombat: string) => {
    const next = new Set(chosenPlugins);
    for (const p of combatPlugins) next.delete(p.id);
    if (nextCombat) next.add(nextCombat);
    const plugins = [...next];
    onChange({ pack: resolvePackId(world, info.gameplayPacks, value.main, plugins), main: value.main, plugins, extensions: value.extensions });
  };

  const handleExtraToggle = (pluginId: string, checked: boolean) => {
    const next = new Set(chosenPlugins);
    if (checked) {
      next.add(pluginId);
      for (const peer of exclusivePeersOf(pluginId, info.plugins)) next.delete(peer);
    } else next.delete(pluginId);
    const plugins = [...next];
    onChange({ pack: resolvePackId(world, info.gameplayPacks, value.main, plugins), main: value.main, plugins, extensions: value.extensions });
  };

  const handleExtensionToggle = (extId: string, checked: boolean) => {
    const next = new Set(chosenExtensions);
    if (checked) next.add(extId);
    else next.delete(extId);
    onChange({ ...value, extensions: [...next] });
  };

  const handleReset = () => {
    onChange(defaultReady(world));
  };

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <Collapsible open={open} onOpenChange={setOpen} data-slot="getting-ready" className="pt-0.5">
      <CollapsibleTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          className="inline-flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 text-start text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <SlidersHorizontal className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{t("customize_gameplay")}</span>
          {hasAnyChange ? (
            <Badge variant="default" className="shrink-0">
              {t("customized_badge")}
            </Badge>
          ) : null}
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-[var(--dur-fast)] ease-[var(--ease-out)]",
              open && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent data-slot="getting-ready-panel" onKeyDown={handlePanelKeyDown}>
        <div className="@container/ready mt-3 space-y-5 rounded-md border border-border/80 bg-card p-4">
          <div className="covel-ready-panel-header hidden items-center justify-between gap-2 border-b border-border/70 pb-3">
            <span className="inline-flex min-w-0 items-center gap-2 text-xs font-semibold text-foreground">
              <SlidersHorizontal className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span className="truncate">{t("customize_gameplay")}</span>
            </span>
            <IconButton
              variant="ghost"
              size="icon-sm"
              aria-label={t("close")}
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
            >
              <X aria-hidden="true" />
            </IconButton>
          </div>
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
            <SelectField
              id="getting-ready-pack"
              aria-label={t("gameplay_pack")}
              value={value.pack}
              onValueChange={handlePackChange}
              options={[
                { value: DEFAULT_PACK, label: t("gameplay_default") },
                ...(value.pack === CUSTOM_PACK ? [{ value: CUSTOM_PACK, label: t("customized_badge") }] : []),
                ...info.gameplayPacks.map((pack) => ({ value: pack.id, label: pack.title })),
              ]}
            />
            {activePack?.summary ? (
              <p className="text-xs leading-relaxed text-muted-foreground">{activePack.summary}</p>
            ) : null}
          </div>

          {mainPlugins.length > 1 ? (
            <fieldset className="space-y-2 border-0 p-0">
              <legend className="text-xs font-medium text-muted-foreground">{t("narrator_slot")}</legend>
              <RadioPillGroup
                label={t("narrator_slot")}
                options={mainPlugins}
                value={value.main}
                onChange={handleMainChange}
              />
            </fieldset>
          ) : null}

          {combatPlugins.length > 0 ? (
            <fieldset className="space-y-2 border-0 p-0">
              <legend className="text-xs font-medium text-muted-foreground">{t("combat_slot")}</legend>
              <RadioPillGroup
                label={t("combat_slot")}
                options={[{ id: "", title: t("combat_none"), summary: "" }, ...combatPlugins]}
                value={activeCombat}
                onChange={handleCombatChange}
              />
            </fieldset>
          ) : null}

          <ExtraPluginList
            legend={t("extra_plugins")}
            plugins={extraPlugins}
            selected={chosenPlugins}
            onToggle={handleExtraToggle}
            gridClassName="@sm/ready:grid-cols-2 @2xl/ready:grid-cols-3"
          />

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

/** Builds `extensions` and optional `main`/`plugins` override fields for `POST /games` from the current GettingReady state. */
export function readyPayload(world: WorldInfo, draft: ReadyDraft): { extensions: string[]; main?: string; plugins?: Json } {
  return {
    extensions: [...draft.extensions],
    ...(isCustomized(world, draft) ? { main: draft.main, plugins: [...new Set(draft.plugins)] } : {}),
  };
}
