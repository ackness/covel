import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import {
  applyCreationBriefToManifest,
  normalizeGeneratedPackage,
} from "./package-processor.js";
import { writeWorldDataFiles } from "./world-writer.js";

const contract = {
  contract: "custom.definition@1",
  schema: { type: "object" },
  validate: (value: unknown) =>
    Boolean(value && typeof value === "object" && "description" in value),
};
const record = {
  contract: contract.contract,
  key: "world",
  value: { id: "world", description: "A custom definition" },
};

const brief = { contracts: [contract.contract] };

it("validates requested contract records without a gameplay schema dependency", () => {
  expect(
    normalizeGeneratedPackage({ contractData: [record] }, brief, [contract]),
  ).toMatchObject({ errors: [], content: { contractData: [record] } });
  // Records whose value omits id are valid when key is authoritative (e.g. character.blueprints@1).
  const keyOnly = {
    contract: contract.contract,
    key: "npc-mira",
    value: { description: "Key-authoritative record" },
  };
  expect(
    normalizeGeneratedPackage({ contractData: [keyOnly] }, brief, [contract]),
  ).toMatchObject({ errors: [], content: { contractData: [keyOnly] } });
  for (const records of [
    [{ ...record, contract: "unknown@1" }],
    [{ ...record, value: { id: "world" } }],
    [{ ...record, key: "mismatch" }],
    [record, record],
  ]) {
    expect(
      normalizeGeneratedPackage({ contractData: records }, brief, [contract])
        .errors.length,
    ).toBeGreaterThan(0);
  }
});

it("accepts records only for contracts the brief requests, and requires each requested one", () => {
  // Available but not requested: the model must not volunteer it.
  expect(
    normalizeGeneratedPackage({ contractData: [record] }, {}, [contract])
      .errors,
  ).toEqual([
    `contractData[0] uses contract "${contract.contract}", which the creation brief did not request`,
  ]);
  // Requested but missing: the attempt fails so the generator retries.
  expect(normalizeGeneratedPackage({}, brief, [contract]).errors).toEqual([
    `contractData must include at least one record for contract "${contract.contract}"`,
  ]);
});

it("keeps gameplay requests independent of generated data receivers", () => {
  const manifest: Record<string, unknown> = {
    plugins: ["plugin:narrator"],
  };
  expect(applyCreationBriefToManifest(manifest, brief)).toEqual({
    errors: [],
    warnings: [],
  });
  expect(manifest.plugins).toEqual(["plugin:narrator"]);
});

it("writes public contract records as native v2 keyed envelopes under content/", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "covel-contract-data-"));
  try {
    const content = normalizeGeneratedPackage(
      { contractData: [record] },
      brief,
      [contract],
    ).content;
    const written = await writeWorldDataFiles(root, content, [contract]);
    expect(written).toEqual(["content/custom-definition.yaml"]);
    expect(
      parse(
        await readFile(
          path.join(root, "content/custom-definition.yaml"),
          "utf8",
        ),
      ),
    ).toEqual([
      {
        contract: contract.contract,
        key: record.key,
        order: 0,
        value: record.value,
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("gives colliding contract slugs distinct files under content/", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "covel-contract-data-"));
  try {
    const written = await writeWorldDataFiles(root, {
      characters: [],
      lorebook: [],
      rules: [],
      contractData: [
        { contract: "world.dimensions@2", key: "a", value: { id: "a" } },
        { contract: "custom.items@1", key: "b", value: { id: "b" } },
        { contract: "custom_items@1", key: "c", value: { id: "c" } },
      ],
    });
    expect(written).toEqual([
      "content/world-dimensions.yaml",
      "content/custom-items.yaml",
      "content/custom-items-2.yaml",
    ]);
    expect(
      parse(
        await readFile(path.join(root, "content/custom-items-2.yaml"), "utf8"),
      ),
    ).toEqual([
      {
        contract: "custom_items@1",
        key: "c",
        order: 0,
        value: { id: "c" },
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("accepts a requested kind that falls short of its target, with a warning", () => {
  const lorebook = [
    { id: "tide-calendar", content: "The tide follows the calendar." },
    { id: "clock-tower", content: "The tower keeps the tide log." },
  ];
  const result = normalizeGeneratedPackage(
    { lorebook },
    { content: ["lorebook"] },
  );
  expect(result.errors).toEqual([]);
  expect(result.warnings).toEqual([
    "generated 2 lorebook entries; the brief asks for 4",
  ]);
  expect(result.content.lorebook).toHaveLength(2);
});

it("still rejects a requested kind that is missing entirely", () => {
  const result = normalizeGeneratedPackage(
    { lorebook: [] },
    { content: ["lorebook", "rules"] },
  );
  expect(result.errors).toEqual([
    "WORLD_PACKAGE_YAML must include lorebook entries",
    "WORLD_PACKAGE_YAML must include rules",
  ]);
});

it("reports an opening kit with too few numeric resources as a warning", () => {
  const content = {
    dimensions: {
      coins: { name: "Coins", schema: { type: "integer" }, initialValue: 8 },
      opening: {
        name: "Opening",
        schema: { type: "string" },
        initialValue: "",
      },
    },
  };
  expect(
    normalizeGeneratedPackage(content, { content: ["opening-kit"] }),
  ).toMatchObject({
    errors: [],
    warnings: [
      "opening kit has 1 numeric resource dimensions; the brief asks for 2",
    ],
  });
});

it("writes hidden records strictly under hidden/ without lorebook flag", async () => {
  const hiddenContract = {
    ...contract,
    contract: "secret.events@1",
    lorebook: true,
    visibility: "hidden" as const,
  };
  const hiddenRecord = {
    contract: hiddenContract.contract,
    key: "secret-door",
    value: { id: "secret-door", description: "Hidden twist" },
  };
  const normalized = normalizeGeneratedPackage(
    { contractData: [hiddenRecord] },
    { contracts: [hiddenContract.contract] },
    [hiddenContract],
  );
  expect(normalized.errors).toEqual([]);
  expect(normalized.content.contractData).toEqual([
    { ...hiddenRecord, visibility: "hidden" },
  ]);

  const root = await mkdtemp(path.join(tmpdir(), "covel-hidden-contract-"));
  try {
    const written = await writeWorldDataFiles(root, normalized.content, [
      { contract: hiddenContract.contract, visibility: "hidden" },
    ]);
    expect(written).toEqual(["hidden/secret-events.yaml"]);
    expect(
      parse(
        await readFile(path.join(root, "hidden/secret-events.yaml"), "utf8"),
      ),
    ).toEqual([
      {
        contract: hiddenContract.contract,
        key: hiddenRecord.key,
        order: 0,
        value: hiddenRecord.value,
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
