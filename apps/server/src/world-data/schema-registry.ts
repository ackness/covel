import { readFile } from "node:fs/promises";
import { Ajv, type AnySchema, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { type PluginDataSchemaDecl } from "@covel/shared";
import type { PluginRegistry, PluginRegistryEntry } from "@covel/plugin-loader";
import { canonicalJson, sha256Hex } from "./digest.js";
import { resolveContainedPath } from "./safe-path.js";
import type { WorldDataDiagnostic } from "./types.js";

// Validators are recompiled when a schema file digest changes. Avoid Ajv's
// process-global `$id` registration so a legitimate hot reload of the same
// schema identity does not fail with "schema already exists".
const ajvDraft7 = new Ajv({
  allErrors: true,
  strict: false,
  addUsedSchema: false,
});
const ajvDraft2020 = new Ajv2020({
  allErrors: true,
  strict: false,
  addUsedSchema: false,
});
const validatorCache = new Map<
  string,
  { readonly digest: string; readonly validate: ValidateFunction }
>();

export interface WorldDataSchemaRegistryDeps {
  readonly registry?: Pick<PluginRegistry, "get" | "getAll">;
}

export interface PluginWorldDataSchemaRef {
  readonly kind: "plugin";
  readonly uri: string;
  readonly pluginId: string;
  readonly namespace: string;
  readonly entry: PluginRegistryEntry;
  readonly declaration: PluginDataSchemaDecl;
  readonly validate?: ValidateFunction;
}

export interface LocalWorldDataSchemaRef {
  readonly kind: "local";
  readonly uri: string;
  readonly path: string;
  readonly validate: ValidateFunction;
}

export type WorldDataSchemaRef =
  PluginWorldDataSchemaRef | LocalWorldDataSchemaRef;

export function pluginSchemaUriForTarget(options: {
  readonly pluginId: string;
  readonly namespace: string;
}): string {
  return `plugin://${options.pluginId}/${options.namespace}`;
}

function getPluginEntry(
  deps: WorldDataSchemaRegistryDeps | undefined,
  pluginId: string,
): PluginRegistryEntry | undefined {
  return deps?.registry?.get(pluginId);
}

async function loadJsonSchemaValidator(options: {
  readonly cacheKey: string;
  readonly path: string;
}): Promise<ValidateFunction> {
  const text = await readFile(options.path, "utf-8");
  const digest = sha256Hex(text);
  const cached = validatorCache.get(options.cacheKey);
  if (cached?.digest === digest) return cached.validate;
  const raw = JSON.parse(text) as AnySchema;
  const dialect =
    typeof raw === "object" &&
    raw !== null &&
    "$schema" in raw &&
    typeof raw.$schema === "string"
      ? raw.$schema
      : undefined;
  const ajv = dialect?.includes("/draft/2020-12/schema")
    ? ajvDraft2020
    : ajvDraft7;
  const validate = ajv.compile(raw);
  validatorCache.set(options.cacheKey, { digest, validate });
  return validate;
}

export async function resolvePluginSchema(
  uri: string,
  pluginId: string,
  namespace: string,
  deps: WorldDataSchemaRegistryDeps | undefined,
): Promise<WorldDataSchemaRef | WorldDataDiagnostic> {
  const entry = getPluginEntry(deps, pluginId);
  if (!entry) {
    return {
      level: "error",
      schema: uri,
      message: `Data schema plugin "${pluginId}" is not registered`,
    };
  }
  const declaration = entry.dataSchemas?.[namespace];
  if (!declaration) {
    return {
      level: "error",
      schema: uri,
      message: `Data schema plugin "${pluginId}" has no dataSchemas declaration for namespace "${namespace}"`,
    };
  }
  if (!declaration.schema) {
    return { kind: "plugin", uri, pluginId, namespace, entry, declaration };
  }
  if (!entry.rootPath) {
    throw new Error(
      `plugin "${pluginId}" data schema for namespace "${namespace}" cannot be resolved without a plugin root path`,
    );
  }
  const schemaPath = await resolveContainedPath(
    entry.rootPath,
    declaration.schema,
    {
      rejectSymlinks: true,
    },
  );
  if (!schemaPath) {
    throw new Error(
      `plugin "${pluginId}" data schema for namespace "${namespace}" is invalid or escapes plugin root`,
    );
  }
  const validate = await loadJsonSchemaValidator({
    cacheKey: `plugin:${entry.id}:${namespace}:${schemaPath}`,
    path: schemaPath,
  });
  return {
    kind: "plugin",
    uri,
    pluginId,
    namespace,
    entry,
    declaration,
    validate,
  };
}

/** Resolve one contract across healthy providers, rejecting conflicting schemas. */
export async function resolveWorldContractSchema(
  contract: string,
  deps?: WorldDataSchemaRegistryDeps,
  implicit = false,
): Promise<LocalWorldDataSchemaRef | WorldDataDiagnostic | null> {
  const uri = `contract:${contract}`;
  let selected: { path: string; canonical: string } | undefined;
  for (const [, entry] of deps?.registry?.getAll() ?? []) {
    const plugin = entry.packageManifest?.plugin;
    if (entry.status === "error" || !plugin || !entry.rootPath) continue;
    const schemas = new Set(
      Object.values(plugin.contributes?.data ?? {})
        .filter((item) => item.accepts?.includes(contract))
        .map((item) => item.schema),
    );
    const declared = plugin.contracts?.[contract];
    if (declared) schemas.add(declared.schema);
    for (const schema of schemas) {
      const schemaPath = await resolveContainedPath(entry.rootPath, schema, {
        rejectSymlinks: true,
      });
      if (!schemaPath)
        return {
          level: "error",
          schema: uri,
          message: `Invalid schema path for contract "${contract}"`,
        };
      const canonical = canonicalJson(
        JSON.parse(await readFile(schemaPath, "utf-8")),
      );
      if (selected && selected.canonical !== canonical)
        return {
          level: "error",
          schema: uri,
          code: "schema-conflict",
          message: `Conflicting schemas for contract "${contract}"`,
        };
      selected = { path: schemaPath, canonical };
    }
  }
  if (!selected) {
    // The source did not ask for this schema; it is the default of its
    // destination. A contract without a schema has nothing to check by.
    if (implicit) return null;
    return {
      level: "error",
      schema: uri,
      message: `No schema declared for contract "${contract}"`,
    };
  }
  return {
    kind: "local",
    uri,
    path: selected.path,
    validate: await loadJsonSchemaValidator({
      cacheKey: uri,
      path: selected.path,
    }),
  };
}
