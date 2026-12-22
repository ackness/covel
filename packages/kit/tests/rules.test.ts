import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCK_FILE } from "@covel/core";
import { scriptedModel, silentJudge } from "@covel/core/testing";
import { checkPackages } from "../src/check.js";
import { runCli } from "../src/cli.js";
import { runPlay, type PlayIO } from "../src/play.js";
import { runRules } from "../src/rules.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "covel-rules-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeWorld(dir: string, extra: Record<string, string> = {}): string {
  mkdirSync(dir, { recursive: true });
  const defaults: Record<string, string> = {
    "package.yaml": [
      "kind: world",
      "id: mist-harbor",
      "name: 雾港",
      "language: zh-CN",
      "start: pier",
    ].join("\n"),
    "places.yaml": "type: place\nitems:\n  - { id: pier, name: 码头 }\n",
    "characters.yaml":
      "type: character\nitems:\n  - { id: mara, name: 玛拉, at: pier }\n",
    "things.yaml": [
      "type: thing",
      "items:",
      "  - { id: lamp, name: 航标灯, stock: { player: 1 }, by: owner }",
      "  - { id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }",
    ].join("\n"),
    "states.yaml": [
      "type: state",
      "items:",
      "  - { id: tide, name: 潮水, value: 落, options: [落, 涨] }",
      "  - { id: sky, name: 天色, value: 晴, options: [晴, 雾] }",
      "  - { id: harbor-open, name: 航道开放, value: true }",
    ].join("\n"),
    "rules.md": [
      "---",
      "type: rule",
      "---",
      "",
      "- 玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。",
      "- 船票丢了就不能上船。",
      "- 雾大时不能开船。",
    ].join("\n"),
    ...extra,
  };
  for (const [rel, content] of Object.entries(defaults)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
  return dir;
}

function makeBufferIO(): { io: PlayIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      interactive: false,
      write: (text) => out.push(text),
      error: (text) => err.push(text),
    },
  };
}

