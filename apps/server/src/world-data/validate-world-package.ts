import { z } from "zod";
import {
  isValidPluginSetting,
  resolveWorldPluginSelection,
} from "@covel/shared";
import { createEventBus } from "@covel/events";
import { BUILTIN_PLUGIN_PACKS } from "../config/plugin-packs.js";
import type { PluginRegistry } from "@covel/plugin-loader";
import { discoverAndRegisterPlugins } from "../routes/api/bootstrap/plugin-discovery.js";
import { readWorldPackage } from "./v2-reader.js";
import { buildPublication } from "./v2-publisher.js";
export interface WorldPackageDiagnostic {
  readonly level: "error" | "warning";
  /** Stable machine code, so callers can group or filter. */
  readonly code:
    | "manifest-invalid"
    | "manifest-unknown-field"
    | "lore-missing"
    | "lore-fallback-missing"
    | "lore-narrator-only"
    | "unknown-plugin"
    | "unknown-setting"
    | "invalid-setting"
    | "unknown-pack"
    | "invalid-reference"
    | "redundant-reference"
    | "default-value"
    | "unprovided-contract"
    | "unresolved-contract"
    | "unrequested-receiver"
    | "convention-collision"
    | "world-data"
    | "locale-overlay"
    | "locale-trigger-keys"
    | "locale-script"
    | "edition-incomplete"
    | "unclaimed-data-source"
    | "attribute-reference"
    | "dimension-reference"
    | "model-hidden-field"
    | "inline-locale-map"
    | "prompt-size"
    | "theme-music"
    | "cover"
    | "locale-file-name";
  /** Path relative to the world directory. */
  readonly file?: string;
  /** Location inside `file`, such as `plugins[1]`. */
  readonly pointer?: string;
  readonly sourceId?: string;
  readonly locales?: readonly string[];
  readonly message: string;
  /** What the author can do about it. */
  readonly hint?: string;
}

export interface ValidateWorldPackageOptions {
  readonly worldDir: string;
  /** Directories scanned for plugin packages; the catalogue IDs are checked against. */
  readonly pluginsDirs?: readonly string[];
  readonly catalogue?: PluginCatalogue;
  /**
   * Treat a plugin ID or contract that no scanned plugin supplies as an error.
   * Without it they are warnings, because the supplier may be a community
   * plugin that is not in `pluginsDirs`.
   */
  readonly strict?: boolean;
}

export interface ValidateWorldPackageResult {
  readonly worldId?: string;
  readonly diagnostics: readonly WorldPackageDiagnostic[];
}

export type PluginCatalogue = Pick<PluginRegistry, "get" | "getAll">;
type CatalogueEntry = NonNullable<ReturnType<PluginRegistry["get"]>>;
type WorldManifestView =
  import("@covel/shared/world-content").WorldRevisionRecord["manifest"];
export async function loadPluginCatalogue(
  pluginsDirs: readonly string[],
): Promise<PluginCatalogue> {
  const merged = new Map<string, CatalogueEntry>();
  // One discovery per directory: scanning them together would treat every
  // directory after the first as an install target and apply pending updates.
  for (const pluginsDir of pluginsDirs) {
    const { registry } = await discoverAndRegisterPlugins({
      pluginsDir,
      eventBus: createEventBus(),
    });
    for (const [id, entry] of registry.getAll())
      if (!merged.has(id)) merged.set(id, entry);
  }
  return { get: (id) => merged.get(id), getAll: () => merged };
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

/** The closest known name, when it is close enough to be a likely typo. */
function closestName(
  name: string,
  known: Iterable<string>,
): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const candidate of known) {
    const distance = editDistance(name, candidate);
    if (!best || distance < best.distance) best = { name: candidate, distance };
  }
  const limit = Math.max(1, Math.floor(name.length / 4));
  return best && best.distance <= limit ? best.name : undefined;
}

