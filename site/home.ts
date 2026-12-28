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
  cast?: { name?: Partial<Record<Locale, string>> }[];
  plugins?: string[];
};

export type WorldCardData = {
  id: string;
  title: Record<Locale, string>;
  summary: Record<Locale, string>;
  theme: string;
  themeName: Record<Locale, string>;
  modeTag: Record<Locale, string>;
  genreTag: Record<Locale, string>;
  cast: Record<Locale, string[]>;
  pluginCount: number;
  coverRel: string;
  hasCover: boolean;
};

const WORLD_META: {
  id: string;
  themeName: Record<Locale, string>;
  modeTag: Record<Locale, string>;
  genreTag: Record<Locale, string>;
  fallbackTitle: Record<Locale, string>;
  fallbackSummary: Record<Locale, string>;
}[] = [
  {
    id: "mistport",
    themeName: { en: "Ink & Mist", zh: "水墨云雾" },
    modeTag: { en: "Dark · Read", zh: "深色 · 阅读" },
    genreTag: { en: "Harbor noir intrigue", zh: "港口迷雾探案" },
    fallbackTitle: { en: "Mistport: Quiet Fog", zh: "雾港：雾静之时" },
    fallbackSummary: {
      en: "A fogbound harbor mystery where every ebb tide reshapes ancient ruins, guild loyalties shift beneath the surface, and nothing stays sunk for long.",
      zh: "每次退潮都会重塑海底遗迹的浓雾港城，在潮汐时钟、暗流势力与失踪谜团中追查真相。",
    },
  },
  {
    id: "lantern-barrow",
    themeName: { en: "Lantern Chronicle", zh: "提灯纪事" },
    modeTag: { en: "Dark · Tabletop", zh: "深色 · 跑团" },
    genreTag: { en: "Dungeon crawl & combat", zh: "暗黑地城跑团" },
    fallbackTitle: { en: "Lantern Barrow: Elegy of Greyreed", zh: "提灯冢：灰苇挽歌" },
    fallbackSummary: {
      en: "A dark-fantasy dungeon crawl above a quiet marsh village: build your character, light the dead corridor lamps, roll dice, and survive tactical encounters.",
      zh: "灰苇村山巅的古灯熄灭了三夜，完成购点建角、举起油灯推开青铜墓门，在掷骰与战术战斗中寻找守灯人。",
    },
  },
  {
    id: "last-train",
    themeName: { en: "Midnight Dossier", zh: "午夜档案" },
    modeTag: { en: "Light · Editorial", zh: "浅色 · 纪实" },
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
    modeTag: { en: "Light · Stage", zh: "浅色 · 舞台" },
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
      try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as WorldManifest;
      } catch {}
    }
    const coverFile = manifest?.cover || "cover.webp";
    const coverRel = `worlds/${meta.id}/${coverFile}`;
    const hasCover = existsSync(join(repoRoot, coverRel));
    const castEn = (manifest?.cast ?? []).map((c) => c.name?.en ?? c.name?.zh ?? "").filter(Boolean);
    const castZh = (manifest?.cast ?? []).map((c) => c.name?.zh ?? c.name?.en ?? "").filter(Boolean);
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
      theme: manifest?.theme || "default",
      themeName: meta.themeName,
      modeTag: meta.modeTag,
      genreTag: meta.genreTag,
      cast: { en: castEn, zh: castZh },
      pluginCount: manifest?.plugins?.length ?? 0,
      coverRel,
      hasCover,
    };
  });
}

type ShowcaseSlide = {
  id: string;
  tab: string;
  caption: string;
  alt: string;
  image: string;
};

type HomeCopy = {
  metaTitle: string;
  metaDescription: string;
  skip: string;
  nav: { views: string; worlds: string; architecture: string; download: string; docs: string; tryOnline: string; switchLang: string; light: string; dark: string; github: string; menu: string };
  hero: {
    versionPrefix: string;
    title: string;
    lead: string;
    playCta: string;
    downloadCta: string;
    docsCta: string;
    demoToggleShow: string;
    demoToggleHide: string;
    demoAlt: string;
    slides: ShowcaseSlide[];
  };
  views: {
    title: string;
    lead: string;
    stage: { title: string; image: string; alt: string; summary: string; points: string[] };
    read: { title: string; image: string; alt: string; summary: string; points: string[] };
  };
  worlds: {
    title: string;
    lead: string;
    castLabel: string;
    pluginsUnit: string;
    playWorld: string;
    themeLink: string;
  };
  arch: {
    title: string;
    lead: string;
    metrics: { value: string; label: string }[];
    rows: { title: string; body: string; tags: string[] }[];
  };
  create: {
    title: string;
    lead: string;
    guidesHeading: string;
    guides: { slug: string; title: string; summary: string }[];
    communityHeading: string;
    community: { title: string; summary: string; href: string; badge: string }[];
  };
  download: {
    title: string;
    lead: string;
    desktopTitle: string;
    desktopHint: string;
    loadingText: string;
    openReleases: string;
    retry: string;
    macLabel: string;
    winLabel: string;
    kindInstaller: string;
    kindArchive: string;
    kindPortable: string;
    prereleaseTag: string;
    fallbackStatus: string;
    errorStatus: string;
    pre01Notice: string;
    quickstartTitle: string;
    tabs: { id: string; label: string; note: string; code: string; ctaLabel?: string; ctaHref?: string }[];
    copy: string;
    copied: string;
  };
  footer: {
    license: string;
    docs: string;
    demo: string;
    releases: string;
    plugins: string;
    worlds: string;
    github: string;
  };
};

