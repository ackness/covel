import { mediaMime } from "./session-import/media-handling.js";
import {
  findCharacterAliasConflict,
  applyLocaleOverlay,
  worldDimensionsSchema,
  dimensionValueSchema,
  type DimensionValueSchema,
  resolveWorldDimensionsLocale,
  DIMENSION_CONTRACT,
  pluginDataSizeBytes,
  MAX_PLUGIN_DATA_VALUE_BYTES,
} from "@covel/shared";
import {
  worldConditionDefinitionSchema,
  KERNEL_WORLD_CONTENT_CONTRACTS,
  type WorldRevisionRecord,
  type WorldContentRecord,
} from "@covel/shared/world-content";
import { z } from "zod";
import { isRecord } from "../lib/is-record.js";
import { assetById, resolveAssets } from "./v2-assets.js";
import {
  checkAttributeReference,
  checkRecordDimensionReferences,
  referringValues,
} from "./record-checks.js";
import {
  checkLorebookRecord,
  checkProjectedLorebookRecord,
} from "./session-import/validation.js";
import { resolveWorldContractSchema } from "./schema-registry.js";
import { WorldDataImportError, type WorldDataDiagnostic } from "./types.js";
import type { PluginCatalogue } from "./validate-world-package.js";

export const CONDITIONS = "world.conditions@1",
  CHARACTERS = "world.characters@1",
  LOREBOOK = "world.lorebook@1",
  ASSETS = "world.assets@1";
export const kernelContracts = new Set<string>(KERNEL_WORLD_CONTENT_CONTRACTS);
const characterSchema = z.strictObject({
  id: z.string().optional(),
  name: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  type: z.string().min(1),
  description: z.string().optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
});
export const kernelText: Record<string, string[]> = {
  [CHARACTERS]: ["name", "aliases[]", "description", "fields.**"],
  [DIMENSION_CONTRACT]: [
    "name",
    "description",
    "updateRule",
    "schema.**.title",
    "schema.**.description",
    "schema.**.x-enumLabels.**",
    "transitions[].description",
  ],
  [LOREBOOK]: ["title", "content", "keys[]", "extra.title"],
  [CONDITIONS]: ["description", "condition.**.judge"],
  [ASSETS]: [
    "title",
    "caption",
    "description",
    "location",
    "storyContext",
    "background",
    "visualNotes",
    "depiction",
  ],
};
export function receivers(registry?: PluginCatalogue) {
  return [...(registry?.getAll() ?? [])].flatMap(([pluginId, entry]) =>
    entry.status === "error"
      ? []
      : Object.entries(
          entry.packageManifest?.plugin.contributes?.data ?? {},
        ).flatMap(([namespace, declaration]) =>
          (declaration.accepts ?? []).map((contract) => ({
            pluginId,
            namespace,
            contract,
            declaration,
            readMode: declaration.readMode ?? "readonly",
            visibility: declaration.visibility ?? "public",
          })),
        ),
  );
}
export type Receiver = ReturnType<typeof receivers>[number];
export type ResolvedRecord = Omit<WorldContentRecord, "value"> & {
  value: unknown;
  missing: boolean;
};
export function contentRecords(r: WorldRevisionRecord) {
  return [...r.publicContent.records, ...r.hiddenContent.records];
}
// Authored object keys are literals, even when they look like path patterns.
function checkInitialTranslation(
  base: unknown,
  patch: unknown,
  schema: DimensionValueSchema | undefined,
) {
  if (base === patch) return;
  if (Array.isArray(patch) && Array.isArray(base)) {
    for (const [index, item] of patch.entries())
      checkInitialTranslation(base[index], item, schema?.items);
  } else if (isRecord(patch) && isRecord(base)) {
    for (const [key, value] of Object.entries(patch)) {
      const properties = schema?.properties;
      const fallback = schema?.additionalProperties;
      checkInitialTranslation(
        base[key],
        value,
        properties && Object.hasOwn(properties, key)
          ? properties[key]
          : typeof fallback === "object"
            ? fallback
            : undefined,
      );
    }
  } else if (
    schema?.["x-i18n"] !== true ||
    schema.enum ||
    schema.const !== undefined
  ) {
    throw new WorldDataImportError(
      "Invalid locale overlay for dimension initialValue",
    );
  }
}

