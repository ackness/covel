import { DIMENSION_CONTRACT } from "@covel/shared";
import type { PluginRegistry } from "@covel/plugin-loader";
export function dimensionProvidersOf(
  registry: Pick<PluginRegistry, "getAll"> | undefined,
  activePlugins: readonly string[] | undefined,
): string[] {
  return [...(registry?.getAll() ?? [])]
    .filter(
      ([id, entry]) =>
        entry.status !== "error" &&
        (!activePlugins || activePlugins.includes(id)) &&
        entry.packageManifest?.plugin?.provides?.some(
          (provided) =>
            (typeof provided === "string" ? provided : provided.contract) ===
            DIMENSION_CONTRACT,
        ),
    )
    .map(([id]) => id);
}
