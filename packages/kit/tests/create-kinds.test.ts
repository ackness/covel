import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  RECORD_FILE,
  type Json,
} from "@covel/core";
import { scriptedModel } from "@covel/core/testing";
import { loadOfficialCodedPlugins } from "../src/authoring.js";
import { runCreate } from "../src/create.js";
import { runRules } from "../src/rules.js";

const createdDirs: string[] = [];
const makeTmp = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "covel-kit-kinds-"));
  createdDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of createdDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

const draft = (input: Record<string, Json>) => ({
  toolCalls: [{ name: "draft", input }],
});

describe("kit covel create: CLI, filesystem safety, official catalog, and power-cut kind change", () => {
  it("discovers coded official plugins dynamically from library/ and passes them into runCreate", async () => {
    const official = loadOfficialCodedPlugins();
    expect(official.map((p) => p.id)).toEqual(
      expect.arrayContaining([
        "covel/dice",
        "covel/light-bag",
        "covel/six-streak",
      ]),
    );
    for (const p of official) expect(p.description.length).toBeGreaterThan(0);

    const dir = makeTmp();
    writeFileSync(path.join(dir, IDEA_FILE), "通用掷骰插件。\n");
    const model = scriptedModel([
      draft({
        package: {
          id: "my-dice",
          name: "我的骰子",
          language: "zh-CN",
          kind: "plugin",
          why: "通用规则",
          description: "需要代码的骰子。",
        },
        items: [
          {
            from: [1],
            because: "需要掷骰。",
            item: {
              type: "runtime",
              id: "roll",
              description: "掷骰",
              function: "roll",
            },
          },
        ],
        done: true,
      }),
      draft({
        remove: ["roll"],
        items: [
          {
            from: [1],
            item: {
              type: "note",
              id: "hint",
              name: "说明",
              text: "可配合检定骰。",
            },
          },
        ],
        done: true,
      }),
    ]);
    const res = await runCreate({ dir, model });
    expect(res.exitCode, res.stderr).toBe(0);
    const feedback = model.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(feedback).toContain("covel/dice");
    expect(feedback).toContain("covel/light-bag");
  });

  it.each([
    [
      "extension without --with world",
      false,
      "在雾港里加一座灯塔。\n",
      {
        package: {
          id: "ext-light",
          name: "雾港灯塔",
          language: "zh-CN",
          kind: "extension",
          why: "你写了在雾港里",
          description: "给雾港加灯塔。",
        },
        items: [],
        done: true,
      },
      ["--with", "你写了在雾港里"],
    ],
    [
      "world with another --with world",
      true,
      "独立新世界：雪村开局。\n",
      {
        package: {
          id: "snow",
          name: "雪村",
          language: "zh-CN",
          kind: "world",
          why: "独立世界",
        },
        start: { item: "v", from: [1] },
        items: [{ from: [1], item: { type: "place", id: "v", name: "雪村" } }],
        done: true,
      },
      ["雾港", "--with"],
    ],
  ])(
    "stops on %s leaving folder untouched",
    async (_label, passWorld, ideaText, input, expected) => {
      const root = makeTmp();
      const worldDir = path.join(root, "w");
      mkdirSync(worldDir);
      writeFileSync(
        path.join(worldDir, GENERATED_PACKAGE_FILE),
        `kind: world\nid: w\nname: 雾港\nlanguage: zh-CN\nstart: p\nitems:\n  - { type: place, id: p, name: 码头 }\n`,
      );
      const dir = path.join(root, "target");
      mkdirSync(dir);
      writeFileSync(path.join(dir, IDEA_FILE), ideaText);

      const res = await runCreate({
        dir,
        withDirs: passWorld ? [worldDir] : undefined,
        model: scriptedModel([draft(input)]),
      });
      expect(res.exitCode).toBe(1);
      for (const token of expected) expect(res.stderr).toContain(token);
      expect(readdirSync(dir).filter((f) => !f.startsWith("."))).toEqual([
        IDEA_FILE,
      ]);
    },
  );

  it("writes a plugin, prints plugin play hint on confirm, and recovers cleanly from a power cut mid kind-change", async () => {
    const dir = makeTmp();
    writeFileSync(
      path.join(dir, IDEA_FILE),
      "通用悬赏：每条写要做的事和报酬，做成后发一次奖。\n",
    );
    const rPlug = await runCreate({
      dir,
      model: scriptedModel([
        draft({
          package: {
            id: "bounties",
            name: "悬赏",
            language: "zh-CN",
            kind: "plugin",
            why: "没有提到具体世界",
            description: "通用悬赏表。",
          },
          items: [
            {
              from: [1],
              because: "现有插件没有单事单价的悬赏表。",
              item: {
                type: "type",
                id: "bounty",
                name: "悬赏",
                text: "每条写要做的事和报酬。",
                fields: { deed: "event", pay: "effect" },
              },
            },
            {
              from: [1],
              item: {
                type: "rule",
                id: "paid",
                text: "每个悬赏的事做成后，给出它的报酬，只一次。",
              },
            },
          ],
          examples: [
            {
              title: "完成悬赏拿到铜币",
              items: [
                { type: "place", id: "yard", name: "院子" },
                { type: "character", id: "mara", name: "玛拉", at: "yard" },
                {
                  type: "thing",
                  id: "coin",
                  name: "铜币",
                  by: "owner",
                  stock: { mara: 5 },
                },
                {
                  type: "bounty",
                  id: "rats",
                  name: "清老鼠",
                  deed: "玩家清掉地窖的老鼠",
                  pay: {
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 2,
                        },
                      },
                    ],
                  },
                },
              ],
              steps: [
                {
                  event: "rats.deed.1",
                  // oxlint-disable-next-line unicorn/no-thenable -- ExampleStep schema field is named "then".
                  then: { has: { who: "player", thing: "coin", min: 2 } },
                },
              ],
            },
            {
              title: "没做事拿不到报酬",
              items: [
                { type: "place", id: "yard", name: "院子" },
                { type: "character", id: "mara", name: "玛拉", at: "yard" },
                {
                  type: "thing",
                  id: "coin",
                  name: "铜币",
                  by: "owner",
                  stock: { mara: 5 },
                },
                {
                  type: "bounty",
                  id: "rats",
                  name: "清老鼠",
                  deed: "玩家清掉地窖的老鼠",
                  pay: {
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 2,
                        },
                      },
                    ],
                  },
                },
              ],
              steps: [
                {
                  wait: 1,
                  // oxlint-disable-next-line unicorn/no-thenable -- ExampleStep schema field is named "then".
                  then: {
                    not: { has: { who: "player", thing: "coin", min: 1 } },
                  },
                },
              ],
            },
          ],
          done: true,
        }),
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
                        id: "paid",
                        name: "发放悬赏",
                        each: "bounty",
                        event: "deed",
                        do: [{ apply: "pay" }],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ]),
    });
    expect(rPlug.exitCode, rPlug.stderr).toBe(0);
    expect(rPlug.stdout.split("\n")[0]).toBe(
      "这会是通用插件，因为没有提到具体世界。",
    );
    expect(existsSync(path.join(dir, "code"))).toBe(false);

    const rConf = await runRules({ dir, confirm: "all" });
    expect(rConf.exitCode, rConf.stderr).toBe(0);
    expect(rConf.stdout).toContain("covel play <世界> --with");

    // Reclassify plugin -> world, simulate power cut right before swapping package.yaml, then recover without --overwrite.
    writeFileSync(path.join(dir, IDEA_FILE), "现在改成独立世界：池塘开局。\n");
    const cutRun = await runCreate({
      dir,
      model: scriptedModel([
        draft({
          package: {
            id: "bounties",
            name: "悬赏镇",
            language: "zh-CN",
            kind: "world",
            why: "改成了独立世界",
          },
          start: { item: "pond", from: [1] },
          items: [
            { from: [1], item: { type: "place", id: "pond", name: "池塘" } },
          ],
          done: true,
        }),
      ]),
      fsHooks: {
        beforeSwap: (p) => {
          if (p.endsWith(GENERATED_PACKAGE_FILE)) throw new Error("power cut");
        },
      },
    });
    expect(cutRun.exitCode).toBe(1);
    expect(
      readFileSync(path.join(dir, GENERATED_PACKAGE_FILE), "utf8"),
    ).toContain("kind: plugin");
    expect(readFileSync(path.join(dir, RECORD_FILE), "utf8")).toContain("was:");

    const recovered = await runCreate({ dir, model: scriptedModel([]) });
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    expect(
      readFileSync(path.join(dir, GENERATED_PACKAGE_FILE), "utf8"),
    ).toContain("kind: world");
    expect(recovered.stdout.split("\n")[0]).toBe(
      "这会是世界，因为改成了独立世界。",
    );
  });
});
