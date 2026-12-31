# Covel

**MIT 开源的下一代 AI 酒馆与模块化 RPG 叙事引擎：外部玩法跑在零网络沙箱插件里，AI Agent 可直接创作便携世界包，软件本身免费开源、完全可自部署。**

[English](README.md) · **简体中文**

[![Version](https://img.shields.io/badge/version-v0.1.0--rc1-8b5cf6)](https://github.com/ackness/covel/releases)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-0b7285?logo=readthedocs&logoColor=white)](https://deepwiki.com/ackness/covel)

[![Covel 演示：挑选世界、推进回合，并在阅读与舞台模式间切换](docs/images/demo.gif)](https://covel.cc/)

**[▶ 在 covel.cc 观看完整演示](https://covel.cc/)** · **[🎮 在 demo.covel.cc 浏览器直接体验](https://demo.covel.cc/)** · **[⬇ 下载桌面版](https://github.com/ackness/covel/releases)** · **[📖 中文文档](docs/zh/start/quickstart.md)**

Covel 把极简的三概念内核（`plugin` · `contract` · `step`）与开箱即用的互动界面结合在一起，覆盖跑团地城、暗黑探案与视觉小说。外部规则插件运行在零网络 QuickJS WASM 沙箱中，每一步状态变更与剧情输出原子化写入分支树；整套代码采用 MIT 协议，支持本地运行与自托管，由你自行接入本地或云端模型。

![Covel 世界选择首页：全幅插画、角色阵容预览与一键开局](docs/images/home.jpg)

## 核心设计特点

| 维度 | Covel 的实现方式 |
| --- | --- |
| **MIT 开源与自部署** | 主项目采用 **MIT 协议**（内置字体保留 `themes/` 下各自的 SIL OFL 许可）。软件免费且本地优先，可通过桌面端、Web、CLI 或 Docker 自托管，支持 SQLite 与 PostgreSQL，自行接入本地模型（如 Ollama）或第三方模型接口。 |
| **外部插件安全沙箱** | 官方内置插件随宿主加载；**外部插件**未授权前绝不导入，授权时把代码模块、`texts/`、所申请的 `uses` 契约及可选 `slot` 一并绑定到 **SHA-256 摘要**，运行时进入**零网络 QuickJS WASM 沙箱**（每次调用独立快照，限制 CPU 与内存）。 |
| **原子化步骤与分支** | 每个提交的 **step** 都把状态变更与剧情输出一并落盘（一次玩家操作若触发接棒，可能产生多个分别提交的 step）。撤销、改写、并排对比回复和派生新存档时，骰子检定、背包与任务状态都能同步还原。 |
| **前缀缓存友好架构** | 系统设定、世界书与工具在开局固定，动态事实仅以 `[facts]` 增量追加到最新回合，直到触发章节压缩才更新前缀。开启开发者模式后，在**设置 → 开发者**打开或刷新即可查看汇总与单次模型调用的缓存命中占比和费用（取决于模型商返回的 usage）。 |
| **双模视图与安全主题** | 启用了场景卡片的世界可在局内切换**舞台模式（VN）**与**阅读模式（RPG）**。主题包仅含 **纯 CSS 与 JSON（零脚本）**，配四层安全模式（`?safe=1`、2 秒内连按 5 次 `Escape`、外部主题 15 秒试用确认、300ms 可见性哨兵）。 |
| **极简插件与 Agent 友好** | 世界清单与插件设置均由 Zod / JSON Schema 校验。可在应用内通过**创作工坊（Pack Studio）**对话生成，也可把 `docs/zh/authors.md`、`docs/zh/plugins.md` 及仓库内置的 `create-world` / `create-plugin` 技能交给 Coding Agent，用 `covel pack check <目录>` 离线验证。 |
| **原生多语言架构** | 界面内置**简体中文、英文、日语、俄语**（ICU MessageFormat），故事语言与阅读界面语言相互独立；内置世界内容提供英中双语（其他语言回退到英文），新增语言只需补充数据文件。 |

## 两种游玩视图

在启用了场景卡片的世界里，局内可随时切换**舞台模式**与**阅读模式**，两种视图都支持明暗双色主题与循环环境音。

| 舞台模式（视觉小说） | 阅读模式（互动小说与跑团） |
| :---: | :---: |
| ![遥风学园舞台模式：海边教室场景、角色立绘与对话](docs/images/stage-haruka.jpg) | ![雾港阅读模式：沉浸正文、角色头像对白、行动指引与侧栏面板](docs/images/read-mistport.jpg) |
| 全幅场景背景、当前说话角色高亮立绘、环境音控制与沉浸全屏。 | 舒适的阅读排版、角色头像对白、行动指引、检定回执，以及可调节或浮动的侧栏面板。 |

## 插件极简编写，对开发者与 AI Agent 同样友好

Covel 内核只有三个概念：**插件（plugin）**、**契约（contract）**、**步骤（step）**。一个完整的外部插件由 `plugin.json` 清单、一份 TypeScript 代码和多语言 `texts/` 组成，不需要写框架钩子或胶水层。下面是 [`templates/plugin/index.ts`](templates/plugin/index.ts) 的完整起步模板：

```ts
import { z } from "zod";
import { definePlugin, every, view } from "#kernel";
import { after } from "#contracts/after";
import { changes } from "#contracts/changes";
import { values } from "#contracts/values";

export default definePlugin({
  id: "ann.clock",
  state: { day: z.int().default(1) },
  uses: { listeners: every(changes) },
})
  .provide(values, {
    values: async (_, ctx) => ({ day: await ctx.state.get("day") }),
  })
  .provide(after, {
    async after({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      const before = await ctx.state.get("day");
      const now = before + 1;
      await ctx.state.set("day", now);
      for (const listener of ctx.use.listeners) await listener.changed({ id: "day", before, now });
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const text = { key: "today", values: { day: await ctx.state.get("day") } };
      return [{ place: "panel" as const, block: { type: "text" as const, text } }];
    },
  });
```

- **默认不信任外部代码**：列出资源包时只读数据，未授权前绝不加载代码；确认所申请契约、可选槽位并记录 SHA-256 摘要后，代码才在无文件系统、无外网权限的 QuickJS 沙箱中执行。
- **Agent 原生工作流**：你可以直接在应用内用**创作工坊（Pack Studio）**对话生成，也可以把[世界包指南](docs/zh/authors.md)、[插件指南](docs/zh/plugins.md)或仓库自带的 `.claude/skills/{create-world,create-plugin}` 交给你的 Coding Agent，再用 `covel pack check <目录>` 离线跑通全部语言的开场校验。

## 四个世界，四种美术语言

内置的四个双语世界各自配有独立视觉主题与原创无缝循环环境音（`.ogg`），同时支持深色与浅色切换；你也可以在**设置 → 外观**中随时混搭或自定义主题。

| 雾港 · 深色 | 提灯冢 · 深色 | 十一月的末班车 · 浅色 | 遥风学园 · 浅色 |
| :---: | :---: | :---: | :---: |
| ![雾港：雾静之时（水墨深色主题）](docs/images/read-mistport.jpg) | ![提灯冢：灰苇挽歌（提灯纪事深色主题）](docs/images/read-lantern.jpg) | ![十一月的末班车（现代编辑浅色主题）](docs/images/read-last-train.jpg) | ![遥风学园：海风文化祭（海风舞台浅色主题）](docs/images/stage-haruka.jpg) |
| 港口迷雾探案，含潮汐时钟、线索图鉴与势力博弈。 | 经典跑团地城，含购点建角、检定回执与战术遭遇战。 | 现代灾变求生，以浅色纪实排版呈现时间线与危机时钟。 | 海边校园视觉小说，含昼夜场景切换与角色好感。 |

主题包仅由纯 CSS 与 JSON 构成（不含任何脚本），可同时调整配色、版式与排版，并内置四层安全模式防止异常样式遮挡界面。详见[主题包指南](docs/zh/themes.md)。

## 核心能力

- **按需组合玩法，边玩边改** —— 内置 36 个官方插件、8 套玩法预设（故事、跑团、视觉小说、编年史、群像、主持人、旁观、极简）与 5 种叙事模式，支持声明式选项布局（`grid` 网格、`hand` 手牌、`spatial` 空间地图）及按契约替换玩法槽位（如开局或局内切换战斗插件）。
- **完整的 RPG 与世界状态系统** —— 预掷骰检定与可视化回执、战术战斗、含隐藏分支与截止期限的任务线、背包与装备、可缩放拖拽的人物/势力关系图、世界时钟、自然语言持续状态（`watch`）、按目击者隔离信息的群像叙事，以及可选的自主角色代理。
- **非线性剧情树** —— 支持撤销已提交步骤、原地改写发言、并排对比多版回复、回溯到任意节点、从任意步骤派生独立新存档，以及跨压缩章节的全文历史检索。
- **面向前缀缓存的叙事与模型分流** —— 叙述者默认做一次不带工具的长文本流式输出，再由短上下文的记账员（`review@1`）事后更新状态；叙述、裁决、语音、转写和配图可分别指定不同模型，开启开发者模式后可在**设置 → 开发者**查看汇总与单次调用的缓存命中占比、耗时与估算费用。
- **免费自托管，接入任意模型** —— 不配密钥也能离线试玩，或随时在**设置 → 模型**中接入 OpenAI、Anthropic、Google、OpenRouter、DeepSeek、通义千问、Vercel AI Gateway、本地 Ollama 及任意 OpenAI 兼容接口（第三方模型服务按各供应商标准计费）。个人存档默认保存在 `~/.covel/` 的本地 SQLite，自托管可选 PostgreSQL，公开试玩模式（`--public`）保存在浏览器本地 IndexedDB。
- **多端运行，原生四语支持** —— 提供 macOS（Apple Silicon）与 Windows x64 桌面版（内置启动闪屏、便携模式，支持在 GitHub 与自定义 CDN 间切换更新源）、独立无前端 `covel` CLI（交互终端、单步 `--json` 命令、常驻 NDJSON `--stdio` 协议，以及覆盖全部插件的 `inspect`/`call` 契约直调）与 Docker 镜像，界面内置简中、英文、日语与俄语。

## 内置世界

- **雾港：雾静之时** —— 每次退潮都会重塑海底遗迹的浓雾港城；在潮汐时钟、暗流势力与失踪谜团中追查真相。
- **提灯冢：灰苇挽歌** —— 灰苇村山巅的古灯熄灭了三夜；完成购点建角、举起油灯推开青铜墓门，在掷骰与战术战斗中寻找守灯人。
- **十一月的末班车** —— 风暴潮令全城停电，四号线末班车停在河底隧道正中；盯着不断上涨的积水与有限电量，带领车厢里的乘客脱困。
- **遥风学园：海风文化祭** —— 距离海风文化祭只剩两周；在海边教室、放学后的走廊传言与海堤黄昏之间，为社团保住活动室。

## 快速开始

### 在浏览器里直接体验

打开 **[demo.covel.cc](https://demo.covel.cc/)** 即可免安装试玩——存档保存在浏览器本地，也可按需填入自己的 API 密钥。

### 下载桌面版

前往 **[GitHub Releases](https://github.com/ackness/covel/releases)** 下载 macOS（Apple Silicon）或 Windows x64 安装包与便携版。个人存档、模型配置与扩展包统一保存在 `~/.covel/`（Windows 便携版旁存在 `covel-data/` 目录时自动启用随身模式）。

### 独立安装无前端 CLI

在 Linux 或 macOS 上一键安装不含前端的纯核心 `covel` CLI（本机缺 Node 26 时自动安装隔离版本，存档统一保存在 `~/.covel/`）：

```sh
curl -fsSL https://raw.githubusercontent.com/ackness/covel/main/install.sh | bash
covel --demo --new --world mistport --language zh
```

不依赖浏览器或代理脚本，即可在终端或自动化脚本里直接发现并调用任意官方或外部沙箱插件契约，也可用同一套 `~/.covel/`（或 `--home <dir>`）为桌面版、本地网页版和 Docker 管理插件与标准 Agent Skills：

```sh
covel config                                       # 查看生效路径、模型、来源与 Agent Skills 状态
covel plugin add atlas && covel plugin trust covel.atlas
covel init world ./my-world                        # 创建示例世界包并附带 .agents/skills/
covel new --world mistport --game smoke --demo --json
covel inspect --game smoke --json
covel call check@1/roll dice=2d6 --game smoke --json
covel play --game smoke --demo --stdio             # 面向 Agent 与外部 TUI 的常驻 NDJSON v1 模式
```

### 源码运行或 Docker 自部署

需要 Node 26 与 pnpm：

```sh
pnpm install
pnpm --dir web-ui install && pnpm --dir web-ui run build
node web/serve.ts        # 打开 http://localhost:3300
```

使用 Docker 快速启动浏览器存盘的公开试玩服务：

```sh
docker build -t covel .
docker run --rm -p 127.0.0.1:3300:3300 -e COVEL_PUBLIC_MODEL_ORIGINS=default covel
```

公开模式下，`default` 提供 DeepSeek、OpenAI、Anthropic、Google、OpenRouter、Groq 以及千问、GLM、MiniMax 的订阅入口。请先核对[套餐限制和授权要求](docs/zh/deployment.md)。改为 `custom,relay` 后，访客可自定义公网 HTTPS 地址，也可通过浏览器连接本机和局域网模型。

打开后可立即试玩，或在**设置 → 模型**中填入你的模型接口。在源码目录偏好终端体验？执行 `export PATH="$PWD/bin:$PATH"` 后直接运行 `covel`（通过 `covel --help` 查看 REPL、`--stdio`、`inspect`、`call` 与 `pack` 子命令；也兼容 `node cli/play.ts`）。服务端参数、密码保护、`.env.example`、PostgreSQL 存储、私有容器部署、反向代理与更新源说明，见 **[部署与配置文档](docs/zh/deployment.md)**。

## 创作与扩展

- **创作工坊（Pack Studio）** —— 从首页进入工坊，通过对话创作、实时预览并保存世界包、主题包与插件。
- **[快速开始与玩法指南](docs/zh/start/quickstart.md)** —— 核心概念、[8 套预设与 5 种叙述者](docs/zh/start/gameplay.md)，以及完整机制分册（[数值/剧情/时间](docs/zh/mechanics/state-and-plot.md)、[检定/战斗](docs/zh/mechanics/checks-and-combat.md)、[物品/图鉴/关系](docs/zh/mechanics/world-systems.md)、[场景/配乐/媒体](docs/zh/mechanics/stage-and-media.md)、[语义代理/自主角色](docs/zh/mechanics/agents-and-actors.md)）。
- **[世界包创作指南](docs/zh/authors.md)** —— `world.json` 字段、多语言拆分、扩展包、防剧透与 [`templates/world/`](templates/world/)。
- **[沙箱插件开发](docs/zh/plugins.md)** —— 从 [`templates/plugin/`](templates/plugin/) 起步，覆盖契约、视图、声明式选项布局、`form` 表单块与 QuickJS 沙箱。
- **[主题包与安全模式](docs/zh/themes.md)** —— 用纯 CSS、声明式控件与 `data-slot` 钩子定制深浅双色外观。
- **[安装与创作资源包](docs/zh/packs.md)** —— 创作工坊、对话生成世界、世界编辑器与社区目录规范。
- **[插件与 CLI 参考](docs/zh/reference/plugins.md)** —— 全部 36 个官方插件、三方可见性矩阵，以及 [CLI、模型与存档](docs/zh/reference/cli-and-models.md)。
- **[部署与更新源](docs/zh/deployment.md)** —— Docker、PostgreSQL、Render Blueprint 与[更新日志/更新源说明](docs/zh/updates.md)。
- **官方社区目录** —— 浏览或投稿资源包：[covel-plugins](https://github.com/covel-ai/covel-plugins)（含官方可选 `atlas`、`combat-card`、`schedules` 插件） · [covel-worlds](https://github.com/covel-ai/covel-worlds)。

架构设计、接口规范与工程实践见 [dev/design.md](dev/design.md)、[dev/spec.md](dev/spec.md) 与 [dev/practices.md](dev/practices.md)。

## 许可证

[MIT](LICENSE)。内置字体保留 `themes/` 下各自的 SIL Open Font License (OFL) 许可文件。
