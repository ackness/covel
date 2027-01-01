import type { Json } from "#kernel";
import type { SchemaNode, ThemeSettingMeta } from "../../../web/messages.ts";
import {
  CUSTOM_PREFIX, DEFAULT_THEME_ID, loadScopedAppearance, loadThemeSettings, resolveEffectiveAppearance,
  resolveThemeSettings, sanitizeThemeSettingValues, saveScopedAppearance, saveThemeSettings, stripColorOverrides,
  type AppearanceOverrides, type AppearanceScope, type CustomTheme, type KnownThemeInfo, type ScopedAppearance,
  type SettingsBundle, type ThemeSettingsByTheme, type ThemeSettingsMap,
} from "./headless.ts";

/** Built-in theme IDs that apply immediately without requiring a 15s rescue trial. */
const BUILTIN_THEMES = new Set(["default", "nocturne", "ink-mist", "lantern-chronicle", "midnight-dossier", "breeze-stage"]);
export const THEME_TRIAL_SECONDS = 15;
export const SENTINEL_DELAY_MS = 300;
const ESCAPE_RESCUE_COUNT = 5;
const ESCAPE_RESCUE_WINDOW_MS = 2000;

export const isBuiltinTheme = (id: string | undefined): boolean => Boolean(id && BUILTIN_THEMES.has(id));

export type ThemeTrialDraft = {
  scope: AppearanceScope;
  scopeId?: string;
  theme: string;
  clearAllOverrides?: boolean;
  overrides?: AppearanceOverrides;
  themeSettings?: ThemeSettingsByTheme;
  resetThemeSettings?: string[];
};

/** Computes effective overrides for an active Layer-3 trial draft over a scope's base overrides. */
export function resolveTrialOverrides(base: AppearanceOverrides, trial: ThemeTrialDraft): AppearanceOverrides {
  const start = trial.clearAllOverrides ? {} : stripColorOverrides(base);
  const merged: AppearanceOverrides = { ...start, ...trial.overrides };
  for (const k of Object.keys(merged) as (keyof AppearanceOverrides)[]) {
    if (merged[k] === undefined) delete merged[k];
  }
  return merged;
}

/** Computes effective declarative themeSettings for an active Layer-3 trial draft over a scope's persisted map. */
export function resolveTrialThemeSettings(
  base: ThemeSettingsByTheme | undefined,
  trial: ThemeTrialDraft,
): ThemeSettingsByTheme {
  const out: ThemeSettingsByTheme = {};
  const reset = new Set(trial.resetThemeSettings ?? []);
  for (const [id, vals] of Object.entries(base ?? {})) {
    if (!reset.has(id) && Object.keys(vals).length > 0) out[id] = { ...vals };
  }
  for (const [id, vals] of Object.entries(trial.themeSettings ?? {})) {
    if (Object.keys(vals).length > 0) out[id] = { ...vals };
    else delete out[id];
  }
  return out;
}

/** Applies an unconfirmed in-memory Layer-3 trial draft over persisted appearance inputs without writing to storage. */
export function applyTrialOverlay(
  input: {
    globalTheme: string;
    globalOverrides: AppearanceOverrides;
    globalThemeSettings?: ThemeSettingsByTheme;
    worldId?: string;
    worldScope?: ScopedAppearance;
    gameId?: string | null;
    gameScope?: ScopedAppearance;
  },
  trial: ThemeTrialDraft | null,
) {
  if (!trial) return input;
  if (trial.scope === "global") {
    const globalThemeSettings =
      input.globalThemeSettings !== undefined
        ? resolveTrialThemeSettings(input.globalThemeSettings, trial)
        : undefined;
    return {
      ...input,
      globalTheme: trial.theme,
      globalOverrides: resolveTrialOverrides(input.globalOverrides, trial),
      ...(globalThemeSettings !== undefined ? { globalThemeSettings } : {}),
    };
  }
  const overlayScoped = (base: ScopedAppearance | undefined): ScopedAppearance => {
    const nextOv = resolveTrialOverrides(base?.overrides ?? {}, trial);
    const nextTs = resolveTrialThemeSettings(base?.themeSettings, trial);
    const scoped: ScopedAppearance = { ...base, theme: trial.theme };
    if (Object.keys(nextOv).length > 0) scoped.overrides = nextOv;
    else delete scoped.overrides;
    if (Object.keys(nextTs).length > 0) scoped.themeSettings = nextTs;
    else delete scoped.themeSettings;
    return scoped;
  };
  if (trial.scope === "world" && input.worldId && trial.scopeId === input.worldId) {
    return { ...input, worldScope: overlayScoped(input.worldScope) };
  }
  if (trial.scope === "game" && input.gameId && trial.scopeId === input.gameId) {
    return { ...input, gameScope: overlayScoped(input.gameScope) };
  }
  return input;
}

