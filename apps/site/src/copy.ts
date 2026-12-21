import { journeyEn, journeyZh } from "./journey-copy.js";
import { workbenchEn, workbenchZh } from "./workbench-copy.js";
import {
  extensionsEn,
  extensionsZh,
  foundationsEn,
  foundationsZh,
  creationEn,
  creationZh,
  ecosystemEn,
  ecosystemZh,
} from "./authoring-copy.js";
import { previewEn, previewZh } from "./preview-copy.js";

// Every string the site shows, once per language. `Copy` is the English
// shape; the Chinese table must match it key for key, so a missing line is a
// type error rather than a blank on the page.

export const LANGUAGES = {
  en: { label: "English", tag: "en", match: "en" },
  zh: { label: "简体中文", tag: "zh-CN", match: "zh" },
} as const;
export type Lang = keyof typeof LANGUAGES;
export const LANGS = Object.keys(LANGUAGES) as Lang[];

interface WorldCopy {
  id: string;
  name: string;
  genre: string;
  summary: string;
}

export interface Item {
  title: string;
  body: string;
}

/** The ways to play the hero cycles through. */
export type Visual = "stage" | "tabletop" | "story" | "survival";

interface Mode {
  visual: Visual;
  word: string;
  body: string;
  /** Describes the preview scene. */
  alt: string;
}

/** The bundled plugins the hero lights up, in display order. */
export const PLUGIN_IDS = [
  "narrator",
  "chat-mode-narrator",
  "scene-stage",
  "character-blueprint",
  "branch-reply",
  "tabletop-rules",
  "dice-check",
  "core-quest",
  "inventory",
  "affinity",
  "npc-graph",
  "codex",
  "story-events",
  "guide",
  "living-world-rules",
  "memory",
  "world-time",
  "world-init",
  "world-flow",
  "soundtrack",
] as const;
export type PluginId = (typeof PLUGIN_IDS)[number];

