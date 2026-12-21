import { expect, it } from "vitest";
import {
  worldRevisionDigest,
  worldRevisionPayloadSchema,
  worldContentRecordKeySchema,
  worldAssetEntrySchema,
  trialForkRequestSchema,
  WORLD_PUBLIC_METADATA_ALLOWLIST,
  worldConditionDefinitionSchema,
} from "../src/world-content/index.js";
import { pluginManifestSchema } from "../src/schemas/plugin-manifest.js";
import { pluginPackSchema } from "../src/schemas/api-contract.js";

const record = {
  contract: "notes@1",
  key: "k",
  visibility: "public",
  value: { id: "k" },
};
const payload = {
  publicContent: {
    lore: "Day",
    records: [record],
    assets: [],
    localeOverlays: {},
  },
  narratorContent: { lore: "Private", localeOverlays: {} },
  hiddenContent: { records: [], localeOverlays: {} },
};
it("isolates revision domains and rejects duplicate or unsafe identities", () => {
  expect(worldRevisionPayloadSchema.parse(payload)).toEqual(payload);
  for (const key of [
    "__proto__",
    "prototype",
    "constructor",
    ".",
    "",
    "a/b",
    "a".repeat(129),
  ])
    expect(worldContentRecordKeySchema.safeParse(key).success).toBe(false);
  const hidden = { ...record, visibility: "hidden" };
  for (const extra of [
    { records: [hidden] },
    { records: [record, record] },
    { records: [{ ...record, key: "mismatch" }] },
    { localeOverlays: { en: { locale: "en", narratorLore: "secret" } } },
  ])
    expect(
      worldRevisionPayloadSchema.safeParse({
        ...payload,
        publicContent: { ...payload.publicContent, ...extra },
      }).success,
    ).toBe(false);
  expect(
    worldRevisionPayloadSchema.safeParse({
      ...payload,
      hiddenContent: { ...payload.hiddenContent, records: [hidden] },
    }).success,
  ).toBe(false);
  for (const name of [
    "narratorLore",
    "narratorContent",
    "hiddenRecords",
    "hiddenContent",
    "records",
    "pluginSettings",
  ])
    expect(WORLD_PUBLIC_METADATA_ALLOWLIST).not.toContain(name);
});
it("only accepts translations for records in the same visibility domain", () => {
  const localeOverlays = {
    en: { locale: "en", records: { "notes@1": { k: { title: "Title" } } } },
  };
  expect(
    worldRevisionPayloadSchema.safeParse({
      ...payload,
      publicContent: { ...payload.publicContent, localeOverlays },
    }).success,
  ).toBe(true);
  expect(
    worldRevisionPayloadSchema.safeParse({
      ...payload,
      publicContent: { ...payload.publicContent, records: [], localeOverlays },
      hiddenContent: {
        ...payload.hiddenContent,
        records: [{ ...record, visibility: "hidden" }],
      },
    }).success,
  ).toBe(false);
});
it("validates asset paths, condition objects and the snapshot fork request", () => {
  const asset = {
    id: "gallery/night",
    path: "assets/gallery/night.jpg",
    kind: "image",
    mime: "image/jpeg",
    size: 256,
    sha256: "a".repeat(64),
  };
  expect(worldAssetEntrySchema.parse(asset)).toEqual(asset);
  expect(
    worldAssetEntrySchema.safeParse({ ...asset, path: "assets/../../escape" })
      .success,
  ).toBe(false);
  expect(
    worldConditionDefinitionSchema.safeParse({
      condition: { not: { ref: "fallen" } },
    }).success,
  ).toBe(true);
  expect(
    worldConditionDefinitionSchema.safeParse({ condition: null }).success,
  ).toBe(false);
  expect(
    trialForkRequestSchema.parse({
      fromSnapshotId: "s",
      saveName: " test ",
      targetWorldRevisionId: "r2",
      dryRun: true,
    }).saveName,
  ).toBe("test");
  expect(
    trialForkRequestSchema.safeParse({ fromSnapshotId: "s", dryRun: "true" })
      .success,
  ).toBe(false);
  expect(
    pluginPackSchema.safeParse({
      id: "minimal",
      label: "Minimal",
      source: "builtin",
      requested: [],
      tags: [],
      recommended: [],
      selectionPolicy: "explicit-only",
    }).success,
  ).toBe(true);
});
const receiver = (extra: object) =>
  pluginManifestSchema.safeParse({
    description: "Test",
    contributes: {
      data: { notes: { schema: "notes.json", accepts: ["notes@1"], ...extra } },
    },
  });
