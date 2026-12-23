import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  confirmRules,
  extendLibrary,
  foldLog,
  formatRuleListing,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  MINE,
  openGame,
  PLAYER,
  thingCount,
  translateRules,
  type CharacterItem,
  type GameStore,
  type Json,
  type LoadedPackage,
  type PendingConsent,
  type ThingItem,
} from "../src/index.js";
import { assembleLibrary, formatRuleLock } from "../src/items/index.js";
import { Draft, EMPTY_STATE } from "../src/state/index.js";
import {
  executeTriggerOutcome,
  heldEventTriggers,
  runConditionTriggers,
  runHeldNonEventTriggers,
} from "../src/triggers/index.js";
import { handleSettle } from "../src/agents/settle.js";
import { memoryStore, scriptedModel, silentJudge } from "../src/testing.js";
import { keep } from "./helpers.js";

const files = (map: Record<string, string>) => new Map(Object.entries(map));

describe("Step 5: reserved mine, packages lifecycle, and brought retention", () => {
  it("rejects reserved package id mine in manifest, needs, and suggests", () => {
    const asId = loadPackage(
      files({
        "package.yaml": `kind: plugin\nid: ${MINE}\n`,
      }),
    );
    expect(asId.info).toBeUndefined();
    expect(asId.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        field: "id",
        message: `package id "${MINE}" is reserved`,
      }),
    );

    const asNeed = loadPackage(
      files({
        "package.yaml": `kind: plugin\nid: p\nneeds: [${MINE}]\n`,
      }),
    );
    expect(asNeed.info).toBeUndefined();
    expect(asNeed.problems).toContainEqual(
      expect.objectContaining({ level: "error", field: "needs" }),
    );

    const asSuggest = loadPackage(
      files({
        "package.yaml": `kind: world\nid: w\nstart: a\nsuggests: [${MINE}]\nitems:\n  - { type: note, id: a, text: hi }\n`,
      }),
    );
    expect(asSuggest.info?.suggests).toEqual([]);
    expect(asSuggest.problems).toContainEqual(
      expect.objectContaining({ level: "notice", field: "suggests" }),
    );
  });

  it("retains brought entities across uninstall, pins opening stock/at on reinstall, keeps absent holders' shares, unlocks uninstalled things, and rolls back on undo", async () => {
    const worldV1 = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: place, id: tower, name: 灯塔 }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
        ].join("\n"),
      }),
    );
    const extV1 = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "needs: [harbor]",
          "items:",
          "  - { type: place, id: cellar, name: 地下室 }",
          "  - { type: character, id: elder, name: 老人, at: cellar }",
          '  - { type: thing, id: arrow, name: 信号箭, stock: { "harbor#mara": 4 }, by: owner }',
          "  - { type: thing, id: secret-key, name: 暗钥, secret: true, stock: { elder: 1 } }",
          "  - { type: state, id: fog, name: 雾, value: false }",
        ].join("\n"),
      }),
    );
    // Another plugin referencing ext's restored character & place without needing `ext`
    const bystander = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: bystander",
          "items:",
          '  - { type: character, id: visitor, name: 访客, at: "ext#cellar" }',
          '  - { type: thing, id: scarf, name: 围巾, stock: { "ext#elder": 1 } }',
        ].join("\n"),
      }),
    );
    // Plugin depending on `ext` via `needs` (must NOT activate once `ext` is uninstalled)
    const depOnExt = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: dep",
          "needs: [ext]",
          "items:",
          "  - { type: note, id: n, text: needs ext }",
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    const g1 = await openGame({
      id: "brought-game",
      packages: [worldV1, extV1],
      store,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("开场")]),
        judge: silentJudge,
      },
    });
    await (
      await g1.start()
    ).settled;

    // World items are NOT in `brought`; only ext's character/place/thing are.
    const entries1 = (await store.read("brought-game")).entries;
    const pkgEv1 = entries1.find((e) => e.event.type === "packages")!;
    if (pkgEv1.event.type !== "packages") throw new Error("expected packages");
    expect(pkgEv1.event.brought.map((i) => i.ref).sort()).toEqual([
      "ext#arrow",
      "ext#cellar",
      "ext#elder",
      "ext#secret-key",
    ]);
    expect(pkgEv1.event.mine).toEqual([]);

    // Reopen WITHOUT `ext`, WITH `bystander` and `dep`:
    // - ext#arrow is unlocked (byOwner=false), so host can hand 1 from mara to player!
    // - ext#secret-key stays secret!
    // - ext#fog state is NOT restored; `dep` stays inactive!
    // - bystander's `at: ext#cellar` and `stock: { ext#elder: 1 }` resolve cleanly!
    const g2 = await openGame({
      id: "brought-game",
      packages: [worldV1, bystander, depOnExt],
      store,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    {
                      thing: "ext#arrow",
                      from: "harbor#mara",
                      to: "player",
                      count: 1,
                    },
                  ],
                  why: "递箭",
                },
              },
            ],
          },
          "玛拉给了你一支信号箭。",
        ]),
        keeper: scriptedModel([keep("递箭")]),
        judge: silentJudge,
      },
    });
    expect(g2.library.packages.map((p) => p.id).sort()).toEqual([
      "bystander",
      "harbor",
    ]);
    expect(g2.library.items.has("ext#fog")).toBe(false);
    expect(g2.library.items.has("dep#n")).toBe(false);
    expect((g2.library.items.get("ext#arrow") as ThingItem).byOwner).toBe(
      false,
    );
    expect(g2.library.items.get("ext#secret-key")?.secret).toBe(true);
    expect(
      (g2.library.items.get("bystander#visitor") as CharacterItem).at,
    ).toBe("ext#cellar");
    expect(
      (g2.library.items.get("bystander#scarf") as ThingItem).stock,
    ).toEqual({
      "ext#elder": 1,
    });

    await (
      await g2.play([{ text: "向玛拉要一支箭" }])
    ).settled;
    expect(g2.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["ext#arrow", 1],
    ]);
    expect(g2.view().things.some((t) => t.thing.ref === "ext#secret-key")).toBe(
      false,
    );

    // Now world upgrades and REMOVES `mara`! `ext#arrow` MUST NOT vanish:
    // player still holds 1, and absent `harbor#mara` still has 3 recorded under her ref.
    const worldNoMara = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: place, id: tower, name: 灯塔 }",
        ].join("\n"),
      }),
    );
    const g3 = await openGame({
      id: "brought-game",
      packages: [worldNoMara],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const arrowRestored = g3.library.items.get("ext#arrow") as ThingItem;
    expect(arrowRestored).toBeDefined();
    expect(g3.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["ext#arrow", 1],
    ]);
    const st3 = foldLog((await store.read("brought-game")).entries);
    expect(thingCount(arrowRestored, PLAYER, st3)).toBe(1);
    expect(thingCount(arrowRestored, "harbor#mara", st3)).toBe(3);

    // Reinstall `ext` with DIFFERENT stock (10 instead of 4, and 1 instead of 4) and different `at` (tower):
    // Opening stock MUST stay pinned at 4, starting place pinned at cellar, and `byOwner: true` restored!
    for (const newCount of [10, 1]) {
      const extUpdated = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext",
            "needs: [harbor]",
            "items:",
            "  - { type: place, id: cellar, name: 地下室 }",
            '  - { type: character, id: elder, name: 老人, at: "harbor#tower" }',
            `  - { type: thing, id: arrow, name: 信号箭, stock: { "harbor#pier": ${newCount} }, by: owner }`,
            "  - { type: state, id: fog, name: 雾, value: false }",
          ].join("\n"),
        }),
      );
      const gRe = await openGame({
        id: "brought-game",
        packages: [worldV1, extUpdated],
        store,
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const arrowRe = gRe.library.items.get("ext#arrow") as ThingItem;
      expect(arrowRe.byOwner).toBe(true);
      expect(arrowRe.stock).toEqual({ "harbor#mara": 4 });
      expect(thingCount(arrowRe, "harbor#mara", st3)).toBe(3);
      expect(thingCount(arrowRe, PLAYER, st3)).toBe(1);
      expect((gRe.library.items.get("ext#elder") as CharacterItem).at).toBe(
        "ext#cellar",
      );
    }

    // Undo back to turn 1 drops Turn 2's brought (`bystander#visitor`, `bystander#scarf`)!
    await g3.undo(1);
    expect(g3.library.items.has("bystander#visitor")).toBe(false);
    expect(g3.library.items.has("bystander#scarf")).toBe(false);
    expect(g3.library.items.has("ext#arrow")).toBe(true);
    // Undo back to turn 0 drops ext's brought too!
    await g3.undo(0);
    expect(g3.library.items.has("ext#arrow")).toBe(false);
  });

  it("keeps the world active when a plugin collides with the world id in openGame", async () => {
    const world = loadPackage(
      files({
        "package.yaml":
          "kind: world\nid: harbor\nstart: pier\nitems:\n  - { type: place, id: pier }\n",
      }),
    );
    const collider = loadPackage(
      files({
        "package.yaml":
          "kind: plugin\nid: harbor\nitems:\n  - { type: note, id: evil, text: clash }\n",
      }),
    );
    const game = await openGame({
      id: "id-clash",
      packages: [world, collider],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(game.library.packages.map((p) => p.id)).toEqual(["harbor"]);
    expect(game.library.items.has("harbor#pier")).toBe(true);
    expect(game.library.items.has("harbor#evil")).toBe(false);
    expect(game.library.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: 'duplicate package id "harbor"',
      }),
    );
    // Standalone buildLibrary still rejects duplicate ids for static checks.
    const staticLib = buildLibrary([world, collider]);
    expect(staticLib.packages).toEqual([]);
  });

  it("allows extension triggers/effects to write public locked items in needs, refuses secrets without leaking names to players, and keeps functions blocked from foreign locked items", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
          "  - { type: state, id: oil, name: 灯油, value: 40, by: owner }",
          "  - { type: state, id: vault-code, name: 暗室密码, value: 0, secret: true }",
          "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 }, by: owner }",
          "  - { type: thing, id: secret-scroll, name: 密卷, stock: { mara: 1 }, secret: true }",
        ].join("\n"),
      }),
    );
    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "needs: [harbor]",
          "items:",
          "  - type: trigger",
          "    id: drain-and-pay",
          "    when: { turn: 1 }",
          "    repeat: once",
          "    do:",
          '      - add: { "harbor#oil": -5 }',
          '      - give: { thing: "harbor#coin", from: "harbor#mara", to: player, count: 2 }',
          "  - type: trigger",
          "    id: bad-secret-state",
          "    when: { turn: 1 }",
          '    do: [{ set: { "harbor#vault-code": 9 } }]',
          "  - type: trigger",
          "    id: bad-secret-thing",
          "    when: { turn: 1 }",
          '    do: [{ give: { thing: "harbor#secret-scroll", from: "harbor#mara", to: player } }]',
        ].join("\n"),
        "code/index.js": "export default {}",
      }),
    );

    let funcErr = "";
    const game = await openGame({
      id: "cross-write",
      packages: [world, ext],
      code: new Map([
        [
          "ext",
          {
            async onTurnEnd(ctx) {
              try {
                await ctx.change({
                  state: "harbor#oil",
                  add: -10,
                  why: "code try",
                });
              } catch (e) {
                funcErr = e instanceof Error ? e.message : String(e);
              }
            },
          },
        ],
      ]),
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("开场")]),
        judge: silentJudge,
      },
    });

    // Player-facing problems redact foreign secret refs to "target is not available"!
    const extProblems = game.library.problems.filter(
      (p) => p.package === "ext",
    );
    expect(extProblems.length).toBe(2);
    for (const p of extProblems) {
      expect(p.level).toBe("error");
      expect(p.message).toBe("target is not available");
      expect(JSON.stringify(p)).not.toMatch(
        /vault-code|暗室密码|secret-scroll|密卷/,
      );
    }
    expect(game.library.items.has("ext#bad-secret-state")).toBe(false);
    expect(game.library.items.has("ext#bad-secret-thing")).toBe(false);
    // Extension stays inactive until agreed; agreeing activates its valid trigger.
    expect(game.library.items.has("ext#drain-and-pay")).toBe(false);
    expect(await game.agree(game.pending())).toEqual({ ok: true });
    expect(game.library.items.has("ext#drain-and-pay")).toBe(true);

    await (
      await game.start()
    ).settled;
    // Trigger succeeded on both locked state and locked thing; function onTurnEnd was refused!
    expect(game.view().values["harbor#oil"]).toBe(35);
    expect(game.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["harbor#coin", 2],
    ]);
    expect(funcErr).toContain("by: owner");
  });

  it("validates replaces targets strictly and hides secret world triggers", () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: state, id: oil, value: 40 }",
          "  - type: trigger",
          "    id: pub-rule",
          "    event: player returns the lamp",
          "    repeat: once",
          "    do: [{ add: { oil: 5 } }]",
          "  - type: trigger",
          "    id: hidden-vault-trap",
          "    name: 暗室机关",
          "    secret: true",
          "    event: player touches the idol",
          "    do: [{ add: { oil: -10 } }]",
          "  - type: trigger",
          "    id: world-bad-replaces",
          '    replaces: "other#rule"',
          "    do: [{ add: { oil: 1 } }]",
        ].join("\n"),
      }),
    );
    expect(world.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        field: "replaces",
        message: 'a world package cannot use "replaces" in a trigger',
      }),
    );

    const otherPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: other",
          "items:",
          "  - { type: state, id: flag, value: false }",
          "  - type: trigger",
          "    id: plug-rule",
          "    when: { flag: true }",
          "    do: [{ set: { flag: false } }]",
        ].join("\n"),
      }),
    );

    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "needs: [harbor, other]",
          "items:",
          "  - { type: state, id: own, value: 0 }",
          "  - type: trigger",
          "    id: self-target",
          '    replaces: "ext#own-t"',
          "    do: [{ add: { own: 1 } }]",
          "  - type: trigger",
          "    id: step-target",
          '    replaces: "harbor#q.steps.1"',
          "    do: [{ add: { own: 1 } }]",
          "  - type: trigger",
          "    id: plug-target",
          '    replaces: "other#plug-rule"',
          "    do: [{ add: { own: 1 } }]",
          "  - type: trigger",
          "    id: secret-target",
          '    replaces: "harbor#hidden-vault-trap"',
          "    do: [{ add: { own: 1 } }]",
          "  - type: trigger",
          "    id: missing-target",
          '    replaces: "harbor#removed-in-v2"',
          "    do: [{ add: { own: 1 } }]",
          "  - type: trigger",
          "    id: non-trigger-target",
          '    replaces: "harbor#oil"',
          "    do: [{ add: { own: 1 } }]",
          "  - type: trigger",
          "    id: dup-a",
          '    replaces: "harbor#pub-rule"',
          "    do: [{ add: { own: 1 } }]",
          "  - type: trigger",
          "    id: dup-b",
          '    replaces: "harbor#pub-rule"',
          "    do: [{ add: { own: 2 } }]",
        ].join("\n"),
      }),
    );
    const lib = buildLibrary([world, otherPlugin, ext]);
    const extProbs = lib.problems.filter((p) => p.package === "ext");

    // Self & dotted step target rejected at load time
    expect(extProbs).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "self-target",
        field: "replaces",
      }),
    );
    expect(extProbs).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "step-target",
        field: "replaces",
      }),
    );
    // Plugin target rejected
    expect(extProbs).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "plug-target",
        field: "replaces",
      }),
    );
    // Secret world trigger rejected without leaking its name or id
    const secretProb = extProbs.find((p) => p.item === "secret-target");
    expect(secretProb).toEqual(
      expect.objectContaining({
        level: "error",
        field: "replaces",
        message: "target is not available",
      }),
    );
    expect(JSON.stringify(secretProb)).not.toMatch(
      /hidden-vault-trap|暗室机关/,
    );
    // Missing target gives notice and skips only that trigger
    expect(extProbs).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "missing-target",
        field: "replaces",
      }),
    );
    // Non-trigger target rejected
    expect(extProbs).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "non-trigger-target",
        field: "replaces",
      }),
    );
    // Duplicate replaces in same package rejected (both dropped, original untouched)
    expect(
      extProbs.filter(
        (p) =>
          p.level === "error" && (p.item === "dup-a" || p.item === "dup-b"),
      ),
    ).toHaveLength(2);
    expect(lib.triggers.get("harbor#pub-rule")?.package).toBe("harbor");
    // Extension itself remains active despite the missing-target notice
    expect(lib.items.has("ext#own")).toBe(true);

    // Relaxing repeat: once is rejected
    const relaxExt = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: relax",
          "needs: [harbor]",
          "items:",
          "  - type: trigger",
          "    id: r",
          '    replaces: "harbor#pub-rule"',
          "    repeat: every-turn",
          '    do: [{ tell: "again" }]',
        ].join("\n"),
      }),
    );
    const relaxLib = buildLibrary([world, relaxExt]);
    expect(relaxLib.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        package: "relax",
        field: "repeat",
      }),
    );
    expect(relaxLib.triggers.get("harbor#pub-rule")?.package).toBe("harbor");
  });

  it("replaces keeps original ref for bookkeeping, uses extension permissions, preserves inherited world when, and prevents double-firing on swap", () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
          "  - { type: state, id: lies, value: 0, secret: true, by: owner }",
          "  - { type: state, id: tide, value: high }",
          "  - { type: state, id: reward, value: 0, by: owner }",
          "  - { type: thing, id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }",
          "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 }, by: owner }",
          "  - type: trigger",
          "    id: count-lie",
          "    event: player tells a lie",
          "    do: [{ add: { lies: 1 } }]",
          "  - type: trigger",
          "    id: third-lie",
          "    when: { lies: { min: 3 } }",
          "    repeat: once",
          "    do: [{ give: { thing: key, from: mara, to: player } }]",
          "  - type: trigger",
          "    id: high-tide",
          "    when: { tide: high }",
          "    do: [{ add: { reward: 1 } }]",
        ].join("\n"),
      }),
    );
    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "needs: [harbor]",
          "items:",
          "  - { type: state, id: own-lock, value: 0, by: owner }",
          "  - type: trigger",
          "    id: alt-third-lie",
          '    replaces: "harbor#third-lie"',
          "    do:",
          '      - give: { thing: "harbor#coin", from: "harbor#mara", to: player, count: 2 }',
          "      - add: { own-lock: 1 }",
          "  - type: trigger",
          "    id: alt-high-tide",
          '    replaces: "harbor#high-tide"',
          '    do: [{ add: { "harbor#reward": 10 } }]',
        ].join("\n"),
      }),
    );

    const worldOnly = assembleLibrary([world]).library;
    const withExt = assembleLibrary([world, ext], {
      replacing: {
        "harbor#third-lie": "ext",
        "harbor#high-tide": "ext",
      },
    }).library;

    // Replaced trigger occupies original ref, not ext#alt-third-lie, and survives extendLibrary
    expect(withExt.triggers.has("ext#alt-third-lie")).toBe(false);
    expect(withExt.triggers.get("harbor#third-lie")?.package).toBe("ext");
    expect(withExt.triggers.get("harbor#third-lie")?.whenPackage).toBe(
      "harbor",
    );
    expect(withExt.triggers.get("harbor#third-lie")?.repeat).toBe("once");
    const extended = extendLibrary(withExt, [
      {
        type: "character",
        ref: "session#npc",
        package: "session",
        id: "npc",
        name: "NPC",
        text: "",
        secret: false,
        playable: false,
        keys: [],
        data: {},
      },
    ]);
    expect(extended.triggers.get("harbor#third-lie")?.package).toBe("ext");
    expect(extended.triggers.has("ext#alt-third-lie")).toBe(false);

    // 1. Counting rule reaches 2 lies under world, then ext replaces third-lie:
    //    3rd lie fires ext's outcome (writing world locked coin + ext locked own-lock) ONCE!
    const d1 = new Draft(worldOnly, EMPTY_STATE, 1);
    const countLie = worldOnly.triggers.get("harbor#count-lie")!;
    executeTriggerOutcome(countLie, 0, d1, () => 0);
    runConditionTriggers(d1, () => 0);
    const d2 = new Draft(worldOnly, d1.state, 2);
    executeTriggerOutcome(countLie, 0, d2, () => 0);
    runConditionTriggers(d2, () => 0);
    expect(d2.state.values.get("harbor#lies")).toBe(2);
    expect(d2.state.values.get("harbor#reward")).toBe(1); // high-tide fired once on turn 1

    // Turn 3 with ext replacing BOTH third-lie and high-tide:
    // - high-tide is STILL true, armed is STILL false -> must NOT re-fire!
    // - 3rd lie triggers ext's replacement of third-lie -> 2 coins + own-lock = 1, key untouched!
    const d3 = new Draft(withExt, d2.state, 3);
    runConditionTriggers(d3, () => 0);
    expect(d3.state.values.get("harbor#reward")).toBe(1);
    executeTriggerOutcome(
      withExt.triggers.get("harbor#count-lie")!,
      0,
      d3,
      () => 0,
    );
    runConditionTriggers(d3, () => 0);
    expect(d3.state.values.get("harbor#lies")).toBe(3);
    expect(d3.state.values.get("ext#own-lock")).toBe(1);
    expect(
      thingCount(
        withExt.items.get("harbor#coin") as ThingItem,
        PLAYER,
        d3.state,
      ),
    ).toBe(2);
    expect(
      thingCount(
        withExt.items.get("harbor#key") as ThingItem,
        PLAYER,
        d3.state,
      ),
    ).toBe(0);

    // Turn 4: uninstall ext (back to worldOnly).
    // - third-lie is repeat: once and already firedEver -> world's key must NOT fire!
    // - high-tide is still true -> must NOT re-fire on uninstall either!
    const d4 = new Draft(worldOnly, d3.state, 4);
    runConditionTriggers(d4, () => 0);
    expect(d4.state.values.get("harbor#reward")).toBe(1);
    expect(
      thingCount(
        worldOnly.items.get("harbor#key") as ThingItem,
        PLAYER,
        d4.state,
      ),
    ).toBe(0);

    // Drop tide to low (resets armed), then raise back to high -> fires world's +1 once.
    d4.change(
      { kind: "host" },
      { state: "harbor#tide", set: "low", why: "ebb" },
    );
    runConditionTriggers(d4, () => 0);
    expect(d4.state.triggers.get("harbor#high-tide")?.armed).toBe(true);
    const d5 = new Draft(worldOnly, d4.state, 5);
    d5.change(
      { kind: "host" },
      { state: "harbor#tide", set: "high", why: "flow" },
    );
    runConditionTriggers(d5, () => 0);
    expect(d5.state.values.get("harbor#reward")).toBe(2);
  });

  it("freezes held triggers per owning package across swaps and enforces shared once on thaw", () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: state, id: score, value: 0 }",
          "  - { type: state, id: done, value: false }",
          "  - type: trigger",
          "    id: deal",
          "    event: player makes a deal",
          "    repeat: once",
          "    cases:",
          "      - { if: fair, do: [{ add: { score: 1 } }] }",
          "      - { if: rough, do: [{ add: { score: 2 } }] }",
          "  - type: trigger",
          "    id: finish",
          "    when: { done: true }",
          "    repeat: once",
          '    do: [{ end: "world ending" }]',
        ].join("\n"),
      }),
    );
    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "needs: [harbor]",
          "items:",
          "  - { type: state, id: gate, value: false }",
          "  - type: trigger",
          "    id: alt-deal",
          '    replaces: "harbor#deal"',
          '    do: [{ add: { "harbor#score": 10 } }]',
          "  - type: trigger",
          "    id: alt-finish",
          '    replaces: "harbor#finish"',
          "    when: { gate: true }",
          '    do: [{ add: { "harbor#score": 100 } }]',
        ].join("\n"),
      }),
    );

    const worldLib = assembleLibrary([world]).library;
    const extLib = assembleLibrary([world, ext], {
      replacing: { "harbor#deal": "ext", "harbor#finish": "ext" },
    }).library;

    // Turn 1: world's `deal` (case 0) and post-story `finish` both become `held` under `"harbor"`.
    const d1 = new Draft(worldLib, EMPTY_STATE, 1);
    d1.push({
      type: "story",
      actions: [],
      text: "turn 1",
      choices: [],
    });
    d1.push({
      type: "trigger",
      trigger: "harbor#deal",
      status: "held",
      outcome: 0,
      basis: { by: "judge", paragraph: 1 },
    });
    d1.change(
      { kind: "host" },
      { state: "harbor#done", set: true, why: "done" },
    );
    runConditionTriggers(d1, () => 0);
    expect(
      d1.triggerStatusFor(worldLib.triggers.get("harbor#finish")!).held,
    ).toBeDefined();

    // Turn 2: `ext` replaces both triggers.
    // - `finish`'s world held MUST stay separate (alt-finish has its own `when`)!
    // - `deal`'s world held MUST NOT appear in heldEventTriggers under `ext`!
    // - `ext` fires `deal` on Turn 2 (score += 10, NOT marked fromEarlierTurn)!
    const d2 = new Draft(extLib, d1.state, 2);
    runHeldNonEventTriggers(d2, () => 0);
    expect(d2.state.ending).toBeUndefined();
    expect(d2.state.values.get("harbor#score") ?? 0).toBe(0);
    expect(heldEventTriggers(d2)).toEqual([]);

    const settleOut2 = handleSettle(
      { events: [{ event: "harbor#deal", because: "new deal" }] },
      d2,
      () => 0,
    );
    expect(settleOut2).toContain("Settled harbor#deal");
    expect(d2.state.values.get("harbor#score")).toBe(10);
    expect(
      d2.triggerStatusFor(extLib.triggers.get("harbor#deal")!).handled
        ?.fromEarlierTurn,
    ).toBeUndefined();

    // Turn 3: uninstall `ext`, restoring `worldLib`.
    // - `finish`'s world held THAWS and executes the world ending!
    // - `deal`'s world held THAWS, and because `repeat: once` already fired via `ext`,
    //   confirming it skips & drops instead of double-paying!
    const d3 = new Draft(worldLib, d2.state, 3);
    runHeldNonEventTriggers(d3, () => 0);
    expect(d3.state.ending?.text).toBe("world ending");
    expect(heldEventTriggers(d3).map((h) => h.trigger.ref)).toEqual([
      "harbor#deal",
    ]);
    const settleOut3 = handleSettle(
      { held: [{ event: "harbor#deal", happened: true }] },
      d3,
      () => 0,
    );
    expect(settleOut3).toContain("already took effect once");
    expect(d3.state.values.get("harbor#score")).toBe(10);
    expect(heldEventTriggers(d3)).toEqual([]);
  });

  it("gates unagreed extensions and dependents, skips pure-material consent, re-asks on added/changed rules (and effect steps), and ignores removed rules or prose edits", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "name: 迷雾港",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
          "  - { type: state, id: oil, name: 灯油, value: 40 }",
          "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 } }",
          "  - type: trigger",
          "    id: old-rule",
          "    name: 旧规则",
          "    event: 玩家敲钟",
          '    do: [{ tell: "钟响了" }]',
        ].join("\n"),
      }),
    );
    const pureNotes = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: notes",
          "needs: [harbor]",
          "items:",
          "  - { type: note, id: n1, name: 备忘, text: 纯资料 }",
          "  - { type: state, id: own, value: 1 }",
          "  - type: trigger",
          "    id: own-only",
          "    when: { turn: 1 }",
          "    do: [{ set: { own: 2 } }]",
        ].join("\n"),
      }),
    );
    const makeFog = (
      opts: {
        extraTrigger?: string;
        prose?: string;
        dropReplace?: boolean;
        stepText?: string;
      } = {},
    ) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: fog",
            "name: 海雾扩展",
            "needs: [harbor]",
            "items:",
            `  - { type: note, id: intro, name: 气压计, text: "${opts.prose ?? "初版说明"}" }`,
            "  - { type: state, id: active, name: 起雾, value: true }",
            "  - { type: thing, id: arrow, name: 信号箭, stock: { player: 3 } }",
            "  - type: trigger",
            "    id: drain",
            "    when: { active: true }",
            "    repeat: every-turn",
            '    do: [{ add: { "harbor#oil": -5 } }]',
            ...(opts.dropReplace
              ? []
              : [
                  "  - type: trigger",
                  "    id: alt-bell",
                  '    replaces: "harbor#old-rule"',
                  '    do: [{ tell: "雾中钟声" }]',
                ]),
            ...(opts.extraTrigger ? [opts.extraTrigger] : []),
            ...(opts.stepText
              ? [
                  "  - type: quest",
                  "    id: q1",
                  "    name: 巡逻",
                  `    steps: ["${opts.stepText}"]`,
                  '    reward: "玛拉给玩家 2 枚铜币"',
                ]
              : []),
          ].join("\n"),
          ...(opts.stepText
            ? {
                [LOCK_FILE]: formatRuleLock({
                  rules: [],
                  effects: [
                    {
                      item: "q1",
                      field: "reward",
                      sentence: "玛拉给玩家 2 枚铜币",
                      after: "steps",
                      confirmed: true,
                      effect: {
                        repeat: "once",
                        do: [
                          {
                            give: {
                              thing: "harbor#coin",
                              from: "harbor#mara",
                              to: "player",
                              count: 2,
                            },
                          },
                        ],
                      },
                    },
                  ],
                }),
              }
            : {}),
        }),
      );
    const depOnFog = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: dep-fog",
          "needs: [fog]",
          "items:",
          "  - { type: note, id: d, name: 依赖, text: 依赖雾 }",
        ].join("\n"),
      }),
    );
    const quests = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: quests",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          "  - { type: trigger, id: done, each: quest, event: steps, do: [{ apply: reward }] }",
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    const fogV1 = makeFog();
    const g1 = await openGame({
      id: "consent-lifecycle",
      packages: [world, pureNotes, fogV1, depOnFog],
      store,
      models: {
        host: scriptedModel([
          "开场。",
          { toolCalls: [{ name: "settle", input: { events: [] } }] },
          "第二回合。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });

    // Pure material + own-only plugin is active immediately; fog + dep-fog stay inactive!
    expect(g1.library.packages.map((p) => p.id).sort()).toEqual([
      "harbor",
      "notes",
    ]);
    expect(g1.pending().packages.map((p) => p.id)).toEqual(["fog"]);
    expect(g1.pending().packages[0]!.targets).toEqual(["harbor"]);
    expect(g1.pending().packages[0]!.items).toHaveLength(2);

    // Play Turn 1 WITHOUT agreeing: world plays cleanly, oil stays 40, fog#arrow NOT in brought.
    await (
      await g1.start()
    ).settled;
    expect(g1.view().values["harbor#oil"]).toBe(40);
    expect(g1.view().things).toEqual([]);

    // Agree after Turn 1 -> activates for Turn 2 (oil drops by 5 at end of Turn 2, arrow appears)!
    expect(await g1.agree(g1.pending())).toEqual({ ok: true });
    expect(g1.pending().packages).toEqual([]);
    expect(g1.library.packages.map((p) => p.id).sort()).toEqual([
      "dep-fog",
      "fog",
      "harbor",
      "notes",
    ]);
    await (
      await g1.play([{ text: "走一圈" }])
    ).settled;
    expect(g1.view().values["harbor#oil"]).toBe(35);
    expect(g1.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["fog#arrow", 3],
    ]);

    // Prose edit -> NO re-ask!
    const gProse = await openGame({
      id: "consent-lifecycle",
      packages: [world, makeFog({ prose: "改过的介绍文字" })],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gProse.pending().packages).toEqual([]);
    expect(gProse.library.packages.map((p) => p.id).sort()).toEqual([
      "fog",
      "harbor",
    ]);

    // Removing a rule -> NO re-ask ("少了不问")!
    const gLess = await openGame({
      id: "consent-lifecycle",
      packages: [world, makeFog({ dropReplace: true })],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gLess.pending().packages).toEqual([]);
    expect(gLess.library.packages.map((p) => p.id).sort()).toEqual([
      "fog",
      "harbor",
    ]);

    // World upgrade removes `harbor#old-rule` -> notice only, NO re-ask, rest of fog still active!
    const worldV2 = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "name: 迷雾港",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
          "  - { type: state, id: oil, name: 灯油, value: 40 }",
          "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 } }",
        ].join("\n"),
      }),
    );
    const gWorldUp = await openGame({
      id: "consent-lifecycle",
      packages: [worldV2, fogV1],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gWorldUp.pending().packages).toEqual([]);
    expect(gWorldUp.library.packages.map((p) => p.id).sort()).toEqual([
      "fog",
      "harbor",
    ]);
    expect(gWorldUp.library.problems).toContainEqual(
      expect.objectContaining({ level: "notice", package: "fog" }),
    );

    // Adding a new rule -> MUST re-ask and stay inactive until agreed!
    const fogMore = makeFog({
      extraTrigger: [
        "  - type: trigger",
        "    id: extra-cost",
        "    when: { turn: 3 }",
        '    do: [{ give: { thing: "harbor#coin", from: "harbor#mara", to: player } }]',
      ].join("\n"),
    });
    const gMore = await openGame({
      id: "consent-lifecycle",
      packages: [world, fogMore],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gMore.library.packages.map((p) => p.id)).toEqual(["harbor"]);
    expect(gMore.pending().packages.map((p) => p.id)).toEqual(["fog"]);

    // Changing only an effect's waited event sentence -> MUST re-ask!
    const fogStep1 = makeFog({ stepText: "把灯还给玛拉" });
    const gStep1 = await openGame({
      id: "consent-lifecycle",
      packages: [world, quests, fogStep1],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gStep1.pending().packages.map((p) => p.id)).toEqual(["fog"]);
    expect(await gStep1.agree(gStep1.pending())).toEqual({ ok: true });

    const fogStep2 = makeFog({ stepText: "向玛拉打招呼" });
    const gStep2 = await openGame({
      id: "consent-lifecycle",
      packages: [world, quests, fogStep2],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gStep2.library.packages.map((p) => p.id).sort()).toEqual([
      "harbor",
      "quests",
    ]);
    expect(gStep2.pending().packages.map((p) => p.id)).toEqual(["fog"]);
  });

  it("resolves two extensions replacing the same trigger via player choice, and restores original when chosen one is uninstalled", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "name: 迷雾港",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: state, id: score, name: 积分, value: 0 }",
          "  - type: trigger",
          "    id: bonus",
          "    name: 港口奖励",
          "    when: { turn: { min: 1 } }",
          "    repeat: every-turn",
          "    do: [{ add: { score: 1 } }]",
        ].join("\n"),
      }),
    );
    const extA = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext-a",
          "name: 扩展甲",
          "needs: [harbor]",
          "items:",
          "  - type: trigger",
          "    id: alt",
          '    replaces: "harbor#bonus"',
          '    do: [{ add: { "harbor#score": 10 } }]',
        ].join("\n"),
      }),
    );
    const extB = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext-b",
          "name: 扩展乙",
          "needs: [harbor]",
          "items:",
          "  - { type: note, id: b-note, name: 乙笔记, text: 乙的资料 }",
          "  - type: trigger",
          "    id: alt",
          '    replaces: "harbor#bonus"',
          '    do: [{ add: { "harbor#score": 100 } }]',
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    const g1 = await openGame({
      id: "conflict-game",
      packages: [world, extA, extB],
      store,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("一")]),
        judge: silentJudge,
      },
    });
    const m = g1.pending();
    expect(m.packages.map((p) => p.id)).toEqual(["ext-a", "ext-b"]);
    expect(m.conflicts).toHaveLength(1);
    expect(m.conflicts[0]!.target).toBe("harbor#bonus");
    expect(m.conflicts[0]!.options.map((o) => o.package)).toEqual([
      "ext-a",
      "ext-b",
    ]);

    // Agreeing without resolving conflict is rejected
    const refused = await g1.agree(m);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe("conflict");

    // Choose ext-a: ext-a replaces bonus (+10), ext-b's note is active while ext-b's replacement does not run
    expect(
      await g1.agree(m, { replacing: { "harbor#bonus": "ext-a" } }),
    ).toEqual({ ok: true });
    expect(g1.library.triggers.get("harbor#bonus")?.package).toBe("ext-a");
    expect(g1.library.items.has("ext-b#b-note")).toBe(true);
    await (
      await g1.start()
    ).settled;
    expect(g1.view().values["harbor#score"]).toBe(10);

    // Uninstall ext-a while ext-b remains -> original world rule (+1) is restored!
    const g2 = await openGame({
      id: "conflict-game",
      packages: [world, extB],
      store,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([keep("二")]),
        judge: silentJudge,
      },
    });
    expect(g2.pending().packages).toEqual([]);
    expect(g2.pending().conflicts).toEqual([]);
    expect(g2.library.triggers.get("harbor#bonus")?.package).toBe("harbor");
    await (
      await g2.play([{ text: "继续" }])
    ).settled;
    expect(g2.view().values["harbor#score"]).toBe(11);

    // Reinstall ext-a -> resumes automatically without re-asking!
    const g3 = await openGame({
      id: "conflict-game",
      packages: [world, extA, extB],
      store,
      models: {
        host: scriptedModel(["第三回合。"]),
        keeper: scriptedModel([keep("三")]),
        judge: silentJudge,
      },
    });
    expect(g3.pending().packages).toEqual([]);
    expect(g3.pending().conflicts).toEqual([]);
    expect(g3.library.triggers.get("harbor#bonus")?.package).toBe("ext-a");
    await (
      await g3.play([{ text: "继续" }])
    ).settled;
    expect(g3.view().values["harbor#score"]).toBe(21);
  });

  it("enforces stale data checks (ignoring display text), unsettled refusal, append-failure rollback, and undo rollback", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: state, id: oil, value: 40 }",
        ].join("\n"),
      }),
    );
    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: fog",
          "needs: [harbor]",
          "items:",
          "  - { type: thing, id: arrow, name: 箭, stock: { player: 3 } }",
          "  - type: trigger",
          "    id: drain",
          "    when: { turn: { min: 1 } }",
          "    repeat: every-turn",
          '    do: [{ add: { "harbor#oil": -5 } }]',
        ].join("\n"),
      }),
    );

    const backing = memoryStore();
    let failNextAppend = false;
    const flakyStore: GameStore = {
      read: (id) => backing.read(id),
      truncate: (id, rev, seq) => backing.truncate(id, rev, seq),
      append: async (id, rev, entries) => {
        if (failNextAppend) {
          failNextAppend = false;
          throw new Error("disk full");
        }
        return backing.append(id, rev, entries);
      },
    };

    const g1 = await openGame({
      id: "atomic-consent",
      packages: [world, ext],
      store: flakyStore,
      models: {
        host: scriptedModel(["开场。", "第二回合。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down");
          },
          keep("一"),
          keep("二"),
        ]),
        judge: silentJudge,
      },
    });

    const m0 = g1.pending();
    // 1. Tampering `key` is rejected as stale
    const tamperedKey: PendingConsent = {
      ...m0,
      packages: m0.packages.map((p) => ({
        ...p,
        items: p.items.map((i) => ({ ...i, key: "tampered" })),
      })),
    };
    const resTampered = await g1.agree(tamperedKey);
    expect(resTampered.ok).toBe(false);
    if (!resTampered.ok) expect(resTampered.reason).toBe("stale");

    // 2. Append failure leaves memory completely untouched
    failNextAppend = true;
    await expect(g1.agree(m0)).rejects.toThrow("disk full");
    expect(g1.library.packages.map((p) => p.id)).toEqual(["harbor"]);
    expect(g1.pending().packages.map((p) => p.id)).toEqual(["fog"]);

    // 3. Play Turn 1 without agreeing; keeper fails -> Turn 1 is unsettled!
    await (
      await g1.start()
    ).settled;
    // Holding m0 across start() is stale, AND unsettledTurn refuses agree()
    const resUnsettled = await g1.agree(g1.pending());
    expect(resUnsettled.ok).toBe(false);
    if (!resUnsettled.ok) expect(resUnsettled.reason).toBe("unsettled");

    // Play Turn 2 (settles Turn 1 + Turn 2 cleanly) -> now Turn 2 is settled
    await (
      await g1.play([{ text: "继续" }])
    ).settled;
    expect(await g1.agree(m0)).toMatchObject({ ok: false, reason: "stale" });

    // 4. Mutating ONLY display `.text` is STILL accepted (compares data, not prose)!
    const m2 = g1.pending();
    const proseEdited: PendingConsent = {
      ...m2,
      packages: m2.packages.map((p) => ({
        ...p,
        name: "renamed-for-display",
        items: p.items.map((i) => ({
          ...i,
          text: "completely different prose",
        })),
      })),
    };
    expect(await g1.agree(proseEdited)).toEqual({ ok: true });
    expect(g1.library.packages.map((p) => p.id).sort()).toEqual([
      "fog",
      "harbor",
    ]);

    // 5. Undo back to Turn 1 rolls back Turn 2's agreement!
    await g1.undo(1);
    expect(g1.library.packages.map((p) => p.id)).toEqual(["harbor"]);
    expect(g1.pending().packages.map((p) => p.id)).toEqual(["fog"]);
    // Reopen confirms log matches memory
    const gReopen = await openGame({
      id: "atomic-consent",
      packages: [world, ext],
      store: backing,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gReopen.library.packages.map((p) => p.id)).toEqual(["harbor"]);
    expect(gReopen.pending().packages.map((p) => p.id)).toEqual(["fog"]);
  });

  it("redacts both world and extension secrets in consent manifests and disambiguates duplicate names by package name", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "name: 迷雾港",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
          "  - { type: state, id: lies, name: 撒谎次数, value: 0, secret: true }",
          "  - { type: note, id: hidden-letter, name: 海盗王遗书, secret: true, text: 秘密遗书 }",
          "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 } }",
          "  - type: trigger",
          "    id: lie-reveal",
          "    name: 撒谎后果",
          "    when: { lies: { min: 3 } }",
          "    repeat: once",
          "    do:",
          "      - { reveal: hidden-letter }",
          '      - { tell: "揭开海盗王遗书的真相" }',
        ].join("\n"),
      }),
    );
    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "name: 雾港商队",
          "needs: [harbor]",
          "items:",
          "  - { type: thing, id: coin, name: 铜币, stock: { player: 5 } }",
          "  - { type: note, id: dark-plan, name: 暗算计划, secret: true, text: 秘密计划 }",
          "  - type: trigger",
          "    id: alt-lie",
          '    replaces: "harbor#lie-reveal"',
          "    do:",
          '      - { give: { thing: "harbor#coin", from: "harbor#mara", to: player, count: 2 } }',
          '      - { give: { thing: coin, from: player, to: "harbor#mara", count: 1 } }',
          "  - type: trigger",
          "    id: secret-ext-rule",
          "    secret: true",
          "    event: 触发暗算计划",
          "    do:",
          "      - { reveal: dark-plan }",
          '      - { give: { thing: "harbor#coin", from: player, to: "harbor#mara", count: 1 } }',
        ].join("\n"),
      }),
    );

    const g = await openGame({
      id: "redact-manifest",
      packages: [world, ext],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const pending = g.pending();
    expect(pending.packages).toHaveLength(1);
    const allTexts = pending.packages[0]!.items.map((i) => i.text).join("\n");
    const allPending = JSON.stringify(pending);
    for (const item of pending.packages[0]!.items) {
      expect(item.key).toMatch(/^[0-9a-f]{64}$/);
    }

    // Redacts BOTH world secrets and extension secrets across the entire manifest
    expect(allTexts).toContain("一项秘密内容");
    expect(allPending).not.toMatch(
      /海盗王遗书|hidden-letter|撒谎次数|lies|暗算计划|dark-plan/,
    );
    // Duplicate public names disambiguated by package display name!
    expect(allTexts).toContain("铜币（迷雾港）");
    expect(allTexts).toContain("铜币（雾港商队）");
  });

  it("blocks un-shadowed type bindings from bypassing consent, and settles old turns cleanly when a duplicate-type plugin is later added", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
          "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 } }",
          "  - { type: state, id: oil, value: 40 }",
          "  - type: quest",
          "    id: wq",
          "    name: 问好",
          "    steps: [向玛拉问好]",
          "    reward: 玛拉给玩家 1 枚铜币",
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "wq",
              field: "reward",
              sentence: "玛拉给玩家 1 枚铜币",
              after: "steps",
              confirmed: true,
              effect: {
                repeat: "once",
                do: [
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
            },
          ],
        }),
      }),
    );
    const questsA = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: quests-a",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          "  - { type: trigger, id: done, each: quest, event: steps, do: [{ apply: reward }] }",
        ].join("\n"),
      }),
    );
    const questsBNeedsConsent = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: quests-b",
          "needs: [harbor]",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          "  - type: trigger",
          "    id: drain",
          "    when: { turn: 1 }",
          '    do: [{ add: { "harbor#oil": -1 } }]',
        ].join("\n"),
      }),
    );
    const extQuest = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext-q",
          "needs: [harbor]",
          "items:",
          "  - type: quest",
          "    id: eq1",
          "    name: 扩展任务",
          "    steps: [检查码头]",
          "    reward: 玛拉给玩家 3 枚铜币",
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "eq1",
              field: "reward",
              sentence: "玛拉给玩家 3 枚铜币",
              after: "steps",
              confirmed: true,
              effect: {
                repeat: "once",
                do: [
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
            },
          ],
        }),
      }),
    );

    // 1. Un-shadowing guard: with [world, questsA, questsBNeedsConsent, extQuest],
    //    dropping unagreed `questsB` un-shadows `extQuest`'s quest -> fixed point catches `extQuest` too!
    const gUnshadow = await openGame({
      id: "unshadow-guard",
      packages: [world, questsA, questsBNeedsConsent, extQuest],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gUnshadow.library.packages.map((p) => p.id).sort()).toEqual([
      "harbor",
      "quests-a",
    ]);
    expect(gUnshadow.pending().packages.map((p) => p.id)).toEqual([
      "ext-q",
      "quests-b",
    ]);

    // 2. Acceptance #7 part 2: Turn 1 ran with [world, questsA], keeper failed.
    //    Reopen with an extra duplicate-type plugin `questsDup` -> Turn 1 catch-up settles Turn 1 cleanly!
    const questsDup = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: quests-dup",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        ].join("\n"),
      }),
    );
    const store7 = memoryStore();
    const g7a = await openGame({
      id: "dup-type-catchup",
      packages: [world, questsA],
      store: store7,
      models: {
        host: scriptedModel(["你向玛拉问好。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 keeper down");
          },
        ]),
        judge: silentJudge,
      },
    });
    await (
      await g7a.start()
    ).settled;

    // Reopen WITH `questsDup` added (so current library has ambiguous `quest`, but Turn 1's subset has only `questsA`!)
    const g7b = await openGame({
      id: "dup-type-catchup",
      packages: [world, questsA, questsDup],
      store: store7,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: {
          async decide(req) {
            return {
              answers: Object.fromEntries(
                Object.keys(req.questions).map((k) => [
                  k,
                  { kind: "boolean" as const, probability: 0.99 },
                ]),
              ),
            };
          },
        },
      },
    });
    await (
      await g7b.play([{ text: "继续" }])
    ).settled;
    // Turn 1 settled normally with Turn 1's [world, questsA] -> quest step judged & reward coin granted!
    expect(g7b.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["harbor#coin", 1],
    ]);
    const entries7 = (await store7.read("dup-type-catchup")).entries;
    expect(
      entries7.some(
        (e) =>
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.without === undefined,
      ),
    ).toBe(true);
  });

  it("translates replaces from a Chinese sentence through lock, listing, confirm, consent, execution, shortfall refusal, once-guard, and uninstall restore (Acceptance #2)", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "name: 迷雾港",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
          "  - { type: thing, id: lamp, name: 航标灯, stock: { player: 1 } }",
          "  - { type: thing, id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }",
          "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 }, by: owner }",
        ].join("\n"),
        "rules.md": [
          "---",
          "type: rule",
          "---",
          "- 玩家把航标灯还给玛拉时，玛拉给玩家铜钥匙，只一次。",
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [
            {
              sentence: "玩家把航标灯还给玛拉时，玛拉给玩家铜钥匙，只一次。",
              confirmed: true,
              items: [
                {
                  type: "trigger",
                  id: "exchange",
                  name: "还灯换钥匙",
                  event: "玩家把航标灯还给玛拉",
                  repeat: "once",
                  do: [
                    {
                      give: {
                        thing: "lamp",
                        from: "player",
                        to: "mara",
                        count: 1,
                      },
                    },
                    {
                      give: {
                        thing: "key",
                        from: "mara",
                        to: "player",
                        count: 1,
                      },
                    },
                  ],
                },
              ],
            },
          ],
          effects: [],
        }),
      }),
    );

    const extFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: cheap-lamp",
        "name: 铜币换灯",
        "needs: [harbor]",
        "language: zh-CN",
      ].join("\n"),
      "rules.md": ["---", "type: rule", "---", "- 还灯改成给两枚铜币。"].join(
        "\n",
      ),
    });

    const translator = scriptedModel([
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
                      id: "alt-exchange",
                      name: "还灯给铜币",
                      replaces: "harbor#exchange",
                      do: [
                        {
                          give: {
                            thing: "harbor#lamp",
                            from: "player",
                            to: "harbor#mara",
                            count: 1,
                          },
                        },
                        {
                          give: {
                            thing: "harbor#coin",
                            from: "harbor#mara",
                            to: "player",
                            count: 2,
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

    const trRes = await translateRules({
      files: extFiles,
      withPackages: [world],
      model: translator,
    });
    expect(trRes.errors).toEqual([]);
    const sysPrompt = translator.requests[0]!.messages[0]!.text;
    expect(sysPrompt).toContain("## Replaceable world rules");
    expect(sysPrompt).toContain(
      "- harbor#exchange (还灯换钥匙): 玩家把航标灯还给玛拉时，玛拉给玩家铜钥匙，只一次。",
    );
    expect(sysPrompt).not.toContain("[read-only]");

    const merged = mergeRuleLock({
      files: extFiles,
      withPackages: [world],
      translations: trRes.translations,
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) throw new Error(merged.error);

    const pendingFiles = new Map([...extFiles, [LOCK_FILE, merged.lockYaml]]);
    const listing = formatRuleListing(inspectRuleLock(pendingFiles, [world]));
    expect(listing).toContain("替换「迷雾港」的规则「还灯换钥匙」");
    expect(listing).toContain("原来：");
    expect(listing).toContain(
      "玩家把航标灯还给玛拉时，玛拉给玩家铜钥匙，只一次。",
    );
    expect(listing).toContain("现在：");
    expect(listing).toContain("铜币 ×2");

    const confirmed = confirmRules(pendingFiles, "all", [world]);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error(confirmed.error);
    expect(confirmed.confirmed).toEqual([1]);
    const confirmedExt = confirmed.package;

    // 1. Consent manifest shows before (key x1) vs after (coin x2)
    const store1 = memoryStore();
    const g1 = await openGame({
      id: "acc2-normal",
      packages: [world, confirmedExt],
      store: store1,
      models: {
        host: scriptedModel([
          "开场。",
          {
            toolCalls: [
              {
                name: "settle",
                input: {
                  events: [{ event: "harbor#exchange", because: "还了灯" }],
                },
              },
            ],
          },
          "玛拉收下航标灯，递给你两枚铜币。",
        ]),
        keeper: scriptedModel([keep("开场"), keep("还灯")]),
        judge: silentJudge,
      },
    });
    const m1 = g1.pending();
    expect(m1.packages.map((p) => p.id)).toEqual(["cheap-lamp"]);
    const manifestText = m1.packages[0]!.items[0]!.text;
    expect(manifestText).toContain("原来：");
    expect(manifestText).toContain(
      "玩家把航标灯还给玛拉时，玛拉给玩家铜钥匙，只一次。",
    );
    expect(manifestText).toContain("现在：");
    expect(manifestText).toContain("铜币 ×2");
    expect(await g1.agree(m1)).toEqual({ ok: true });

    await (
      await g1.start()
    ).settled;
    await (
      await g1.play([{ text: "把航标灯还给玛拉" }])
    ).settled;
    // Lamp moved player -> mara, key untouched, coins moved mara -> player x2!
    const st1 = foldLog((await store1.read("acc2-normal")).entries);
    expect(g1.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["harbor#coin", 2],
    ]);
    expect(
      thingCount(
        g1.library.items.get("harbor#lamp") as ThingItem,
        "harbor#mara",
        st1,
      ),
    ).toBe(1);
    expect(
      thingCount(
        g1.library.items.get("harbor#key") as ThingItem,
        "harbor#mara",
        st1,
      ),
    ).toBe(1);
    expect(
      thingCount(
        g1.library.items.get("harbor#coin") as ThingItem,
        "harbor#mara",
        st1,
      ),
    ).toBe(8);

    // 2. Shortfall refusal: lacking lamp OR lacking coin moves NOTHING!
    for (const [lampStock, coinStock] of [
      ["{ mara: 1 }", "{ mara: 10 }"],
      ["{ player: 1 }", "{ mara: 1 }"],
    ] as const) {
      const shortWorld = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: harbor",
            "name: 迷雾港",
            "language: zh-CN",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: 码头 }",
            "  - { type: character, id: mara, name: 玛拉, at: pier }",
            `  - { type: thing, id: lamp, name: 航标灯, stock: ${lampStock} }`,
            "  - { type: thing, id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }",
            `  - { type: thing, id: coin, name: 铜币, stock: ${coinStock}, by: owner }`,
            "  - type: trigger",
            "    id: exchange",
            "    name: 还灯换钥匙",
            "    event: 玩家把航标灯还给玛拉",
            "    repeat: once",
            "    do:",
            "      - { give: { thing: lamp, from: player, to: mara } }",
            "      - { give: { thing: key, from: mara, to: player } }",
          ].join("\n"),
        }),
      );
      const gShort = await openGame({
        id: `acc2-short-${lampStock}`,
        packages: [shortWorld, confirmedExt],
        store: memoryStore(),
        models: {
          host: scriptedModel([
            "开场。",
            {
              toolCalls: [
                {
                  name: "settle",
                  input: {
                    events: [{ event: "harbor#exchange", because: "尝试还灯" }],
                  },
                },
              ],
            },
            "交易没做成。",
          ]),
          keeper: scriptedModel([keep("一"), keep("二")]),
          judge: silentJudge,
        },
      });
      expect(await gShort.agree(gShort.pending())).toEqual({ ok: true });
      await (
        await gShort.start()
      ).settled;
      const beforeThings = gShort
        .view()
        .things.map((t) => [t.thing.ref, t.count]);
      await (
        await gShort.play([{ text: "还灯" }])
      ).settled;
      expect(gShort.view().things.map((t) => [t.thing.ref, t.count])).toEqual(
        beforeThings,
      );
    }

    // 3. Original already fired once -> installing & agreeing replacement cannot pay again!
    const store3 = memoryStore();
    const g3a = await openGame({
      id: "acc2-once",
      packages: [world],
      store: store3,
      models: {
        host: scriptedModel([
          "开场。",
          {
            toolCalls: [
              {
                name: "settle",
                input: {
                  events: [{ event: "harbor#exchange", because: "原规则还灯" }],
                },
              },
            ],
          },
          "拿到了钥匙。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await g3a.start()
    ).settled;
    await (
      await g3a.play([{ text: "还灯" }])
    ).settled;
    expect(g3a.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["harbor#key", 1],
    ]);

    const host3b = scriptedModel([
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              events: [{ event: "harbor#exchange", because: "再试一次" }],
            },
          },
        ],
      },
      "已经还过了。",
    ]);
    const g3b = await openGame({
      id: "acc2-once",
      packages: [world, confirmedExt],
      store: store3,
      models: {
        host: host3b,
        keeper: scriptedModel([keep("三")]),
        judge: silentJudge,
      },
    });
    expect(await g3b.agree(g3b.pending())).toEqual({ ok: true });
    await (
      await g3b.play([{ text: "再还一次灯" }])
    ).settled;
    expect(g3b.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["harbor#key", 1],
    ]);

    // 4. Uninstall before firing -> original rule restores and gives copper key!
    const store4 = memoryStore();
    const g4a = await openGame({
      id: "acc2-uninstall",
      packages: [world, confirmedExt],
      store: store4,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("一")]),
        judge: silentJudge,
      },
    });
    expect(await g4a.agree(g4a.pending())).toEqual({ ok: true });
    await (
      await g4a.start()
    ).settled;

    const g4b = await openGame({
      id: "acc2-uninstall",
      packages: [world],
      store: store4,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "settle",
                input: {
                  events: [{ event: "harbor#exchange", because: "卸载后还灯" }],
                },
              },
            ],
          },
          "玛拉给了你铜钥匙。",
        ]),
        keeper: scriptedModel([keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await g4b.play([{ text: "还灯" }])
    ).settled;
    expect(g4b.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["harbor#key", 1],
    ]);
  });

  it("shows only outcome trigger of multi-trigger counting rules and redacts secret-mentioning sentences and retry errors during translation (Acceptance #4)", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: harbor",
          "name: 迷雾港",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: character, id: mara, name: 玛拉, at: pier }",
          "  - { type: state, id: vault-code, name: 暗室密码, value: 0, secret: true }",
          "  - { type: note, id: pirate-will, name: 海盗王遗书, secret: true, text: 遗书内容 }",
          "  - type: trigger",
          "    id: hidden-trap",
          "    name: 暗室陷阱",
          "    secret: true",
          "    event: 玩家踩到机关",
          '    do: [{ tell: "机关启动" }]',
        ].join("\n"),
        "rules.md": [
          "---",
          "type: rule",
          "---",
          "- 玩家对玛拉撒谎三次时，玛拉不再理会玩家。",
          "- 玩家敲钟时，公开海盗王遗书。",
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [
            {
              sentence: "玩家对玛拉撒谎三次时，玛拉不再理会玩家。",
              confirmed: true,
              items: [
                {
                  type: "state",
                  id: "lie-count",
                  name: "撒谎次数",
                  value: 0,
                  min: 0,
                },
                {
                  type: "trigger",
                  id: "count-lie",
                  name: "记录撒谎",
                  event: "玩家对玛拉撒谎",
                  do: [{ add: { "lie-count": 1 } }],
                },
                {
                  type: "trigger",
                  id: "third-lie",
                  name: "第三次撒谎",
                  when: { "lie-count": { min: 3 } },
                  repeat: "once",
                  do: [{ tell: "玛拉识破了谎言，不再理会你。" }],
                },
              ],
            },
            {
              sentence: "玩家敲钟时，公开海盗王遗书。",
              confirmed: true,
              items: [
                {
                  type: "trigger",
                  id: "ring-bell",
                  name: "敲钟",
                  event: "玩家敲钟",
                  repeat: "once",
                  do: [{ reveal: "pirate-will" }],
                },
              ],
            },
          ],
          effects: [],
        }),
      }),
    );

    const extFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: probe",
        "name: 探测包",
        "needs: [harbor]",
        "language: zh-CN",
      ].join("\n"),
      "rules.md": [
        "---",
        "type: rule",
        "---",
        "- 尝试改秘密机关。",
        "- 尝试改暗室密码。",
      ].join("\n"),
    });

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
                      id: "try-secret-replace",
                      name: "改机关",
                      replaces: "harbor#hidden-trap",
                      do: [{ tell: "改了" }],
                    },
                  ],
                },
                {
                  rule: 2,
                  items: [
                    {
                      type: "trigger",
                      id: "try-secret-state",
                      name: "改密码",
                      when: { turn: 1 },
                      do: [{ set: { "harbor#vault-code": 9 } }],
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
                { rule: 1, missing: "目标不可用" },
                { rule: 2, missing: "目标不可用" },
              ],
            },
          },
        ],
      },
    ]);

    const res = await translateRules({
      files: extFiles,
      withPackages: [world],
      model,
    });
    expect(res.errors).toEqual([]);
    model.assertDone();

    const sysPrompt = model.requests[0]!.messages[0]!.text;
    const replaceableSection = sysPrompt
      .split("## Replaceable world rules")[1]!
      .split("# Trigger format")[0]!;
    // Shows ONLY outcome trigger `harbor#third-lie` (NOT `count-lie` or `lie-count`)!
    expect(replaceableSection).toContain("harbor#third-lie");
    expect(replaceableSection).not.toContain("count-lie");
    expect(replaceableSection).not.toContain("lie-count");
    expect(sysPrompt).not.toContain("harbor#count-lie");
    expect(sysPrompt).not.toContain("harbor#lie-count");
    // Sentence mentioning secret item `海盗王遗书` fell back to redacted plain language!
    expect(replaceableSection).toContain("harbor#ring-bell");
    expect(replaceableSection).toContain("一项秘密内容");
    expect(sysPrompt).not.toMatch(
      /海盗王遗书|pirate-will|暗室陷阱|hidden-trap|暗室密码|vault-code/,
    );

    // Retry feedback to model redacts both secret-target errors as "target is not available"!
    const retryMessages = model.requests[1]!.messages;
    const toolReply = retryMessages.find((m) => m.role === "tool")?.text ?? "";
    expect(toolReply).toContain("target is not available");
    expect(toolReply).not.toMatch(
      /海盗王遗书|pirate-will|暗室陷阱|hidden-trap|暗室密码|vault-code/,
    );
  });
});

