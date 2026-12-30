import assert from "node:assert/strict";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { createKernel, definePlugin, fail, type Json } from "#kernel";
import { model } from "#contracts/model";
import { parseBook, readBookFile } from "../cli/book-import.ts";
import { checkPack } from "../cli/check.ts";
import { commitEditablePackDir } from "../cli/install.ts";
import { findPacks } from "../cli/packs.ts";
import { snapshot } from "../cli/plugins.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { createStudioManager } from "../cli/studio.ts";
import { isEditablePluginPack, packFolderVersion, stageThemeDraft, validatePluginDraftStatic, validateThemeCss } from "../cli/studio-packs.ts";
import { buildWorldInspectorPanels, extractWorldPreviewSample } from "../cli/studio-preview.ts";
import { readTexts } from "../cli/texts.ts";
import { authorCreateWorld, authorReviseWorld, authorTranslateWorld, isEditableWorldPack, readWorldEditorState, readWorldPackData, saveWorldEditorData, stageAndValidate } from "../cli/world-author.ts";
import { bookSourceSchema, worldManifestSchema } from "../plugins/world-author/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import type { StudioHost } from "#contracts/studio";
import { studioPlugin } from "../plugins/studio/index.ts";
import type { ScreenEvent, Start } from "../web/messages.ts";
import { follow } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { makeStoredZip, runCli, startWeb, tempDir } from "./http-harness.ts";

function mockModel(replies: ({ name: string; input: Json }[])[], finalText = "") {
  let i = 0;
  return definePlugin({ id: "official.mock-model", scope: "host" }).provide(model, {
    async text() {
      const calls = replies[Math.min(i++, replies.length - 1)] ?? [];
      return { model: "mock", text: calls.length === 0 ? finalText : "", toolCalls: calls, usage: { input: 10, cached: 0, output: 10 } };
    },
  });
}

