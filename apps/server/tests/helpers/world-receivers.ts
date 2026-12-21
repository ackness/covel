import path from "node:path";
import { parsePluginMd, type PluginRegistryEntry } from "@covel/plugin-loader";
export function registry(entries: readonly PluginRegistryEntry[]) {
  const byId = new Map(
    [worldIrEntry(), ...entries].map((entry) => [entry.id, entry]),
  );
  return { get: (pluginId: string) => byId.get(pluginId), getAll: () => byId };
}
export function makePackageManifest(
  id: string,
  namespaces: readonly string[],
  rootPath: string,
  contract: string,
) {
  const contracts = Object.fromEntries(
    namespaces.map((namespace) => [
      contract,
      { schema: `./schemas/${namespace}.schema.json` },
    ]),
  );
  return parsePluginMd(
    `---\n${JSON.stringify({ id, kind: "plugin", description: "Fixture", contracts, contributes: { data: Object.fromEntries(namespaces.map((namespace) => [namespace, { version: 1, schema: `./schemas/${namespace}.schema.json`, accepts: [contract] }])) } })}\n---`,
    path.join(rootPath, "PLUGIN.md"),
  );
}

export function worldIrEntry(): PluginRegistryEntry {
  const rootPath = path.resolve(
    import.meta.dirname,
    "../../../../plugins/world-ir",
  );
  return {
    id: "world-ir",
    source: "builtin",
    rootPath,
    summary: {
      id: "world-ir",
      name: "World IR",
      description: "",
      kind: "plugin",
      runtimeCount: 0,
    },
    packageManifest: parsePluginMd(
      `---\n${JSON.stringify({ id: "world-ir", kind: "plugin", description: "World IR schema", contracts: { "world-ir@2": { schema: "./schemas/world-ir.schema.json" } } })}\n---`,
      path.join(rootPath, "PLUGIN.md"),
    ),
    status: "registered",
  };
}
