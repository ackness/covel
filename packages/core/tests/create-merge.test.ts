import { describe, expect, it } from "vitest";
import {
  applyConflictChoice,
  handEdits,
  mergePackageData,
  RULE_PREFIX,
  samePackageData,
  syncConflicts,
  type PackageData,
  type PackageItem,
} from "../src/create/merge.js";
import { derivePackageData, formatPackageYaml } from "../src/create/record.js";
import {
  openConflicts,
  parsePackageYaml,
  planPackage,
  sha256Hex,
  withoutSettled,
  type CreateRecord,
} from "../src/index.js";

const BASE: PackageData = {
  kind: "world",
  id: "fog-town",
  name: "雾镇",
  language: "zh-CN",
  start: "pier",
  items: [
    { type: "place", id: "pier", name: "码头" },
    { type: "place", id: "tower", name: "钟楼" },
    { type: "place", id: "market", name: "市集" },
    {
      type: "character",
      id: "deng",
      name: "阿灯",
      at: "tower",
      text: "话不多。",
    },
    {
      type: "thing",
      id: "lamp",
      name: "雾灯",
      stock: { tower: 1 },
      text: "一盏铜灯。",
    },
    { type: "thing", id: "oar", name: "船桨", stock: { pier: 1 } },
    {
      type: "rule",
      text: "玩家把雾灯交给阿灯时，阿灯给玩家一枚铜哨。",
    },
  ],
};

const itemsOf = (p: PackageData): readonly PackageItem[] =>
  (p.items as readonly PackageItem[] | undefined) ?? [];

const findItem = (p: PackageData, id: string): PackageItem | undefined =>
  itemsOf(p).find((i) => i.id === id);

const patchItem = (
  p: PackageData,
  id: string,
  fn: (item: Record<string, unknown>) => void,
): PackageData => {
  const copy = JSON.parse(JSON.stringify(p)) as {
    items: Record<string, unknown>[];
  };
  fn(copy.items.find((i) => i.id === id)!);
  return copy as unknown as PackageData;
};

const withoutItem = (p: PackageData, id: string): PackageData => ({
  ...p,
  items: itemsOf(p).filter((i) => i.id !== id),
});

const withItem = (p: PackageData, item: PackageItem): PackageData => ({
  ...p,
  items: [...itemsOf(p), item],
});

