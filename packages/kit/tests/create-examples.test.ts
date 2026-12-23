/* oxlint-disable unicorn/no-thenable -- ExampleStep schema field is named "then". */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODE_FILE,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  RECORD_FILE,
  type Json,
} from "@covel/core";
import { scriptedModel } from "@covel/core/testing";
import { runCli } from "../src/cli.js";
import { runCreate } from "../src/index.js";

const tmpDirs: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "covel-kit-examples-"));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const draft = (input: Record<string, Json>) => ({
  toolCalls: [{ name: "draft", input }],
});

const BAG_IDEA =
  "通用背包插件：最多背 1000 克，超重时拒绝并说明重量；玩家可询问当前负重。\n";

const bagCode = (
  limit: number,
) => `const grams = (held) => held.reduce((s, t) => s + t.count * (t.weight ?? 0), 0);
export function limit({ before, after }) {
  if (grams(after) > ${limit} && grams(before) <= ${limit}) return \`最多 ${limit} 克，现在会有 \${grams(after)} 克。\`;
}
export function weigh(_input, ctx) {
  return { grams: grams(ctx.held("player")) };
}
`;

const bagDraft = (limit: number): Record<string, Json> => ({
  package: {
    id: "bag",
    name: "背包",
    language: "zh-CN",
    kind: "plugin",
    why: "没有提到具体世界",
    description: "限制随身负重。",
  },
  items: [
    {
      from: [1],
      because: "累加重量需要算术计算。",
      item: {
        type: "runtime",
        id: "limit",
        description: "超重时拒绝物品易手。",
        at: "check",
        on: "give",
        function: "limit",
      },
    },
    {
      from: [1],
      because: "求和返回当前克数。",
      item: {
        type: "runtime",
        id: "weigh",
        description: "返回玩家负重。",
        read: ["thing"],
        function: "weigh",
      },
    },
  ],
  code: bagCode(limit),
  examples: [
    {
      title: "刚好背满",
      items: [
        { type: "place", id: "shed", name: "棚屋" },
        {
          type: "thing",
          id: "brick",
          name: "砖块",
          weight: 975,
          stock: { player: 1 },
        },
        {
          type: "thing",
          id: "lamp",
          name: "提灯",
          weight: 25,
          stock: { shed: 1 },
        },
      ],
      steps: [
        {
          give: { thing: "lamp", from: "shed", to: "player" },
          then: { has: { who: "player", thing: "lamp", min: 1 } },
        },
        { call: "weigh", returns: { grams: 1000 } },
      ],
    },
    {
      title: "超重 1 克被拒",
      items: [
        { type: "place", id: "shed", name: "棚屋" },
        {
          type: "thing",
          id: "brick",
          name: "砖块",
          weight: 975,
          stock: { player: 1 },
        },
        {
          type: "thing",
          id: "lamp",
          name: "提灯",
          weight: 26,
          stock: { shed: 1 },
        },
      ],
      steps: [
        {
          give: { thing: "lamp", from: "shed", to: "player" },
          refused: true,
          then: { not: { has: { who: "player", thing: "lamp", min: 1 } } },
        },
      ],
    },
  ],
  done: true,
});