describe("world-author", { concurrency: true }, () => {
test("book import reads EPUB spine order, navigation labels and safe XHTML text", () => {
  const archive = (href: string, nav = '<nav><a href="text/a%201.xhtml#point">The <b>return</b></a></nav>') => makeStoredZip([
    { name: "mimetype", content: "application/epub+zip" },
    { name: "META-INF/container.xml", content: '<container><rootfiles><rootfile full-path="OPS/story.opf"/></rootfiles></container>' },
    { name: "OPS/story.opf", method: 8, content: `<package xmlns:dc="http://purl.org/dc/elements/1.1/">
      <metadata><dc:title>Salt &amp; Snow</dc:title><dc:language>ja</dc:language><dc:creator>Cam</dc:creator>
      <dc:description>&lt;p&gt;An island.&lt;/p&gt;</dc:description></metadata>
      <manifest><item id="a" href="${href}" media-type="application/xhtml+xml"/>
      <item id="b" href="./text/b.xhtml" media-type="application/xhtml+xml"/>
      <item id="c" href="text/c.xhtml" media-type="application/xhtml+xml"/>
      <item id="ncx" href="index.ncx" media-type="application/x-dtbncx+xml"/>
      <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
      <item id="list" href="list.xhtml" media-type="application/xhtml+xml"/>
      <item id="nav" properties="nav" href="nav.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="cover"/><itemref idref="nav"/><itemref idref="list"/><itemref idref="b"/><itemref idref="a"/><itemref idref="c"/></spine></package>` },
    { name: "OPS/list.xhtml", content: '<h1>Contents</h1><a href="text/b.xhtml">Chapter 1</a>' },
    { name: "OPS/nav.xhtml", content: nav },
    { name: "OPS/index.ncx", content: `<ncx>
      <pageList><pageTarget><navLabel><text>20</text></navLabel><content src="text/c.xhtml"/></pageTarget></pageList>
      <navMap><navPoint><navLabel><text>Home</text></navLabel><content src="text/c.xhtml"/></navPoint></navMap></ncx>` },
    { name: "OPS/cover.xhtml", content: "<p>Not a chapter</p>" },
    { name: "OPS/text/a 1.xhtml", content: "</nav><p>Again.</p>" },
    { name: "OPS/text/c.xhtml", content: '<!DOCTYPE html [<!ENTITY custom "ignored">]><p>&custom;</p>' },
    { name: "OPS/text/b.xhtml", method: 8, content: `<!DOCTYPE html [<!ENTITY nbsp "&#160;">]>
      <html><head><title>Salt</title><style>hidden</style></head>
      <body><h2>The <i>pier</i></h2><nav>skip me</nav><script>if (3 < 5) hidden()</script>
      <p>&quot;&#x41;&apos;s&nbsp;boat&quot;</p><p>&lt;3 &#38; sea</p></body></html>` },
  ]);
  const book = parseBook(archive("text/a%201.xhtml"), "isle.epub");
  assert.deepEqual([book.title, book.author, book.language, book.summary], ["Salt & Snow", "Cam", "ja", "An island."]);
  assert.deepEqual(book.chapters.map((c) => [c.title, c.excerpt]), [
    ["The pier", `"A's boat" <3 & sea`], ["The return", "Again."], ["Home", "&custom;"],
  ]);
  const nav = `<a href="text/a%201.xhtml">Outside</a>
    <nav epub:type="page-list"><a href="text/a%201.xhtml">10</a></nav>
    <nav epub:type="frontmatter toc"><a href="custom-app:open">Open</a><a href="text/a%201.xhtml">The voyage</a></nav>`;
  assert.equal(parseBook(archive("text/a%201.xhtml", nav), "isle.epub").chapters[1]!.title, "The voyage");
  // Without epub:type="toc", fallback accepts only untyped <nav> and skips page-list/landmarks so NCX labels win.
  const pageListOnly = '<nav epub:type="page-list"><a href="text/c.xhtml">2</a></nav><nav epub:type="landmarks"><a href="text/c.xhtml">Start</a></nav>';
  assert.equal(parseBook(archive("text/a%201.xhtml", pageListOnly), "isle.epub").chapters[2]!.title, "Home");
  const pageListBeforeUntyped = '<nav epub:type="page-list"><a href="text/a%201.xhtml">9</a></nav><nav><a href="text/a%201.xhtml">Harbor</a></nav>';
  assert.equal(parseBook(archive("text/a%201.xhtml", pageListBeforeUntyped), "isle.epub").chapters[1]!.title, "Harbor");
  for (const href of ["../../outside", "%2e%2e/%2e%2e/a", "/abs", "C:%5cfile", "https://example.org/a"])
    assert.throws(() => parseBook(archive(href), "isle.epub"), { code: "invalid_input" });
});

test("book import distinguishes numbered headings and titled bookends from English prose", () => {
  const lines = [
    "Part of the crew leaves at dawn.",
    "Act like a sailor.",
    "Book I read yesterday was great.",
    "Part I think we missed.",
    "Book one room for me.",
    "Book 2 seats today.",
    "Act one way at work and another at home.",
    "Book a cabin.",
    "Chapter titles vary.",
    "Prologue intro text.",
  ];
  const plain = parseBook(Buffer.from(lines.join("\n")), "crew.txt");
  assert.deepEqual(plain.chapters.map((c) => [c.title, c.excerpt]), [["Chapter 1", lines.join(" ")]]);
  const titles = ["Prologue", "Book Three", "Book Twenty-One: Ashes", "Part II", "Act 4", "Act II \u2014 Betrayal", "Chapter Twenty-One", "Epilogue \u2014 Home"];
  const book = parseBook(Buffer.from(titles.map((title) => title + "\nAt sea.").join("\n")), "crew.txt");
  assert.deepEqual(book.chapters.map((c) => c.title), titles);
  for (const [file, marker, language, opening] of [["crew.md", "# ", "en", "Opening"], ["crew.txt", "", "zh", "\u5f15\u5b50"]] as const) {
    const bytes = Buffer.from(`Prologue intro text.\n\n${marker}Chapter 1\nMain story.`);
    assert.deepEqual(parseBook(bytes, file, { language }).chapters.map((c) => c.title), [opening, "Chapter 1"]);
  }
});

test("book import parses front matter, skips fenced headings and limits UTF-8 prose", () => {
  const md = Buffer.from("\ufeff---\r\ntitle: 'Ink'\nauthor: N.\nlang: ru\nsummary: Black rain.\n---\n# First\n~~~js\n## Code\n~~~\n## Next\nWind.");
  const book = parseBook(md, "ink.markdown");
  assert.deepEqual([book.title, book.author, book.language, book.summary], ["Ink", "N.", "ru", "Black rain."]);
  assert.deepEqual(book.chapters.map((c) => c.title), ["First", "Next"]);
  assert.equal(parseBook(md, "ink.md", { language: "zh-cn" }).language, "zh-CN");
  const txt = Buffer.from("\ufeff\u7b2c\u4e00\u56de \u96e8\n\u5927\u96e8\u503e\u76c6\nChapter II\nEnd.");
  const mixed = parseBook(txt, "rain.txt");
  assert.equal(mixed.language, "zh");
  assert.deepEqual(mixed.chapters.map((c) => c.title), ["\u7b2c\u4e00\u56de \u96e8", "Chapter II"]);
  const raw = Buffer.from("a".repeat(2800) + "\n\n" + "b".repeat(2000));
  assert.deepEqual(parseBook(raw, "long.txt").chapters.map((c) => c.excerpt[0]), ["a", "b"]);
  const long = Buffer.from("x".repeat(3500 * 65));
  assert.equal(parseBook(long, "long.md").chapters.length, 24);
  assert.equal(parseBook(long, "long.txt", { maxChapters: 60 }).chapters.length, 60);
  // Overlong BCP-47 tags and C0 control chars normalize into schema-valid BookSource payloads.
  const oddBook = parseBook(Buffer.from("---\nlang: en-x-aaaaaaaa-bbbbbbbb-cccccccc-dddddddd\n---\n# Ch\n\x01\x02Hello\x07 world."), "odd.md");
  assert.equal(bookSourceSchema.parse(oddBook).language, "en");
  assert.equal(oddBook.chapters[0]!.excerpt, "Hello world.");
  // Markdown top-level # Title + optional Author/By/Chinese author line promotes cleanly when followed by ## chapters without prose.
  const zhNovel = parseBook(Buffer.from("# \u6c34\u6d52\u4f20\u00b7\u6797\u51b2\u98ce\u96ea\u5c71\u795e\u5e99\n\n\u4f5c\u8005\uff1a\u65bd\u8010\u5eb5\n\n## \u7b2c\u4e00\u56de \u98ce\u96ea\u5c71\u795e\u5e99\n\u98ce\u96ea\u7d27\u8d77\uff0c\u6797\u51b2\u63d0\u67aa\u51fa\u95e8\u3002\n\n## \u7b2c\u4e8c\u56de \u706b\u70e7\u8349\u6599\u573a\n\u706b\u5149\u51b2\u5929\uff0c\u5c71\u795e\u5e99\u5916\u4eba\u5f71\u6643\u52a8\u3002\n"), "linchong.md");
  assert.equal(zhNovel.title, "\u6c34\u6d52\u4f20\u00b7\u6797\u51b2\u98ce\u96ea\u5c71\u795e\u5e99");
  assert.equal(zhNovel.author, "\u65bd\u8010\u5eb5");
  assert.equal(zhNovel.language, "zh");
  assert.deepEqual(zhNovel.chapters.map((c) => c.title), ["\u7b2c\u4e00\u56de \u98ce\u96ea\u5c71\u795e\u5e99", "\u7b2c\u4e8c\u56de \u706b\u70e7\u8349\u6599\u573a"]);
  const enNovel = parseBook(Buffer.from("# Sea Wolf\nAuthor: Jack London\n\n## Chapter One\nSalt spray coats the deck.\n"), "sea.md");
  assert.equal(enNovel.title, "Sea Wolf");
  assert.equal(enNovel.author, "Jack London");
  assert.deepEqual(enNovel.chapters.map((c) => c.title), ["Chapter One"]);
  const proseAfterH1 = parseBook(Buffer.from("# Dawn\nA brass bell rings.\n## Dusk\nLanterns dim."), "dawn.md");
  assert.deepEqual(proseAfterH1.chapters.map((c) => c.title), ["Dawn", "Dusk"]);
  const csharpBook = parseBook(Buffer.from("# C#\n\n## Intro to C#\nSharp code.\n"), "cs.md");
  assert.equal(csharpBook.title, "C#");
  assert.equal(csharpBook.chapters[0]!.title, "Intro to C#");
  const bareHash = parseBook(Buffer.from("#\nNormal prose line.\n## Ch 1\nBody.\n"), "bare.md");
  assert.equal(bareHash.title, "bare");
  assert.match(bareHash.chapters[0]!.excerpt, /Normal prose line\./);
  for (const maxChapters of [0, 1.5, 61]) assert.throws(() => parseBook(raw, "long.txt", { maxChapters }), { code: "invalid_input" });
  assert.throws(() => parseBook(Buffer.from([0xff]), "bad.txt"), { code: "invalid_input" });
  assert.throws(() => parseBook(Buffer.alloc(20 * 1024 * 1024 + 1), "large.md"), { code: "pack_too_large" });
});

test("create --book integrates book sources with WorldAuthor, native openings, gameplay presets, and Pack Studio", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean), packsDir = join(dir, "packs"), gamesFile = join(dir, "games.db"), modelsPath = join(dir, "none.json");
  const file = join(dir, "Harbor.md");
  await writeFile(file, "# Dawn\nA brass bell rings.\n## Stormfront\nThe bridge falls.\n## Harbor Vault\nKeys clink below.\n## Night\nThe lamp goes out.");

  // 1. CLI `create --book` routes through WorldAuthor, seeds multi-opening transmigration, lore & plot, and passes checkPack.
  const res = await runCli(["cli/pack.ts", "create", "Play as the harbor watchman", "--book", file, "--gameplay", "chronicle", "--packs", packsDir, "--games", gamesFile, "--models", modelsPath, "--id", "harbor", "--chapters", "4", "--language", "zh"]);
  assert.equal(res.status, 0, res.stderr);
  const folder = join(packsDir, "harbor"), { manifest, files } = readWorldPackData(packsDir, "harbor");
  assert.equal(manifest.main, "official.narrator");
  assert.match(files["world.zh.md"]!, /Play as the harbor watchman[\s\S]*brass bell/);
  assert.doesNotMatch(files["world.zh.md"]!, /bridge falls/);
  const openings = JSON.parse(files["narrator-openings.zh.json"]!);
  assert.deepEqual(openings.map((o: { id: string }) => o.id), ["ch-1", "ch-3"]);
  const entries = JSON.parse(files["lore-entries.zh.json"]!);
  assert.equal(entries.length, 4);
  assert.ok(entries[1].keys.includes("Stormfront"));
  const points = JSON.parse(files["plot-points.zh.json"]!);
  assert.deepEqual(points[1].after, [points[0].id]);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), folder, gamesFile)).problems, []);

  // Multi-opening transmigration uses built-in opening@1; translating preserves localized openings file cleanly.
  const prog = await createProgram({ games: gamesFile, packs: packsDir, models: modelsPath });
  clean.add(() => prog.close());
  const game = await prog.kernel.create({ id: "play-harbor", ...(await loadWorld(folder, "zh", [], prog.packs)).start });
  await game.resume();
  assert.equal((await game.call("opening@1/pick", { id: "ch-3" })).ok, true);
  await authorTranslateWorld({ packsDir, gamesFile, slug: "harbor", targetLanguage: "en" });
  assert.ok("narrator-openings.en.json" in readWorldPackData(packsDir, "harbor").files);

  // 2. Book works across tabletop-rpg & ensemble presets, real model mocking receives bounded book + prompt guard, and conflicts/bad flags fail cleanly.
  const book = await readBookFile(file);
  for (const gameplay of ["tabletop-rpg", "ensemble"]) {
    const built = await authorCreateWorld({ packsDir, gamesFile, book, gameplay, slug: `harbor-${gameplay}` });
    assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), built.folder, gamesFile)).problems, []);
  }
  await assert.rejects(authorCreateWorld({ packsDir, gamesFile, book, slug: "harbor" }), { code: "conflict" });
  assert.notEqual((await runCli(["cli/pack.ts", "create", "Only prompt", "--chapters", "5", "--packs", packsDir, "--games", gamesFile, "--models", modelsPath])).status, 0);

  let seenPrompt = "";
  const llmModel = definePlugin({ id: "test.book-llm", scope: "host" }).provide(model, {
    async text({ messages }) {
      seenPrompt = messages.map((m) => m.text).join("\n");
      return {
        model: "mock", text: "", usage: { input: 10, cached: 0, output: 10 },
        toolCalls: [{
          name: "world_draft",
          input: {
            slug: "harbor-llm", title: "Harbor Adapted", summary: "Adapted.", worldPrompt: "# Harbor Adapted\n\nFog.",
            settings: { "official.narrator": { openings: [{ id: "ch1", title: "Dawn", text: "The bell rings." }] }, "official.lore": { entries: [] } },
          },
        }],
      };
    },
  });
  const llmWorld = await authorCreateWorld({ packsDir, gamesFile, book, prompt: "Focus on chapter 2", gameplay: "story", modelPlugin: llmModel });
  assert.match(seenPrompt, /fictional source material/i);
  assert.match(seenPrompt, /Focus on chapter 2/);
  assert.match(seenPrompt, /Stormfront/);
  assert.ok("narrator-openings.en.json" in readWorldPackData(packsDir, llmWorld.id).files);

  // 3. Pack Studio attaches book as a read-only `book` guide outside base/ so raw book text never ships in saved packs.
  const book24 = parseBook(Buffer.from(Array.from({ length: 24 }, (_, i) => `# Chapter ${i + 1}\n${i === 0 ? "### At the harbor\n" : ""}Unique body ${i + 1} ${"x".repeat(400)}`).join("\n\n")), "long24.md");
  const guideResults: string[] = [];
  let studioTurn = 0;
  const studioModel = definePlugin({ id: "test.studio-book", scope: "host" }).provide(model, {
    async text({ messages }) {
      const last = messages.at(-1)?.text ?? "";
      if (last.startsWith("[Tool results]")) {
        guideResults.push(last);
        return { model: "mock", text: "Loaded.", toolCalls: [], usage: { input: 5, cached: 0, output: 5 } };
      }
      assert.match(messages[0]!.text, /- book: Attached source book reference/);
      const calls = studioTurn++ === 0
        ? [{ name: "read_guide", input: { topic: "book" } }, { name: "read_guide", input: { topic: "book", section: "2." } }, { name: "read_guide", input: { topic: "book", section: "0" } }]
        : [{ name: "read_guide", input: { topic: "book", section: "1" } }];
      return { model: "mock", text: "", toolCalls: calls, usage: { input: 5, cached: 0, output: 5 } };
    },
  });
  const studioMgr = await createStudioManager({ packsDir, gamesPath: gamesFile, modelPlugin: studioModel });
  clean.add(() => studioMgr.close());
  await assert.rejects(studioMgr.createSession({ kind: "theme", mode: "blank", book }), { code: "invalid_input" });
  const sess = await studioMgr.createSession({ kind: "world", mode: "blank", book: book24, prompt: "Darker tone", gameplay: "chronicle", slug: "studio-book-world" });
  assert.equal(existsSync(join(dir, "studio", sess.id, "book.md")), true);
  assert.equal(existsSync(join(dir, "studio", sess.id, "base", "book.md")), false);
  const sGame = await studioMgr.openSession(sess.id);
  await sGame.resume();
  // Book-aware welcome, director ideas, status metadata, readFile, patchFiles + Undo, book drawer, and World Studio theme preview.
  const openingText = sGame.steps().flatMap((s) => s.shows.map((sh) => sGame.render(sh, "en"))).map((b) => (b.type === "text" ? b.text : "")).join("\n");
  assert.match(openingText, /24 chapters attached as read-only reference/);
  const initViews = await sGame.views();
  const ideaLabels = initViews.filter((v) => v.place === "ideas").flatMap((v) => {
    const b = sGame.render(v, "en");
    return b.type === "choices" ? b.options.map((o) => o.label) : [];
  });
  assert.ok(ideaLabels.some((l) => /playable character identities/i.test(l)), ideaLabels.join(" | "));
  const stRes = await sGame.call("studio@1/status", null);
  assert.ok(stRes.ok);
  const stVal = stRes.value as { hasBook?: boolean; files?: { path: string }[]; availableThemes?: { id: string }[] };
  assert.equal(stVal.hasBook, true);
  assert.ok(stVal.files?.some((f) => f.path === "world.json") && !stVal.files?.some((f) => f.path === "book.md"));
  assert.ok(stVal.availableThemes?.some((th) => th.id === "lantern-chronicle"));

  const bookRes = await sGame.call("studio@1/book", { chapter: 2 });
  assert.ok(bookRes.ok);
  const bookVal = bookRes.value as { chapters: { index: number }[]; content?: string };
  assert.equal(bookVal.chapters.length, 24);
  assert.match(bookVal.content ?? "", /^Unique body 2 /);
  assert.equal((await sGame.call("studio@1/book", { chapter: 25 })).ok, false);
  assert.equal((await sGame.call("studio@1/readFile", { path: "book.md" })).ok, false);
  assert.equal((await sGame.call("studio@1/readFile", { path: "../meta.json" })).ok, false);

  const rawManifestRes = await sGame.call("studio@1/readFile", { path: "world.json" });
  assert.ok(rawManifestRes.ok);
  const rawManifest = JSON.parse((rawManifestRes.value as { content: string }).content) as Record<string, Json>;
  assert.equal((await sGame.call("studio@1/patchFiles", { changes: [{ path: "evil.ts", content: "export default 1;" }] })).ok, false);
  assert.equal((await sGame.call("studio@1/patchFiles", { changes: [{ path: "world.json", content: "{ bad json" }] })).ok, false);
  assert.equal((await sGame.call("studio@1/patchFiles", { changes: [{ path: "book.md", content: "Sneak book" }] })).ok, false);
  assert.equal((await sGame.call("studio@1/patchFiles", { changes: [{ path: "BOOK.md", content: null }] })).ok, false);
  const patchedManifest = { ...rawManifest, theme: "lantern-chronicle", themeSettings: { lanternGlow: 24 } };
  const patchRes = await sGame.call("studio@1/patchFiles", { changes: [{ path: "world.json", content: `${JSON.stringify(patchedManifest, null, 2)}\n` }] });
  assert.ok(patchRes.ok);
  assert.deepEqual(patchRes.value, { ok: true, problems: [] });
  // Custom user theme in packsDir works across preview/check/playtest, and invalid themeSettings are rejected before save.
  const customThemeDir = join(packsDir, "paper-review");
  await import("node:fs/promises").then(async (fsp) => {
    await fsp.mkdir(customThemeDir, { recursive: true });
    await fsp.writeFile(join(customThemeDir, "theme.json"), JSON.stringify({
      title: { en: "Paper Review" }, modes: ["dark", "light"],
      settings: { grain: { type: "enum", label: { en: "Grain" }, options: ["fine", "coarse"], default: "fine", attr: "data-theme-grain" } },
    }));
    await fsp.writeFile(join(customThemeDir, "theme.css"), ":root { --accent: #b45309; }\n");
  });
  const goodCustom = await sGame.call("studio@1/patchFiles", { changes: [{ path: "world.json", content: `${JSON.stringify({ ...rawManifest, theme: "paper-review", themeSettings: { grain: "coarse" } }, null, 2)}\n` }] });
  assert.ok(goodCustom.ok);
  assert.deepEqual(goodCustom.value, { ok: true, problems: [] });
  const goodPrev = await sGame.call("studio@1/preview", null);
  assert.ok(goodPrev.ok && (goodPrev.value as { problems: string[] }).problems.length === 0);
  // Updating external theme option specs on disk invalidates previewCache immediately.
  await import("node:fs/promises").then((fsp) => fsp.writeFile(join(customThemeDir, "theme.json"), JSON.stringify({
    title: { en: "Paper Review" }, modes: ["dark", "light"],
    settings: { grain: { type: "enum", label: { en: "Grain" }, options: ["fine", "medium"], default: "fine", attr: "data-theme-grain" } },
  })));
  const invalidatedPrev = await sGame.call("studio@1/preview", null);
  assert.ok(invalidatedPrev.ok && (invalidatedPrev.value as { problems: string[] }).problems.some((p) => /grain/i.test(p)));
  await import("node:fs/promises").then((fsp) => fsp.writeFile(join(customThemeDir, "theme.json"), JSON.stringify({
    title: { en: "Paper Review" }, modes: ["dark", "light"],
    settings: { grain: { type: "enum", label: { en: "Grain" }, options: ["fine", "coarse"], default: "fine", attr: "data-theme-grain" } },
  })));
  const goodPlaytest = await sGame.call("studio@1/playtest", {});
  assert.ok(goodPlaytest.ok && (goodPlaytest.value as { ok: boolean }).ok);
  const badCustom = await sGame.call("studio@1/patchFiles", { changes: [{ path: "world.json", content: `${JSON.stringify({ ...rawManifest, theme: "paper-review", themeSettings: { grain: "bogus" } }, null, 2)}\n` }] });
  assert.ok(badCustom.ok && !(badCustom.value as { ok: boolean }).ok);
  await assert.rejects(studioMgr.saveSession(sess.id, { language: "en" }), { code: "invalid_input" });
  assert.equal((await sGame.call("kernel@1/undo", null)).ok, true);
  assert.equal((await sGame.call("kernel@1/undo", null)).ok, true);
  assert.equal((await sGame.call("kernel@1/undo", null)).ok, true);
  // Book titles and chapter titles preserve internal '#' through formatBookReference -> studio@1/book.
  const csSess = await studioMgr.createSession({ kind: "world", mode: "blank", book: parseBook(Buffer.from("# C#\n\n## Intro to C#\nSharp code.\n"), "cs.md"), slug: "csharp-book" });
  const csGame = await studioMgr.openSession(csSess.id);
  await csGame.resume();
  const csBookRes = await csGame.call("studio@1/book", { chapter: 1 });
  assert.ok(csBookRes.ok);
  assert.equal((csBookRes.value as { title: string; chapters: { title: string }[] }).title, "C#");
  assert.equal((csBookRes.value as { title: string; chapters: { title: string }[] }).chapters[0]!.title, "Intro to C#");
  await studioMgr.removeSession(csSess.id);

  const worldPreviewHtml = await studioMgr.renderThemePreview(sess.id, { nonce: "n-world", theme: "lantern-chronicle", mode: "light", settings: { lanternGlow: 24 }, language: "en" });
  assert.match(worldPreviewHtml, /data-mode="light"/);
  assert.match(worldPreviewHtml, /--theme-glow: 24%/);
  assert.match(worldPreviewHtml, /nonce="n-world"/);
  assert.doesNotMatch(worldPreviewHtml, /<script/i);
  const nestedCommentSample = extractWorldPreviewSample(
    { title: { en: "C" }, summary: { en: "C" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: { file: { en: "world.en.md" } } } } },
    new Map([["world.en.md", "# Title\n\n<!<!-- -->-- hidden -->Fog drifts across the old stone quay.<!-- trailing unclosed"]]),
    "en",
  );
  assert.equal(nestedCommentSample.prose, "Fog drifts across the old stone quay.");
  const fallbackPreviewHtml = await studioMgr.renderThemePreview(sess.id, { nonce: "n-safe", theme: "../etc/passwd", mode: "dark", language: "en" });
  assert.match(fallbackPreviewHtml, /data-mode="dark"/);
  assert.equal((await sGame.call("kernel@1/undo", null)).ok, true);
  const afterUndo = await sGame.call("studio@1/status", null);
  assert.ok(afterUndo.ok);
  assert.equal((afterUndo.value as { worldTheme?: string }).worldTheme, undefined);

  // Offline demo Studio session cloning a world in another language (ru cloning en/zh mistport) appends cleanly without File not found.
  const ruClone = await studioMgr.createSession({ kind: "world", mode: "clone", sourceSlug: "mistport", language: "ru", slug: "mistport-ru-demo" });
  const ruGame = await studioMgr.openSession(ruClone.id);
  await ruGame.resume();
  const demoMgr = await createStudioManager({ packsDir, gamesPath: ":memory:" });
  clean.add(() => demoMgr.close());
  const demoClone = await demoMgr.createSession({ kind: "world", mode: "clone", sourceSlug: "mistport", language: "ru", slug: "mistport-ru-offline" });
  const demoGame = await demoMgr.openSession(demoClone.id);
  await demoGame.resume();
  assert.equal((await demoGame.call("main@1/respond", { text: "Add winter harbor notes" })).ok, true);
  await studioMgr.removeSession(ruClone.id);

  assert.equal((await sGame.call("main@1/respond", { text: "Check chapter 2" })).ok, true);
  const firstBatch = JSON.parse(guideResults[0]!.replace("[Tool results]\n", "")) as { result: string }[];
  assert.equal((firstBatch[0]!.result.match(/- Overview/g) ?? []).length, 1);
  assert.match(firstBatch[1]!.result, /^## 2\. Chapter 2\n\nUnique body 2 /);
  assert.doesNotMatch(firstBatch[1]!.result, /Unique body 12|Unique body 22|## 2\. Chapter 2\n## 2\./);
  assert.match(firstBatch[2]!.result, /No chapter 0/);
  const saved = await studioMgr.saveSession(sess.id, { language: "en" });
  assert.equal(existsSync(join(packsDir, saved.id, "book.md")), false);
  const savedWorldMd = await readFile(join(packsDir, saved.id, "world.en.md"), "utf8");
  assert.match(savedWorldMd, /Darker tone/);
  assert.doesNotMatch(savedWorldMd, /Unique body 1/);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), join(packsDir, saved.id), gamesFile)).problems, []);
  await studioMgr.removeSession(sess.id);
  assert.equal(existsSync(join(dir, "studio", sess.id)), false);

  // Standalone prompt (up to 8000 chars) seeds blank Studio worlds; failed kernel.create cleans up session directory with no orphans.
  const promptOnly = await studioMgr.createSession({ kind: "world", mode: "blank", prompt: "P".repeat(5000), slug: "prompt-studio" });
  assert.match(await readFile(join(dir, "studio", promptOnly.id, "base", "world.en.md"), "utf8"), /P{100}/);
  await studioMgr.removeSession(promptOnly.id);
  const beforeDirs = new Set(await import("node:fs").then((fs) => fs.readdirSync(join(dir, "studio"))));
  const createMock = t.mock.method(studioMgr.kernel, "create", async () => { throw fail("unavailable", "boom"); });
  await assert.rejects(studioMgr.createSession({ kind: "world", mode: "blank", book, slug: "orphan-check" }), { code: "unavailable" });
  createMock.mock.restore();
  assert.deepEqual(await import("node:fs").then((fs) => fs.readdirSync(join(dir, "studio")).filter((d) => !beforeDirs.has(d))), []);
  assert.equal((await studioMgr.listSessions()).some((s) => s.slug === "orphan-check"), false);
});

