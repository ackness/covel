import type { Json } from "#kernel";
import type { SchemaNode, ThemeSettingMeta } from "../../../web/messages.ts";
import type { AppearanceOverrides, AppearanceScope, ThemeSettingsByTheme } from "@/lib/headless.ts";

/** Built-in theme IDs that apply immediately without requiring a 15s rescue trial. */
export const BUILTIN_THEMES = new Set(["default", "ink-mist", "lantern-chronicle", "midnight-dossier", "breeze-stage"]);
export const THEME_TRIAL_SECONDS = 15;
export const SENTINEL_DELAY_MS = 300;
export const ESCAPE_RESCUE_COUNT = 5;
export const ESCAPE_RESCUE_WINDOW_MS = 2000;

export const isBuiltinTheme = (id: string | undefined): boolean => Boolean(id && BUILTIN_THEMES.has(id));

export type ThemeTrialSnapshot = {
  scope: AppearanceScope;
  scopeId?: string;
  prevTheme: string | undefined;
  prevMode: "dark" | "light" | null | undefined;
  prevOverrides: AppearanceOverrides | undefined;
  prevThemeSettings: ThemeSettingsByTheme | undefined;
};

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
  const cs = win.getComputedStyle(el);
  if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
  const opacity = Number.parseFloat(cs.opacity);
  if (Number.isFinite(opacity) && opacity < 0.05) return false;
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