describe("mergePackageData (table-driven)", () => {
  it.each([
    [
      "disk unchanged, next changed -> takes next",
      BASE,
      patchItem(BASE, "lamp", (i) => {
        i.text = "一盏银灯。";
      }),
      { text: "一盏银灯。", stock: { tower: 1 } },
      0,
    ],
    [
      "disk changed, next unchanged -> keeps disk",
      patchItem(BASE, "lamp", (i) => {
        i.stock = { pier: 1 };
      }),
      BASE,
      { text: "一盏铜灯。", stock: { pier: 1 } },
      0,
    ],
    [
      "disk changed field A, next changed field B -> keeps both",
      patchItem(BASE, "lamp", (i) => {
        i.stock = { pier: 1 };
      }),
      patchItem(BASE, "lamp", (i) => {
        i.text = "一盏银灯。";
      }),
      { text: "一盏银灯。", stock: { pier: 1 } },
      0,
    ],
    [
      "both changed same field identically -> uses it, no conflict",
      patchItem(BASE, "lamp", (i) => {
        i.stock = { pier: 1 };
      }),
      patchItem(BASE, "lamp", (i) => {
        i.stock = { pier: 1 };
      }),
      { text: "一盏铜灯。", stock: { pier: 1 } },
      0,
    ],
    [
      "both changed same field differently -> single conflict on top-level field",
      patchItem(BASE, "lamp", (i) => {
        i.stock = { pier: 1 };
      }),
      patchItem(BASE, "lamp", (i) => {
        i.stock = { market: 1 };
      }),
      { text: "一盏铜灯。", stock: { pier: 1 } },
      1,
    ],
    [
      "both changed different nested keys in stock -> one top-level conflict on stock",
      patchItem(BASE, "lamp", (i) => {
        i.stock = { tower: 1, pier: 2 };
      }),
      patchItem(BASE, "lamp", (i) => {
        i.stock = { tower: 1, market: 1 };
      }),
      { text: "一盏铜灯。", stock: { tower: 1, pier: 2 } },
      1,
    ],
    [
      "disk deleted field while next edited it -> conflict on that field",
      patchItem(BASE, "lamp", (i) => {
        delete i.text;
      }),
      patchItem(BASE, "lamp", (i) => {
        i.text = "一盏银灯。";
      }),
      { stock: { tower: 1 } },
      1,
    ],
  ])("%s", (_label, disk, next, expectedLamp, conflictCount) => {
    const res = mergePackageData(BASE, disk, next);
    expect(res.conflicts).toHaveLength(conflictCount);
    expect(findItem(res.data, "lamp")).toMatchObject(expectedLamp);
    if (conflictCount === 0) {
      // Idempotent after a crash between writing package.yaml and clearing `was`.
      const again = mergePackageData(BASE, res.data, next);
      expect(again.conflicts).toEqual([]);
      expect(samePackageData(again.data, res.data)).toBe(true);
    }
  });

  it("merges header fields, whole items, both-added items per field, and rules uniformly", () => {
    // Header fields merge under part "".
    const headOk = mergePackageData(
      BASE,
      { ...BASE, name: "旧雾镇" },
      { ...BASE, start: "tower" },
    );
    expect(headOk.conflicts).toEqual([]);
    expect(headOk.data).toMatchObject({ name: "旧雾镇", start: "tower" });
    expect(
      mergePackageData(
        BASE,
        { ...BASE, start: "market" },
        { ...BASE, start: "tower" },
      ).conflicts,
    ).toEqual([{ part: "", field: "start", disk: "market", next: "tower" }]);

    // Hand-added item stays, hand-deleted item stays deleted, doc edit on another item applies.
    const gulls: PackageItem = {
      type: "note",
      id: "gulls",
      name: "海鸥",
      text: "总在叫。",
    };
    const merged = mergePackageData(
      BASE,
      withItem(withoutItem(BASE, "oar"), gulls),
      patchItem(BASE, "deng", (i) => {
        i.text = "爱唠叨。";
      }),
    );
    expect(merged.conflicts).toEqual([]);
    expect(findItem(merged.data, "gulls")).toEqual(gulls);
    expect(findItem(merged.data, "oar")).toBeUndefined();
    expect(findItem(merged.data, "deng")?.text).toBe("爱唠叨。");

    // Edit-vs-delete whole-entry conflicts.
    const editedDisk = patchItem(BASE, "lamp", (i) => {
      i.stock = { pier: 1 };
    });
    expect(
      mergePackageData(BASE, editedDisk, withoutItem(BASE, "lamp")).conflicts,
    ).toEqual([
      { part: "lamp", disk: findItem(editedDisk, "lamp"), next: undefined },
    ]);
    const docEdited = patchItem(BASE, "lamp", (i) => {
      i.text = "一盏银灯。";
    });
    expect(
      mergePackageData(BASE, withoutItem(BASE, "lamp"), docEdited).conflicts,
    ).toEqual([
      { part: "lamp", disk: undefined, next: findItem(docEdited, "lamp") },
    ]);

    // Both added same id: same fields merge cleanly, differing fields conflict per field.
    const extraDisk = withItem(BASE, { type: "note", id: "bell", text: "A" });
    expect(
      mergePackageData(
        BASE,
        extraDisk,
        withItem(BASE, { type: "note", id: "bell", text: "A" }),
      ).conflicts,
    ).toEqual([]);
    expect(
      mergePackageData(
        BASE,
        extraDisk,
        withItem(BASE, { type: "note", id: "bell", text: "B" }),
      ).conflicts,
    ).toEqual([{ part: "bell", field: "text", disk: "A", next: "B" }]);

    // What a hand edit leaves out stays what it was: a new name gives no new id.
    const bell = { type: "note", id: "bell", name: "Bell", text: "A" };
    const short = mergePackageData(
      withItem(BASE, bell),
      withItem(BASE, { name: "Bell", text: "A" }),
      withItem(BASE, { ...bell, name: "Big bell" }),
    );
    expect(short.conflicts).toEqual([]);
    expect(findItem(short.data, "bell")).toEqual({ ...bell, name: "Big bell" });

    // Any word may be a field, also one that every object has.
    const odd = { ...bell, constructor: "smith" };
    const taken = mergePackageData(
      withItem(BASE, odd),
      withItem(BASE, bell),
      withItem(BASE, odd),
    );
    expect(findItem(taken.data, "bell")).toEqual(bell);
    expect(
      handEdits(withItem(BASE, odd), withItem(BASE, bell)).get("bell"),
    ).toMatchObject({ kind: "edited", fields: ["constructor"] });

    // Rules normalize whitespace and participate in field/whole-entry conflicts.
    const ruleText = "玩家把雾灯交给阿灯时，阿灯给玩家一枚铜哨。";
    const ruleDisk: PackageData = {
      ...BASE,
      items: [
        ...itemsOf(BASE).filter((i) => i.type !== "rule"),
        { type: "rule", text: "玩家把雾灯交给阿灯时，阿灯道谢并给铜哨。" },
      ],
    };
    const ruleNext: PackageData = {
      ...BASE,
      items: [
        ...itemsOf(BASE).filter((i) => i.type !== "rule"),
        { type: "rule", text: `  ${ruleText}  ` },
        { type: "rule", text: "雾大时不能开船。" },
      ],
    };
    const ruleMerged = mergePackageData(BASE, ruleDisk, ruleNext);
    expect(ruleMerged.conflicts).toEqual([]);
    expect(
      itemsOf(ruleMerged.data)
        .filter((i) => i.type === "rule")
        .map((i) => i.text),
    ).toEqual(["雾大时不能开船。", "玩家把雾灯交给阿灯时，阿灯道谢并给铜哨。"]);

    // Rule edited (secret: true) on disk vs deleted in doc -> whole-rule conflict.
    const secretRuleDisk: PackageData = {
      ...BASE,
      items: itemsOf(BASE).map((i) =>
        i.type === "rule" ? { ...i, secret: true } : i,
      ),
    };
    const noRuleNext: PackageData = {
      ...BASE,
      items: itemsOf(BASE).filter((i) => i.type !== "rule"),
    };
    expect(
      mergePackageData(BASE, secretRuleDisk, noRuleNext).conflicts,
    ).toEqual([
      {
        part: `${RULE_PREFIX}${ruleText}`,
        disk: { type: "rule", text: ruleText, secret: true },
        next: undefined,
      },
    ]);
  });
});

