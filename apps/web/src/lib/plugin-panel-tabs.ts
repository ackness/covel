import type { UISlotEntry } from "@/services/api.js";
import { resolveI18n } from "@/lib/catalog/helpers.js";

export interface PluginPanelSubPanel {
  readonly id: string;
  readonly pluginId: string;
  readonly label: string;
  readonly shortLabel?: string;
  readonly icon: string;
  readonly spec: Record<string, unknown>;
  readonly navTarget?: "images";
}

export interface PluginPanelTabGroup {
  readonly id: string;
  readonly label: string;
  readonly shortLabel?: string;
  readonly icon: string;
  readonly order: number;
  readonly subPanels: readonly PluginPanelSubPanel[];
}

export interface PluginPanelProviderGroup {
  readonly pluginId: string;
  readonly subs: readonly {
    readonly sub: PluginPanelSubPanel;
    readonly idx: number;
  }[];
}

export interface PluginPanelProviderPlan {
  readonly providers: readonly PluginPanelProviderGroup[];
  readonly multiProvider: boolean;
  readonly activeProviderId?: string;
  readonly activeProviderSubs: readonly {
    readonly sub: PluginPanelSubPanel;
    readonly idx: number;
  }[];
}

export interface PluginPanelTarget {
  readonly groupId: string;
  readonly subPanelIndex: number;
}

/** Panel ids are local to their declaring plugin, including shared groups. */
export function pluginPanelKey(
  panel: Pick<PluginPanelSubPanel, "pluginId" | "id">,
): string {
  return JSON.stringify([panel.pluginId, panel.id]);
}

export function selectedPluginPanelIndex(
  group: PluginPanelTabGroup,
  key?: string,
): number {
  const index = group.subPanels.findIndex(
    (panel) => pluginPanelKey(panel) === key,
  );
  return index >= 0 ? index : 0;
}

export function pluginShortLabel(
  pluginId: string,
  sessionPlugins: readonly {
    readonly id: string;
    readonly displayName: unknown;
  }[],
  locale: string,
): string {
  const plugin = sessionPlugins.find((p) => p.id === pluginId);
  if (!plugin) return pluginId;
  const label = resolveI18n(plugin.displayName, locale);
  return label.length > 0 ? label : pluginId;
}

export function compactTabLabel(label: string): string {
  const normalized = label.trim();
  if (!normalized) return "";

  const chars = Array.from(normalized);
  const hanChars = chars.filter((char) => /\p{Script=Han}/u.test(char));
  if (hanChars.length >= 2) return hanChars.slice(0, 2).join("");

  const words = normalized.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    return words
      .map((word) => Array.from(word)[0]?.toUpperCase() ?? "")
      .join("")
      .slice(0, 3);
  }

  return chars.slice(0, 4).join("");
}

