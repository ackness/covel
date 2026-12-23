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
import {
  buildLibrary,
  loadPackage,
  LOCK_FILE,
  quoteShellArg,
  type OtherItem,
} from "@covel/core";
import { scriptedModel, silentJudge } from "@covel/core/testing";
import { checkPackages } from "../src/check.js";
import { runCli } from "../src/cli.js";
import { lockFile } from "../src/lock.js";
import { runPlay, type PlayIO } from "../src/play.js";
import { readPackageDir } from "../src/read-dir.js";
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
    expect(conf13.stdout).toContain("刚确认的：");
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
    // Path with spaces is single-quoted in the confirm hint!
    expect(retryRes.stdout).toContain(
      `covel rules ${quoteShellArg(dir)} --confirm all`,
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
    expect(extTr.stdout).toContain("当：天色 为 「雾」");
    expect(extTr.stdout).toContain(
      `covel rules ${quoteShellArg(extDir)} --with ${quoteShellArg(worldDir)} --confirm all`,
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

  describe("effect sentences in covel rules and covel check", () => {
    function writePlugin(dir: string, yaml: string): string {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "package.yaml"), yaml, "utf-8");
      return dir;
    }

    const QUESTS_YAML = [
      "kind: plugin",
      "id: quests",
      "name: 任务",
      "language: zh-CN",
      "items:",
      "  - type: type",
      "    id: quest",
      "    fields:",
      "      steps: [event]",
      "      reward: { kind: effect, optional: true }",
      "  - type: trigger",
      "    id: finish",
      "    each: quest",
      "    event: steps",
      '    do: [{ notice: "完成「{name}」" }, { apply: reward }]',
      "  - type: view",
      "    id: board",
      "    name: 任务",
      "    list: quest",
      "    show: [name, text, steps, reward]",
      "    button: { text: 领取, apply: reward }",
    ].join("\n");

    const SHOP_YAML = [
      "kind: plugin",
      "id: shop",
      "name: 交易",
      "language: zh-CN",
      "items:",
      "  - { type: type, id: offer, fields: { deal: effect } }",
      "  - { type: view, id: counter, name: 交易, list: offer, show: [name, deal], button: { text: 成交, apply: deal } }",
    ].join("\n");

    it("lists, translates and confirms rules + effects in one numbered list, preserves unloaded effects without --with, and activates effects in buildLibrary", async () => {
      const tmp = makeTempDir();
      const questsDir = writePlugin(path.join(tmp, "quests"), QUESTS_YAML);
      const shopDir = writePlugin(path.join(tmp, "shop"), SHOP_YAML);
      const worldDir = writeWorld(path.join(tmp, "harbor"), {
        "package.yaml": [
          "kind: world",
          "id: mist-harbor",
          "name: 雾港",
          "language: zh-CN",
          "start: pier",
          "suggests: [quests, shop]",
        ].join("\n"),
        "things.yaml": [
          "type: thing",
          "items:",
          "  - { id: lamp, name: 航标灯, stock: { player: 1 }, by: owner }",
          "  - { id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }",
          "  - { id: coin, name: 铜币, stock: { mara: 20, player: 10 }, by: owner }",
          "  - { id: rope, name: 绳子, stock: { mara: 5 } }",
        ].join("\n"),
        "rules.md": [
          "---",
          "type: rule",
          "---",
          "- 雾大时不能开船。",
          "- 玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。",
        ].join("\n"),
        "quests.yaml": [
          "type: quest",
          "items:",
          "  - id: lens",
          "    name: 裂开的镜片",
          "    text: 查清楚再告诉玛拉。",
          "    steps: [玩家亲眼看到镜片上的裂痕, 玩家把裂痕的事告诉玛拉]",
          "    reward: 玛拉给玩家 5 枚铜币",
        ].join("\n"),
        "shop.yaml": [
          "type: offer",
          "items:",
          "  - id: buy-rope",
          "    name: 一捆绳子",
          "    deal: 在码头付给玛拉 3 枚铜币，买一捆绳子，可以买多次",
        ].join("\n"),
      });

      // 1. Offline list with plugins shows rules 1..2 then effects 3..4.
      const list1 = await runCli([
        "rules",
        worldDir,
        "--with",
        questsDir,
        "--with",
        shopDir,
      ]);
      expect(list1.exitCode).toBe(0);
      expect(list1.stdout).toBe(
        [
          "1. [未翻译] 雾大时不能开船。",
          "2. [未翻译] 玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。",
          "3. [未翻译] quest「裂开的镜片」：玛拉给玩家 5 枚铜币",
          "   依次要发生：玩家亲眼看到镜片上的裂痕 → 玩家把裂痕的事告诉玛拉",
          "4. [未翻译] offer「一捆绳子」：在码头付给玛拉 3 枚铜币，买一捆绳子，可以买多次",
        ].join("\n"),
      );

      // 2. Translate rules and effects in separate batches via the same command.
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
                        id: "fog-ban",
                        when: { sky: "雾" },
                        forbid: "开船出港",
                      },
                    ],
                  },
                  {
                    rule: 2,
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
                ],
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
                    effect: {
                      repeat: "once",
                      do: [
                        {
                          give: {
                            thing: "coin",
                            from: "mara",
                            to: "player",
                            count: 5,
                          },
                        },
                      ],
                    },
                  },
                  {
                    rule: 2,
                    effect: {
                      when: { at: { who: "player", place: "pier" } },
                      repeat: "many",
                      do: [
                        {
                          give: {
                            thing: "coin",
                            from: "player",
                            to: "mara",
                            count: 3,
                          },
                        },
                        { give: { thing: "rope", from: "mara", to: "player" } },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      ]);

      const tr = await runRules({
        dir: worldDir,
        withDirs: [questsDir, shopDir],
        model,
      });
      model.assertDone();
      expect(tr.exitCode).toBe(0);
      expect(tr.requests).toBe(2);
      expect(tr.stdout).toContain(
        [
          "3. [待确认] quest「裂开的镜片」：玛拉给玩家 5 枚铜币",
          "   依次要发生：玩家亲眼看到镜片上的裂痕 → 玩家把裂痕的事告诉玛拉",
          "   上面几步都发生以后自动执行；也可以由玩家在‘任务’面板上点按钮，只一次：",
          "     玛拉 → 玩家  铜币 ×5",
          "     这一步玩家不用交出东西",
        ].join("\n"),
      );
      expect(tr.stdout).toContain(
        [
          "4. [待确认] offer「一捆绳子」：在码头付给玛拉 3 枚铜币，买一捆绳子，可以买多次",
          "   由玩家在‘交易’面板上点按钮执行，可以多次（前提：玩家 在 码头）：",
          "     玩家 → 玛拉  铜币 ×3",
          "     玛拉 → 玩家  绳子 ×1",
        ].join("\n"),
      );
      expect(tr.stdout).toContain(
        `covel rules ${worldDir} --with ${questsDir} --with ${shopDir} --confirm all`,
      );

      // 3. Confirm #1 (rule) and #3 (effect) together!
      const conf13 = await runCli([
        "rules",
        worldDir,
        "--with",
        questsDir,
        "--with",
        shopDir,
        "--confirm",
        "1,3",
      ]);
      expect(conf13.exitCode).toBe(0);
      expect(conf13.stdout).toContain("1. [已确认] 雾大时不能开船。");
      expect(conf13.stdout).toContain(
        "3. [已确认] quest「裂开的镜片」：玛拉给玩家 5 枚铜币",
      );
      expect(conf13.stdout).toContain("已确认第 1、3 条");

      // 4. Without plugins: rules list normally, lock effects stay intact, and unloaded-type hint names suggests!
      const lockBeforeNoPlugin = readFileSync(
        path.join(worldDir, LOCK_FILE),
        "utf-8",
      );
      const listNoPlugin = await runCli(["rules", worldDir]);
      expect(listNoPlugin.exitCode).toBe(0);
      expect(listNoPlugin.stdout).toContain("1. [已确认] 雾大时不能开船。");
      expect(listNoPlugin.stdout).toContain(
        "2. [待确认] 玩家把航标灯还给玛拉时",
      );
      expect(listNoPlugin.stdout).not.toContain("裂开的镜片");
      expect(listNoPlugin.stdout).toContain("2 条已译效果现在用不上");
      expect(listNoPlugin.stdout).toContain("--with");
      expect(listNoPlugin.stdout).toContain("quests");
      expect(listNoPlugin.stdout).toContain("shop");

      // Confirming rule #2 without plugins keeps both effects untouched in covel.lock.yaml!
      const confRuleOnly = await runCli(["rules", worldDir, "--confirm", "2"]);
      expect(confRuleOnly.exitCode).toBe(0);
      expect(confRuleOnly.stdout).toContain("2 条已译效果现在用不上");
      const lockAfterRuleOnly = readFileSync(
        path.join(worldDir, LOCK_FILE),
        "utf-8",
      );
      expect(lockAfterRuleOnly).toContain("item: lens");
      expect(lockAfterRuleOnly).toContain("item: buy-rope");
      expect(lockAfterRuleOnly).not.toBe(lockBeforeNoPlugin);

      // 5. Confirm remaining effect #4 with `--confirm all`, then verify via buildLibrary!
      const confRest = await runCli([
        "rules",
        worldDir,
        "--with",
        questsDir,
        "--with",
        shopDir,
        "--confirm",
        "all",
      ]);
      expect(confRest.exitCode).toBe(0);
      expect(confRest.stdout).toContain("已确认第 4 条");

      const lib = buildLibrary([
        loadPackage(readPackageDir(worldDir)),
        loadPackage(readPackageDir(questsDir)),
        loadPackage(readPackageDir(shopDir)),
      ]);
      expect(lib.problems).toEqual([]);
      expect(
        (lib.items.get("mist-harbor#lens") as OtherItem).effects?.reward
          ?.repeat,
      ).toBe("once");
      expect(
        (lib.items.get("mist-harbor#buy-rope") as OtherItem).effects?.deal
          ?.repeat,
      ).toBe("many");
    });

    it("keeps lock YAML and covel rules output identical for packages without effects", async () => {
      const dir = writeWorld(path.join(makeTempDir(), "plain"), {
        "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
      });
      const list = await runCli(["rules", dir]);
      expect(list.exitCode).toBe(0);
      expect(list.stdout).toBe("1. [未翻译] 雾大时不能开船。");

      const tr = await runRules({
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
      expect(tr.exitCode).toBe(0);
      const lockText = readFileSync(path.join(dir, LOCK_FILE), "utf-8");
      expect(lockText).not.toContain("effects:");
      expect(tr.stdout).toBe(
        [
          "1. [待确认] 雾大时不能开船。",
          "   当：天色 为 「雾」",
          "     提醒主持人不要让它发生：开船",
          "",
          "已使用 1 次请求。",
          `确认请运行：covel rules ${dir} --confirm all`,
          "也可以只确认几条，把 all 换成编号，例如 --confirm 1,3",
        ].join("\n"),
      );

      const conf = await runCli(["rules", dir, "--confirm", "all"]);
      expect(conf.exitCode).toBe(0);
      expect(conf.stdout).toBe(
        [
          "刚确认的：",
          "1. [已确认] 雾大时不能开船。",
          "   当：天色 为 「雾」",
          "     提醒主持人不要让它发生：开船",
          "",
          "已确认第 1 条，已记下。",
          "现在可以玩了。",
          `下一步：covel play ${dir}`,
        ].join("\n"),
      );

      const noPending = await runCli(["rules", dir, "--confirm", "all"]);
      expect(noPending.exitCode).toBe(0);
      expect(noPending.stdout).toBe(
        [
          "1. [已确认] 雾大时不能开船。",
          "   当：天色 为 「雾」",
          "     提醒主持人不要让它发生：开船",
          "",
          "没有待确认的规则。",
        ].join("\n"),
      );
    });

    it("emits all three covel check notices: effect status with --with hints, undefined types with suggests, and unused effect fields", async () => {
      const tmp = makeTempDir();
      const questsDir = writePlugin(path.join(tmp, "quests"), QUESTS_YAML);
      const worldDir = writeWorld(path.join(tmp, "harbor"), {
        "package.yaml": [
          "kind: world",
          "id: mist-harbor",
          "name: 雾港",
          "language: zh-CN",
          "start: pier",
          "suggests: [quests]",
        ].join("\n"),
        "things.yaml": [
          "type: thing",
          "items:",
          "  - { id: coin, name: 铜币, stock: { mara: 10 }, by: owner }",
        ].join("\n"),
        "rules.md": "---\ntype: rule\n---\n",
        "quests.yaml": [
          "type: quest",
          "items:",
          "  - id: lens",
          "    name: 裂开的镜片",
          "    steps: [看到裂痕]",
          "    reward: 玛拉给玩家 5 枚铜币",
        ].join("\n"),
      });

      // Notice #2: undefined-type item with unloaded `suggests` -> 1 notice pointing at --with.
      const checkNoPlugin = checkPackages([worldDir]);
      expect(checkNoPlugin.exitCode).toBe(0);
      expect(checkNoPlugin.output).toContain("only read as material");
      expect(checkNoPlugin.output).toContain("quests");
      expect(checkNoPlugin.output).toContain("--with");

      // Without `suggests`, undefined-type item produces NO notice!
      const noSuggestsDir = writeWorld(path.join(tmp, "plain-world"), {
        "rules.md": "---\ntype: rule\n---\n",
        "quests.yaml":
          "type: quest\nitems:\n  - { id: lens, name: 裂开的镜片, steps: [看到裂痕], reward: 玛拉给玩家 5 枚铜币 }\n",
      });
      const checkNoSuggests = checkPackages([noSuggestsDir]);
      expect(checkNoSuggests.exitCode).toBe(0);
      expect(checkNoSuggests.problems).toEqual([]);

      // Notice #1a: untranslated effect with concrete `--with <questsDir>` command in hint!
      const checkUntranslated = checkPackages([worldDir], [questsDir]);
      expect(checkUntranslated.exitCode).toBe(0);
      expect(checkUntranslated.output).toContain(
        "effect is not translated yet",
      );
      expect(checkUntranslated.output).toContain(
        `covel rules ${worldDir} --with ${questsDir} --model <slot>`,
      );

      // Notice #1b: unconfirmed effect after translation with concrete `--with <questsDir>` confirm hint!
      const tr = await runRules({
        dir: worldDir,
        withDirs: [questsDir],
        model: scriptedModel([
          {
            toolCalls: [
              {
                name: "translate",
                input: {
                  results: [
                    {
                      rule: 1,
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: {
                              thing: "coin",
                              from: "mara",
                              to: "player",
                              count: 5,
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ]),
      });
      expect(tr.exitCode).toBe(0);
      const checkPending = checkPackages([worldDir], [questsDir]);
      expect(checkPending.exitCode).toBe(0);
      expect(checkPending.output).toContain("effect is not confirmed yet");
      expect(checkPending.output).toContain(
        `covel rules ${worldDir} --with ${questsDir}`,
      );
      expect(checkPending.output).toContain("--confirm");

      // Notice #1c: changed sentence after confirmation -> untranslated + stale lock notice!
      expect(
        (
          await runCli([
            "rules",
            worldDir,
            "--with",
            questsDir,
            "--confirm",
            "all",
          ])
        ).exitCode,
      ).toBe(0);
      expect(checkPackages([worldDir], [questsDir]).problems).toEqual([]);
      writeFileSync(
        path.join(worldDir, "quests.yaml"),
        [
          "type: quest",
          "items:",
          "  - id: lens",
          "    name: 裂开的镜片",
          "    steps: [看到裂痕]",
          "    reward: 玛拉给玩家 6 枚铜币",
        ].join("\n"),
        "utf-8",
      );
      const checkChanged = checkPackages([worldDir], [questsDir]);
      expect(checkChanged.exitCode).toBe(0);
      expect(checkChanged.output).toContain("effect is not translated yet");
      expect(checkChanged.output).toContain(
        `effect in ${LOCK_FILE} no longer matches any sentence`,
      );

      // Notice #3: plugin defining a type with an `effect` field that no trigger applies and no view button runs.
      const deadPluginDir = writePlugin(
        path.join(tmp, "dead-plugin"),
        [
          "kind: plugin",
          "id: dead-plugin",
          "items:",
          "  - type: type",
          "    id: deed",
          "    fields:",
          "      steps: [event]",
          "      reward: effect",
        ].join("\n"),
      );
      const checkDead = checkPackages([deadPluginDir]);
      expect(checkDead.exitCode).toBe(0);
      expect(checkDead.output).toContain("will never run");
      expect(checkDead.output).toContain("deed.fields.reward");
    });

    it("refuses confirm/model on unreadable target or --with files, prints errors on list-only, locks read-modify-write, enforces 1 MB limit, fixes check --with commands, disambiguates duplicate titles, and verifies byte-exact lock preservation (audit-3)", async () => {
      const tmp = makeTempDir();
      const questsDir = writePlugin(path.join(tmp, "quests"), QUESTS_YAML);
      const shopDir = writePlugin(path.join(tmp, "shop"), SHOP_YAML);

      // --- Items 1 & 2 (CLI): unreadable target file or --with plugin blocks confirm & model, fails list-only on stderr ---
      const shiftWorld = writeWorld(path.join(tmp, "shift"), {
        "things.yaml":
          "type: thing\nitems:\n  - { id: coin, name: 铜币, stock: { mara: 10 } }\n  - { id: rope, name: 绳子, stock: { mara: 5 } }\n",
        "rules.md": "---\ntype: rule\n---\n",
        "a-offer.yaml":
          "type: offer\nitems:\n  - { id: x, name: 甲, deal: 给一枚铜币 }\n",
        "b-offer.yaml":
          "type: offer\nitems:\n  - { id: y, name: 乙, deal: 给一根绳子 }\n",
      });
      await runRules({
        dir: shiftWorld,
        withDirs: [shopDir],
        model: scriptedModel([
          {
            toolCalls: [
              {
                name: "translate",
                input: {
                  results: [
                    {
                      rule: 1,
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: { thing: "coin", from: "mara", to: "player" },
                          },
                        ],
                      },
                    },
                    {
                      rule: 2,
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: { thing: "rope", from: "mara", to: "player" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ]),
      });
      const lockBeforeCorrupt = readFileSync(
        path.join(shiftWorld, LOCK_FILE),
        "utf-8",
      );
      writeFileSync(path.join(shiftWorld, "a-offer.yaml"), "items: [", "utf-8");

      const listCorrupt = await runCli([
        "rules",
        shiftWorld,
        "--with",
        shopDir,
      ]);
      expect(listCorrupt.exitCode).toBe(1);
      expect(listCorrupt.stdout).toContain("乙");
      expect(listCorrupt.stderr).toContain("a-offer.yaml");

      const confCorrupt = await runCli([
        "rules",
        shiftWorld,
        "--with",
        shopDir,
        "--confirm",
        "1",
      ]);
      expect(confCorrupt.exitCode).toBe(1);
      expect(confCorrupt.stderr).toContain("a-offer.yaml");
      expect(readFileSync(path.join(shiftWorld, LOCK_FILE), "utf-8")).toBe(
        lockBeforeCorrupt,
      );

      // Restore a-offer, corrupt a --with plugin's package.yaml -> confirm refuses!
      writeFileSync(
        path.join(shiftWorld, "a-offer.yaml"),
        "type: offer\nitems:\n  - { id: x, name: 甲, deal: 给一枚铜币 }\n",
        "utf-8",
      );
      const badPlugDir = writePlugin(path.join(tmp, "bad-plug"), "kind: [");
      const confBadPlug = await runCli([
        "rules",
        shiftWorld,
        "--with",
        badPlugDir,
        "--with",
        shopDir,
        "--confirm",
        "1",
      ]);
      expect(confBadPlug.exitCode).toBe(1);
      expect(confBadPlug.stderr).toContain("package.yaml");
      expect(readFileSync(path.join(shiftWorld, LOCK_FILE), "utf-8")).toBe(
        lockBeforeCorrupt,
      );

      // --- Item 3: package lock guards read-modify-write; model calls stay outside the lock ---
      const held = lockFile(path.join(shiftWorld, ".covel-rules"));
      let confDone = false;
      const waitingConf = runRules({
        dir: shiftWorld,
        withDirs: [shopDir],
        confirm: "1",
      }).then((r) => {
        confDone = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(confDone).toBe(false);
      // While holding lock, simulate another writer confirming #2 before releasing!
      const editedLock = lockBeforeCorrupt.replace(
        "item: y\n    field: deal\n    sentence: 给一根绳子\n    confirmed: false",
        "item: y\n    field: deal\n    sentence: 给一根绳子\n    confirmed: true",
      );
      writeFileSync(path.join(shiftWorld, LOCK_FILE), editedLock, "utf-8");
      held.release();
      const confAfterLock = await waitingConf;
      expect(confAfterLock.exitCode).toBe(0);
      const finalShiftLock = readFileSync(
        path.join(shiftWorld, LOCK_FILE),
        "utf-8",
      );
      expect(finalShiftLock.match(/confirmed: true/g)).toHaveLength(2);
      expect(existsSync(path.join(shiftWorld, ".covel-rules.lock"))).toBe(
        false,
      );

      // --- Item 8: 1 MB UTF-8 write limit rejects oversized lock without touching original ---
      const bigWorld = writeWorld(path.join(tmp, "big"), {
        "rules.md": "---\ntype: rule\n---\n",
        "offers.yaml":
          "type: offer\nitems:\n  - { id: o1, name: 巨型, deal: 说很多话 }\n",
      });
      const hugeDo = Array.from({ length: 360 }, () => ({
        tell: "字".repeat(1000),
      }));
      const bigRes = await runRules({
        dir: bigWorld,
        withDirs: [shopDir],
        model: scriptedModel([
          {
            toolCalls: [
              {
                name: "translate",
                input: {
                  results: [
                    { rule: 1, effect: { repeat: "once", do: hugeDo } },
                  ],
                },
              },
            ],
          },
        ]),
      });
      expect(bigRes.exitCode).toBe(1);
      expect(bigRes.stderr).toMatch(/1 MB|bytes/);
      expect(existsSync(path.join(bigWorld, LOCK_FILE))).toBe(false);

      // --- Item 10: covel check command includes all needed --with dirs (incl. transitive deps & `$&` in dir name) and actually confirms when run ---
      const baseDir = writePlugin(
        path.join(tmp, "Shop $& Co"),
        "kind: plugin\nid: base\nitems:\n  - { type: note, id: n, text: ok }\n",
      );
      const traderDir = writePlugin(
        path.join(tmp, "trader"),
        [
          "kind: plugin",
          "id: trader",
          "needs: [base]",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          "  - { type: view, id: v, name: T, list: offer, show: [name, deal], button: { text: Go, apply: deal } }",
        ].join("\n"),
      );
      const depWorld = writeWorld(path.join(tmp, "dep-world"), {
        "things.yaml":
          "type: thing\nitems:\n  - { id: rope, name: 绳子, stock: { mara: 5 } }\n",
        "rules.md": "---\ntype: rule\n---\n",
        "offers.yaml":
          "type: offer\nitems:\n  - { id: o1, name: 买绳, deal: 给一根绳子 }\n",
      });
      await runRules({
        dir: depWorld,
        withDirs: [traderDir, baseDir],
        model: scriptedModel([
          {
            toolCalls: [
              {
                name: "translate",
                input: {
                  results: [
                    {
                      rule: 1,
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: { thing: "rope", from: "mara", to: "player" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ]),
      });
      const chk = checkPackages([depWorld], [traderDir, baseDir]);
      expect(chk.exitCode).toBe(0);
      expect(chk.output).toContain("Shop $& Co");
      const cmdMatch = chk.output.match(/run "(covel rules .+)" to review/);
      expect(cmdMatch).toBeTruthy();
      const parsedArgs = splitShellLikeArgs(cmdMatch![1]!).slice(1);
      const execHint = await runCli([...parsedArgs, "--confirm", "all"]);
      expect(execHint.exitCode, execHint.stderr).toBe(0);
      const libAfterHint = buildLibrary([
        loadPackage(readPackageDir(depWorld)),
        loadPackage(readPackageDir(traderDir)),
        loadPackage(readPackageDir(baseDir)),
      ]);
      expect(
        (libAfterHint.items.get("mist-harbor#o1") as OtherItem).effects?.deal
          ?.repeat,
      ).toBe("once");

      // --- Item 11: duplicate effect item display names get disambiguated with item id in listing title ---
      const dupTitleDir = writeWorld(path.join(tmp, "dup-title"), {
        "package.yaml": "kind: world\nid: dup\nlanguage: en-US\nstart: pier\n",
        "rules.md": "---\ntype: rule\n---\n",
        "offers.yaml": [
          "type: offer",
          "items:",
          "  - { id: p1, name: Potion, deal: get it }",
          "  - { id: p2, name: Potion, deal: get it }",
        ].join("\n"),
      });
      const dupList = await runCli(["rules", dupTitleDir, "--with", shopDir]);
      expect(dupList.exitCode).toBe(0);
      expect(dupList.stdout).toBe(
        [
          '1. [untranslated] offer "Potion (p1)": get it',
          '2. [untranslated] offer "Potion (p2)": get it',
        ].join("\n"),
      );

      // --- Item 15: byte-exact no-effects lock before & after confirm, plus byte-exact effects section when confirming rule with 0 or 1 plugin ---
      const exactDir = writeWorld(path.join(tmp, "exact-no-eff"), {
        "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
      });
      await runRules({
        dir: exactDir,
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
      const expectedPendingLock = [
        '# Written by "covel rules". Change the sentence, not this file.',
        "rules:",
        "  - sentence: 雾大时不能开船。",
        "    confirmed: false",
        "    items:",
        "      - type: trigger",
        "        id: fog-ban",
        "        when:",
        "          sky: 雾",
        "        forbid: 开船",
        "",
      ].join("\n");
      expect(readFileSync(path.join(exactDir, LOCK_FILE), "utf-8")).toBe(
        expectedPendingLock,
      );
      await runCli(["rules", exactDir, "--confirm", "all"]);
      expect(readFileSync(path.join(exactDir, LOCK_FILE), "utf-8")).toBe(
        expectedPendingLock.replace("confirmed: false", "confirmed: true"),
      );

      // Effects section stays byte-for-byte identical when confirming only a rule with 0 plugins OR with only 1 of 2 plugins!
      const twoPlugDir = writeWorld(path.join(tmp, "two-plug"), {
        "things.yaml":
          "type: thing\nitems:\n  - { id: coin, name: 铜币, stock: { mara: 20 } }\n  - { id: rope, name: 绳子, stock: { mara: 5 } }\n",
        "rules.md":
          "---\ntype: rule\n---\n- 雾大时不能开船。\n- 晴天时不能停航。\n",
        "items.yaml": [
          "items:",
          "  - { type: quest, id: lens, name: 镜片, steps: [一], reward: 给一枚铜币 }",
          "  - { type: offer, id: buy-rope, name: 绳子, deal: 给一根绳子 }",
        ].join("\n"),
      });
      await runRules({
        dir: twoPlugDir,
        withDirs: [questsDir, shopDir],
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
                          id: "r1",
                          when: { sky: "雾" },
                          forbid: "开船",
                        },
                      ],
                    },
                    {
                      rule: 2,
                      items: [
                        {
                          type: "trigger",
                          id: "r2",
                          when: { sky: "晴" },
                          forbid: "停航",
                        },
                      ],
                    },
                  ],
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
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: { thing: "coin", from: "mara", to: "player" },
                          },
                        ],
                      },
                    },
                    {
                      rule: 2,
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: { thing: "rope", from: "mara", to: "player" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ]),
      });
      const effectsSectionOf = (file: string) => {
        const text = readFileSync(file, "utf-8");
        const idx = text.indexOf("\neffects:\n");
        expect(idx).toBeGreaterThan(-1);
        return text.slice(idx);
      };
      const twoPlugLock = path.join(twoPlugDir, LOCK_FILE);
      const origEffectsSection = effectsSectionOf(twoPlugLock);

      // Confirm rule #1 with NO plugins -> effects section byte-for-byte unchanged!
      expect(
        (await runCli(["rules", twoPlugDir, "--confirm", "1"])).exitCode,
      ).toBe(0);
      expect(effectsSectionOf(twoPlugLock)).toBe(origEffectsSection);

      // Confirm rule #2 with ONLY shopDir (leaving quests unloaded!) -> effects section STILL byte-for-byte unchanged (same [lens, buy-rope] order)!
      expect(
        (
          await runCli([
            "rules",
            twoPlugDir,
            "--with",
            shopDir,
            "--confirm",
            "2",
          ])
        ).exitCode,
      ).toBe(0);
      expect(effectsSectionOf(twoPlugLock)).toBe(origEffectsSection);

      // Post-model corruption before merge refuses to overwrite lock!
      const postCorruptDir = writeWorld(path.join(tmp, "post-corrupt"), {
        "things.yaml":
          "type: thing\nitems:\n  - { id: coin, name: 铜币, stock: { mara: 10 } }\n",
        "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
        "offers.yaml":
          "type: offer\nitems:\n  - { id: o1, name: 甲, deal: 给一枚铜币 }\n",
      });
      const postRes = await runRules({
        dir: postCorruptDir,
        withDirs: [shopDir],
        model: scriptedModel([
          async () => {
            writeFileSync(
              path.join(postCorruptDir, "things.yaml"),
              "items: [",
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
                            id: "fog",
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
          {
            toolCalls: [
              {
                name: "translate",
                input: {
                  results: [
                    {
                      rule: 1,
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: { thing: "coin", from: "mara", to: "player" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ]),
      });
      expect(postRes.exitCode).toBe(1);
      expect(postRes.stderr).toContain("things.yaml");
      expect(existsSync(path.join(postCorruptDir, LOCK_FILE))).toBe(false);

      // Lock held during translate merge phase waits for release, then preserves the concurrent confirmation!
      const lockMergeDir = writeWorld(path.join(tmp, "lock-merge"), {
        "things.yaml":
          "type: thing\nitems:\n  - { id: coin, name: 铜币, stock: { mara: 10 } }\n  - { id: rope, name: 绳子, stock: { mara: 5 } }\n",
        "rules.md": "---\ntype: rule\n---\n",
        "offers.yaml": [
          "type: offer",
          "items:",
          "  - { id: x, name: 甲, deal: 给一枚铜币 }",
          "  - { id: y, name: 乙, deal: 给一根绳子 }",
        ].join("\n"),
      });
      // Seed x as pending, y untranslated.
      writeFileSync(
        path.join(lockMergeDir, LOCK_FILE),
        [
          '# Written by "covel rules". Change the sentence, not this file.',
          "rules: []",
          "effects:",
          "  - item: x",
          "    field: deal",
          "    sentence: 给一枚铜币",
          "    confirmed: false",
          "    effect:",
          "      repeat: once",
          "      do:",
          "        - give:",
          "            thing: coin",
          "            from: mara",
          "            to: player",
          "            count: 1",
          "",
        ].join("\n"),
        "utf-8",
      );
      const mergeRes = await runRules({
        dir: lockMergeDir,
        withDirs: [shopDir],
        model: scriptedModel([
          async () => {
            // Model call is outside the lock, so a concurrent --confirm 1 succeeds immediately!
            const c = await runRules({
              dir: lockMergeDir,
              withDirs: [shopDir],
              confirm: "1",
            });
            expect(c.exitCode).toBe(0);
            // Hold lock briefly past model return so merge must wait for it.
            const extraLock = lockFile(path.join(lockMergeDir, ".covel-rules"));
            setTimeout(() => extraLock.release(), 150);
            return {
              toolCalls: [
                {
                  name: "translate",
                  input: {
                    results: [
                      {
                        rule: 1,
                        effect: {
                          repeat: "once",
                          do: [
                            {
                              give: {
                                thing: "rope",
                                from: "mara",
                                to: "player",
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              ],
            };
          },
        ]),
      });
      expect(mergeRes.exitCode).toBe(0);
      const mergedText = readFileSync(
        path.join(lockMergeDir, LOCK_FILE),
        "utf-8",
      );
      expect(mergedText).toContain("item: x");
      expect(mergedText).toContain("confirmed: true");
      expect(mergedText).toContain("item: y");
      expect(existsSync(path.join(lockMergeDir, ".covel-rules.lock"))).toBe(
        false,
      );
    });

    it("fails clearly after waiting 5 seconds when the package lock stays held (item 3 timeout)", async () => {
      const dir = writeWorld(path.join(makeTempDir(), "lock-timeout"), {
        "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
      });
      const stuck = lockFile(path.join(dir, ".covel-rules"));
      try {
        const res = await runRules({ dir, confirm: "all" });
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("Timed out waiting for package lock");
      } finally {
        stuck.release();
      }
    }, 10_000);

    it("preserves confirmed effects verbatim when a loaded same-id plugin treats the field as text instead of effect (audit-3b #1)", async () => {
      const tmp = makeTempDir();
      const p2Dir = writePlugin(
        path.join(tmp, "p2"),
        [
          "kind: plugin",
          "id: p2",
          "name: Trade",
          "items:",
          "  - type: type",
          "    id: trade",
          "    fields:",
          "      deal: effect",
          "  - type: view",
          "    id: trades",
          "    name: Trades",
          "    list: trade",
          "    show: [name, deal]",
          "    button: { text: Deal, apply: deal }",
        ].join("\n"),
      );
      const p2bDir = writePlugin(
        path.join(tmp, "p2b"),
        [
          "kind: plugin",
          "id: p2",
          "name: Trade",
          "items:",
          "  - type: type",
          "    id: trade",
          "    fields:",
          "      deal: text",
        ].join("\n"),
      );
      const worldDir = writePlugin(
        path.join(tmp, "w"),
        [
          "kind: world",
          "id: w",
          "name: Harbor",
          "language: en-US",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: Pier }",
          "  - { type: character, id: mara, name: Mara, at: pier }",
          "  - { type: thing, id: coin, name: Coin, stock: { mara: 10 } }",
          "  - { type: state, id: fog, name: Fog, value: false }",
          "  - { type: rule, text: Cannot sail when fog is true. }",
          "  - { type: trade, id: y, name: Offer Y, deal: Give 1 coin }",
          "  - { type: trade, id: z, name: Offer Z, deal: Give 2 coins }",
          "  - { type: trade, id: d, name: Offer D, deal: Give 3 coins }",
        ].join("\n"),
      );

      const translateRes = await runRules({
        dir: worldDir,
        withDirs: [p2Dir],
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
                          id: "no-sail",
                          when: { fog: true },
                          forbid: "sail",
                        },
                      ],
                    },
                  ],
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
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: {
                              thing: "coin",
                              from: "mara",
                              to: "player",
                              count: 1,
                            },
                          },
                        ],
                      },
                    },
                    {
                      rule: 2,
                      effect: {
                        repeat: "once",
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
                    {
                      rule: 3,
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: {
                              thing: "coin",
                              from: "mara",
                              to: "player",
                              count: 3,
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ]),
      });
      expect(translateRes.exitCode).toBe(0);
      expect(
        (await runRules({ dir: worldDir, withDirs: [p2Dir], confirm: "all" }))
          .exitCode,
      ).toBe(0);

      const lockBeforeSwap = readFileSync(
        path.join(worldDir, LOCK_FILE),
        "utf-8",
      );

      // Swap to same-id plugin p2b where `deal` is `text` instead of `effect`.
      let swappedCalls = 0;
      const swappedRes = await runRules({
        dir: worldDir,
        withDirs: [p2bDir],
        model: async () => {
          swappedCalls++;
          throw new Error("should not call model");
        },
      });
      expect(swappedRes.exitCode).toBe(0);
      expect(swappedRes.requests).toBe(0);
      expect(swappedCalls).toBe(0);
      expect(readFileSync(path.join(worldDir, LOCK_FILE), "utf-8")).toBe(
        lockBeforeSwap,
      );
      expect(swappedRes.stdout).toContain(
        "3 translated effects are currently inactive",
      );

      // `covel check` with p2b explains the type does not treat the field as an effect and keeps the translation.
      const chkSwapped = checkPackages([worldDir], [p2bDir]);
      expect(chkSwapped.exitCode).toBe(0);
      const nonEffectNotices = chkSwapped.problems.filter(
        (p) =>
          p.level === "notice" &&
          p.message.includes('does not treat field "deal" as an effect') &&
          p.message.includes("has no effect and is kept"),
      );
      expect(nonEffectNotices.map((p) => p.item)).toEqual(["y", "z", "d"]);
      expect(chkSwapped.output).not.toContain("no longer matches any sentence");
      expect(chkSwapped.output).not.toContain("will be removed");

      // Swap back to p2: all 3 effects are still confirmed and active with no problems!
      const restoredList = await runRules({
        dir: worldDir,
        withDirs: [p2Dir],
      });
      expect(restoredList.exitCode).toBe(0);
      expect(restoredList.stdout).toContain('2. [confirmed] trade "Offer Y"');
      expect(restoredList.stdout).toContain('3. [confirmed] trade "Offer Z"');
      expect(restoredList.stdout).toContain('4. [confirmed] trade "Offer D"');

      const chkRestored = checkPackages([worldDir], [p2Dir]);
      expect(chkRestored.exitCode).toBe(0);
      expect(chkRestored.problems).toEqual([]);
      for (const id of ["y", "z", "d"]) {
        const item = chkRestored.library.items.get(`w#${id}`) as OtherItem;
        expect(item.effects?.deal).toBeDefined();
      }
    });

    it("keeps --config across confirm flow, separates numbered confirm example, adds --with to ordinary rule check hints, uses Just confirmed heading, and detects code-bearing plugin consent", async () => {
      const tmp = makeTempDir();
      const cfgPath = path.join(tmp, "my llm.toml");
      const p1Dir = writePlugin(
        path.join(tmp, "p1"),
        "kind: plugin\nid: p1\nname: 插件甲\nitems:\n  - { type: state, id: s1, name: 甲值, value: 0 }\n",
      );
      const p2Dir = writePlugin(
        path.join(tmp, "p2"),
        "kind: plugin\nid: p2\nname: 插件乙\nitems:\n  - { type: state, id: s2, name: 乙值, value: 0 }\n",
      );
      const worldDir = writeWorld(path.join(tmp, "world"), {
        "package.yaml":
          "kind: world\nid: w\nname: 港口\nlanguage: zh-CN\nstart: pier\n",
        "rules.md": [
          "---",
          "type: rule",
          "---",
          "- 玩家拍手时，提醒主持人鼓掌。",
          "- 玩家吹哨时，做未知的事。",
        ].join("\n"),
      });

      // Item 6c: covel check hints for untranslated/missing/pending ordinary rules include BOTH --with plugins!
      const chkUntr = checkPackages([worldDir], [p1Dir, p2Dir]);
      expect(chkUntr.output).toContain(
        `covel rules ${worldDir} --with ${p1Dir} --with ${p2Dir} --model <slot>`,
      );

      // Translate rule #1 (pending) and rule #2 (missing) with --config ->
      // Item 6a & 6b: confirm command carries --config and has NOTHING glued after it; numbered example is on its own line!
      const tr = await runRules({
        dir: worldDir,
        withDirs: [p1Dir, p2Dir],
        configPath: cfgPath,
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
                          id: "clap",
                          event: "玩家拍手",
                          do: [{ tell: "鼓掌" }],
                        },
                      ],
                    },
                    { rule: 2, missing: "缺少对象" },
                  ],
                },
              },
            ],
          },
        ]),
      });
      expect(tr.exitCode, tr.stderr).toBe(0);
      const confirmLine = tr.stdout
        .split("\n")
        .find((l) => l.includes("--confirm all"))!;
      expect(confirmLine).toBe(
        `确认请运行：covel rules ${worldDir} --with ${p1Dir} --with ${p2Dir} --confirm all --config '${cfgPath}'`,
      );
      expect(tr.stdout).toContain("--confirm 1,3");

      // Check hints for pending and missing ordinary rules ALSO include both --with plugins!
      const chkAfterTr = checkPackages([worldDir], [p1Dir, p2Dir]);
      expect(chkAfterTr.output).toContain(
        `covel rules ${worldDir} --with ${p1Dir} --with ${p2Dir}" to review`,
      );
      expect(chkAfterTr.output).toContain(
        `covel rules ${worldDir} --with ${p1Dir} --with ${p2Dir} --model <slot>`,
      );

      // Copy-paste confirm command via runCli -> Item 6a: post-confirm play/next command keeps --config!
      // Item 7a: heading is "刚确认的：" (never "刚生效的")!
      const confirmArgs = splitShellLikeArgs(
        confirmLine.slice(confirmLine.indexOf("covel ") + "covel ".length),
      );
      const confRes = await runCli(confirmArgs);
      expect(confRes.exitCode, confRes.stderr).toBe(0);
      expect(confRes.stdout).toContain("刚确认的：");
      expect(confRes.stdout).not.toContain("刚生效的");
      expect(confRes.stdout).toContain(`--config '${cfgPath}'`);

      // Item 7b: cross-package plugin WITH code/index.js confirmed via covel rules still reports player consent needed!
      const codePlugDir = writePlugin(
        path.join(tmp, "code-plug"),
        [
          "kind: plugin",
          "id: code-plug",
          "name: 带代码扩展",
          "language: zh-CN",
          "needs: [w]",
          "items:",
          "  - { type: rule, text: 玩家拍手时，给码头加分。 }",
        ].join("\n"),
      );
      const { mkdirSync } = await import("node:fs");
      mkdirSync(path.join(codePlugDir, "code"), { recursive: true });
      writeFileSync(
        path.join(codePlugDir, "code", "index.js"),
        "export default {};\n",
      );
      // Add a score state to world for code-plug to modify (places.yaml already defines pier)
      writeFileSync(
        path.join(worldDir, "package.yaml"),
        [
          "kind: world",
          "id: w",
          "name: 港口",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: state, id: score, name: 分数, value: 0 }",
        ].join("\n"),
      );
      writeFileSync(
        path.join(codePlugDir, LOCK_FILE),
        [
          "rules:",
          "  - sentence: 玩家拍手时，给码头加分。",
          "    confirmed: false",
          "    items:",
          "      - type: trigger",
          "        id: add-score",
          "        event: 玩家拍手",
          '        do: [{ add: { "w#score": 1 } }]',
        ].join("\n"),
      );
      const confCodePlug = await runRules({
        dir: codePlugDir,
        withDirs: [worldDir],
        confirm: "all",
      });
      expect(confCodePlug.exitCode, confCodePlug.stderr).toBe(0);
      expect(confCodePlug.stdout).toContain("刚确认的：");
      expect(confCodePlug.stdout).not.toContain("刚生效的");
      expect(confCodePlug.stdout).toContain(
        "会改世界的那几条，开局时还要问玩家同不同意",
      );
    });

    it("rejects covel rules --with <second-world> immediately with exit 1 without writing (fix-9 Rule 2)", async () => {
      const tmp = makeTempDir();
      const w1 = writeWorld(path.join(tmp, "w1"), {
        "package.yaml":
          "kind: world\nid: w1\nname: 世界一\nlanguage: zh-CN\nstart: pier\n",
        "rules.md": "---\ntype: rule\n---\n- 玩家挥手时，提醒主持人回应。\n",
        [LOCK_FILE]: [
          "rules:",
          "  - sentence: 玩家挥手时，提醒主持人回应。",
          "    confirmed: false",
          "    items:",
          "      - type: trigger",
          "        id: wave",
          "        event: 玩家挥手",
          '        do: [{ tell: "回应" }]',
        ].join("\n"),
      });
      const w2 = writeWorld(path.join(tmp, "w2"), {
        "package.yaml":
          "kind: world\nid: w2\nname: 世界二\nlanguage: zh-CN\nstart: pier\n",
      });
      const lockBefore = readFileSync(path.join(w1, LOCK_FILE), "utf-8");

      const conf = await runRules({
        dir: w1,
        withDirs: [w2],
        confirm: "all",
      });
      expect(conf.exitCode).toBe(1);
      expect(conf.stderr).toContain("世界二");
      expect(readFileSync(path.join(w1, LOCK_FILE), "utf-8")).toBe(lockBefore);

      const list = await runRules({ dir: w1, withDirs: [w2] });
      expect(list.exitCode).toBe(1);
      expect(list.stderr).toContain("世界二");
    });

    it("prefixes dash-leading paths with ./ so copy-pasted confirm commands execute without parseArgs ambiguity", async () => {
      const tmp = makeTempDir();
      const origCwd = process.cwd();
      process.chdir(tmp);
      try {
        writeWorld(path.join(tmp, "-my-world"), {
          "package.yaml":
            "kind: world\nid: dash-w\nname: 港口\nlanguage: zh-CN\nstart: pier\n",
          "rules.md": "---\ntype: rule\n---\n- 玩家挥手时，提醒主持人回应。\n",
        });
        writeFileSync(path.join(tmp, "-offline.toml"), "");

        const tr = await runRules({
          dir: "-my-world",
          configPath: "-offline.toml",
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
                            id: "wave",
                            event: "玩家挥手",
                            do: [{ tell: "回应" }],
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
        expect(tr.exitCode, tr.stderr).toBe(0);
        const confirmLine = tr.stdout
          .split("\n")
          .find((l) => l.includes("--confirm all"))!;
        expect(confirmLine).toBe(
          "确认请运行：covel rules ./-my-world --confirm all --config ./-offline.toml",
        );

        // Execute the exact copy-pasted confirm command through runCli!
        const confirmArgs = splitShellLikeArgs(
          confirmLine.slice(confirmLine.indexOf("covel ") + "covel ".length),
        );
        const conf = await runCli(confirmArgs);
        expect(conf.exitCode, conf.stderr).toBe(0);
        expect(conf.stdout).toContain(
          "covel play ./-my-world --config ./-offline.toml",
        );
      } finally {
        process.chdir(origCwd);
      }
    });

    it("aligns inactive plugin, mismatched table row, and inactive effect diagnostics across rules list and confirm without suggesting --with when the plugin is already loaded", async () => {
      const tmp = makeTempDir();
      const worldDir = path.join(tmp, "world");
      const plugDir = path.join(tmp, "quests");
      mkdirSync(worldDir, { recursive: true });
      mkdirSync(plugDir, { recursive: true });

      writeFileSync(
        path.join(plugDir, "package.yaml"),
        [
          "kind: plugin",
          "id: quests",
          "name: 任务插件",
          "items:",
          "  - type: type",
          "    id: quest",
          "    name: 任务",
          "    fields: { steps: [event], goal: text, reward: text }",
        ].join("\n"),
      );
      writeFileSync(
        path.join(worldDir, "package.yaml"),
        "kind: world\nid: isle\nname: 岛\nlanguage: zh-CN\nstart: dock\nsuggests: [quests]\n",
      );
      writeFileSync(
        path.join(worldDir, "items.yaml"),
        [
          "items:",
          "  - { type: place, id: dock, name: 码头 }",
          "  - { type: quests#quest, id: q, name: 灯火, steps: [点灯], reward: 声望加 5 }",
          "  - { type: rule, text: 玩家吹哨时，提醒主持人回应。 }",
        ].join("\n"),
      );
      writeFileSync(
        path.join(worldDir, LOCK_FILE),
        [
          "rules:",
          "  - sentence: 玩家吹哨时，提醒主持人回应。",
          "    confirmed: false",
          "    items:",
          "      - { type: trigger, id: whistle, event: 玩家吹哨, do: [{ tell: 回应 }] }",
          "effects:",
          "  - item: q",
          "    field: reward",
          "    sentence: 声望加 5",
          "    confirmed: true",
          "    effect: { repeat: once, do: [{ tell: ok }] }",
        ].join("\n"),
      );

      // List-only `covel rules` with active plugin whose table changed: reports mismatched row & inactive effect,
      // does NOT tell author to add `--with`!
      const listOnly = await runRules({ dir: worldDir, withDirs: [plugDir] });
      expect(listOnly.exitCode, listOnly.stderr).toBe(0);
      expect(listOnly.stdout).toContain("「灯火」");
      expect(listOnly.stdout).toContain("插件的表对不上");
      expect(listOnly.stdout).not.toContain("用 --with 加上对应插件");

      // `--confirm all` confirms ordinary rule, reports mismatch once, does NOT suggest `--with`!
      const conf1 = await runRules({
        dir: worldDir,
        withDirs: [plugDir],
        confirm: "all",
      });
      expect(conf1.exitCode, conf1.stderr).toBe(0);
      expect(conf1.stdout).toContain("「灯火」");
      expect(conf1.stdout).toContain("插件的表对不上");
      expect(conf1.stdout).not.toContain("用 --with 加上对应插件");

      // Re-running `--confirm all` with nothing new to confirm STILL reports mismatched row without `--with` hint!
      const conf2 = await runRules({
        dir: worldDir,
        withDirs: [plugDir],
        confirm: "all",
      });
      expect(conf2.exitCode, conf2.stderr).toBe(0);
      expect(conf2.stdout).toContain("「灯火」");
      expect(conf2.stdout).toContain("插件的表对不上");
      expect(conf2.stdout).not.toContain("用 --with 加上对应插件");

      // Plugin now needs missing `helper`: list, --model, and --confirm ALL exit 1 immediately without writing!
      writeFileSync(
        path.join(plugDir, "package.yaml"),
        [
          "kind: plugin",
          "id: quests",
          "name: 任务插件",
          "needs: [helper]",
          "items:",
          "  - type: type",
          "    id: quest",
          "    name: 任务",
          "    fields: { steps: [event] }",
        ].join("\n"),
      );
      const listNeeds = await runRules({ dir: worldDir, withDirs: [plugDir] });
      expect(listNeeds.exitCode).toBe(1);
      expect(listNeeds.stderr).toContain("任务插件");
      expect(listNeeds.stderr).toContain("helper");
      expect(listNeeds.stderr).toContain("--with");

      const modelNeeds = await runRules({
        dir: worldDir,
        withDirs: [plugDir],
        model: scriptedModel([]),
      });
      expect(modelNeeds.exitCode).toBe(1);
      expect(modelNeeds.requests).toBe(0);
      expect(modelNeeds.stderr).toContain("helper");

      const confNeeds = await runRules({
        dir: worldDir,
        withDirs: [plugDir],
        confirm: "all",
      });
      expect(confNeeds.exitCode).toBe(1);
      expect(confNeeds.stderr).toContain("helper");
    });

    it("uses assembled library cleanly when covel rules targets a plugin needing a world + parent plugin, and restores consent reminder after confirm (fix-9 #8)", async () => {
      const tmp = makeTempDir();
      const worldDir = writeWorld(path.join(tmp, "isle"), {
        "package.yaml": [
          "kind: world",
          "id: isle",
          "name: 岛",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: state, id: fame, name: 声望, value: 0 }",
        ].join("\n"),
      });
      const parentDir = writePlugin(
        path.join(tmp, "parent"),
        "kind: plugin\nid: parent\nname: 总行会\nneeds: [isle]\n",
      );
      const chDir = writePlugin(
        path.join(tmp, "ch"),
        [
          "kind: plugin",
          "id: ch",
          "name: 行会",
          "language: zh-CN",
          "needs: [isle, parent]",
          "items:",
          "  - { type: rule, text: 敲钟声望加三。 }",
        ].join("\n"),
      );

      // Omitting `isle` causes `parent` to be inactive -> exits 1 immediately naming `parent` and `isle`!
      const missingWorld = await runRules({
        dir: chDir,
        withDirs: [parentDir],
      });
      expect(missingWorld.exitCode).toBe(1);
      expect(missingWorld.stderr).toContain("总行会");
      expect(missingWorld.stderr).toContain("isle");

      // Passing both `isle` and `parent` works cleanly across translate, confirm, and list-only!
      const tr = await runRules({
        dir: chDir,
        withDirs: [worldDir, parentDir],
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
                          id: "ring",
                          event: "敲钟",
                          do: [{ add: { "isle#fame": 3 } }],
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
      expect(tr.exitCode, tr.stderr).toBe(0);
      expect(tr.stdout).not.toContain("stays inactive");

      const conf = await runRules({
        dir: chDir,
        withDirs: [worldDir, parentDir],
        confirm: "all",
      });
      expect(conf.exitCode, conf.stderr).toBe(0);
      expect(conf.stdout).not.toContain("stays inactive");
      expect(conf.stdout).toContain(
        "会改世界的那几条，开局时还要问玩家同不同意",
      );

      const list = await runRules({
        dir: chDir,
        withDirs: [worldDir, parentDir],
      });
      expect(list.exitCode, list.stderr).toBe(0);
      expect(list.stdout).not.toContain("stays inactive");
    });
  });
});

function splitShellLikeArgs(cmd: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < cmd.length) {
    while (i < cmd.length && cmd[i] === " ") i++;
    if (i >= cmd.length) break;
    if (cmd[i] === "'") {
      let j = i + 1;
      let val = "";
      while (j < cmd.length) {
        if (cmd.slice(j, j + 4) === "'\\''") {
          val += "'";
          j += 4;
        } else if (cmd[j] === "'") {
          j++;
          break;
        } else {
          val += cmd[j];
          j++;
        }
      }
      out.push(val);
      i = j;
    } else if (cmd[i] === '"') {
      let j = i + 1;
      let val = "";
      while (j < cmd.length && cmd[j] !== '"') {
        if (cmd[j] === "\\" && j + 1 < cmd.length) {
          val += cmd[j + 1];
          j += 2;
        } else {
          val += cmd[j];
          j++;
        }
      }
      out.push(val);
      i = j + 1;
    } else {
      let j = i;
      while (j < cmd.length && cmd[j] !== " ") j++;
      out.push(cmd.slice(i, j));
      i = j;
    }
  }
  return out;
}