const COPY: Record<Locale, HomeCopy> = {
  en: {
    metaTitle: "Covel · Open-source AI RPG studio and modular storytelling engine",
    metaDescription: "Compose AI-driven RPGs, visual novels, and tabletop adventures with replaceable plugins. Play locally on desktop, web, or terminal, or try in your browser.",
    skip: "Skip to content",
    nav: {
      views: "Views",
      worlds: "Worlds",
      architecture: "Engine",
      download: "Download",
      docs: "Docs",
      tryOnline: "Try online",
      switchLang: "简体中文",
      light: "Light",
      dark: "Dark",
      github: "GitHub",
      menu: "Menu",
    },
    hero: {
      versionPrefix: "Release",
      title: "Build worlds, compose rules, play stories your way",
      lead: "An open-source AI RPG studio and modular storytelling engine. Pair a tiny replaceable-plugin kernel with full Stage and Read views, bring your own models, and keep saves local.",
      playCta: "Play in browser",
      downloadCta: "Download desktop",
      docsCta: "Read documentation",
      demoToggleShow: "Watch animated tour",
      demoToggleHide: "Back to stills",
      demoAlt: "Covel walkthrough showing world selection, live turns, and switching between Read and Stage views",
      slides: [
        {
          id: "home",
          tab: "World selector",
          caption: "Full-bleed world artwork, cast preview, and one-click start with optional plugin customization.",
          alt: "Covel world selector screen with full-bleed artwork and cast preview",
          image: "docs/images/home.en.jpg",
        },
        {
          id: "stage",
          tab: "Stage · Haruka",
          caption: "Visual novel stage with sunlit backdrops, active speaker sprites, ambient audio, and immersive fullscreen.",
          alt: "Stage mode in Haruka Academy with oceanfront classroom backdrop and character sprites",
          image: "docs/images/stage-haruka.en.jpg",
        },
        {
          id: "mistport",
          tab: "Read · Mistport",
          caption: "Harbor noir reading view in the Ink & Mist theme with character avatars, choices, and tide clocks.",
          alt: "Read mode in Mistport with Ink & Mist dark theme and live side panels",
          image: "docs/images/read-mistport.en.jpg",
        },
        {
          id: "lantern",
          tab: "Read · Lantern Barrow",
          caption: "Tabletop dungeon delve in Lantern Chronicle with point-buy attributes, dice receipts, and tactical combat.",
          alt: "Read mode in Lantern Barrow with Lantern Chronicle dark theme",
          image: "docs/images/read-lantern.en.jpg",
        },
        {
          id: "train",
          tab: "Read · Last Train",
          caption: "Light editorial layout in Midnight Dossier tracking survival clocks, battery, and rising water.",
          alt: "Read mode in Last Train Under Calder with Midnight Dossier light theme",
          image: "docs/images/read-last-train.en.jpg",
        },
      ],
    },
    views: {
      title: "Two ways to play inside any session",
      lead: "Switch between Stage and Read views at any turn without restarting. Both modes share dual Dark and Light themes and seamless looping ambient audio.",
      stage: {
        title: "Stage mode for visual novels",
        image: "docs/images/stage-haruka.en.jpg",
        alt: "Haruka Academy in Stage mode with full-bleed classroom art and speaker sprites",
        summary: "Full-bleed place art, time-of-day scene swaps, highlighted speaker sprites, and optional expressive read-aloud narration.",
        points: [
          "Day, twilight, and night backdrop transitions driven by world time",
          "Speaker portrait highlighting, expression swaps, and fullscreen toggle",
          "Seamless .ogg ambient soundtracks with per-scene track matching",
        ],
      },
      read: {
        title: "Read mode for interactive fiction and tabletop RPGs",
        image: "docs/images/read-mistport.en.jpg",
        alt: "Mistport in Read mode showing prose, dialogue avatars, action suggestions, and side panels",
        summary: "Calibrated reading typography, character dialogue nameplates, dice check receipts, and dockable or floating side panels.",
        points: [
          "Pre-rolled d20, percentile, and dice-pool checks with transparent modifiers",
          "Resizable or floating panels for quests, inventory, codex, and SVG relation graphs",
          "Nonlinear history with undo, in-place rewrite, reply comparison, and save forking",
        ],
      },
    },
    worlds: {
      title: "Four bundled worlds, four visual languages",
      lead: "Every bundled world ships with bilingual storytelling, original looping .ogg audio, and its own dual-mode Theme Pack. Mix or customize any theme in Settings.",
      castLabel: "Cast",
      pluginsUnit: "plugins",
      playWorld: "Try in demo",
      themeLink: "How Theme Packs work",
    },
    arch: {
      title: "A small kernel built to stay out of your way",
      lead: "Covel keeps the core to three primitives (plugin, contract, and step), so every game rule, narrator style, and theme pack stays modular, inspectable, and replaceable.",
      metrics: [
        { value: "35", label: "Official plugins" },
        { value: "8", label: "Gameplay presets" },
        { value: "5", label: "Dual-mode themes" },
        { value: "4", label: "UI languages" },
      ],
      rows: [
        {
          title: "Composable gameplay, editable mid-game",
          body: "Start from Story, Tabletop RPG, Visual Novel, Chronicle, Ensemble, GM, Spectator, or Minimal presets, or add and toggle plugins mid-campaign without losing progress.",
          tags: ["8 presets", "5 narrator modes", "Live toggle"],
        },
        {
          title: "Append-only nonlinear story tree",
          body: "Undo any step, rewrite your input in place, compare alternate replies side-by-side, jump back to earlier moments, fork independent saves, and search compacted history.",
          tags: ["Undo & rewrite", "Fork saves", "Full-text search"],
        },
        {
          title: "Pack Studio and defense-in-depth safety",
          body: "Author, remix, preview, and validate worlds, themes, and plugins conversationally inside Pack Studio. External plugins require consent and run in a QuickJS sandbox; pure-CSS themes are protected by 4-layer Safe Mode.",
          tags: ["Pack Studio", "QuickJS sandbox", "4-layer Safe Mode"],
        },
        {
          title: "Local-first storage, bring any model",
          body: "Try immediately in demo mode, or connect OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen, Vercel AI Gateway, Ollama, or any OpenAI-compatible API. Saves default to SQLite in ~/.covel/ with PostgreSQL and browser IndexedDB options.",
          tags: ["SQLite & Postgres", "BYO model", "Desktop · Web · CLI"],
        },
      ],
    },
    create: {
      title: "Create worlds, themes, and plugins",
      lead: "Start from built-in templates or open Pack Studio inside the desktop and local web apps. Publish pure-data worlds, CSS themes, or sandboxed TypeScript plugins.",
      guidesHeading: "Documentation",
      guides: [
        { slug: "authors", title: "World & plugin authoring", summary: "Manifest fields, visibility rules, checks, combat, relations, scenes, and sandboxed TypeScript plugins." },
        { slug: "themes", title: "Theme packs & Safe Mode", summary: "Pure-CSS structural themes, declarative settings, 234 data-slot hooks, and 4-layer rescue." },
        { slug: "deployment", title: "Deployment & configuration", summary: "Data directory, PostgreSQL storage, private auth, public Docker trial mode, and Render Blueprint." },
        { slug: "updates", title: "Release notes & update sources", summary: "Offline changelogs, Ed25519 manifest signing, and GitHub or custom CDN incremental updates." },
      ],
      communityHeading: "Community directories",
      community: [
        { title: "covel-worlds", summary: "Official example worlds and community world pack directory.", href: WORLDS_DIR_URL, badge: "Worlds" },
        { title: "covel-plugins", summary: "Optional official plugins, templates, and community plugin catalog.", href: PLUGINS_DIR_URL, badge: "Plugins" },
      ],
    },
    download: {
      title: "Play now or run locally",
      lead: "Try zero-install in your browser, grab a signed desktop build for macOS or Windows, or start directly from source and Docker.",
      desktopTitle: "Desktop app",
      desktopHint: "macOS Apple Silicon and Windows x64 builds. Saves stay in ~/.covel/ (or covel-data/ beside the portable Windows executable).",
      loadingText: "Checking GitHub Releases",
      openReleases: "View all releases on GitHub",
      retry: "Retry",
      macLabel: "macOS (Apple Silicon)",
      winLabel: "Windows (x64)",
      kindInstaller: "Installer",
      kindArchive: "ZIP archive",
      kindPortable: "Portable",
      prereleaseTag: "Prerelease",
      fallbackStatus: "Direct desktop installers appear here as soon as a 0.1 release is published. Browse GitHub Releases for current builds.",
      errorStatus: "Could not reach GitHub Releases right now. Check your connection or open the releases page directly.",
      pre01Notice: "Latest GitHub Release is a V1 build; Covel 0.1 desktop installers will appear here once published.",
      quickstartTitle: "Browser, source, or Docker",
      tabs: [
        {
          id: "browser",
          label: "Browser trial",
          note: "Zero installation. Saves stay inside your browser IndexedDB, and you can optionally enter your own API key.",
          code: "https://demo.covel.cc/",
          ctaLabel: "Open demo.covel.cc",
          ctaHref: DEMO_URL,
        },
        {
          id: "source",
          label: "From source",
          note: "Requires Node 26 and pnpm. Opens the local studio at http://localhost:3300.",
          code: "git clone https://github.com/ackness/covel.git\ncd covel\npnpm install\npnpm --dir web-ui install && pnpm --dir web-ui run build\nnode web/serve.ts",
        },
        {
          id: "docker",
          label: "Docker",
          note: "Runs the browser-save public trial image with OpenAI, Anthropic, and Google provider origins allowed.",
          code: "docker build -t covel .\ndocker run --rm -p 127.0.0.1:3300:3300 \\\n  -e COVEL_PUBLIC_MODEL_ORIGINS=default covel",
        },
      ],
      copy: "Copy",
      copied: "Copied",
    },
    footer: {
      license: "MIT License · Bundled fonts under SIL OFL",
      docs: "Docs",
      demo: "Demo",
      releases: "Releases",
      plugins: "Plugins",
      worlds: "Worlds",
      github: "GitHub",
    },
  },
  zh: {
    metaTitle: "Covel · 开源 AI RPG 工作室与模块化叙事引擎",
    metaDescription: "用可替换插件自由组装 AI 跑团、互动小说与视觉小说。支持桌面端、网页端、命令行与 Docker，本地存档、自带模型，也可直接在浏览器试玩。",
    skip: "跳至正文",
    nav: {
      views: "视图",
      worlds: "内置世界",
      architecture: "引擎特性",
      download: "下载与运行",
      docs: "文档",
      tryOnline: "在线试玩",
      switchLang: "English",
      light: "浅色",
      dark: "深色",
      github: "GitHub",
      menu: "菜单",
    },
    hero: {
      versionPrefix: "当前版本",
      title: "自由拼装玩法，把故事做成世界",
      lead: "开源的 AI RPG 工作室与模块化叙事引擎。极简可替换插件内核搭配舞台与阅读双视图，接入任意模型，存档留在本地。",
      playCta: "在浏览器直接试玩",
      downloadCta: "下载桌面版",
      docsCta: "阅读完整文档",
      demoToggleShow: "播放动态演示",
      demoToggleHide: "返回高清截图",
      demoAlt: "Covel 动态演示：挑选世界、推进回合并在阅读与舞台模式间切换",
      slides: [
        {
          id: "home",
          tab: "世界选择",
          caption: "全幅插画封面、角色阵容预览与一键开局，按需展开自定义玩法与插件。",
          alt: "Covel 世界选择首页：全幅插画、角色阵容预览与一键开局",
          image: "docs/images/home.jpg",
        },
        {
          id: "stage",
          tab: "舞台 · 遥风学园",
          caption: "视觉小说舞台模式：海边教室全幅场景、说话人立绘高亮、无缝环境音与沉浸全屏。",
          alt: "遥风学园舞台模式：海边教室场景、角色立绘与对话",
          image: "docs/images/stage-haruka.jpg",
        },
        {
          id: "mistport",
          tab: "阅读 · 雾港",
          caption: "水墨深色主题下的港口迷雾探案，配备角色头像对白、行动指引与潮汐时钟侧栏。",
          alt: "雾港阅读模式：水墨深色主题、角色对白头像与实时侧栏",
          image: "docs/images/read-mistport.jpg",
        },
        {
          id: "lantern",
          tab: "阅读 · 提灯冢",
          caption: "提灯纪事主题下的经典地城跑团，支持购点建角、检定回执与战术遭遇战。",
          alt: "提灯冢阅读模式：提灯纪事深色主题",
          image: "docs/images/read-lantern.jpg",
        },
        {
          id: "train",
          tab: "阅读 · 末班车",
          caption: "午夜档案浅色纪实排版，紧盯河底隧道不断上涨的积水、电量与乘客危机时钟。",
          alt: "十一月的末班车阅读模式：午夜档案浅色主题",
          image: "docs/images/read-last-train.jpg",
        },
      ],
    },
    views: {
      title: "一局之内，随时切换两种游玩视图",
      lead: "无需重开存档即可在舞台模式与阅读模式间自由切换。两种视图共享明暗双色主题与无缝循环环境音。",
      stage: {
        title: "舞台模式：面向视觉小说",
        image: "docs/images/stage-haruka.jpg",
        alt: "遥风学园舞台模式：全幅教室背景与角色立绘",
        summary: "全幅地点插画、随时间流转的昼夜场景、当前说话角色立绘高亮，以及按需开启的表现力语音朗读。",
        points: [
          "由世界时钟驱动的清晨、黄昏与夜晚场景切换",
          "在场角色立绘高亮、多表情切换与沉浸全屏开关",
          "按地点与氛围自动匹配的无缝循环 .ogg 背景音乐",
        ],
      },
      read: {
        title: "阅读模式：面向互动小说与跑团",
        image: "docs/images/read-mistport.jpg",
        alt: "雾港阅读模式：正文排版、角色对白头像、行动指引与侧栏",
        summary: "耐读的正文排版、角色对白铭牌与头像、透明的掷骰检定回执，以及可缩放或浮动的侧栏面板。",
        points: [
          "支持 d20、百分制与骰池检定，完整呈现修正值与失败代价",
          "任务、背包、图鉴与交互式 SVG 人物势力关系图可停靠或独立浮动",
          "非线性剧情树：撤销、原地改写、多版回复并排对比与派生独立存档",
        ],
      },
    },
    worlds: {
      title: "四个内置世界，四种美术语言",
      lead: "每个内置世界均自带中英双语设定、原创无缝循环 .ogg 环境音与专属明暗主题包；你也可以在设置中自由混搭或自定义主题。",
      castLabel: "主要角色",
      pluginsUnit: "个插件",
      playWorld: "在试玩版体验",
      themeLink: "了解主题包机制",
    },
    arch: {
      title: "极简内核，让玩法与世界唱主角",
      lead: "内核只保留 plugin、contract 与 step 三个核心概念，把规则、叙事形态与视觉皮肤全部交给可插拔、可校验的独立模块。",
      metrics: [
        { value: "35", label: "官方内置插件" },
        { value: "8", label: "套玩法预设" },
        { value: "5", label: "套双色主题包" },
        { value: "4", label: "种界面语言" },
      ],
      rows: [
        {
          title: "按需组装玩法，边玩边改",
          body: "开局可选故事、跑团、视觉小说、编年史、群像、主持人、旁观或极简 8 套预设，游玩途中也能随时增减插件，不中断当前存档。",
          tags: ["8 套预设", "5 种叙事模式", "局内热切换"],
        },
        {
          title: "仅追加的非线性剧情树",
          body: "支持撤销任意一步、原地改写发言、并排对比多版回复、跳回任意节点、从任意步骤派生独立存档，以及跨压缩章节的全文历史检索。",
          tags: ["撤销与改写", "派生独立存档", "全文历史检索"],
        },
        {
          title: "内置创作工坊与纵深安全防线",
          body: "在创作工坊（Pack Studio）中直接对话创作、二创、实时预览并校验世界包、主题包与插件。外部插件需显式授权并运行于 QuickJS 沙箱，纯 CSS 主题由四层安全模式兜底。",
          tags: ["创作工坊", "QuickJS 沙箱", "四层安全模式"],
        },
        {
          title: "本地数据优先，接入任意模型",
          body: "不配密钥也能先体验演示模式，随时接入 OpenAI、Anthropic、Google、OpenRouter、DeepSeek、通义千问、Vercel AI Gateway、Ollama 或任意 OpenAI 兼容接口。个人存档默认保存于 ~/.covel/ 的 SQLite，亦支持 PostgreSQL 与浏览器 IndexedDB。",
          tags: ["SQLite / Postgres", "自带模型", "桌面 · 网页 · CLI"],
        },
      ],
    },
    create: {
      title: "创作你自己的世界、主题与插件",
      lead: "从内置模板起步，或在本地版与桌面版的创作工坊中边聊边做。纯数据世界包、纯 CSS 主题包与沙箱 TypeScript 插件均可独立分发。",
      guidesHeading: "核心文档",
      guides: [
        { slug: "authors", title: "世界与插件创作指南", summary: "清单字段、可见性边界、检定与战斗体系、关系图、场景立绘以及沙箱插件开发。" },
        { slug: "themes", title: "主题包与安全模式", summary: "纯 CSS 结构化主题、声明式控件、234 个 data-slot 钩子与四层自救机制。" },
        { slug: "deployment", title: "部署、配置与环境变量", summary: "统一数据目录、PostgreSQL 存储、私有鉴权、公开试玩 Docker 镜像与 Render 一键部署。" },
        { slug: "updates", title: "更新日志与更新源说明", summary: "离线更新日志、Ed25519 清单签名，以及 GitHub 与自定义 CDN 增量更新分发。" },
      ],
      communityHeading: "官方社区目录",
      community: [
        { title: "covel-worlds", summary: "官方示例世界与社区世界包目录。", href: WORLDS_DIR_URL, badge: "世界目录" },
        { title: "covel-plugins", summary: "官方可选插件、开发模板与社区插件目录。", href: PLUGINS_DIR_URL, badge: "插件目录" },
      ],
    },
    download: {
      title: "立即试玩，或部署到本地",
      lead: "在浏览器里零安装体验，下载 macOS / Windows 桌面客户端，或通过源码与 Docker 启动私有服务。",
      desktopTitle: "桌面客户端",
      desktopHint: "提供 macOS（Apple Silicon）与 Windows x64 构建。存档与配置统一放在 ~/.covel/（Windows 便携版支持同级 covel-data/ 目录）。",
      loadingText: "正在查询 GitHub Releases",
      openReleases: "前往 GitHub 查看全部发布",
      retry: "重试",
      macLabel: "macOS（Apple Silicon）",
      winLabel: "Windows（x64）",
      kindInstaller: "安装包",
      kindArchive: "ZIP 压缩包",
      kindPortable: "便携版",
      prereleaseTag: "预发布",
      fallbackStatus: "0.1 桌面构建发布后会自动出现在这里，现在也可直接前往 GitHub Releases 查看全部版本。",
      errorStatus: "暂时无法连接 GitHub Releases，请检查网络后重试，或直接打开发布页。",
      pre01Notice: "当前 GitHub 最新正式版仍为 V1；Covel 0.1 桌面安装包发布后将自动在此提供直链。",
      quickstartTitle: "浏览器试玩、源码与 Docker",
      tabs: [
        {
          id: "browser",
          label: "浏览器试玩",
          note: "免安装直接游玩，存档保存在你的浏览器 IndexedDB 中，也可按需填入自己的 API 密钥。",
          code: "https://demo.covel.cc/",
          ctaLabel: "打开 demo.covel.cc",
          ctaHref: DEMO_URL,
        },
        {
          id: "source",
          label: "源码运行",
          note: "需要 Node 26 与 pnpm，启动后在浏览器访问 http://localhost:3300。",
          code: "git clone https://github.com/ackness/covel.git\ncd covel\npnpm install\npnpm --dir web-ui install && pnpm --dir web-ui run build\nnode web/serve.ts",
        },
        {
          id: "docker",
          label: "Docker",
          note: "启动浏览器存档的公开试玩容器，并允许访客接入 OpenAI、Anthropic 与 Google。",
          code: "docker build -t covel .\ndocker run --rm -p 127.0.0.1:3300:3300 \\\n  -e COVEL_PUBLIC_MODEL_ORIGINS=default covel",
        },
      ],
      copy: "复制",
      copied: "已复制",
    },
    footer: {
      license: "MIT 许可证 · 内置字体遵循 SIL OFL",
      docs: "文档",
      demo: "在线试玩",
      releases: "发布页",
      plugins: "插件目录",
      worlds: "世界目录",
      github: "GitHub",
    },
  },
};