it("validates receivers with no file conventions and gates generation on an example", () => {
  expect(receiver({}).data?.contributes?.data?.notes).toMatchObject({
    visibility: "public",
    readMode: "readonly",
  });
  const authoring = {
    title: "Notes",
    example: "notes.json",
    generate: "offer",
    translatablePaths: ["stages[].title", "when.**.question"],
  };
  expect(
    receiver({ authoring, readMode: "seed", lorebook: true }).success,
  ).toBe(true);
  for (const extra of [
    { visibility: "hidden", lorebook: true },
    { assets: { kinds: [], refPaths: ["asset"] } },
    { assets: { kinds: ["audio"], refPaths: ["a..b"] } },
    { assets: { kinds: ["audio"], refPaths: ["a"], maxBytes: 0 } },
    { authoring: { ...authoring, example: undefined } },
    { authoring: { ...authoring, translatablePaths: [] } },
    { authoring: { ...authoring, source: { path: "notes.json" } } },
    { authoring: { ...authoring, characterField: "notes" } },
  ])
    expect(receiver(extra).success).toBe(false);
});
it("computes deterministic revision digests sensitive to every domain", () => {
  const manifest = {
    schemaVersion: 2 as const,
    id: "harbor",
    name: "Harbor",
    summary: "A port.",
    defaultLocale: "en-US",
  };
  const first = worldRevisionDigest({
    schemaVersion: 2,
    manifest,
    publicContent: {
      lore: "Day",
      records: [
        {
          contract: "notes@1",
          key: "k",
          visibility: "public",
          value: { a: 1, b: 2 },
        },
      ],
      assets: [],
      localeOverlays: {},
    },
    narratorContent: { lore: "Private", localeOverlays: {} },
    hiddenContent: { records: [], localeOverlays: {} },
  });
  const reordered = worldRevisionDigest({
    schemaVersion: 2,
    manifest: {
      defaultLocale: "en-US",
      summary: "A port.",
      name: "Harbor",
      id: "harbor",
      schemaVersion: 2,
    },
    publicContent: {
      localeOverlays: {},
      assets: [],
      records: [
        {
          visibility: "public",
          value: { b: 2, a: 1 },
          key: "k",
          contract: "notes@1",
        },
      ],
      lore: "Day",
    },
    narratorContent: { localeOverlays: {}, lore: "Private" },
    hiddenContent: { localeOverlays: {}, records: [] },
  });
  expect(first.contentDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(first.id).toBe(`rev_${first.contentDigest.slice(0, 32)}`);
  expect(reordered).toEqual(first);
  const altered = worldRevisionDigest({
    schemaVersion: 2,
    manifest,
    publicContent: {
      lore: "Tampered",
      records: [
        {
          contract: "notes@1",
          key: "k",
          visibility: "public",
          value: { a: 1, b: 2 },
        },
      ],
      assets: [],
      localeOverlays: {},
    },
    narratorContent: { lore: "Private", localeOverlays: {} },
    hiddenContent: { records: [], localeOverlays: {} },
  });
  expect(altered.contentDigest).not.toBe(first.contentDigest);
  expect(altered.id).not.toBe(first.id);
});

it.each([
  "world-asset",
  "world-character",
  "world-condition",
  "contract-record",
])("validates contract qualifiers on %s", (to) => {
  const check = (contract?: string) =>
    receiver({
      authoring: {
        title: "Notes",
        references: [{ path: "item", to, contract }],
      },
    }).success;
  expect(check()).toBe(to !== "contract-record");
  expect(check("other@1")).toBe(to === "contract-record");
  expect(check("other")).toBe(false);
});
