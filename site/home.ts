import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeHtml } from "./markdown.ts";

export type Locale = "en" | "zh";

export const REPO_URL = "https://github.com/ackness/covel";
export const DEMO_URL = "https://demo.covel.cc/";
export const RELEASES_URL = `${REPO_URL}/releases`;
export const PLUGINS_DIR_URL = "https://github.com/covel-ai/covel-plugins";
export const WORLDS_DIR_URL = "https://github.com/covel-ai/covel-worlds";

type WorldManifest = {
  title?: Partial<Record<Locale, string>>;
  summary?: Partial<Record<Locale, string>>;
  cover?: string;
  theme?: string;
  plugins?: string[];
};

export type WorldCardData = {
  id: string;
  title: Record<Locale, string>;
  summary: Record<Locale, string>;
  themeName: Record<Locale, string>;
  genreTag: Record<Locale, string>;
  coverRel: string;
  hasCover: boolean;
};

const WORLD_META: {
  id: string;
  themeName: Record<Locale, string>;
  genreTag: Record<Locale, string>;
  fallbackTitle: Record<Locale, string>;
  fallbackSummary: Record<Locale, string>;
}[] = [
  {
    id: "mistport",
    themeName: { en: "Ink & Mist", zh: "水墨云雾" },
    genreTag: { en: "Harbor-noir mystery", zh: "港口迷雾探案" },
    fallbackTitle: { en: "Mistport: Quiet Fog", zh: "雾港：雾静之时" },
    fallbackSummary: {
      en: "A fogbound harbor mystery where every ebb tide reshapes ancient ruins, guild loyalties shift beneath the surface, and nothing stays sunk for long.",
      zh: "每次退潮都会重塑海底遗迹的浓雾港城，在潮汐时钟、暗流势力与失踪谜团中追查真相。",
    },
  },
  {
    id: "lantern-barrow",
    themeName: { en: "Lantern Chronicle", zh: "提灯纪事" },
    genreTag: { en: "Classic tabletop delve", zh: "暗黑地城跑团" },
    fallbackTitle: { en: "Lantern Barrow: Elegy of Greyreed", zh: "提灯冢：灰苇挽歌" },
    fallbackSummary: {
      en: "A dark-fantasy dungeon crawl above a quiet marsh village: build your character, light the dead corridor lamps, roll dice, and survive tactical encounters.",
      zh: "灰苇村山巅的古灯熄灭了三夜，完成购点建角、举起油灯推开青铜墓门，在掷骰与战术战斗中寻找守灯人。",
    },
  },
  {
    id: "last-train",
    themeName: { en: "Midnight Dossier", zh: "午夜档案" },
    genreTag: { en: "Urban survival thriller", zh: "现代灾变求生" },
    fallbackTitle: { en: "Last Train Under Calder", zh: "十一月的末班车" },
    fallbackSummary: {
      en: "A storm surge blacks out the city and traps the final subway car beneath the river. Track rising water, battery, and frightened passengers before time runs out.",
      zh: "风暴潮令全城停电，四号线末班车停在河底隧道正中，盯着上涨的积水与有限电量带领乘客脱困。",
    },
  },
  {
    id: "haruka-academy",
    themeName: { en: "Breeze Stage", zh: "海风舞台" },
    genreTag: { en: "Seaside visual novel", zh: "海边校园视觉小说" },
    fallbackTitle: { en: "Haruka Academy: Sea Breeze Festival", zh: "遥风学园：海风文化祭" },
    fallbackSummary: {
      en: "Two weeks before the coastal school festival, save your clubroom across sunlit classrooms, after-school errands, and twilight conversations along the seawall.",
      zh: "距离海风文化祭只剩两周，在海边教室、放学后的走廊传言与海堤黄昏之间为社团保住活动室。",
    },
  },
];

export function readSiteVersion(repoRoot: string): string {
  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) return "0.1.0";
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export function discoverWorlds(repoRoot: string): WorldCardData[] {
  return WORLD_META.map((meta) => {
    const manifestPath = join(repoRoot, "worlds", meta.id, "world.json");
    let manifest: WorldManifest | undefined;
    if (existsSync(manifestPath)) {
      try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as WorldManifest; } catch {}
    }
    const coverFile = manifest?.cover ?? "cover.webp";
    const coverRel = `worlds/${meta.id}/${coverFile}`;
    return {
      id: meta.id,
      title: {
        en: manifest?.title?.en || meta.fallbackTitle.en,
        zh: manifest?.title?.zh || meta.fallbackTitle.zh,
      },
      summary: {
        en: manifest?.summary?.en || meta.fallbackSummary.en,
        zh: manifest?.summary?.zh || meta.fallbackSummary.zh,
      },
      themeName: meta.themeName,
      genreTag: meta.genreTag,
      coverRel,
      hasCover: existsSync(join(repoRoot, coverRel)),
    };
  });
}

const RACK_PLUGINS = [
  "narrator", "narrator-dialogue", "bookkeeper", "character", "scene", "music",
  "sheet", "items", "checks", "combat-dnd", "plot", "time",
  "lore", "journal", "relations", "guide", "agent", "watch", "actors",
] as const;

type Visual = "stage" | "tabletop" | "story" | "survival";

const MODE_PLUGINS: Record<Visual, readonly string[]> = {
  stage: ["narrator-dialogue", "bookkeeper", "scene", "music", "sheet", "relations", "plot", "time", "lore", "journal"],
  tabletop: ["narrator", "bookkeeper", "character", "checks", "combat-dnd", "items", "sheet", "plot", "watch", "guide"],
  story: ["narrator", "bookkeeper", "lore", "journal", "relations", "plot", "time", "guide", "sheet"],
  survival: ["narrator", "bookkeeper", "checks", "sheet", "plot", "time", "agent", "watch", "actors"],
};

type HomeText = {
  metaTitle: string;
  metaDesc: string;
  skip: string;
  nav: { features: string; plugins: string; create: string; worlds: string; downloads: string; docs: string; switchLang: string; toLight: string; toDark: string; menu: string };
  hero: {
    badge: string; tagline: string; lead: string; trial: string; download: string; github: string; note: string;
    previewLabel: string; rackLabel: string; pause: string; play: string; modesLabel: string;
    modes: { visual: Visual; tab: string; word: string; title: string; pack: string; body: string }[];
  };
  pillars: {
    eyebrow: string; title: string; lead: string;
    leftTitle: string; leftBody: string; coreLabel: string; modules: string[]; leftNote: string;
    leftPoints: { t: string; b: string }[];
    rightTitle: string; rightBody: string; folderTitle: string; files: { path: string; label: string }[];
    rightPoints: { t: string; b: string }[];
    links: { label: string; slug: string }[];
  };
  workbench: {
    eyebrow: string; title: string; lead: string; topline: string; note: string;
    tabs: { id: string; label: string }[];
    dice: { kicker: string; title: string; body: string; foot: string; skill: string; rule: string; roll: string; again: string; critOk: string; ok: string; partial: string; fail: string; msgOk: string; msgPartial: string; msgFail: string };
    quest: { kicker: string; title: string; body: string; foot: string; steps: string[]; done: string; open: string; secretTitle: string; secretBody: string };
    graph: { kicker: string; title: string; body: string; foot: string; nodes: { id: string; label: string; kind: "person" | "faction"; x: number; y: number; note: string }[] };
    codex: { kicker: string; title: string; body: string; foot: string; filters: { id: string; label: string }[]; items: { cat: string; tag: string; title: string; body: string }[] };
  };
  creation: {
    eyebrow: string; title: string; lead: string;
    studioTitle: string; studioBody: string; studioLabel: string; promptLabel: string; prompt: string;
    steps: string[]; cliHint: string; studioLink: string;
    codeTitle: string; codeBody: string; skillCmd: string;
    cards: { tag: string; title: string; body: string; href: string }[];
    codeLink: string;
    docs: { slug: string; title: string; desc: string }[];
  };
  worlds: { eyebrow: string; title: string; lead: string; langLead: string; langSub: string };
  downloads: {
    eyebrow: string; title: string; lead: string; tryBrowser: string; allReleases: string;
    macTitle: string; macSub: string; macDmg: string; macDmgDesc: string; macZip: string; macZipDesc: string; macHelpTitle: string; macHelpBody: string;
    winTitle: string; winSub: string; winSetup: string; winSetupDesc: string; winZip: string; winZipDesc: string; winPort: string; winPortDesc: string; winHelpTitle: string; winHelpBody: string;
    recommended: string; checking: string;
    cfg: { downloadAction: string; notPublished: string; latestPrefix: string; pre01Notice: string; fallbackStatus: string; errorStatus: string };
  };
  footer: { license: string; docs: string; releases: string; source: string; plugins: string; worlds: string };
};