describe("kit covel create: --allow-code, code/index.js conflicts, and crash recovery", () => {
  it("documents --allow-code and its no-sandbox consequence in CLI help", async () => {
    const res = await runCli(["create", "--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("[--allow-code]");
    expect(res.stdout).toMatch(/without a sandbox/i);
  });

  it("refuses to run code/index.js on read-only checklist without --allow-code, and resolves code conflicts via --keep / --drop", async () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);

    const created = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([draft(bagDraft(1000))]),
    });
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.stdout).toContain("（含代码）");
    expect(created.stdout).toContain("没有沙箱");
    expect(created.stdout).toContain("--allow-code");
    expect(created.stdout).toContain("最多 1000 克，现在会有 1001 克。");

    // Put a side-effect sentinel in code/index.js and view WITHOUT --allow-code: code must NOT run.
    const sentinelFile = path.join(dir, "ran.txt");
    const handEdited = `globalThis.__COVEL_TEST_RAN = true;\n${bagCode(900)}`;
    writeFileSync(path.join(dir, CODE_FILE), handEdited);
    const viewedWithoutFlag = await runCreate({ dir });
    expect(viewedWithoutFlag.exitCode, viewedWithoutFlag.stderr).toBe(0);
    expect(
      (globalThis as Record<string, unknown>).__COVEL_TEST_RAN,
    ).toBeUndefined();
    expect(existsSync(sentinelFile)).toBe(false);
    expect(viewedWithoutFlag.stdout).toContain("code/index.js [手改过]");
    expect(viewedWithoutFlag.stdout).toContain("加上 --allow-code");

    // Now change idea.md AND update doc code to 1200 -> 3-way conflict on code/index.js.
    writeFileSync(
      path.join(dir, IDEA_FILE),
      `${BAG_IDEA}\n上限改成 1200 克。\n`,
    );
    const nextDraft = bagDraft(1200);
    (nextDraft.items as Record<string, Json>[])[0] = {
      ...(nextDraft.items as Record<string, Json>[])[0]!,
      from: [1, 2],
    };
    (nextDraft.examples as Record<string, Json>[])[0] = {
      title: "刚好背满",
      items: [
        { type: "place", id: "shed", name: "棚屋" },
        {
          type: "thing",
          id: "brick",
          name: "砖块",
          weight: 975,
          stock: { player: 1 },
        },
        {
          type: "thing",
          id: "lamp",
          name: "提灯",
          weight: 225,
          stock: { shed: 1 },
        },
      ],
      steps: [
        {
          give: { thing: "lamp", from: "shed", to: "player" },
          then: { has: { who: "player", thing: "lamp", min: 1 } },
        },
        { call: "weigh", returns: { grams: 1200 } },
      ],
    };
    (nextDraft.examples as Record<string, Json>[])[1] = {
      title: "超重 1 克被拒",
      items: [
        { type: "place", id: "shed", name: "棚屋" },
        {
          type: "thing",
          id: "brick",
          name: "砖块",
          weight: 975,
          stock: { player: 1 },
        },
        {
          type: "thing",
          id: "lamp",
          name: "提灯",
          weight: 226,
          stock: { shed: 1 },
        },
      ],
      steps: [
        {
          give: { thing: "lamp", from: "shed", to: "player" },
          refused: true,
          then: { not: { has: { who: "player", thing: "lamp", min: 1 } } },
        },
      ],
    };
    const conflictRun = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([draft(nextDraft)]),
    });
    expect(conflictRun.exitCode, conflictRun.stderr).toBe(0);
    expect(readFileSync(path.join(dir, CODE_FILE), "utf8")).toBe(handEdited);
    expect(conflictRun.stdout).toContain("code/index.js 在包里手改过");
    expect(conflictRun.stdout).toContain("与预期不符");

    // Resolve with --drop 1 (no --model needed): overwrites code/index.js with the 1200g doc version.
    const dropped = await runCreate({ dir, allowCode: true, drop: ["1"] });
    expect(dropped.exitCode, dropped.stderr).toBe(0);
    expect(readFileSync(path.join(dir, CODE_FILE), "utf8")).toBe(bagCode(1200));
    expect(dropped.stdout).toContain("最多 1200 克，现在会有 1201 克。");
  });

  it("recovers cleanly when power cuts right after writing package.yaml and before writing code/index.js", async () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);

    const cut = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([draft(bagDraft(1000))]),
      fsHooks: {
        beforeSwap: (file) => {
          if (file.endsWith(CODE_FILE))
            throw new Error("power cut before code");
        },
      },
    });
    expect(cut.exitCode).toBe(1);
    expect(existsSync(path.join(dir, GENERATED_PACKAGE_FILE))).toBe(true);
    expect(existsSync(path.join(dir, CODE_FILE))).toBe(false);
    expect(readFileSync(path.join(dir, RECORD_FILE), "utf8")).toContain("was:");

    // Recovery uses 0 model calls and finishes writing code/index.js.
    const recovered = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([]),
    });
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    expect(recovered.requests).toBe(0);
    expect(readFileSync(path.join(dir, CODE_FILE), "utf8")).toBe(bagCode(1000));
    expect(readFileSync(path.join(dir, RECORD_FILE), "utf8")).not.toContain(
      "was:",
    );
  });

  it("refuses untracked pre-existing code/index.js without --overwrite", async () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);
    mkdirSync(path.join(dir, "code"), { recursive: true });
    writeFileSync(path.join(dir, CODE_FILE), "export function x() {}\n");

    const res = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([]),
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain(CODE_FILE);
    expect(res.stderr).toContain("--overwrite");
  });

  it("refuses overwriting hand-edited code/index.js when package.yaml was deleted, unless --overwrite", async () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);

    const created = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([draft(bagDraft(1000))]),
    });
    expect(created.exitCode, created.stderr).toBe(0);

    const handEdited = bagCode(900);
    writeFileSync(path.join(dir, CODE_FILE), handEdited);
    rmSync(path.join(dir, GENERATED_PACKAGE_FILE));

    const refused = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([]),
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(CODE_FILE);
    expect(refused.stderr).toContain("--overwrite");
    expect(readFileSync(path.join(dir, CODE_FILE), "utf8")).toBe(handEdited);

    const overwritten = await runCreate({
      dir,
      allowCode: true,
      overwrite: true,
      model: scriptedModel([]),
    });
    expect(overwritten.exitCode, overwritten.stderr).toBe(0);
    expect(readFileSync(path.join(dir, CODE_FILE), "utf8")).toBe(bagCode(1000));
  });
});