/** Removes ?safe=... from the current URL cleanly via replaceState without losing the hash route. */
export function exitSafeModeUrl(): void {
  if (typeof location === "undefined" || typeof history === "undefined") return;
  const url = new URL(location.href);
  if (!url.searchParams.has("safe")) return;
  url.searchParams.delete("safe");
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

const isEditableTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return (target as HTMLElement).isContentEditable || Boolean(target.closest('[contenteditable="true"]'));
};

/**
 * Layer 2 rescue detector: triggers Safe Mode when Escape is pressed 5 times within 2 seconds
 * outside text inputs/textareas/contenteditable regions.
 */
export function createEscapeRescueDetector(
  onTrigger: () => void,
  options: { count?: number; windowMs?: number; now?: () => number } = {},
): (event: KeyboardEvent) => void {
  const threshold = options.count ?? ESCAPE_RESCUE_COUNT;
  const windowMs = options.windowMs ?? ESCAPE_RESCUE_WINDOW_MS;
  const now = options.now ?? Date.now;
  let stamps: number[] = [];

  return (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.repeat || isEditableTarget(event.target)) return;
    const t = now();
    stamps = stamps.filter((ts) => t - ts <= windowMs);
    stamps.push(t);
    if (stamps.length >= threshold) {
      stamps = [];
      onTrigger();
    }
  };
}

function isElementVisiblyHealthy(el: Element, win: Window): boolean {
  let effectiveOpacity = 1;
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const cs = win.getComputedStyle(cur);
    if (cs.display === "none") return false;
    if (cur === el && (cs.visibility === "hidden" || cs.visibility === "collapse")) return false;
    const opacity = Number.parseFloat(cs.opacity);
    if (Number.isFinite(opacity)) {
      effectiveOpacity *= opacity;
      if (effectiveOpacity < 0.05) return false;
    }
  }
  const rect = el.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return false;
  if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= win.innerWidth || rect.top >= win.innerHeight) return false;
  return true;
}

/**
 * Layer 4 visibility sentinel: confirms `<main>` and at least one mounted `[data-slot="settings-trigger"]`
 * remain visible, non-zero, and on-screen after an external or custom theme stylesheet loads.
 */
export function checkUiVisibilityHealth(doc: Document = document, win: Window = window): { healthy: boolean; reason?: string } {
  const main = doc.querySelector("main");
  if (main && !isElementVisiblyHealthy(main, win)) {
    return { healthy: false, reason: "main-hidden" };
  }
  const triggers = [...doc.querySelectorAll('[data-slot="settings-trigger"]')];
  if (triggers.length > 0 && !triggers.some((el) => isElementVisiblyHealthy(el, win))) {
    return { healthy: false, reason: "settings-trigger-hidden" };
  }
  return { healthy: true };
}