const TEXT: Record<Locale, HomeText> = {
  en: {
    metaTitle: "Covel · Everything is pluggable, every world is yours",
    metaDesc: "Open-source AI RPG studio and modular storytelling engine. Compose gameplay with plugins, ship settings as pure-data world packs, and style with dual-mode CSS themes.",
    skip: "Skip to content",
    nav: { features: "Foundations", plugins: "Try plugins", create: "Create", worlds: "Worlds", downloads: "Download", docs: "Docs", switchLang: "简体中文", toLight: "Light", toDark: "Dark", menu: "Menu" },
    hero: {
      badge: "Open source",
      tagline: "Plugins shape the play. World packs hold the story.",
      lead: "Write your own",
      trial: "Play in browser",
      download: "Download desktop",
      github: "GitHub",
      note: "macOS (Apple Silicon) · Windows x64 · Web · CLI · Docker · MIT licensed",
      previewLabel: "Illustrative scene preview · switches live with theme",
      rackLabel: "Official plugins active in this view",
      pause: "Pause preview",
      play: "Resume preview",
      modesLabel: "Ways to play",
      modes: [
        { visual: "stage", tab: "Visual novel", word: "visual novel.", title: "Stage · Haruka Academy", pack: "official.narrator-dialogue + scene + music", body: "Sea breeze stirs the pages. Day and night backdrops switch automatically, familiar faces step forward, and every choice opens the next chapter." },
        { visual: "tabletop", tab: "Tabletop RPG", word: "tabletop campaign.", title: "Tabletop · Lantern Barrow", pack: "official.checks + combat-dnd + character", body: "Raise a lantern at the bronze tomb doors. Build your character with point buy, roll pre-settled dice checks, and survive tactical encounters." },
        { visual: "story", tab: "Interactive fiction", word: "interactive fiction.", title: "Read · Mistport", pack: "official.narrator + lore + relations + journal", body: "A letter changes hands. A promise comes due. Branch the step tree freely, compare alternate replies, and keep secrets safe until revealed." },
        { visual: "survival", tab: "Survival sandbox", word: "survival sandbox.", title: "Clocks · Last Train", pack: "official.checks + watch + time + plot", body: "The last train stalls beneath the river while water rises. Balance exposure clocks, ongoing conditions, and fragile alliances before time runs out." },
      ],
    },
    pillars: {
      eyebrow: "Foundations",
      title: "Three concepts. Endless genres.",
      lead: "Covel keeps its kernel deliberately tiny—only plugin, contract, and step. Gameplay, models, storage, and UI live outside the core so nothing locks you in.",
      leftTitle: "Composable plugins",
      leftBody: "Plugins never import each other. They communicate solely through versioned JSON contracts (@1), and whichever plugin holds main@1 answers the player.",
      coreLabel: "Minimal kernel · load · route · step",
      modules: ["narrator-* (5)", "sheet & plot", "checks & combat-dnd", "scene & music", "agent & watch", "QuickJS sandbox"],
      leftNote: "35 official plugins (25 gameplay + 9 host + Pack Studio)",
      leftPoints: [
        { t: "Append-only step tree", b: "Undo, rewrite, jump back, and fork any branch into an independent save without deleting history." },
        { t: "Cache-friendly prompts", b: "System rules and world prompts stay byte-stable from step 0; changing facts ride inside the newest message." },
      ],
      rightTitle: "Portable world packs",
      rightBody: "A world is a plain folder of JSON, Markdown, images, audio, and CSS. No TypeScript required—extend an existing world with extends or share it as a ZIP.",
      folderTitle: "worlds/mistport/",
      files: [
        { path: "world.json", label: "Manifest, theme & plugin list" },
        { path: "world.en.md / .zh.md", label: "Bilingual world rules" },
        { path: "plot.en.json", label: "Quests, stages, secrets & deadlines" },
        { path: "scene-places.en.json", label: "Backdrops, foregrounds & cast" },
        { path: "style.css", label: "Optional pure-CSS skin" },
      ],
      rightPoints: [
        { t: "Zero-script Theme Packs", b: "5 handcrafted dual-mode themes with declarative settings, 234 data-slot hooks, and 4-layer Safe Mode." },
        { t: "Four-language ready", b: "Built-in en / zh / ja / ru interfaces with clean ICU fallbacks for worlds and plugins." },
      ],
      links: [
        { label: "Quick start & concepts", slug: "start/quickstart" },
        { label: "World pack guide", slug: "authors" },
        { label: "Sandboxed plugins", slug: "plugins" },
        { label: "All 35 plugins matrix", slug: "reference/plugins" },
      ],
    },
    workbench: {
      eyebrow: "Try plugins",
      title: "Feel how mechanics click together",
      lead: "These four interactive sketches mirror real Covel plugins directly in your browser—no live model calls required.",
      topline: "Local browser demo · zero API calls",
      note: "Powered by the same contract ideas used in real saves",
      tabs: [
        { id: "dice", label: "Dice & clocks" },
        { id: "quest", label: "Quests & secrets" },
        { id: "graph", label: "Relations graph" },
        { id: "codex", label: "Codex almanac" },
      ],
      dice: {
        kicker: "01 · official.checks",
        title: "Pre-rolled checks with clear receipts",
        body: "Dice run in code before the narrator writes a word. Supports d20, percentile (1d100), and dice pools—plus failure costs that tick crisis clocks automatically.",
        foot: "Contracts: check@1 · modifiers@1 · sheet@1",
        skill: "Wayfinding · hard",
        rule: "Roll 1d20 + 4 against DC 16. Missing by 3 or less succeeds with a cost.",
        roll: "Roll 1d20 + 4",
        again: "Roll again",
        critOk: "Critical success (nat 20)",
        ok: "Success",
        partial: "Success with a cost",
        fail: "Failure · clock +1",
        msgOk: "You spot the brass hatch beneath the slick timber.",
        msgPartial: "You find the hatch, but drop your spare oil flask.",
        msgFail: "Cold water floods your boots. Exposure rises by 1.",
      },
      quest: {
        kicker: "02 · official.plot",
        title: "Public quests & hidden branches",
        body: "Check off both observable clues below to unlock a secret plot point—revealing its tell solely to the narrator without spoiling the opening prompt.",
        foot: "Contracts: plot@1 · changes@1 · agent@1",
        steps: ["Inspect the cut ferry rope under Pier 3", "Check Su Yao's duplicate cargo tally"],
        done: "Done",
        open: "Click to complete",
        secretTitle: "Hidden event unlocked",
        secretBody: "Secret tell sent to narrator + bonus choice added to Ideas: \"Ask Su Yao privately about the duplicate register.\"",
      },
      graph: {
        kicker: "03 · official.relations",
        title: "People, factions & secrecy",
        body: "Click any person (circle) or faction (rounded box) to highlight connected edges. Hidden ties stay completely absent from the graph until revealed in play.",
        foot: "Contracts: relations@1 · sheet@1 (person affinity)",
        nodes: [
          { id: "su", label: "Su Yao", kind: "person", x: 105, y: 110, note: "Su Yao — Harbor clerk · Ally of Tide Guild · Tense with Salt Fangs." },
          { id: "guild", label: "Tide Guild", kind: "faction", x: 255, y: 65, note: "Tide Guild — Dockside merchants · Blood feud with Salt Fangs." },
          { id: "fangs", label: "Salt Fangs", kind: "faction", x: 255, y: 165, note: "Salt Fangs — Rival smugglers · Hostile toward Tide Guild." },
          { id: "lin", label: "Capt. Lin", kind: "person", x: 400, y: 115, note: "Captain Lin — Independent skipper · Friendly with Su Yao." },
        ],
      },
      codex: {
        kicker: "04 · official.lore",
        title: "Player-safe almanac codex",
        body: "Filter discovered entries by category. Author notes (text), character voice, and private secrets[] never leak into player views.",
        foot: "Contracts: lore@1 · facts@1",
        filters: [
          { id: "all", label: "All" },
          { id: "person", label: "People" },
          { id: "place", label: "Places" },
          { id: "item", label: "Items" },
        ],
        items: [
          { cat: "person", tag: "person", title: "Su Yao", body: "Night clerk at the Tide Guild. Keeps duplicate cargo tallies." },
          { cat: "place", tag: "place", title: "Lantern Pier", body: "Timber dock jutting into the evening fog." },
          { cat: "item", tag: "item", title: "Cold-Light Lamp", body: "Tide-stone lantern that burns steady through rain." },
        ],
      },
    },
    creation: {
      eyebrow: "Create & extend",
      title: "Author worlds, themes, and plugins your way",
      lead: "Open Pack Studio inside the desktop or local web app, generate pure-data worlds from a prompt, or craft sandboxed TypeScript plugins.",
      studioTitle: "Pack Studio & CLI authoring",
      studioBody: "Describe a setting in plain language. Covel stages pure-data JSON and Markdown, validates every reference and image via checkPack, and runs an isolated demo turn before saving.",
      studioLabel: "official.studio · official.world-author",
      promptLabel: "Prompt",
      prompt: "“A brass observatory perched above a canyon of clouds, with rival archivists and a storm clock.”",
      steps: ["Schema-validated", "Bilingual parity", "Demo turn passed", "Atomic save"],
      cliHint: "node cli/pack.ts create \"A brass observatory above clouds\" --id cloud-lens --gameplay chronicle",
      studioLink: "Read installing & authoring packs",
      codeTitle: "Templates, themes & sandbox",
      codeBody: "Start from minimal starter folders, style every surface with zero-script CSS Theme Packs, and isolate external TypeScript rules inside QuickJS WASM.",
      skillCmd: "cp -R templates/plugin ~/.covel/packs/watch && node cli/pack.ts check ~/.covel/packs/watch",
      cards: [
        { tag: "templates/world", title: "World pack guide", body: "Manifest fields, extensions, secrets, and validation rules.", href: "authors.html" },
        { tag: "templates/plugin", title: "Sandboxed plugins", body: "Contracts, view@1 forms, QuickJS limits, and consent.", href: "plugins.html" },
      ],
      codeLink: "Explore theme packs & Safe Mode",
      docs: [
        { slug: "start/quickstart", title: "Quick start & concepts", desc: "Three core concepts, first game, and essential commands." },
        { slug: "start/gameplay", title: "Gameplay & narrators", desc: "8 presets, 5 narrators, fixed openings, and compaction." },
        { slug: "mechanics/state-and-plot", title: "Game mechanics guides", desc: "Sheets, plots, time, checks, combat, lore, stage, and agents." },
        { slug: "reference/plugins", title: "Plugin & CLI reference", desc: "35 official plugins, visibility matrix, models, and saves." },
        { slug: "deployment", title: "Deployment & updates", desc: "SQLite, PostgreSQL, Docker, Render, and Ed25519 updates." },
        { slug: "updates", title: "Release notes", desc: "Offline changelog schema and custom CDN update sources." },
      ],
    },
    worlds: {
      eyebrow: "Bundled worlds",
      title: "Four worlds. Four visual languages.",
      lead: "Each bilingual world pairs original scene art, seamless ambient .ogg audio, and its own dual-mode Theme Pack.",
      langLead: "Four languages built in.",
      langSub: "Two players in one save can even read different languages—text keys translate at display time.",
    },
    downloads: {
      eyebrow: "Desktop & trial",
      title: "Play now or run locally",
      lead: "Try immediately in your browser, grab a desktop build for macOS or Windows, or run from source and Docker with your own models.",
      tryBrowser: "Play in browser (demo.covel.cc)",
      allReleases: "View all releases on GitHub",
      macTitle: "macOS", macSub: "Apple Silicon (13.5+)",
      macDmg: "DMG installer", macDmgDesc: "Drag Covel into Applications. Saves stay in ~/.covel/.",
      macZip: "ZIP archive", macZipDesc: "Standalone app bundle without a disk image.",
      macHelpTitle: "macOS says the app is damaged?",
      macHelpBody: "Builds are unsigned and not notarized yet. Move Covel to Applications, then clear the quarantine attribute:",
      winTitle: "Windows", winSub: "x64",
      winSetup: "Installer (.exe)", winSetupDesc: "Standard desktop setup with start-menu shortcut.",
      winZip: "ZIP archive", winZipDesc: "Extract once and launch Covel.exe (supports covel-data/ portable mode).",
      winPort: "Portable EXE", winPortDesc: "Self-extracting single file; slightly slower startup.",
      winHelpTitle: "Windows SmartScreen warning?",
      winHelpBody: "Unsigned builds trigger SmartScreen on first run. Click “More info”, then “Run anyway”.",
      recommended: "Recommended",
      checking: "Checking latest GitHub Release...",
      cfg: {
        downloadAction: "Download",
        notPublished: "View releases",
        latestPrefix: "Latest release",
        pre01Notice: "Covel 0.1+ builds are being published—open GitHub Releases or try demo.covel.cc right now.",
        fallbackStatus: "No desktop binaries found for this release yet. Open GitHub Releases or run from source.",
        errorStatus: "Could not reach GitHub Releases. Open the releases page directly.",
      },
    },
    footer: { license: "Covel · MIT License", docs: "Docs", releases: "Releases", source: "GitHub", plugins: "covel-plugins", worlds: "covel-worlds" },
  },
  zh: {
    metaTitle: "Covel · 一切皆可插拔，每个世界都属于你",
    metaDesc: "开源 AI RPG 工作室与模块化叙事引擎。用插件自由组装玩法，用纯数据世界包承载设定，用明暗双色纯 CSS 主题定制界面。",
    skip: "跳至正文",
    nav: { features: "核心架构", plugins: "插件体验", create: "创作", worlds: "世界", downloads: "下载", docs: "文档", switchLang: "English", toLight: "浅色", toDark: "深色", menu: "菜单" },
    hero: {
      badge: "开源项目",
      tagline: "插件组成玩法，世界包装载故事。",
      lead: "写下属于你的",
      trial: "在线试玩",
      download: "下载桌面版",
      github: "GitHub",
      note: "macOS（Apple 芯片）· Windows x64 · 网页 · CLI · Docker · MIT 许可",
      previewLabel: "界面示意预览 · 自动随深浅色主题切换",
      rackLabel: "当前视角启用的官方插件",
      pause: "暂停演示",
      play: "继续演示",
      modesLabel: "玩法",
      modes: [
        { visual: "stage", tab: "视觉小说", word: "视觉小说", title: "舞台 · 遥风学园", pack: "official.narrator-dialogue + scene + music", body: "海风翻过书页，昼夜背景随主题自动切换。在逐句展开的对白与立绘中，选一句回答开启下一章。" },
        { visual: "tabletop", tab: "跑团冒险", word: "跑团冒险", title: "跑团 · 提灯冢", pack: "official.checks + combat-dnd + character", body: "提灯推开青铜墓门。用购点表单建角、让预掷骰规则结算悬念，在战术回合里生存下来。" },
        { visual: "story", tab: "互动小说", word: "互动小说", title: "阅读 · 雾港", pack: "official.narrator + lore + relations + journal", body: "一封来信，一句承诺，都可能让故事转向。随时撤销、对比多版回复或派生独立存档，秘密在揭示前严格保密。" },
        { visual: "survival", tab: "生存沙盒", word: "生存沙盒", title: "时钟 · 末班车", pack: "official.checks + watch + time + plot", body: "末班车停在河底隧道，积水不断上涨。盯着危机时钟、自然语言持续状态与脆弱联盟寻找出路。" },
      ],
    },
    pillars: {
      eyebrow: "核心架构",
      title: "三个概念，无限玩法。",
      lead: "Covel 的内核刻意保持极简——只有插件（plugin）、契约（contract）与步骤（step）。玩法、模型、存储与界面全部解耦在内核之外。",
      leftTitle: "可组合插件",
      leftBody: "插件之间禁止直接 import，只通过带版本的 JSON 契约（@1）通信；当前持有 main@1 接力棒的插件负责回应玩家。",
      coreLabel: "极简内核 · 加载 · 路由 · 步骤",
      modules: ["narrator-* (5)", "sheet & plot", "checks & combat-dnd", "scene & music", "agent & watch", "QuickJS 沙箱"],
      leftNote: "内置 35 个官方插件（25 游戏 + 9 宿主 + 创作工坊）",
      leftPoints: [
        { t: "仅追加步骤树", b: "撤销、改写、回溯与派生独立新存档都在同一份历史日志上完成，绝不覆写旧步骤。" },
        { t: "缓存友好提示词", b: "系统规则与世界设定从第 0 步起字节稳定，变化的事实只附在最新一条消息里。" },
      ],
      rightTitle: "可移植世界包",
      rightBody: "一个世界就是一个普通文件夹，装有 JSON、Markdown、图片、音频与 CSS。无需写代码即可完成设定，也能通过 extends 叠加扩展。",
      folderTitle: "worlds/mistport/",
      files: [
        { path: "world.json", label: "清单、主题与插件列表" },
        { path: "world.en.md / .zh.md", label: "双语世界设定与规则" },
        { path: "plot.zh.json", label: "任务、主线、秘密与期限" },
        { path: "scene-places.zh.json", label: "背景、前景与角色阵容" },
        { path: "style.css", label: "可选纯 CSS 外观覆盖" },
      ],
      rightPoints: [
        { t: "纯 CSS 主题包", b: "5 套手工调校的明暗双色主题，含声明式控件、234 个 data-slot 钩子与四层安全模式。" },
        { t: "原生四语架构", b: "内置中 / 英 / 日 / 俄界面，消息通过 ICU 键按每位读者的语言实时渲染。" },
      ],
      links: [
        { label: "快速开始与核心概念", slug: "start/quickstart" },
        { label: "世界包创作指南", slug: "authors" },
        { label: "沙箱插件开发", slug: "plugins" },
        { label: "35 个插件总表", slug: "reference/plugins" },
      ],
    },
    workbench: {
      eyebrow: "插件体验",
      title: "点一点，看看机制怎么配合",
      lead: "下面四个浏览器本地小演示还原了 Covel 真实插件的交互逻辑，不会发起任何模型调用。",
      topline: "浏览器本地演示 · 零 API 调用",
      note: "与实际存档使用同一套契约边界",
      tabs: [
        { id: "dice", label: "检定与时钟" },
        { id: "quest", label: "任务与秘密" },
        { id: "graph", label: "关系图" },
        { id: "codex", label: "图鉴" },
      ],
      dice: {
        kicker: "01 · official.checks",
        title: "先掷骰，再落笔，结果有据可查",
        body: "检定在叙述者动笔前由代码结算，支持 d20、百分制（1d100）与骰池，并可通过失败代价自动推进危机时钟。",
        foot: "契约：check@1 · modifiers@1 · sheet@1",
        skill: "寻路 · 困难",
        rule: "投掷 1d20 + 4 对抗 DC 16；差 3 以内算带代价成功。",
        roll: "掷 1d20 + 4",
        again: "再掷一次",
        critOk: "大成功（天然 20）",
        ok: "成功",
        partial: "带代价成功",
        fail: "失败 · 危机时钟 +1",
        msgOk: "你在湿滑的木板下发现了黄铜暗门。",
        msgPartial: "你找到了暗门，但备用油壶滑落进了黑水里。",
        msgFail: "冷水灌进靴子，失温度上升 1 格。",
      },
      quest: {
        kicker: "02 · official.plot",
        title: "公开任务与隐藏分支",
        body: "勾选下面两条可观察线索后，会触发一个隐藏剧情节点——秘密真相仅写入 tell 通知叙述者，绝不会在开场提前剧透。",
        foot: "契约：plot@1 · changes@1 · agent@1",
        steps: ["检查三号栈桥下被割断的渡船缆绳", "核对苏遥手里的复写货单"],
        done: "已完成",
        open: "点击完成",
        secretTitle: "隐藏事件已解锁",
        secretBody: "已向叙述者投递秘密提示，并在行动建议中解锁选项：「私下追问苏遥那本复写账册」。",
      },
      graph: {
        kicker: "03 · official.relations",
        title: "人物、势力与秘密连线",
        body: "点击任意人物（圆形）或势力（圆角矩形）高亮关联边。标记 hidden: true 的实体与连线在揭示前绝不会出现在图谱中。",
        foot: "契约：relations@1 · sheet@1（人物好感）",
        nodes: [
          { id: "su", label: "苏遥", kind: "person", x: 105, y: 110, note: "苏遥 —— 港口文书 · 效忠潮汐公会 · 与盐牙帮紧张。" },
          { id: "guild", label: "潮汐公会", kind: "faction", x: 255, y: 65, note: "潮汐公会 —— 码头商行 · 与盐牙帮处于血仇敌对。" },
          { id: "fangs", label: "盐牙帮", kind: "faction", x: 255, y: 165, note: "盐牙帮 —— 敌对走私团伙 · 怨恨潮汐公会。" },
          { id: "lin", label: "林船长", kind: "person", x: 400, y: 115, note: "林船长 —— 独立船东 · 与苏遥交好。" },
        ],
      },
      codex: {
        kicker: "04 · official.lore",
        title: "玩家安全的图鉴（Codex）",
        body: "按分类筛选已发现条目。给叙述者的设定正文（text）、voice 与私有 secrets[] 永不泄露到玩家面板。",
        foot: "契约：lore@1 · facts@1",
        filters: [
          { id: "all", label: "全部" },
          { id: "person", label: "人物" },
          { id: "place", label: "地点" },
          { id: "item", label: "物品" },
        ],
        items: [
          { cat: "person", tag: "人物", title: "苏遥", body: "潮汐公会夜班文书，暗中留着复写货单。" },
          { cat: "place", tag: "地点", title: "灯笼栈桥", body: "伸入晚雾中的旧木栈桥。" },
          { cat: "item", tag: "物品", title: "冷光提灯", body: "在风雨里依然稳定燃烧的潮石灯。" },
        ],
      },
    },
    creation: {
      eyebrow: "创作与扩展",
      title: "用你习惯的方式搭建世界、主题与插件",
      lead: "在桌面端或本地版打开创作工坊（Pack Studio），用一句话生成纯数据世界，或者自己动手写沙箱 TypeScript 插件。",
      studioTitle: "创作工坊与对话生成",
      studioBody: "用自然语言描述设定，Covel 会自动产出纯数据 JSON/Markdown，在临时目录跑通 checkPack 全量校验与一回合演示后才原子落盘。",
      studioLabel: "official.studio · official.world-author",
      promptLabel: "一句灵感",
      prompt: "「建在云海峡谷上的黄铜天文台，有两派互相猜忌的档案员和正在逼近的风暴时钟。」",
      steps: ["Schema 校验", "双语结构对齐", "演示回合通过", "原子保存"],
      cliHint: "node cli/pack.ts create \"云海峡谷上的黄铜天文台\" --id cloud-lens --gameplay chronicle --language zh",
      studioLink: "查看安装与创作资源包文档",
      codeTitle: "模板、主题与 QuickJS 沙箱",
      codeBody: "从极简模板目录起步，用零脚本纯 CSS 主题重塑界面，在 QuickJS WASM 沙箱里安全运行外部 TypeScript 规则插件。",
      skillCmd: "cp -R templates/plugin ~/.covel/packs/watch && node cli/pack.ts check ~/.covel/packs/watch",
      cards: [
        { tag: "templates/world", title: "世界包创作指南", body: "清单字段、扩展包、防剧透与校验排错。", href: "authors.html" },
        { tag: "templates/plugin", title: "沙箱插件开发", body: "契约调用、form 表单块、沙箱限制与授权。", href: "plugins.html" },
      ],
      codeLink: "浏览主题包与四层安全模式",
      docs: [
        { slug: "start/quickstart", title: "快速开始与核心概念", desc: "三概念、第一局游戏与常用命令速查。" },
        { slug: "start/gameplay", title: "玩法预设与叙述者", desc: "8 套预设、5 种叙述者、固定开场与长篇压缩。" },
        { slug: "mechanics/state-and-plot", title: "游戏机制分册", desc: "数值、剧情、时间、检定、战斗、图鉴、舞台与代理。" },
        { slug: "reference/plugins", title: "插件与 CLI 参考", desc: "全部 35 个官方插件、可见性矩阵、模型与存档。" },
        { slug: "deployment", title: "部署与配置", desc: "SQLite、PostgreSQL、Docker、Render 与签名更新。" },
        { slug: "updates", title: "更新日志与更新源", desc: "离线更新日志格式与自定义 CDN 增量更新。" },
      ],
    },
    worlds: {
      eyebrow: "内置世界",
      title: "四个世界，四种美术语言。",
      lead: "每个双语世界都配有原创场景图、无缝循环环境音（.ogg）以及专属明暗双色主题包。",
      langLead: "原生支持四种语言。",
      langSub: "同一局存档里的两位玩家也能用各自语言阅读——所有界面与提示文本在展示时按语言键翻译。",
    },
    downloads: {
      eyebrow: "下载与试玩",
      title: "立即试玩，或下载到本地",
      lead: "在浏览器里免安装体验，下载 macOS / Windows 桌面客户端，或通过源码与 Docker 部署自有服务。",
      tryBrowser: "在浏览器里玩（demo.covel.cc）",
      allReleases: "前往 GitHub Releases 查看全部版本",
      macTitle: "macOS", macSub: "Apple 芯片（13.5+）",
      macDmg: "DMG 安装包", macDmgDesc: "拖入「应用程序」即可使用，存档保存在 ~/.covel/。",
      macZip: "ZIP 压缩包", macZipDesc: "免镜像直接解压运行的应用包。",
      macHelpTitle: "macOS 提示“已损坏，无法打开”？",
      macHelpBody: "当前构建尚未签名公证。将 Covel 拖进「应用程序」后，在终端执行以下命令即可打开：",
      winTitle: "Windows", winSub: "x64",
      winSetup: "安装版（.exe）", winSetupDesc: "标准桌面安装程序，带开始菜单快捷方式。",
      winZip: "ZIP 免安装版", winZipDesc: "解压一次后运行 Covel.exe（旁建 covel-data/ 即可随身便携）。",
      winPort: "单文件便携 EXE", winPortDesc: "每次启动自解压，启动速度稍慢。",
      winHelpTitle: "Windows SmartScreen 提示拦截？",
      winHelpBody: "未签名安装包首次运行会触发 SmartScreen，点「更多信息」再点「仍要运行」即可。",
      recommended: "推荐",
      checking: "正在检查最新 GitHub Release...",
      cfg: {
        downloadAction: "下载",
        notPublished: "前往 Releases",
        latestPrefix: "最新版本",
        pre01Notice: "Covel 0.1+ 安装包发布中——请先前往 GitHub Releases 或打开 demo.covel.cc 直接试玩。",
        fallbackStatus: "暂未检测到桌面安装包，请前往 GitHub Releases 或使用源码启动。",
        errorStatus: "暂时无法访问 GitHub Releases，请直接打开发布页。",
      },
    },
    footer: { license: "Covel · MIT 许可", docs: "文档", releases: "Releases", source: "GitHub", plugins: "covel-plugins", worlds: "covel-worlds" },
  },
};