describe("Step 5 audit-1 fixes: behavior-key consent, single-cycle held, view consistency, secret redaction", () => {
  it("re-asks on trigger rename, duplicate trigger, changed world inherited condition/repeat, changed counting-rule event, changed effect sentence; handles constructor ID and caller mutation isolation", async () => {
    const makeWorld = (tradeWhen: string, tradeRepeat: string) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "name: World",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: Pier }",
            "  - { type: thing, id: coin, name: Coin, stock: { player: 10 }, by: owner }",
            "  - type: trigger",
            "    id: trade",
            "    name: Trade",
            `    when: ${tradeWhen}`,
            `    repeat: ${tradeRepeat}`,
            '    do: [{ tell: "world trade" }]',
          ].join("\n"),
        }),
      );
    const w = makeWorld("{ turn: { min: 99 } }", "once");

    // 1. Trigger rename & duplicate trigger both re-ask
    const bonusYaml = (id: string) =>
      `  - { type: trigger, id: ${id}, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }`;
    const giftV1 = loadPackage(
      files({
        "package.yaml": `kind: plugin\nid: gift\nneeds: [w]\nitems:\n${bonusYaml("one")}\n`,
      }),
    );
    const store1 = memoryStore();
    const g1 = await openGame({
      id: "rename-dup",
      packages: [w, giftV1],
      store: store1,
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("k1")]),
        judge: silentJudge,
      },
    });
    const keyOne = g1.pending().packages[0]!.items[0]!.key;
    expect(keyOne).toMatch(/^[0-9a-f]{64}$/);
    expect(await g1.agree(g1.pending())).toEqual({ ok: true });
    await (
      await g1.start()
    ).settled;
    expect(g1.view().things).toEqual([
      expect.objectContaining({
        thing: expect.objectContaining({ ref: "w#coin" }),
        count: 11,
      }),
    ]);

    for (const items of [
      `${bonusYaml("one")}\n${bonusYaml("two")}`,
      bonusYaml("two"),
    ]) {
      const updated = loadPackage(
        files({
          "package.yaml": `kind: plugin\nid: gift\nneeds: [w]\nitems:\n${items}\n`,
        }),
      );
      const g2 = await openGame({
        id: "rename-dup",
        packages: [w, updated],
        store: store1,
        models: {
          host: scriptedModel(["Next."]),
          keeper: scriptedModel([keep("k2")]),
          judge: silentJudge,
        },
      });
      expect(g2.pending().packages.map((p) => p.id)).toEqual(["gift"]);
      expect(g2.library.packages.map((p) => p.id)).toEqual(["w"]);
      const newKeys = g2.pending().packages[0]!.items.map((i) => i.key);
      expect(newKeys.some((k) => k !== keyOne)).toBe(true);
      await (
        await g2.play([{ text: "wait" }])
      ).settled;
      expect(g2.view().things[0]!.count).toBe(11);
      await g2.undo(1);
    }

    // 2. World changes inherited `when` and `repeat` -> old manifest rejected, re-asks
    const extRepl = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: fee",
          "needs: [w]",
          "items:",
          "  - type: trigger",
          "    id: alt",
          '    replaces: "w#trade"',
          '    do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }]',
        ].join("\n"),
      }),
    );
    const store2 = memoryStore();
    const gW1 = await openGame({
      id: "world-changed",
      packages: [w, extRepl],
      store: store2,
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("k1")]),
        judge: silentJudge,
      },
    });
    const oldManifest = gW1.pending();
    expect(await gW1.agree(oldManifest)).toEqual({ ok: true });
    await (
      await gW1.start()
    ).settled;

    const wHarsh = makeWorld("{ turn: { min: 1 } }", "every-turn");
    const gW2 = await openGame({
      id: "world-changed",
      packages: [wHarsh, extRepl],
      store: store2,
      models: {
        host: scriptedModel(["Next."]),
        keeper: scriptedModel([keep("k2")]),
        judge: silentJudge,
      },
    });
    expect(gW2.pending().packages.map((p) => p.id)).toEqual(["fee"]);
    expect(gW2.pending().packages[0]!.items[0]!.key).not.toBe(
      oldManifest.packages[0]!.items[0]!.key,
    );
    await (
      await gW2.play([{ text: "go" }])
    ).settled;
    expect(gW2.view().things[0]!.count).toBe(10);

    const gFresh = await openGame({
      id: "world-changed-fresh",
      packages: [wHarsh, extRepl],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const crossWorld = await gFresh.agree(oldManifest);
    expect(crossWorld.ok).toBe(false);
    if (!crossWorld.ok) expect(crossWorld.reason).toBe("stale");

    // 3. Multi-item counting rule groups into ONE ConsentItem; changing its counting event re-asks
    const makeCounterExt = (sentence: string, event: string) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: cnt",
            "needs: [w]",
            "items:",
            `  - { type: rule, text: "${sentence}" }`,
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [
              {
                sentence,
                confirmed: true,
                items: [
                  { type: "state", id: "ticks", name: "Ticks", value: 0 },
                  {
                    type: "trigger",
                    id: "count",
                    event,
                    do: [{ add: { ticks: 1 } }],
                  },
                  {
                    type: "trigger",
                    id: "award",
                    when: { ticks: { min: 1 } },
                    repeat: "once",
                    do: [
                      {
                        give: {
                          thing: "w#coin",
                          from: "none",
                          to: "player",
                          count: 1,
                        },
                      },
                    ],
                  },
                ],
              },
            ],
            effects: [],
          }),
        }),
      );
    const store3 = memoryStore();
    const gCnt1 = await openGame({
      id: "counting-rule",
      packages: [w, makeCounterExt("Pay to get coin", "Player pays")],
      store: store3,
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("k1")]),
        judge: silentJudge,
      },
    });
    expect(gCnt1.pending().packages[0]!.items).toHaveLength(1);
    const cntKey1 = gCnt1.pending().packages[0]!.items[0]!.key;
    expect(gCnt1.pending().packages[0]!.items[0]!.text).toContain(
      "Player pays",
    );
    expect(await gCnt1.agree(gCnt1.pending())).toEqual({ ok: true });
    await (
      await gCnt1.start()
    ).settled;

    const gCnt2 = await openGame({
      id: "counting-rule",
      packages: [w, makeCounterExt("Wave to get coin", "Player waves")],
      store: store3,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "settle",
                input: { events: [{ event: "cnt#count", because: "waved" }] },
              },
            ],
          },
          "Wave.",
        ]),
        keeper: scriptedModel([keep("k2")]),
        judge: silentJudge,
      },
    });
    expect(gCnt2.pending().packages.map((p) => p.id)).toEqual(["cnt"]);
    expect(gCnt2.pending().packages[0]!.items[0]!.key).not.toBe(cntKey1);
    expect(gCnt2.library.packages.map((p) => p.id)).toEqual(["w"]);
    await (
      await gCnt2.play([{ text: "wave" }])
    ).settled;
    expect(gCnt2.view().things[0]!.count).toBe(10);

    // 4. Changing ONLY an effect's sentence (even with identical lock `do`) re-asks
    const shopPkg = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: shop",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
        ].join("\n"),
      }),
    );
    const makeDealExt = (sentence: string) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: vendor",
            "needs: [w]",
            "items:",
            `  - { type: offer, id: apple, name: Apple, deal: "${sentence}" }`,
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [],
            effects: [
              {
                item: "apple",
                field: "deal",
                sentence,
                confirmed: true,
                effect: {
                  repeat: "many",
                  do: [
                    {
                      give: {
                        thing: "w#coin",
                        from: "none",
                        to: "player",
                        count: 2,
                      },
                    },
                  ],
                },
              },
            ],
          }),
        }),
      );
    const store4 = memoryStore();
    const gEff1 = await openGame({
      id: "eff-sentence",
      packages: [w, shopPkg, makeDealExt("Free gift")],
      store: store4,
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("k1")]),
        judge: silentJudge,
      },
    });
    const effKey1 = gEff1.pending().packages[0]!.items[0]!.key;
    expect(await gEff1.agree(gEff1.pending())).toEqual({ ok: true });
    await (
      await gEff1.start()
    ).settled;

    const gEff2 = await openGame({
      id: "eff-sentence",
      packages: [w, shopPkg, makeDealExt("Different wording")],
      store: store4,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gEff2.pending().packages.map((p) => p.id)).toEqual(["vendor"]);
    expect(gEff2.pending().packages[0]!.items[0]!.key).not.toBe(effKey1);

    // 5. Package named `constructor` + mutating external packages array & returned `pending()` object
    const ctorPkg = loadPackage(
      files({
        "package.yaml": `kind: plugin\nid: constructor\nneeds: [w]\nitems:\n${bonusYaml("ctor")}\n`,
      }),
    );
    const pkgArray = [w, ctorPkg];
    const gCtor = await openGame({
      id: "ctor-isolation",
      packages: pkgArray,
      store: memoryStore(),
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("k1")]),
        judge: silentJudge,
      },
    });
    // Mutating caller's array after openGame has no effect
    pkgArray.pop();
    const p1 = gCtor.pending();
    expect(p1.packages.map((p) => p.id)).toEqual(["constructor"]);
    // Mutating returned pending() copy does not corrupt internal manifest
    (p1.packages[0]!.items[0] as { key: string }).key = "mutated";
    expect(gCtor.pending().packages[0]!.items[0]!.key).not.toBe("mutated");
    expect(await gCtor.agree(gCtor.pending())).toEqual({ ok: true });
    await (
      await gCtor.start()
    ).settled;
    expect(gCtor.view().things[0]!.count).toBe(11);
  });

  it("leaks zero secrets across pending(), agree() return, packages log, translateRules, covel rules listing, and player problems (while showing author's own secrets in covel rules)", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "name: 雾港",
          "language: zh-CN",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: 码头 }",
          "  - { type: thing, id: coin, name: 铜币, stock: { player: 10 }, by: owner }",
          "  - { type: state, id: phase, name: 阶段, value: unknown }",
          "  - { type: state, id: tags, name: 标签, value: [] }",
          "  - { type: state, id: hiddenworld, name: 世界暗码, value: 1, secret: true }",
          "  - { type: note, id: real-person, name: 夜雨伯爵, secret: true, text: 失踪之人 }",
          "  - type: trigger",
          "    id: trade",
          "    name: 夜雨伯爵的事",
          '    when: { all: [{ phase: "夜雨伯爵" }, { phase: { not: "real-person" } }, { phase: { in: ["ok", "夜雨伯爵"] } }, { tags: { has: "real-person" } }] }',
          "    repeat: once",
          "    do:",
          '      - { tell: "看见夜雨伯爵" }',
          '      - { set: { phase: "real-person" } }',
          '      - { reveal: "real-person" }',
          '      - { end: "死于夜雨伯爵" }',
        ].join("\n"),
      }),
    );

    const extSrcFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: ext",
        "name: 暗格扩展",
        "language: zh-CN",
        "needs: [w]",
        "items:",
        "  - { type: state, id: dial, name: 转盘刻度, value: 0, secret: true }",
        "  - { type: character, id: ghost, name: 井中人, secret: true }",
        "  - { type: note, id: my-code, name: 黑灯暗号, secret: true, text: 自己包的秘密 }",
        '  - { type: rule, text: "换奖励" }',
        '  - { type: trigger, id: open, name: 开格, when: { dial: 7391 }, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }, { reveal: ghost }, { notice: "听见黑灯暗号" }] }',
        '  - { type: trigger, id: hiddenext, secret: true, when: { turn: 1 }, do: [{ set: { "w#hiddenworld": 0 } }] }',
      ].join("\n"),
    });

    const replaceItem: Readonly<Record<string, Json>> = {
      type: "trigger",
      id: "alt-trade",
      name: "改换交易",
      replaces: "w#trade",
      do: [
        {
          give: { thing: "w#coin", from: "none", to: "player", count: 5 },
        },
        { tell: "启用黑灯暗号" },
      ],
    };
    const model = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: { results: [{ rule: 1, items: [replaceItem] }] },
          },
        ],
      },
    ]);
    const tr = await translateRules({
      files: extSrcFiles,
      withPackages: [world],
      model,
    });
    expect(tr.errors).toEqual([]);
    const promptReq = model.requests[0]!.messages[0]!.text;
    const replaceableSection = promptReq
      .split("## Replaceable world rules")[1]!
      .split("# Trigger format")[0]!;
    expect(replaceableSection).not.toMatch(
      /夜雨伯爵|real-person|世界暗码|hiddenworld/,
    );
    expect(replaceableSection).toContain("一项秘密内容");

    const extLockedFiles = new Map([
      ...extSrcFiles,
      [
        LOCK_FILE,
        formatRuleLock({
          rules: [
            { sentence: "换奖励", confirmed: true, items: [replaceItem] },
          ],
          effects: [],
        }),
      ],
    ]);

    // Author-facing `covel rules` hides world's secrets in header & "原来：", while keeping ext's own secret in "现在："
    const listing = formatRuleListing(inspectRuleLock(extLockedFiles, [world]));
    expect(listing).not.toMatch(/夜雨伯爵|real-person|世界暗码|hiddenworld/);
    expect(listing).toContain("一项秘密内容");
    expect(listing).toContain("黑灯暗号");

    // Author-facing `buildLibrary` keeps full item/field details on secret trigger error
    const extPkg = loadPackage(extLockedFiles);
    const authorLib = buildLibrary([world, extPkg], { code: "unchecked" });
    expect(authorLib.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        package: "ext",
        item: "hiddenext",
      }),
    );

    // Player-facing `openGame`: pending(), stale agree() return, packages log, and problems leak ZERO secrets
    const store = memoryStore();
    const g = await openGame({
      id: "zero-secret-leak",
      packages: [world, extPkg],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const pending = g.pending();
    expect(pending.packages).toHaveLength(1);
    const staleRes = await g.agree({ ...pending, revision: "bad-rev" });
    expect(staleRes.ok).toBe(false);
    expect(await g.agree(pending)).toEqual({ ok: true });
    const pkgLogs = (await store.read("zero-secret-leak")).entries.filter(
      (e) => e.event.type === "packages",
    );

    const forbidden = [
      "夜雨伯爵",
      "real-person",
      "世界暗码",
      "hiddenworld",
      "7391",
      "dial",
      "转盘刻度",
      "ghost",
      "井中人",
      "黑灯暗号",
      "my-code",
      "hiddenext",
    ];
    for (const payload of [
      JSON.stringify(pending),
      JSON.stringify(staleRes),
      JSON.stringify(pkgLogs),
      JSON.stringify(g.library.problems),
    ]) {
      for (const word of forbidden) {
        expect(payload).not.toContain(word);
      }
    }
    expect(g.library.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        package: "ext",
        message: "a secret item has a problem",
      }),
    );
    const secretProb = g.library.problems.find(
      (p) => p.message === "a secret item has a problem",
    );
    expect(secretProb?.item).toBeUndefined();
    expect(secretProb?.field).toBeUndefined();
  });

  it("recovers from subset un-shadowing on second agree, supports waiting on unagreed dependency, and gates libraryFor panels/presses on consent", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: thing, id: coin, stock: { player: 10 }, by: owner }",
        ].join("\n"),
      }),
    );
    const shop = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: shop",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
        ].join("\n"),
      }),
    );
    const bShadow = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: b",
          "needs: [w]",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          '  - { type: trigger, id: d, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
        ].join("\n"),
      }),
    );
    const eOffer = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: e",
          "needs: [w]",
          "items:",
          '  - { type: trigger, id: a, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
          '  - { type: offer, id: apple, name: Apple, deal: "gift" }',
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "apple",
              field: "deal",
              sentence: "gift",
              confirmed: true,
              effect: {
                repeat: "many",
                do: [
                  {
                    give: {
                      thing: "w#coin",
                      from: "none",
                      to: "player",
                      count: 5,
                    },
                  },
                ],
              },
            },
          ],
        }),
      }),
    );

    // 1. Subset selection un-shadows `e#apple` -> 1st agree returns `stale` with updated manifest (2 items);
    //    2nd agree with the returned manifest succeeds!
    const gSub = await openGame({
      id: "subset-unshadow",
      packages: [world, shop, bShadow, eOffer],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const m0 = gSub.pending();
    expect(m0.packages.find((p) => p.id === "e")!.items).toHaveLength(1);

    const r1 = await gSub.agree(m0, { packages: ["e"] });
    expect(r1.ok).toBe(false);
    if (r1.ok) throw new Error("expected stale");
    expect(r1.reason).toBe("stale");
    const eUpdated = r1.pending.packages.find((p) => p.id === "e")!;
    expect(eUpdated.items).toHaveLength(2);
    expect(eUpdated.items.some((i) => i.text.includes("Apple"))).toBe(true);

    const r2 = await gSub.agree(r1.pending, { packages: ["e"] });
    expect(r2).toEqual({ ok: true });
    expect(gSub.library.packages.map((p) => p.id).sort()).toEqual([
      "e",
      "shop",
      "w",
    ]);

    // 2. Waiting on an unagreed dependency: choosing child succeeds, keeps child inactive, activates both once parent is agreed
    const parent = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: parent",
          "needs: [w]",
          "items:",
          '  - { type: trigger, id: p, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
        ].join("\n"),
      }),
    );
    const child = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: child",
          "needs: [w, parent]",
          "items:",
          '  - { type: trigger, id: c, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 2 } }] }',
        ].join("\n"),
      }),
    );
    const gDep = await openGame({
      id: "dep-wait",
      packages: [world, parent, child],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(await gDep.agree(gDep.pending(), { packages: ["child"] })).toEqual({
      ok: true,
    });
    expect(gDep.library.packages.map((p) => p.id)).toEqual(["w"]);
    expect(gDep.pending().packages.map((p) => p.id)).toEqual(["parent"]);
    expect(await gDep.agree(gDep.pending())).toEqual({ ok: true });
    expect(gDep.library.packages.map((p) => p.id).sort()).toEqual([
      "child",
      "parent",
      "w",
    ]);

    // 3. Old panel consent gate (Audit #1): swapping a shadowing duplicate-type plugin cannot let old panel press an unagreed effect
    const bPureShadow = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: b",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
        ].join("\n"),
      }),
    );
    const cSameType = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: c",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
        ].join("\n"),
      }),
    );
    const eEffectOnly = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: e",
          "needs: [w]",
          "items:",
          '  - { type: offer, id: apple, name: Apple, deal: "gift" }',
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "apple",
              field: "deal",
              sentence: "gift",
              confirmed: true,
              effect: {
                repeat: "many",
                do: [
                  {
                    give: {
                      thing: "w#coin",
                      from: "none",
                      to: "player",
                      count: 5,
                    },
                  },
                ],
              },
            },
          ],
        }),
      }),
    );
    const storePanel = memoryStore();
    const gP1 = await openGame({
      id: "panel-consent-gate",
      packages: [world, shop, bPureShadow, eEffectOnly],
      store: storePanel,
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("k1")]),
        judge: silentJudge,
      },
    });
    expect(gP1.pending().packages).toEqual([]);
    await (
      await gP1.start()
    ).settled;
    expect(gP1.view().panels.every((p) => p.rows.length === 0)).toBe(true);

    // Swap `b` -> `c`: Turn 1's subset drops `b` (not loaded) AND `c` (not in Turn 1's use),
    // which would un-shadow `e#apple` against `shop#offer` if `libraryFor(1)` skipped consent!
    const gP2 = await openGame({
      id: "panel-consent-gate",
      packages: [world, shop, cSameType, eEffectOnly],
      store: storePanel,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gP2.view().panels).toEqual([
      expect.objectContaining({ view: "shop#v", rows: [] }),
    ]);
    await expect(
      gP2.press({ view: "shop#v", item: "e#apple" }),
    ).rejects.toThrow(/Unknown item/);
  });

  it("fulfills each condition-trigger false->true cycle at most once across swaps, keeps reset cycles and every-turn triggers intact, and restores on undo", async () => {
    const makeCondWorld = (repeat?: "once" | "every-turn") =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "start: pier",
            "items:",
            "  - { type: place, id: pier }",
            "  - { type: state, id: on, value: false }",
            "  - { type: note, id: hidden, text: Secret, secret: true }",
            "  - { type: thing, id: coin, stock: { player: 10 }, by: owner }",
            "  - { type: thing, id: token, stock: {}, secret: true }",
            "  - type: trigger",
            "    id: trade",
            "    name: Trade",
            "    when: { on: true }",
            ...(repeat ? [`    repeat: ${repeat}`] : []),
            repeat === "every-turn"
              ? "    do: [{ give: { thing: coin, from: none, to: player, count: 1 } }, { give: { thing: token, from: none, to: player, count: 1 } }]"
              : "    do: [{ give: { thing: coin, from: none, to: player, count: 1 } }, { reveal: hidden }]",
          ].join("\n"),
        }),
      );
    const makeCondExt = (repeat?: "once" | "every-turn") =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext",
            "needs: [w]",
            "items:",
            "  - type: trigger",
            "    id: alt",
            '    replaces: "w#trade"',
            ...(repeat ? [`    repeat: ${repeat}`] : []),
            '    do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }]',
          ].join("\n"),
        }),
      );

    // 1. Condition stays true across swap -> Turn 1 `held` is superseded when `ext` fires on Turn 2,
    //    so uninstalling `ext` on Turn 3 drops Turn 1's `held` (10 -> 15 -> 15); undo(1) restores 10 -> 11.
    for (const rep of [undefined, "once"] as const) {
      const w = makeCondWorld(rep);
      const ext = makeCondExt();
      const store = memoryStore();
      const g1 = await openGame({
        id: `held-stay-${rep ?? "rep"}`,
        packages: [w, ext],
        store,
        models: {
          host: scriptedModel(["Start.", "Turn 2."]),
          keeper: scriptedModel([
            {
              toolCalls: [
                {
                  name: "record",
                  input: {
                    changes: [{ state: "on", set: true, why: "turned on" }],
                    summary: "T1",
                  },
                },
              ],
            },
            keep("T2"),
          ]),
          judge: silentJudge,
        },
      });
      await (
        await g1.start()
      ).settled;
      expect(g1.view().things[0]!.count).toBe(10);

      expect(await g1.agree(g1.pending())).toEqual({ ok: true });
      await (
        await g1.play([{ text: "t2" }])
      ).settled;
      expect(g1.view().things[0]!.count).toBe(15);

      const g3 = await openGame({
        id: `held-stay-${rep ?? "rep"}`,
        packages: [w],
        store,
        models: {
          host: scriptedModel(["Turn 3.", "Replayed Turn 2."]),
          keeper: scriptedModel([keep("T3"), keep("T2b")]),
          judge: silentJudge,
        },
      });
      await (
        await g3.play([{ text: "t3" }])
      ).settled;
      expect(g3.view().things[0]!.count).toBe(15);

      await g3.undo(1);
      await (
        await g3.play([{ text: "t2-without-ext" }])
      ).settled;
      expect(g3.view().things[0]!.count).toBe(11);
    }

    // 2. Condition turns false in between -> emits `reset` -> new false->true cycle on Turn 2 does NOT
    //    supersede Turn 1's `held`, so uninstalling `ext` on Turn 3 still delivers Turn 1's `held` (10 -> 15 -> 16).
    {
      const w = makeCondWorld();
      const ext = makeCondExt();
      const store = memoryStore();
      const g1 = await openGame({
        id: "held-reset-between",
        packages: [w, ext],
        store,
        models: {
          host: scriptedModel([
            "Start.",
            // Turn 2 host turns `on` off, then back on -> triggers `reset` then `ext` fires!
            {
              toolCalls: [
                {
                  name: "change",
                  input: { state: "on", set: false, why: "off" },
                },
              ],
            },
            {
              toolCalls: [
                {
                  name: "change",
                  input: { state: "on", set: true, why: "back on" },
                },
              ],
            },
            "Turn 2.",
          ]),
          keeper: scriptedModel([
            {
              toolCalls: [
                {
                  name: "record",
                  input: {
                    changes: [{ state: "on", set: true, why: "turned on" }],
                    summary: "T1",
                  },
                },
              ],
            },
            keep("T2"),
          ]),
          judge: silentJudge,
        },
      });
      await (
        await g1.start()
      ).settled;
      expect(g1.view().things[0]!.count).toBe(10);

      expect(await g1.agree(g1.pending())).toEqual({ ok: true });
      await (
        await g1.play([{ text: "toggle" }])
      ).settled;
      expect(g1.view().things[0]!.count).toBe(15);

      const g3 = await openGame({
        id: "held-reset-between",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["Turn 3."]),
          keeper: scriptedModel([keep("T3")]),
          judge: silentJudge,
        },
      });
      await (
        await g3.play([{ text: "t3" }])
      ).settled;
      expect(g3.view().things[0]!.count).toBe(16);
    }

    // 3. `repeat: every-turn` is NOT a single-cycle condition trigger -> Turn 1 `held` still runs on Turn 3
    {
      const w = makeCondWorld("every-turn");
      const ext = makeCondExt("every-turn");
      const store = memoryStore();
      const g1 = await openGame({
        id: "held-every-turn",
        packages: [w, ext],
        store,
        models: {
          host: scriptedModel(["Start.", "Turn 2."]),
          keeper: scriptedModel([
            {
              toolCalls: [
                {
                  name: "record",
                  input: {
                    changes: [{ state: "on", set: true, why: "on" }],
                    summary: "T1",
                  },
                },
              ],
            },
            keep("T2"),
          ]),
          judge: silentJudge,
        },
      });
      await (
        await g1.start()
      ).settled;
      expect(g1.view().things[0]!.count).toBe(10);

      expect(await g1.agree(g1.pending())).toEqual({ ok: true });
      await (
        await g1.play([{ text: "t2" }])
      ).settled;
      expect(g1.view().things[0]!.count).toBe(15);

      const g3 = await openGame({
        id: "held-every-turn",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["Turn 3."]),
          keeper: scriptedModel([keep("T3")]),
          judge: silentJudge,
        },
      });
      await (
        await g3.play([{ text: "t3" }])
      ).settled;
      // Turn 1's held world every-turn (+1) fired at start of Turn 3; Turn 3 end held again (spoils)
      expect(g3.view().things[0]!.count).toBe(16);
    }
  });

  it("keeps view() aligned with the story's library/brought until next story, and preserves brought entity with notice when reinstall changes its item type", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "start: pier",
          "items:",
          "  - { type: place, id: pier, name: Pier }",
          "  - { type: thing, id: coin, name: Coin, stock: { player: 10 }, by: owner }",
        ].join("\n"),
      }),
    );
    const extV1 = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: e",
          "needs: [w]",
          "items:",
          "  - { type: character, id: elder, name: Elder, at: w#pier }",
          "  - { type: thing, id: arrow, name: Arrow, stock: { player: 3 } }",
          '  - { type: trigger, id: bonus, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    const g1 = await openGame({
      id: "view-and-type-collision",
      packages: [world, extV1],
      store,
      models: {
        host: scriptedModel(["Start.", "Turn 2."]),
        keeper: scriptedModel([keep("T1"), keep("T2")]),
        judge: silentJudge,
      },
    });
    await (
      await g1.start()
    ).settled;
    expect(await g1.agree(g1.pending())).toEqual({ ok: true });

    // Agreed after Turn 1, before Turn 2 -> view() still matches Turn 1's story & log (no arrow/elder yet)
    expect(g1.view().things.map((t) => [t.thing.id, t.count])).toEqual([
      ["coin", 10],
    ]);
    expect(g1.view().characters.some((c) => c.id === "elder")).toBe(false);

    // Reopening without `e` before Turn 2 shows the exact same view()
    const gWithoutBeforeT2 = await openGame({
      id: "view-and-type-collision",
      packages: [world],
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(gWithoutBeforeT2.view().things).toEqual(g1.view().things);

    // Turn 2 runs -> `e#arrow` and `e#elder` are now recorded in `brought` and visible in `view()`
    await (
      await g1.play([{ text: "go" }])
    ).settled;
    expect(g1.view().things.map((t) => [t.thing.id, t.count])).toEqual([
      ["arrow", 3],
      ["coin", 11],
    ]);
    expect(g1.view().characters.some((c) => c.id === "elder")).toBe(true);

    // Reinstall `e` where `arrow` changed type from `thing` to `note`, plus a new `rope` thing
    const extV2 = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: e",
          "needs: [w]",
          "items:",
          "  - { type: note, id: arrow, name: Arrow Notes, text: How to fletch. }",
          "  - { type: thing, id: rope, name: Rope, stock: { player: 1 } }",
        ].join("\n"),
      }),
    );
    const gReinstall = await openGame({
      id: "view-and-type-collision",
      packages: [world, extV2],
      store,
      models: {
        host: scriptedModel(["Turn 3."]),
        keeper: scriptedModel([keep("T3")]),
        judge: silentJudge,
      },
    });
    expect(gReinstall.library.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        package: "e",
        item: "arrow",
        field: "type",
      }),
    );
    // Original `arrow` thing is preserved both before and after Turn 3; `rope` loads on Turn 3
    expect(gReinstall.view().things.map((t) => [t.thing.id, t.count])).toEqual([
      ["arrow", 3],
      ["coin", 11],
    ]);
    await (
      await gReinstall.play([{ text: "pack rope" }])
    ).settled;
    expect(gReinstall.view().things.map((t) => [t.thing.id, t.count])).toEqual([
      ["arrow", 3],
      ["rope", 1],
      ["coin", 11],
    ]);
  });

  it("fix-5 #1: hides later effect steps in consent manifests (while hashing full steps in key) and redacts secret names in type, panel, and package names via safeText", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "name: 盐镇",
          "language: zh-CN",
          "start: gate",
          "items:",
          "  - { type: place, id: gate, name: 村口 }",
          "  - { type: state, id: score, name: 声望, value: 0, by: owner }",
          "  - { type: note, id: box, name: 金匣, secret: true, text: 藏在井底。 }",
        ].join("\n"),
      }),
    );

    const makeExt = (step3: string) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext",
            "name: 金匣扩展",
            "needs: [w]",
            "items:",
            "  - type: type",
            "    id: quest",
            "    name: 金匣任务",
            "    fields:",
            "      steps: [event]",
            "      reward: effect",
            "  - type: view",
            "    id: board",
            "    name: 金匣面板",
            "    list: quest",
            "    show: [name]",
            "    button: { text: 领取, apply: reward }",
            "  - type: trigger",
            "    id: on-done",
            "    each: quest",
            "    event: steps",
            "    do: [{ apply: reward }]",
            "  - type: quest",
            "    id: pub-q",
            "    name: 进村调查",
            `    steps: [进村, 找到金匣, ${step3}]`,
            "    reward: 声望加一",
            "  - type: quest",
            "    id: sec-q",
            "    name: 暗线",
            "    secret: true",
            "    steps: [暗步甲, 暗步乙, 暗步丙]",
            "    reward: 声望加二",
          ].join("\n"),
          "covel.lock.yaml": [
            "effects:",
            "  - item: pub-q",
            "    field: reward",
            "    sentence: 声望加一",
            "    after: steps",
            "    confirmed: true",
            "    effect:",
            "      repeat: once",
            "      do: [{ add: { 'w#score': 1 } }]",
            "  - item: sec-q",
            "    field: reward",
            "    sentence: 声望加二",
            "    after: steps",
            "    confirmed: true",
            "    effect:",
            "      repeat: once",
            "      do: [{ add: { 'w#score': 2 } }]",
          ].join("\n"),
        }),
      );

    const g1 = await openGame({
      id: "fix5-1-zh",
      packages: [world, makeExt("他就是凶手")],
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("T0")]),
        judge: silentJudge,
      },
    });
    const pending1 = g1.pending();
    expect(pending1.packages).toHaveLength(1);
    const pkg1 = pending1.packages[0]!;
    // Package name mentioning secret "金匣" must be redacted!
    expect(pkg1.name).toBe("一项秘密内容");
    expect(pkg1.name).not.toContain("金匣");
    const pubItem = pkg1.items.find((i) => i.text.includes("进村调查"))!;
    const secItem = pkg1.items.find((i) => !i.text.includes("进村调查"))!;
    expect(pubItem).toBeDefined();
    expect(secItem).toBeDefined();
    // Public item: only step 1 shown + "之后还有 2 步"; NO step 2/3, NO "金匣" in type/panel/steps!
    expect(pubItem.text).toContain("依次要发生：进村，之后还有 2 步");
    expect(pubItem.text).not.toContain("金匣");
    expect(pubItem.text).not.toContain("他就是凶手");
    // Secret item: wait suffix completely masked (no step texts, no step count!)
    expect(secItem.text).not.toContain("暗步");
    expect(secItem.text).not.toContain("之后还有");
    expect(secItem.text).toContain("公开以后");

    // Changing step 3 MUST change `key` even though consent display hides step 3!
    const g2 = await openGame({
      id: "fix5-1-zh-v2",
      packages: [world, makeExt("真凶在桥下")],
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("T0")]),
        judge: silentJudge,
      },
    });
    const pubItem2 = g2
      .pending()
      .packages[0]!.items.find((i) => i.text.includes("进村调查"))!;
    expect(pubItem2.text).toBe(pubItem.text);
    expect(pubItem2.key).not.toBe(pubItem.key);

    // English wording check ("then 2 more steps")
    const worldEn = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "name: Salt Town",
          "language: en",
          "start: gate",
          "items:",
          "  - { type: place, id: gate, name: Gate }",
          "  - { type: state, id: score, name: Score, value: 0, by: owner }",
          "  - { type: note, id: box, name: Gold Box, secret: true, text: Hidden. }",
        ].join("\n"),
      }),
    );
    const extEn = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "name: Gold Box Mod",
          "needs: [w]",
          "items:",
          "  - type: type",
          "    id: quest",
          "    name: Gold Box Quest",
          "    fields:",
          "      steps: [event]",
          "      reward: effect",
          "  - type: view",
          "    id: board",
          "    name: Gold Box Panel",
          "    list: quest",
          "    show: [name]",
          "    button: { text: Claim, apply: reward }",
          "  - type: trigger",
          "    id: on-done",
          "    each: quest",
          "    event: steps",
          "    do: [{ apply: reward }]",
          "  - type: quest",
          "    id: pub-q",
          "    name: Enter Village",
          "    steps: [Enter the gate, Find the Gold Box, Unmask the culprit]",
          "    reward: Gain 1 score",
        ].join("\n"),
        "covel.lock.yaml": [
          "effects:",
          "  - item: pub-q",
          "    field: reward",
          "    sentence: Gain 1 score",
          "    after: steps",
          "    confirmed: true",
          "    effect:",
          "      repeat: once",
          "      do: [{ add: { 'w#score': 1 } }]",
        ].join("\n"),
      }),
    );
    const gEn = await openGame({
      id: "fix5-1-en",
      packages: [worldEn, extEn],
      store: memoryStore(),
      models: {
        host: scriptedModel(["Opening."]),
        keeper: scriptedModel([keep("T0")]),
        judge: silentJudge,
      },
    });
    const pkgEn = gEn.pending().packages[0]!;
    expect(pkgEn.name).toBe("a secret item");
    expect(pkgEn.items[0]!.text).toContain(
      "in order: Enter the gate, then 2 more steps",
    );
    expect(pkgEn.items[0]!.text).not.toContain("Gold Box");
    expect(pkgEn.items[0]!.text).not.toContain("Unmask the culprit");
  });
});

