/* oxlint-disable unicorn/no-thenable -- ExampleStep schema field is named "then". */
import { describe, expect, it } from "vitest";
import {
  applyChoices,
  derivePackageFiles,
  formatCreateListing,
  formatCreateRecord,
  loadPackage,
  organize,
  parseCreateRecord,
  parsePackageYaml,
  planPackage,
  runExamples,
  sha256Hex,
  withoutSettled,
  type CreateRecord,
  type Json,
  type PackageCode,
  type PackageMeta,
  type RecordedItem,
} from "../src/index.js";
import {
  examplesRequirementErrors,
  hasFailingStep,
  needsExamples,
  parseExamples,
  validatePluginCode,
  type AuthorExample,
  type ExampleStep,
} from "../src/create/example-schema.js";
import { formatExampleReports } from "../src/create/examples.js";
import { mergePackageData } from "../src/create/merge.js";
import { scriptedModel } from "../src/testing.js";

const makeRecord = (
  paragraphs: readonly string[],
  pkg: PackageMeta,
  items: readonly RecordedItem[],
  extra: Partial<CreateRecord> = {},
): CreateRecord => ({
  ideaHash: sha256Hex(paragraphs.join("\n\n")),
  paragraphHashes: paragraphs.map(sha256Hex),
  plugins: {},
  package: pkg,
  suggests: [],
  items,
  nextNumber: 1,
  questions: [],
  suggestions: [],
  rejected: [],
  ...extra,
});

const loadCodeInMem = async (
  id: string,
  source: string,
): Promise<
  | { readonly ok: true; readonly code: PackageCode }
  | { readonly ok: false; readonly error: string }