const SVG_ATTRS = 'width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

const ICONS = {
  play: `<svg ${SVG_ATTRS}><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
  download: `<svg ${SVG_ATTRS}><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>`,
  book: `<svg ${SVG_ATTRS}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>`,
  arrowUpRight: `<svg ${SVG_ATTRS}><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>`,
  copy: `<svg ${SVG_ATTRS}><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`,
  github: `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.5C6.2 1.5 1.5 6.2 1.5 12c0 4.64 3.01 8.58 7.18 9.97.53.1.72-.23.72-.51 0-.25-.01-1.08-.01-1.96-2.92.64-3.54-1.24-3.54-1.24-.48-1.22-1.17-1.54-1.17-1.54-.95-.65.07-.64.07-.64 1.06.07 1.61 1.08 1.61 1.08.94 1.61 2.46 1.14 3.06.87.09-.68.37-1.14.67-1.4-2.33-.26-4.78-1.17-4.78-5.19 0-1.15.41-2.08 1.08-2.82-.11-.26-.47-1.33.1-2.78 0 0 .88-.28 2.89 1.08a10.1 10.1 0 0 1 5.26 0c2-1.36 2.88-1.08 2.88-1.08.58 1.45.22 2.52.11 2.78.67.74 1.08 1.67 1.08 2.82 0 4.03-2.46 4.92-4.8 5.18.38.33.72.97.72 1.95 0 1.41-.01 2.55-.01 2.9 0 .28.19.61.73.51A10.51 10.51 0 0 0 22.5 12C22.5 6.2 17.8 1.5 12 1.5Z"/></svg>`,
  film: `<svg ${SVG_ATTRS}><rect width="18" height="14" x="3" y="5" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>`,
};