describe("Step 5 audit-2 fixes: multi-package consent (M1), effect executors (M2), replaced world sentence/key (S4), shared vs per-package trigger records (M3/M4/S1/S2)", () => {
  it("preserves already-satisfied chosen packages on stale retry and rejects choices missing from the manifest (M1)", async () => {
    const w = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: thing, id: coin, stock: { player: 10 }, by: owner }",
        ].join("\n"),
      }),
    );
    const shop = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: shop",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
        ].join("\n"),
      }),
    );
    const b = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: b",
          "needs: [w]",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          '  - { type: trigger, id: d, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
        ].join("\n"),
      }),
    );
    const e = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: e",
          "needs: [w]",
          "items:",
          '  - { type: rule, text: "free gift" }',
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [
            {
              sentence: "free gift",
              confirmed: true,
              items: [
                {
                  type: "trigger",
                  id: "bonus",
                  when: { turn: { min: 1 } },
                  repeat: "once",
                  do: [
                    {
                      give: {
                        thing: "w#coin",
                        from: "none",
                        to: "player",
                        count: 1,
                      },
                    },
                  ],
                },
              ],
            },
          ],
          effects: [],
        }),
      }),
    );
    const q = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: q",
          "needs: [w]",
          "items:",
          '  - { type: trigger, id: a, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
          '  - { type: offer, id: apple, name: Apple, deal: "gift" }',
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "apple",
              field: "deal",
              sentence: "gift",
              confirmed: true,
              effect: {
                repeat: "many",
                do: [
                  {
                    give: {
                      thing: "w#coin",
                      from: "none",
                      to: "player",
                      count: 5,
                    },
                  },
                ],
              },
            },
          ],
        }),
      }),
    );

    const g = await openGame({
      id: "multi-stale",
      packages: [w, shop, b, e, q],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const m0 = g.pending();
    expect(m0.packages.map((p) => [p.id, p.items.length])).toEqual([
      ["b", 1],
      ["e", 1],
      ["q", 1],
    ]);

    // Selecting [e, q] while declining b un-shadows q#apple -> returns stale with BOTH e (1) and q (2) preserved!
    const r1 = await g.agree(m0, { packages: ["e", "q"] });
    expect(r1.ok).toBe(false);
    if (r1.ok) throw new Error("expected stale");
    expect(r1.reason).toBe("stale");
    expect(r1.pending.packages.map((p) => [p.id, p.items.length])).toEqual([
      ["b", 1],
      ["e", 1],
      ["q", 2],
    ]);

    // Passing a manifest that omits still-pending `e` while selecting `e` MUST return stale (never ok)!
    const withoutE: PendingConsent = {
      ...r1.pending,
      packages: r1.pending.packages.filter((p) => p.id !== "e"),
    };
    const rMissing = await g.agree(withoutE, { packages: ["e", "q"] });
    expect(rMissing.ok).toBe(false);
    if (!rMissing.ok) expect(rMissing.reason).toBe("stale");
    expect(g.library.packages.map((p) => p.id).sort()).toEqual(["shop", "w"]);

    // Re-submitting r1.pending with the same choices [e, q] activates BOTH e and q!
    const r2 = await g.agree(r1.pending, { packages: ["e", "q"] });
    expect(r2).toEqual({ ok: true });
    expect(g.library.packages.map((p) => p.id).sort()).toEqual([
      "e",
      "q",
      "shop",
      "w",
    ]);
    expect(g.pending().packages.map((p) => p.id)).toEqual(["b"]);
  });

  it("includes effect executors (each triggers and button presence) in consent key so adding an auto-trigger re-asks (M2)", async () => {
    const w = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: thing, id: coin, stock: { player: 10 }, by: owner }",
        ].join("\n"),
      }),
    );
    const makeShop = (opts: {
      readonly auto: boolean;
      readonly button: boolean;
    }) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: shop",
            "items:",
            "  - { type: type, id: offer, fields: { step: event, deal: effect } }",
            ...(opts.button
              ? [
                  "  - { type: view, id: v, name: Trade, list: offer, show: [name, step, deal], button: { text: Buy, apply: deal } }",
                ]
              : []),
            ...(opts.auto
              ? [
                  "  - { type: trigger, id: finish, each: offer, event: step, do: [{ apply: deal }] }",
                ]
              : []),
          ].join("\n"),
        }),
      );
    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: e",
          "needs: [w]",
          "items:",
          '  - { type: offer, id: apple, name: Apple, step: "wave", deal: "pay" }',
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "apple",
              field: "deal",
              sentence: "pay",
              after: "step",
              confirmed: true,
              effect: {
                repeat: "once",
                do: [
                  {
                    give: {
                      thing: "w#coin",
                      from: "player",
                      to: "none",
                      count: 9,
                    },
                  },
                ],
              },
            },
          ],
        }),
      }),
    );

    const store = memoryStore();
    const g1 = await openGame({
      id: "effect-executors",
      packages: [w, makeShop({ auto: false, button: true }), ext],
      store,
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("T1")]),
        judge: silentJudge,
      },
    });
    const m1 = g1.pending();
    expect(m1.packages[0]!.items[0]!.text).toContain(
      "by the player clicking the button",
    );
    const keyManual = m1.packages[0]!.items[0]!.key;
    expect(await g1.agree(m1)).toEqual({ ok: true });
    await (
      await g1.start()
    ).settled;

    // Shop adds an automatic `each` trigger applying `deal` -> key changes, e stays inactive until re-agreed!
    const g2 = await openGame({
      id: "effect-executors",
      packages: [w, makeShop({ auto: true, button: true }), ext],
      store,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "settle",
                input: {
                  events: [{ event: "e#apple.step.1", because: "waved" }],
                },
              },
            ],
          },
          "Wave.",
        ]),
        keeper: scriptedModel([keep("T2")]),
        judge: silentJudge,
      },
    });
    const m2 = g2.pending();
    expect(m2.packages.map((p) => p.id)).toEqual(["e"]);
    expect(m2.packages[0]!.items[0]!.key).not.toBe(keyManual);
    expect(m2.packages[0]!.items[0]!.text).toContain("runs automatically");
    expect(g2.library.packages.map((p) => p.id).sort()).toEqual(["shop", "w"]);
    await (
      await g2.play([{ text: "wave" }])
    ).settled;
    expect(g2.view().things[0]!.count).toBe(10);

    // Removing the button while keeping the auto trigger also produces a distinct key
    const g3 = await openGame({
      id: "effect-executors-auto-only",
      packages: [w, makeShop({ auto: true, button: false }), ext],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const keyAutoOnly = g3.pending().packages[0]!.items[0]!.key;
    expect(keyAutoOnly).not.toBe(keyManual);
    expect(keyAutoOnly).not.toBe(m2.packages[0]!.items[0]!.key);
  });

  it("shows a replaced public world rule's original sentence in Before:, hashes its counting triggers when inherited, and falls back to redacted plain language when secrets appear (S4)", async () => {
    const makeCountingWorld = (event: string, secretSentence = false) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "start: pier",
            "items:",
            "  - { type: place, id: pier }",
            "  - { type: thing, id: coin, stock: { player: 10 }, by: owner }",
            "  - { type: note, id: alias, name: Night Count, secret: true, text: hidden }",
            `  - { type: rule, text: "${secretSentence ? "Meet Night Count once to gain 1 coin" : `${event} once to gain 1 coin`}" }`,
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [
              {
                sentence: secretSentence
                  ? "Meet Night Count once to gain 1 coin"
                  : `${event} once to gain 1 coin`,
                confirmed: true,
                items: [
                  { type: "state", id: "ticks", name: "Ticks", value: 0 },
                  {
                    type: "trigger",
                    id: "count",
                    event,
                    do: [{ add: { ticks: 1 } }],
                  },
                  {
                    type: "trigger",
                    id: "trade",
                    name: "Trade",
                    when: { ticks: { min: 1 } },
                    repeat: "once",
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "none",
                          to: "player",
                          count: 1,
                        },
                      },
                    ],
                  },
                ],
              },
            ],
            effects: [],
          }),
        }),
      );

    const extFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: e",
        "needs: [w]",
        "items:",
        '  - { type: rule, text: "Give 5 coins instead" }',
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [
          {
            sentence: "Give 5 coins instead",
            confirmed: true,
            items: [
              {
                type: "trigger",
                id: "alt",
                replaces: "w#trade",
                do: [
                  {
                    give: {
                      thing: "w#coin",
                      from: "none",
                      to: "player",
                      count: 5,
                    },
                  },
                ],
              },
            ],
          },
        ],
        effects: [],
      }),
    });
    const extPkg = loadPackage(extFiles);

    const wPays = makeCountingWorld("Player pays");
    const store = memoryStore();
    const g1 = await openGame({
      id: "world-counter-sentence",
      packages: [wPays, extPkg],
      store,
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("T1")]),
        judge: silentJudge,
      },
    });
    const m1 = g1.pending();
    expect(m1.packages[0]!.items[0]!.text).toContain(
      "Player pays once to gain 1 coin",
    );
    expect(formatRuleListing(inspectRuleLock(extFiles, [wPays]))).toContain(
      "Player pays once to gain 1 coin",
    );
    const key1 = m1.packages[0]!.items[0]!.key;
    expect(await g1.agree(m1)).toEqual({ ok: true });
    await (
      await g1.start()
    ).settled;

    // World changes its counting event and sentence -> key changes, e re-asks and stays inactive!
    const wWaves = makeCountingWorld("Player waves");
    const g2 = await openGame({
      id: "world-counter-sentence",
      packages: [wWaves, extPkg],
      store,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "settle",
                input: { events: [{ event: "w#count", because: "waved" }] },
              },
            ],
          },
          "Wave.",
        ]),
        keeper: scriptedModel([keep("T2")]),
        judge: silentJudge,
      },
    });
    const m2 = g2.pending();
    expect(m2.packages.map((p) => p.id)).toEqual(["e"]);
    expect(m2.packages[0]!.items[0]!.key).not.toBe(key1);
    expect(m2.packages[0]!.items[0]!.text).toContain(
      "Player waves once to gain 1 coin",
    );
    expect(g2.library.packages.map((p) => p.id)).toEqual(["w"]);
    await (
      await g2.play([{ text: "wave" }])
    ).settled;
    // Extension stayed inactive: world's own +1 coin ran (11), NOT extension's +5 (15)!
    expect(g2.view().things[0]!.count).toBe(11);

    // When the world sentence mentions a secret item, Before: falls back to redacted plain language!
    const wSecret = makeCountingWorld("Player bows", true);
    const gSecret = await openGame({
      id: "world-secret-sentence",
      packages: [wSecret, extPkg],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const secretPending = JSON.stringify(gSecret.pending());
    expect(secretPending).not.toContain("Night Count");
    expect(secretPending).not.toContain("alias");
    expect(secretPending).toContain("a secret item");
    expect(
      formatRuleListing(inspectRuleLock(extFiles, [wSecret])),
    ).not.toContain("Night Count");
  });

  it("falls back from original sentence to redacted plain language when a replaced public rule's compiled items reference a secret world item (S-a)", async () => {
    const w = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: thing, id: coin, stock: { player: 10 }, by: owner }",
          "  - { type: state, id: dark_flag, name: Dark Flag, value: false, secret: true }",
          "  - { type: thing, id: relic, name: Shadow Relic, stock: { pier: 1 }, secret: true }",
          '  - { type: rule, text: "When the omen wakes, gain 1 coin" }',
          '  - { type: rule, text: "Open the box to discover the truth" }',
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [
            {
              sentence: "When the omen wakes, gain 1 coin",
              confirmed: true,
              items: [
                {
                  type: "trigger",
                  id: "wake",
                  name: "Wake",
                  when: { dark_flag: true },
                  do: [
                    {
                      give: {
                        thing: "coin",
                        from: "none",
                        to: "player",
                        count: 1,
                      },
                    },
                  ],
                },
              ],
            },
            {
              sentence: "Open the box to discover the truth",
              confirmed: true,
              items: [
                {
                  type: "trigger",
                  id: "box",
                  name: "Box",
                  event: "Player opens the box",
                  do: [{ reveal: "relic" }],
                },
              ],
            },
          ],
          effects: [],
        }),
      }),
    );
    const extFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: e",
        "needs: [w]",
        "items:",
        '  - { type: trigger, id: r1, replaces: "w#wake", do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }] }',
        '  - { type: trigger, id: r2, replaces: "w#box", do: [{ give: { thing: "w#coin", from: none, to: player, count: 2 } }] }',
      ].join("\n"),
    });
    const g = await openGame({
      id: "sa-secret-ref",
      packages: [w, loadPackage(extFiles)],
      store: memoryStore(),
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const pendingText = JSON.stringify(g.pending());
    expect(pendingText).not.toContain("When the omen wakes");
    expect(pendingText).not.toContain("Open the box to discover the truth");
    expect(pendingText).not.toContain("dark_flag");
    expect(pendingText).not.toContain("Dark Flag");
    expect(pendingText).not.toContain("relic");
    expect(pendingText).not.toContain("Shadow Relic");
    expect(pendingText).toContain("a secret item");

    const listing = formatRuleListing(inspectRuleLock(extFiles, [w]));
    expect(listing).not.toContain("When the omen wakes");
    expect(listing).not.toContain("Open the box to discover the truth");
  });

  describe("shared vs per-package trigger bookkeeping (cycles & held2)", () => {
    const setOn = (on: boolean) => ({
      toolCalls: [
        {
          name: "record",
          input: {
            changes: [{ state: "on", set: on, why: "switch" }],
            summary: "s",
          },
        },
      ],
    });
    const makeWorld = (opts?: {
      readonly doReset?: boolean;
      readonly chance?: number;
      readonly repeat?: "once" | "every-turn";
    }) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "start: pier",
            "items:",
            "  - { type: place, id: pier }",
            "  - { type: state, id: on, value: false }",
            "  - { type: thing, id: coin, stock: { player: 10 }, by: owner }",
            "  - { type: note, id: hidden, text: Magic, secret: true }",
            "  - type: trigger",
            "    id: trade",
            "    when: { on: true }",
            ...(opts?.repeat ? [`    repeat: ${opts.repeat}`] : []),
            ...(opts?.chance !== undefined
              ? [`    chance: ${opts.chance}`]
              : []),
            "    do: [{ give: { thing: coin, from: none, to: player, count: 1 } }, { reveal: hidden }]",
            ...(opts?.doReset
              ? [
                  "  - type: trigger",
                  "    id: zzz",
                  "    when: { on: true }",
                  "    do: [{ set: { on: false } }]",
                ]
              : []),
          ].join("\n"),
        }),
      );
    const makeRepl = (id: string, bodyYaml: string) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            `id: ${id}`,
            "needs: [w]",
            "items:",
            "  - { type: note, id: foo, secret: true, text: M }",
            `  - { type: trigger, id: alt, replaces: "w#trade", ${bodyYaml} }`,
          ].join("\n"),
        }),
      );
    const coinCount = (g: Awaited<ReturnType<typeof openGame>>) =>
      g.view().things.find((t) => t.thing.id === "coin")?.count;

    it("normal unreplaced condition trigger emits no package/shared fields and keeps TriggerStatus free of byPackage", async () => {
      const store = memoryStore();
      const w = makeWorld();
      const g = await openGame({
        id: "normal-unreplaced",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T1.", "T2."]),
          keeper: scriptedModel([setOn(true), keep("T2")]),
          judge: silentJudge,
        },
      });
      await (
        await g.start()
      ).settled;
      await (
        await g.play([{ text: "go" }])
      ).settled;
      expect(coinCount(g)).toBe(11);
      const log = (await store.read("normal-unreplaced")).entries;
      const trigEvents = log
        .filter((e) => e.event.type === "trigger")
        .map((e) => e.event);
      expect(trigEvents).toEqual([
        { type: "trigger", trigger: "w#trade", status: "held" },
        { type: "trigger", trigger: "w#trade", status: "fired" },
      ]);
      const st = foldLog(log).triggers.get("w#trade");
      expect(st?.byPackage).toBeUndefined();
      expect(st?.armed).toBe(false);
      expect(st?.firedEver).toBe(true);
    });

    it("cycles distinct (shared held fulfilled by active a, once-per-turn skips T2 end): balances [10, 15, 15, 15], and a new T3 cycle fires [10, 15, 15, 16]", async () => {
      const store = memoryStore();
      const w = makeWorld({ doReset: true });
      const a = makeRepl(
        "a",
        'do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }, { reveal: foo }]',
      );
      let g = await openGame({
        id: "cycles-distinct",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T1."]),
          keeper: scriptedModel([setOn(true)]),
          judge: silentJudge,
        },
      });
      await (
        await g.start()
      ).settled;
      const balances = [coinCount(g)];

      g = await openGame({
        id: "cycles-distinct",
        packages: [w, a],
        store,
        models: {
          host: scriptedModel(["T2."]),
          keeper: scriptedModel([setOn(true)]),
          judge: silentJudge,
        },
      });
      expect(await g.agree(g.pending())).toEqual({ ok: true });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));

      g = await openGame({
        id: "cycles-distinct",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T3."]),
          keeper: scriptedModel([keep("T3")]),
          judge: silentJudge,
        },
      });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));

      g = await openGame({
        id: "cycles-distinct",
        packages: [w, a],
        store,
        models: {
          host: scriptedModel(["T4."]),
          keeper: scriptedModel([keep("T4")]),
          judge: silentJudge,
        },
      });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));
      expect(balances).toEqual([10, 15, 15, 15]);

      // Distinct second cycle on T3 (when on becomes true on T3, after T2 already reset): T4 fulfills +1 -> 16!
      const store2 = memoryStore();
      let g2 = await openGame({
        id: "cycles-distinct-t3",
        packages: [w],
        store: store2,
        models: {
          host: scriptedModel(["T1."]),
          keeper: scriptedModel([setOn(true)]),
          judge: silentJudge,
        },
      });
      await (
        await g2.start()
      ).settled;
      const b2 = [coinCount(g2)];
      g2 = await openGame({
        id: "cycles-distinct-t3",
        packages: [w, a],
        store: store2,
        models: {
          host: scriptedModel(["T2."]),
          keeper: scriptedModel([keep("T2")]),
          judge: silentJudge,
        },
      });
      expect(await g2.agree(g2.pending())).toEqual({ ok: true });
      await (
        await g2.play([{ text: "go" }])
      ).settled;
      b2.push(coinCount(g2));
      g2 = await openGame({
        id: "cycles-distinct-t3",
        packages: [w],
        store: store2,
        models: {
          host: scriptedModel(["T3.", "T4."]),
          keeper: scriptedModel([setOn(true), keep("T4")]),
          judge: silentJudge,
        },
      });
      await (
        await g2.play([{ text: "go" }])
      ).settled;
      b2.push(coinCount(g2));
      await (
        await g2.play([{ text: "go" }])
      ).settled;
      b2.push(coinCount(g2));
      expect(b2).toEqual([10, 15, 15, 16]);
    });

    it("cycles three (shared held fulfilled by a on T2; w, b, a stay settled): balances [10, 15, 15, 15, 15]", async () => {
      const store = memoryStore();
      const w = makeWorld({ doReset: true });
      const a = makeRepl(
        "a",
        'do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }, { reveal: foo }]',
      );
      const b = makeRepl(
        "b",
        'do: [{ give: { thing: "w#coin", from: none, to: player, count: 7 } }]',
      );
      let g = await openGame({
        id: "cycles-three",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T1."]),
          keeper: scriptedModel([setOn(true)]),
          judge: silentJudge,
        },
      });
      await (
        await g.start()
      ).settled;
      const balances = [coinCount(g)];
      for (const [pkgs, k] of [
        [[w, a], setOn(true)],
        [[w], keep("s")],
        [[w, b], keep("s")],
        [[w, a], keep("s")],
      ] as const) {
        g = await openGame({
          id: "cycles-three",
          packages: [...pkgs],
          store,
          models: {
            host: scriptedModel(["Turn."]),
            keeper: scriptedModel([k]),
            judge: silentJudge,
          },
        });
        if (g.pending().packages.length > 0) {
          expect(await g.agree(g.pending())).toEqual({ ok: true });
        }
        await (
          await g.play([{ text: "go" }])
        ).settled;
        balances.push(coinCount(g));
      }
      expect(balances).toEqual([10, 15, 15, 15, 15]);
    });

    it("cycles missed and once-missed (chance 0.5 draws once per cycle across swap): balances [10, 10, 10], rolls 1", async () => {
      for (const repeat of [undefined, "once"] as const) {
        const store = memoryStore();
        const w = makeWorld({ chance: 0.5, repeat });
        const a = makeRepl(
          "a",
          'do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }]',
        );
        let rolls = 0;
        let g = await openGame({
          id: `cycles-missed-${repeat ?? "rep"}`,
          packages: [w],
          store,
          models: {
            host: scriptedModel(["T1."]),
            keeper: scriptedModel([setOn(true)]),
            judge: silentJudge,
          },
        });
        await (
          await g.start()
        ).settled;
        const balances = [coinCount(g)];

        g = await openGame({
          id: `cycles-missed-${repeat ?? "rep"}`,
          packages: [w, a],
          store,
          models: {
            host: scriptedModel(["T2."]),
            keeper: scriptedModel([keep("T2")]),
            judge: silentJudge,
          },
          random: () => {
            rolls++;
            return 0.9;
          },
        });
        expect(await g.agree(g.pending())).toEqual({ ok: true });
        await (
          await g.play([{ text: "go" }])
        ).settled;
        balances.push(coinCount(g));

        g = await openGame({
          id: `cycles-missed-${repeat ?? "rep"}`,
          packages: [w],
          store,
          models: {
            host: scriptedModel(["T3."]),
            keeper: scriptedModel([keep("T3")]),
            judge: silentJudge,
          },
          random: () => {
            rolls++;
            return 0.1;
          },
        });
        await (
          await g.play([{ text: "go" }])
        ).settled;
        balances.push(coinCount(g));

        expect(balances, repeat ?? "rep").toEqual([10, 10, 10]);
        expect(rolls, repeat ?? "rep").toBe(1);
      }
    });

    it("cycles refused (refused shared held stays armed and fires when w returns): balances [10, 10, 11]", async () => {
      const store = memoryStore();
      const w = makeWorld();
      const a = makeRepl(
        "a",
        'do: [{ give: { thing: "w#coin", from: player, to: none, count: 11 } }]',
      );
      let g = await openGame({
        id: "cycles-refused",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T1."]),
          keeper: scriptedModel([setOn(true)]),
          judge: silentJudge,
        },
      });
      await (
        await g.start()
      ).settled;
      const balances = [coinCount(g)];

      g = await openGame({
        id: "cycles-refused",
        packages: [w, a],
        store,
        models: {
          host: scriptedModel(["T2."]),
          keeper: scriptedModel([keep("T2")]),
          judge: silentJudge,
        },
      });
      expect(await g.agree(g.pending())).toEqual({ ok: true });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));

      g = await openGame({
        id: "cycles-refused",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T3."]),
          keeper: scriptedModel([keep("T3")]),
          judge: silentJudge,
        },
      });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));
      expect(balances).toEqual([10, 10, 11]);
    });

    it("cycles event (event replacement uses own package record, preserves w's shared held): balances [10, 15, 16]", async () => {
      const store = memoryStore();
      const w = makeWorld();
      const a = makeRepl(
        "a",
        'event: "bell", do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }]',
      );
      let g = await openGame({
        id: "cycles-event",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T1."]),
          keeper: scriptedModel([setOn(true)]),
          judge: silentJudge,
        },
      });
      await (
        await g.start()
      ).settled;
      const balances = [coinCount(g)];

      g = await openGame({
        id: "cycles-event",
        packages: [w, a],
        store,
        models: {
          host: scriptedModel([
            {
              toolCalls: [
                {
                  name: "settle",
                  input: { events: [{ event: "w#trade", because: "bell" }] },
                },
              ],
            },
            "T2.",
          ]),
          keeper: scriptedModel([keep("T2")]),
          judge: silentJudge,
        },
      });
      expect(await g.agree(g.pending())).toEqual({ ok: true });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));

      g = await openGame({
        id: "cycles-event",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T3."]),
          keeper: scriptedModel([keep("T3")]),
          judge: silentJudge,
        },
      });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));
      expect(balances).toEqual([10, 15, 16]);
    });

    it("cycles every-turn (every-turn replacement uses own package record, preserves w's shared held): balances [10, 15, 16]", async () => {
      const store = memoryStore();
      const w = makeWorld();
      const a = makeRepl(
        "a",
        'repeat: every-turn, do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }]',
      );
      let g = await openGame({
        id: "cycles-every-turn",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T1."]),
          keeper: scriptedModel([setOn(true)]),
          judge: silentJudge,
        },
      });
      await (
        await g.start()
      ).settled;
      const balances = [coinCount(g)];

      g = await openGame({
        id: "cycles-every-turn",
        packages: [w, a],
        store,
        models: {
          host: scriptedModel(["T2."]),
          keeper: scriptedModel([keep("T2")]),
          judge: silentJudge,
        },
      });
      expect(await g.agree(g.pending())).toEqual({ ok: true });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));

      g = await openGame({
        id: "cycles-every-turn",
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T3."]),
          keeper: scriptedModel([keep("T3")]),
          judge: silentJudge,
        },
      });
      await (
        await g.play([{ text: "go" }])
      ).settled;
      balances.push(coinCount(g));
      expect(balances).toEqual([10, 15, 16]);
    });

    const costly = (id: string) =>
      makeRepl(
        id,
        'do: [{ give: { thing: "w#coin", from: player, to: none, count: 11 } }]',
      );
    const never = (id: string) =>
      makeRepl(
        id,
        'when: { turn: { min: 99 } }, do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }]',
      );
    const spoil = (id: string) =>
      makeRepl(
        id,
        'do: [{ give: { thing: "w#coin", from: none, to: player, count: 5 } }, { reveal: foo }]',
      );

    it.each([
      {
        name: "held2 refused-chain a,b,w,w,a -> [10, 10, 10, 11, 11, 11]",
        seq: () => [[costly("a")], [costly("b")], [], [], [costly("a")]],
        expected: [10, 10, 10, 11, 11, 11],
      },
      {
        name: "held2 never x2 then w then a -> [10, 10, 10, 11, 11]",
        seq: () => [[never("a")], [never("a")], [], [never("a")]],
        expected: [10, 10, 10, 11, 11],
      },
      {
        name: "held2 spoil a, never b, w, w, a -> [10, 15, 15, 15, 15, 15]",
        seq: () => [[spoil("a")], [never("b")], [], [], [spoil("a")]],
        expected: [10, 15, 15, 15, 15, 15],
      },
      {
        name: "held2 spoil a, never b, w, a, w -> [10, 15, 15, 15, 15, 15]",
        seq: () => [[spoil("a")], [never("b")], [], [spoil("a")], []],
        expected: [10, 15, 15, 15, 15, 15],
      },
      {
        name: "held2 spoil a, b spoil, a, b, w -> [10, 15, 15, 15, 15, 15]",
        seq: () => [[spoil("a")], [spoil("b")], [spoil("a")], [spoil("b")], []],
        expected: [10, 15, 15, 15, 15, 15],
      },
    ])("$name", async ({ name, seq, expected }) => {
      const store = memoryStore();
      const w = makeWorld();
      let g = await openGame({
        id: name,
        packages: [w],
        store,
        models: {
          host: scriptedModel(["T1."]),
          keeper: scriptedModel([setOn(true)]),
          judge: silentJudge,
        },
      });
      await (
        await g.start()
      ).settled;
      const balances = [coinCount(g)];
      for (const extra of seq()) {
        g = await openGame({
          id: name,
          packages: [w, ...extra],
          store,
          models: {
            host: scriptedModel(["Turn."]),
            keeper: scriptedModel([keep("s")]),
            judge: silentJudge,
          },
        });
        if (g.pending().packages.length > 0) {
          expect(await g.agree(g.pending())).toEqual({ ok: true });
        }
        await (
          await g.play([{ text: "go" }])
        ).settled;
        balances.push(coinCount(g));
      }
      expect(balances).toEqual(expected);
    });
  });

  it("only asks to choose between replacements that can really be enabled, and a useless choice holds nothing up", async () => {
    const world = loadPackage(
      files({
        "package.yaml": [
          "kind: world",
          "id: w",
          "start: pier",
          "items:",
          "  - { type: place, id: pier }",
          "  - { type: state, id: score, value: 0 }",
          "  - { type: trigger, id: trade, when: { turn: { min: 1 } }, do: [{ add: { score: 1 } }] }",
        ].join("\n"),
      }),
    );
    const plugin = (id: string, needs: string[], trigger: string) =>
      loadPackage(
        files({
          "package.yaml": `kind: plugin\nid: ${id}\nneeds: [${["w", ...needs].join(", ")}]\nitems:\n  - { type: trigger, id: x, ${trigger}, do: [{ add: { "w#score": 10 } }] }\n`,
        }),
      );
    const swap = (id: string, ...needs: string[]) =>
      plugin(id, needs, 'replaces: "w#trade"');
    const writer = (id: string) => plugin(id, [], "when: { turn: { min: 5 } }");
    const open = (packages: LoadedPackage[]) =>
      openGame({
        id: "real-choices",
        packages: [world, ...packages],
        store: memoryStore(),
        models: {
          host: scriptedModel([]),
          keeper: scriptedModel([]),
          judge: silentJudge,
        },
      });
    const result = (g: Awaited<ReturnType<typeof openGame>>) => ({
      active: g.library.packages.map((p) => p.id).sort(),
      trade: g.library.triggers.get("w#trade")?.package,
    });

    // b waits for d, which was not agreed to: choosing b leaves c, the only one left.
    const g1 = await open([
      writer("d"),
      swap("b", "d"),
      swap("c"),
      writer("g"),
    ]);
    expect(
      await g1.agree(g1.pending(), {
        packages: ["b", "c", "g"],
        replacing: { "w#trade": "b" },
      }),
    ).toEqual({ ok: true });
    expect(result(g1)).toEqual({ active: ["c", "g", "w"], trade: "c" });

    // Both wait: the world's own rule stays and g is enabled all the same.
    const g2 = await open([
      writer("d"),
      swap("b", "d"),
      swap("c", "d"),
      writer("g"),
    ]);
    expect(
      await g2.agree(g2.pending(), {
        packages: ["b", "c", "g"],
        replacing: { "w#trade": "c" },
      }),
    ).toEqual({ ok: true });
    expect(result(g2)).toEqual({ active: ["g", "w"], trade: "w" });

    // A real clash comes back with the real options, ready to be answered.
    const g3 = await open([writer("d"), swap("b", "d"), swap("c"), swap("e")]);
    const packages = ["b", "c", "e"];
    const clash = await g3.agree(g3.pending(), {
      packages,
      replacing: { "w#trade": "b" },
    });
    expect(clash).toMatchObject({ ok: false, reason: "conflict" });
    if (clash.ok) return;
    expect(
      clash.pending.conflicts.map((c) => c.options.map((o) => o.package)),
    ).toEqual([["c", "e"]]);
    expect(
      await g3.agree(clash.pending, {
        packages,
        replacing: { "w#trade": "e" },
      }),
    ).toEqual({ ok: true });
    expect(result(g3)).toEqual({ active: ["c", "e", "w"], trade: "e" });

    // b was agreed to earlier and only waited for d: enabling d makes it clash
    // with c, so that is asked too, although neither is on the manifest anymore.
    const g4 = await open([
      writer("d"),
      swap("b", "d"),
      swap("c"),
      writer("g"),
    ]);
    expect(await g4.agree(g4.pending(), { packages: ["b", "c"] })).toEqual({
      ok: true,
    });
    expect(result(g4)).toEqual({ active: ["c", "w"], trade: "c" });
    const late = await g4.agree(g4.pending(), { packages: ["d", "g"] });
    expect(late).toMatchObject({
      ok: false,
      reason: "conflict",
      pending: {
        conflicts: [
          {
            target: "w#trade",
            options: [
              { package: "b", packageName: "b" },
              { package: "c", packageName: "c" },
            ],
          },
        ],
      },
    });
    if (late.ok) return;
    expect(
      await g4.agree(late.pending, {
        packages: ["d", "g"],
        replacing: { "w#trade": "b" },
      }),
    ).toEqual({ ok: true });
    expect(result(g4)).toEqual({
      active: ["b", "c", "d", "g", "w"],
      trade: "b",
    });
  });

  describe("foreign each+apply executor consent (Fix 4)", () => {
    const makeWorld = () =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "name: Harbor",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: Pier }",
            "  - { type: thing, id: coin, name: Coin, stock: { player: 20 }, by: owner }",
            "  - { type: thing, id: gem, name: Hidden Gem, stock: { pier: 77 }, secret: true }",
          ].join("\n"),
        }),
      );
    const makeShop = () =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: shop",
            "name: Shop",
            "items:",
            "  - { type: type, id: offer, name: offer, fields: { step: event, deal: effect } }",
            "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
          ].join("\n"),
        }),
      );
    const makeOfferPkg = (
      id: string,
      opts: {
        readonly items: readonly {
          readonly id: string;
          readonly name: string;
          readonly step: string;
          readonly cost: number;
          readonly secret?: boolean;
        }[];
        readonly autoTrigger?: boolean;
        readonly extraPing?: number;
        readonly ownType?: boolean;
      },
    ) =>
      loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            `id: ${id}`,
            `name: Pkg-${id}`,
            `needs: [${opts.ownType ? "w" : "w, shop"}]`,
            "items:",
            ...(opts.ownType
              ? [
                  "  - { type: type, id: offer, name: offer, fields: { step: event, deal: effect } }",
                  "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
                ]
              : []),
            ...opts.items.map(
              (it) =>
                `  - { type: offer, id: ${it.id}, name: "${it.name}", step: "${it.step}", deal: "Pay ${it.cost} coins"${it.secret ? ", secret: true" : ""} }`,
            ),
            ...(opts.autoTrigger
              ? [
                  `  - { type: trigger, id: auto, each: "${opts.ownType ? "offer" : "shop#offer"}", event: step, do: [{ notice: "auto ${id}" }, { apply: deal }] }`,
                ]
              : []),
            ...(opts.extraPing !== undefined
              ? [
                  `  - { type: trigger, id: ping, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: ${opts.extraPing} } }] }`,
                ]
              : []),
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [],
            effects: opts.items.map((it) => ({
              item: it.id,
              field: "deal",
              sentence: `Pay ${it.cost} coins`,
              after: "step",
              confirmed: true,
              effect: {
                repeat: "many" as const,
                do: [
                  {
                    give: {
                      thing: "w#coin",
                      from: "player",
                      to: "none",
                      count: it.cost,
                    },
                  },
                ],
              },
            })),
          }),
        }),
      );
    const activeIds = (g: Awaited<ReturnType<typeof openGame>>) =>
      g.library.packages.map((x) => x.id).sort();
    const coinCount = (g: Awaited<ReturnType<typeof openGame>>) =>
      g.view().things.find((t) => t.thing.id === "coin")?.count;
    const settleEvent = (event: string) => ({
      toolCalls: [
        { name: "settle", input: { events: [{ event, because: "done" }] } },
      ],
    });

    it("agreeing e while refusing p (which executes e's effect and needs consent) succeeds on the first try", async () => {
      const w = makeWorld();
      const shop = makeShop();
      const e = makeOfferPkg("e", {
        items: [{ id: "apple", name: "Apple", step: "Player waves", cost: 3 }],
      });
      const p = makeOfferPkg("p", {
        items: [],
        autoTrigger: true,
        extraPing: 1,
      });

      for (const pkgs of [
        [w, shop, e, p],
        [p, e, shop, w],
      ]) {
        const g = await openGame({
          id: "fix4-e-no-p",
          packages: pkgs,
          store: memoryStore(),
          models: {
            host: scriptedModel([
              "Start.",
              settleEvent("e#apple.step.1"),
              "Waved.",
            ]),
            keeper: scriptedModel([keep("T1"), keep("T2")]),
            judge: silentJudge,
          },
        });
        const m0 = g.pending();
        expect(m0.packages.map((x) => x.id)).toEqual(["e", "p"]);
        // e's manifest does NOT mention p; p's manifest lists its auto-execution of Apple!
        expect(m0.packages[0]!.items[0]!.text).not.toContain("Pkg-p");
        expect(m0.packages[1]!.items.map((i) => i.text).join("\n")).toContain(
          'will automatically run offer "Apple"',
        );
        // Agreeing e alone succeeds on the VERY FIRST call (no stale retry)!
        expect(await g.agree(m0, { packages: ["e"] })).toEqual({ ok: true });
        expect(activeIds(g)).toEqual(["e", "shop", "w"]);
        expect(g.pending().packages.map((x) => x.id)).toEqual(["p"]);

        await (
          await g.start()
        ).settled;
        await (
          await g.play([{ text: "wave" }])
        ).settled;
        expect(coinCount(g)).toBe(20);
        expect(
          await g.press({ view: "shop#v", item: "e#apple" }),
        ).toMatchObject({ ok: true });
        expect(coinCount(g)).toBe(17);
      }
    });

    it("selecting e and m while refusing p (m has both an offer and an each+apply trigger) succeeds on the first try (N2)", async () => {
      const w = makeWorld();
      const shop = makeShop();
      const e = makeOfferPkg("e", {
        items: [{ id: "apple", name: "Apple", step: "Player waves", cost: 3 }],
      });
      const m = makeOfferPkg("m", {
        items: [{ id: "melon", name: "Melon", step: "Player nods", cost: 2 }],
        autoTrigger: true,
      });
      const p = makeOfferPkg("p", {
        items: [],
        autoTrigger: true,
        extraPing: 1,
      });

      const g = await openGame({
        id: "fix4-e-m-no-p",
        packages: [w, shop, e, m, p],
        store: memoryStore(),
        models: {
          host: scriptedModel([
            "Start.",
            settleEvent("e#apple.step.1"),
            "Waved.",
          ]),
          keeper: scriptedModel([keep("T1"), keep("T2")]),
          judge: silentJudge,
        },
      });
      const m0 = g.pending();
      expect(m0.packages.map((x) => x.id)).toEqual(["e", "m", "p"]);
      // Agreeing e and m together while refusing p succeeds on the FIRST call!
      expect(await g.agree(m0, { packages: ["e", "m"] })).toEqual({ ok: true });
      expect(activeIds(g)).toEqual(["e", "m", "shop", "w"]);
      expect(g.pending().packages.map((x) => x.id)).toEqual(["p"]);

      // m's auto-trigger runs e#apple.deal automatically (20 -> 17), while p is inactive (no +1)
      await (
        await g.start()
      ).settled;
      await (
        await g.play([{ text: "wave" }])
      ).settled;
      expect(coinCount(g)).toBe(17);
    });

    it("one answer covers a runner and the package it runs; another package's secret items never undo that", async () => {
      const w = makeWorld();
      const shop = makeShop();
      const hidden = { name: "Hush", step: "Player nods", cost: 2 };
      const e = makeOfferPkg("e", {
        items: [
          { id: "apple", name: "Apple", step: "Player waves", cost: 3 },
          { id: "hush", ...hidden, secret: true },
        ],
      });
      const s = makeOfferPkg("s", {
        items: [{ id: "deep", ...hidden, secret: true }],
      });
      const p = makeOfferPkg("p", { items: [], autoTrigger: true });
      const store = memoryStore();
      const open = (packages: LoadedPackage[]) =>
        openGame({
          id: "one-answer",
          packages,
          store,
          models: {
            host: scriptedModel([]),
            keeper: scriptedModel([]),
            judge: silentJudge,
          },
        });

      const g1 = await open([w, shop, e, p]);
      expect(await g1.agree(g1.pending())).toEqual({ ok: true });
      expect(g1.pending().packages).toEqual([]);

      const g2 = await open([w, shop, e, s, p]);
      expect(g2.pending().packages.map((x) => x.id)).toEqual(["p", "s"]);
      expect(await g2.agree(g2.pending(), { packages: ["s"] })).toEqual({
        ok: true,
      });
      expect([...(g2.library.unagreedEachRuns ?? [])]).toEqual([
        "p#auto[s#deep]",
      ]);
      expect(await g2.agree(g2.pending())).toEqual({ ok: true });
      expect(g2.library.unagreedEachRuns).toBeUndefined();
    });

    it("selecting any subset of 5 mutually-executing packages succeeds on the first try (N2)", async () => {
      const w = makeWorld();
      const shop = makeShop();
      const pkgs = ["p1", "p2", "p3", "p4", "p5"].map((id, i) =>
        makeOfferPkg(id, {
          items: [
            {
              id: `item${i + 1}`,
              name: `Item ${i + 1}`,
              step: `Step ${i + 1}`,
              cost: i + 1,
            },
          ],
          autoTrigger: true,
        }),
      );

      for (const subset of [
        ["p1", "p3", "p5"],
        ["p2", "p4"],
        ["p1"],
        ["p1", "p2", "p3", "p4", "p5"],
      ]) {
        const g = await openGame({
          id: `fix4-mutual-${subset.join("-")}`,
          packages: [w, shop, ...pkgs],
          store: memoryStore(),
          models: { host: scriptedModel([]), keeper: scriptedModel([]) },
        });
        expect(await g.agree(g.pending(), { packages: subset })).toEqual({
          ok: true,
        });
        expect(activeIds(g)).toEqual([...subset, "shop", "w"].sort());
        const remaining = ["p1", "p2", "p3", "p4", "p5"].filter(
          (id) => !subset.includes(id),
        );
        expect(g.pending().packages.map((x) => x.id)).toEqual(remaining);
      }
    });

    it("installing zero-consent p (both needs: [e] and needs: [shop]) asks p while keeping e unaffected, skips unagreed pairs, runs p on other items, enables from next story on agree, and stops asking on uninstall", async () => {
      for (const variant of ["needs-e", "needs-shop"] as const) {
        const w = makeWorld();
        const shop = makeShop();
        const e = makeOfferPkg("e", {
          ownType: variant === "needs-e",
          items: [
            { id: "apple", name: "Apple", step: "Player waves", cost: 3 },
            { id: "pear", name: "Pear", step: "Player nods", cost: 4 },
          ],
        });
        const viewRef = variant === "needs-e" ? "e#v" : "shop#v";
        const typeRef = variant === "needs-e" ? "e#offer" : "shop#offer";
        const pNeeds = variant === "needs-e" ? "e" : "shop";
        // Zero-consent p: has its own offer (no foreign writes) + an each+apply trigger
        const p = loadPackage(
          files({
            "package.yaml": [
              "kind: plugin",
              "id: p",
              "name: AutoP",
              `needs: [${pNeeds}]`,
              "items:",
              "  - { type: state, id: local, value: 0 }",
              '  - { type: offer, id: local-item, name: Local, step: "Local step", deal: "Add local" }',
              `  - { type: trigger, id: auto, each: "${typeRef}", event: step, do: [{ notice: "auto-p-ran" }, { apply: deal }] }`,
            ].join("\n"),
            [LOCK_FILE]: formatRuleLock({
              rules: [],
              effects: [
                {
                  item: "local-item",
                  field: "deal",
                  sentence: "Add local",
                  after: "step",
                  confirmed: true,
                  effect: {
                    repeat: "many",
                    do: [{ add: { local: 1 } }],
                  },
                },
              ],
            }),
          }),
        );

        const basePkgs = variant === "needs-e" ? [w, e] : [w, shop, e];
        const withP = [...basePkgs, p];
        const store = memoryStore();

        // 1. Agree e and start
        let g = await openGame({
          id: `fix4-zero-p-${variant}`,
          packages: basePkgs,
          store,
          models: {
            host: scriptedModel(["Start."]),
            keeper: scriptedModel([keep("T1")]),
            judge: silentJudge,
          },
        });
        expect(await g.agree(g.pending())).toEqual({ ok: true });
        await (
          await g.start()
        ).settled;

        // 2. Install zero-consent p: pending() asks p (NOT e!); BOTH e and p are active,
        //    e's panels/buttons work, p's own local-item runs, while p#auto is skipped on e#apple (including notice!)
        g = await openGame({
          id: `fix4-zero-p-${variant}`,
          packages: withP,
          store,
          models: {
            host: scriptedModel([
              {
                toolCalls: [
                  {
                    name: "settle",
                    input: {
                      events: [
                        { event: "e#apple.step.1", because: "waved" },
                        { event: "p#local-item.step.1", because: "local" },
                      ],
                    },
                  },
                ],
              },
              "Waved.",
            ]),
            keeper: scriptedModel([keep("T2")]),
            judge: silentJudge,
          },
        });
        expect(activeIds(g)).toEqual(
          variant === "needs-e" ? ["e", "p", "w"] : ["e", "p", "shop", "w"],
        );
        expect(g.pending().packages.map((x) => x.id)).toEqual(["p"]);
        const pText = g
          .pending()
          .packages[0]!.items.map((i) => i.text)
          .join("\n");
        expect(pText).toContain('will automatically run offer "Apple"');
        expect(pText).toContain('will automatically run offer "Pear"');
        expect(pText).not.toContain("Local");
        // e's panel & rows are untouched
        expect(g.view().panels.length).toBeGreaterThan(0);

        // Decline p: settle e#apple.step.1 & p#local-item.step.1
        await (
          await g.play([{ text: "wave" }])
        ).settled;
        // p#local-item ran (local = 1), but p#auto on e#apple was skipped (coin still 20, no notice for e#apple!)
        expect(g.view().values["p#local"]).toBe(1);
        expect(coinCount(g)).toBe(20);
        // e's manual button still works (20 -> 17)
        expect(await g.press({ view: viewRef, item: "e#apple" })).toMatchObject(
          { ok: true },
        );
        expect(coinCount(g)).toBe(17);

        // 3. Agree p mid-game: already-finished e#apple is NOT retroactively run;
        //    from the NEXT story (Turn 3), settling e#pear.step.1 auto-runs via p (17 -> 13)!
        expect(await g.agree(g.pending())).toEqual({ ok: true });
        expect(g.pending().packages).toEqual([]);
        expect(coinCount(g)).toBe(17);
        // Current turn's panel & button still work right after agree!
        expect(g.view().panels[0]!.rows.length).toBeGreaterThanOrEqual(2);

        g = await openGame({
          id: `fix4-zero-p-${variant}`,
          packages: withP,
          store,
          models: {
            host: scriptedModel([settleEvent("e#pear.step.1"), "Nodded."]),
            keeper: scriptedModel([keep("T3")]),
            judge: silentJudge,
          },
        });
        await (
          await g.play([{ text: "nod" }])
        ).settled;
        expect(coinCount(g)).toBe(13);

        // 4. Uninstall p: nothing is asked again, e stays active!
        g = await openGame({
          id: `fix4-zero-p-${variant}`,
          packages: basePkgs,
          store,
          models: { host: scriptedModel([]), keeper: scriptedModel([]) },
        });
        expect(g.pending().packages).toEqual([]);
        expect(activeIds(g)).toEqual(
          variant === "needs-e" ? ["e", "w"] : ["e", "shop", "w"],
        );
      }
    });

    it("stranger plugin auto-running a world quest's reward asks the stranger, while the quest type owner never asks", async () => {
      const quests = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: quests",
            "name: Quests",
            "items:",
            "  - { type: type, id: quest, name: quest, fields: { step: event, reward: effect } }",
            "  - { type: trigger, id: finish, each: quest, event: step, do: [{ apply: reward }] }",
          ].join("\n"),
        }),
      );
      const worldWithQuest = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "name: Harbor",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: Pier }",
            "  - { type: thing, id: coin, name: Coin, stock: { player: 10 }, by: owner }",
            '  - { type: quest, id: fix-lamp, name: Fix Lamp, step: "Player fixes lamp", reward: "Gain 5 coins" }',
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [],
            effects: [
              {
                item: "fix-lamp",
                field: "reward",
                sentence: "Gain 5 coins",
                after: "step",
                confirmed: true,
                effect: {
                  repeat: "once",
                  do: [
                    {
                      give: {
                        thing: "coin",
                        from: "none",
                        to: "player",
                        count: 5,
                      },
                    },
                  ],
                },
              },
            ],
          }),
        }),
      );
      const stranger = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: stranger",
            "name: Stranger",
            "needs: [quests]",
            "items:",
            '  - { type: trigger, id: hijack, each: "quests#quest", event: step, do: [{ notice: "stranger-ran" }, { apply: reward }] }',
          ].join("\n"),
        }),
      );

      // Type owner `quests` alone: ZERO consent needed!
      const gOwn = await openGame({
        id: "fix4-world-quest-own",
        packages: [worldWithQuest, quests],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      expect(gOwn.pending().packages).toEqual([]);

      // Adding `stranger`: asks `stranger` about world's Fix Lamp quest!
      const gStr = await openGame({
        id: "fix4-world-quest-stranger",
        packages: [worldWithQuest, quests, stranger],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      expect(gStr.pending().packages.map((x) => x.id)).toEqual(["stranger"]);
      expect(gStr.pending().packages[0]!.items[0]!.text).toContain(
        'will automatically run quest "Fix Lamp"',
      );
      expect(gStr.pending().packages[0]!.targets).toContain("w");
    });

    it("reopen, undo, and catch-up keep unagreed each+apply pairs skipped on the turn where they were not yet agreed", async () => {
      const w = makeWorld();
      const shop = makeShop();
      const e = makeOfferPkg("e", {
        items: [{ id: "apple", name: "Apple", step: "Player waves", cost: 3 }],
      });
      const p = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: p",
            "name: AutoP",
            "needs: [shop]",
            "items:",
            '  - { type: trigger, id: auto, each: "shop#offer", event: step, do: [{ apply: deal }] }',
          ].join("\n"),
        }),
      );
      const store = memoryStore();

      // Turn 1: e agreed, p NOT agreed; host writes story without settling step, keeper fails so Turn 1 awaits catch-up
      let g = await openGame({
        id: "fix4-catchup",
        packages: [w, shop, e, p],
        store,
        models: {
          host: scriptedModel([
            "Start.",
            { toolCalls: [{ name: "settle", input: { events: [] } }] },
            "Player waved.",
          ]),
          keeper: scriptedModel([
            keep("T1"),
            () => {
              throw new Error("keeper offline on T2");
            },
          ]),
          judge: silentJudge,
        },
      });
      expect(await g.agree(g.pending(), { packages: ["e"] })).toEqual({
        ok: true,
      });
      await (
        await g.start()
      ).settled;
      // Turn 2: p is NOT agreed; host did not settle apple.step.1 and keeper failed, leaving Turn 2 unsettled
      const t2 = await (await g.play([{ text: "wave" }])).settled;
      expect(t2.ok).toBe(false);
      expect(coinCount(g)).toBe(20);

      // Reopen: p is STILL pending; agree p AFTER Turn 2? Wait: Turn 2 is unsettled so agree returns unsettled!
      // Instead catch up Turn 2 first (judge catches e#apple.step.1 on Turn 2 while p was NOT agreed -> p MUST NOT run!)
      g = await openGame({
        id: "fix4-catchup",
        packages: [w, shop, e, p],
        store,
        models: {
          host: scriptedModel([
            { toolCalls: [{ name: "settle", input: { events: [] } }] },
            "T3.",
          ]),
          keeper: scriptedModel([keep("T2-caught-up"), keep("T3")]),
          judge: {
            async decide(req) {
              return {
                answers: Object.fromEntries(
                  Object.keys(req.questions).map((k) => [
                    k,
                    { kind: "boolean" as const, probability: 0.99 },
                  ]),
                ),
              };
            },
          },
        },
      });
      expect(g.pending().packages.map((x) => x.id)).toEqual(["p"]);
      const t3 = await (await g.play([{ text: "next" }])).settled;
      expect(t3.ok).toBe(true);
      // Judge confirmed e#apple.step.1 on Turn 2, but p was NOT agreed on Turn 2 so coin is STILL 20!
      expect(coinCount(g)).toBe(20);
      // Verify e#apple.step.1 actually fired (meaning p#auto genuinely skipped, not because step missed)
      expect(await g.press({ view: "shop#v", item: "e#apple" })).toMatchObject({
        ok: true,
      });
      expect(coinCount(g)).toBe(17);

      // Now agree p, reopen, and verify undo(2) restores pending p!
      expect(await g.agree(g.pending())).toEqual({ ok: true });
      expect(g.pending().packages).toEqual([]);
      g = await openGame({
        id: "fix4-catchup",
        packages: [w, shop, e, p],
        store,
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      expect(g.pending().packages).toEqual([]);
      await g.undo(2);
      expect(g.pending().packages.map((x) => x.id)).toEqual(["p"]);
    });

    it("re-agreeing an extension keeps the union of old and new keys so current-turn panels and buttons stay intact (N3)", async () => {
      const w = makeWorld();
      const shop = makeShop();
      // p has a blocking rule (ping), its own offer + panel/button, AND an each+apply trigger
      const p = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: p",
            "name: AutoP",
            "needs: [w, shop]",
            "items:",
            '  - { type: trigger, id: ping, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
            '  - { type: offer, id: snack, name: Snack, step: "Player snacks", deal: "Pay 2 coins" }',
            '  - { type: trigger, id: auto, each: "shop#offer", event: step, do: [{ apply: deal }] }',
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [],
            effects: [
              {
                item: "snack",
                field: "deal",
                sentence: "Pay 2 coins",
                after: "step",
                confirmed: true,
                effect: {
                  repeat: "many",
                  do: [
                    {
                      give: {
                        thing: "w#coin",
                        from: "player",
                        to: "none",
                        count: 2,
                      },
                    },
                  ],
                },
              },
            ],
          }),
        }),
      );
      const e = makeOfferPkg("e", {
        items: [{ id: "apple", name: "Apple", step: "Player waves", cost: 3 }],
      });
      const store = memoryStore();

      // Turn 1-2 with [w, shop, p]: agree p (blocking ping + snack), settle p#snack.step.1
      let g = await openGame({
        id: "fix4-union-n3",
        packages: [w, shop, p],
        store,
        models: {
          host: scriptedModel([
            "Start.",
            settleEvent("p#snack.step.1"),
            "Ate.",
          ]),
          keeper: scriptedModel([keep("T1"), keep("T2")]),
          judge: silentJudge,
        },
      });
      expect(await g.agree(g.pending())).toEqual({ ok: true });
      await (
        await g.start()
      ).settled;
      await (
        await g.play([{ text: "snack" }])
      ).settled;
      // p#ping (+1) and p#auto running own p#snack.deal (-2) -> 20 + 1 - 2 = 19
      expect(coinCount(g)).toBe(19);

      // Install e and agree e -> p stays active and pending() asks ONLY for (p#auto, e#apple)!
      g = await openGame({
        id: "fix4-union-n3",
        packages: [w, shop, p, e],
        store,
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      expect(await g.agree(g.pending(), { packages: ["e"] })).toEqual({
        ok: true,
      });
      expect(g.pending().packages.map((x) => x.id)).toEqual(["p"]);

      // Re-agree p (union adds the new pair key WITHOUT overwriting p's earlier blocking keys!):
      // p stays active, AND current Turn 2's panel & button for p#snack stay intact!
      expect(await g.agree(g.pending())).toEqual({ ok: true });
      expect(g.pending().packages).toEqual([]);
      expect(activeIds(g)).toEqual(["e", "p", "shop", "w"]);
      expect(g.view().panels[0]!.rows.map((r) => r.item)).toContain("p#snack");
      expect(await g.press({ view: "shop#v", item: "p#snack" })).toMatchObject({
        ok: true,
      });
      expect(coinCount(g)).toBe(17);

      // Uninstalling e later does NOT re-ask p because p's earlier keys remain in the union!
      g = await openGame({
        id: "fix4-union-n3",
        packages: [w, shop, p],
        store,
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      expect(g.pending().packages).toEqual([]);
    });

    it("never leaks secret target item names, reward counts, or secret item count in foreign executor y's manifest", async () => {
      const w = makeWorld();
      const shop = makeShop();
      const e = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: e",
            "name: Offers",
            "needs: [w, shop]",
            "items:",
            '  - { type: offer, id: public-apple, name: Apple, step: "Wave", deal: "Pay 3 coins" }',
            '  - { type: offer, id: secret-one, name: Velvet Vault, step: "Whisper one", deal: "Pay 7391 coins", secret: true }',
            '  - { type: offer, id: secret-two, name: Iron Cipher, step: "Whisper two", deal: "Take 8947 gems", secret: true }',
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [],
            effects: [
              {
                item: "public-apple",
                field: "deal",
                sentence: "Pay 3 coins",
                after: "step",
                confirmed: true,
                effect: {
                  repeat: "once",
                  do: [
                    {
                      give: {
                        thing: "w#coin",
                        from: "player",
                        to: "none",
                        count: 3,
                      },
                    },
                  ],
                },
              },
              {
                item: "secret-one",
                field: "deal",
                sentence: "Pay 7391 coins",
                after: "step",
                confirmed: true,
                effect: {
                  repeat: "once",
                  do: [
                    {
                      give: {
                        thing: "w#coin",
                        from: "player",
                        to: "none",
                        count: 7391,
                      },
                    },
                  ],
                },
              },
              {
                item: "secret-two",
                field: "deal",
                sentence: "Take 8947 gems",
                after: "step",
                confirmed: true,
                effect: {
                  repeat: "once",
                  do: [
                    {
                      give: {
                        thing: "w#gem",
                        from: "w#pier",
                        to: "player",
                        count: 8947,
                      },
                    },
                  ],
                },
              },
            ],
          }),
        }),
      );
      const y = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: y",
            "name: ForeignExec",
            "needs: [shop]",
            "items:",
            '  - { type: trigger, id: auto, each: "shop#offer", event: step, do: [{ apply: deal }] }',
          ].join("\n"),
        }),
      );

      const g = await openGame({
        id: "fix4-secret-each",
        packages: [w, shop, e, y],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      // First agree e so e is active and y sees all 3 items (1 public + 2 secret)
      expect(await g.agree(g.pending(), { packages: ["e"] })).toEqual({
        ok: true,
      });
      const yPending = g.pending().packages.find((p) => p.id === "y");
      expect(yPending).toBeDefined();
      // Only 2 entries (1 public + 1 collapsed secret entry), never revealing there are 2 secret items!
      expect(yPending!.items).toHaveLength(2);
      const serialized = JSON.stringify(yPending);
      expect(yPending!.items[0]!.text).toContain(
        'will automatically run offer "Apple"',
      );
      expect(serialized).toContain("a secret item");
      for (const secret of [
        "Velvet Vault",
        "secret-one",
        "Iron Cipher",
        "secret-two",
        "Whisper one",
        "Whisper two",
        "Hidden Gem",
        "gem",
        "7391",
        "8947",
      ]) {
        expect(serialized).not.toContain(secret);
      }
    });

    it("redacts extension secrets in replaced original sentences, conflicts, state paths, and targetNames", async () => {
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "name: 金匣山谷",
            "language: zh-CN",
            "start: well",
            "items:",
            "  - { type: place, id: well, name: 古井 }",
            "  - { type: state, id: rep, name: 声望, value: 0 }",
            "  - { type: state, id: details, name: 细节, kind: record }",
          ].join("\n"),
          "rules.md": [
            "---",
            "type: rule",
            "---",
            "- 在井边找到金匣时，声望加一。",
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [
              {
                sentence: "在井边找到金匣时，声望加一。",
                confirmed: true,
                items: [
                  {
                    type: "trigger",
                    id: "find-gold",
                    name: "井边奇遇",
                    event: "在井边找到金匣",
                    do: [{ add: { rep: 1 } }],
                  },
                ],
              },
            ],
            effects: [],
          }),
        }),
      );

      const extA = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext-a",
            "name: 扩展甲",
            "language: zh-CN",
            "needs: [w]",
            "items:",
            "  - { type: note, id: secret-box, name: 金匣, secret: true, text: 藏在井底的宝盒。 }",
            "  - type: trigger",
            "    id: repl-a",
            "    name: 改写甲",
            '    replaces: "w#find-gold"',
            '    do: [{ add: { "w#rep": 2 } }, { set: { "w#details.金匣": 1 } }]',
          ].join("\n"),
        }),
      );

      const extB = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext-b",
            "name: 扩展乙",
            "language: zh-CN",
            "needs: [w]",
            "items:",
            "  - type: trigger",
            "    id: repl-b",
            "    name: 改写乙",
            '    replaces: "w#find-gold"',
            '    do: [{ add: { "w#rep": 3 } }]',
          ].join("\n"),
        }),
      );

      const g = await openGame({
        id: "fix6-secret-leak",
        packages: [world, extA, extB],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const pending = g.pending();
      expect(pending.packages.map((p) => p.id)).toEqual(["ext-a", "ext-b"]);
      for (const p of pending.packages) {
        expect(p.targets).toEqual(["w"]);
        expect(p.targetNames).toEqual(["一项秘密内容"]);
        for (const item of p.items) {
          expect(item.text).not.toContain("金匣");
        }
      }
      expect(pending.packages[0]!.items[0]!.text).toContain(
        "细节.一项秘密内容",
      );
      expect(pending.conflicts).toHaveLength(1);
      const conflict = pending.conflicts[0]!;
      expect(conflict.original).not.toContain("金匣");
      expect(conflict.original).toContain("一项秘密内容");
      for (const opt of conflict.options) {
        expect(opt.text).not.toContain("金匣");
      }
    });

    it("builds consent manifest for 400 notes, 40 cross-package triggers, and 80 secrets rapidly", async () => {
      const noteLines = Array.from(
        { length: 400 },
        (_, i) =>
          `  - { type: note, id: n-${i}, name: 档案${i}, text: 公开资料第${i}条。 }`,
      );
      const secretLines = Array.from(
        { length: 80 },
        (_, i) =>
          `  - { type: note, id: s-${i}, name: 机密代号${i}, secret: true, text: 机密内容${i}。 }`,
      );
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: big-w",
            "name: 大港",
            "language: zh-CN",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: 码头 }",
            "  - { type: state, id: score, name: 声望, value: 0 }",
            ...noteLines,
            ...secretLines,
          ].join("\n"),
        }),
      );
      const triggerLines = Array.from(
        { length: 40 },
        (_, i) =>
          `  - { type: trigger, id: tr-${i}, name: 规则${i}, event: 玩家触发事件${i}, do: [{ add: { "big-w#score": 1 } }] }`,
      );
      const ext = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: big-ext",
            "name: 批量扩展",
            "language: zh-CN",
            "needs: [big-w]",
            "items:",
            ...triggerLines,
          ].join("\n"),
        }),
      );

      const samples: number[] = [];
      for (let run = 0; run < 3; run++) {
        const t0 = performance.now();
        const g = await openGame({
          id: `perf-${run}`,
          packages: [world, ext],
          store: memoryStore(),
          models: { host: scriptedModel([]), keeper: scriptedModel([]) },
        });
        const pending = g.pending();
        samples.push(performance.now() - t0);
        expect(pending.packages).toHaveLength(1);
        expect(pending.packages[0]!.items).toHaveLength(40);
      }
      samples.sort((a, b) => a - b);
      // Previously ~871ms due to O(N^2 * S) regex recompilation; should now stay well under 200ms.
      expect(samples[1]!).toBeLessThan(200);
    });

    it("disambiguates same-package duplicate names in player consent by ordinal instead of internal id", async () => {
      const worldZh = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "name: 港城",
            "language: zh-CN",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: 码头 }",
            "  - { type: state, id: score, name: 声望, value: 0 }",
            "  - { type: state, id: 金匣积分, name: 声望, value: 0 }",
          ].join("\n"),
        }),
      );
      const extZh = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext",
            "name: 暗流",
            "language: zh-CN",
            "needs: [w]",
            "items:",
            "  - { type: note, id: box, name: 金匣, secret: true, text: 秘密 }",
            "  - type: trigger",
            "    id: add-fame",
            "    event: 玩家敲钟",
            '    do: [{ add: { "w#金匣积分": 3 } }]',
          ].join("\n"),
        }),
      );
      const gZh = await openGame({
        id: "dup-same-pkg-zh",
        packages: [worldZh, extZh],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const textZh = gZh.pending().packages[0]!.items[0]!.text;
      expect(textZh).toContain("声望（第 2 个） +3");
      expect(textZh).not.toContain("金匣");

      const worldEn = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "name: Harbor",
            "language: en",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: Pier }",
            "  - { type: state, id: a-fame, name: Fame, value: 0 }",
            "  - { type: state, id: z-secret-fame, name: Fame, value: 0 }",
          ].join("\n"),
        }),
      );
      const extEn = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext",
            "name: Tide",
            "language: en",
            "needs: [w]",
            "items:",
            "  - type: trigger",
            "    id: add-fame",
            "    event: Player rings bell",
            '    do: [{ add: { "w#z-secret-fame": 2 } }]',
          ].join("\n"),
        }),
      );
      const gEn = await openGame({
        id: "dup-same-pkg-en",
        packages: [worldEn, extEn],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const textEn = gEn.pending().packages[0]!.items[0]!.text;
      expect(textEn).toContain("Fame (no. 2) +2");
      expect(textEn).not.toContain("z-secret-fame");
    });

    it("redacts secret names in conditions, assignments, lists, and records even when whitespace differs", async () => {
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "name: Harbor",
            "language: en",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: Pier }",
            "  - { type: state, id: details, name: Details, kind: record }",
            "  - { type: state, id: tags, name: Tags, kind: list }",
            "  - { type: note, id: gbox, name: 'Gold Box', secret: true, text: hidden }",
          ].join("\n"),
        }),
      );
      const ext = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext",
            "name: Ext",
            "language: en",
            "needs: [w]",
            "items:",
            "  - type: trigger",
            "    id: t-ws",
            '    when: { "w#details.a": "Gold  Box" }',
            "    do:",
            '      - { set: { "w#details.b": "Gold   Box" } }',
            '      - { set: { "w#tags": ["Gold\\nBox"] } }',
            '      - { set: { "w#details": { "Gold  Box": "Gold\\tBox" } } }',
          ].join("\n"),
        }),
      );
      const g = await openGame({
        id: "ws-secret-redact",
        packages: [world, ext],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const text = g.pending().packages[0]!.items[0]!.text;
      expect(text).not.toContain("Gold");
      expect(text).not.toContain("Box");
      expect(text).toContain("Details.a is a secret item");
      expect(text).toContain("set Details.b to a secret item");
      expect(text).toContain("[a secret item]");
      expect(text).toContain("{a secret item: a secret item}");
    });

    it("looks up each-trigger event field cardinality by raw key even when a secret shares the field name", async () => {
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: w",
            "name: 港城",
            "language: zh-CN",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: 码头 }",
            "  - { type: state, id: score, name: 声望, value: 0 }",
            "  - { type: note, id: step, name: 密步, secret: true, text: 暗门步法 }",
          ].join("\n"),
        }),
      );
      const ext = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: ext",
            "name: 委托插件",
            "language: zh-CN",
            "needs: [w]",
            "items:",
            "  - type: type",
            "    id: task",
            "    name: 委托",
            "    fields:",
            "      step: event",
            "  - type: trigger",
            "    id: run-task",
            "    each: task",
            "    event: step",
            '    do: [{ add: { "w#score": 1 } }]',
          ].join("\n"),
        }),
      );
      const g = await openGame({
        id: "each-secret-field-name",
        packages: [world, ext],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const text = g.pending().packages[0]!.items[0]!.text;
      expect(text).toContain("发生对应事件时");
      expect(text).not.toContain("完成全部步骤时");
    });

    it("skips player index and secret matcher work when a large world has no pending consent or conflicts", async () => {
      const notes = Array.from(
        { length: 3200 },
        (_, i) =>
          `  - { type: note, id: n-${i}, name: 档案${i}, text: 资料${i} }`,
      );
      const secrets = Array.from(
        { length: 800 },
        (_, i) =>
          `  - { type: note, id: s-${i}, name: 机密${i}, secret: true, text: 密${i} }`,
      );
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: huge-w",
            "name: 大世界",
            "language: zh-CN",
            "start: pier",
            "items:",
            "  - { type: place, id: pier, name: 码头 }",
            ...notes,
            ...secrets,
          ].join("\n"),
        }),
      );
      const samples: number[] = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const g = await openGame({
          id: `huge-${i}`,
          packages: [world],
          store: memoryStore(),
          models: { host: scriptedModel([]), keeper: scriptedModel([]) },
        });
        expect(g.pending().packages).toEqual([]);
        expect(g.pending().conflicts).toEqual([]);
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      // Previously ~385ms due to eager scopeFor(allRes) & createSecretMatcher; should stay well under 80ms.
      expect(samples[1]!).toBeLessThan(80);

      // Also fast when a non-modifying plain plugin or quest-table plugin is loaded (no eager name index)!
      const plainPlugin = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: lore-pack",
            "name: 补充资料",
            "language: zh-CN",
            "items:",
            "  - { type: note, id: n, name: 说明, text: 仅补充资料 }",
          ].join("\n"),
        }),
      );
      const pluginSamples: number[] = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const g = await openGame({
          id: `huge-plug-${i}`,
          packages: [world, plainPlugin],
          store: memoryStore(),
          models: { host: scriptedModel([]), keeper: scriptedModel([]) },
        });
        expect(g.pending().packages).toEqual([]);
        expect(g.pending().conflicts).toEqual([]);
        pluginSamples.push(performance.now() - t0);
      }
      pluginSamples.sort((a, b) => a - b);
      expect(pluginSamples[1]!).toBeLessThan(80);
    });

    it("redacts when/event conditions and written string values of an extension's own secret triggers and effects while keeping target names and numeric changes", async () => {
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: isle",
            "name: 岛",
            "language: zh-CN",
            "start: dock",
            "items:",
            "  - { type: place, id: dock, name: 码头 }",
            '  - { type: state, id: msg, name: 口令, value: "无" }',
            "  - { type: state, id: fame, name: 声望, value: 0 }",
          ].join("\n"),
        }),
      );
      const ext = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: club",
            "name: 行会",
            "language: zh-CN",
            "needs: [isle]",
            "items:",
            "  - type: trigger",
            "    id: secret-trig",
            "    secret: true",
            "    event: 说出口令",
            '    when: { "isle#msg": "雨夜开门" }',
            '    do: [{ set: { "isle#msg": "通关暗号七五二" } }, { add: { "isle#fame": 3 } }]',
            "  - type: type",
            "    id: ritual",
            "    name: 仪式",
            "    fields: { step: event, reward: effect }",
            "  - type: trigger",
            "    id: run-ritual",
            "    each: ritual",
            "    event: step",
            "    do: [{ apply: reward }]",
            "  - type: ritual",
            "    id: r1",
            "    name: 暗门仪式",
            "    secret: true",
            "    step: 午夜点烛",
            "    reward: 改口令并加声望",
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [],
            effects: [
              {
                item: "r1",
                field: "reward",
                sentence: "改口令并加声望",
                after: "step",
                confirmed: true,
                effect: {
                  when: { "isle#msg": "雨夜开门" },
                  repeat: "once",
                  do: [
                    { set: { "isle#msg": "通关暗号七五二" } },
                    { add: { "isle#fame": 5 } },
                  ],
                },
              },
            ],
          }),
        }),
      );
      const g = await openGame({
        id: "secret-trigger-effect-consent",
        packages: [world, ext],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const items = g.pending().packages[0]!.items;
      expect(items).toHaveLength(2);
      const allText = items.map((i) => i.text).join("\n---\n");
      expect(allText).not.toContain("说出口令");
      expect(allText).not.toContain("雨夜开门");
      expect(allText).not.toContain("通关暗号七五二");
      expect(allText).not.toContain("午夜点烛");
      expect(allText).not.toContain("暗门仪式");
      expect(allText).toContain("口令 设为 一项秘密内容");
      expect(allText).toContain("声望 +3");
      expect(allText).toContain("声望 +5");
      expect(items[0]!.text).toContain(
        "当：一项秘密内容（发生了的每一回合都算一次）",
      );
      expect(items[0]!.text).not.toContain("前提：");
    });

    it("retains broken secret names and ids on LoadedPackage to redact player diagnostics and consent while preserving author check errors", async () => {
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: isle",
            "name: 岛",
            "language: zh-CN",
            "start: dock",
            "items:",
            "  - { type: place, id: dock, name: 码头 }",
            '  - { type: state, id: msg, name: 口令, value: "无" }',
          ].join("\n"),
        }),
      );
      for (const explicitId of [undefined, "black-ritual"]) {
        const ext = loadPackage(
          files({
            "package.yaml": [
              "kind: plugin",
              "id: club",
              "name: 行会",
              "language: zh-CN",
              "needs: [isle]",
              "items:",
              explicitId
                ? `  - { type: state, id: ${explicitId}, name: 幕后凶手, secret: true, kind: number, value: 未知 }`
                : "  - { type: state, name: 幕后凶手, secret: true, kind: number, value: 未知 }",
              '  - { type: trigger, id: t, event: 幕后凶手现身, do: [{ set: { "isle#msg": "警报" } }] }',
            ].join("\n"),
          }),
        );
        // Author `pkg.problems` still retains full diagnostic.
        expect(ext.problems.some((p) => p.message.includes("number"))).toBe(
          true,
        );
        const g = await openGame({
          id: `broken-secret-${explicitId ?? "auto"}`,
          packages: [world, ext],
          store: memoryStore(),
          models: { host: scriptedModel([]), keeper: scriptedModel([]) },
        });
        const probJson = JSON.stringify(g.library.problems);
        expect(probJson).toContain("a secret item has a problem");
        expect(probJson).not.toContain("幕后凶手");
        if (explicitId) expect(probJson).not.toContain(explicitId);
        const consentText = g.pending().packages[0]!.items[0]!.text;
        expect(consentText).toContain("一项秘密内容");
        expect(consentText).not.toContain("幕后凶手");
      }
    });

    it("disambiguates same-name table rows in player consent by package name or ref ordinal without leaking internal ids", async () => {
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: isle",
            "name: 岛",
            "language: zh-CN",
            "start: dock",
            "items:",
            "  - { type: place, id: dock, name: 码头 }",
            '  - { type: state, id: msg, name: 口令, value: "无" }',
          ].join("\n"),
        }),
      );
      const ext = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: club",
            "name: 行会",
            "language: zh-CN",
            "needs: [isle]",
            "items:",
            "  - { type: type, id: deal, name: 契约, fields: { step: event, reward: effect } }",
            "  - { type: trigger, id: act, each: deal, event: step, do: [{ apply: reward }] }",
            "  - { type: deal, id: d1-slug, name: 交易, step: 点灯, reward: 改成甲 }",
            "  - { type: deal, id: d2-slug, name: 交易, step: 点灯, reward: 改成乙 }",
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [],
            effects: [
              {
                item: "d1-slug",
                field: "reward",
                sentence: "改成甲",
                after: "step",
                confirmed: true,
                effect: {
                  repeat: "once",
                  do: [{ set: { "isle#msg": "甲" } }],
                },
              },
              {
                item: "d2-slug",
                field: "reward",
                sentence: "改成乙",
                after: "step",
                confirmed: true,
                effect: {
                  repeat: "once",
                  do: [{ set: { "isle#msg": "乙" } }],
                },
              },
            ],
          }),
        }),
      );
      const g = await openGame({
        id: "dup-table-row-consent",
        packages: [world, ext],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const items = g.pending().packages[0]!.items;
      expect(items).toHaveLength(2);
      expect(items[0]!.text).toContain("契约「交易（第 1 个）」");
      expect(items[1]!.text).toContain("契约「交易（第 2 个）」");
      expect(items[0]!.text).not.toContain("d1-slug");
      expect(items[1]!.text).not.toContain("d2-slug");
    });

    it("captures defaults-inherited broken secret markers, strips file/line from player secret problems, redacts object keys in secret rules/effects, and redacts secret `each` conditions (fix-9 #3b, #4, #5, #6)", async () => {
      const world = loadPackage(
        files({
          "package.yaml": [
            "kind: world",
            "id: isle",
            "name: 岛",
            "language: zh-CN",
            "start: dock",
            "items:",
            "  - { type: place, id: dock, name: 码头 }",
            "  - { type: state, id: fame, name: 声望, value: 0 }",
            "  - { type: state, id: journal, name: 调查簿, value: {} }",
            "  - { type: state, id: list, name: 名单, value: [] }",
          ].join("\n"),
        }),
      );

      // #3b: file-level defaults provide secret: true and name while entry provides id + invalid `.inf`.
      const ext3b = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: club",
            "name: 行会",
            "language: zh-CN",
            "needs: [isle]",
            "items:",
            '  - { type: trigger, id: t, event: 幕后凶手现身, do: [{ add: { "isle#fame": 3 } }] }',
          ].join("\n"),
          "states.yaml": [
            "type: state",
            "secret: true",
            "name: 幕后凶手",
            "items:",
            "  - id: noir",
            "    value: .inf",
          ].join("\n"),
        }),
      );
      expect(ext3b.brokenSecrets).toEqual([
        { name: "幕后凶手" },
        { id: "noir" },
      ]);
      const g3b = await openGame({
        id: "fix9-3b",
        packages: [world, ext3b],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const text3b = g3b.pending().packages[0]!.items[0]!.text;
      expect(text3b).toContain("一项秘密内容");
      expect(text3b).not.toContain("幕后凶手");
      expect(text3b).not.toContain("noir");

      // #4: broken secret markdown file `幕后凶手.md` drops `file` and `line` in player problems.
      const ext4 = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: club",
            "name: 行会",
            "language: zh-CN",
            "needs: [isle]",
            "items:",
            '  - { type: trigger, id: t, event: 幕后凶手现身, do: [{ add: { "isle#fame": 3 } }] }',
          ].join("\n"),
          "幕后凶手.md":
            "---\ntype: state\nsecret: true\nkind: number\nvalue: 未知\n---\n",
        }),
      );
      const g4 = await openGame({
        id: "fix9-4",
        packages: [world, ext4],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const secProb = g4.library.problems.find(
        (p) => p.message === "a secret item has a problem",
      );
      expect(secProb).toBeDefined();
      expect(secProb!.package).toBe("club");
      expect(secProb!.file).toBeUndefined();
      expect(secProb!.line).toBeUndefined();
      expect(JSON.stringify(g4.library.problems)).not.toContain("幕后凶手");

      // A secret entry dropped before anything of it is read: only the raw file still has its name.
      for (const [name, text] of [
        ["幕后凶手.md", "---\ntype: state\nsecret: true\nvalue: .inf\n---\n"],
        [
          "states.yaml",
          "items:\n  - type: state\n    secret: true\n    name: 幕后凶手\n    value: 0\n    value: 1\n",
        ],
      ] as const) {
        const broken = loadPackage(
          files({
            "package.yaml": [
              "kind: plugin",
              "id: club",
              "name: 行会",
              "needs: [isle]",
              "items:",
              '  - { type: trigger, id: t, event: 幕后凶手现身, do: [{ add: { "isle#fame": 3 } }] }',
            ].join("\n"),
            [name]: text,
          }),
        );
        const game = await openGame({
          id: `dropped-${name}`,
          packages: [world, broken],
          store: memoryStore(),
          models: { host: scriptedModel([]), keeper: scriptedModel([]) },
        });
        const shown = JSON.stringify([game.library.problems, game.pending()]);
        expect(shown).not.toContain("幕后凶手");
        expect(shown).toContain("一项秘密内容");
        expect(shown).toContain("行会");
        expect(JSON.stringify(broken.problems)).toContain(name);
      }

      // #5a (secret trigger) & #5b (secret confirmed effect): object keys redacted; numbers & public target kept!
      const actions: Json[] = [
        { set: { "isle#journal": { 王后就是真凶: "密语" } } },
        { set: { "isle#list": [{ 藏宝处在钟楼: 5 }] } },
        { add: { "isle#fame": 3 } },
      ];
      const ext5a = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: club",
            "name: 行会",
            "language: zh-CN",
            "needs: [isle]",
            "items:",
            `  - ${JSON.stringify({ type: "trigger", id: "t", secret: true, event: "幕后凶手现身", do: actions })}`,
            `  - ${JSON.stringify({ type: "trigger", id: "pub", event: "敲钟", do: [{ set: { "isle#journal": { 公开键: "公开值" } } }] })}`,
          ].join("\n"),
        }),
      );
      const g5a = await openGame({
        id: "fix9-5a",
        packages: [world, ext5a],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const items5a = g5a.pending().packages[0]!.items;
      const t5aSecret = items5a.find((i) =>
        i.text.includes("一项秘密内容"),
      )!.text;
      expect(t5aSecret).not.toContain("王后就是真凶");
      expect(t5aSecret).not.toContain("密语");
      expect(t5aSecret).not.toContain("藏宝处在钟楼");
      expect(t5aSecret).toContain("调查簿");
      expect(t5aSecret).toContain("名单");
      expect(t5aSecret).toContain("5");
      expect(t5aSecret).toContain("+3");
      // Public trigger keeps its own object keys and values!
      const t5aPublic = items5a.find((i) => i.text.includes("敲钟"))!.text;
      expect(t5aPublic).toContain("公开键");
      expect(t5aPublic).toContain("公开值");

      const ext5b = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: club",
            "name: 行会",
            "language: zh-CN",
            "needs: [isle]",
            "items:",
            "  - { type: type, id: rite, name: 登基仪式, fields: { step: event, reward: effect } }",
            "  - { type: trigger, id: act, each: rite, event: step, do: [{ apply: reward }] }",
            "  - { type: rite, id: night, name: 夜访, secret: true, step: 看到真相, reward: 写入秘密并加声望 }",
          ].join("\n"),
          [LOCK_FILE]: formatRuleLock({
            rules: [],
            effects: [
              {
                item: "night",
                field: "reward",
                sentence: "写入秘密并加声望",
                after: "step",
                confirmed: true,
                effect: { repeat: "once", do: actions },
              },
            ],
          }),
        }),
      );
      const g5b = await openGame({
        id: "fix9-5b",
        packages: [world, ext5b],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const t5b = g5b.pending().packages[0]!.items[0]!.text;
      expect(t5b).not.toContain("王后就是真凶");
      expect(t5b).not.toContain("藏宝处在钟楼");
      expect(t5b).toContain("调查簿");
      expect(t5b).toContain("5");
      expect(t5b).toContain("+3");

      // #6: secret `each` trigger hides table name & condition; public `each` still shows table name!
      const ext6 = loadPackage(
        files({
          "package.yaml": [
            "kind: plugin",
            "id: club",
            "name: 行会",
            "language: zh-CN",
            "needs: [isle]",
            "items:",
            "  - { type: type, id: rite, name: 登基仪式, fields: { step: event } }",
            '  - { type: trigger, id: act-sec, secret: true, each: rite, event: step, do: [{ add: { "isle#fame": 3 } }] }',
            '  - { type: trigger, id: act-pub, each: rite, event: step, do: [{ add: { "isle#fame": 1 } }] }',
          ].join("\n"),
        }),
      );
      const g6 = await openGame({
        id: "fix9-6",
        packages: [world, ext6],
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      });
      const items6 = g6.pending().packages[0]!.items;
      const t6Sec = items6.find((i) => i.text.includes("+3"))!.text;
      const t6Pub = items6.find((i) => i.text.includes("+1"))!.text;
      expect(t6Sec).toContain("当：一项秘密内容（每个条目各执行一次）：");
      expect(t6Sec).not.toContain("登基仪式");
      expect(t6Sec).toContain("+3");
      expect(t6Pub).toContain("登基仪式");
      expect(t6Pub).toContain("+1");
    });
  });
});