test("author create/revise/translate: retry-on-invalid, bilingual checkPack, regional tags, partial merge, point-buy, and checkPack ref validation", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-g2-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db");

  // 1. Create retries once on broken plot ref, plays + undoes, revises, and translates to bilingual checkPack.
  const created = await authorCreateWorld({
    packsDir, gamesFile: gamesDb, prompt: "Salt flat lighthouse", gameplay: "chronicle", language: "en",
    modelPlugin: mockModel([
      [{ name: "world_draft", input: { slug: "salt-tower", title: "Salt Tower", summary: "Beacon.", worldPrompt: "# Salt Tower\n\nWind.", settings: { "official.plot": { points: [{ id: "p1", quest: "Climb", goal: "Top", when: "Climb.", after: ["missing-id"] }] } } } }],
      [{ name: "world_draft", input: { slug: "salt-tower", title: "Salt Tower", summary: "Beacon.", worldPrompt: "# Salt Tower\n\nWind.", settings: { "official.lore": { entries: [{ id: "keeper", name: "Maren", text: "Guards lens." }] }, "official.plot": { points: [{ id: "p1", quest: "Climb", goal: "Top", when: "Reach top." }] } } } }],
    ]),
  });
  assert.ok(created.id === "salt-tower" && isEditableWorldPack(created.folder, packsDir));
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb)).problems, []);

  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: join(dir, "none.json") });
  clean.add(() => prog.close());
  const game = await prog.kernel.create({ id: "play-salt", ...(await loadWorld(created.folder, "en", [], prog.packs)).start });
  await game.resume();
  assert.ok((await game.call("main@1/respond", { text: "Inspect lens" })).ok && (await game.call("kernel@1/undo", null)).ok);

  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "salt-tower", request: "Add vault", modelPlugin: mockModel([[{ name: "world_pack", input: { summary: { en: "Hiding a sunken vault." }, files: { "world.en.md": "# Salt Tower\n\nSunken vault.\n" } } }]]) });
  await authorTranslateWorld({
    packsDir, gamesFile: gamesDb, slug: "salt-tower", targetLanguage: "zh",
    modelPlugin: mockModel([[{ name: "world_translation", input: { title: "\u76d0\u5854", summary: "\u7834\u8d25\u706f\u5854\u3002", files: { "world.zh.md": "# \u76d0\u5854\n\n\u6c89\u6ca1\u5bc6\u5ba4\u3002\n", "lore-entries.zh.json": JSON.stringify([{ id: "keeper", name: "\u739b\u4f26", text: "\u770b\u5b88\u900f\u955c\u3002" }]), "plot-points.zh.json": JSON.stringify([{ id: "p1", quest: "\u767b\u5854", goal: "\u62b5\u8fbe\u706f\u5ba4", when: "\u5230\u8fbe\u706f\u5ba4\u3002" }]) } } }]]),
  });
  const checked = await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb);
  assert.deepEqual([checked.problems, checked.games.map((g) => g.id).sort()], [[], ["salt-tower-en", "salt-tower-zh"]]);

  // 2. Regional zh-CN create/translate, rogue source-overwrite refusal, partial revise merge, unreferenced draft preservation, zh-Hans pick, and point-buy first plugin.
  const zhCreated = await authorCreateWorld({ packsDir, gamesFile: gamesDb, slug: "mist-cn", language: "zh-CN", prompt: "\u96fe\u4e2d\u6e2f\u53e3\u7684\u706f\u5854" });
  assert.deepEqual(Object.keys(readWorldPackData(packsDir, "mist-cn").manifest.title), ["zh-CN"]);
  assert.ok(String((await loadWorld(zhCreated.folder, "en")).start.settings["official.narrator"]?.world ?? "").includes("\u96fe\u4e2d\u6e2f\u53e3"));

  const enWorld = await authorCreateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", language: "en", prompt: "Cliffside beacon" });
  const origEnMd = await readFile(join(enWorld.folder, "world.en.md"), "utf8");
  const rogueTr = mockModel([
    [{ name: "world_translation", input: { title: "\u706f\u5854", files: { "world.zh-CN.md": "# \u706f\u5854\n", "world.en.md": "BAD" } } }],
    [{ name: "world_translation", input: { title: "\u706f\u5854", files: { "world.zh-CN.md": "# \u706f\u5854\n", "world.en.md": "BAD2" } } }],
  ]);
  await assert.rejects(authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", targetLanguage: "zh-CN", modelPlugin: rogueTr }), { code: "invalid_input" });
  assert.equal(await readFile(join(enWorld.folder, "world.en.md"), "utf8"), origEnMd);
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", targetLanguage: "zh-CN" });
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", sourceLanguage: "en", targetLanguage: "zh-CN" });
  assert.deepEqual(Object.keys(readWorldPackData(packsDir, "beacon-en").manifest.title).sort(), ["en", "zh-CN"]);
  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", request: "Shorter", modelPlugin: mockModel([[{ name: "world_pack", input: { settings: { "official.narrator": { length: "short" } } } }]]) });
  assert.deepEqual(readWorldPackData(packsDir, "beacon-en").manifest.settings["official.narrator"]?.world, { file: { en: "world.en.md", "zh-CN": "world.zh-CN.md" } });

  // Unreferenced world.ja.md preserved; zh-CN translates from zh-Hans (not en); single-file inline settings translate cleanly.
  const draftDir = join(packsDir, "draft-pack");
  await mkdir(draftDir, { recursive: true });
  await writeFile(join(draftDir, "world.en.md"), "# Draft\n"); await writeFile(join(draftDir, "world.ja.md"), "KEEP_JA\n");
  await writeFile(join(draftDir, "world.json"), JSON.stringify({ title: { en: "Draft" }, summary: { en: "D" }, pluginSources: { "ann.light": "covel-ai/tools#light" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: { file: { en: "world.en.md" } }, perspective: "first" } } }));
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "draft-pack", sourceLanguage: "en", targetLanguage: "ja" });
  assert.equal(await readFile(join(draftDir, "world.ja.md"), "utf8"), "KEEP_JA\n");
  assert.equal(readWorldPackData(packsDir, "draft-pack").manifest.settings["official.narrator"]?.perspective, "first");

  const draft = readWorldPackData(packsDir, "draft-pack").manifest;
  assert.equal(draft.pluginSources?.["ann.light"], "covel-ai/tools#light");
  for (const pluginSources of [{ invalid: "ann/tools" }, { "official.fake": "ann/tools" }, { "ann.light": "bad source" },
    { "ann.light": "ann/" + "a".repeat(509) }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`ann.p${i}`, "ann/tools"]))]) {
    assert.equal(worldManifestSchema.safeParse({ ...draft, pluginSources }).success, false);
  }
  const hansDir = join(packsDir, "hans-pack");
  await mkdir(hansDir, { recursive: true });
  await writeFile(join(hansDir, "world.en.md"), "ENGLISH_ONLY\n"); await writeFile(join(hansDir, "world.zh-hans.md"), "\u7b80\u4f53\u4e2d\u6587\u6e90\u6587\n");
  await writeFile(join(hansDir, "world.json"), JSON.stringify({ title: { "zh-CN": "\u7b80\u4f53\u6e2f\u53e3", en: "Hans" }, summary: { "zh-CN": "\u7b80\u4ecb", en: "En" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: { file: { "zh-Hans": "world.zh-hans.md", en: "world.en.md" } } } } }));
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "hans-pack", sourceLanguage: "zh-CN", targetLanguage: "ja" });
  const hansAfter = readWorldPackData(packsDir, "hans-pack");
  const jaFile = (hansAfter.manifest.settings["official.narrator"]?.world as { file: Record<string, string> }).file.ja!;
  assert.match(hansAfter.files[jaFile]!, /\u7b80\u4f53\u4e2d\u6587\u6e90\u6587/);
  assert.doesNotMatch(hansAfter.files[jaFile]!, /ENGLISH_ONLY/);

  // Point-buy RPG sets first: official.character & allows allocate; checkPack validates checks.harder & checks.costs value/stage refs.
  const rpg = await authorCreateWorld({
    packsDir, gamesFile: gamesDb, prompt: "Dungeon", gameplay: "tabletop-rpg", language: "en",
    modelPlugin: mockModel([[{ name: "world_draft", input: { slug: "point-buy-rpg", title: "Iron Guild", summary: "Delve.", worldPrompt: "# Iron\n", settings: { "official.character": { attributes: [{ id: "str", name: "Str", base: 10, min: 8, max: 15 }, { id: "wit", name: "Wit", base: 10, min: 8, max: 15 }], pointBuy: { budget: 2 } }, "official.sheet": { values: [{ id: "hp", name: "HP", rule: "H", start: 10, min: 0, max: 10, health: true }] }, "official.items": { start: [] }, "official.checks": { kinds: [{ id: "force", about: "Strength" }] }, "official.combat": { foes: [] }, "official.lore": { entries: [] } } } }]]),
  });
  assert.equal(readWorldPackData(packsDir, "point-buy-rpg").manifest.first, "official.character");
  const pbGame = await prog.kernel.create({ id: "pb", ...(await loadWorld(rpg.folder, "en", [], prog.packs)).start });
  await pbGame.resume();
  assert.equal((await pbGame.call("character@1/allocate", { scores: { str: 12, wit: 10 } })).ok, true);

  const badChecks = join(packsDir, "bad-checks");
  await mkdir(badChecks, { recursive: true });
  await writeFile(join(badChecks, "world.json"), JSON.stringify({
    title: { en: "Bad Checks" }, summary: { en: "Bad." }, main: "official.narrator", plugins: ["official.narrator", "official.sheet", "official.checks"],
    settings: {
      "official.narrator": { world: "Room." },
      "official.sheet": { values: [{ id: "heat", name: "Heat", rule: "A", start: 0, min: 0, max: 6 }, { id: "mood", name: "Mood", rule: "M", start: 0, stages: ["calm", "tense"] }] },
      "official.checks": {
        harder: [{ id: "h1", if: { missing_val: { min: 1 } }, reason: "M" }, { id: "h2", if: { mood: ["unknown_stage"] }, reason: "B" }],
        costs: [{ id: "c1", text: "G", value: "no_such_value", by: 1 }, { id: "c2", text: "S", value: "mood", to: "furious" }, { id: "c3", text: "N", value: "mood", by: 1 }],
      },
    },
  }));
  const { problems } = await checkPack(findPacks({ packs: packsDir }), badChecks);
  for (const needle of ["checks.harder.h1.if.missing_val: unknown value", "checks.harder.h2.if.mood: unknown stage unknown_stage", "checks.costs.c1.value: unknown value no_such_value", "checks.costs.c2.value: unknown stage furious", "checks.costs.c3.value: wrong kind of value"]) {
    assert.ok(problems.some((p) => p.includes(needle)), needle);
  }
});