/** Converts a theme pack's declarative `settings` metadata into a `SchemaForm` SchemaNode + localized labels map. */
export function themeSettingsToSchema(specs: Record<string, ThemeSettingMeta>): {
  schema: SchemaNode;
  labels: Record<string, string>;
} {
  const properties: Record<string, SchemaNode> = {};
  const labels: Record<string, string> = {};
  for (const [key, spec] of Object.entries(specs)) {
    const title = spec.type === "number" && spec.unit ? `${spec.label} (${spec.unit})` : spec.label;
    labels[`settings.${key}`] = title;
    if (spec.type === "boolean") {
      properties[key] = { type: "boolean", title, description: spec.description, default: spec.default };
    } else if (spec.type === "number") {
      properties[key] = {
        type: "number",
        title,
        description: spec.description,
        default: spec.default,
        minimum: spec.min,
        maximum: spec.max,
        ...(spec.step !== undefined ? { multipleOf: spec.step } : {}),
      };
    } else if (spec.type === "enum") {
      properties[key] = {
        type: "string",
        title,
        description: spec.description,
        enum: spec.options as Json[],
        default: spec.default,
      };
      if (spec.optionLabels) {
        for (const [opt, label] of Object.entries(spec.optionLabels)) {
          labels[`settings.${key}.${opt}`] = label;
        }
      }
    } else {
      properties[key] = { type: "string", title, description: spec.description, default: spec.default };
    }
  }
  return { schema: { type: "object", properties }, labels };
}

/** Resolves the inherited parent layer of declarative themeSettings for a given scope so child writes store deltas only. */
export function resolveParentThemeSettings(options: {
  scope: AppearanceScope;
  themeId: string;
  specs: Record<string, ThemeSettingMeta>;
  useWorldStyle: boolean;
  worldThemeSettings?: ThemeSettingsMap;
  worldId?: string;
  trial?: ThemeTrialDraft | null;
}): ThemeSettingsMap {
  const { scope, themeId, specs, useWorldStyle, worldThemeSettings, worldId, trial } = options;
  const worldDefaults = useWorldStyle ? worldThemeSettings : undefined;
  if (scope === "global") return resolveThemeSettings(specs, { worldDefaults });
  const rawGlobal = loadThemeSettings();
  const global = (trial?.scope === "global" ? resolveTrialThemeSettings(rawGlobal, trial) : rawGlobal)[themeId];
  if (scope === "world") return resolveThemeSettings(specs, { worldDefaults, global });
  const rawWorld = worldId ? loadScopedAppearance("world", worldId)?.themeSettings : undefined;
  const world =
    worldId && trial?.scope === "world" && trial.scopeId === worldId
      ? resolveTrialThemeSettings(rawWorld, trial)[themeId]
      : rawWorld?.[themeId];
  return resolveThemeSettings(specs, { worldDefaults, global, world });
}

/** Computes only the keys differing from the resolved parent layer for the given scope. */
export function computeThemeSettingDelta(options: {
  scope: AppearanceScope;
  specs: Record<string, ThemeSettingMeta>;
  nextValues: Record<string, Json>;
  parentValues: ThemeSettingsMap;
  prevOwn?: ThemeSettingsMap;
}): ThemeSettingsMap {
  const { scope, specs, nextValues, parentValues, prevOwn = {} } = options;
  const clean = sanitizeThemeSettingValues(specs, nextValues);
  const delta: ThemeSettingsMap = {};
  for (const [key, val] of Object.entries(clean)) {
    const parentVal = parentValues[key];
    const specDefault = specs[key]?.default;
    if (val !== parentVal) {
      delta[key] = val;
    } else if (
      scope === "global" &&
      Object.prototype.hasOwnProperty.call(prevOwn, key) &&
      prevOwn[key] === val &&
      val !== specDefault
    ) {
      delta[key] = val;
    }
  }
  return delta;
}