function railLabelCandidates(
  item: { readonly label: string; readonly shortLabel?: string },
  base: string,
): string[] {
  const candidates: string[] = [];
  const full = item.label.trim();
  const short = item.shortLabel?.trim();
  for (const source of [full, short].filter((v): v is string => Boolean(v))) {
    const chars = Array.from(source);
    const hanChars = chars.filter((char) => /\p{Script=Han}/u.test(char));
    if (hanChars.length === 3) {
      candidates.push(hanChars.join(""));
    }
    if (hanChars.length >= 2) {
      candidates.push(hanChars.slice(-2).join(""));
      if (hanChars.length > 3) candidates.push(hanChars.slice(0, 3).join(""));
      candidates.push(`${hanChars[0]}${hanChars.at(-1)}`);
    }
    const words = source.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      const first = words[0]!;
      const last = words.at(-1)!;
      candidates.push(Array.from(last).slice(0, 4).join(""));
      candidates.push(
        `${Array.from(first)[0]?.toUpperCase() ?? ""}${Array.from(last).slice(0, 3).join("")}`,
      );
      candidates.push(
        words
          .map((word) => Array.from(word)[0]?.toUpperCase() ?? "")
          .join("")
          .slice(0, 4),
      );
    }
    const compact = Array.from(source.replace(/\s+/g, ""));
    if (compact.length > 4) {
      candidates.push(compact.slice(0, 4).join(""));
      candidates.push(
        `${compact.slice(0, 3).join("")}${compact.at(-1)}`,
      );
    } else if (compact.length > 0) {
      candidates.push(compact.join(""));
    }
  }
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const normalized = candidate.trim();
    if (!normalized || normalized.toLowerCase() === base.toLowerCase()) {
      return false;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Compact labels for the narrow vertical rail, deduplicated across sibling
 * tabs so two tabs never share an identical short label (e.g. duplicate "时间")
 * and multi-character shortLabels (e.g. "故事记忆") are safely compacted.
 */
export function resolveRailTabLabels(
  items: readonly { readonly label: string; readonly shortLabel?: string }[],
): string[] {
  const bases = items.map((item) =>
    compactTabLabel(item.shortLabel?.trim() || item.label),
  );
  const resolved = Array.from<string>({ length: items.length });
  const used = new Set<string>();

  // Give tabs whose full label already matches their compact label first pick.
  const order = items
    .map((item, index) => ({
      index,
      exact: item.label.trim().toLowerCase() === bases[index]!.toLowerCase(),
    }))
    .sort((a, b) => Number(b.exact) - Number(a.exact) || a.index - b.index);

  for (const { index } of order) {
    const base = bases[index]!;
    if (!used.has(base.toLowerCase())) {
      resolved[index] = base;
      used.add(base.toLowerCase());
      continue;
    }

    const match = railLabelCandidates(items[index]!, base).find(
      (candidate) => !used.has(candidate.toLowerCase()),
    );
    if (match) {
      resolved[index] = match;
      used.add(match.toLowerCase());
      continue;
    }

    let suffix = 2;
    const prefix = Array.from(base).slice(0, 3).join("") || "T";
    while (used.has(`${prefix}${suffix}`.toLowerCase())) {
      suffix += 1;
    }
    const numbered = `${prefix}${suffix}`;
    resolved[index] = numbered;
    used.add(numbered.toLowerCase());
  }

  return resolved;
}

export function groupShortLabel(
  group: PluginPanelTabGroup,
): string | undefined {
  return group.shortLabel;
}

export function aggregateSpecsIntoGroups(
  slotEntries: readonly UISlotEntry[],
  locale: string,
  options?: { warn?: (message: string) => void },
): PluginPanelTabGroup[] {
  const groupMap = new Map<string, WritablePluginPanelTabGroup>();
  const panelIds = new Map<string, { next: number; used: Set<string> }>();
  // Reserve declarations from every entry before assigning local fallback IDs.
  // Other plugins appearing or disappearing must not change a panel's identity.
  for (const entry of slotEntries) {
    let ids = panelIds.get(entry.pluginId);
    if (!ids) {
      ids = { next: 0, used: new Set() };
      panelIds.set(entry.pluginId, ids);
    }
    for (const spec of entry.specs) {
      if (spec.id !== undefined) ids.used.add(spec.id);
    }
  }

  for (const entry of slotEntries) {
    const ids = panelIds.get(entry.pluginId)!;
    for (const spec of entry.specs) {
      if (spec.surfaces && !spec.surfaces.includes("panel")) continue;
      let specId = spec.id;
      if (specId === undefined) {
        do {
          specId = `${entry.pluginId}-${ids.next++}`;
        } while (ids.used.has(specId));
        ids.used.add(specId);
      }
      const groupKey = spec.group ?? `${entry.pluginId}::${specId}`;

      const subShort = resolveI18n(spec.shortLabel, locale) || undefined;
      const sub: PluginPanelSubPanel = {
        id: specId,
        pluginId: entry.pluginId,
        label: resolveI18n(spec.label, locale),
        shortLabel: subShort,
        icon: spec.icon ?? "layout",
        navTarget: spec.navTarget,
        spec: spec as unknown as Record<string, unknown>,
      };

      const existing = groupMap.get(groupKey);
      if (existing) {
        const incomingLabel = resolveI18n(spec.groupLabel, locale);
        if (incomingLabel && incomingLabel !== existing.label) {
          options?.warn?.(
            `[right-panel] plugin "${entry.pluginId}" declares group "${groupKey}" with label "${incomingLabel}", but group already exists with label "${existing.label}". Keeping first.`,
          );
        }
        existing.subPanels.push(sub);
      } else {
        groupMap.set(groupKey, {
          id: groupKey,
          label: resolveI18n(spec.groupLabel, locale) || sub.label,
          shortLabel: subShort,
          icon: sub.icon,
          order: spec.groupOrder ?? 500,
          subPanels: [sub],
        });
      }
    }
  }

  return Array.from(groupMap.values()).sort((a, b) => a.order - b.order);
}

export function planPluginPanelProviders(
  group: Pick<PluginPanelTabGroup, "subPanels">,
  activeSubIndex: number,
): PluginPanelProviderPlan {
  const byProvider = new Map<string, MutablePluginPanelProviderGroup>();
  group.subPanels.forEach((sub, idx) => {
    if (!byProvider.has(sub.pluginId)) {
      byProvider.set(sub.pluginId, {
        pluginId: sub.pluginId,
        subs: [],
      });
    }
    byProvider.get(sub.pluginId)!.subs.push({ sub, idx });
  });

  const providers = [...byProvider.values()];
  const multiProvider = providers.length > 1;
  const currentSub = group.subPanels[activeSubIndex];
  const activeProviderId = currentSub?.pluginId ?? providers[0]?.pluginId;
  const activeProviderSubs = activeProviderId
    ? (byProvider.get(activeProviderId)?.subs ?? [])
    : [];

  return {
    providers,
    multiProvider,
    ...(activeProviderId ? { activeProviderId } : {}),
    activeProviderSubs,
  };
}

/** Resolve only panels owned by the command's plugin, including shared groups. */
export function resolvePluginPanelTarget(
  groups: readonly PluginPanelTabGroup[],
  pluginId: string,
  panelId: string,
): PluginPanelTarget | undefined {
  for (const group of groups) {
    const exactIndex = group.subPanels.findIndex(
      (panel) => panel.pluginId === pluginId && panel.id === panelId,
    );
    if (exactIndex >= 0) {
      return { groupId: group.id, subPanelIndex: exactIndex };
    }
  }
  const group = groups.find((candidate) => candidate.id === panelId);
  if (!group) return undefined;
  const pluginIndex = group.subPanels.findIndex(
    (panel) => panel.pluginId === pluginId,
  );
  return pluginIndex >= 0
    ? { groupId: group.id, subPanelIndex: pluginIndex }
    : undefined;
}

interface WritablePluginPanelTabGroup {
  readonly id: string;
  readonly label: string;
  readonly shortLabel?: string;
  readonly icon: string;
  readonly order: number;
  readonly subPanels: PluginPanelSubPanel[];
}

interface MutablePluginPanelProviderGroup {
  readonly pluginId: string;
  readonly subs: {
    readonly sub: PluginPanelSubPanel;
    readonly idx: number;
  }[];
}