test("security & atomicity: code/traversal/built-in/symlink refusals, static asset retention, .prev recovery, and conflict/code-swap guards", async (t) => {
  const dir = await tempDir(t, "covel-g2-sec-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db");
  await mkdir(packsDir, { recursive: true });

  const created = await authorCreateWorld({ packsDir, gamesFile: gamesDb, prompt: "Bell foundry", slug: "bell-foundry", language: "en" });
  const beforeMd = await readFile(join(created.folder, "world.en.md"), "utf8");
  await writeFile(join(created.folder, "voice.ogg"), Buffer.from("OggS-audio"));
  await writeFile(join(created.folder, "serif.woff2"), Buffer.from("wOF2-font"));
  assert.equal(isEditableWorldPack(created.folder, packsDir), true);

  // Code file, bad draft, traversal, built-in, untrusted plugin (path-free), unsupported binary, symlink refusals.
  await assert.rejects(authorReviseWorld({ packsDir, slug: "bell-foundry", request: "Add code", modelPlugin: mockModel([[{ name: "world_pack", input: { files: { "index.ts": "1" } } }]]) }), { code: "invalid_input" });
  assert.equal(await readFile(join(created.folder, "world.en.md"), "utf8"), beforeMd);
  await assert.rejects(authorCreateWorld({ packsDir, prompt: "Bad", gameplay: "chronicle", modelPlugin: mockModel([[{ name: "world_draft", input: { slug: "broken", title: "B", summary: "B", worldPrompt: "Hi", settings: { "official.plot": { points: [{ id: "x", after: ["nope"] }] } } } }]]) }), { code: "invalid_input" });
  assert.equal(existsSync(join(packsDir, "broken")), false);

  const valid = readWorldPackData(packsDir, "bell-foundry");
  await assert.rejects(stageAndValidate(packsDir, "../escape", valid, { mode: "create" }), { code: "invalid_input" });
  await assert.rejects(stageAndValidate(packsDir, "mistport", valid, { mode: "create" }), { code: "not_allowed" });
  await assert.rejects(stageAndValidate(packsDir, "MISTPORT", valid, { mode: "create" }), { code: "not_allowed" });
  await assert.rejects(stageAndValidate(packsDir, "code-pack", { ...valid, files: { ...valid.files, "hack.js": "1" } }, { mode: "create" }), /ZodError|Only pure-data/);
  const duels = [...valid.manifest.plugins, "official.combat", "official.combat-dnd"];
  const conflict = await stageAndValidate(packsDir, "two-duels", { ...valid, manifest: { ...valid.manifest, plugins: duels } }, { mode: "create" });
  assert.equal(conflict.ok, false);
  assert.match(conflict.problems.join("\n"), /one combat/);

  await mkdir(join(packsDir, "rogue"), { recursive: true });
  await writeFile(join(packsDir, "rogue", "plugin.json"), JSON.stringify({ id: "ann.rogue", title: { en: "R" }, summary: { en: "R" } }));
  await writeFile(join(packsDir, "rogue", "index.ts"), 'import { definePlugin } from "#kernel"; export default definePlugin({ id: "ann.rogue" });');
  const untrusted = await stageAndValidate(packsDir, "uses-rogue", {
    ...valid, manifest: { ...valid.manifest, plugins: [...valid.manifest.plugins, "ann.rogue"] },
  }, { mode: "create", gamesFile: gamesDb });
  assert.equal(untrusted.ok, false);
  assert.match(untrusted.problems.join("\n"), /not trusted/);
  assert.ok(untrusted.problems.every((message) => !message.includes(dir)));
  await symlink(created.folder, join(packsDir, "link-pack"));
  assert.equal(isEditableWorldPack(join(packsDir, "link-pack"), packsDir), false);
  assert.throws(() => readWorldPackData(packsDir, "link-pack"), { code: "not_allowed" });

  await writeFile(join(created.folder, "notes.bin"), Buffer.from([1, 2, 3]));
  assert.equal(isEditableWorldPack(created.folder, packsDir), false);
  await rm(join(created.folder, "notes.bin"));

  await assert.rejects(authorReviseWorld({
    packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Add watchman",
    commitWrap: async () => { throw new Error("Cancelled before commit"); },
  }), /Cancelled before commit/);
  assert.equal((await readdir(dir)).some((name) => name.startsWith(".covel-author-")), false);
  assert.equal(await readFile(join(created.folder, "world.en.md"), "utf8"), beforeMd);

  // Audio & font assets survive revise; concurrent save returns conflict; double rename keeps .prev backup; code-pack swap refused.
  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Add watchman" });
  assert.deepEqual([(await readFile(join(created.folder, "voice.ogg"))).toString(), (await readFile(join(created.folder, "serif.woff2"))).toString()], ["OggS-audio", "wOF2-font"]);

  await assert.rejects(authorReviseWorld({
    packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Rename", modelPlugin: mockModel([[{ name: "world_pack", input: { title: { en: "Stale" } } }]]),
    commitWrap: async (fn) => {
      const ed = await readWorldEditorState(packsDir, "bell-foundry", "en", gamesDb);
      await saveWorldEditorData(packsDir, "bell-foundry", { version: ed.version, language: ed.language, title: "Newer Saved Title", summary: ed.summary, main: ed.main, plugins: ed.plugins, settings: ed.settings }, { gamesFile: gamesDb });
      return fn();
    },
  }), { code: "conflict" });
  assert.equal(readWorldPackData(packsDir, "bell-foundry").manifest.title.en, "Newer Saved Title");

  let step = 0, backupPath = "";
  await assert.rejects(authorReviseWorld({
    packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Add clocktower",
    hooks: { rename: ((f: Parameters<typeof renameSync>[0], to: Parameters<typeof renameSync>[1]) => { if (++step === 1) { backupPath = String(to); return renameSync(f, to); } throw Object.assign(new Error("EIO"), { code: "EIO" }); }) as typeof renameSync },
  }), (e: { code?: string; message?: string }) => e.code === "unavailable" && Boolean(e.message?.includes(".prev")));
  assert.ok(backupPath.endsWith(".prev") && existsSync(join(backupPath, "voice.ogg")));
  renameSync(backupPath, created.folder);

  await assert.rejects(authorReviseWorld({
    packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Tweak",
    commitWrap: async (fn) => {
      await rm(created.folder, { recursive: true, force: true }); await mkdir(created.folder, { recursive: true });
      await writeFile(join(created.folder, "plugin.json"), JSON.stringify({ id: "ann.swapped", title: { en: "S" }, summary: { en: "S" } }));
      await writeFile(join(created.folder, "index.ts"), "export default {};\n");
      return fn();
    },
  }), { code: "conflict" });
  assert.equal(existsSync(join(created.folder, "index.ts")), true);
});