/** Persists only keys differing from the resolved parent layer into the active Global/World/Game scope. */
export function updateScopedThemeSettings(options: {
  scope: AppearanceScope;
  scopeId?: string;
  themeId: string;
  specs: Record<string, ThemeSettingMeta>;
  nextValues: Record<string, Json>;
  parentValues: ThemeSettingsMap;
}): void {
  const { scope, scopeId, themeId, specs, nextValues, parentValues } = options;
  const prevOwn =
    scope === "global"
      ? (loadThemeSettings()[themeId] ?? {})
      : scopeId
        ? (loadScopedAppearance(scope, scopeId)?.themeSettings?.[themeId] ?? {})
        : {};
  const delta = computeThemeSettingDelta({ scope, specs, nextValues, parentValues, prevOwn });
  if (scope === "global") {
    const all = loadThemeSettings();
    const nextAll = { ...all, [themeId]: delta };
    if (Object.keys(delta).length === 0) delete nextAll[themeId];
    saveThemeSettings(nextAll);
    return;
  }
  if (!scopeId) return;
  const cur = loadScopedAppearance(scope, scopeId) ?? {};
  const map = { ...(cur.themeSettings ?? {}), [themeId]: delta };
  if (Object.keys(delta).length === 0) delete map[themeId];
  const next: ScopedAppearance = { ...cur };
  if (Object.keys(map).length > 0) next.themeSettings = map;
  else delete next.themeSettings;
  saveScopedAppearance(scope, scopeId, Object.keys(next).length > 0 ? next : undefined);
}

/** Clears declarative themeSettings overrides for a single theme in the given Global/World/Game scope. */
export function clearScopedThemeSettings(scope: AppearanceScope, scopeId: string | undefined, themeId: string): void {
  if (scope === "global") {
    const all = loadThemeSettings();
    delete all[themeId];
    saveThemeSettings(all);
    return;
  }
  if (!scopeId) return;
  const cur = loadScopedAppearance(scope, scopeId);
  if (!cur?.themeSettings) return;
  const map = { ...cur.themeSettings };
  delete map[themeId];
  const next: ScopedAppearance = { ...cur };
  if (Object.keys(map).length > 0) next.themeSettings = map;
  else delete next.themeSettings;
  saveScopedAppearance(scope, scopeId, Object.keys(next).length > 0 ? next : undefined);
}

export type ThemeLinkLike = {
  rel: string;
  href: string;
  dataset: Record<string, string | undefined>;
  onload: ((...args: never[]) => unknown) | null;
  onerror: ((...args: never[]) => unknown) | null;
  getAttribute(name: string): string | null;
  remove(): void;
};

export type ThemeSwapDocLike<L extends ThemeLinkLike = ThemeLinkLike> = {
  createElement(tag: "link"): L;
  head: {
    append(...nodes: L[]): void;
    querySelectorAll(selector: string): Iterable<L>;
  };
};

export type ThemeSwapResult = "loaded" | "superseded" | "failed";

/**
 * Atomic `<link data-theme>` swap controller: keeps existing working CSS until every candidate link
 * fires `onload`, removes failed candidate nodes on `onerror`, and allows retrying the same theme later.
 */
export function createThemeLinkSwapper() {
  let gen = 0;
  let pending: { key: string; promise: Promise<ThemeSwapResult> } | null = null;
  const committed = <L extends ThemeLinkLike>(doc: ThemeSwapDocLike<L>) =>
    [...doc.head.querySelectorAll("link[data-theme]")].filter((l) => l.dataset.theme !== "pending");

  return {
    reset() { gen++; pending = null; },
    async swap<L extends ThemeLinkLike>(doc: ThemeSwapDocLike<L>, wanted: readonly string[], onReady: () => void, isAborted = () => false): Promise<ThemeSwapResult> {
      const key = wanted.join("\n");
      if (pending && pending.key === key) {
        const res = await pending.promise;
        if (res === "loaded" && !isAborted()) onReady();
        return res;
      }
      if (!pending && committed(doc).map((l) => l.getAttribute("href") ?? "").join("\n") === key) {
        onReady();
        return "loaded";
      }
      const myGen = ++gen;
      const links = wanted.map((href) => {
        const link = doc.createElement("link");
        link.rel = "stylesheet";
        link.href = href;
        link.dataset.theme = "pending";
        return link;
      });
      const keep = new Set<L>(links);
      const promise = Promise.all(
        links.map((link) => new Promise<boolean>((done) => {
          link.onload = () => done(true);
          link.onerror = () => done(false);
          doc.head.append(link);
        })),
      ).then((results): ThemeSwapResult => {
        if (pending?.promise === promise) pending = null;
        if (myGen !== gen || isAborted()) {
          for (const link of links) link.remove();
          return "superseded";
        }
        if (!results.every(Boolean)) {
          for (const link of links) link.remove();
          return "failed";
        }
        for (const link of links) link.dataset.theme = "";
        onReady();
        for (const existing of doc.head.querySelectorAll("link[data-theme]")) {
          if (!keep.has(existing)) existing.remove();
        }
        return "loaded";
      });
      pending = { key, promise };
      return promise;
    },
  };
}

