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
import {
  createExampleHost,
  formatExampleReports,
} from "../src/create/examples.js";
import { mergePackageData } from "../src/create/merge.js";
import { buildOrganizeSystemPrompt } from "../src/create/prompt.js";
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
    {
      label: "press on item missing optional effect field",
      step: { press: { view: "counter", item: "no-deal-ware" }, refused: true },
    },
    {
      label: "press on unrevealed secret item",
      step: { press: { view: "counter", item: "secret-ware" }, refused: true },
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
      deal: { kind: effect, optional: true }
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
              { type: "ware", id: "no-deal-ware", name: "Display" },
              {
                type: "ware",
                id: "secret-ware",
                name: "Hidden",
                secret: true,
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

  it.each<{
    readonly label: string;
    readonly extraItems: string;
    readonly code: string;
    readonly step: ExampleStep;
  }>([
    {
      label: "ISO-FP-5 at:check (give) throws + refused:true",
      extraItems:
        "  - { type: runtime, id: buggy-check, at: check, on: give, function: buggyCheck }",
      code: 'export function buggyCheck() { throw new ReferenceError("boom give"); }\n',
      step: {
        give: { thing: "lamp", from: "mara", to: "player" },
        refused: true,
      },
    },
    {
      label: "ISO-FP-5b at:check (state) throws + refused:true",
      extraItems:
        "  - { type: runtime, id: buggy-st, at: check, on: charge, function: buggySt }",
      code: 'export function buggySt() { throw new TypeError("boom state"); }\n',
      step: { change: { state: "charge", set: 7 }, refused: true },
    },
    {
      label: "ISO-FP-6 at:player throws + refused:true",
      extraItems: `  - { type: runtime, id: buggy-btn, at: player, function: buggyBtn }
  - { type: view, id: act-panel, name: Act, list: ware, show: [name], button: { text: Run, run: buggy-btn } }`,
      code: 'export function buggyBtn() { throw new TypeError("boom player"); }\n',
      step: { press: { view: "act-panel", item: "lamp-sale" }, refused: true },
    },
    {
      label: "ISO-FP-7a at:after throws during wait",
      extraItems:
        "  - { type: runtime, id: buggy-after, at: after, function: buggyAfter }",
      code: 'export function buggyAfter(_in, ctx) { if (ctx.turn >= 2) throw new Error("boom after"); }\n',
      step: { wait: 1 },
    },
    {
      label: "ISO-FP-7b at:after throws during call",
      extraItems: `  - { type: runtime, id: buggy-after, at: after, function: buggyAfter }
  - { type: runtime, id: peek, description: Peek., function: peek }`,
      code: 'export function buggyAfter(_in, ctx) { if (ctx.turn >= 2) throw new Error("boom after"); }\nexport function peek() { return { a: 1 }; }\n',
      step: { call: "peek", returns: { a: 1 } },
    },
  ])(
    "treats runtime/check errors as step errors ($label)",
    async ({ extraItems, code, step }) => {
      const pkgYaml = `kind: plugin
id: testpkg
name: Test
description: Runtime throw check.
language: en
items:
  - { type: state, id: charge, name: Charge, value: 5, min: 0, max: 10 }
  - { type: type, id: ware, name: Ware, text: Ware., fields: { deal: { kind: effect, optional: true } } }
${extraItems}
`;
      const res = await runExamples({
        packageFiles: new Map([["package.yaml", pkgYaml]]),
        code,
        loadCode: loadCodeInMem,
        examples: [
          {
            title: "Throw check",
            items: [
              { type: "place", id: "yard", name: "Yard" },
              { type: "character", id: "mara", name: "Mara", at: "yard" },
              { type: "thing", id: "lamp", name: "Lamp", stock: { mara: 1 } },
              { type: "ware", id: "lamp-sale", name: "Lamp Sale" },
            ],
            steps: [step],
          },
        ],
        lang: "en",
      });
      expect(res.failures.length).toBeGreaterThan(0);
      expect(res.reports[0]?.steps[0]?.mismatch).toMatch(/threw|boom/i);
    },
  );

  it("resolves mixed plugin/world bare names, per-character states, and display names in then", async () => {
    const pkgYaml = `kind: plugin
id: mixpkg
name: 混合测试
description: 混合条件解析。
language: zh-CN
items:
  - { type: state, id: charge, name: 电量, value: 5, min: 0, max: 10 }
  - { type: state, id: char-trust, name: 暗信任, each: character, value: 0 }
`;
    const res = await runExamples({
      packageFiles: new Map([["package.yaml", pkgYaml]]),
      examples: [
        {
          title: "混合条件与中文显示名",
          items: [
            { type: "place", id: "yard", name: "院子" },
            {
              type: "character",
              id: "spy",
              name: "密探",
              secret: true,
              at: "yard",
            },
            { type: "thing", id: "coin", name: "银币", stock: { player: 2 } },
            { type: "thing", id: "lamp", name: "提灯", stock: { spy: 1 } },
          ],
          steps: [
            {
              change: { state: "charge", add: 1 },
              then: {
                all: [
                  { has: { who: "player", thing: "coin", min: 2 } },
                  { charge: 6 },
                  { 电量: 6 },
                ],
              },
            },
            {
              give: { thing: "提灯", from: "密探", to: "player" },
              then: { has: { who: "player", thing: "提灯" } },
            },
            {
              change: { state: "char-trust", character: "spy", add: 2 },
              then: { "char-trust[spy]": 2 },
            },
          ],
        },
      ],
      lang: "zh",
    });
    expect(res.failures).toEqual([]);
  });

  it("prompt ctx helper signatures match RuntimeContext and a function using every listed helper runs cleanly", async () => {
    const prompt = buildOrganizeSystemPrompt({
      pluginTypes: [],
      allowCode: true,
      followUp: false,
      hasPrevious: false,
      hasOpenItems: false,
    });
    expect(prompt).toContain("ctx.get(stateRef)");
    expect(prompt).toContain("ctx.give([{ thing, from, to, count? }], why)");
    expect(prompt).not.toContain("ctx.get(state, char?)");
    expect(prompt).not.toContain("ctx.give({ thing,");

    const pkgYaml = `kind: plugin
id: ctxdemo
name: Ctx Demo
description: Exercises every ctx helper listed in prompt.
language: en
items:
  - { type: state, id: trust, name: Trust, each: character, value: 3 }
  - type: runtime
    id: exercise
    description: Uses every listed ctx helper.
    read: [character, thing]
    writes: [trust, thing]
    function: exercise
`;
    const code = `export function exercise(_in, ctx) {
  const before = ctx.get("trust[mara]");
  const after = ctx.change({ state: "trust[mara]", add: 2, why: "helped" });
  const err = ctx.give([{ thing: "coin", from: "mara", to: "player", count: 1 }], "reward");
  const heldCount = ctx.held("player").reduce((s, t) => s + t.count, 0);
  const roll = ctx.random(6);
  return { before, after, err: err ?? null, heldCount, roll, turn: ctx.turn };
}
`;
    const res = await runExamples({
      packageFiles: new Map([["package.yaml", pkgYaml]]),
      code,
      loadCode: loadCodeInMem,
      examples: [
        {
          title: "Every prompt ctx helper",
          items: [
            { type: "place", id: "yard", name: "Yard" },
            { type: "character", id: "mara", name: "Mara", at: "yard" },
            { type: "thing", id: "coin", name: "Coin", stock: { mara: 2 } },
          ],
          steps: [
            {
              call: "exercise",
              returns: {
                before: 3,
                after: 5,
                err: null,
                heldCount: 1,
                roll: 1,
                turn: 2,
              },
              then: {
                all: [
                  { "trust[mara]": 5 },
                  { has: { who: "player", thing: "coin", min: 1 } },
                ],
              },
            },
          ],
        },
      ],
      lang: "en",
    });
    expect(res.failures).toEqual([]);
  });

  it("rejects foreign secret names and texts in code/index.js during organize while allowing #refs and own secrets", async () => {
    const world = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: world
id: harbor
name: 雾港
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 码头 }
  - { type: character, id: mara, name: 玛拉, at: pier }
  - { type: thing, id: coin, name: 银币, stock: { player: 2, mara: 5 } }
  - { type: thing, id: secret-key, name: 暗库密钥, secret: true, stock: { mara: 1 }, text: "一把刻着旧船锚标记的锈铜钥匙。" }
`,
        ],
      ]),
    );
    const makeExtDraft = (code: string, extraItems: Json[] = []) => ({
      toolCalls: [
        {
          name: "draft",
          input: {
            package: {
              id: "harbor-guard",
              name: "雾港守卫",
              language: "zh-CN",
              kind: "extension",
              why: "扩展雾港",
              description: "限制多拿银币。",
            },
            items: [
              ...extraItems,
              {
                from: [1],
                because: "需要代码判断。",
                item: {
                  type: "runtime",
                  id: "guard",
                  at: "check",
                  on: "give",
                  function: "guard",
                },
              },
            ],
            code,
            examples: [
              {
                title: "正常拿一枚",
                steps: [
                  {
                    give: {
                      thing: "harbor#coin",
                      from: "harbor#mara",
                      to: "player",
                      count: 1,
                    },
                  },
                ],
              },
              {
                title: "一次拿太多被拒",
                steps: [
                  {
                    give: {
                      thing: "harbor#coin",
                      from: "harbor#mara",
                      to: "player",
                      count: 3,
                    },
                    refused: true,
                  },
                ],
              },
            ],
            done: true,
          },
        },
      ],
    });

    const retry = { toolCalls: [{ name: "draft", input: { done: true } }] };

    // Foreign secret name in extension code -> rejected.
    const leakedName = await organize({
      idea: "给雾港的扩展：限制拿银币。",
      plugins: [world],
      allowCode: true,
      loadCode: loadCodeInMem,
      model: scriptedModel([
        makeExtDraft(
          'export function guard({ after }) { if (after.some((t) => t.id === "coin" && t.count > 3)) return "拿到暗库密钥之前不能多拿银币"; }\n',
        ),
        retry,
        retry,
        retry,
      ]),
    });
    expect(leakedName.ok).toBe(false);
    if (!leakedName.ok) expect(leakedName.error).toContain("暗库密钥");

    // Foreign secret text copy in extension code -> rejected.
    const leakedText = await organize({
      idea: "给雾港的扩展：限制拿银币。",
      plugins: [world],
      allowCode: true,
      loadCode: loadCodeInMem,
      model: scriptedModel([
        makeExtDraft(
          'export function guard({ after }) { if (after.some((t) => t.id === "coin" && t.count > 3)) return "提示：一把刻着旧船锚标记的锈铜钥匙"; }\n',
        ),
        retry,
        retry,
        retry,
      ]),
    });
    expect(leakedText.ok).toBe(false);
    if (!leakedText.ok) expect(leakedText.error).toContain("code/index.js");

    // Unrelated `--with` world secret name in a general plugin's code -> rejected.
    const leakedPlugin = await organize({
      idea: "通用限重插件：最多拿三个。",
      plugins: [world],
      allowCode: true,
      loadCode: loadCodeInMem,
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                package: {
                  id: "cap",
                  name: "限数",
                  language: "zh-CN",
                  kind: "plugin",
                  why: "通用",
                  description: "限数。",
                },
                items: [
                  {
                    from: [1],
                    because: "需代码",
                    item: {
                      type: "runtime",
                      id: "guard",
                      at: "check",
                      on: "give",
                      function: "guard",
                    },
                  },
                ],
                code: 'export function guard({ after }) { if (after.length > 1) return "先找暗库密钥"; }\n',
                examples: [
                  {
                    title: "拿一个",
                    items: [
                      { type: "place", id: "a", name: "屋" },
                      { type: "thing", id: "x", name: "物", stock: { a: 1 } },
                    ],
                    steps: [{ give: { thing: "x", from: "a", to: "player" } }],
                  },
                  {
                    title: "拿两个被拒",
                    items: [
                      { type: "place", id: "a", name: "屋" },
                      {
                        type: "thing",
                        id: "x",
                        name: "物1",
                        stock: { player: 1 },
                      },
                      { type: "thing", id: "y", name: "物2", stock: { a: 1 } },
                    ],
                    steps: [
                      {
                        give: { thing: "y", from: "a", to: "player" },
                        refused: true,
                      },
                    ],
                  },
                ],
                done: true,
              },
            },
          ],
        },
        retry,
        retry,
        retry,
      ]),
    });
    expect(leakedPlugin.ok).toBe(false);
    if (!leakedPlugin.ok) expect(leakedPlugin.error).toContain("暗库密钥");

    // `#ref` to foreign secret + own secret name in code -> allowed.
    const allowed = await organize({
      idea: "给雾港的扩展：限制拿银币，内部记录血玉印。",
      plugins: [world],
      allowCode: true,
      loadCode: loadCodeInMem,
      model: scriptedModel([
        makeExtDraft(
          'export function guard({ who, after }) { const ref = "harbor#暗库密钥"; if (who === "player" && after.some((t) => t.id === "coin" && t.count > 3)) return "血玉印提示：" + (ref ? "太多了" : ""); }\n',
          [
            {
              from: [1],
              item: {
                type: "note",
                id: "jade",
                name: "血玉印",
                secret: true,
                text: "本包秘密。",
              },
            },
          ],
        ),
      ]),
    });
    expect(allowed.ok, allowed.ok ? "" : allowed.error).toBe(true);
  });

  it("example host calls empty settle before give, change, and call whenever settle is available", async () => {
    const tools = [
      { name: "settle", description: "", input: {} },
      { name: "give", description: "", input: {} },
      { name: "change", description: "", input: {} },
      { name: "look", description: "", input: {} },
    ];
    const req = (extraTools: typeof tools = []) => ({
      messages: [],
      tools: [...tools, ...extraTools],
      toolChoice: "auto" as const,
      signal: new AbortController().signal,
    });
    const host = createExampleHost();

    // give: empty settle first, then give, then Done.
    host.queue({ tool: "give", input: { gives: [], why: "example" } });
    const g1 = await host.model(req());
    expect(g1.toolCalls[0]).toMatchObject({
      name: "settle",
      input: { events: [], held: [] },
    });
    const g2 = await host.model(req());
    expect(g2.toolCalls[0]?.name).toBe("give");

    // change: empty settle first, then change.
    host.queue({ tool: "change", input: { changes: [] } });
    expect((await host.model(req())).toolCalls[0]?.name).toBe("settle");
    expect((await host.model(req())).toolCalls[0]?.name).toBe("change");

    // call runtime needing look: empty settle first, then look, then runtime.
    host.queue({ tool: "weigh", input: {}, lookRef: "bag#weigh" });
    expect((await host.model(req())).toolCalls[0]?.name).toBe("settle");
    expect((await host.model(req())).toolCalls[0]?.name).toBe("look");
    expect(
      (await host.model(req([{ name: "weigh", description: "", input: {} }])))
        .toolCalls[0]?.name,
    ).toBe("weigh");

    // event step itself IS settle -> goes straight to the queued settle without an empty settle first.
    host.queue({
      tool: "settle",
      input: { events: [{ event: "w#ev", happened: true }], held: [] },
    });
    const ev = await host.model(req());
    expect(ev.toolCalls[0]?.input).toEqual({
      events: [{ event: "w#ev", happened: true }],
      held: [],
    });

    // wait step (no queued tool) when the new engine requires a first-step tool call -> settles immediately.
    host.queue(null);
    const waitReq = await host.model({ ...req(), toolChoice: "required" });
    expect(waitReq.toolCalls[0]).toMatchObject({
      name: "settle",
      input: { events: [], held: [] },
    });
  });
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