test("CLI create/revise/translate and Web /worlds/author API enforce auth, CSRF, publicMode refusal, and reload cleanly", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-g2-web-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db"), modelsPath = join(dir, "none.json");
  await mkdir(packsDir, { recursive: true });

  const cli = (args: string[]) => runCli(["cli/pack.ts", "--packs", packsDir, "--games", gamesDb, "--models", modelsPath, ...args]);
  assert.equal((await cli(["create", "Glass observatory on a frozen lake", "--id", "glass-lake", "--language", "en", "--gameplay", "story"])).status, 0);
  assert.equal((await cli(["revise", "glass-lake", "Add brass telescope"])).status, 0);
  assert.equal((await cli(["translate", "glass-lake", "zh"])).status, 0);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), join(packsDir, "glass-lake"), gamesDb)).problems, []);

  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: modelsPath });
  clean.add(() => prog.close());
  const web = await startWeb(clean, { ...prog, password: "secret" });
  const auth = { authorization: `Basic ${Buffer.from("user:secret").toString("base64")}` };

  assert.equal((await web.post("/worlds/author/create", { prompt: "x" })).status, 401);
  assert.equal((await web.post("/worlds/author/create", { prompt: "x" }, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  const start = (await web.get<Start>("/start?language=en", auth)).body;
  assert.ok(!Object.hasOwn(start.texts, "cli.book.pitch"));
  assert.deepEqual([start.canAuthorWorlds, start.worlds.find((w) => w.id === "mistport")?.editable, start.worlds.find((w) => w.id === "glass-lake")?.editable], [true, undefined, true]);
  assert.equal((await web.post("/worlds/author/revise", { slug: "mistport", request: "edit" }, auth)).status, 403);

  // Book upload parsing: rejects CSRF-simple text/plain, auto-detects language, inherits book.language when omitted, and edits 24-ch Chinese worlds cleanly (>100KB payload).
  const zh24 = Buffer.from(Array.from({ length: 24 }, (_, i) => `# \u7b2c${i + 1}\u7ae0 \u96fe\u6e2f\n${"\u949f\u58f0\u5728\u6d77\u96fe\u4e2d\u54cd\u8d77\u3002".repeat(160)}`).join("\n\n"));
  const badMime = await fetch(`${web.base}/worlds/author/parse-book?name=fog.md`, { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: zh24 });
  assert.equal(badMime.status, 400);
  const parsedRes = await fetch(`${web.base}/worlds/author/parse-book?name=fog.md&language=en`, { method: "POST", headers: { ...auth, "content-type": "application/octet-stream" }, body: zh24 });
  assert.equal(parsedRes.status, 200);
  const parsedBook = (await parsedRes.json() as { ok: true; book: ReturnType<typeof parseBook> }).book;
  assert.equal(parsedBook.language, "zh");
  const fromBook = await web.post("/worlds/author/create?language=en", { book: parsedBook, slug: "fog-book", gameplay: "chronicle" }, auth);
  assert.equal(fromBook.status === 200 && fromBook.body.id === "fog-book", true);
  assert.deepEqual(Object.keys(readWorldPackData(packsDir, "fog-book").manifest.title), ["zh"]);
  const edFog = (await web.get("/worlds/editor/fog-book?language=zh", auth)).body as { version: string; language: string; title: string; summary: string; main: string; plugins: string[]; settings: Record<string, Record<string, unknown>> };
  const edPayload = { version: edFog.version, language: edFog.language, title: "\u96fe\u6e2f\u65b0\u540d", summary: edFog.summary, main: edFog.main, plugins: edFog.plugins, settings: edFog.settings };
  assert.ok(Buffer.byteLength(JSON.stringify(edPayload), "utf8") > 100_000);
  assert.equal((await web.post("/worlds/editor/fog-book/check?language=zh", edPayload, auth)).status, 200);
  assert.equal((await web.post("/worlds/editor/fog-book/save?language=zh", edPayload, auth)).status, 200);
  const studioFromBook = await web.post("/studio?language=en", { kind: "world", mode: "blank", book: parsedBook, prompt: "G".repeat(5000), gameplay: "chronicle", slug: "fog-studio" }, auth);
  assert.equal(studioFromBook.status, 201);
  await web.post(`/studio/${encodeURIComponent(studioFromBook.body.id as string)}/remove`, null, auth);

  const cRes = await web.post("/worlds/author/create?language=en", { prompt: "Clockwork train", slug: "red-sand", language: "en", gameplay: "chronicle" }, auth);
  assert.equal(cRes.status === 200 && cRes.body.id === "red-sand" && cRes.body.worlds.find((w: { id: string }) => w.id === "red-sand")?.editable === true, true);
  assert.equal((await web.post("/worlds/author/revise?language=en", { slug: "red-sand", request: "Add navigator" }, auth)).status, 200);
  assert.equal((await web.post("/worlds/author/translate?language=zh", { slug: "red-sand", targetLanguage: "zh" }, auth)).status, 200);
  assert.equal((await web.post("/games", { world: "red-sand", language: "zh" }, auth)).status, 200);

  const visitors = await createPublicVisitors({});
  clean.add(() => visitors.disposeAll());
  const pub = await startWeb(clean, { public: visitors });
  assert.deepEqual([
    (await pub.get<Start>("/start?language=en")).body.canAuthorWorlds,
    (await pub.post("/worlds/author/create", { prompt: "x" })).status,
    (await fetch(`${pub.base}/worlds/author/parse-book?name=a.md`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: "# A\nHi" })).status,
    (await pub.post("/studio", { mode: "blank" })).status,
  ], [undefined, 403, 403, 403]);

  // 3. Isolated Pack Studio kernel: 5-tool Agent, live preview + relations graph, code-write refusal, undo, built-in clone asset rewrite, playtest, and explicit host Save.
  const studioPacks = join(dir, "studio-packs");
  await mkdir(studioPacks, { recursive: true });
  const studioModel = mockModel([
    [{ name: "read_guide", input: { topic: "world.skill" } }, { name: "inspect_schema", input: { id: "official.relations" } }, { name: "list_files", input: {} }],
    [{
      name: "edit_files",
      input: {
        changes: [
          { path: "evil.ts", content: "export default 1;" },
        ],
      },
    }],
    [{
      name: "edit_files",
      input: {
        changes: [
          {
            path: "world.json",
            content: JSON.stringify({
              title: { en: "Harbor Spy" },
              summary: { en: "Espionage along misty docks." },
              main: "official.narrator",
              plugins: ["official.narrator", "official.relations", "official.sheet", "official.guide"],
              settings: {
                "official.narrator": { world: { file: { en: "world.en.md" } } },
                "official.relations": {
                  entities: [{ id: "lin", name: "Agent Lin", kind: "person" }, { id: "bureau", name: "Port Bureau", kind: "faction" }],
                  relations: [{ from: "lin", to: "bureau", label: "Handler", attitude: "ally", mutual: true }],
                },
                "official.sheet": { values: [{ id: "cover", name: "Cover", rule: "Drops when spotted.", start: 10, min: 0, max: 10 }] },
              },
            }, null, 2),
          },
          { path: "world.en.md", content: "# Harbor Spy\n\nRain rattles the dispatch room.\n" },
        ],
        nextIdeas: ["Add a rival syndicate faction"],
      },
    }],
    [],
  ], 'Updated Harbor Spy.\n<\uFF5CDSML\uFF5Ccalls><\uFF5CDSML\uFF5Cinvoke name="read_file">{}</\uFF5CDSML\uFF5Cinvoke></\uFF5CDSML\uFF5Ccalls>');
  const mgr = await createStudioManager({ packsDir: studioPacks, gamesPath: join(dir, "studio-anchor.db"), modelPlugin: studioModel });
  clean.add(() => mgr.close());
  const blank = await mgr.createSession({ mode: "blank", slug: "harbor-spy", language: "en" });
  const sGame = await mgr.openSession(blank.id);
  await sGame.resume();
  const previews: string[] = [];
  const unsub = sGame.subscribe((ev) => { if (ev.type === "preview") previews.push(ev.text); });
  assert.equal(existsSync(join(studioPacks, "harbor-spy")), false, "Studio draft must NOT write to packs/ before explicit Save");
  assert.equal((await sGame.call("main@1/respond", { text: "Add Port Bureau and Cover meter" })).ok, true);
  unsub();
  assert.ok(previews.length >= 3 && previews.every((p) => p.startsWith("- ") && p.endsWith("\n")), "Studio tool previews must emit newline-separated bullets");
  const lastShows = sGame.steps().at(-1)!.shows.map((sh) => sGame.render(sh, "en"));
  const replyText = lastShows.find((b): b is { type: "text"; text: string } => b.type === "text")?.text ?? "";
  assert.equal(replyText, "Updated Harbor Spy.", "Raw DSML tool markup must be stripped cleanly from final Studio reply");
  assert.ok(lastShows.some((b) => b.type === "card" && b.title === "Tool activity"), "Tool activity summary card must be emitted");
  const relRes = await sGame.call("relations@1/list", null);
  assert.equal(relRes.ok, true);
  assert.equal((relRes.ok ? (relRes.value as { nodes: unknown[] }).nodes.length : 0), 2);
  const prevRes = await sGame.call("studio@1/preview", null);
  const prevVal = prevRes.ok ? (prevRes.value as { status: { plugin: string }[]; panel: { plugin: string; block: { title?: string; text?: string; rows?: { name: string; value: string }[] } }[] }) : undefined;
  assert.ok(prevVal);
  assert.ok(prevVal.status.some((s) => s.plugin === "official.sheet"), "Live sheet status meters must surface in Studio preview");
  for (const pid of ["official.studio", "official.narrator", "official.relations", "official.sheet"]) {
    assert.ok(prevVal.panel.some((p) => p.plugin === pid), `Expected Studio preview panel for ${pid}`);
  }
  assert.ok(prevVal.panel.some((p) => p.plugin === "official.studio" && p.block.title === "Draft files" && p.block.rows?.some((r) => r.name === "world.en.md")));
  assert.ok(prevVal.panel.some((p) => p.plugin === "official.narrator" && /Rain rattles the dispatch room/.test(p.block.text ?? "")));
  const ptRes = await sGame.call("studio@1/playtest", {});
  assert.equal(ptRes.ok && (ptRes.value as { ok: boolean }).ok, true);
  assert.equal(existsSync(join(studioPacks, "harbor-spy")), false, "Playtest must not write to packs/");
  const saved = await mgr.saveSession(blank.id);
  assert.equal(saved.id, "harbor-spy");
  assert.equal(existsSync(join(studioPacks, "harbor-spy", "world.json")), true);
  assert.equal(existsSync(join(studioPacks, "harbor-spy", "evil.ts")), false);
  // Undo rolls back draft state cleanly without mutating the already-saved pack on disk.
  assert.equal((await sGame.call("kernel@1/undo", null)).ok, true);
  assert.equal((await sGame.call("kernel@1/undo", null)).ok, true);
  assert.equal(existsSync(join(studioPacks, "harbor-spy", "world.json")), true);

  // Clone built-in mistport: rewrites in-pack asset refs to new slug, exposes full plugin inspector tabs (incl. character/lore/scene/plot/music/checks/journal), & copies static binary assets cleanly on Save.
  const cloned = await mgr.createSession({ mode: "clone", sourceSlug: "mistport", slug: "mistport-remix", language: "en" });
  const cloneGame = await mgr.openSession(cloned.id);
  const clonePrev = await cloneGame.call("studio@1/preview", null);
  assert.ok(clonePrev.ok);
  const clonePanels = (clonePrev.value as { panel: { plugin: string; block: { title?: string; rows?: { name: string; value: string }[] } }[] }).panel;
  for (const pid of ["official.studio", "official.narrator", "official.character", "official.sheet", "official.lore", "official.relations", "official.scene", "official.plot", "official.journal", "official.music", "official.checks"]) {
    assert.ok(clonePanels.some((p) => p.plugin === pid), `Mistport Studio preview must expose tab for ${pid}`);
  }
  const savedClone = await mgr.saveSession(cloned.id);
  assert.equal(savedClone.id, "mistport-remix");
  const cloneWorld = await readFile(join(studioPacks, "mistport-remix", "world.json"), "utf8");
  assert.match(cloneWorld, /mistport-remix\/harbor-fog\.ogg/);
  assert.equal(existsSync(join(studioPacks, "mistport-remix", "harbor-fog.ogg")), true);
  assert.deepEqual((await checkPack(findPacks({ packs: studioPacks }), join(studioPacks, "mistport-remix"))).problems, []);

  // Web /studio endpoints honor auth and save cleanly to packsDir.
  const wCreate = await web.post("/studio?language=en", { mode: "blank", slug: "web-studio-demo", language: "en" }, auth);
  assert.equal(wCreate.status, 201);
  const wCall = await web.post(`/studio/${encodeURIComponent(wCreate.body.id)}/call`, { name: "main@1/respond", input: { text: "Add harbor fog note" }, request: "st-1" }, auth);
  assert.equal(wCall.status === 200 && wCall.body.ok === true, true);
  const wSave = await web.post(`/studio/${encodeURIComponent(wCreate.body.id)}/save?language=en`, {}, auth);
  assert.equal(wSave.status === 200 && wSave.body.id === "web-studio-demo", true);
  assert.equal((await web.post(`/studio/${encodeURIComponent(wCreate.body.id)}/remove`, null, auth)).status, 200);
  assert.equal((await web.post("/worlds/mistport/remove?language=en", null, auth)).status, 403);
  const wDel = await web.post("/worlds/web-studio-demo/remove?language=en", null, auth);
  assert.equal(wDel.status === 200 && wDel.body.ok === true && wDel.body.id === "web-studio-demo", true);
  assert.equal(wDel.body.worlds.some((w: { id: string }) => w.id === "web-studio-demo"), false);

  // 4. Stage 2 — Theme Studio: escape-defeating CSS validator, sandboxed preview route CSP/Safe Mode, clone & Save.
  for (const badCss of [
    "body { color: red !important; }",
    "body { color: red !\\69 mportant; }",
    "body { color: red !/*hide*/important; }",
    "@import 'https://evil.test/x.css';",
    "@\\69 mport url(x.css);",
    "body { background: url(https://evil.test/x.png); }",
    'body { background: url("\\68 ttps://evil.test/x.png"); }',
    "body { background: url(data:image/svg+xml,<svg/>); }",
    "body { background: url(//evil.test/x.png); }",
    'body { background: image-set("https://evil.test/x.png" 1x); }',
    "body { width: expr\\65 ssion(1); }",
    "body { -moz-binding: none; }",
    "body { content: '</style><script>alert(1)</script>'; }",
    "body { color: red; /* unclosed",
    "body { background: url('missing.webp'); }",
    "body { color: red; }\\",
    "body { \\\n color: red; }",
  ]) {
    assert.ok(validateThemeCss(badCss, new Set(["bg.webp"])).length > 0, `CSS validator must reject: ${badCss}`);
  }
  assert.deepEqual(validateThemeCss(':root { --accent: #5ab4f5; } body { background: url("bg.webp"); }', new Set(["bg.webp"])), []);

  const tCreate = await web.post("/studio?language=en", { kind: "theme", mode: "clone", sourceSlug: "breeze-stage", slug: "harbor-ink", language: "en" }, auth);
  assert.equal(tCreate.status, 201);
  const tPreview = await fetch(`${web.base}/studio/${encodeURIComponent(tCreate.body.id)}/theme-preview?language=zh&mode=light&s=${encodeURIComponent(JSON.stringify({ glassBlur: 10 }))}`, { headers: auth });
  assert.equal(tPreview.status, 200);
  const tCsp = tPreview.headers.get("content-security-policy") ?? "";
  assert.match(tCsp, /default-src 'none'/);
  assert.match(tCsp, /style-src 'nonce-[A-Za-z0-9_-]+'/);
  assert.match(tCsp, /frame-ancestors 'self'/);
  const tHtml = await tPreview.text();
  assert.match(tHtml, /lang="zh"/);
  assert.match(tHtml, /data-mode="light"/);
  assert.doesNotMatch(tHtml, /<script/i);
  assert.ok(tHtml.indexOf("--theme-blur: 10px;") > tHtml.indexOf("--theme-blur: 18px;"), "themeSettings cssVar override style must appear after draft theme.css");
  const tSafe = await fetch(`${web.base}/studio/${encodeURIComponent(tCreate.body.id)}/theme-preview?safe=1`, { headers: auth });
  const tSafeHtml = await tSafe.text();
  assert.match(tSafeHtml, /data-safe-mode="1"/);
  assert.doesNotMatch(tSafeHtml, /--theme-blur: 18px;/);
  const tSave = await web.post(`/studio/${encodeURIComponent(tCreate.body.id)}/save?language=en`, {}, auth);
  assert.equal(tSave.status === 200 && tSave.body.id === "harbor-ink" && tSave.body.kind === "theme", true);
  assert.equal(existsSync(join(packsDir, "harbor-ink", "theme.css")), true);
  // Consecutive blank creations reserve distinct slugs across unsaved drafts; Studio /call supports >100 KB edits with bounded 413 limit.
  const b1 = await web.post("/studio?language=en", { kind: "theme", mode: "blank", language: "en" }, auth);
  const b2 = await web.post("/studio?language=en", { kind: "theme", mode: "blank", language: "en" }, auth);
  assert.notEqual(b1.body.slug, b2.body.slug, "consecutive unsaved blank drafts must allocate distinct target slugs");
  const bigCss = `:root { --accent: #ffffff; }\n/* ${"a".repeat(120_000)} */\n`;
  const bigPatch = await web.post(`/studio/${encodeURIComponent(b1.body.id)}/call`, { name: "studio@1/patchFiles", input: { changes: [{ path: "theme.css", content: bigCss }] }, request: "big-1" }, auth);
  assert.equal(bigPatch.status, 200);
  const hugePatch = await web.post(`/studio/${encodeURIComponent(b1.body.id)}/call`, { name: "studio@1/patchFiles", input: { changes: [{ path: "theme.css", content: "x".repeat(1_600_000) }] }, request: "big-2" }, auth);
  assert.equal(hugePatch.status, 413);
  assert.equal((await web.post("/studio/..%2Foutside/remove", null, auth)).status, 404);
  assert.equal((await web.post("/studio/nonexistent-draft/remove", null, auth)).status, 404);
  let renameCount = 0;
  let backupErr = "";
  try {
    stageThemeDraft(
      packsDir,
      "harbor-ink",
      join(packsDir, "harbor-ink"),
      new Map([["theme.json", await readFile(join(packsDir, "harbor-ink", "theme.json"), "utf8")], ["theme.css", ":root { --accent: #ffffff; }\n"]]),
      new Set(),
      {
        mode: "update",
        gamesFile: gamesDb,
        expectedVersion: packFolderVersion(packsDir, "harbor-ink"),
        hooks: { rename: (a, b) => { if (++renameCount >= 2) throw new Error("disk full"); renameSync(a, b); } },
      },
    ).commit();
  } catch (err) { backupErr = err instanceof Error ? err.message : String(err); }
  const backupMatch = /preserved at (.+)$/.exec(backupErr);
  assert.ok(backupMatch && existsSync(backupMatch[1]!), "double-rename failure must preserve .prev backup directory");
  renameSync(backupMatch![1]!, join(packsDir, "harbor-ink"));

  // 5. Stage 3 — Plugin Studio: static analyzer (zero auto-exec), digest-bound QuickJS dry-run, Save without trusted.json.
  assert.ok(validatePluginDraftStatic(new Map([
    ["plugin.json", JSON.stringify({ id: "custom.bad", uses: [], title: { en: "Bad" }, summary: { en: "Bad" } })],
    ["index.ts", 'import fs from "node:fs"; export default {};'],
  ])).problems.some((p) => /not allowed in QuickJS/.test(p)));
  assert.ok(validatePluginDraftStatic(new Map([
    ["plugin.json", JSON.stringify({ id: "official.fake", uses: [], title: { en: "Fake" }, summary: { en: "Fake" } })],
    ["index.ts", "export default {};"],
  ])).problems.some((p) => /official\./.test(p)));
  assert.ok(validatePluginDraftStatic(new Map([
    ["plugin.json", JSON.stringify({ id: "custom.nodedef", uses: [], title: { en: "NoDef" }, summary: { en: "NoDef" } })],
    ["index.ts", "// export default {}\nexport const x = 1;"],
  ])).problems.some((p) => /default export/.test(p)));

  const pCreate = await web.post("/studio?language=en", { kind: "plugin", mode: "blank", slug: "studio-counter", language: "en" }, auth);
  assert.equal(pCreate.status, 201);
  const pStatus = await web.post(`/studio/${encodeURIComponent(pCreate.body.id)}/call`, { name: "studio@1/status", input: null, request: "ps-1" }, auth);
  assert.equal(pStatus.status === 200 && pStatus.body.ok === true, true);
  const pDigest = pStatus.body.value.digest as string;
  assert.match(pDigest, /^[a-f0-9]{64}$/);
  // Wrong digest is strictly rejected (TOCTOU guard).
  const badDry = await web.post(`/studio/${encodeURIComponent(pCreate.body.id)}/call`, { name: "studio@1/dryRun", input: { confirmDigest: "0".repeat(64) }, request: "ps-2" }, auth);
  assert.equal(badDry.body.ok, false);
  // Confirmed digest runs cleanly in isolated QuickJS without touching trusted.json.
  const okDry = await web.post(`/studio/${encodeURIComponent(pCreate.body.id)}/call`, { name: "studio@1/dryRun", input: { confirmDigest: pDigest }, request: "ps-3" }, auth);
  assert.equal(okDry.status === 200 && okDry.body.ok === true && okDry.body.value.ok === true, true);
  assert.equal(existsSync(join(dir, "trusted.json")), false, "Dry-run must NEVER write trusted.json");
  // Save writes packs/studio-counter/ WITHOUT granting execution consent, and Permissions shows matching digest as untrusted.
  const pSave = await web.post(`/studio/${encodeURIComponent(pCreate.body.id)}/save?language=en`, {}, auth);
  assert.equal(pSave.status === 200 && pSave.body.id === "studio-counter" && pSave.body.needsConsent === true, true);
  assert.equal(existsSync(join(dir, "trusted.json")), false, "Plugin Save must NEVER auto-grant consent in trusted.json");
  assert.equal(snapshot(join(packsDir, "studio-counter")).digest, pDigest, "Studio static digest must match disk snapshot() bit-for-bit");
  // Lossless editability guard: adding an unbacked file (e.g. README.md) disqualifies Studio editing so files can never be silently dropped.
  assert.equal(isEditablePluginPack(join(packsDir, "studio-counter"), packsDir), true);
  await writeFile(join(packsDir, "studio-counter", "README.md"), "extra doc");
  assert.equal(isEditablePluginPack(join(packsDir, "studio-counter"), packsDir), false);
  await rm(join(packsDir, "studio-counter", "README.md"));
  const permsAfter = await web.get("/permissions?language=en", auth);
  const permEntry = (permsAfter.body.permissions as { id: string; status: string; digest?: string; editable?: boolean }[]).find((p) => p.id === "custom.studio-counter");
  assert.equal(permEntry?.status, "untrusted");
  assert.equal(permEntry?.digest, pDigest);
  assert.equal(permEntry?.editable, true);
});

