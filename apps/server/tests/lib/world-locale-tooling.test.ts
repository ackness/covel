import { it, expect, onTestFinished } from "vitest";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  worldTranslationStatus,
  writeWorldTranslations,
} from "../../src/world-data/locale-tooling.js";
import { loadWorldForPublication } from "../../src/world-seed-loader.js";
it("writes sparse translations without exposing privileged files or changing keys", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "translations-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "content"));
  await writeFile(
    path.join(root, "world.yaml"),
    "id: harbor\nname: Wharf\nsummary: Quiet town\ndefaultLocale: en-US",
  );
  await writeFile(path.join(root, "WORLD.md"), "Public");
  await writeFile(path.join(root, "narrator.md"), "SECRET");
  const file = path.join(root, "content/lore.yaml");
  await writeFile(
    file,
    "- contract: world.lorebook@1\n  key: first\n  value: {content: 'The harbor.', keys: [harbor]}",
  );
  const status = await worldTranslationStatus(root, "zh-CN");
  expect(JSON.stringify(status)).not.toContain("SECRET");
  const units = status.files.flatMap((f) => f.missing);
  expect(units.map((u) => u.text).sort()).toEqual(
    ["Wharf", "Quiet town", "Public", "The harbor.", "harbor"].sort(),
  );
  await writeWorldTranslations(
    root,
    "zh-CN",
    new Map(units.map((unit) => [unit.id, "译文"])),
  );
  const { revision } = await loadWorldForPublication(root);
  expect(
    revision.publicContent.localeOverlays["zh-CN"]?.records?.[
      "world.lorebook@1"
    ]?.first,
  ).toEqual({ content: "译文", keys: ["译文"] });
  expect(
    (await worldTranslationStatus(root, "zh-CN")).files.flatMap(
      (f) => f.missing,
    ),
  ).toEqual([]);
});