const en = {
  preview: previewEn,
  journey: journeyEn,
  workbench: workbenchEn,
  creation: creationEn,
  extensions: extensionsEn,
  ecosystem: ecosystemEn,
  meta: {
    /** Where this language's edition starts under the documentation site. */
    docsPath: "en/",
    title: "Covel · Everything is pluggable, every world is yours",
    description:
      "Covel is a plugin-driven, open-source interactive framework for multi-agent storytelling: stage, TRPG and story modes, multilingual, with every plugin and world customisable.",
  },
  nav: {
    features: "Foundations",
    plugins: "Try plugins",
    create: "Create",
    worlds: "Worlds",
    docs: "Docs",
    download: "Download",
    languageLabel: "Language",
    menu: "Menu",
    quick: "Quick navigation",
    toLight: "Use the light theme",
    toDark: "Use the dark theme",
  },
  hero: {
    badge: "Open source · Early access",
    tagline: "Plugins shape the play. World packs hold the story.",
    lead: "Write your own",
    modes: [
      {
        visual: "stage",
        word: "visual novel.",
        body: "A sea breeze stirs the pages. Familiar faces step into view. Meet them in dialogue, and choose the reply that opens the next chapter.",
        alt: "The Stage view in Covel",
      },
      {
        visual: "tabletop",
        word: "tabletop campaign.",
        body: "Raise a lantern at the barrow door. Build your character, pack your gear, and let the dice settle what courage alone cannot. Every roll leaves a record.",
        alt: "Quests, bag and affinity in a tabletop game",
      },
      {
        visual: "story",
        word: "interactive fiction.",
        body: "A letter changes hands. A promise comes due. Follow a thread, take a different path, and watch your choices become part of the world's history.",
        alt: "The Read view in Covel",
      },
      {
        visual: "survival",
        word: "survival sandbox.",
        body: "The last train is stopped under the river, and water is rising. Lights, doors and radio share one battery. Decide which message to trust, and how to get everyone out.",
        alt: "Water, battery and escape decisions in Last Train Under Calder",
      },
    ] satisfies Mode[],
    modesLabel: "Ways to play",
    primary: "Download",
    primaryFor: {
      mac: "Download for macOS",
      windows: "Windows installer (recommended)",
    },
    otherPlatforms: "All downloads",
    pause: "Pause preview",
    play: "Play preview",
    zip: "ZIP · extract once, no install",
    zipHelp:
      "No install needed. Extract the archive once, then launch Covel.exe from that folder (keep the companion files beside it).",
    portable: "Self-extracting EXE · no install",
    portableHelp:
      "Extracts itself on every launch, which adds a short wait. Pick the ZIP archive for regular use.",
    openHelp: {
      mac: {
        summary: "macOS says the app is damaged?",
        body: "The app is not damaged. The build is not signed or notarized, so macOS blocks an app that a browser downloaded. Click Cancel, move Covel to Applications, then run this in Terminal and open the app again:",
      },
      windows: {
        summary: "Windows protected your PC?",
        body: "The installer is not signed, so Microsoft Defender SmartScreen stops it the first time. Click “More info”, then “Run anyway”. If the browser holds the download back, choose “Keep” in its download list first.",
      },
    },
    trial: "Play in your browser",
    secondary: "View source",
    note: "macOS (Apple Silicon) and Windows x64, or play in the browser with your own API key · MIT licensed",
  },
  pillars: foundationsEn,
  rack: {
    label: "World plugins · selected view",
    packs: {
      stage: "Harukaze Academy · visual novel",
      tabletop: "Lantern Barrow · classic tabletop",
      story: "Classic Story",
      survival: "Last Train Under Calder · survival sandbox",
    } satisfies Record<Visual, string>,
    names: {
      narrator: "Storyteller",
      "chat-mode-narrator": "Chat Storyteller",
      "scene-stage": "Stage Scene",
      "character-blueprint": "Character profiles",
      "branch-reply": "Alternative replies",
      "tabletop-rules": "Ability checks",
      "dice-check": "Dice check",
      "core-quest": "Quest log",
      inventory: "Bag",
      affinity: "Affinity",
      "npc-graph": "Relationships",
      codex: "Almanac",
      "story-events": "Hidden plot events",
      guide: "Action suggestions",
      "living-world-rules": "World rules",
      memory: "Story memory",
      "world-time": "World time",
      "world-init": "World state",
      "world-flow": "Story flow",
      soundtrack: "Soundtrack",
    } satisfies Record<PluginId, string>,
  },
  worlds: {
    eyebrow: "Built-in worlds",
    title: "Four worlds. Four first pages.",
    body: "A harbour in fog, a school by the sea, a lantern gone dark, a train under rising water. Each original world comes with its own art and a chosen set of plugins. Where will you begin?",
    list: [
      {
        id: "mistport",
        name: "Mistport: Quiet Fog",
        genre: "Harbor-Noir Mystery",
        summary:
          "In Mistport the morning greeting is “Quiet fog.” At dusk on the pier, Su Yao shows you half a letter. The Guildmaster wrote that he was going down to the Undertow. When he left, it was under water. The tide bell strikes three times. The sailors have scarcely turned back to their ropes when it strikes a fourth.",
      },
      {
        id: "haruka-academy",
        name: "Harukaze Academy: Salt Air, April",
        genre: "Coastal School Story",
        summary:
          "From your new desk at Harukaze, you can watch the ferries cross the harbor. Three weeks till the spring festival. Mio offers to show you around after school. Behind her, Rin holds up a reporter’s notebook and mouths one word: Lunch.",
      },
      {
        id: "lantern-barrow",
        name: "Lantern Barrow: Elegy of Greyreed",
        genre: "Folk-Fantasy Crawl",
        summary:
          "Every child in Greyreed knows to stay off the hill after dark and fetch a grown-up if the lantern goes out. Three nights ago it did. Its keeper took her own lamp through the bronze doors and never came home. Now the miller’s daughter hears singing under the hill. She knows the name in the song. It was her grandfather’s.",
      },
      {
        id: "last-train",
        name: "Last Train Under Calder",
        genre: "Urban Blackout Drama",
        summary:
          "At 23:47 on a Sunday in November, the last Line 4 train stops beneath the river. Control says help is coming from Wharf Street. Kit hands you his phone: a photo from the group chat, dark water up to the ticket gates. You’re off duty, but you’re still wearing the jacket. Half the carriage is looking at you.",
      },
    ] satisfies WorldCopy[],
  },
  downloads: {
    title: "Pack for your next story.",
    body: "Pick a macOS or Windows build from any device—download it now, or copy the link for later.",
    loading: "Looking up the latest release…",
    unavailable:
      "Downloads could not be listed. Find available files on GitHub Releases.",
    releases: "All releases & checksums",
    trial:
      "Not ready to install? Play the web trial at demo.covel.cc with a temporary API key: your saves and key stay in your browser.",
    copy: "Copy link",
    copied: "Link copied",
    copyFailed: "Copy unavailable. Right-click the download link to copy it.",
    installer: "Installer",
    archive: "ZIP archive",
    portable: "Portable EXE",
    installerRecommended: "Recommended",
    action: "Download",
    macInstallerHelp: "Open the DMG, then drag Covel into Applications.",
    macArchiveHelp: "Extract the archive to get Covel.app.",
    installerHelp:
      "Install once and launch normally. The recommended choice for everyday use.",
    checking: "Checking availability…",
    notPublished: "Not included in the current release",
    notConfirmed: "Availability could not be confirmed",
    recommended: "Your system",
    missing: "No build listed for this system. Check GitHub Releases.",
  },
  footer: {
    license: "MIT licensed · Covel contributors",
    docs: "Docs",
    changelog: "Changelog",
    source: "Source",
  },
};