> => {
  const url = `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
  try {
    const mod = (await import(url)) as Record<string, unknown>;
    return { ok: true, code: { ...mod } };
  } catch (err) {
    return { ok: false, error: `${id}: ${String(err)}` };
  }
};

describe("examples schema & single-file plugin code checks", () => {
  it("rejects imports, re-exports, dynamic import, require, and empty code while allowing strings and comments", () => {
    expect(validatePluginCode("   ")).toMatch(/non-empty/);
    expect(
      validatePluginCode('import fs from "node:fs"; export function f() {}'),
    ).toMatch(/no import/);
    expect(validatePluginCode('export { x } from "./other.js";')).toMatch(
      /no import/,
    );
    expect(
      validatePluginCode(
        'export async function f() { return await import("fs"); }',
      ),
    ).toMatch(/no import/);
    expect(
      validatePluginCode('export function f() { return require("fs"); }'),
    ).toMatch(/no import/);
    expect(
      validatePluginCode(`
        // Never import anything or call require("fs") here.
        /* export from "other" */
        export function weigh() {
          return { note: "import and require() are fine inside strings" };
        }
      `),
    ).toBeUndefined();
  });

  it("enforces >= 2 examples and a failing step (refused or top-level not) only for type/view/function packages", () => {
    const typeItem: RecordedItem[] = [
      {
        from: ["p1"],
        because: "need table",
        item: {
          type: "type",
          id: "ware",
          name: "Ware",
          text: "desc",
          fields: { deal: "effect" },
        },
      },
    ];
    const okEx: AuthorExample = {
      title: "Buy",
      steps: [
        {
          press: { view: "v", item: "a" },
          // Nested `not` inside `all` is NOT a failing step.
          then: {
            all: [
              { has: { who: "player", thing: "lamp", min: 1 } },
              { not: { has: { who: "player", thing: "coin", min: 1 } } },
            ],
          },
        },
      ],
    };
    const failNotEx: AuthorExample = {
      title: "Idle",
      steps: [
        {
          wait: 1,
          then: { not: { has: { who: "player", thing: "lamp", min: 1 } } },
        },
      ],
    };

    expect(hasFailingStep([okEx])).toBe(false);
    expect(hasFailingStep([okEx, failNotEx])).toBe(true);
    expect(
      examplesRequirementErrors(typeItem, undefined, "plugin"),
    ).toHaveLength(1);
    expect(examplesRequirementErrors(typeItem, [okEx], "plugin")).toHaveLength(
      1,
    );
    expect(
      examplesRequirementErrors(
        typeItem,
        [okEx, { ...okEx, title: "Again" }],
        "plugin",
      )[0],
    ).toMatch(/not succeed/);
    expect(
      examplesRequirementErrors(typeItem, [okEx, failNotEx], "plugin"),
    ).toEqual([]);
    // `items` is rejected on world/extension examples.
    expect(
      examplesRequirementErrors(
        [],
        [{ ...failNotEx, items: [{ type: "place", id: "a", name: "A" }] }],
        "world",
      )[0],
    ).toMatch(/only allowed for a general plugin/);
    // Plain worlds need no examples, and neither does what cannot happen.
    expect(examplesRequirementErrors([], undefined, "world")).toEqual([]);
    const needs = (item: Record<string, Json>) =>
      needsExamples([{ from: ["p1"], item }]);
    expect(needs({ type: "type", fields: { look: "text" } })).toBe(false);
    expect(needs({ type: "type", fields: { steps: ["event"] } })).toBe(true);
    expect(needs({ type: "type", fields: { pay: { kind: "effect" } } })).toBe(
      true,
    );
    expect(needs({ type: "view", list: "clue" })).toBe(false);
    expect(needs({ type: "view", button: { text: "Buy" } })).toBe(true);
    expect(needs({ type: "runtime", at: "after", agent: "Look." })).toBe(false);
  });

  it("parses and rejects malformed example steps cleanly", () => {
    const errs: string[] = [];
    const parsed = parseExamples(
      [
        {
          title: "Bad",
          steps: [
            { give: { thing: "a", from: "b", to: "c" }, wait: 1 },
            { event: "e", input: { x: 1 } },
            { wait: 0 },
            { wait: 1, bogus: true },
          ],
        },
      ],
      "examples",
      errs,
    );
    expect(parsed).toEqual([]);
    expect(errs.join("\n")).toContain("exactly one of");
    expect(errs.join("\n")).toContain('only allowed with "call"');
    expect(errs.join("\n")).toContain("positive integer");
    expect(errs.join("\n")).toContain('unknown field "bogus"');
  });
});

describe("runExamples execution & plain-language reporting", () => {
  it("runs change, call (with input/returns), event (with case), and wait against the real engine and formats zh/en reports", async () => {
    const pkgYaml = `kind: plugin
id: gauge
name: 计量器
description: 检查状态上限与随机读数。
language: zh-CN
items:
  - type: state
    id: charge
    name: 电量
    value: 5
    min: 0
    max: 10
  - type: runtime
    id: cap
    description: 电量不能超过 8。
    at: check
    on: charge
    function: cap
  - type: runtime
    id: peek
    description: 返回加权电量。
    function: peek
    input:
      bonus: number
  - type: rule
    text: 玩家检查电路时，按情况变化。
`;
    const lockYaml = `rules:
  - sentence: 玩家检查电路时，按情况变化。
    items:
      - type: trigger
        id: inspect
        name: 检查电路
        event: 玩家检查电路
        cases:
          - if: 顺手充满
            do: [{ set: { charge: 8 } }]
          - if: 断开电源
            do: [{ set: { charge: 0 } }]
`;
    const code = `export function cap({ after }) {
  if (after > 8) return "电量不能超过 8。";
}
export function peek({ bonus = 0 }, ctx) {
  return { total: ctx.get("charge") + bonus };
}
`;
    const examples: AuthorExample[] = [
      {
        title: "加电并查看",
        steps: [
          { change: { state: "charge", add: 2 }, then: { charge: 7 } },
          { call: "peek", input: { bonus: 3 }, returns: { total: 10 } },
          { event: "inspect", case: "断开电源", then: { charge: 0 } },
          { wait: 1, then: { charge: 0 } },
        ],
      },
      {
        title: "超过上限被拒绝",
        steps: [
          {
            change: { state: "charge", set: 9 },
            refused: true,
            then: { not: { charge: 9 } },
          },
        ],
      },
    ];
    const files = new Map<string, string>([
      ["package.yaml", pkgYaml],
      ["covel.lock.yaml", lockYaml],
    ]);
    const res = await runExamples({
      packageFiles: files,
      code,
      loadCode: loadCodeInMem,
      examples,
      lang: "zh",
    });
    expect(res.failures).toEqual([]);
    const zhLines = formatExampleReports(res.reports, "zh").join("\n");
    expect(zhLines).toContain("加电并查看：");
    expect(zhLines).toContain("total = 10");
    expect(zhLines).toContain("拒绝：电量不能超过 8。");
    expect(zhLines).not.toMatch(/"has"|then:|steps:|who:/);

    // Mismatch quotes the original expected condition in plain language.
    const badRes = await runExamples({
      packageFiles: files,
      code,
      loadCode: loadCodeInMem,
      examples: [
        {
          title: "预期过高",
          steps: [{ change: { state: "charge", add: 1 }, then: { charge: 8 } }],
        },
      ],
      lang: "zh",
    });
    expect(badRes.failures).toHaveLength(1);
    const badText = formatExampleReports(badRes.reports, "zh").join("\n");
    expect(badText).toContain("与预期不符");
    expect(badText).toContain("当初预期");
    expect(badText).toContain("电量");
  });

  it("runs extension examples directly against the --with world and uses only one translation pass in organize", async () => {
    const world = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: world
id: harbor
name: Harbor
language: en
start: pier
items:
  - { type: place, id: pier, name: Pier }
  - { type: character, id: mara, name: Mara, at: pier }
  - { type: thing, id: coin, name: Coin, by: owner, stock: { mara: 5 } }
  - { type: thing, id: lamp, name: Lamp, stock: { player: 1 } }
  - { type: rule, text: "When the player returns the lamp, Mara gives 1 coin, once." }
`,
        ],
        [
          "covel.lock.yaml",
          `rules:
  - sentence: When the player returns the lamp, Mara gives 1 coin, once.
    confirmed: true
    items:
      - type: trigger
        id: return-lamp
        name: Return lamp
        event: The player returns the lamp to Mara
        repeat: once
        do:
          - give: { thing: lamp, from: player, to: mara }
          - give: { thing: coin, from: mara, to: player, count: 1 }
`,
        ],
      ]),
    );
    let translateCalls = 0;
    const model = scriptedModel([
      {
        toolCalls: [
          {
            name: "draft",
            input: {
              package: {
                id: "generous",
                name: "Generous",
                language: "en",
                kind: "extension",
                why: "changes Harbor",
                description: "Pays 3 coins for the lamp.",
              },
              items: [
                {
                  from: [1],
                  item: {
                    type: "rule",
                    id: "pay-more",
                    text: "Returning the lamp pays 3 coins instead of 1.",
                  },
                },
              ],
              examples: [
                {
                  title: "Gets 3 coins",
                  steps: [
                    {
                      event: "harbor#return-lamp",
                      then: {
                        has: { who: "player", thing: "harbor#coin", min: 3 },
                      },
                    },
                  ],
                },
                {
                  title: "Not paid twice",
                  steps: [
                    { event: "harbor#return-lamp" },
                    { event: "harbor#return-lamp", refused: true },
                  ],
                },
              ],
              done: true,
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "trigger",
                      id: "pay-more",
                      name: "Pay 3 coins",
                      replaces: "harbor#return-lamp",
                      do: [
                        {
                          give: {
                            thing: "harbor#lamp",
                            from: "player",
                            to: "harbor#mara",
                          },
                        },
                        {
                          give: {
                            thing: "harbor#coin",
                            from: "harbor#mara",
                            to: "player",
                            count: 3,
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);
    const res = await organize({
      idea: "In Harbor, returning the lamp pays 3 coins instead of 1.",
      plugins: [world],
      model: async (req) => {
        if (req.tools[0]?.name === "translate") translateCalls++;
        return model(req);
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(translateCalls).toBe(1);
    expect(res.translations?.size).toBe(1);
  });

  it.each<{ readonly label: string; readonly step: ExampleStep }>([
    {
      label: "give with unknown thing",
      step: {
        give: { thing: "ghost", from: "player", to: "mara" },
        refused: true,
      },
    },
    {
      label: "change with unknown state",
      step: { change: { state: "ghost", set: 1 }, refused: true },
    },
    {
      label: "press with unknown panel",
      step: { press: { view: "ghost", item: "lamp-sale" }, refused: true },
    },
    {
      label: "event with unknown trigger",
      step: { event: "no-such-event", refused: true },
    },
    {
      label: "call with unknown runtime",
      step: { call: "no-such-fn", refused: true },
    },
    {
      label: "call with tool Error (invalid input)",
      step: { call: "peek", input: { bonus: "not-a-number" }, refused: true },
    },
    {
      label: "then with unknown item",
      step: { wait: 1, then: { has: { who: "player", thing: "ghost" } } },
    },
  ])(
    "rejects a miswritten step ($label) even when refused: true is set",
    async ({ step }) => {
      const pkgYaml = `kind: plugin
id: shop
name: Shop
description: Shop test.
language: en
items:
  - type: type
    id: ware
    name: Ware
    text: Item for sale.
    fields:
      deal: effect
  - type: view
    id: counter
    name: Counter
    list: ware
    show: [name, deal]
    button: { text: Buy, apply: deal }
  - type: state
    id: charge
    name: Charge
    value: 5
  - type: runtime
    id: peek
    description: Peek.
    function: peek
    input:
      bonus: number
`;
      const res = await runExamples({
        packageFiles: new Map([["package.yaml", pkgYaml]]),
        code: "export function peek({ bonus = 0 }) { return { bonus }; }\n",
        loadCode: loadCodeInMem,
        examples: [
          {
            title: "Bad step",
            items: [
              { type: "place", id: "yard", name: "Yard" },
              { type: "character", id: "mara", name: "Mara", at: "yard" },
              {
                type: "thing",
                id: "coin",
                name: "Coin",
                stock: { player: 1 },
              },
              {
                type: "ware",
                id: "lamp-sale",
                name: "Lamp",
                deal: {
                  do: [{ give: { thing: "coin", from: "player", to: "mara" } }],
                },
              },
            ],
            steps: [step],
          },
        ],
        lang: "en",
      });
      expect(res.failures.length).toBeGreaterThan(0);
    },
  );
});

describe("code/index.js 3-way merge, conflict choices, and world reclassification cleanup", () => {
  const pkgMeta: PackageMeta = {
    id: "bag",
    name: "Bag",
    language: "en",
    kind: "plugin",
    why: "any world",
    description: "Weight limit",
  };
  const bagItems: RecordedItem[] = [
    {
      from: ["Bag limit 1000g."],
      because: "Needs arithmetic",
      item: {
        type: "runtime",
        id: "limit",
        description: "Checks weight.",
        at: "check",
        on: "give",
        function: "limit",
      },
    },
  ];
  const baseCode = "export function limit() { return undefined; }\n";
  const diskCode = "export function limit() { return 'mine'; }\n";
  const docCode = "export function limit() { return 'doc'; }\n";

  it("merges code inside PackageData with pick semantics and resolves conflicts via --keep and --drop", () => {
    const basePkg = {
      kind: "plugin" as const,
      id: "bag",
      name: "Bag",
      description: "Weight limit",
      language: "en",
      items: bagItems.map((e) => e.item),
    };
    const disk = { ...basePkg, code: diskCode };
    expect(
      mergePackageData({ ...basePkg, code: baseCode }, disk, {
        ...basePkg,
        code: baseCode,
      }).data.code,
    ).toBe(diskCode);
    expect(
      mergePackageData(
        { ...basePkg, code: baseCode },
        { ...basePkg, code: baseCode },
        { ...basePkg, code: docCode },
      ).data.code,
    ).toBe(docCode);
    const clash = mergePackageData({ ...basePkg, code: baseCode }, disk, {
      ...basePkg,
      code: docCode,
    });
    expect(clash.conflicts).toEqual([
      { part: "", field: "code", disk: diskCode, next: docCode },
    ]);

    // Hand-written `code:` inside package.yaml is rejected as an unknown field.
    const badYaml = parsePackageYaml(
      "kind: plugin\nid: bag\nname: Bag\ncode: export function x() {}\nitems: []\n",
    );
    expect(badYaml.ok).toBe(false);
    if (!badYaml.ok) expect(badYaml.error).toContain('unknown field "code"');

    const last = makeRecord(["Bag limit 1000g."], pkgMeta, bagItems, {
      code: baseCode,
    });
    const next = makeRecord(["Bag limit 500g."], pkgMeta, bagItems, {
      code: docCode,
    });
    const diskText = derivePackageFiles(last).get("package.yaml")!;
    const plan = planPackage({
      record: next,
      last,
      disk,
      diskText,
      extraFiles: new Map(),
      plugins: [],
      lang: "en",
    });
    expect(plan.write).toBeUndefined();
    expect(plan.record.conflicts).toEqual([
      { number: 1, part: "", field: "code" },
    ]);
    expect(plan.record.was?.code).toBe(baseCode);

    // Round-trip record with code, examples, and was.code.
    const reparsed = parseCreateRecord(formatCreateRecord(plan.record));
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.record.was?.code).toBe(baseCode);

    // Listing shows code badge, warning, and conflict text.
    const listing = formatCreateListing({
      idea: "Bag limit 500g.",
      record: plan.record,
      disk,
      commands: { dir: "./bag", hasCode: true },
    });
    expect(listing).toContain("(contains code)");
    expect(listing).toContain("without a sandbox");
    expect(listing).toContain("code/index.js");

    // --keep 1 keeps the hand-edited diskCode.
    const kept = applyChoices({
      idea: "Bag limit 500g.",
      record: plan.record,
      choices: { keep: [1] },
      disk,
    });
    expect(kept.ok).toBe(true);
    if (!kept.ok) return;
    const afterKeep = planPackage({
      record: kept.nextRecord,
      last: kept.nextRecord,
      disk,
      diskText,
      extraFiles: new Map(),
      plugins: [],
      lang: "en",
    });
    expect(afterKeep.write).toBeUndefined();
    expect(afterKeep.record.was).toBeUndefined();

    // --drop 1 replaces code/index.js with docCode.
    const dropped = applyChoices({
      idea: "Bag limit 500g.",
      record: plan.record,
      choices: { drop: [1] },
      disk,
    });
    expect(dropped.ok).toBe(true);
    if (!dropped.ok) return;
    const afterDrop = planPackage({
      record: dropped.nextRecord,
      last: dropped.nextRecord,
      disk,
      diskText,
      extraFiles: new Map(),
      plugins: [],
      lang: "en",
    });
    expect(afterDrop.write?.code).toBe(docCode);
    expect(afterDrop.write?.packageYaml).toBeUndefined();

    // Hand-editing code/index.js to match docCode settles withoutSettled cleanly.
    const settled = withoutSettled(plan.record, "Bag limit 500g.", {
      ...basePkg,
      code: docCode,
    });
    expect(settled.was).toBeUndefined();
    expect(settled.conflicts).toBeUndefined();

    // Reclassifying plugin -> world schedules code/index.js deletion (`code: null`).
    const asWorld = makeRecord(
      ["A standalone yard."],
      { id: "bag", name: "Yard", language: "en", kind: "world", why: "world" },
      [
        {
          from: ["A standalone yard."],
          item: { type: "place", id: "yard", name: "Yard" },
        },
      ],
      { start: { item: "yard", from: ["A standalone yard."] } },
    );
    const reclassPlan = planPackage({
      record: asWorld,
      last,
      disk: { ...basePkg, code: baseCode },
      diskText,
      extraFiles: new Map(),
      plugins: [],
      lang: "en",
    });
    expect(reclassPlan.write?.code).toBeNull();
    expect(reclassPlan.write?.packageYaml).toContain("kind: world");
  });
});