export function renderHomePage(options: {
  base: string;
  locale: Locale;
  version: string;
  worlds: WorldCardData[];
  hasDemoGif: boolean;
}): string {
  const { base, locale, version, worlds, hasDemoGif } = options;
  const c = COPY[locale];
  const langAttr = locale === "zh" ? "zh-CN" : "en";
  const selfHref = locale === "zh" ? `${base}zh/` : base;
  const switchHref = locale === "zh" ? base : `${base}zh/`;
  const switchTargetLocale = locale === "zh" ? "en" : "zh";
  const docsBase = locale === "zh" ? `${base}docs/` : `${base}docs/en/`;
  const demoGifRel = locale === "zh" ? "docs/images/demo.gif" : "docs/images/demo.en.gif";

  const firstSlide = c.hero.slides[0]!;
  const showcaseTabsHtml = c.hero.slides
    .map(
      (slide, i) => `<button type="button" role="tab" class="seg-tab" id="tab-shot-${escapeHtml(slide.id)}" aria-selected="${i === 0 ? "true" : "false"}" aria-controls="showcase-stage" data-shot-src="${escapeHtml(base + slide.image)}" data-shot-alt="${escapeHtml(slide.alt)}" data-shot-caption="${escapeHtml(slide.caption)}">${escapeHtml(slide.tab)}</button>`,
    )
    .join("");

  const demoToggleHtml = hasDemoGif
    ? `<button type="button" class="btn-quiet demo-toggle" data-gif-src="${escapeHtml(base + demoGifRel)}" data-gif-alt="${escapeHtml(c.hero.demoAlt)}" data-show-label="${escapeHtml(c.hero.demoToggleShow)}" data-hide-label="${escapeHtml(c.hero.demoToggleHide)}" aria-pressed="false">${ICONS.film}<span>${escapeHtml(c.hero.demoToggleShow)}</span></button>`
    : "";

  const worldsHtml = worlds
    .map((w) => {
      const castNames = w.cast[locale].slice(0, 4).join(locale === "zh" ? " · " : " · ");
      const coverHtml = w.hasCover
        ? `<div class="world-media"><img src="${escapeHtml(base + w.coverRel)}" alt="${escapeHtml(w.title[locale])}" width="1536" height="1024" loading="lazy" /></div>`
        : "";
      const metaParts = [
        `<span class="badge-tint">${escapeHtml(w.themeName[locale])}</span>`,
        `<span class="meta-chip">${escapeHtml(w.modeTag[locale])}</span>`,
        w.pluginCount > 0 ? `<span class="meta-chip num">${w.pluginCount} ${escapeHtml(c.worlds.pluginsUnit)}</span>` : "",
      ].filter(Boolean);
      return `<article class="world-card">
        ${coverHtml}
        <div class="world-body">
          <div class="world-meta">${metaParts.join("")}</div>
          <h3>${escapeHtml(w.title[locale])}</h3>
          <p class="world-genre">${escapeHtml(w.genreTag[locale])}</p>
          <p class="world-summary">${escapeHtml(w.summary[locale])}</p>
          <div class="world-foot">
            ${castNames ? `<span class="world-cast"><span class="cast-key">${escapeHtml(c.worlds.castLabel)}</span> ${escapeHtml(castNames)}</span>` : "<span></span>"}
            <a class="inline-link" href="${DEMO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.worlds.playWorld)} ${ICONS.arrowUpRight}</a>
          </div>
        </div>
      </article>`;
    })
    .join("\n");

  const metricsHtml = c.arch.metrics
    .map((m) => `<div class="metric"><span class="metric-val num">${escapeHtml(m.value)}</span><span class="metric-label">${escapeHtml(m.label)}</span></div>`)
    .join("");

  const archRowsHtml = c.arch.rows
    .map(
      (r) => `<div class="spec-row">
        <div class="spec-head">
          <h3>${escapeHtml(r.title)}</h3>
          <div class="spec-tags">${r.tags.map((t) => `<span class="meta-chip">${escapeHtml(t)}</span>`).join("")}</div>
        </div>
        <p>${escapeHtml(r.body)}</p>
      </div>`,
    )
    .join("\n");

  const guidesHtml = c.create.guides
    .map(
      (g) => `<a class="index-row" href="${escapeHtml(`${docsBase}${g.slug}.html`)}">
        <span class="index-main">
          <span class="index-title">${escapeHtml(g.title)}</span>
          <span class="index-desc">${escapeHtml(g.summary)}</span>
        </span>
        <span class="index-arrow">${ICONS.arrowUpRight}</span>
      </a>`,
    )
    .join("\n");

  const communityHtml = c.create.community
    .map(
      (item) => `<a class="index-row" href="${escapeHtml(item.href)}" target="_blank" rel="noopener noreferrer">
        <span class="index-main">
          <span class="index-title">${escapeHtml(item.title)} <span class="badge-tint">${escapeHtml(item.badge)}</span></span>
          <span class="index-desc">${escapeHtml(item.summary)}</span>
        </span>
        <span class="index-arrow">${ICONS.arrowUpRight}</span>
      </a>`,
    )
    .join("\n");

  const qsTabsHtml = c.download.tabs
    .map(
      (tab, i) => `<button type="button" role="tab" class="seg-tab" id="tab-qs-${escapeHtml(tab.id)}" aria-selected="${i === 0 ? "true" : "false"}" aria-controls="panel-qs-${escapeHtml(tab.id)}" data-qs-tab="${escapeHtml(tab.id)}">${escapeHtml(tab.label)}</button>`,
    )
    .join("");

  const qsPanelsHtml = c.download.tabs
    .map(
      (tab, i) => `<div role="tabpanel" id="panel-qs-${escapeHtml(tab.id)}" aria-labelledby="tab-qs-${escapeHtml(tab.id)}" class="qs-panel"${i === 0 ? "" : " hidden"}>
        <p class="qs-note">${escapeHtml(tab.note)}</p>
        <div class="code-box">
          <pre><code>${escapeHtml(tab.code)}</code></pre>
          <button type="button" class="copy-btn" data-copy-text="${escapeHtml(tab.code)}" data-copy-label="${escapeHtml(c.download.copy)}" data-copied-label="${escapeHtml(c.download.copied)}">${ICONS.copy}<span>${escapeHtml(c.download.copy)}</span></button>
        </div>
        ${tab.ctaHref && tab.ctaLabel ? `<p class="qs-cta"><a class="btn-primary" href="${escapeHtml(tab.ctaHref)}" target="_blank" rel="noopener noreferrer">${ICONS.play}<span>${escapeHtml(tab.ctaLabel)}</span></a></p>` : ""}
      </div>`,
    )
    .join("\n");

  const dlStrings = JSON.stringify({
    releasesUrl: RELEASES_URL,
    loadingText: c.download.loadingText,
    openReleases: c.download.openReleases,
    retry: c.download.retry,
    macLabel: c.download.macLabel,
    winLabel: c.download.winLabel,
    kindInstaller: c.download.kindInstaller,
    kindArchive: c.download.kindArchive,
    kindPortable: c.download.kindPortable,
    prereleaseTag: c.download.prereleaseTag,
    fallbackStatus: c.download.fallbackStatus,
    errorStatus: c.download.errorStatus,
    pre01Notice: c.download.pre01Notice,
    downloadAction: locale === "zh" ? "下载" : "Download",
  });

  return `<!doctype html>
<html lang="${langAttr}" data-mode="dark" data-page="home" data-locale="${locale}" data-alt-href="${escapeHtml(switchHref)}" data-base="${escapeHtml(base)}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(c.metaTitle)}</title>
    <meta name="description" content="${escapeHtml(c.metaDescription)}" />
    <link rel="icon" href="${escapeHtml(base)}icon.png" />
    <link rel="stylesheet" href="${escapeHtml(base)}style.css" />
    <link rel="stylesheet" href="${escapeHtml(base)}home.css" />
    <script src="${escapeHtml(base)}theme.js"></script>
    <script src="${escapeHtml(base)}home.js" defer></script>
  </head>
  <body class="home-body">
    <a class="skip-link" href="#main">${escapeHtml(c.skip)}</a>
    <header class="topbar home-topbar">
      <div class="topbar-inner">
        <a class="brand" href="${escapeHtml(selfHref)}">
          <img src="${escapeHtml(base)}icon.png" alt="" width="24" height="24" />
          <span>Covel</span>
        </a>
        <nav class="home-nav" id="home-nav" aria-label="Primary">
          <a href="#views">${escapeHtml(c.nav.views)}</a>
          <a href="#worlds">${escapeHtml(c.nav.worlds)}</a>
          <a href="#architecture">${escapeHtml(c.nav.architecture)}</a>
          <a href="#download">${escapeHtml(c.nav.download)}</a>
          <a href="${escapeHtml(docsBase)}">${escapeHtml(c.nav.docs)}</a>
        </nav>
        <div class="topbar-actions">
          <a class="action-link lang-switch" href="${escapeHtml(switchHref)}" data-set-lang="${switchTargetLocale}">${escapeHtml(c.nav.switchLang)}</a>
          <button type="button" class="mode-toggle" data-light="${escapeHtml(c.nav.light)}" data-dark="${escapeHtml(c.nav.dark)}">${escapeHtml(c.nav.light)}</button>
          <a class="action-link github-link" href="${REPO_URL}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(c.nav.github)}">${ICONS.github}<span>${escapeHtml(c.nav.github)}</span></a>
          <a class="action-primary" href="${DEMO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.nav.tryOnline)}</a>
          <button type="button" class="menu-toggle" aria-expanded="false" aria-controls="home-nav">${escapeHtml(c.nav.menu)}</button>
        </div>
      </div>
    </header>

    <main id="main" class="home-main">
      <section class="hero wrap">
        <div class="hero-copy">
          <div class="hero-meta">
            <span class="badge-tint num">v${escapeHtml(version)}</span>
            <span class="hero-meta-note">${escapeHtml(c.hero.versionPrefix)}</span>
          </div>
          <h1>${escapeHtml(c.hero.title)}</h1>
          <p class="hero-lead">${escapeHtml(c.hero.lead)}</p>
          <div class="hero-actions">
            <a class="btn-primary" href="${DEMO_URL}" target="_blank" rel="noopener noreferrer">${ICONS.play}<span>${escapeHtml(c.hero.playCta)}</span></a>
            <a class="btn-secondary" href="#download">${ICONS.download}<span>${escapeHtml(c.hero.downloadCta)}</span></a>
            <a class="btn-quiet" href="${escapeHtml(docsBase)}">${ICONS.book}<span>${escapeHtml(c.hero.docsCta)}</span></a>
          </div>
        </div>

        <div class="showcase">
          <div class="showcase-toolbar">
            <div class="seg-control" role="tablist" aria-label="${escapeHtml(c.nav.views)}">
              ${showcaseTabsHtml}
            </div>
            ${demoToggleHtml}
          </div>
          <figure class="showcase-frame" id="showcase-stage">
            <img id="showcase-img" src="${escapeHtml(base + firstSlide.image)}" alt="${escapeHtml(firstSlide.alt)}" width="1440" height="860" />
            <figcaption id="showcase-caption">${escapeHtml(firstSlide.caption)}</figcaption>
          </figure>
        </div>
      </section>

      <section id="views" class="section wrap">
        <div class="section-head">
          <h2>${escapeHtml(c.views.title)}</h2>
          <p>${escapeHtml(c.views.lead)}</p>
        </div>
        <div class="split-views">
          <article class="view-col">
            <div class="view-shot">
              <img src="${escapeHtml(base + c.views.stage.image)}" alt="${escapeHtml(c.views.stage.alt)}" width="1440" height="860" loading="lazy" />
            </div>
            <h3>${escapeHtml(c.views.stage.title)}</h3>
            <p class="view-summary">${escapeHtml(c.views.stage.summary)}</p>
            <ul class="plain-list">
              ${c.views.stage.points.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}
            </ul>
          </article>
          <article class="view-col">
            <div class="view-shot">
              <img src="${escapeHtml(base + c.views.read.image)}" alt="${escapeHtml(c.views.read.alt)}" width="1440" height="860" loading="lazy" />
            </div>
            <h3>${escapeHtml(c.views.read.title)}</h3>
            <p class="view-summary">${escapeHtml(c.views.read.summary)}</p>
            <ul class="plain-list">
              ${c.views.read.points.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}
            </ul>
          </article>
        </div>
      </section>

      <section id="worlds" class="section wrap">
        <div class="section-head section-head-row">
          <div>
            <h2>${escapeHtml(c.worlds.title)}</h2>
            <p>${escapeHtml(c.worlds.lead)}</p>
          </div>
          <a class="inline-link" href="${escapeHtml(`${docsBase}themes.html`)}">${escapeHtml(c.worlds.themeLink)} ${ICONS.arrowUpRight}</a>
        </div>
        <div class="worlds-grid">
          ${worldsHtml}
        </div>
      </section>

      <section id="architecture" class="section wrap">
        <div class="arch-layout">
          <div class="arch-intro">
            <h2>${escapeHtml(c.arch.title)}</h2>
            <p>${escapeHtml(c.arch.lead)}</p>
            <div class="metrics-grid">
              ${metricsHtml}
            </div>
          </div>
          <div class="spec-ledger">
            ${archRowsHtml}
          </div>
        </div>
      </section>

      <section id="create" class="section wrap">
        <div class="section-head">
          <h2>${escapeHtml(c.create.title)}</h2>
          <p>${escapeHtml(c.create.lead)}</p>
        </div>
        <div class="create-grid">
          <div class="index-group">
            <p class="group-label">${escapeHtml(c.create.guidesHeading)}</p>
            <div class="index-list">
              ${guidesHtml}
            </div>
          </div>
          <div class="index-group">
            <p class="group-label">${escapeHtml(c.create.communityHeading)}</p>
            <div class="index-list">
              ${communityHtml}
            </div>
          </div>
        </div>
      </section>

      <section id="download" class="section wrap">
        <div class="section-head">
          <h2>${escapeHtml(c.download.title)}</h2>
          <p>${escapeHtml(c.download.lead)}</p>
        </div>
        <div class="download-grid">
          <div class="dl-card" id="desktop-download" data-dl-config="${escapeHtml(dlStrings)}">
            <div class="dl-head">
              <h3>${escapeHtml(c.download.desktopTitle)}</h3>
              <p>${escapeHtml(c.download.desktopHint)}</p>
            </div>
            <div class="dl-body" id="desktop-download-body" aria-live="polite">
              <div class="dl-loading" role="status" aria-busy="true">
                <span class="sr-only forced-visible">${escapeHtml(c.download.loadingText)}</span>
                <div class="skel skel-btn"></div>
                <div class="skel skel-row"></div>
                <div class="skel skel-row"></div>
              </div>
            </div>
            <noscript>
              <p class="dl-noscript"><a class="btn-primary" href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${ICONS.download}<span>${escapeHtml(c.download.openReleases)}</span></a></p>
            </noscript>
          </div>

          <div class="qs-card">
            <div class="qs-head">
              <h3>${escapeHtml(c.download.quickstartTitle)}</h3>
              <div class="seg-control" role="tablist" aria-label="${escapeHtml(c.download.quickstartTitle)}">
                ${qsTabsHtml}
              </div>
            </div>
            ${qsPanelsHtml}
          </div>
        </div>
      </section>
    </main>

    <footer class="home-footer">
      <div class="wrap footer-inner">
        <div class="footer-brand">
          <span class="brand-mark">Covel <span class="num">v${escapeHtml(version)}</span></span>
          <span class="footer-note">${escapeHtml(c.footer.license)}</span>
        </div>
        <div class="footer-links">
          <a href="${escapeHtml(docsBase)}">${escapeHtml(c.footer.docs)}</a>
          <a href="${DEMO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.demo)}</a>
          <a href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.releases)}</a>
          <a href="${PLUGINS_DIR_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.plugins)}</a>
          <a href="${WORLDS_DIR_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.worlds)}</a>
          <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.footer.github)}</a>
        </div>
      </div>
    </footer>
  </body>
</html>
`;
}