describe("applyConflictChoice and crash-recovery idempotency", () => {
  it("still sees a type that changed after one field of a new entry was settled", () => {
    const bell = (more: PackageItem) =>
      withItem(BASE, { type: "place", id: "bell", ...more });
    const byHand = { name: "钟亭", text: "旧的。" };
    const inDocument = { name: "钟楼", text: "新的。" };
    const settled = (side: "keep" | "drop") =>
      applyConflictChoice(
        BASE,
        bell(byHand),
        bell(inDocument),
        { part: "bell", field: "text" },
        side,
      );
    const note = { type: "note" };
    const kept = mergePackageData(
      settled("keep"),
      bell({ ...byHand, ...note }),
      bell(inDocument),
    );
    expect(findItem(kept.data, "bell")?.type).toBe("note");
    const dropped = mergePackageData(
      settled("drop"),
      bell(byHand),
      bell({ ...inDocument, ...note }),
    );
    expect(findItem(dropped.data, "bell")?.type).toBe("note");
  });

  it.each([
    [
      "item field",
      patchItem(BASE, "lamp", (i) => {
        i.stock = { pier: 1 };
      }),
      patchItem(BASE, "lamp", (i) => {
        i.stock = { market: 1 };
      }),
      { part: "lamp", field: "stock" },
      (d: PackageData) =>
        expect(findItem(d, "lamp")?.stock).toEqual({ pier: 1 }),
      (d: PackageData) =>
        expect(findItem(d, "lamp")?.stock).toEqual({ market: 1 }),
    ],
    [
      "header field",
      { ...BASE, start: "market" },
      { ...BASE, start: "tower" },
      { part: "", field: "start" },
      (d: PackageData) => expect(d.start).toBe("market"),
      (d: PackageData) => expect(d.start).toBe("tower"),
    ],
    [
      "disk edited vs doc deleted",
      patchItem(BASE, "lamp", (i) => {
        i.stock = { pier: 1 };
      }),
      withoutItem(BASE, "lamp"),
      { part: "lamp" },
      (d: PackageData) =>
        expect(findItem(d, "lamp")?.stock).toEqual({ pier: 1 }),
      (d: PackageData) => expect(findItem(d, "lamp")).toBeUndefined(),
    ],
    [
      "disk deleted vs doc edited",
      withoutItem(BASE, "lamp"),
      patchItem(BASE, "lamp", (i) => {
        i.text = "银灯";
      }),
      { part: "lamp" },
      (d: PackageData) => expect(findItem(d, "lamp")).toBeUndefined(),
      (d: PackageData) => expect(findItem(d, "lamp")?.text).toBe("银灯"),
    ],
    [
      "both added same id with differing field",
      withItem(BASE, { type: "note", id: "bell", text: "A" }),
      withItem(BASE, { type: "note", id: "bell", text: "B" }),
      { part: "bell", field: "text" },
      (d: PackageData) => expect(findItem(d, "bell")?.text).toBe("A"),
      (d: PackageData) => expect(findItem(d, "bell")?.text).toBe("B"),
    ],
    [
      "both added, as different types",
      withItem(BASE, { type: "note", id: "bell", text: "A" }),
      withItem(BASE, { type: "place", id: "bell", text: "B" }),
      { part: "bell" },
      (d: PackageData) =>
        expect(findItem(d, "bell")).toMatchObject({ type: "note", text: "A" }),
      (d: PackageData) =>
        expect(findItem(d, "bell")).toMatchObject({ type: "place", text: "B" }),
    ],
    [
      "both added, by hand without id and type",
      withItem(BASE, { name: "bell", text: "A" }),
      withItem(BASE, { type: "note", id: "bell", name: "bell", text: "B" }),
      { part: "bell", field: "text" },
      (d: PackageData) => expect(findItem(d, "bell")?.text).toBe("A"),
      (d: PackageData) => expect(findItem(d, "bell")?.text).toBe("B"),
    ],
  ])(
    "%s: keep and drop both settle cleanly and stay idempotent",
    (_name, disk, next, conflict, checkKeep, checkDrop) => {
      expect(mergePackageData(BASE, disk, next).conflicts).toHaveLength(1);

      for (const [side, check] of [
        ["keep", checkKeep],
        ["drop", checkDrop],
      ] as const) {
        const nextWas = applyConflictChoice(BASE, disk, next, conflict, side);
        const merged = mergePackageData(nextWas, disk, next);
        expect(merged.conflicts).toEqual([]);
        check(merged.data);
        // Simulates a crash right after writing package.yaml before clearing `was`.
        const afterCut = mergePackageData(nextWas, merged.data, next);
        expect(afterCut.conflicts).toEqual([]);
        expect(samePackageData(afterCut.data, merged.data)).toBe(true);
      }
    },
  );
});

