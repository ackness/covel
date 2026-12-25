import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { translate } from "#kernel";
import { createProgram } from "../cli/program.ts";
import { checkTexts, readTexts } from "../cli/texts.ts";
import type { Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";

const ROOT = join(import.meta.dirname, "..");

test("every plugin, theme, and CLI texts folder has 100% Russian coverage with valid ICU messages", () => {
  const folders = globSync("{plugins/*,cli}/texts", { cwd: ROOT }).map((p) => join(ROOT, p));
  assert.ok(folders.length >= 20);
  for (const folder of folders) {
    const texts = readTexts(folder);
    assert.deepEqual(checkTexts(folder, texts), [], `checkTexts failed for ${folder}`);
    assert.ok(texts.ru, `missing ru texts in ${folder}`);
    const missing = Object.keys(texts.en ?? {}).filter((key) => !(key in texts.ru!));
    assert.deepEqual(missing, [], `missing ru keys in ${folder}: ${missing.join(", ")}`);
  }

  for (const manifest of globSync("plugins/*/plugin.json", { cwd: ROOT })) {
    const data = JSON.parse(readFileSync(join(ROOT, manifest), "utf8")) as { title?: Record<string, string>; summary?: Record<string, string> };
    assert.ok(data.title?.ru?.trim(), `missing title.ru in ${manifest}`);
    assert.ok(data.summary?.ru?.trim(), `missing summary.ru in ${manifest}`);
  }
  for (const manifest of globSync("themes/*/theme.json", { cwd: ROOT })) {
    const data = JSON.parse(readFileSync(join(ROOT, manifest), "utf8")) as { title?: Record<string, string> };
    assert.ok(data.title?.ru?.trim(), `missing title.ru in ${manifest}`);
  }
  const desktopTexts = JSON.parse(readFileSync(join(ROOT, "desktop/src/texts.json"), "utf8")) as Record<string, Record<string, string>>;
  assert.ok(desktopTexts.ru, "missing ru section in desktop/src/texts.json");
  assert.deepEqual(
    Object.keys(desktopTexts.en ?? {}).filter((k) => !(k in desktopTexts.ru!)),
    [],
    "missing ru keys in desktop/src/texts.json",
  );
});

test("Russian ICU pluralization, select rules, and /start?language=ru work end to end", async () => {
  const checks = readTexts(join(ROOT, "plugins/checks/texts"));
  assert.match(translate(checks, "ru", "rolled_pool", { dice: "1d6", hits: 1 }) ?? "", /\(1 \u0443\u0441\u043f\u0435\u0445\)/);
  assert.match(translate(checks, "ru", "rolled_pool", { dice: "2d6", hits: 2 }) ?? "", /2 \u0443\u0441\u043f\u0435\u0445\u0430/);
  assert.match(translate(checks, "ru", "rolled_pool", { dice: "5d6", hits: 5 }) ?? "", /5 \u0443\u0441\u043f\u0435\u0445\u043e\u0432/);

  const narrator = readTexts(join(ROOT, "plugins/narrator/texts"));
  assert.equal(translate(narrator, "ru", "summary_turns", { count: 1 }), "1 \u0445\u043e\u0434");
  assert.equal(translate(narrator, "ru", "summary_turns", { count: 3 }), "3 \u0445\u043e\u0434\u0430");
  assert.equal(translate(narrator, "ru", "summary_turns", { count: 5 }), "5 \u0445\u043e\u0434\u043e\u0432");

  const sheet = readTexts(join(ROOT, "plugins/sheet/texts"));
  assert.match(translate(sheet, "ru", "changed", { name: "HP", by: 3 }) ?? "", /HP \+3/);
  assert.match(translate(sheet, "ru", "level_val", { level: "level_5", value: 90 }) ?? "", /\u041f\u0440\u0435\u0434\u0430\u043d\u043d\u043e\u0441\u0442\u044c \(90\)/);

  const prog = await createProgram({ games: ":memory:", models: join(ROOT, "nonexistent-models.json") });
  const srv = createWeb({ ...prog });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  try {
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const start = (await (await fetch(`${base}/start?language=ru`)).json()) as Start;
    assert.ok(start.languages.includes("ru"), `languages=${start.languages.join(",")}`);
    assert.equal(start.texts.settings, "\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438");
    assert.equal(start.texts.undo, "\u041e\u0442\u043c\u0435\u043d\u0438\u0442\u044c");
    assert.ok(start.texts.v1_save?.includes("Covel V1"));
    assert.equal(start.themes.find((t) => t.id === "default")?.title, "\u0421\u0442\u0443\u0434\u0438\u044f");
    assert.equal(start.plugins.find((p) => p.id === "official.narrator")?.title, "\u0420\u0430\u0441\u0441\u043a\u0430\u0437\u0447\u0438\u043a");
    assert.equal(start.gameplayPacks.find((g) => g.id === "story")?.title, "\u0427\u0438\u0441\u0442\u0430\u044f \u0438\u0441\u0442\u043e\u0440\u0438\u044f");
  } finally {
    srv.close();
  }
});