/**
 * Stages an imported or restored settings bundle through Layer-3 15s trial whenever it would change
 * the effective active theme to an external or custom theme, preserving the prior committed theme until confirmed.
 */
export function planImportedThemeTrial(input: {
  bundle: SettingsBundle;
  selectedKeys?: ReadonlySet<keyof SettingsBundle>;
  themes: readonly KnownThemeInfo[];
  globalTheme: string;
  storedGlobalTheme: string | null;
  globalMode: "dark" | "light" | null;
  globalOverrides: AppearanceOverrides;
  globalThemeSettings: ThemeSettingsByTheme;
  customThemes: readonly CustomTheme[];
  world?: { id: string; theme?: string; themeSettings?: ThemeSettingsMap; scope?: ScopedAppearance };
  game?: { id: string; scope?: ScopedAppearance };
  safeMode?: boolean;
}): { applyBundle: SettingsBundle; applyKeys?: Set<keyof SettingsBundle>; trial: ThemeTrialDraft | null } {
  const { bundle, selectedKeys, world, game } = input;
  const pick = (k: keyof SettingsBundle) => !selectedKeys || selectedKeys.has(k);
  const nextCustomThemes = pick("customThemes") ? (bundle.customThemes ?? []) : input.customThemes;
  const customSet = new Set(nextCustomThemes.map((c) => `${CUSTOM_PREFIX}${c.id}`));
  const keepRef = (ref?: string) => Boolean(ref) && (!ref!.startsWith(CUSTOM_PREFIX) || customSet.has(ref!));
  const cleanScoped = (val?: ScopedAppearance): ScopedAppearance | undefined => {
    if (!val || !val.theme || keepRef(val.theme)) return val;
    const { theme: _drop, ...rest } = val;
    return Object.keys(rest).length > 0 ? rest : undefined;
  };

  const nextGlobalTheme = pick("theme")
    ? (keepRef(bundle.theme) ? bundle.theme! : DEFAULT_THEME_ID)
    : (keepRef(input.globalTheme) ? input.globalTheme : DEFAULT_THEME_ID);
  const nextWorldScope = world ? cleanScoped(pick("worldAppearances") ? bundle.worldAppearances?.[world.id] : world.scope) : undefined;
  const nextGameScope = game ? cleanScoped(pick("gameAppearances") ? bundle.gameAppearances?.[game.id] : game.scope) : undefined;

  const shared = { themes: input.themes, worldTheme: world?.theme, worldThemeSettings: world?.themeSettings };
  const prevEff = resolveEffectiveAppearance({
    ...shared, globalTheme: input.globalTheme, globalMode: input.globalMode,
    globalOverrides: input.globalOverrides, globalThemeSettings: input.globalThemeSettings,
    worldScope: world?.scope, gameScope: game?.scope, customThemes: input.customThemes,
  });
  const nextEff = resolveEffectiveAppearance({
    ...shared, globalTheme: nextGlobalTheme, globalMode: pick("mode") ? (bundle.mode ?? null) : input.globalMode,
    globalOverrides: pick("appearance") ? (bundle.appearance ?? {}) : input.globalOverrides,
    globalThemeSettings: pick("themeSettings") ? (bundle.themeSettings ?? {}) : input.globalThemeSettings,
    worldScope: nextWorldScope, gameScope: nextGameScope, customThemes: nextCustomThemes,
  });

  const scope: AppearanceScope = game && nextGameScope?.theme ? "game" : world && nextWorldScope?.theme ? "world" : "global";
  const scopeId = scope === "game" ? game?.id : scope === "world" ? world?.id : undefined;
  const themeRef = scope === "game" ? nextGameScope!.theme! : scope === "world" ? nextWorldScope!.theme! : nextGlobalTheme;
  const isExternal = Boolean(themeRef.startsWith(CUSTOM_PREFIX) || (nextEff.resolution.active && !isBuiltinTheme(nextEff.resolution.active)));
  const changed =
    nextEff.selectedTheme !== prevEff.selectedTheme ||
    nextEff.resolution.active !== prevEff.resolution.active ||
    nextEff.resolution.custom?.id !== prevEff.resolution.custom?.id ||
    JSON.stringify(nextEff.resolution.custom?.overrides ?? null) !== JSON.stringify(prevEff.resolution.custom?.overrides ?? null);

  if (input.safeMode || !isExternal || !changed) {
    return { applyBundle: bundle, applyKeys: selectedKeys ? new Set(selectedKeys) : undefined, trial: null };
  }

  const applyBundle: SettingsBundle = { ...bundle };
  const applyKeys = selectedKeys ? new Set(selectedKeys) : undefined;
  const prevRef = scope === "game" ? game?.scope?.theme : scope === "world" ? world?.scope?.theme : input.globalTheme;
  if (prevRef?.startsWith(CUSTOM_PREFIX) && pick("customThemes") && !customSet.has(prevRef)) {
    const prevCustom = input.customThemes.find((c) => `${CUSTOM_PREFIX}${c.id}` === prevRef);
    if (prevCustom) applyBundle.customThemes = [...(applyBundle.customThemes ?? []), prevCustom];
  }

  if (scope === "global") {
    if (applyKeys) {
      applyKeys.delete("theme"); applyKeys.delete("appearance"); applyKeys.delete("themeSettings");
    } else {
      if (input.storedGlobalTheme !== null) applyBundle.theme = input.storedGlobalTheme; else delete applyBundle.theme;
      if (Object.keys(input.globalOverrides).length > 0) applyBundle.appearance = input.globalOverrides; else delete applyBundle.appearance;
      if (Object.keys(input.globalThemeSettings).length > 0) applyBundle.themeSettings = input.globalThemeSettings; else delete applyBundle.themeSettings;
    }
    const resetIds = Object.keys(input.globalThemeSettings);
    return {
      applyBundle, applyKeys,
      trial: {
        scope: "global", theme: themeRef,
        ...(pick("appearance") ? { clearAllOverrides: true, overrides: bundle.appearance ?? {} } : {}),
        ...(pick("themeSettings") ? { themeSettings: bundle.themeSettings ?? {}, ...(resetIds.length > 0 ? { resetThemeSettings: resetIds } : {}) } : {}),
      },
    };
  }

  const field = scope === "world" ? "worldAppearances" : "gameAppearances";
  const prevEntry = scope === "world" ? world?.scope : game?.scope;
  const nextEntry = scope === "world" ? nextWorldScope : nextGameScope;
  if (pick(field) && scopeId) {
    const nextMap = { ...(bundle[field] ?? {}) };
    if (prevEntry) nextMap[scopeId] = prevEntry; else delete nextMap[scopeId];
    applyBundle[field] = nextMap;
  }
  const resetIds = Object.keys(prevEntry?.themeSettings ?? {});
  return {
    applyBundle, applyKeys,
    trial: {
      scope, scopeId, theme: themeRef, clearAllOverrides: true,
      ...(nextEntry?.overrides ? { overrides: nextEntry.overrides } : {}),
      ...(nextEntry?.themeSettings ? { themeSettings: nextEntry.themeSettings } : {}),
      ...(resetIds.length > 0 ? { resetThemeSettings: resetIds } : {}),
    },
  };
}