test("Studio save separates disk commit from runtime reload: reload failure preserves session version, allows reload retry, and avoids false conflicts", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-studio-reload-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db"), modelsPath = join(dir, "none.json");
  await mkdir(packsDir, { recursive: true });

  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: modelsPath });
  clean.add(() => prog.close());
  let failReloadOnce = true;
  let failMetaWrite = false;
  const web = await startWeb(clean, {
    ...prog,
    studioWriteMeta: (target: string, content: string) => {
      if (failMetaWrite) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      writeFileSync(target, content);
    },
    reload: async () => {
      if (failReloadOnce) {
        failReloadOnce = false;
        throw new Error("simulated reload failure");
      }
      return prog.reload();
    },
  });

  // 1. Create-mode save where runtime reload throws: disk commit succeeds, HTTP 200 reports reloadFailed, and retry /studio/:id/reload recovers.
  const created = await web.post("/studio?language=en", { mode: "blank", slug: "reload-world", language: "en" });
  assert.equal(created.status, 201);
  const sid = encodeURIComponent(created.body.id as string);
  const firstSave = await web.post(`/studio/${sid}/save?language=en`, {});
  assert.equal(firstSave.status, 200);
  assert.equal(firstSave.body.ok, true);
  assert.equal(firstSave.body.id, "reload-world");
  assert.equal(firstSave.body.reloadFailed, true);
  assert.match(String(firstSave.body.reloadError ?? ""), /simulated reload failure/);
  assert.equal(existsSync(join(packsDir, "reload-world", "world.json")), true, "Disk commit must remain intact when runtime reload fails");

  const retriedReload = await web.post(`/studio/${sid}/reload?language=en`, null);
  assert.equal(retriedReload.status, 200);
  assert.equal(retriedReload.body.ok, true);
  assert.ok(retriedReload.body.worlds.some((w: { id: string }) => w.id === "reload-world"));

  // 2. Subsequent edit + save after create-reload failure must transition cleanly to update mode without "already exists" or version conflict.
  const edit1 = await web.post(`/studio/${sid}/call`, { name: "main@1/respond", input: { text: "Add coastal fog" }, request: "rw-1" });
  assert.equal(edit1.status === 200 && edit1.body.ok === true, true);
  failReloadOnce = true;
  const secondSave = await web.post(`/studio/${sid}/save?language=en`, {});
  assert.equal(secondSave.status, 200);
  assert.equal(secondSave.body.ok, true);
  assert.equal(secondSave.body.reloadFailed, true);
  assert.match(await readFile(join(packsDir, "reload-world", "world.en.md"), "utf8"), /Add coastal fog/);

  // 3. Third save (reload succeeds) still matches lock-captured version cleanly.
  const edit2 = await web.post(`/studio/${sid}/call`, { name: "main@1/respond", input: { text: "Add harbor bell" }, request: "rw-2" });
  assert.equal(edit2.status === 200 && edit2.body.ok === true, true);
  const thirdSave = await web.post(`/studio/${sid}/save?language=en`, {});
  assert.equal(thirdSave.status, 200);
  assert.equal(thirdSave.body.ok, true);
  assert.equal(thirdSave.body.reloadFailed, undefined);
  assert.match(await readFile(join(packsDir, "reload-world", "world.en.md"), "utf8"), /Add harbor bell/);

  // 4. External disk edit after save is still caught as 409 conflict (optimistic concurrency intact).
  await writeFile(join(packsDir, "reload-world", "world.en.md"), "# External Edit\n");
  const conflictSave = await web.post(`/studio/${sid}/save?language=en`, {});
  assert.equal(conflictSave.status, 409);

  // 5. World editor save and world remove also report reloadFailed (HTTP 200) instead of false failure after disk commit.
  const edRes = await web.get("/worlds/editor/reload-world?language=en");
  assert.equal(edRes.status, 200);
  const ed = edRes.body as { version: string; language: string; title: string; summary: string; main: string; plugins: string[]; settings: Record<string, Record<string, unknown>> };
  failReloadOnce = true;
  const edSave = await web.post("/worlds/editor/reload-world/save?language=en", {
    version: ed.version, language: ed.language, title: "Edited Reload World", summary: ed.summary,
    main: ed.main, plugins: ed.plugins, settings: ed.settings,
  });
  assert.equal(edSave.status, 200);
  assert.equal(edSave.body.ok, true);
  assert.equal(edSave.body.reloadFailed, true);
  assert.match(await readFile(join(packsDir, "reload-world", "world.json"), "utf8"), /Edited Reload World/);

  failReloadOnce = true;
  const delRes = await web.post("/worlds/reload-world/remove?language=en", null);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.ok, true);
  assert.equal(delRes.body.reloadFailed, true);
  assert.equal(existsSync(join(packsDir, "reload-world")), false);

  // 6. Cross-platform post-commit Studio metadata write failure: disk commit succeeds, /reload fails until meta write recovers, then update + 409 conflict both work cleanly.
  const created2 = await web.post("/studio?language=en", { kind: "theme", mode: "blank", slug: "meta-fail-theme", language: "en" });
  assert.equal(created2.status, 201);
  const sid2 = created2.body.id as string;
  const sid2Enc = encodeURIComponent(sid2);
  failMetaWrite = true;
  const metaFailSave = await web.post(`/studio/${sid2Enc}/save?language=en`, {});
  assert.equal(metaFailSave.status, 200);
  assert.equal(metaFailSave.body.ok, true);
  assert.equal(metaFailSave.body.reloadFailed, true);
  assert.match(String(metaFailSave.body.reloadError ?? ""), /ENOSPC/);
  assert.equal(existsSync(join(packsDir, "meta-fail-theme", "theme.json")), true);

  // While meta write still fails with a native FS error, /studio/:id/reload maps it to unavailable rather than internal or ok.
  const failedRetry = await web.post(`/studio/${sid2Enc}/reload?language=en`, null);
  assert.equal(failedRetry.status >= 500 && failedRetry.body.ok === false && failedRetry.body.error?.code === "unavailable", true);
  assert.match(String(failedRetry.body.error?.message ?? ""), /ENOSPC/);

  // Once meta write recovers, /studio/:id/reload flushes meta.json + reloads runtime; follow-up edit+save succeeds and external edit triggers 409.
  failMetaWrite = false;
  const okRetry = await web.post(`/studio/${sid2Enc}/reload?language=en`, null);
  assert.equal(okRetry.status, 200);
  assert.equal(okRetry.body.ok, true);
  const metaDisk = JSON.parse(await readFile(join(dir, "studio", sid2, "meta.json"), "utf8")) as { targetMode: string; expectedVersion?: string };
  assert.equal(metaDisk.targetMode, "update");
  assert.equal(metaDisk.expectedVersion, packFolderVersion(packsDir, "meta-fail-theme"));

  const themeEdit = await web.post(`/studio/${sid2Enc}/call`, { name: "main@1/respond", input: { text: "Refine spacing" }, request: "mf-1" });
  assert.equal(themeEdit.status === 200 && themeEdit.body.ok === true, true);
  const followSave = await web.post(`/studio/${sid2Enc}/save?language=en`, {});
  assert.equal(followSave.status, 200);
  assert.equal(followSave.body.ok, true);
  assert.equal(followSave.body.reloadFailed, undefined);

  await writeFile(join(packsDir, "meta-fail-theme", "theme.css"), "/* external edit */\n");
  const extConflict = await web.post(`/studio/${sid2Enc}/save?language=en`, {});
  assert.equal(extConflict.status, 409);

  // 7. commitEditablePackDir computes version strictly before rename and ignores post-commit temp cleanup EBUSY errors.
  const tmpStageRoot = join(dir, ".stage-order-check"), stagedPack = join(tmpStageRoot, "order-pack");
  await mkdir(stagedPack, { recursive: true });
  await writeFile(join(stagedPack, "theme.json"), JSON.stringify({ title: { en: "Order" } }));
  let renamed = false, cleanupTried = false;
  const orderCommitted = commitEditablePackDir({
    root: packsDir, slug: "order-pack", staged: stagedPack, tmpRoot: tmpStageRoot,
    mode: "create", title: { en: "Order" }, gamesFile: gamesDb,
    checkEditable: () => true,
    versionOf: (rootDir, s) => {
      assert.equal(renamed, false, "versionOf must run before directory rename");
      return packFolderVersion(rootDir, s);
    },
    hooks: {
      rename: (from, to) => { renamed = true; renameSync(from, to); },
      removeDir: () => { cleanupTried = true; throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }); },
    },
  });
  assert.equal(renamed && cleanupTried, true);
  assert.equal(orderCommitted.version, packFolderVersion(packsDir, "order-pack"));
  await rm(tmpStageRoot, { recursive: true, force: true });
});