describe("withoutSettled post-write recovery, syncConflicts, handEdits, openConflicts, parsePackageYaml", () => {
  it("drops stale `was` when disk already equals merge(was, disk, derive(record))", () => {
    const idea = "雾镇。\n\n一盏雾灯放在市集。雾灯是银的。\n";
    const afterDocRecord: CreateRecord = {
      ideaHash: sha256Hex(idea),
      paragraphHashes: [sha256Hex("雾镇。")],
      plugins: {},
      package: {
        id: "fog-town",
        name: "雾镇",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: "pier", from: ["雾镇。"] },
      suggests: [],
      items: [
        { from: ["雾镇。"], item: { type: "place", id: "pier", name: "码头" } },
        {
          from: ["雾镇。"],
          item: { type: "place", id: "market", name: "市集" },
        },
        {
          from: ["一盏雾灯放在市集。雾灯是银的。"],
          item: {
            type: "thing",
            id: "lamp",
            name: "雾灯",
            stock: { market: 1 },
            text: "一盏银灯。",
          },
        },
      ],
      nextNumber: 2,
      questions: [],
      suggestions: [],
      rejected: [],
      // `was` left behind by a crash right after writing `package.yaml` and before clearing `was`.
      was: {
        kind: "world",
        id: "fog-town",
        name: "雾镇",
        language: "zh-CN",
        start: "pier",
        items: [
          { type: "place", id: "pier", name: "码头" },
          { type: "place", id: "market", name: "市集" },
          {
            type: "thing",
            id: "lamp",
            name: "雾灯",
            stock: { tower: 1 },
            text: "一盏铜灯。",
          },
        ],
      },
      conflicts: [{ number: 1, part: "lamp", field: "stock" }],
    };
    const writtenDisk = derivePackageData(afterDocRecord);

    // Disk already matches the record -> `was` and `conflicts` are cleared so later doc edits cause no fake conflicts.
    const settled = withoutSettled(afterDocRecord, idea, writtenDisk);
    expect(settled.was).toBeUndefined();
    expect(settled.conflicts).toBeUndefined();

    // When a real conflict still exists on disk, `was` and that live conflict stay, while resolved ones drop.
    const conflictedDisk = patchItem(writtenDisk, "lamp", (i) => {
      i.stock = { pier: 1 };
    });
    const stillOpen = withoutSettled(
      {
        ...afterDocRecord,
        conflicts: [
          { number: 1, part: "lamp", field: "stock" },
          { number: 2, part: "lamp", field: "text" },
        ],
      },
      idea,
      conflictedDisk,
    );
    expect(stillOpen.was).toBeDefined();
    expect(stillOpen.conflicts).toEqual([
      { number: 1, part: "lamp", field: "stock" },
    ]);
  });

  it("lets no confirmation outlive the package it was given for, however the new one got there", () => {
    const at = (id: string): CreateRecord => ({
      ideaHash: sha256Hex(id),
      paragraphHashes: [],
      plugins: {},
      package: {
        id: "fog-town",
        name: "雾镇",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: id, from: [id] },
      suggests: [],
      items: [{ from: [id], item: { type: "place", id, name: id } }],
      nextNumber: 1,
      questions: [],
      suggestions: [],
      rejected: [],
    });
    const plan = (
      record: CreateRecord,
      last: CreateRecord,
      disk: PackageData,
    ) =>
      planPackage({
        record,
        last,
        disk,
        diskText: formatPackageYaml(disk),
        extraFiles: new Map(),
        plugins: [],
        lang: "zh",
      });
    const [pier, tower] = [at("pier"), at("tower")];
    const [old, now] = [derivePackageData(pier), derivePackageData(tower)];
    expect(plan(pier, pier, old)).toEqual({ unconfirm: false, record: pier });
    expect(plan(tower, pier, old)).toMatchObject({
      unconfirm: true,
      write: { before: { ...tower, was: old } },
      record: tower,
    });
    // The author had already made the same change by hand.
    expect(plan(tower, pier, now)).toEqual({ unconfirm: true, record: tower });
  });

  it("writes nothing when a hand edit and the document only together show the player a secret", () => {
    const things = (seal: PackageItem, sign: string): PackageItem[] => [
      { type: "place", id: "pier", name: "码头" },
      { type: "thing", id: "seal", name: "无名密印", ...seal },
      { type: "note", id: "sign", name: "告示", text: sign },
    ];
    const record = (items: PackageItem[]): CreateRecord => ({
      ideaHash: sha256Hex("x"),
      paragraphHashes: [],
      plugins: {},
      package: {
        id: "fog-town",
        name: "雾镇",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: "pier", from: ["x"] },
      suggests: [],
      items: items.map((item) => ({ from: ["x"], item })),
      nextNumber: 1,
      questions: [],
      suggestions: [],
      rejected: [],
    });
    const last = record(things({ stock: { pier: 1 } }, "晴"));
    const next = record(things({ stock: { pier: 1 }, secret: true }, "晴"));
    const plan = (
      items: PackageItem[],
      from: CreateRecord,
      to: CreateRecord,
    ) => {
      const disk = { ...derivePackageData(from), items };
      return planPackage({
        record: to,
        last: from,
        disk,
        diskText: formatPackageYaml(disk),
        extraFiles: new Map(),
        plugins: [],
        lang: "zh",
      });
    };
    for (const byHand of [
      things({ stock: { player: 1 } }, "晴"),
      things({ stock: { pier: 1 } }, "谁捡到无名密印，请送回。"),
    ]) {
      const held = plan(byHand, last, next);
      expect(held.write).toBeUndefined();
      expect(held.error).toMatch(/seal|无名密印/);
      expect(held.record).toEqual({ ...next, was: derivePackageData(last) });
    }

    // One rule that gives it away already does not let another one through.
    const rules = (...texts: string[]) => [
      ...things({ stock: { pier: 1 } }, "晴"),
      ...texts.map((text, i) => ({ type: "rule", id: `r${i}`, text })),
    ];
    const [touch, take] = ["摸到无名密印时钟响。", "拿走无名密印时门开。"];
    const second = plan(
      rules(touch).map((i) => (i.id === "seal" ? { ...i, secret: true } : i)),
      record(rules(touch)),
      record(rules(touch, take)),
    );
    expect(second.write).toBeUndefined();
    expect(second.error).toContain(take);
    expect(second.error).not.toContain(touch);

    // Nor does a secret that is out in part let the rest of it through, or its namesake.
    const [stairs, ledger] = ["密道在第三级台阶下面。", "密道尽头锁着账本。"];
    const told = (sign: string) => [
      ...things({ stock: { pier: 1 } }, sign),
      ...[stairs, ledger].map((text, i) => ({
        type: "note",
        id: `s${i}`,
        name: "密道",
        text,
        secret: true,
      })),
    ];
    for (const [out, now, id] of [
      ["密道封了。", stairs, "s0"],
      [stairs, ledger, "s1"],
    ] as const) {
      const more = plan(told(out), record(told(out)), record(told(now)));
      expect(more.write).toBeUndefined();
      expect(more.error).toContain(`repeats the text of secret "密道" (${id})`);
    }

    // What the author shows on purpose does not hold up the rest.
    const shown = things({ stock: { player: 1 }, secret: true }, "晴");
    const rain = record(things({ stock: { pier: 1 }, secret: true }, "雨"));
    expect(plan(shown, next, rain).write?.packageYaml).toContain("雨");
  });

  it("preserves numbers for ongoing conflicts and never reuses dropped numbers", () => {
    const first = syncConflicts(
      undefined,
      [
        {
          part: "lamp",
          field: "stock",
          disk: { pier: 1 },
          next: { market: 1 },
        },
      ],
      3,
    );
    expect(first).toEqual({
      conflicts: [{ number: 3, part: "lamp", field: "stock" }],
      nextNumber: 4,
    });
    const second = syncConflicts(
      first.conflicts,
      [
        { part: "lamp", field: "stock", disk: { pier: 2 }, next: { tower: 1 } },
        { part: "", field: "start", disk: "market", next: "tower" },
      ],
      first.nextNumber,
    );
    expect(second).toEqual({
      conflicts: [
        { number: 3, part: "lamp", field: "stock" },
        { number: 4, part: "", field: "start" },
      ],
      nextNumber: 5,
    });
    expect(
      syncConflicts(
        second.conflicts,
        [{ part: "", field: "start", disk: "market", next: "tower" }],
        second.nextNumber,
      ),
    ).toEqual({
      conflicts: [{ number: 4, part: "", field: "start" }],
      nextNumber: 5,
    });
  });

  it("classifies hand edits against base as added, deleted, or edited fields", () => {
    const disk: PackageData = {
      ...withItem(
        withoutItem(
          patchItem(BASE, "lamp", (i) => {
            i.stock = { pier: 1 };
          }),
          "oar",
        ),
        { type: "note", id: "gulls", text: "叫。" },
      ),
      start: "tower",
    };
    const edits = handEdits(BASE, disk);
    expect(edits.get("")).toMatchObject({ kind: "edited", fields: ["start"] });
    expect(edits.get("lamp")).toMatchObject({
      kind: "edited",
      fields: ["stock"],
    });
    expect(edits.get("gulls")).toMatchObject({ kind: "added" });
    expect(edits.get("oar")).toEqual({ kind: "deleted" });
  });

  it("formats openConflicts in Chinese and English, including extra files, by: owner, secrets, unknown fields, and whole-item conflicts", () => {
    const baseWithSeal = withItem(BASE, {
      type: "thing",
      id: "seal",
      name: "密印",
      secret: true,
      stock: { deng: 1 },
      by: "any",
      weight: 50,
    });
    const disk: PackageData = {
      ...patchItem(
        patchItem(
          patchItem(baseWithSeal, "lamp", (i) => {
            i.stock = { pier: 1 };
          }),
          "deng",
          (i) => {
            i.at = "ferry";
          },
        ),
        "seal",
        (i) => {
          i.weight = 80;
          i.by = "owner";
        },
      ),
      start: "tower",
    };
    const record: CreateRecord = {
      ideaHash: sha256Hex("x"),
      paragraphHashes: [],
      plugins: {},
      package: {
        id: "fog-town",
        name: "雾镇",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: "market", from: ["x"] },
      suggests: [],
      items: itemsOf(baseWithSeal)
        .filter((i) => i.id !== "oar" && i.type !== "rule")
        .map((item): { from: string[]; item: PackageItem } => ({
          from: ["x"],
          item:
            item.id === "lamp"
              ? { ...item, stock: { market: 1 } }
              : item.id === "deng"
                ? { ...item, at: "market" }
                : item.id === "seal"
                  ? {
                      type: "thing",
                      id: "seal",
                      name: "密印",
                      secret: true,
                      stock: { deng: 1 },
                      weight: 60,
                    }
                  : item,
        })),
      nextNumber: 7,
      questions: [],
      suggestions: [],
      rejected: [],
      was: baseWithSeal,
      conflicts: [
        { number: 1, part: "lamp", field: "stock" },
        { number: 2, part: "deng", field: "at" },
        { number: 3, part: "seal", field: "weight" },
        { number: 4, part: "seal", field: "by" },
        { number: 5, part: "", field: "start" },
      ],
    };
    const extraFiles = new Map([
      [
        "more.yaml",
        "items:\n  - type: place\n    id: ferry\n    name: 渡船甲板\n",
      ],
    ]);

    expect(openConflicts({ record, disk, extraFiles, lang: "zh" })).toEqual([
      {
        number: 1,
        text: "雾灯的位置：文档写的是「市集 ×1」，包里手改成了「码头 ×1」。",
      },
      {
        number: 2,
        text: "阿灯的位置：文档写的是「市集」，包里手改成了「渡船甲板」。",
      },
      {
        number: 3,
        text: "密印的「weight」：文档写的是「60」，包里手改成了「80」。",
      },
      {
        number: 4,
        text: "密印的谁能改：文档写的是「没写」，包里手改成了「只有规则能改」。",
      },
      {
        number: 5,
        text: "世界的开局地点：文档写的是「市集」，包里手改成了「钟楼」。",
      },
    ]);

    expect(
      openConflicts({ record, disk, extraFiles, lang: "en" }).slice(0, 3),
    ).toEqual([
      {
        number: 1,
        text: '雾灯\'s location: document says "市集 x1", package was hand-edited to "码头 x1".',
      },
      {
        number: 2,
        text: '阿灯\'s location: document says "市集", package was hand-edited to "渡船甲板".',
      },
      {
        number: 3,
        text: '密印\'s "weight": document says "60", package was hand-edited to "80".',
      },
    ]);

    // Whole-item deletion conflict (disk edited, doc deleted).
    const wholeZh = openConflicts({
      record: {
        ...record,
        items: record.items.filter((e) => e.item.id !== "lamp"),
        conflicts: [{ number: 6, part: "lamp" }],
      },
      disk,
      lang: "zh",
    });
    expect(wholeZh[0]?.text).toContain(
      "「雾灯」在包里手改过，但文档里已经删掉了",
    );

    // A rule is quoted once, and a switch is a word, not `true`.
    const rule = { type: "rule", text: "雾大时不能开船。" };
    const seal = (p: PackageData, fields: Record<string, unknown>) =>
      patchItem(p, "seal", (i) => {
        delete i.secret;
        Object.assign(i, fields);
      });
    expect(
      openConflicts({
        record: {
          ...record,
          was: seal(withItem(baseWithSeal, rule), { constructor: "lee" }),
          conflicts: [
            { number: 7, part: `${RULE_PREFIX}${rule.text}` },
            { number: 8, part: "seal", field: "secret" },
            { number: 9, part: "seal", field: "constructor" },
          ],
        },
        disk: seal(withItem(disk, { ...rule, secret: true }), {
          secret: false,
          constructor: "smith",
        }),
        lang: "zh",
      }).map((c) => c.text),
    ).toEqual([
      expect.stringMatching(/^规则「雾大时不能开船。」在包里手改过/),
      "密印的秘密：文档写的是「是」，包里手改成了「否」。",
      "密印的「constructor」：文档写的是「没写」，包里手改成了「smith」。",
    ]);
  });

  it("parses package.yaml strictly and detects author comments without false positives on strings or block scalars", () => {
    const generated = formatPackageYaml(BASE);
    const clean = parsePackageYaml(generated);
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.hasAuthorComments).toBe(false);
      expect(samePackageData(clean.data, BASE)).toBe(true);
    }

    const withHashInStringAndBlock = formatPackageYaml(
      withItem(BASE, {
        type: "covel/quests#quest",
        id: "q1",
        text: "Room #1\n# heading inside block scalar\nline 2",
      }),
    );
    const parsedStr = parsePackageYaml(withHashInStringAndBlock);
    expect(parsedStr.ok && parsedStr.hasAuthorComments).toBe(false);

    for (const commented of [
      `${generated}# author tail\n`,
      generated.replace("id: fog-town", "id: fog-town # mine"),
      `# my header\nkind: world\nid: fog-town\nitems: []\n`,
    ]) {
      const p = parsePackageYaml(commented);
      expect(p.ok && p.hasAuthorComments, commented).toBe(true);
    }

    expect(parsePackageYaml("kind: world\nitems: [\n").ok).toBe(false);
    expect(
      parsePackageYaml(
        "kind: world\nid: fog-town\nitems:\n  - { type: note, id: a }\n  - { type: note, id: a }\n",
      ).ok,
    ).toBe(false);
  });
});