describe("covel rules & covel check integration", () => {
  it("lists rules offline, translates atomically, checks before --confirm, puts newly confirmed first, and shows check notices", async () => {
    const dir = writeWorld(path.join(makeTempDir(), "harbor"));
    const beforeFiles = readdirSync(dir).sort();

    // 1. Offline listing via CLI does not write any files.
    const list1 = await runCli(["rules", dir]);
    expect(list1.exitCode).toBe(0);
    expect(list1.stdout).toContain("1. [未翻译] 玩家把航标灯还给玛拉时");
    expect(list1.stdout).toContain("2. [未翻译] 船票丢了就不能上船。");
    expect(list1.stdout).toContain("3. [未翻译] 雾大时不能开船。");
    expect(readdirSync(dir).sort()).toEqual(beforeFiles);

    // covel check emits notices pointing to each untranslated rule line with next-step hint.
    const check1 = checkPackages([dir]);
    expect(check1.exitCode).toBe(0);
    expect(check1.output).toContain(
      `${dir}/rules.md:5 rule is not translated yet`,
    );
    expect(check1.output).toContain(`covel rules ${dir} --model <slot>`);

    // Cannot combine --confirm with --model.
    const bothFlags = await runCli([
      "rules",
      dir,
      "--model",
      "story",
      "--confirm",
      "all",
    ]);
    expect(bothFlags.exitCode).toBe(1);
    expect(bothFlags.stderr).toContain("--confirm");
    expect(existsSync(path.join(dir, LOCK_FILE))).toBe(false);

    // 2. Translate with scripted model: writes ONLY covel.lock.yaml, reports request count & how to confirm.
    const model = scriptedModel([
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
                      id: "exchange",
                      event: "玩家把航标灯还给玛拉",
                      repeat: "once",
                      do: [
                        { give: { thing: "lamp", from: "player", to: "mara" } },
                        { give: { thing: "key", from: "mara", to: "player" } },
                      ],
                    },
                  ],
                },
                {
                  rule: 2,
                  missing: "没有叫“船票”的物品。",
                },
                {
                  rule: 3,
                  items: [
                    {
                      type: "trigger",
                      id: "fog-ban",
                      when: { sky: "雾" },
                      forbid: "开船出港",
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);

    const tr = await runRules({ dir, model });
    model.assertDone();
    expect(tr.exitCode).toBe(0);
    expect(tr.requests).toBe(1);
    expect(tr.stdout).toContain("1. [待确认] 玩家把航标灯还给玛拉时");
    expect(tr.stdout).toContain("当：玩家把航标灯还给玛拉（只一次）");
    expect(tr.stdout).toContain("玩家 → 玛拉  航标灯 ×1");
    expect(tr.stdout).toContain("玛拉 → 玩家  铜钥匙 ×1");
    expect(tr.stdout).toContain("2. [缺东西] 船票丢了就不能上船。");
    expect(tr.stdout).toContain("缺少：没有叫“船票”的物品。");
    expect(tr.stdout).toContain("3. [待确认] 雾大时不能开船。");
    expect(tr.stdout).toContain("提醒主持人不要让它发生：开船出港");
    expect(tr.stdout).toContain("已使用 1 次请求。");
    expect(tr.stdout).toContain(`covel rules ${dir} --confirm all`);

    // Only covel.lock.yaml was added (no stray temp files).
    expect(readdirSync(dir).sort()).toEqual([...beforeFiles, LOCK_FILE].sort());
    const lockBeforeConfirm = readFileSync(path.join(dir, LOCK_FILE), "utf-8");
    expect(lockBeforeConfirm).toContain('# Written by "covel rules"');

    // covel check shows notices for pending (lines 5, 7) and missing (line 6).
    const check2 = checkPackages([dir]);
    expect(check2.exitCode).toBe(0);
    expect(check2.output).toContain(
      `${dir}/rules.md:5 rule is not confirmed yet`,
    );
    expect(check2.output).toContain(
      `${dir}/rules.md:6 rule could not be translated: 没有叫“船票”的物品。`,
    );
    expect(check2.output).toContain(
      `${dir}/rules.md:7 rule is not confirmed yet`,
    );

    // 3. Invalid --confirm selectors error and write NOTHING.
    for (const badSelector of ["0", "9", "2", "1,2", "abc"]) {
      const bad = await runCli(["rules", dir, "--confirm", badSelector]);
      expect(bad.exitCode, badSelector).toBe(1);
      expect(readFileSync(path.join(dir, LOCK_FILE), "utf-8")).toBe(
        lockBeforeConfirm,
      );
    }

    // 4. Deleting `lamp` BEFORE confirming makes listing show the error on pending rule 1 AND makes `--confirm 1` refuse without writing!
    const thingsPath = path.join(dir, "things.yaml");
    const origThings = readFileSync(thingsPath, "utf-8");
    writeFileSync(
      thingsPath,
      "type: thing\nitems:\n  - { id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }\n",
      "utf-8",
    );
    const listPendingErr = await runCli(["rules", dir]);
    expect(listPendingErr.exitCode).toBe(0);
    expect(listPendingErr.stdout).toContain(
      '错误：exchange.do[0].give.thing: unknown thing "lamp"',
    );

    const refusedConf = await runCli(["rules", dir, "--confirm", "1"]);
    expect(refusedConf.exitCode).toBe(1);
    expect(refusedConf.stderr).toContain("第 1 条不能确认");
    expect(refusedConf.stderr).toContain('"lamp"');
    expect(refusedConf.stderr).toContain("--model");
    expect(readFileSync(path.join(dir, LOCK_FILE), "utf-8")).toBe(
      lockBeforeConfirm,
    );

    // Restore `lamp`, then confirm 1 and 3: newly confirmed appear BEFORE remaining rules!
    writeFileSync(thingsPath, origThings, "utf-8");
    const conf13 = await runCli(["rules", dir, "--confirm", "1,3"]);
    expect(conf13.exitCode).toBe(0);
    expect(conf13.stdout).toContain("刚生效的规则：");
    expect(conf13.stdout).toContain("其余规则：");
    expect(conf13.stdout.indexOf("3. [已确认]")).toBeLessThan(
      conf13.stdout.indexOf("2. [缺东西]"),
    );

    // Confirming an already-confirmed rule number errors and leaves file intact.
    const lockAfterConfirm = readFileSync(path.join(dir, LOCK_FILE), "utf-8");
    const repeatConf = await runCli(["rules", dir, "--confirm", "1"]);
    expect(repeatConf.exitCode).toBe(1);
    expect(repeatConf.stderr).toContain("confirmed");
    expect(readFileSync(path.join(dir, LOCK_FILE), "utf-8")).toBe(
      lockAfterConfirm,
    );

    // 5. Deleting `lamp` after confirm makes `covel check` report error at rules.md:5.
    writeFileSync(
      thingsPath,
      "type: thing\nitems:\n  - { id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }\n",
      "utf-8",
    );
    const checkBroken = checkPackages([dir]);
    expect(checkBroken.exitCode).toBe(1);
    expect(checkBroken.output).toContain(`${dir}/rules.md:5 exchange`);
    expect(checkBroken.output).not.toContain(`${LOCK_FILE}:`);

    // 6. Broken covel.lock.yaml refuses list, --confirm, AND --model without calling model or writing!
    const brokenLock = "rules: [unclosed\n";
    writeFileSync(path.join(dir, LOCK_FILE), brokenLock, "utf-8");
    expect((await runCli(["rules", dir])).exitCode).toBe(1);
    expect((await runCli(["rules", dir, "--confirm", "all"])).exitCode).toBe(1);
    const unusedModel = scriptedModel([]);
    const brokenTr = await runRules({ dir, model: unusedModel });
    expect(brokenTr.exitCode).toBe(1);
    expect(brokenTr.stderr).toContain("Fix or delete covel.lock.yaml");
    expect(unusedModel.requests).toHaveLength(0);
    expect(readFileSync(path.join(dir, LOCK_FILE), "utf-8")).toBe(brokenLock);
  });

  it("preserves concurrent confirmations, drops sentences edited mid-translation, handles write failures cleanly, and counts gateway retries via onRequest", async () => {
    const dir = writeWorld(path.join(makeTempDir(), "my world"), {
      "rules.md": [
        "---",
        "type: rule",
        "---",
        "- 玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。",
        "- 雾大时不能开船。",
      ].join("\n"),
    });

    // First translate rule 1 only (rule 2 missing for now), leaving rule 1 pending.
    await runRules({
      dir,
      model: scriptedModel([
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
                        id: "exchange",
                        event: "玩家把航标灯还给玛拉",
                        repeat: "once",
                        do: [
                          {
                            give: { thing: "lamp", from: "player", to: "mara" },
                          },
                          {
                            give: { thing: "key", from: "mara", to: "player" },
                          },
                        ],
                      },
                    ],
                  },
                  { rule: 2, missing: "暂缺" },
                ],
              },
            },
          ],
        },
      ]),
    });

    // Start translating rule 2; while the model is running, confirm rule 1 AND edit rule 2!
    const concurrent = await runRules({
      dir,
      model: scriptedModel([
        async () => {
          const conf = await runRules({ dir, confirm: "1" });
          expect(conf.exitCode).toBe(0);
          writeFileSync(
            path.join(dir, "rules.md"),
            [
              "---",
              "type: rule",
              "---",
              "- 玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。",
              "- 起大雾时船只不能出港。",
            ].join("\n"),
            "utf-8",
          );
          return {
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
                          id: "fog-ban",
                          when: { sky: "雾" },
                          forbid: "开船",
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          };
        },
      ]),
    });
    expect(concurrent.exitCode).toBe(0);
    // Rule 1 stayed confirmed (NOT rolled back to pending!), and edited rule 2 dropped the stale translation!
    const listed = await runCli(["rules", dir]);
    expect(listed.stdout).toContain("1. [已确认]");
    expect(listed.stdout).toContain("2. [未翻译] 起大雾时船只不能出港。");

    // Verify wire request counting through modelFromSlot's onRequest (forced toolChoice rejected -> 2 requests).
    const configPath = path.join(makeTempDir(), "llm.toml");
    writeFileSync(
      configPath,
      [
        "[covel.story]",
        'provider = "openai"',
        'model = "fake-model"',
        'baseUrl = "https://provider.example/v1"',
        'protocol = "openai-chat-v1"',
        'apiKey = "test-placeholder-only"',
      ].join("\n"),
      "utf-8",
    );
    let wireCalls = 0;
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      wireCalls++;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        tool_choice?: unknown;
      };
      if (body.tool_choice && wireCalls === 1) {
        return new Response(
          JSON.stringify({
            error: { message: "forced tool_choice is not supported" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          model: "fake-model",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: {
                      name: "translate",
                      arguments: JSON.stringify({
                        results: [
                          {
                            rule: 1,
                            items: [
                              {
                                type: "trigger",
                                id: "fog-ban",
                                when: { sky: "雾" },
                                forbid: "开船",
                              },
                            ],
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const retryRes = await runRules({
      dir,
      modelSlot: "story",
      configPath,
    });
    expect(retryRes.exitCode).toBe(0);
    expect(wireCalls).toBe(2);
    expect(retryRes.requests).toBe(2);
    expect(retryRes.stdout).toContain("已使用 2 次请求。");
    // Path with spaces is quoted in the confirm hint!
    expect(retryRes.stdout).toContain(
      `covel rules ${JSON.stringify(dir)} --confirm all`,
    );

    // Write failure (covel.lock.yaml replaced by a directory -> EISDIR) returns exitCode 1 instead of throwing.
    rmSync(path.join(dir, LOCK_FILE), { force: true });
    mkdirSync(path.join(dir, LOCK_FILE));
    const dirFail = await runRules({
      dir,
      model: scriptedModel([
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
                        id: "fog-ban",
                        when: { sky: "雾" },
                        forbid: "开船",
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
    expect(dirFail.exitCode).toBe(1);
    expect(dirFail.stderr).toContain(`Failed to write ${LOCK_FILE}`);
  });

  it("includes --with in confirm hints, refuses confirming plugin rules without --with, and keeps secret rules out of covel play", async () => {
    const tmp = makeTempDir();
    const worldDir = writeWorld(path.join(tmp, "world dir"), {
      "rules.md": [
        "---",
        "type: rule",
        "secret: true",
        "---",
        "- 玩家向玛拉打听旧事时，暗中关闭航道。",
      ].join("\n"),
    });
    const extDir = path.join(tmp, "ext dir");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      path.join(extDir, "package.yaml"),
      "kind: plugin\nid: harbor-ext\nneeds: [mist-harbor]\nlanguage: zh-CN\n",
      "utf-8",
    );
    writeFileSync(
      path.join(extDir, "rules.md"),
      "---\ntype: rule\n---\n- 雾大时不能开船。\n",
      "utf-8",
    );

    // Translate plugin rule with --with worldDir -> confirm hint preserves --with and quotes spaces!
    const extTr = await runRules({
      dir: extDir,
      withDirs: [worldDir],
      model: scriptedModel([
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
                        id: "ext-fog",
                        when: { "mist-harbor#sky": "雾" },
                        forbid: "开船出港",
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
    expect(extTr.exitCode).toBe(0);
    expect(extTr.stdout).toContain("当：天色 为 雾");
    expect(extTr.stdout).toContain(
      `covel rules ${JSON.stringify(extDir)} --with ${JSON.stringify(worldDir)} --confirm all`,
    );

    // Confirming WITHOUT --with fails because the plugin stays inactive without mist-harbor!
    const noWithConf = await runCli(["rules", extDir, "--confirm", "all"]);
    expect(noWithConf.exitCode).toBe(1);
    expect(noWithConf.stderr).toContain("--with");

    // Confirming WITH --with succeeds!
    const withConf = await runCli([
      "rules",
      extDir,
      "--with",
      worldDir,
      "--confirm",
      "all",
    ]);
    expect(withConf.exitCode).toBe(0);

    // Translate and confirm secret rule on worldDir, then play via `runPlay`.
    const worldTr = await runRules({
      dir: worldDir,
      model: scriptedModel([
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
                        type: "state",
                        id: "secret-hits",
                        name: "暗中次数",
                        value: 0,
                        min: 0,
                      },
                      {
                        type: "trigger",
                        id: "secret-old-story",
                        name: "打听旧事暗线",
                        event: "玩家向玛拉打听旧事",
                        do: [
                          { add: { "secret-hits": 1 } },
                          { set: { "harbor-open": false } },
                        ],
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
    expect(worldTr.exitCode).toBe(0);
    expect(
      (await runCli(["rules", worldDir, "--confirm", "all"])).exitCode,
    ).toBe(0);

    const buf = makeBufferIO();
    const keeper = scriptedModel([
      { toolCalls: [{ name: "record", input: { summary: "抵港" } }] },
      { toolCalls: [{ name: "record", input: { summary: "打听旧事" } }] },
    ]);
    const playRes = await runPlay({
      dir: worldDir,
      say: ["向玛拉打听旧事", "/state", "/log", "/quit"],
      models: {
        host: scriptedModel([
          "你来到码头。",
          {
            toolCalls: [
              {
                name: "settle",
                input: { events: [{ event: "secret-old-story" }] },
              },
            ],
          },
          "玛拉没有回答。",
        ]),
        keeper,
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(playRes.exitCode).toBe(0);

    const playerOut = buf.out.join("\n");
    expect(playerOut).toContain("航道开放: true -> false");
    expect(playerOut).not.toContain("打听旧事暗线");
    expect(playerOut).not.toContain("secret-old-story");
    expect(playerOut).not.toContain("secret-hits");
    expect(playerOut).not.toContain("暗中次数");
    expect(playerOut).not.toContain("玩家向玛拉打听旧事时");

    const keeperPrompt = keeper.requests
      .flatMap((r) => r.messages.map((m) => m.text))
      .join("\n");
    expect(keeperPrompt).not.toContain("secret-hits");
    expect(keeperPrompt).not.toContain("暗中次数");
    expect(keeperPrompt).not.toContain("secret-old-story");
    expect(keeperPrompt).not.toContain("打听旧事暗线");
  });

  describe("keeps what the author wrote and confirmed", () => {
    const translation = (...results: Record<string, unknown>[]) => ({
      toolCalls: [{ name: "translate", input: { results } }],
    });
    const rulesMd = (...lines: string[]) =>
      `---\ntype: rule\n---\n${lines.map((l) => `- ${l}`).join("\n")}\n`;
    const RETURN = "玩家把航标灯还给玛拉时，玛拉高兴。";
    const returned = (id: string) => ({
      rule: 1,
      items: [
        {
          type: "trigger",
          id,
          event: "玩家把航标灯还给玛拉",
          do: [{ give: { thing: "lamp", from: "player", to: "mara" } }],
        },
      ],
    });
    const lockOf = (dir: string) =>
      readFileSync(path.join(dir, LOCK_FILE), "utf-8");

    it("asks no model while a file of the package cannot be read", async () => {
      const dir = writeWorld(makeTempDir(), { "rules.md": rulesMd(RETURN) });
      const first = scriptedModel([translation(returned("return"))]);
      await runRules({ dir, model: first });
      await runRules({ dir, confirm: "all" });
      const lock = lockOf(dir);

      writeFileSync(path.join(dir, "things.yaml"), "items: [");
      writeFileSync(
        path.join(dir, "rules.md"),
        rulesMd(RETURN, "雾大时不能开船。"),
      );
      const model = scriptedModel([]);
      const result = await runRules({ dir, model });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("things.yaml");
      expect(model.requests).toHaveLength(0);
      expect(lockOf(dir)).toBe(lock);
    });

    it("lets a confirmation made during a translation stand, even if it cannot be checked by then", async () => {
      const dir = writeWorld(makeTempDir(), { "rules.md": rulesMd(RETURN) });
      const things = path.join(dir, "things.yaml");
      const slow = scriptedModel([
        async () => {
          const quick = scriptedModel([translation(returned("theirs"))]);
          await runRules({ dir, model: quick });
          await runRules({ dir, confirm: "all" });
          const text = readFileSync(things, "utf-8");
          writeFileSync(things, text.replace("id: lamp", "id: beacon"));
          return translation(returned("mine"));
        },
      ]);
      await runRules({ dir, model: slow });
      expect(lockOf(dir)).toContain("confirmed: true");
      expect(lockOf(dir)).toContain("id: theirs");
      expect(lockOf(dir)).not.toContain("id: mine");
    });

    it("gives new items no ID that is in use, also not one made from a name or one an author's trigger refers to", async () => {
      const dir = writeWorld(makeTempDir(), {
        "rules.md": rulesMd("玩家开门时，门响。"),
        "triggers.yaml":
          "type: trigger\nitems:\n  - { id: tell-it, when: { turn: 2 }, do: [{ reveal: knocks }] }\n",
      });
      const says = (event: string, rest: object) => ({
        type: "trigger",
        event,
        ...rest,
      });
      const creak = { do: [{ tell: "门响。" }] };
      await runRules({
        dir,
        model: scriptedModel([
          translation({
            rule: 1,
            items: [says("玩家开门", { name: "Open Door", ...creak })],
          }),
        ]),
      });
      writeFileSync(
        path.join(dir, "rules.md"),
        rulesMd("玩家踢门时，门响。", "玩家开门时，门响。", "数玩家敲门几次。"),
      );
      await runRules({
        dir,
        model: scriptedModel([
          translation(
            {
              rule: 1,
              items: [says("玩家踢门", { id: "open-door", ...creak })],
            },
            {
              rule: 2,
              items: [
                { type: "state", id: "knocks", name: "敲门次数", value: 0 },
                says("玩家敲门", { id: "knock", do: [{ add: { knocks: 1 } }] }),
              ],
            },
          ),
        ]),
      });
      const ids = [...lockOf(dir).matchAll(/id: (\S+)/g)].map((m) => m[1]);
      expect(ids).toEqual(["open-door-2", "open-door", "knocks-2", "knock"]);
      expect(lockOf(dir)).toContain("knocks-2: 1");
    });
  });
});
