import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  confirmRules,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  restrictLibrary,
  type OtherItem,
  type TriggerItem,
  type TypeItem,
  type ViewItem,
} from "../src/index.js";
import { formatRuleLock } from "../src/items/index.js";

const files = (map: Record<string, string>) => new Map(Object.entries(map));

const QUEST_PLUGIN = `
kind: plugin
id: quests
items:
  - type: type
    id: quest
    fields:
      steps: [event]
      reward: { kind: effect, optional: true }
  - type: trigger
    id: finish
    each: quest
    event: steps
    do:
      - notice: "完成「{name}」"
      - apply: reward
  - type: view
    id: board
    name: 任务
    list: quest
    show: [name, text, steps, reward]
    button: { text: 领取, apply: reward }
`;

describe("Step 3 reading: fields, item sentences, each/apply/notice, view, lock, stuckTriggers", () => {
  it("parses event, [event], effect and optional effect on type top-level fields and rejects invalid forms", () => {
    const ok = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: p",
          "items:",
          "  - type: type",
          "    id: t1",
          "    fields:",
          "      goal: event",
          "      reward: effect",
          "  - type: type",
          "    id: t2",
          "    fields:",
          "      steps: [event]",
          "      reward: { kind: effect, optional: true }",
        ].join("\n"),
      }),
    );
    expect(ok.problems).toEqual([]);
    const t1 = ok.items.find((i) => i.id === "t1") as TypeItem;
    const t2 = ok.items.find((i) => i.id === "t2") as TypeItem;
    expect(t1.fields.goal).toEqual({
      spec: { kind: "text" },
      optional: false,
      means: "event",
    });
    expect(t1.fields.reward).toEqual({
      spec: { kind: "text" },
      optional: false,
      means: "effect",
    });
    expect(t2.fields.steps).toEqual({
      spec: { kind: "list" },
      optional: false,
      means: "event",
    });
    expect(t2.fields.reward).toEqual({
      spec: { kind: "text" },
      optional: true,
      means: "effect",
    });

    // Rejects: effect with min/max/options/fields, event object form, two event fields,
    // and event/effect inside nested records, states, or ability inputs.
    const bad = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: bad",
          "items:",
          "  - { type: type, id: eff-min, fields: { r: { kind: effect, min: 1 } } }",
          "  - { type: type, id: eff-opts, fields: { r: { kind: effect, options: [a] } } }",
          "  - { type: type, id: eff-fields, fields: { r: { kind: effect, fields: { a: text } } } }",
          "  - { type: type, id: ev-obj, fields: { s: { kind: event, optional: true } } }",
          "  - { type: type, id: two-ev, fields: { a: event, b: [event] } }",
          "  - { type: type, id: nested, fields: { box: { kind: record, fields: { s: event, r: effect } } } }",
          "  - { type: state, id: st-ev, kind: event }",
          "  - { type: state, id: st-rec, value: {}, fields: { r: effect } }",
        ].join("\n"),
      }),
    );
    expect(bad.items).toEqual([]);
    for (const id of [
      "eff-min",
      "eff-opts",
      "eff-fields",
      "ev-obj",
      "two-ev",
      "nested",
      "st-ev",
      "st-rec",
    ]) {
      expect(
        bad.problems.some((p) => p.level === "error" && p.item === id),
        `expected error for ${id}`,
      ).toBe(true);
    }

    // Ability inputs also reject event/effect.
    const okWithCode = loadPackage(
      files({
        "package.yaml": "kind: plugin\nid: p\n",
        "code/index.js": "export default {}",
      }),
    );
    const lib = buildLibrary([okWithCode], {
      code: new Map([
        [
          "p",
          {
            abilities: {
              badAbility: {
                description: "test",
                input: { s: "event", r: "effect" },
                run: () => null,
              },
            },
          },
        ],
      ]),
    });
    expect(lib.abilities.size).toBe(0);
    expect(
      lib.problems.some((p) => p.level === "error" && p.item === "badAbility"),
    ).toBe(true);
  });

  it("validates event/effect sentences on items, hints list syntax on single string in [event], and leaves misfits as material", () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: intro",
          "items:",
          "  - { type: note, id: intro, text: Hi. }",
          "  - { type: quest, id: good, name: Good, steps: [第一步, 第二步], reward: 给 1 币 }",
          "  - { type: quest, id: no-reward, name: NoReward, steps: [唯一一步] }",
          "  - { type: quest, id: str-steps, name: StrSteps, steps: 只写了一句话 }",
          "  - { type: quest, id: empty-steps, name: EmptySteps, steps: [] }",
          `  - { type: quest, id: too-many, name: TooMany, steps: [${Array.from({ length: 21 }, (_, i) => `步${i + 1}`).join(", ")}] }`,
          `  - { type: quest, id: too-long, name: TooLong, steps: ["${"长".repeat(301)}"] }`,
          '  - { type: quest, id: blank-reward, name: BlankReward, steps: [一步], reward: "   " }',
        ].join("\n"),
      }),
    );
    const plugin = loadPackage(files({ "package.yaml": QUEST_PLUGIN }));
    const lib = buildLibrary([world, plugin]);

    expect((lib.items.get("harbor#good") as OtherItem).definedBy).toBe(
      "quests#quest",
    );
    expect((lib.items.get("harbor#no-reward") as OtherItem).definedBy).toBe(
      "quests#quest",
    );
    for (const id of [
      "str-steps",
      "empty-steps",
      "too-many",
      "too-long",
      "blank-reward",
    ]) {
      const item = lib.items.get(`harbor#${id}`) as OtherItem;
      expect(item).toBeDefined();
      expect(item.definedBy).toBeUndefined();
    }
    const strHint = lib.problems.find(
      (p) => p.item === "str-steps" && p.field === "steps",
    );
    expect(strHint?.level).toBe("notice");
    expect(strHint?.hint).toMatch(/list/i);
  });

  it("parses each/apply/notice triggers, rejects forbidden combinations and world usage, and notices unreplaced braces", () => {
    const worldBad = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "start: s",
          "items:",
          "  - { type: note, id: s, text: x }",
          "  - { type: trigger, id: t-each, each: quest, event: steps, do: [{ tell: x }] }",
          "  - { type: trigger, id: t-notice, when: { turn: 1 }, do: [{ notice: hi }] }",
          "  - { type: trigger, id: t-apply, when: { turn: 1 }, do: [{ apply: reward }] }",
        ].join("\n"),
      }),
    );
    expect(worldBad.items.map((i) => i.id)).toEqual(["s"]);
    for (const id of ["t-each", "t-notice", "t-apply"]) {
      const err = worldBad.problems.find(
        (p) => p.level === "error" && p.item === id,
      );
      expect(err).toBeDefined();
      expect(err?.hint).toMatch(/tell.*rule|rule.*tell/);
    }

    const pluginChecks = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: p",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          "  - { type: trigger, id: bad-when, each: quest, event: steps, when: { turn: 1 }, do: [{ notice: ok }] }",
          "  - { type: trigger, id: bad-repeat, each: quest, event: steps, repeat: once, do: [{ notice: ok }] }",
          "  - { type: trigger, id: bad-chance, each: quest, event: steps, chance: 0.5, do: [{ notice: ok }] }",
          "  - { type: trigger, id: bad-forbid, each: quest, event: steps, forbid: no }",
          "  - { type: trigger, id: apply-no-each, when: { turn: 1 }, do: [{ apply: reward }] }",
          `  - { type: trigger, id: long-notice, when: { turn: 1 }, do: [{ notice: "${"a".repeat(301)}" }] }`,
          '  - { type: trigger, id: ok-each, each: quest, event: steps, do: [{ notice: "完成「{name}」和{extra}" }, { apply: reward }] }',
          '  - { type: trigger, id: brace-plain, when: { turn: 1 }, do: [{ notice: "Hi {name}" }] }',
        ].join("\n"),
      }),
    );
    expect(
      pluginChecks.items.filter((i) => i.type === "trigger").map((i) => i.id),
    ).toEqual(["ok-each", "brace-plain"]);
    const okEach = pluginChecks.items.find(
      (i) => i.id === "ok-each",
    ) as TriggerItem;
    expect(okEach.each).toEqual({ type: "quest", event: "steps" });
    expect(okEach.event).toBeUndefined();
    expect(
      pluginChecks.problems.filter(
        (p) =>
          p.level === "notice" &&
          (p.item === "ok-each" || p.item === "brace-plain"),
      ),
    ).toHaveLength(2);
  });

  it("shares type lookup for each, view.list, and matchTypes (own > unique needs, full ref, outside-needs error)", () => {
    const q1 = loadPackage(files({ "package.yaml": QUEST_PLUGIN }));
    const q2 = loadPackage(
      files({
        "package.yaml": QUEST_PLUGIN.replace("id: quests", "id: quests2"),
      }),
    );
    const consumerOk = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "needs: [quests]",
          "items:",
          '  - { type: trigger, id: cheer, each: quest, event: steps, do: [{ notice: "Yay {name}" }] }',
          "  - { type: view, id: v, name: V, list: quest, show: [name, steps], button: { text: Go, apply: reward } }",
        ].join("\n"),
      }),
    );
    const libOk = buildLibrary([q1, consumerOk]);
    expect(libOk.problems.filter((p) => p.level === "error")).toEqual([]);
    expect((libOk.items.get("ext#cheer") as TriggerItem).each?.type).toBe(
      "quests#quest",
    );
    expect((libOk.items.get("ext#v") as ViewItem).list).toBe("quests#quest");

    // Outside needs fails for both bare name and full ref.
    const consumerNoNeed = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: no-need",
          "items:",
          '  - { type: trigger, id: bare, each: quest, event: steps, do: [{ notice: "x" }] }',
          '  - { type: trigger, id: full, each: "quests#quest", event: steps, do: [{ notice: "x" }] }',
          "  - { type: view, id: v, name: V, list: quest, show: [name] }",
        ].join("\n"),
      }),
    );
    const libNoNeed = buildLibrary([q1, consumerNoNeed]);
    expect(libNoNeed.items.has("no-need#bare")).toBe(false);
    expect(libNoNeed.items.has("no-need#full")).toBe(false);
    expect(libNoNeed.items.has("no-need#v")).toBe(false);
    expect(
      libNoNeed.problems.filter(
        (p) => p.level === "error" && p.package === "no-need",
      ),
    ).toHaveLength(3);

    // Ambiguous bare name across two needed packages fails; full name succeeds.
    const consumerAmbig = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ambig",
          "needs: [quests, quests2]",
          "items:",
          '  - { type: trigger, id: bare, each: quest, event: steps, do: [{ notice: "x" }] }',
          '  - { type: trigger, id: exact, each: "quests2#quest", event: steps, do: [{ notice: "x" }] }',
        ].join("\n"),
      }),
    );
    const libAmbig = buildLibrary([q1, q2, consumerAmbig]);
    expect(libAmbig.items.has("ambig#bare")).toBe(false);
    expect(libAmbig.items.has("ambig#exact")).toBe(true);
    expect(
      libAmbig.problems.some(
        (p) => p.item === "bare" && p.message.includes("several packages"),
      ),
    ).toBe(true);

    // View rejects secret, unknown fields, duplicate show, and non-effect button.apply.
    const badView = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: bv",
          "needs: [quests]",
          "items:",
          "  - { type: view, id: v-extra, list: quest, show: [name], extra: 1 }",
          "  - { type: view, id: v-dup, list: quest, show: [name, name] }",
          "  - { type: view, id: v-btn, list: quest, show: [name], button: { text: Go, apply: steps } }",
        ].join("\n"),
      }),
    );
    const libBadView = buildLibrary([q1, badView]);
    for (const id of ["v-extra", "v-dup", "v-btn"]) {
      expect(libBadView.items.has(`bv#${id}`)).toBe(false);
      expect(
        libBadView.problems.some((p) => p.level === "error" && p.item === id),
      ).toBe(true);
    }
    const secretView = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: sv",
          "needs: [quests]",
          "items:",
          "  - { type: view, id: v-secret, secret: true, list: quest, show: [name] }",
        ].join("\n"),
      }),
    );
    expect(secretView.items).toEqual([]);
    expect(secretView.problems).toMatchObject([
      { level: "error", item: "v-secret" },
    ]);
  });

  it("handles lock effects strictly, preserves effects on rule lock rewrites, matches after/sentence, and updates stuckTriggers", () => {
    // 1. formatRuleLock without effects matches exact legacy format.
    const noEffYaml = formatRuleLock({
      rules: [{ sentence: "雾大时不能开船。", missing: "无" }],
      effects: [],
    });
    expect(noEffYaml).not.toContain("effects:");

    const worldBase = [
      "kind: world",
      "id: harbor",
      "start: pier",
      "items:",
      "  - { type: place, id: pier, name: 码头 }",
      "  - { type: state, id: gate, value: false, by: owner }",
      "  - { type: state, id: dead, value: false, by: owner }",
      "  - { type: trigger, id: wait-gate, when: { gate: true }, do: [{ tell: 开了 }] }",
      "  - type: quest",
      "    id: lens",
      "    name: 裂开的镜片",
      "    steps: [看到裂痕]",
      "    reward: 打开大门",
      "  - type: quest",
      "    id: stuck-q",
      "    name: 卡住的任务",
      "    steps: [卡住]",
      "    reward: 等死锁",
    ].join("\n");

    const goodLock = formatRuleLock({
      rules: [
        {
          sentence: "测试规则。",
          confirmed: false,
          items: [
            {
              type: "trigger",
              id: "r1",
              when: { turn: 2 },
              do: [{ tell: "hi" }],
            },
          ],
        },
      ],
      effects: [
        {
          item: "lens",
          field: "reward",
          sentence: "打开大门",
          after: "steps",
          confirmed: true,
          effect: { repeat: "once", do: [{ set: { gate: true } }] },
        },
        {
          item: "stuck-q",
          field: "reward",
          sentence: "等死锁",
          after: "steps",
          confirmed: true,
          effect: {
            when: { dead: true },
            repeat: "once",
            do: [{ tell: "never" }],
          },
        },
      ],
    });

    const qPlugin = loadPackage(files({ "package.yaml": QUEST_PLUGIN }));

    // 2. Rules lock rewrite (confirmRules / mergeRuleLock) keeps effects intact!
    const pkgFiles = files({
      "package.yaml": worldBase,
      "rules.md": "---\ntype: rule\n---\n- 测试规则。\n",
      [LOCK_FILE]: goodLock,
    });
    const confirmed = confirmRules(pkgFiles, "all", [qPlugin]);
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.lockYaml).toContain("effects:");
      expect(confirmed.package.effects).toHaveLength(2);
    }
    const merged = mergeRuleLock({
      files: pkgFiles,
      withPackages: [qPlugin],
      translations: new Map(),
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.package.effects).toHaveLength(2);
    }

    // 3. buildLibrary matches effects, resolves stuckTriggers (wait-gate is NOT stuck because
    // lens.reward sets gate; stuck-q.reward IS reported as stuck because dead is never set).
    const loadedWorld = loadPackage(pkgFiles);
    const lib = buildLibrary([loadedWorld, qPlugin]);
    expect(lib.problems.filter((p) => p.level === "error")).toEqual([]);
    const lens = lib.items.get("harbor#lens") as OtherItem;
    expect(lens.effects?.reward?.repeat).toBe("once");
    expect(lib.problems.some((p) => p.item === "wait-gate")).toBe(false);
    expect(
      lib.problems.some(
        (p) =>
          p.level === "notice" && p.item === "stuck-q" && p.field === "reward",
      ),
    ).toBe(true);

    // restrictLibrary strips effects so plugin code never sees them.
    const restricted = restrictLibrary(lib, () => true);
    expect(
      (restricted.items.get("harbor#lens") as OtherItem).effects,
    ).toBeUndefined();

    // 4. Without the defining plugin, item + sentence are intact -> NO error and NO stale notice!
    const libAlone = buildLibrary([loadedWorld]);
    expect(libAlone.problems.filter((p) => p.level === "error")).toEqual([]);
    expect(
      libAlone.problems.some((p) => p.message.includes("no longer matches")),
    ).toBe(false);

    // 5. Swapped to a same-name type where `steps` is a plain list (not [event]) -> after mismatch -> effect inactive!
    const fakeQuestPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: fake-quests",
          "items:",
          "  - type: type",
          "    id: quest",
          "    fields:",
          "      steps: list",
          "      reward: effect",
        ].join("\n"),
      }),
    );
    const libSwapped = buildLibrary([loadedWorld, fakeQuestPlugin]);
    expect(
      (libSwapped.items.get("harbor#lens") as OtherItem).effects,
    ).toBeUndefined();
    expect(
      libSwapped.problems.some(
        (p) =>
          p.level === "notice" &&
          p.item === "lens" &&
          p.message.includes("does not match type"),
      ),
    ).toBe(true);

    // 6. Sentence changed / field changed / unconfirmed / broken lock!
    const changedWorld = loadPackage(
      files({
        "package.yaml": worldBase.replace("打开大门", "打开另一扇门"),
        [LOCK_FILE]: goodLock,
      }),
    );
    const libChanged = buildLibrary([changedWorld, qPlugin]);
    expect(
      (libChanged.items.get("harbor#lens") as OtherItem).effects,
    ).toBeUndefined();
    expect(
      libChanged.problems.some(
        (p) =>
          p.level === "notice" &&
          p.item === "lens" &&
          p.message.includes("not translated"),
      ),
    ).toBe(true);
    expect(
      libChanged.problems.some(
        (p) =>
          p.level === "notice" &&
          p.file === LOCK_FILE &&
          p.message.includes("no longer matches any sentence"),
      ),
    ).toBe(true);

    // Unconfirmed effect -> notice, inactive.
    const unconfirmedWorld = loadPackage(
      files({
        "package.yaml": worldBase,
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "lens",
              field: "reward",
              sentence: "打开大门",
              after: "steps",
              confirmed: false,
              effect: { repeat: "once", do: [{ set: { gate: true } }] },
            },
          ],
        }),
      }),
    );
    const libUnconf = buildLibrary([unconfirmedWorld, qPlugin]);
    expect(
      (libUnconf.items.get("harbor#lens") as OtherItem).effects,
    ).toBeUndefined();
    expect(
      libUnconf.problems.some(
        (p) =>
          p.level === "notice" &&
          p.item === "lens" &&
          p.message.includes("not confirmed"),
      ),
    ).toBe(true);

    // Broken lock (missing `repeat` on effect) invalidates the WHOLE lock including confirmed rules!
    const brokenLockWorld = loadPackage(
      files({
        "package.yaml": worldBase,
        "rules.md": "---\ntype: rule\n---\n- 测试规则。\n",
        [LOCK_FILE]: [
          "rules:",
          "  - sentence: 测试规则。",
          "    confirmed: true",
          "    items:",
          "      - { type: trigger, id: r1, when: { turn: 2 }, do: [{ tell: hi }] }",
          "effects:",
          "  - item: lens",
          "    field: reward",
          "    sentence: 打开大门",
          "    confirmed: true",
          "    effect:",
          "      do: [{ set: { gate: true } }]",
        ].join("\n"),
      }),
    );
    expect(
      brokenLockWorld.problems.some(
        (p) => p.level === "error" && p.file === LOCK_FILE,
      ),
    ).toBe(true);
    expect(brokenLockWorld.effects).toEqual([]);
    expect(brokenLockWorld.rules[0]?.status).toBe("untranslated");
    expect(brokenLockWorld.items.some((i) => i.id === "r1")).toBe(false);
  });
});
