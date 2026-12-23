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
import { checkPackages } from "../src/check.js";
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
    expect(refused.stderr).toContain(GENERATED_PACKAGE_FILE);
    expect(refused.stderr).not.toContain(RECORD_FILE);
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

  it("keeps was when --overwrite stops at a blocking question on a coded package", async () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);

    const created = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([draft(bagDraft(1000))]),
    });
    expect(created.exitCode, created.stderr).toBe(0);

    // --overwrite with a blocking question leaves the old package + code/index.js on disk.
    const nextIdea = "通用背包插件：改用轻装规则，等确定负重上限后再写。\n";
    writeFileSync(path.join(dir, IDEA_FILE), nextIdea);
    const blocked = await runCreate({
      dir,
      allowCode: true,
      overwrite: true,
      model: scriptedModel([
        draft({
          package: {
            id: "bag",
            name: "轻装背包",
            language: "zh-CN",
            kind: "plugin",
            why: "没有提到具体世界",
            description: "新版轻装插件。",
          },
          examples: [],
          items: [
            {
              from: [1],
              item: {
                type: "note",
                id: "light-note",
                name: "轻装说明",
                text: "轻装上阵。",
              },
            },
          ],
          questions: [
            {
              question: "新的重量上限是多少？",
              why: "文档没写具体上限。",
              suggest: "500 克",
              blocking: true,
            },
          ],
          done: true,
        }),
      ]),
    });
    expect(blocked.exitCode, blocked.stderr).toBe(0);
    expect(readFileSync(path.join(dir, RECORD_FILE), "utf8")).toContain("was:");

    // Answering the blocking question and organizing without --overwrite must not treat the old disk package as hand edits.
    writeFileSync(
      path.join(dir, IDEA_FILE),
      `${nextIdea}\n## 已确认的补充\n\n- 问：新的重量上限是多少？ 答：500 克\n`,
    );
    const resumed = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([
        draft({
          package: {
            id: "bag",
            name: "轻装背包",
            language: "zh-CN",
            kind: "plugin",
            why: "没有提到具体世界",
            description: "最多背 500 克的轻装插件。",
          },
          items: [
            {
              from: [1, 3],
              item: {
                type: "note",
                id: "light-note",
                name: "轻装说明",
                text: "最多背 500 克。",
              },
            },
          ],
          done: true,
        }),
      ]),
    });
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect(resumed.stdout).not.toContain("[手改过]");
    expect(resumed.stdout).not.toContain("[手写]");
    expect(resumed.stdout).not.toContain("冲突");
    expect(existsSync(path.join(dir, CODE_FILE))).toBe(false);
  });

  it("deletes old code/index.js when --overwrite produces a package without code", async () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);

    const created = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([draft(bagDraft(1000))]),
    });
    expect(created.exitCode, created.stderr).toBe(0);
    expect(existsSync(path.join(dir, CODE_FILE))).toBe(true);

    writeFileSync(path.join(dir, IDEA_FILE), "纯文字世界：院子开局。\n");
    const noCode = await runCreate({
      dir,
      allowCode: true,
      overwrite: true,
      model: scriptedModel([
        draft({
          package: {
            id: "bag",
            name: "小院",
            language: "zh-CN",
            kind: "world",
            why: "写了独立开局地点",
          },
          start: { item: "yard", from: [1] },
          items: [
            {
              from: [1],
              item: { type: "place", id: "yard", name: "院子" },
            },
          ],
          done: true,
        }),
      ]),
    });
    expect(noCode.exitCode, noCode.stderr).toBe(0);
    expect(existsSync(path.join(dir, CODE_FILE))).toBe(false);
  });

  it("refuses re-organizing a coded package without --allow-code (0 model calls, no writes), while view, choices, and unchanged doc still work", async () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);

    const created = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([
        draft({
          ...bagDraft(1000),
          questions: [
            {
              question: "金币算不算重量？",
              why: "文档没说。",
              suggest: "金币不计重量。",
            },
          ],
        }),
      ]),
    });
    expect(created.exitCode, created.stderr).toBe(0);

    // Unchanged doc with --model and no --allow-code skips the model cleanly as before.
    const unchanged = await runCreate({
      dir,
      modelSlot: "main",
      model: scriptedModel([]),
    });
    expect(unchanged.exitCode, unchanged.stderr).toBe(0);
    expect(unchanged.requests).toBe(0);

    // Answering + --model without --allow-code refuses without modifying idea.md or calling the model.
    const snapBeforeAnswer = Object.fromEntries(
      [IDEA_FILE, RECORD_FILE, GENERATED_PACKAGE_FILE, CODE_FILE].map((f) => [
        f,
        readFileSync(path.join(dir, f), "utf8"),
      ]),
    );
    const ansWithModel = await runCreate({
      dir,
      modelSlot: "main",
      answer: ["1=金币不计重量。"],
      model: scriptedModel([draft({ done: true })]),
    });
    expect(ansWithModel.exitCode).toBe(1);
    expect(ansWithModel.requests).toBe(0);
    expect(ansWithModel.stderr).toContain("--allow-code");
    expect(ansWithModel.stderr).toContain("--model main");
    expect(
      Object.fromEntries(
        [IDEA_FILE, RECORD_FILE, GENERATED_PACKAGE_FILE, CODE_FILE].map((f) => [
          f,
          readFileSync(path.join(dir, f), "utf8"),
        ]),
      ),
    ).toEqual(snapBeforeAnswer);

    // Answering WITHOUT --model still works without --allow-code.
    const ansOnly = await runCreate({ dir, answer: ["1=金币不计重量。"] });
    expect(ansOnly.exitCode, ansOnly.stderr).toBe(0);
    expect(readFileSync(path.join(dir, IDEA_FILE), "utf8")).toContain(
      "金币不计重量。",
    );

    // Re-organizing the changed doc without --allow-code makes 0 model calls and writes nothing.
    const snapAfterAnswer = Object.fromEntries(
      [IDEA_FILE, RECORD_FILE, GENERATED_PACKAGE_FILE, CODE_FILE].map((f) => [
        f,
        readFileSync(path.join(dir, f), "utf8"),
      ]),
    );
    const blocked = await runCreate({
      dir,
      modelSlot: "main",
      model: scriptedModel([draft({ done: true })]),
    });
    expect(blocked.exitCode).toBe(1);
    expect(blocked.requests).toBe(0);
    expect(blocked.stderr).toContain("covel create");
    expect(blocked.stderr).toContain("--allow-code");
    expect(blocked.stderr).toContain("--model main");
    expect(
      Object.fromEntries(
        [IDEA_FILE, RECORD_FILE, GENERATED_PACKAGE_FILE, CODE_FILE].map((f) => [
          f,
          readFileSync(path.join(dir, f), "utf8"),
        ]),
      ),
    ).toEqual(snapAfterAnswer);

    // Also blocks when only code/index.js exists on disk (no record) with --overwrite and no --allow-code (English).
    const orphanDir = makeDir();
    writeFileSync(path.join(orphanDir, IDEA_FILE), "A tiny yard.\n");
    mkdirSync(path.join(orphanDir, "code"), { recursive: true });
    writeFileSync(
      path.join(orphanDir, CODE_FILE),
      "export function f() { return {}; }\n",
    );
    const orphanBlocked = await runCreate({
      dir: orphanDir,
      overwrite: true,
      modelSlot: "fast",
      model: scriptedModel([draft({ done: true })]),
    });
    expect(orphanBlocked.exitCode).toBe(1);
    expect(orphanBlocked.requests).toBe(0);
    expect(orphanBlocked.stderr).toContain("--allow-code");
    expect(orphanBlocked.stderr).toContain("--overwrite");
    expect(orphanBlocked.stderr).toContain("This package contains code");
  });

  it("deletes old code/index.js and drops record.code when a coded plugin removes all function runtimes, and conflicts if hand-edited", async () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);

    const created = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([draft(bagDraft(1000))]),
    });
    expect(created.exitCode, created.stderr).toBe(0);
    expect(existsSync(path.join(dir, CODE_FILE))).toBe(true);

    // Cleanly drop all function runtimes while staying kind: "plugin".
    writeFileSync(
      path.join(dir, IDEA_FILE),
      "通用轻装插件：只写一条提醒，不需要计算重量。\n",
    );
    const plainDraft = draft({
      package: {
        id: "bag",
        name: "轻装提醒",
        language: "zh-CN",
        kind: "plugin",
        why: "通用插件",
        description: "纯文字提醒。",
      },
      items: [
        {
          from: [1],
          item: {
            type: "note",
            id: "light",
            name: "轻装",
            text: "轻装上阵。",
          },
        },
      ],
      examples: [],
      done: true,
    });
    const toPlain = await runCreate({
      dir,
      allowCode: true,
      model: scriptedModel([plainDraft]),
    });
    expect(toPlain.exitCode, toPlain.stderr).toBe(0);
    expect(existsSync(path.join(dir, CODE_FILE))).toBe(false);
    expect(readFileSync(path.join(dir, RECORD_FILE), "utf8")).not.toContain(
      "\ncode:",
    );
    expect(toPlain.stdout).not.toContain("含代码");

    // When code/index.js was hand-edited first, removing function runtimes reports a code conflict instead of overwriting.
    const conflictDir = makeDir();
    writeFileSync(path.join(conflictDir, IDEA_FILE), BAG_IDEA);
    await runCreate({
      dir: conflictDir,
      allowCode: true,
      model: scriptedModel([draft(bagDraft(1000))]),
    });
    const handEdited = bagCode(900);
    writeFileSync(path.join(conflictDir, CODE_FILE), handEdited);
    writeFileSync(
      path.join(conflictDir, IDEA_FILE),
      "通用轻装插件：只写一条提醒，不需要计算重量。\n",
    );
    const clash = await runCreate({
      dir: conflictDir,
      allowCode: true,
      model: scriptedModel([plainDraft]),
    });
    expect(clash.exitCode, clash.stderr).toBe(0);
    expect(readFileSync(path.join(conflictDir, CODE_FILE), "utf8")).toBe(
      handEdited,
    );
    expect(clash.stdout).toContain("code/index.js");
    expect(clash.stdout).toContain("冲突");

    // Resolving with --drop 1 (without --model or --allow-code) deletes code/index.js.
    const dropped = await runCreate({ dir: conflictDir, drop: ["1"] });
    expect(dropped.exitCode, dropped.stderr).toBe(0);
    expect(existsSync(path.join(conflictDir, CODE_FILE))).toBe(false);
  });

  it.each<{
    readonly label: string;
    readonly setup: (dir: string) => void;
    readonly overwrite?: boolean;
    readonly needsKeep?: boolean;
  }>([
    {
      label: "hand-edited doc function runtime kept via --keep",
      setup: (dir) => {
        const pkgPath = path.join(dir, GENERATED_PACKAGE_FILE);
        writeFileSync(
          pkgPath,
          readFileSync(pkgPath, "utf8").replace(
            "返回玩家负重。",
            "手改后的负重说明。",
          ),
        );
      },
      needsKeep: true,
    },
    {
      label: "hand-added at:check runtime in package.yaml",
      setup: (dir) => {
        const codePath = path.join(dir, CODE_FILE);
        writeFileSync(
          codePath,
          `${readFileSync(codePath, "utf8")}export function handCheck({ after }) { if (after.length > 5) return "太多"; }\n`,
        );
        const pkgPath = path.join(dir, GENERATED_PACKAGE_FILE);
        writeFileSync(
          pkgPath,
          `${readFileSync(pkgPath, "utf8")}  - type: runtime\n    id: hand-check\n    description: 手写检查。\n    at: check\n    on: give\n    function: handCheck\n`,
        );
      },
    },
    {
      label: "at:check runtime in extra.yaml even with --overwrite",
      setup: (dir) => {
        const codePath = path.join(dir, CODE_FILE);
        writeFileSync(
          codePath,
          `${readFileSync(codePath, "utf8")}export function extraCheck({ after }) { if (after.length > 5) return "太多"; }\n`,
        );
        writeFileSync(
          path.join(dir, "extra.yaml"),
          "items:\n  - type: runtime\n    id: extra-check\n    description: 额外文件检查。\n    at: check\n    on: give\n    function: extraCheck\n",
        );
      },
      overwrite: true,
    },
    {
      label: "hand-added non-check function runtime in package.yaml",
      setup: (dir) => {
        const pkgPath = path.join(dir, GENERATED_PACKAGE_FILE);
        writeFileSync(
          pkgPath,
          `${readFileSync(pkgPath, "utf8")}  - type: runtime\n    id: hand-weigh\n    description: 手写称重。\n    read: [thing]\n    function: weigh\n`,
        );
      },
    },
  ])(
    "keeps code/index.js while a function runtime remains ($label), stays conflict-free on next organize, and deletes code after --drop",
    async ({ setup, overwrite, needsKeep }) => {
      const plainIdea = "通用轻装插件：只写一条提醒，不需要计算重量。\n";
      const plainDraft = (extraItems: Json[] = []): Record<string, Json> => ({
        package: {
          id: "bag",
          name: "轻装提醒",
          language: "zh-CN",
          kind: "plugin",
          why: "通用插件",
          description: "纯文字提醒。",
        },
        items: [
          {
            from: [1],
            item: {
              type: "note",
              id: "light",
              name: "轻装",
              text: "轻装上阵。",
            },
          },
          ...extraItems,
        ],
        examples: [],
        done: true,
      });

      const dir = makeDir();
      writeFileSync(path.join(dir, IDEA_FILE), BAG_IDEA);
      const created = await runCreate({
        dir,
        allowCode: true,
        model: scriptedModel([draft(bagDraft(1000))]),
      });
      expect(created.exitCode, created.stderr).toBe(0);

      setup(dir);
      const savedCode = readFileSync(path.join(dir, CODE_FILE), "utf8");
      writeFileSync(path.join(dir, IDEA_FILE), plainIdea);

      const first = await runCreate({
        dir,
        allowCode: true,
        overwrite,
        model: scriptedModel([draft(plainDraft())]),
      });
      expect(first.exitCode, first.stderr).toBe(0);

      if (needsKeep) {
        expect(first.stdout).toContain("冲突");
        const kept = await runCreate({ dir, keep: ["1"] });
        expect(kept.exitCode, kept.stderr).toBe(0);
      } else if (first.stdout.includes("冲突")) {
        // When code/index.js itself was also hand-edited alongside a hand-added runtime, keeping it succeeds too.
        const kept = await runCreate({ dir, keep: ["1"] });
        expect(kept.exitCode, kept.stderr).toBe(0);
      }
      expect(existsSync(path.join(dir, CODE_FILE))).toBe(true);
      expect(readFileSync(path.join(dir, CODE_FILE), "utf8")).toBe(savedCode);

      // Re-organizing again after keeping the code must not report new conflicts or delete code/index.js.
      writeFileSync(
        path.join(dir, IDEA_FILE),
        `${plainIdea}\n再加一条普通提示。\n`,
      );
      const next = await runCreate({
        dir,
        allowCode: true,
        model: scriptedModel([
          draft(
            plainDraft([
              {
                from: [2],
                item: {
                  type: "note",
                  id: "tip",
                  name: "提示",
                  text: "再加一条普通提示。",
                },
              },
            ]),
          ),
        ]),
      });
      expect(next.exitCode, next.stderr).toBe(0);
      expect(next.stdout).not.toContain("冲突");
      expect(readFileSync(path.join(dir, CODE_FILE), "utf8")).toBe(savedCode);

      if (needsKeep) {
        // Dropping the hand-edited runtime leaves no function runtimes, so code/index.js must be deleted.
        const dropDir = makeDir();
        writeFileSync(path.join(dropDir, IDEA_FILE), BAG_IDEA);
        await runCreate({
          dir: dropDir,
          allowCode: true,
          model: scriptedModel([draft(bagDraft(1000))]),
        });
        setup(dropDir);
        writeFileSync(path.join(dropDir, IDEA_FILE), plainIdea);
        const clash = await runCreate({
          dir: dropDir,
          allowCode: true,
          model: scriptedModel([draft(plainDraft())]),
        });
        expect(clash.exitCode, clash.stderr).toBe(0);
        expect(clash.stdout).toContain("冲突");
        const dropped = await runCreate({ dir: dropDir, drop: ["1"] });
        expect(dropped.exitCode, dropped.stderr).toBe(0);
        expect(existsSync(path.join(dropDir, CODE_FILE))).toBe(false);
      }
    },
  );

  it("reports foreign secret leaks in code/index.js as notices in covel check while ignoring #refs and own secrets", () => {
    const worldDir = makeDir();
    writeFileSync(
      path.join(worldDir, GENERATED_PACKAGE_FILE),
      `kind: world
id: harbor
name: 雾港
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 码头 }
  - { type: thing, id: secret-key, name: 暗库密钥, secret: true }
`,
    );
    const extDir = makeDir();
    writeFileSync(
      path.join(extDir, GENERATED_PACKAGE_FILE),
      `kind: plugin
id: ext
name: 扩展
description: 检视。
language: zh-CN
needs: [harbor]
items:
  - { type: note, id: own-sec, name: 血玉印, secret: true, text: 自己的秘密。 }
  - { type: runtime, id: peek, description: 检视。, function: peek }
`,
    );
    mkdirSync(path.join(extDir, "code"), { recursive: true });
    writeFileSync(
      path.join(extDir, CODE_FILE),
      `export function peek() {
  const ref = "harbor#暗库密钥";
  return { notice: "血玉印与暗库密钥都在这里", ref };
}
`,
    );
    const res = checkPackages([extDir], [worldDir]);
    expect(res.exitCode).toBe(0);
    const notices = res.problems.filter((p) => p.level === "notice");
    expect(
      notices.some(
        (p) => p.file === CODE_FILE && p.message.includes("暗库密钥"),
      ),
    ).toBe(true);
    expect(
      notices.some((p) => p.file === CODE_FILE && p.message.includes("血玉印")),
    ).toBe(false);

    // Only `#ref` + own secret -> no code/index.js notice.
    writeFileSync(
      path.join(extDir, CODE_FILE),
      `export function peek() {
  return { ref: "harbor#暗库密钥", own: "血玉印" };
}
`,
    );
    const clean = checkPackages([extDir], [worldDir]);
    expect(
      clean.problems.filter(
        (p) => p.file === CODE_FILE && p.level === "notice",
      ),
    ).toEqual([]);
  });
});