export function renderHomePage(options: {
  base: string;
  locale: Locale;
  version: string;
  worlds: WorldCardData[];
  hasDemoGif: boolean;
}): string {
  const { base, locale, version, worlds } = options;
  const c = TEXT[locale];
  const langAttr = locale === "zh" ? "zh-CN" : "en";
  const docsBase = locale === "zh" ? `${base}docs/` : `${base}docs/en/`;
  const switchHref = locale === "zh" ? base : `${base}zh/`;
  const initialMode = c.hero.modes[0]!;

  const rackHtml = RACK_PLUGINS.map(
    (id) => `<li class="rack-chip" data-plugin="${id}" data-lit="${MODE_PLUGINS.stage.includes(id)}">${id}</li>`,
  ).join("");

  const scenesHtml = `
    <article class="preview-scene" data-visual="stage" data-active="true">
      <div class="pv-stage">
        <img class="pv-backdrop pv-day" src="${escapeHtml(`${base}worlds/haruka-academy/library-day.webp`)}" alt="" loading="eager" />
        <img class="pv-backdrop pv-night" src="${escapeHtml(`${base}worlds/haruka-academy/library-night.webp`)}" alt="" loading="eager" />
        <span class="pv-loc">${locale === "zh" ? "遥风学园 · 图书馆" : "Haruka Academy · Library"}</span>
        <img class="pv-char" src="${escapeHtml(`${base}worlds/haruka-academy/kamishiro-mio.webp`)}" alt="" loading="eager" />
        <div class="pv-dialog">
          <span class="pv-speaker">${locale === "zh" ? "神代澪" : "Mio Kamishiro"}</span>
          <p class="pv-dialogue">${locale === "zh" ? "「并部审查的通知就在我桌上。你要是愿意留到晚自习，我把七年前那册创刊号拿给你看。」" : "“The merger notice is on my desk. If you stay past dusk, I’ll show you the founding issue from seven years ago.”"}</p>
          <ul class="pv-choices">
            <li><span>01</span>${locale === "zh" ? "留下翻阅创刊号" : "Stay and read the founding issue"}</li>
            <li><span>02</span>${locale === "zh" ? "先去打听流言墙的消息" : "Check the campus rumor wall first"}</li>
          </ul>
        </div>
      </div>
    </article>
    <article class="preview-scene" data-visual="tabletop" data-active="false">
      <div class="pv-tabletop">
        <div class="pv-adv">
          <img class="pv-adv-art" src="${escapeHtml(`${base}worlds/lantern-barrow/bronze-tomb-doors.webp`)}" alt="" loading="lazy" />
          <div class="pv-adv-body">
            <p class="preview-label">official.narrator · official.checks</p>
            <h3>${locale === "zh" ? "青铜墓门前" : "Before the bronze doors"}</h3>
            <p class="prose-sample">${locale === "zh" ? "山巅古灯熄灭第三夜，石阶尽头的青铜门缝里飘出若有若无的挽歌。你举起油灯，摸向门环上冰冷的铭文。" : "Three nights after the hilltop watch-lamp failed, faint singing drifts through the bronze seam. You raise your oil lantern to the frosted inscription."}</p>
            <div class="pv-roll">
              <div>
                <strong>${locale === "zh" ? "寻路检定 · 困难（DC 15）" : "Wayfinding check · hard (DC 15)"}</strong>
                <small>${locale === "zh" ? "1d20 (14) + 机敏 (2) = 16" : "1d20 (14) + Wits (2) = 16"}</small>
              </div>
              <span class="pv-roll-badge">${locale === "zh" ? "成功" : "PASS"}</span>
            </div>
          </div>
        </div>
        <div class="pv-side">
          <div class="pv-card">
            <p class="preview-label">official.plot</p>
            <h4>${locale === "zh" ? "主线 · 寻找守灯人" : "Main line · Find Keeper Ysolde"}</h4>
            <div class="pv-bar"><span style="width:38%"></span></div>
            <ul class="pv-kv">
              <li><span>${locale === "zh" ? "生命" : "Health"}</span><strong>18 / 20</strong></li>
              <li><span>${locale === "zh" ? "油灯" : "Lantern"}</span><strong>×1</strong></li>
              <li><span>${locale === "zh" ? "危机" : "Exposure"}</span><strong>1 / 4</strong></li>
            </ul>
          </div>
          <div class="pv-card">
            <p class="preview-label">official.combat-dnd</p>
            <h4>${locale === "zh" ? "战术遭遇就绪" : "Tactical combat ready"}</h4>
            <p class="prose-sample" style="font-size:0.78rem;color:var(--muted)">${locale === "zh" ? "AC 13 · 生命骰 2×1d8 · 士气与交涉判定自动启用。" : "AC 13 · Hit Dice 2×1d8 · Morale and parley checks active."}</p>
          </div>
        </div>
      </div>
    </article>
    <article class="preview-scene" data-visual="story" data-active="false">
      <div class="pv-story">
        <div class="pv-story-art">
          <img src="${escapeHtml(`${base}worlds/mistport/tide-clocktower.webp`)}" alt="" loading="lazy" />
          <span class="pv-story-tag">${locale === "zh" ? "雾港：雾静之时" : "Mistport: Quiet Fog"}</span>
        </div>
        <div class="pv-story-body">
          <p class="preview-label">official.time · ${locale === "zh" ? "第 1 天 · 傍晚" : "Day 1 · Evening"}</p>
          <h3>${locale === "zh" ? "半封信" : "Half a letter"}</h3>
          <p class="prose-sample">${locale === "zh" ? "暮色里苏遥把半张浸过盐水的信纸推到你手边。潮钟敲过三声，港务档案室的窗户还亮着灯。" : "At dusk on the pier, Su Yao slides half a salt-stained letter across the railing. The tide bell strikes three; one archive window stays lit."}</p>
          <blockquote>${locale === "zh" ? "「退潮之后我下去暗流遗迹。天亮前没回来，就把第四册锁起来。」" : "“At ebb tide I go down to the Undertow. If I am not back before dawn, lock Book Four.”"}</blockquote>
          <p class="pv-player-line">${locale === "zh" ? "> 问她这半封信是谁送来的。" : "> Ask who left the torn half at the pier."}</p>
          <ul class="pv-sugg">
            <li>${locale === "zh" ? "查看档案室" : "Visit the guild archive"}</li>
            <li>${locale === "zh" ? "核对潮汐时刻" : "Check the tide clock"}</li>
          </ul>
        </div>
      </div>
    </article>
    <article class="preview-scene" data-visual="survival" data-active="false">
      <div class="pv-surv">
        <div class="pv-surv-main">
          <div class="pv-surv-art">
            <img src="${escapeHtml(`${base}worlds/last-train/stalled-carriage-interior.webp`)}" alt="" loading="lazy" />
          </div>
          <div class="pv-surv-body">
            <p class="preview-label">official.watch · official.checks</p>
            <h3>${locale === "zh" ? "四号线 · 河底隧道" : "Line 4 · River Tunnel"}</h3>
            <p class="prose-sample">${locale === "zh" ? "应急灯暗了一瞬，隧道门外传来拍打金属的闷响。车厢里的乘客同时看向你手里的对讲机。" : "Emergency lamps dip once. Something strikes the cross-passage door outside while every passenger turns toward your radio."}</p>
          </div>
        </div>
        <div class="pv-side">
          <div class="pv-card">
            <p class="preview-label">${locale === "zh" ? "危机时钟" : "Crisis clocks"}</p>
            <div class="pv-clock-grid">
              <div><div class="pv-clock-row"><strong>${locale === "zh" ? "隧道积水" : "Flooding"}</strong><span>2 / 4</span></div><div class="pv-bar"><span style="width:50%"></span></div></div>
              <div><div class="pv-clock-row"><strong>${locale === "zh" ? "共享电量" : "Battery"}</strong><span>3 / 6</span></div><div class="pv-bar"><span style="width:50%"></span></div></div>
              <div><div class="pv-clock-row"><strong>${locale === "zh" ? "乘客恐慌" : "Panic"}</strong><span>1 / 4</span></div><div class="pv-bar"><span style="width:25%"></span></div></div>
            </div>
          </div>
          <div class="pv-card">
            <p class="preview-label">watch@1</p>
            <p style="font-size:0.78rem;color:var(--muted);margin-top:0.35rem">${locale === "zh" ? "「涉水寒意」激活中：抗寒与涉水检定难度 +1 档。" : "“Soaked & cold” active: stamina checks escalate by 1 step."}</p>
          </div>
        </div>
      </div>
    </article>
  `;

  const worldsHtml = worlds
    .map(
      (w, idx) => `<li class="world-card">
        <div class="world-media">
          ${w.hasCover ? `<img src="${escapeHtml(`${base}${w.coverRel}`)}" alt="${escapeHtml(w.title[locale])}" width="960" height="600" loading="lazy" />` : ""}
          <span class="world-num" aria-hidden="true">${String(idx + 1).padStart(2, "0")}</span>
        </div>
        <div class="world-body">
          <p class="world-meta">${escapeHtml(w.genreTag[locale])} · ${escapeHtml(w.themeName[locale])}</p>
          <h3>${escapeHtml(w.title[locale])}</h3>
          <p>${escapeHtml(w.summary[locale])}</p>
        </div>
      </li>`,
    )
    .join("");

  const dlData = JSON.stringify(c.downloads.cfg).replaceAll("<", "\\u003c");

  return `<!doctype html>
<html lang="${langAttr}" data-mode="dark" data-page="home">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(c.metaTitle)}</title>
    <meta name="description" content="${escapeHtml(c.metaDesc)}" />
    <link rel="icon" href="${escapeHtml(base)}icon.png" />
    <link rel="stylesheet" href="${escapeHtml(base)}home.css" />
    <script src="${escapeHtml(base)}theme.js"></script>
    <script defer src="${escapeHtml(base)}home.js"></script>
  </head>
  <body>
    <a class="skip-link" href="#main">${escapeHtml(c.skip)}</a>
    <header class="site-header">
      <div class="container header-inner">
        <a class="brand" href="#top">
          <img src="${escapeHtml(base)}icon.png" alt="" width="28" height="28" />
          <span>Covel</span>
        </a>
        <nav class="header-nav" aria-label="Main">
          <a href="#features">${escapeHtml(c.nav.features)}</a>
          <a href="#plugins">${escapeHtml(c.nav.plugins)}</a>
          <a href="#create">${escapeHtml(c.nav.create)}</a>
          <a href="#worlds">${escapeHtml(c.nav.worlds)}</a>
          <a href="#downloads">${escapeHtml(c.nav.downloads)}</a>
        </nav>
        <div class="header-actions">
          <a class="pill-btn" href="${escapeHtml(switchHref)}">${escapeHtml(c.nav.switchLang)}</a>
          <button type="button" class="pill-btn mode-toggle" data-light="${escapeHtml(c.nav.toLight)}" data-dark="${escapeHtml(c.nav.toDark)}">${escapeHtml(c.nav.toLight)}</button>
          <a class="pill-btn pill-outline docs-pill" href="${escapeHtml(docsBase)}">${escapeHtml(c.nav.docs)}</a>
          <button type="button" class="pill-btn icon-btn menu-toggle" aria-expanded="false" aria-controls="home-mobile-nav" aria-label="${escapeHtml(c.nav.menu)}">≡</button>
        </div>
      </div>
      <nav id="home-mobile-nav" class="mobile-drawer" aria-label="Mobile">
        <a href="#features">${escapeHtml(c.nav.features)}</a>
        <a href="#plugins">${escapeHtml(c.nav.plugins)}</a>
        <a href="#create">${escapeHtml(c.nav.create)}</a>
        <a href="#worlds">${escapeHtml(c.nav.worlds)}</a>
        <a href="#downloads">${escapeHtml(c.nav.downloads)}</a>
        <a href="${escapeHtml(docsBase)}">${escapeHtml(c.nav.docs)}</a>
      </nav>
    </header>

    <main id="main">
      <section id="top" class="hero" data-visual="stage">
        <div class="container">
          <div class="hero-copy">
            <a class="hero-badge" href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">
              <span class="hero-badge-dot" aria-hidden="true"></span>
              <span>${escapeHtml(c.hero.badge)}</span>
              <code>v${escapeHtml(version)}</code>
            </a>
            <p class="hero-tagline">${escapeHtml(c.hero.tagline)}</p>
            <h1 class="hero-title">
              <span class="lead-line">${escapeHtml(c.hero.lead)}</span>
              <span class="hero-word-stack">
                ${c.hero.modes
                  .map(
                    (m, i) =>
                      `<span class="mode-word" data-visual="${m.visual}" data-active="${i === 0}">${escapeHtml(m.word)}</span>`,
                  )
                  .join("")}
              </span>
            </h1>
            <div class="hero-desc-stack">
              ${c.hero.modes
                .map(
                  (m, i) =>
                    `<p class="hero-desc" data-visual="${m.visual}" data-active="${i === 0}">${escapeHtml(m.body)}</p>`,
                )
                .join("")}
            </div>
            <div class="hero-actions">
              <a class="btn-primary" href="${DEMO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.hero.trial)}</a>
              <a class="btn-secondary" href="#downloads">${escapeHtml(c.hero.download)}</a>
              <a class="btn-ghost" href="${escapeHtml(docsBase)}">${escapeHtml(c.nav.docs)} →</a>
            </div>
            <p class="hero-note">${escapeHtml(c.hero.note)}</p>
          </div>

          <div class="showcase-wrap">
            <div class="showcase-controls">
              <p class="showcase-caption">${escapeHtml(c.hero.previewLabel)}</p>
              <div class="showcase-tabs" role="tablist" aria-label="${escapeHtml(c.hero.modesLabel)}">
                ${c.hero.modes
                  .map(
                    (m, i) => `<button type="button" role="tab" class="showcase-tab" data-mode-tab="${m.visual}" data-plugins="${MODE_PLUGINS[m.visual].join(",")}" data-title="${escapeHtml(m.title)}" data-pack="${escapeHtml(m.pack)}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}"><span class="showcase-tab-num">${String(i + 1).padStart(2, "0")}</span>${escapeHtml(m.tab)}</button>`,
                  )
                  .join("")}
              </div>
              <button type="button" class="showcase-pause" data-pause="${escapeHtml(c.hero.pause)}" data-play="${escapeHtml(c.hero.play)}" aria-label="${escapeHtml(c.hero.pause)}" aria-pressed="false">❚❚</button>
            </div>
            <figure class="showcase-frame">
              <div class="preview-toolbar">
                <span class="preview-toolbar-left">
                  <span class="preview-dot" aria-hidden="true"></span>
                  <span class="preview-index">01 / 04</span>
                  <span class="preview-title">${escapeHtml(initialMode.title)}</span>
                </span>
                <span class="font-mono" style="font-size:0.7rem">v${escapeHtml(version)}</span>
              </div>
              <div class="preview-deck">${scenesHtml}</div>
              <div class="rack-wrap">
                <div class="rack-head">
                  <span>${escapeHtml(c.hero.rackLabel)}</span>
                  <strong class="rack-pack-label font-mono">${escapeHtml(initialMode.pack)}</strong>
                </div>
                <ul class="rack-list">${rackHtml}</ul>
              </div>
            </figure>
          </div>
        </div>
      </section>

      <section id="features" class="section">
        <div class="container">
          <div class="section-head">
            <p class="eyebrow">${escapeHtml(c.pillars.eyebrow)}</p>
            <h2>${escapeHtml(c.pillars.title)}</h2>
            <p class="lead">${escapeHtml(c.pillars.lead)}</p>
          </div>
          <div class="pillars-grid">
            <article class="pillar-card">
              <div class="pillar-head"><span class="pillar-icon">01</span><h3>${escapeHtml(c.pillars.leftTitle)}</h3></div>
              <p>${escapeHtml(c.pillars.leftBody)}</p>
              <div class="diagram-box">
                <p class="diagram-core">${escapeHtml(c.pillars.coreLabel)}</p>
                <div class="diagram-stem" aria-hidden="true"></div>
                <ul class="diagram-grid">${c.pillars.modules.map((m) => `<li>${escapeHtml(m)}</li>`).join("")}</ul>
                <p class="diagram-note">${escapeHtml(c.pillars.leftNote)}</p>
              </div>
              <dl class="pillar-points">${c.pillars.leftPoints.map((p) => `<div><dt>${escapeHtml(p.t)}</dt><dd>${escapeHtml(p.b)}</dd></div>`).join("")}</dl>
            </article>
            <article class="pillar-card">
              <div class="pillar-head"><span class="pillar-icon">02</span><h3>${escapeHtml(c.pillars.rightTitle)}</h3></div>
              <p>${escapeHtml(c.pillars.rightBody)}</p>
              <div class="diagram-box">
                <p class="preview-label" style="margin-bottom:0.65rem">${escapeHtml(c.pillars.folderTitle)}</p>
                <ul class="file-list">${c.pillars.files.map((f) => `<li><code>${escapeHtml(f.path)}</code><span>${escapeHtml(f.label)}</span></li>`).join("")}</ul>
              </div>
              <dl class="pillar-points">${c.pillars.rightPoints.map((p) => `<div><dt>${escapeHtml(p.t)}</dt><dd>${escapeHtml(p.b)}</dd></div>`).join("")}</dl>
            </article>
          </div>
          <ul class="pillar-links">
            ${c.pillars.links.map((l) => `<li><a href="${escapeHtml(`${docsBase}${l.slug}.html`)}">${escapeHtml(l.label)} ↗</a></li>`).join("")}
          </ul>
        </div>
      </section>

      <section id="plugins" class="section">
        <div class="container">
          <div class="section-head">
            <p class="eyebrow">${escapeHtml(c.workbench.eyebrow)}</p>
            <h2>${escapeHtml(c.workbench.title)}</h2>
            <p class="lead">${escapeHtml(c.workbench.lead)}</p>
          </div>
          <div class="workbench-shell">
            <div class="workbench-topline">
              <span class="workbench-kicker">${escapeHtml(c.workbench.topline)}</span>
              <span>${escapeHtml(c.workbench.note)}</span>
            </div>
            <div class="workbench-tabs" role="tablist">
              ${c.workbench.tabs
                .map(
                  (t, i) => `<button type="button" role="tab" id="wb-tab-${t.id}" aria-controls="wb-panel-${t.id}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${escapeHtml(t.label)}</button>`,
                )
                .join("")}
            </div>
            <div class="workbench-panel" role="tabpanel" id="wb-panel-dice" aria-labelledby="wb-tab-dice">
              <div class="workbench-intro">
                <span class="wb-num">${escapeHtml(c.workbench.dice.kicker)}</span>
                <h3>${escapeHtml(c.workbench.dice.title)}</h3>
                <p>${escapeHtml(c.workbench.dice.body)}</p>
                <p class="wb-foot">${escapeHtml(c.workbench.dice.foot)}</p>
              </div>
              <div class="workbench-demo">
                <div class="wb-heading"><span class="workbench-kicker">${escapeHtml(c.workbench.dice.skill)}</span><span class="wb-badge">D20 + 4</span></div>
                <div class="wb-die-stage"><span class="wb-die" data-wb-die>?</span><span class="wb-eq">+ 4 <span data-wb-total>= —</span></span></div>
                <div class="wb-receipt" role="status" aria-live="polite"><strong data-wb-outcome>${escapeHtml(c.workbench.dice.roll)}</strong><p data-wb-detail>${escapeHtml(c.workbench.dice.rule)}</p></div>
                <button type="button" class="wb-btn" data-wb-roll data-again="${escapeHtml(c.workbench.dice.again)}" data-crit-ok="${escapeHtml(c.workbench.dice.critOk)}" data-ok="${escapeHtml(c.workbench.dice.ok)}" data-partial="${escapeHtml(c.workbench.dice.partial)}" data-fail="${escapeHtml(c.workbench.dice.fail)}" data-msg-ok="${escapeHtml(c.workbench.dice.msgOk)}" data-msg-partial="${escapeHtml(c.workbench.dice.msgPartial)}" data-msg-fail="${escapeHtml(c.workbench.dice.msgFail)}">${escapeHtml(c.workbench.dice.roll)}</button>
              </div>
            </div>
            <div class="workbench-panel" role="tabpanel" id="wb-panel-quest" aria-labelledby="wb-tab-quest" hidden>
              <div class="workbench-intro">
                <span class="wb-num">${escapeHtml(c.workbench.quest.kicker)}</span>
                <h3>${escapeHtml(c.workbench.quest.title)}</h3>
                <p>${escapeHtml(c.workbench.quest.body)}</p>
                <p class="wb-foot">${escapeHtml(c.workbench.quest.foot)}</p>
              </div>
              <div class="workbench-demo">
                <div class="wb-quest-list">
                  ${c.workbench.quest.steps
                    .map(
                      (step) => `<button type="button" class="wb-quest-step" data-done="false" data-label-done="${escapeHtml(c.workbench.quest.done)}" data-label-open="${escapeHtml(c.workbench.quest.open)}"><span>${escapeHtml(step)}</span><span class="status">${escapeHtml(c.workbench.quest.open)}</span></button>`,
                    )
                    .join("")}
                </div>
                <div class="wb-secret" data-wb-secret hidden><strong>${escapeHtml(c.workbench.quest.secretTitle)}</strong><p>${escapeHtml(c.workbench.quest.secretBody)}</p></div>
              </div>
            </div>
            <div class="workbench-panel" role="tabpanel" id="wb-panel-graph" aria-labelledby="wb-tab-graph" hidden>
              <div class="workbench-intro">
                <span class="wb-num">${escapeHtml(c.workbench.graph.kicker)}</span>
                <h3>${escapeHtml(c.workbench.graph.title)}</h3>
                <p>${escapeHtml(c.workbench.graph.body)}</p>
                <p class="wb-foot">${escapeHtml(c.workbench.graph.foot)}</p>
              </div>
              <div class="workbench-demo">
                <svg class="wb-graph" viewBox="0 0 500 220" role="img" aria-label="Relations graph preview">
                  <line x1="105" y1="110" x2="255" y2="65" data-sides="su,guild" />
                  <line x1="105" y1="110" x2="255" y2="165" data-sides="su,fangs" />
                  <line x1="255" y1="65" x2="255" y2="165" data-sides="guild,fangs" />
                  <line x1="255" y1="65" x2="400" y2="115" data-sides="guild,lin" />
                  <line x1="105" y1="110" x2="400" y2="115" data-sides="su,lin" />
                  ${c.workbench.graph.nodes
                    .map((n) =>
                      n.kind === "person"
                        ? `<g class="node" data-id="${n.id}" data-note="${escapeHtml(n.note)}" tabindex="0" role="button"><circle cx="${n.x}" cy="${n.y}" r="32" /><text x="${n.x}" y="${n.y}">${escapeHtml(n.label)}</text></g>`
                        : `<g class="node" data-id="${n.id}" data-note="${escapeHtml(n.note)}" tabindex="0" role="button"><rect x="${n.x - 42}" y="${n.y - 20}" width="84" height="40" rx="8" /><text x="${n.x}" y="${n.y}">${escapeHtml(n.label)}</text></g>`,
                    )
                    .join("")}
                </svg>
                <p class="wb-receipt" data-wb-graph-note>${escapeHtml(c.workbench.graph.nodes[0]!.note)}</p>
              </div>
            </div>
            <div class="workbench-panel" role="tabpanel" id="wb-panel-codex" aria-labelledby="wb-tab-codex" hidden>
              <div class="workbench-intro">
                <span class="wb-num">${escapeHtml(c.workbench.codex.kicker)}</span>
                <h3>${escapeHtml(c.workbench.codex.title)}</h3>
                <p>${escapeHtml(c.workbench.codex.body)}</p>
                <p class="wb-foot">${escapeHtml(c.workbench.codex.foot)}</p>
              </div>
              <div class="workbench-demo">
                <div class="wb-filter-row">
                  ${c.workbench.codex.filters
                    .map((f, i) => `<button type="button" class="wb-chip" data-codex-filter="${f.id}" aria-pressed="${i === 0}">${escapeHtml(f.label)}</button>`)
                    .join("")}
                </div>
                <div class="wb-codex-grid">
                  ${c.workbench.codex.items
                    .map((item) => `<article class="wb-codex-card" data-cat="${item.cat}"><small>${escapeHtml(item.tag)}</small><h5>${escapeHtml(item.title)}</h5><p>${escapeHtml(item.body)}</p></article>`)
                    .join("")}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section id="create" class="section">
        <div class="container">
          <div class="section-head">
            <p class="eyebrow">${escapeHtml(c.creation.eyebrow)}</p>
            <h2>${escapeHtml(c.creation.title)}</h2>
            <p class="lead">${escapeHtml(c.creation.lead)}</p>
          </div>
          <div class="create-grid">
            <article class="create-card">
              <p class="eyebrow">${escapeHtml(c.creation.studioLabel)}</p>
              <h3>${escapeHtml(c.creation.studioTitle)}</h3>
              <p>${escapeHtml(c.creation.studioBody)}</p>
              <div class="create-box">
                <div class="create-box-body">
                  <p class="preview-label">${escapeHtml(c.creation.promptLabel)}</p>
                  <blockquote>${escapeHtml(c.creation.prompt)}</blockquote>
                  <ol class="create-steps">${c.creation.steps.map((s) => `<li>✓ ${escapeHtml(s)}</li>`).join("")}</ol>
                </div>
                <code class="create-code">${escapeHtml(c.creation.cliHint)}</code>
              </div>
              <a class="create-link" href="${escapeHtml(`${docsBase}packs.html`)}">${escapeHtml(c.creation.studioLink)} ↗</a>
            </article>
            <article class="create-card">
              <p class="eyebrow">QuickJS · Pure CSS</p>
              <h3>${escapeHtml(c.creation.codeTitle)}</h3>
              <p>${escapeHtml(c.creation.codeBody)}</p>
              <div class="create-box">
                <code class="create-code">${escapeHtml(c.creation.skillCmd)}</code>
              </div>
              <div class="create-mini-grid">
                ${c.creation.cards
                  .map(
                    (card) => `<a class="create-mini-link" href="${escapeHtml(`${docsBase}${card.href}`)}"><code>${escapeHtml(card.tag)}</code><h4>${escapeHtml(card.title)}</h4><p>${escapeHtml(card.body)}</p></a>`,
                  )
                  .join("")}
              </div>
              <a class="create-link" href="${escapeHtml(`${docsBase}themes.html`)}">${escapeHtml(c.creation.codeLink)} ↗</a>
            </article>
          </div>
          <div class="docs-strip">
            ${c.creation.docs
              .map(
                (d) => `<a href="${escapeHtml(`${docsBase}${d.slug}.html`)}"><strong>${escapeHtml(d.title)} ↗</strong><span>${escapeHtml(d.desc)}</span></a>`,
              )
              .join("")}
          </div>
        </div>
      </section>

      <section id="worlds" class="section">
        <div class="container">
          <div class="section-head">
            <p class="eyebrow">${escapeHtml(c.worlds.eyebrow)}</p>
            <h2>${escapeHtml(c.worlds.title)}</h2>
            <p class="lead">${escapeHtml(c.worlds.lead)}</p>
          </div>
          <ul class="worlds-grid">${worldsHtml}</ul>
          <div class="lang-strip">
            <p><strong>${escapeHtml(c.worlds.langLead)}</strong> ${escapeHtml(c.worlds.langSub)}</p>
            <div class="lang-pills"><span>English</span><span>简体中文</span><span>日本語</span><span>Русский</span></div>
          </div>
        </div>
      </section>

      <section id="downloads" class="section">
        <div class="container dl-layout">
          <div>
            <p class="eyebrow">${escapeHtml(c.downloads.eyebrow)}</p>
            <h2 style="margin-top:0.8rem;font:600 clamp(1.9rem,3.6vw,2.7rem)/1.2 var(--font-display)">${escapeHtml(c.downloads.title)}</h2>
            <p style="margin-top:1rem;font-size:0.95rem;line-height:1.75;color:var(--muted)">${escapeHtml(c.downloads.lead)}</p>
            <div class="dl-intro-links">
              <a href="${DEMO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.downloads.tryBrowser)} ↗</a>
              <a href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.downloads.allReleases)} ↗</a>
            </div>
            <p class="dl-status" data-dl-status>${escapeHtml(c.downloads.checking)}</p>
          </div>
          <div class="dl-catalog">
            <article class="dl-platform">
              <div class="dl-plat-head">
                <span class="dl-plat-icon" aria-hidden="true">Mac</span>
                <div><h3>${escapeHtml(c.downloads.macTitle)}</h3><p>${escapeHtml(c.downloads.macSub)}</p></div>
              </div>
              <div class="dl-file">
                <div class="dl-file-desc"><div class="dl-file-title"><h4>${escapeHtml(c.downloads.macDmg)}</h4><span class="dl-rec">${escapeHtml(c.downloads.recommended)}</span></div><p>${escapeHtml(c.downloads.macDmgDesc)}</p></div>
                <div class="dl-file-act" data-dl-slot="mac-installer"><a class="dl-action" data-primary="true" href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.downloads.cfg.notPublished)}</a></div>
              </div>
              <div class="dl-file">
                <div class="dl-file-desc"><div class="dl-file-title"><h4>${escapeHtml(c.downloads.macZip)}</h4></div><p>${escapeHtml(c.downloads.macZipDesc)}</p></div>
                <div class="dl-file-act" data-dl-slot="mac-archive"><a class="dl-action" href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.downloads.cfg.notPublished)}</a></div>
              </div>
              <details class="dl-help"><summary>${escapeHtml(c.downloads.macHelpTitle)}</summary><p>${escapeHtml(c.downloads.macHelpBody)}</p><code>xattr -dr com.apple.quarantine /Applications/Covel.app</code></details>
            </article>
            <article class="dl-platform">
              <div class="dl-plat-head">
                <span class="dl-plat-icon" aria-hidden="true">Win</span>
                <div><h3>${escapeHtml(c.downloads.winTitle)}</h3><p>${escapeHtml(c.downloads.winSub)}</p></div>
              </div>
              <div class="dl-file">
                <div class="dl-file-desc"><div class="dl-file-title"><h4>${escapeHtml(c.downloads.winSetup)}</h4><span class="dl-rec">${escapeHtml(c.downloads.recommended)}</span></div><p>${escapeHtml(c.downloads.winSetupDesc)}</p></div>
                <div class="dl-file-act" data-dl-slot="win-installer"><a class="dl-action" data-primary="true" href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.downloads.cfg.notPublished)}</a></div>
              </div>
              <div class="dl-file">
                <div class="dl-file-desc"><div class="dl-file-title"><h4>${escapeHtml(c.downloads.winZip)}</h4></div><p>${escapeHtml(c.downloads.winZipDesc)}</p></div>
                <div class="dl-file-act" data-dl-slot="win-archive"><a class="dl-action" href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.downloads.cfg.notPublished)}</a></div>
              </div>
              <div class="dl-file">
                <div class="dl-file-desc"><div class="dl-file-title"><h4>${escapeHtml(c.downloads.winPort)}</h4></div><p>${escapeHtml(c.downloads.winPortDesc)}</p></div>
                <div class="dl-file-act" data-dl-slot="win-portable"><a class="dl-action" href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.downloads.cfg.notPublished)}</a></div>
              </div>
              <details class="dl-help"><summary>${escapeHtml(c.downloads.winHelpTitle)}</summary><p>${escapeHtml(c.downloads.winHelpBody)}</p></details>
            </article>
          </div>
          <script type="application/json" id="downloads-data">${dlData}</script>
        </div>
      </section>
    </main>

    <footer class="site-footer">
      <div class="container footer-inner">
        <div class="footer-brand">
          <img src="${escapeHtml(base)}icon.png" alt="" width="22" height="22" />
          <span>${escapeHtml(c.footer.license)}</span>
        </div>
        <nav class="footer-links" aria-label="Footer">
          <a href="${escapeHtml(docsBase)}">${escapeHtml(c.footer.docs)}</a>
          <a href="${PLUGINS_DIR_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.plugins)}</a>
          <a href="${WORLDS_DIR_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.worlds)}</a>
          <a href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.releases)}</a>
          <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.source)}</a>
        </nav>
      </div>
    </footer>
  </body>
</html>
`;
}
