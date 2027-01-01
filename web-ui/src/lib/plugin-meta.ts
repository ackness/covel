import type { Json } from "#kernel";

export type PluginMeta = {
  id: string;
  slot?: string;
  labels?: Record<string, string>;
  provides?: readonly string[];
  uses?: readonly string[];
};

const SINGLETON_CONTRACTS = new Set(["main@1", "combat@1", "character@1", "persona@1", "scene@1"]);
const FALLBACK_EXCLUSIVES: Record<string, readonly string[]> = {
  "official.persona": ["official.character"],
  "official.character": ["official.persona"],
};

export function isPluginInSlot(plugin: PluginMeta, slot: "main" | "combat"): boolean {
  return plugin.slot === slot || Boolean(plugin.provides?.includes(`${slot}@1`));
}

/** Derives mutually exclusive peer plugins from slot/contract metadata, falling back only when metadata is absent. */
export function exclusivePeersOf(pluginId: string, plugins: readonly PluginMeta[]): string[] {
  const target = plugins.find((p) => p.id === pluginId);
  if (!target) return [];
  const hasMeta = Boolean(target.slot || target.provides?.length || target.uses?.length);
  if (!hasMeta) {
    const ids = new Set(plugins.map((p) => p.id));
    return (FALLBACK_EXCLUSIVES[pluginId] ?? []).filter((id) => ids.has(id));
  }
  const targetProvides = new Set(target.provides ?? []);
  const targetUsesChar = Boolean(target.uses?.includes("character@1"));
  const peers: string[] = [];
  for (const p of plugins) {
    if (p.id === pluginId) continue;
    const sameSlot = Boolean(target.slot && p.slot === target.slot);
    const sharedContract = Boolean(p.provides?.some((c) => SINGLETON_CONTRACTS.has(c) && targetProvides.has(c)));
    const charPair =
      (targetUsesChar && Boolean(p.provides?.includes("character@1"))) ||
      (targetProvides.has("character@1") && Boolean(p.uses?.includes("character@1")) && Boolean(p.provides?.includes("persona@1")));
    if (sameSlot || sharedContract || charPair) peers.push(p.id);
  }
  return peers;
}

/** Resolves the active scene provider plugin ID from contract, runtime scene blocks, or settings metadata (with fallback). */
export function resolveScenePluginId(
  plugins: readonly PluginMeta[],
  activeIds: readonly string[],
  sceneBlocks?: readonly { plugin: string }[],
): string | undefined {
  const active = new Set(activeIds);
  const byContract = plugins.find((p) => active.has(p.id) && p.provides?.includes("scene@1"));
  if (byContract) return byContract.id;
  const byBlock = sceneBlocks?.find((b) => active.has(b.plugin));
  if (byBlock) return byBlock.plugin;
  const byLabels = plugins.find((p) => active.has(p.id) && Boolean(p.labels?.["settings.cast.image"] || p.labels?.["settings.cast.name"]));
  if (byLabels) return byLabels.id;
  const hasAnyMeta = plugins.some((p) => active.has(p.id) && Boolean(p.provides?.length || (p.labels && Object.keys(p.labels).length > 0)));
  return !hasAnyMeta && active.has("official.scene") ? "official.scene" : undefined;
}

/** Diffs a dirty plugin form against its baseline snapshot and detects overlapping remote server edits. */
export function diffPluginSettings(
  draft: Record<string, Json>,
  baseline: Record<string, Json>,
  latest: Record<string, Json>,
): { changed: Record<string, Json>; conflicts: string[] } {
  const changed: Record<string, Json> = {};
  const conflicts: string[] = [];
  for (const [k, v] of Object.entries(draft)) {
    const baseStr = JSON.stringify(baseline[k]);
    const draftStr = JSON.stringify(v);
    if (draftStr === baseStr) continue;
    const latestStr = JSON.stringify(latest[k]);
    if (latestStr !== baseStr && latestStr !== draftStr) conflicts.push(k);
    else changed[k] = v;
  }
  return { changed, conflicts };
}