function checkConditionDomain(
  item: WorldContentRecord,
  visibility: WorldContentRecord["visibility"],
) {
  if (item.visibility !== visibility)
    throw new WorldDataImportError("Cross-domain condition reference");
}

function resolveRecord(
  conditions: ReadonlyMap<string, WorldContentRecord>,
  r: WorldRevisionRecord,
  locale: string,
  record: WorldContentRecord,
  paths: readonly string[],
  diagnostics: WorldDataDiagnostic[],
): ResolvedRecord {
  let missing = false,
    budget = 8192;
  const translate = (item: WorldContentRecord) => {
    const domain =
      item.visibility === "public" ? r.publicContent : r.hiddenContent;
    const group = domain.localeOverlays[locale]?.records?.[item.contract];
    if (!group || !Object.hasOwn(group, item.key)) return item.value;
    let base: unknown = item.value;
    const patch = group[item.key];
    // Trigger words and aliases are whole lists in each language.
    const field =
      item.contract === CHARACTERS
        ? "aliases"
        : item.contract === LOREBOOK
          ? "keys"
          : undefined;
    if (
      field &&
      isRecord(patch) &&
      isRecord(base) &&
      Array.isArray(patch[field]) &&
      Array.isArray(base[field])
    ) {
      base = { ...base, [field]: z.array(z.string()).parse(patch[field]) };
    }
    const result = applyLocaleOverlay(base, patch, {
      baseLocale: r.defaultLocale,
      locale,
      mode: "resolve",
      allowedPaths:
        item.contract === DIMENSION_CONTRACT
          ? [...kernelText[DIMENSION_CONTRACT]!, "initialValue.**"]
          : (kernelText[item.contract] ?? paths),
    });
    if (result.issues.length)
      throw new WorldDataImportError(
        "Invalid locale overlay " +
          locale +
          " " +
          item.contract +
          "/" +
          item.key +
          ": " +
          JSON.stringify(result.issues),
      );
    if (
      item.contract === DIMENSION_CONTRACT &&
      isRecord(base) &&
      isRecord(result.value)
    ) {
      checkInitialTranslation(
        base.initialValue,
        result.value.initialValue,
        dimensionValueSchema.parse(base.schema),
      );
    }
    return result.value;
  };
  const stack = new Set<string>();
  function expand(
    value: unknown,
    visibility: WorldContentRecord["visibility"],
    depth: number,
  ): unknown {
    if (--budget < 0 || depth > 64)
      throw new WorldDataImportError("Condition expansion limit exceeded");
    if (Array.isArray(value))
      return value.map((item) => expand(item, visibility, depth + 1));
    if (!isRecord(value)) return value;
    if (Object.hasOwn(value, "conditionRef")) {
      const key = value.conditionRef;
      if (typeof key !== "string" || Object.keys(value).length !== 1)
        throw new WorldDataImportError("Invalid condition reference");
      const item = conditions.get(key);
      if (!item) {
        missing = true;
        diagnostics.push({
          level: "warning",
          code: "condition-reference",
          message: "Missing condition " + key,
        });
        return { conditionRef: key };
      }
      checkConditionDomain(item, visibility);
      if (stack.has(key))
        throw new WorldDataImportError("Cyclic condition reference " + key);
      stack.add(key);
      const expanded = expand(
        worldConditionDefinitionSchema.parse(translate(item)).condition,
        item.visibility,
        depth + 1,
      );
      stack.delete(key);
      return expanded;
    }
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        expand(v, visibility, depth + 1),
      ]),
    );
  }
  return {
    ...record,
    value: expand(translate(record), record.visibility, 0),
    missing,
  };
}
export function dimensionsOf(
  records: readonly Pick<ResolvedRecord, "key" | "contract" | "value">[],
  locale: string,
) {
  return resolveWorldDimensionsLocale(
    worldDimensionsSchema.parse(
      Object.fromEntries(
        records
          .filter((x) => x.contract === DIMENSION_CONTRACT)
          .map(({ key, value }) => [key, value]),
      ),
    ),
    locale,
  );
}
export async function resolveRevision(
  r: WorldRevisionRecord,
  locale: string,
  registry?: PluginCatalogue,
) {
  const diagnostics: WorldDataDiagnostic[] = [],
    all = receivers(registry),
    records: ResolvedRecord[] = [];
  const disabled = new Set<string>();
  const characters: (z.infer<typeof characterSchema> & { id: string })[] = [];
  const identities = new Set<string>(),
    files = new Set<string>();
  let bytes = 0;
  for (const asset of r.publicContent.assets) {
    bytes += asset.size;
    if (
      identities.has(asset.id) ||
      files.has(asset.path) ||
      asset.size < 1 ||
      asset.size > 20 * 1024 * 1024 ||
      bytes > 100 * 1024 * 1024 ||
      asset.mime !== mediaMime(asset.path) ||
      !asset.mime.startsWith(asset.kind + "/")
    )
      throw new WorldDataImportError("Invalid asset " + asset.id);
    identities.add(asset.id);
    files.add(asset.path);
  }
  const assets = r.publicContent.assets;
  const schemas = new Map<
    string,
    Awaited<ReturnType<typeof resolveWorldContractSchema>>
  >();
  for (const [id, kind] of [
    [r.manifest.cover, "image"],
    [r.manifest.themeMusic, "audio"],
  ] as const) {
    if (id && assetById(assets, id)?.kind !== kind)
      throw new WorldDataImportError(
        "Missing or incompatible " + kind + " asset " + id,
      );
  }
  const sources = contentRecords(r);
  const index = new Map<string, Map<string, WorldContentRecord>>();
  for (const source of sources) {
    const group = index.get(source.contract);
    if (group) group.set(source.key, source);
    else index.set(source.contract, new Map([[source.key, source]]));
  }
  const conditions =
    index.get(CONDITIONS) ?? new Map<string, WorldContentRecord>();
  for (const source of sources) {
    const { contract, key, visibility } = source;
    const matching = all.filter(
      (x) => x.contract === contract && x.visibility === visibility,
    );
    if (
      kernelContracts.has(contract) &&
      visibility === "hidden" &&
      contract !== CONDITIONS
    )
      throw new WorldDataImportError("Hidden kernel seed forbidden");
    if (!kernelContracts.has(contract) && !matching.length) {
      for (const ref of referringValues(source.value, "**.conditionRef", key)) {
        const condition =
          typeof ref.value === "string" && conditions.get(ref.value);
        if (condition) checkConditionDomain(condition, visibility);
      }
      diagnostics.push({
        level: "warning",
        code: "receiver-missing",
        sourceId: contract,
        message: "No matching receiver for " + contract,
      });
      continue;
    }
    const paths = commonTextPaths(matching);
    const item = resolveRecord(
      conditions,
      r,
      locale,
      source,
      paths,
      diagnostics,
    );
    const { value } = item;
    if (contract === CONDITIONS) worldConditionDefinitionSchema.parse(value);
    if (contract === CHARACTERS)
      characters.push({ ...characterSchema.parse(value), id: key });
    if (contract === LOREBOOK) {
      const check = checkLorebookRecord(value, "id");
      if (check.errors.length || check.warnings.length)
        throw new WorldDataImportError(
          contract +
            "/" +
            key +
            ": " +
            [...check.errors, ...check.warnings].join(", "),
        );
    }
    if (
      contract === ASSETS &&
      (!isRecord(value) || !assetById(assets, value.path ?? key))
    )
      throw new WorldDataImportError("Invalid asset metadata " + key);
    if (!kernelContracts.has(contract)) {
      if (!schemas.has(contract))
        schemas.set(
          contract,
          await resolveWorldContractSchema(contract, { registry }, true),
        );
      const schema = schemas.get(contract);
      if (schema && "level" in schema) {
        if (schema.code !== "schema-conflict")
          throw new WorldDataImportError(schema.message);
        disabled.add(contract);
        diagnostics.push({
          ...schema,
          level: "warning",
          code: "schema-conflict",
        });
        continue;
      }
      if (!schema)
        throw new WorldDataImportError("Missing schema for " + contract);
      const withId = isRecord(value) ? { ...value, id: key } : value;
      if (schema.validate(withId)) item.value = withId;
      else if (!schema.validate(value))
        throw new WorldDataImportError(
          "Invalid " +
            contract +
            "/" +
            key +
            ": " +
            JSON.stringify(schema.validate.errors?.slice(0, 3)),
        );
      if (pluginDataSizeBytes(item.value) > MAX_PLUGIN_DATA_VALUE_BYTES)
        throw new WorldDataImportError("Record too large");
      for (const receiver of matching) {
        const { declaration, pluginId } = receiver;
        if (declaration.assets)
          resolveAssets(
            structuredClone(item.value),
            declaration.assets,
            assets,
            pluginId,
          );
        if (
          declaration.lorebook &&
          checkProjectedLorebookRecord(item.value).errors.length
        )
          throw new WorldDataImportError("Invalid lorebook projection");
      }
    }
    records.push(item);
  }
  for (const character of characters)
    if (findCharacterAliasConflict(characters, character))
      throw new WorldDataImportError(
        "Conflicting character alias " + character.id,
      );
  const dimensions = dimensionsOf(records, locale);
  for (const item of records) {
    const { value, contract, key } = item;
    const warn = (code: string, message: string) => {
      // A missing dimension evaluates to undecided and can become available later.
      if (code !== "dimension-reference") item.missing = true;
      diagnostics.push({ level: "warning", code, sourceId: contract, message });
    };
    for (const ref of referringValues(value, "**.dimension", "")) {
      if (
        typeof ref.value === "string" &&
        !Object.hasOwn(dimensions, ref.value)
      )
        warn("dimension-reference", "Missing dimension " + ref.value);
    }
    if (registry) {
      for (const finding of checkRecordDimensionReferences({
        record: value,
        contract,
        catalogue: registry,
        dimensions,
        pointer: key,
      })) {
        if (finding.invalidValue)
          throw new WorldDataImportError(finding.message);
        warn("dimension-reference", finding.message);
      }
    }
    for (const receiver of all.filter(
      (x) => x.contract === contract && x.visibility === item.visibility,
    )) {
      for (const ref of receiver.declaration.authoring?.references ?? []) {
        if (ref.to === "world-dimension") continue;
        for (const node of referringValues(value, ref.path, key)) {
          if (ref.to === "character-attribute") {
            if (!r.manifest.characterSchema) continue;
            for (const finding of checkAttributeReference(
              node,
              receiver.pluginId,
              ref,
              r.manifest.characterSchema?.attributes ?? [],
            ))
              warn("attribute-reference", finding.message);
          } else if (ref.to === "world-asset") {
            if (!assetById(assets, node.value))
              throw new WorldDataImportError(
                "Missing asset at " + node.pointer,
              );
          } else {
            const target =
              ref.to === "world-character"
                ? CHARACTERS
                : ref.to === "world-condition"
                  ? CONDITIONS
                  : ref.contract;
            const found =
              target && typeof node.value === "string"
                ? index.get(target)?.get(node.value)
                : undefined;
            if (found?.visibility === "hidden" && item.visibility === "public")
              throw new WorldDataImportError("Public reference to hidden data");
            if (!found)
              warn("record-reference", "Missing reference at " + node.pointer);
          }
        }
      }
    }
  }
  return {
    records,
    dimensions,
    diagnostics,
    receivers: all.filter((x) => !disabled.has(x.contract)),
  };
}

export function commonTextPaths(matching: Receiver[]) {
  const paths = matching[0]?.declaration.authoring?.translatablePaths ?? [];
  return paths.filter((path) =>
    matching.every((r) =>
      r.declaration.authoring?.translatablePaths?.includes(path),
    ),
  );
}