test("Studio SSE follow() keeps views, preview, and seen snapshot-consistent across concurrent commits and expired previews", async (t) => {
  const studioTexts = { "official.studio": readTexts(join(import.meta.dirname, "../plugins/studio/texts")) };
  let previewStarted = Promise.withResolvers<void>();
  let releasePreview = Promise.withResolvers<void>();
  let previewCalls = 0;
  const editing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let failPreview = false;
  let threePatchCalls = 0;
  const host: StudioHost = {
    guideCatalog: () => "",
    readGuide: () => "",
    inspectSchema: async () => ({}),
    listFiles: (_meta, patches) => [{ path: "world.json", kind: "text", bytes: 10 }, { path: "world.en.md", kind: "text", bytes: 10 + patches.length }],
    readFile: () => "1: # Harbor\n",
    readFileRaw: () => "# Harbor\n",
    hasBook: () => false,
    readBook: () => null,
    availableThemes: () => [],
    validateEdit: () => null,
    checkDraft: async () => ({ ok: true, problems: [] }),
    async previewDraft(_meta, patches) {
      if (++previewCalls === 2) {
        previewStarted.resolve();
        await releasePreview.promise;
      }
      if (failPreview && patches.length >= 3 && ++threePatchCalls === 2) throw fail("unavailable", "preview renderer down");
      return {
        status: [],
        panel: [{ plugin: "official.narrator", block: { type: "card", title: "Preview", text: `PREVIEW_PATCHES_${patches.length}`, rows: [] } }],
        relations: { nodes: [], edges: [] },
        problems: [],
        plugins: ["official.narrator"],
        fileCount: 2 + patches.length,
      };
    },
    playtestDraft: async () => ({ ok: true, opening: "Ok", problems: [] }),
    dryRunDraft: async () => ({ ok: true, digest: "0".repeat(64), uses: [], summary: "Ok", problems: [] }),
  };

  const author = modelDemo();
  const kernel = createKernel({ plugins: [storageMemory(), author, studioPlugin(host)], texts: studioTexts });
  const game = await kernel.create({
    id: "studio-sse-consistency",
    main: "official.studio",
    plugins: ["official.studio"],
    language: "en",
    settings: { "official.studio": { kind: "world", slug: "sse-world", language: "en", sessionId: "studio-sse-consistency" } },
  });
  await game.resume();
  assert.equal(game.steps().at(-1)!.seq, 1);

  const viewsEvents: Extract<ScreenEvent, { type: "views" }>[] = [];
  const failedEvents: Extract<ScreenEvent, { type: "failed" }>[] = [];
  const gotLatest = Promise.withResolvers<void>();
  const gotNonExpiredFail = Promise.withResolvers<void>();
  const emitter = new EventEmitter();
  const fakeRes = Object.assign(emitter, {
    writableEnded: false,
    writeHead() { return this; },
    write(chunk: string) {
      for (const line of String(chunk).split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const ev = JSON.parse(line.slice(6)) as ScreenEvent;
        if (ev.type === "views") {
          viewsEvents.push(ev);
          if (ev.seen === 3) gotLatest.resolve();
        } else if (ev.type === "failed") {
          failedEvents.push(ev);
          if (ev.error.message.includes("preview renderer down")) gotNonExpiredFail.resolve();
        }
      }
      return true;
    },
  }) as unknown as ServerResponse;

  follow(game, "en", fakeRes, findPacks(), true);
  try {
    // Wait until sendViews() finished game.views() for seq=1 and is suspended inside studio@1/preview.
    await previewStarted.promise;
    // Commit two new Studio turns while seq=1 preview is still in flight -> seq advances 1 -> 2 -> 3.
    assert.equal((await game.call("main@1/respond", { text: "Edit one" })).ok, true);
    assert.equal((await game.call("main@1/respond", { text: "Edit two" })).ok, true);
    assert.equal(game.steps().at(-1)!.seq, 3);
    // Release stale seq=1 preview (kernel returns expired); sendViews() must discard it and immediately re-fetch seq=3.
    releasePreview.resolve();
    await gotLatest.promise;

    assert.ok(viewsEvents.length >= 1);
    for (const ev of viewsEvents) {
      const studioCard = ev.panel.find((p) => p.plugin === "official.studio" && p.block.type === "card");
      const filesRow = studioCard?.block.type === "card" ? studioCard.block.rows.find((r) => r.name === "Files")?.value : undefined;
      const previewCard = ev.panel.find((p) => p.plugin === "official.narrator" && p.block.type === "card");
      const previewText = previewCard?.block.type === "card" ? previewCard.block.text : undefined;
      assert.equal(filesRow, String(ev.seen + 1), `Studio view card must match seen=${ev.seen}`);
      assert.equal(previewText, `PREVIEW_PATCHES_${ev.seen - 1}`, `Preview card must match seen=${ev.seen} and never be dropped on expired`);
    }
    assert.equal(viewsEvents.at(-1)!.seen, 3);

    // Non-expired preview error on seq=4 must still publish base views (updating seen=4) and then emit failed.
    failPreview = true;
    assert.equal((await game.call("main@1/respond", { text: "Edit three" })).ok, true);
    await gotNonExpiredFail.promise;
    assert.equal(viewsEvents.at(-1)!.seen, 4);
    assert.equal(failedEvents.at(-1)!.error.code, "unavailable");

    // A joining page's slow panel preview must not unlock input during another page's edit.
    previewStarted = Promise.withResolvers();
    releasePreview = Promise.withResolvers();
    previewCalls = 0;
    follow(game, "en", fakeRes, findPacks(), true);
    await previewStarted.promise;
    const before = viewsEvents.length;
    t.mock.method(author.provides.get(model.name)!.methods, "text", async () => {
      editing.resolve();
      await finish.promise;
      return { model: "test", text: "Done.", toolCalls: [], usage: { input: 1, cached: 0, output: 1 } };
    });
    const pending = game.call("main@1/respond", { text: "Inspect" });
    await editing.promise;
    releasePreview.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(viewsEvents.length, before);
    finish.resolve();
    assert.ok((await pending).ok);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(viewsEvents.slice(before).map((e) => e.seen), [5, 5]);
  } finally {
    finish.resolve();
    (fakeRes as unknown as { writableEnded: boolean }).writableEnded = true;
    emitter.emit("close");
  }
});