export type Copy = typeof en;

const zh: Copy = {
  preview: previewZh,
  journey: journeyZh,
  workbench: workbenchZh,
  creation: creationZh,
  extensions: extensionsZh,
  ecosystem: ecosystemZh,
  meta: {
    docsPath: "",
    title: "Covel · 一切皆可插拔，每个世界都属于你",
    description:
      "Covel 是插件驱动的开源交互式叙事框架，支持舞台、跑团与阅读模式，原生多语言，所有插件与世界皆可自定义。",
  },
  nav: {
    features: "核心架构",
    plugins: "插件体验",
    create: "创作",
    worlds: "世界",
    docs: "文档",
    download: "下载",
    languageLabel: "语言",
    menu: "菜单",
    quick: "快速导航",
    toLight: "切换到浅色主题",
    toDark: "切换到深色主题",
  },
  hero: {
    badge: "开源 · 抢先体验",
    tagline: "插件组成玩法，世界包装载故事。",
    lead: "写下属于你的",
    modes: [
      {
        visual: "stage",
        word: "视觉小说",
        body: "海风翻过书页，熟悉的身影走进画面。在逐句展开的对白里，选一句回答，让相遇有了下一章。",
        alt: "Covel 的舞台画面",
      },
      {
        visual: "tabletop",
        word: "跑团冒险",
        body: "提灯照亮墓门，骰子落定悬念。分配属性、备好背包，在清晰的规则里冒险；每一次检定，都有迹可循。",
        alt: "跑团游戏里的任务、背包与好感",
      },
      {
        visual: "story",
        word: "互动小说",
        body: "一封来信，一句承诺，都可能让故事转向。循着线索前行，或走向另一条路；你做过的选择，渐渐成为世界的往事。",
        alt: "Covel 的阅读画面",
      },
      {
        visual: "survival",
        word: "生存沙盒",
        body: "末班车停在河底隧道，水正在上涨。照明、车门和无线电共用一块电池。判断哪条消息可信，带着车里的人寻找出路。",
        alt: "《十一月的末班车》的水位、电池与逃生抉择",
      },
    ],
    modesLabel: "玩法",
    primary: "下载",
    primaryFor: { mac: "下载 macOS 版", windows: "Windows 安装版（推荐）" },
    otherPlatforms: "全部下载",
    pause: "暂停演示",
    play: "继续演示",
    zip: "ZIP 版 · 解压一次，免安装",
    zipHelp:
      "免安装。右键“全部解压缩”一次即可，之后直接运行文件夹内的 Covel.exe（请勿删除同目录文件）。",
    portable: "自解压 EXE · 免安装",
    portableHelp:
      "单文件版每次启动都会重新解压，启动稍慢；经常使用建议选 ZIP 版。",
    openHelp: {
      mac: {
        summary: "macOS 提示“已损坏，无法打开”？",
        body: "应用没有损坏。安装包没有签名和公证，macOS 会拦截浏览器下载的应用。点“取消”，把 Covel 拖进“应用程序”，在终端运行下面这行，再重新打开：",
      },
      windows: {
        summary: "Windows 提示“已保护你的电脑”？",
        body: "安装包没有签名，Microsoft Defender SmartScreen 第一次运行时会拦截。点“更多信息”，再点“仍要运行”。如果浏览器拦下了下载，先在下载列表里选择“保留”。",
      },
    },
    trial: "在浏览器里玩",
    secondary: "查看源码",
    note: "macOS（Apple 芯片）和 Windows x64，也可以自带 API 密钥在浏览器里玩 · MIT 许可",
  },
  pillars: foundationsZh,
  rack: {
    label: "世界插件组合 · 节选",
    packs: {
      stage: "遥风学园 · 视觉小说",
      tabletop: "提灯冢 · 经典跑团",
      story: "经典故事",
      survival: "十一月的末班车 · 生存沙盒",
    },
    names: {
      narrator: "讲述者",
      "chat-mode-narrator": "聊天式讲述",
      "scene-stage": "舞台画面",
      "character-blueprint": "人物档案",
      "branch-reply": "备选回复",
      "tabletop-rules": "属性判定",
      "dice-check": "骰子判定",
      "core-quest": "任务日志",
      inventory: "背包",
      affinity: "好感度",
      "npc-graph": "人物关系",
      codex: "图鉴",
      "story-events": "隐藏剧情",
      guide: "行动建议",
      "living-world-rules": "世界规则",
      memory: "故事记忆",
      "world-time": "世界时间",
      "world-init": "世界状态",
      "world-flow": "故事流程",
      soundtrack: "配乐",
    },
  },
  worlds: {
    eyebrow: "内置世界",
    title: "四个世界，四种启程。",
    body: "雾里的港口，海边的学园，熄灭的提灯，困在涨水隧道里的列车。每个原创世界都备好了美术与插件。你想从哪一页开始？",
    list: [
      {
        id: "mistport",
        name: "雾港：雾静之时",
        genre: "雾海暗黑探案",
        summary:
          "在雾港，迎面碰见熟人，不说早，说「雾静」。黄昏的栈桥上，苏窈把半封信递给你。齐老说他去了下潮区，可他走的时候，那里还在水下。报潮的钟一连敲了三下。水手们还没拿起手里的活，第四声又响了。",
      },
      {
        id: "haruka-academy",
        name: "遥风学园：海风与四月",
        genre: "海滨青春物语",
        summary:
          "你转来遥风学园的那天，离学园祭还有二十一天。从新座位望出去，渡轮正慢慢驶过港湾。澪问你放学后要不要一起走走。她身后的凛举了举采访本，用口型说：午休。",
      },
      {
        id: "lantern-barrow",
        name: "提灯冢：灰苇挽歌",
        genre: "民俗地城跑团",
        summary:
          "灰苇村的孩子都知道：天黑别上山，灯灭了，要去叫大人。三天前，守灯人提着自己的油灯进了青铜墓门，再没回来。磨坊主的女儿说，这几夜有人在地底唱歌。她听得出，唱的是她过世的祖父的名字。",
      },
      {
        id: "last-train",
        name: "十一月的末班车",
        genre: "暗夜都市群像",
        summary:
          "十一月的一个星期天，23:47。四号线末班车停在河底。调度说救援正从码头街赶来，基特却递来一张群里转发的照片：站厅里，黑水漫到闸机。你早就下班了，可身上还穿着那件反光外套。半车人都在看你。",
      },
    ],
  },
  downloads: {
    title: "下一段故事，就此启程。",
    body: "无论你此刻用哪台设备，都可以先下载 macOS 或 Windows 安装包，或复制链接稍后再装。",
    loading: "正在获取最新版本…",
    unavailable: "暂时无法列出下载文件，请前往 GitHub Releases 查看可用版本。",
    releases: "全部版本与校验文件",
    trial:
      "还不想安装？在 demo.covel.cc 用一个临时 API 密钥直接在浏览器里玩，存档和密钥都留在你的浏览器里。",
    copy: "复制链接",
    copied: "链接已复制",
    copyFailed: "无法自动复制，请右键下载链接并复制链接地址。",
    installer: "安装版",
    archive: "ZIP 压缩包",
    portable: "便携版 EXE（自解压）",
    installerRecommended: "推荐",
    action: "下载",
    macInstallerHelp: "打开 DMG，将 Covel 拖入“应用程序”。",
    macArchiveHelp: "解压后即可获得 Covel.app。",
    installerHelp: "安装后正常启动，适合日常使用。",
    checking: "正在确认是否可下载…",
    notPublished: "当前版本未提供",
    notConfirmed: "暂时无法确认是否可下载",
    recommended: "当前系统",
    missing: "此版本未列出该系统的文件，请查看 GitHub Releases。",
  },
  footer: {
    license: "MIT 许可 · Covel 贡献者",
    docs: "文档",
    changelog: "更新日志",
    source: "源码",
  },
};

export const COPY: Record<Lang, Copy> = { en, zh };

const STORAGE_KEY = "covel-site:lang";

function isLang(value: unknown): value is Lang {
  return (LANGS as readonly unknown[]).includes(value);
}

/** `?lang=` wins, then the visitor's earlier choice, then the browser. */
export function initialLang(): Lang {
  if (typeof window === "undefined") return "en";
  const fromQuery = new URLSearchParams(window.location.search).get("lang");
  if (isLang(fromQuery)) return fromQuery;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isLang(stored)) return stored;
  } catch {
    // Storage can be blocked; fall through to the browser language.
  }
  for (const tag of navigator.languages ?? [navigator.language]) {
    try {
      const language = new Intl.Locale(tag).language;
      const match = LANGS.find((lang) => LANGUAGES[lang].match === language);
      if (match) return match;
    } catch {
      // An invalid tag says nothing; try the next one.
    }
  }
  return "en";
}

export function rememberLang(lang: Lang): void {
  const url = new URL(window.location.href);
  url.searchParams.set("lang", lang);
  window.history.replaceState(null, "", url);
  try {
    window.localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // Not remembered; the page still switches.
  }
}