function checkPluginReferences(
  manifest: WorldManifestView,
  catalogue: PluginCatalogue,
  strict: boolean,
): WorldPackageDiagnostic[] {
  const diagnostics: WorldPackageDiagnostic[] = [];
  const known = [...catalogue.getAll().keys()];
  const selection = resolveWorldPluginSelection(
    manifest.plugins,
    BUILTIN_PLUGIN_PACKS,
  );
  for (const diagnostic of selection.diagnostics)
    diagnostics.push({
      level: diagnostic.code === "invalid-reference" ? "error" : "warning",
      code:
        diagnostic.code === "missing-plugin"
          ? "unknown-plugin"
          : diagnostic.code,
      file: "world.yaml",
      pointer: diagnostic.path,
      message: `${diagnostic.code}: ${diagnostic.reference ?? diagnostic.path}; unavailable features are omitted from play`,
    });
  const references = selection.requests.map((ref) => ({
    id: ref.pluginId,
    pointer: ref.path,
  }));
  for (const ref of selection.requests) {
    if (
      ref.packId ||
      catalogue.get(ref.pluginId)?.packageManifest?.plugin?.kind !== "core"
    )
      continue;
    diagnostics.push({
      level: "warning",
      code: "default-value",
      file: "world.yaml",
      pointer: ref.path,
      message: `"${ref.pluginId}" is a core plugin enabled by default`,
      hint: "Remove the redundant plugin reference.",
    });
  }
  for (const id of Object.keys(manifest.pluginSettings ?? {}))
    references.push({ id, pointer: `pluginSettings.${id}` });

  for (const { id, pointer } of references) {
    if (catalogue.get(id)) continue;
    const suggestion = closestName(id, known);
    diagnostics.push({
      // A near miss is a typo. Otherwise the plugin may simply live outside
      // the scanned directories.
      level: suggestion || strict ? "error" : "warning",
      code: "unknown-plugin",
      file: "world.yaml",
      pointer,
      message: `plugin "${id}" is not in the scanned plugin directories`,
      hint: suggestion
        ? `Did you mean "${suggestion}"?`
        : "A session lists it as missing. Pass its directory with `--plugins` when it is a community plugin.",
    });
  }

  for (const [pluginId, settings] of Object.entries(
    manifest.pluginSettings ?? {},
  )) {
    const specs =
      catalogue.get(pluginId)?.packageManifest?.plugin?.contributes?.settings ??
      [];
    const declared = specs.map((setting) => setting.key);
    if (!catalogue.get(pluginId)) continue;
    for (const key of Object.keys(settings)) {
      const spec = specs.find((setting) => setting.key === key);
      if (spec) {
        if (!isValidPluginSetting(settings[key], spec))
          diagnostics.push({
            level: "error",
            code: "invalid-setting",
            file: "world.yaml",
            pointer: `pluginSettings.${pluginId}.${key}`,
            message: `Value does not satisfy the ${spec.type} setting declared by ${pluginId}`,
            hint: `Use a value allowed by this setting's type, range and options. Default: ${JSON.stringify(spec.default)}.`,
          });
        continue;
      }
      const suggestion = closestName(key, declared);
      diagnostics.push({
        level: "warning",
        code: "unknown-setting",
        file: "world.yaml",
        pointer: `pluginSettings.${pluginId}.${key}`,
        message: `plugin "${pluginId}" declares no setting "${key}"; the value is ignored`,
        hint: suggestion
          ? `Did you mean "${suggestion}"?`
          : declared.length > 0
            ? `Declared settings: ${declared.join(", ")}.`
            : "This plugin declares no settings.",
      });
    }
  }

  const provided = new Set<string>();
  for (const [, entry] of catalogue.getAll())
    for (const provision of entry.packageManifest?.plugin?.provides ?? [])
      provided.add(
        typeof provision === "string" ? provision : provision.contract,
      );
  selection.selection.requiredContracts.forEach((contract) => {
    if (provided.has(contract)) return;
    const suggestion = closestName(contract, provided);
    diagnostics.push({
      level: suggestion || strict ? "error" : "warning",
      code: "unprovided-contract",
      file: "world.yaml",
      pointer: `plugins[${manifest.plugins?.indexOf(`contract:${contract}`)}]`,
      message: `no scanned plugin provides contract "${contract}"; play continues without this feature`,
      hint: suggestion ? `Did you mean "${suggestion}"?` : undefined,
    });
  });
  return diagnostics;
}

export async function validateWorldPackage(
  options: ValidateWorldPackageOptions,
): Promise<ValidateWorldPackageResult> {
  const catalogue =
    options.catalogue ?? (await loadPluginCatalogue(options.pluginsDirs ?? []));
  let input: Awaited<ReturnType<typeof readWorldPackage>> | undefined;
  try {
    input = await readWorldPackage(options.worldDir);
    const publication = await buildPublication(input, catalogue);
    const diagnostics = checkPluginReferences(
      input.manifest,
      catalogue,
      options.strict ?? false,
    );
    for (const item of publication.diagnostics)
      diagnostics.push({
        ...item,
        level: options.strict ? "error" : "warning",
        code:
          item.code === "receiver-missing"
            ? "unresolved-contract"
            : item.code === "dimension-reference" ||
                item.code === "attribute-reference"
              ? item.code
              : "world-data",
      });
    return { worldId: publication.record.id, diagnostics };
  } catch (error) {
    if (error instanceof z.ZodError)
      return {
        diagnostics: error.issues.map((issue) => ({
          level: "error",
          code: "manifest-invalid",
          file: "world.yaml",
          pointer: issue.path.join("."),
          message: issue.message,
        })),
      };
    const message = error instanceof Error ? error.message : String(error);
    const file = [...(input?.locations ?? [])].find(([id]) =>
      message.includes(id),
    )?.[1];
    const manifest = !input && !message.includes("WORLD.md");
    return {
      diagnostics: [
        {
          level: "error",
          code: message.includes("overlay")
            ? "locale-overlay"
            : message.includes("WORLD.md")
              ? "lore-missing"
              : manifest
                ? "manifest-invalid"
                : "world-data",
          file: file ?? (manifest ? "world.yaml" : undefined),
          message,
        },
      ],
    };
  }
}