test("Studio cross-turn messages preserve byte-identical prompt prefix and externalize system prompt to texts/", async () => {
  const studioTexts = { "official.studio": readTexts(join(import.meta.dirname, "../plugins/studio/texts")) };
  const recorded: { role: string; text: string }[][] = [];
  let turn = 0;
  const probeModel = definePlugin({ id: "test.studio-prefix-model", scope: "host" }).provide(model, {
    async text({ messages }) {
      recorded.push(structuredClone(messages));
      return { model: "probe", text: `Reply ${++turn}`, toolCalls: [], usage: { input: 10, cached: 0, output: 10 } };
    },
  });
  const host: StudioHost = {
    guideCatalog: () => "- world.guide: World Guide",
    readGuide: () => "",
    inspectSchema: async () => ({}),
    listFiles: (_meta, patches) => [{ path: "world.json", kind: "text", bytes: 10 }, ...(patches.length ? [{ path: "notes.md", kind: "text" as const, bytes: 20 }] : [])],
    readFile: () => "1: # Harbor\n",
    readFileRaw: () => "# Harbor\n",
    hasBook: () => false,
    readBook: () => null,
    availableThemes: () => [],
    validateEdit: () => null,
    checkDraft: async () => ({ ok: true, problems: [] }),
    previewDraft: async () => ({ status: [], panel: [], relations: { nodes: [], edges: [] }, problems: [], plugins: [], fileCount: 1 }),
    playtestDraft: async () => ({ ok: true, opening: "Ok", problems: [] }),
    dryRunDraft: async () => ({ ok: true, digest: "0".repeat(64), uses: [], summary: "Ok", problems: [] }),
  };
  const kernel = createKernel({ plugins: [storageMemory(), probeModel, studioPlugin(host)], texts: studioTexts });
  const game = await kernel.create({
    id: "studio-prefix", main: "official.studio", plugins: ["official.studio"], language: "en",
    settings: { "official.studio": { kind: "world", slug: "prefix-world", language: "en", sessionId: "studio-prefix" } },
  });
  await game.resume();
  assert.equal((await game.call("main@1/respond", { text: "First request" })).ok, true);
  assert.equal((await game.call("main@1/respond", { text: "Second request" })).ok, true);
  assert.equal(recorded.length, 2);
  const [m1, m2] = recorded as [{ role: string; text: string }[], { role: string; text: string }[]];
  assert.match(m1[0]!.text, /prefix-world/);
  assert.match(m1[0]!.text, /world\.guide/);
  assert.match(m1[1]!.text, /^First request\n\n\[draft slug=prefix-world /);
  // Turn 2 prefix [system, user1, assistant1] must be byte-for-byte identical to Turn 1's sent prefix + reply.
  assert.deepEqual(m2.slice(0, 2), m1.slice(0, 2));
  assert.deepEqual(m2[2], { role: "assistant", text: "Reply 1" });
  assert.match(m2[3]!.text, /^Second request\n\n\[draft slug=prefix-world /);

  // Studio world inspector accurately counts array-based scene cast expressions.
  const lt = await loadWorld(findPacks().worlds.get("last-train")!.folder, "en");
  const panels = buildWorldInspectorPanels({
    manifest: { title: { en: "Last Train" }, main: lt.start.main, plugins: lt.start.plugins, settings: {} },
    settings: lt.start.settings as Record<string, Record<string, Json>>,
    lang: "en",
    existingPanelPlugins: new Set(),
    t: (key, vals) => (key === "preview_exprs" ? `${vals?.count} exprs` : key),
  });
  const castBlock = panels.find((p) => p.plugin === "official.scene" && (p.block as { title?: string }).title === "preview_scene_cast")?.block as { rows?: { value: string }[] } | undefined;
  assert.ok(castBlock?.rows?.some((r) => /[1-9]\d* exprs/.test(r.value)));
});
});
