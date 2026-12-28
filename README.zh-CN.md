# Covel

**开源的 AI RPG 工作室与模块化叙事引擎。用插件自由组装玩法，用世界包交付完整设定。**

[English](README.md) · **简体中文**

[![Version](https://img.shields.io/badge/version-v0.1.0--rc1-8b5cf6)](https://github.com/ackness/covel/releases)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-0b7285?logo=readthedocs&logoColor=white)](https://deepwiki.com/ackness/covel)

[![Covel 演示：挑选世界、推进回合，并在阅读与舞台模式间切换](docs/images/demo.gif)](https://covel.cc/)

**[▶ 在 covel.cc 观看完整演示](https://covel.cc/)** · **[🎮 在 demo.covel.cc 浏览器直接体验](https://demo.covel.cc/)** · **[⬇ 下载桌面版](https://github.com/ackness/covel/releases)** · **[📖 文档中心](docs/start/quickstart.md)**

Covel 把极简内核、可替换插件与开箱即用的互动界面结合在一起，既能玩跑团地城、暗黑探案与视觉小说，也方便自己搭建新世界、主题和玩法规则。支持桌面端、网页端、命令行与 Docker，自带模型即可在本地游玩。

![Covel 世界选择首页：全幅插画、角色阵容预览与一键开局](docs/images/home.jpg)

## 两种游玩视图

任意一局中都可以随时切换**舞台模式**与**阅读模式**，两种视图都支持明暗双色主题与循环环境音。

| 舞台模式（视觉小说） | 阅读模式（互动小说与跑团） |
| :---: | :---: |
| ![遥风学园舞台模式：海边教室场景、角色立绘与对话](docs/images/stage-haruka.jpg) | ![雾港阅读模式：沉浸正文、角色头像对白、行动指引与侧栏面板](docs/images/read-mistport.jpg) |
| 全幅场景背景、当前说话角色高亮立绘、环境音控制与沉浸全屏。 | 舒适的阅读排版、角色头像对白、行动指引、检定回执，以及可调节或浮动的侧栏面板。 |

## 四个世界，四种美术语言

内置的四个双语世界各自配有独立视觉主题与原创无缝循环环境音（`.ogg`），同时支持深色与浅色切换；你也可以在**设置 → 外观**中随时混搭或自定义主题。

| 雾港 · 深色 | 提灯冢 · 深色 | 十一月的末班车 · 浅色 | 遥风学园 · 浅色 |
| :---: | :---: | :---: | :---: |
| ![雾港：雾静之时（水墨深色主题）](docs/images/read-mistport.jpg) | ![提灯冢：灰苇挽歌（提灯纪事深色主题）](docs/images/read-lantern.jpg) | ![十一月的末班车（现代编辑浅色主题）](docs/images/read-last-train.jpg) | ![遥风学园：海风文化祭（海风舞台浅色主题）](docs/images/stage-haruka.jpg) |
| 港口迷雾探案，含潮汐时钟、线索图鉴与势力博弈。 | 经典跑团地城，含购点建角、检定回执与战术遭遇战。 | 现代灾变求生，以浅色纪实排版呈现时间线与危机时钟。 | 海边校园视觉小说，含昼夜场景切换与角色好感。 |

主题包仅由纯 CSS 与 JSON 构成（不含任何脚本），可同时调整配色、版式与排版，并内置四层安全模式兜底，防止异常样式遮挡界面。详见[主题包指南](docs/themes.md)。

## 核心能力

- **按需组合玩法，边玩边改** —— 内置 8 套玩法预设（故事、跑团、视觉小说、编年史、群像、主持人、旁观、极简）与 5 种叙事模式；游玩途中也能随时增减插件或扩展，不中断当前剧情。
- **完整的 RPG 与世界状态系统** —— 预掷骰检定与可视化回执、战术战斗、含隐藏分支的任务线、背包与装备、可缩放拖拽的人物/势力关系图、世界时钟、自然语言持续状态，以及可选的自主角色代理。
- **非线性剧情树** —— 支持撤销、原地改写发言、并排对比多版回复、回溯到任意节点、从任意步骤派生独立新存档，以及跨压缩章节的全文历史检索。
- **内置创作工坊与沙箱插件** —— 在应用内直接对话创作、二创、实时预览并校验世界包、主题包和插件，也可从目录或 GitHub 一键安装社区资源包。外部插件需经明确授权，并在 QuickJS 沙箱中隔离运行。
- **接入任意模型，本地数据优先** —— 不配模型也能先试玩，或随时在**设置 → 模型**中接入 OpenAI、Anthropic、Google、OpenRouter、DeepSeek、通义千问、Vercel AI Gateway、Ollama 及任意 OpenAI 兼容接口；按需开启语音朗读、语音输入与持久化场景配图。个人存档默认保存在 `~/.covel/` 的本地 SQLite，自托管可选 PostgreSQL，公开试玩模式则保存在浏览器本地。
- **多端运行，内置四种语言** —— 提供 macOS（Apple Silicon）与 Windows x64 桌面版（内置启动闪屏、便携模式，支持在 GitHub 与自定义 CDN 间切换增量/全量更新）、浏览器存档的公开试玩模式、命令行终端游玩与 Docker 部署，界面内置简中、英文、日语与俄语。

## 内置世界

- **雾港：雾静之时** —— 每次退潮都会重塑海底遗迹的浓雾港城；在潮汐时钟、暗流势力与失踪谜团中追查真相。
- **提灯冢：灰苇挽歌** —— 灰苇村山巅的古灯熄灭了三夜；完成购点建角、举起油灯推开青铜墓门，在掷骰与战术战斗中寻找守灯人。
- **十一月的末班车** —— 风暴潮令全城停电，四号线末班车停在河底隧道正中；盯着不断上涨的积水与有限电量，带领车厢里的乘客脱困。
- **遥风学园：海风文化祭** —— 距离海风文化祭只剩两周；在海边教室、放学后的走廊传言与海堤黄昏之间，为社团保住活动室。

## 快速开始

### 在浏览器里直接体验

打开 **[demo.covel.cc](https://demo.covel.cc/)** 即可免安装试玩——存档保存在你的浏览器本地，也可按需填入自己的 API 密钥。

### 下载桌面版

前往 **[GitHub Releases](https://github.com/ackness/covel/releases)** 下载 macOS（Apple Silicon）或 Windows x64 安装包与便携版。个人存档、模型配置与扩展包统一保存在 `~/.covel/`（Windows 便携版旁存在 `covel-data/` 目录时自动启用随身模式）。

### 源码运行或 Docker 部署

需要 Node 26 与 pnpm：

```sh
pnpm install
pnpm --dir web-ui install && pnpm --dir web-ui run build
node web/serve.ts        # 打开 http://localhost:3300
```

使用 Docker 快速启动公开试玩服务：

```sh
docker build -t covel .
docker run --rm -p 127.0.0.1:3300:3300 -e COVEL_PUBLIC_MODEL_ORIGINS=default covel
```

打开后可立即试玩，或在**设置 → 模型**中填入你的模型接口。偏好终端体验？运行 `node cli/play.ts`（查看世界、玩法预设与恢复存档参数请运行 `node cli/play.ts --help`）。服务端参数、环境变量、`.env.example`、PostgreSQL 存储、私有容器部署、反向代理与更新源说明，见 **[部署与配置文档](docs/deployment.md)**。

## 创作与扩展

- **创作工坊（Pack Studio）** —— 从首页进入工坊，通过对话创作、实时预览并保存世界包、主题包与插件。
- **[快速开始与玩法指南](docs/start/quickstart.md)** —— 核心概念、[8 套预设与 5 种叙述者](docs/start/gameplay.md)，以及完整机制分册（[数值/剧情/时间](docs/mechanics/state-and-plot.md)、[检定/战斗](docs/mechanics/checks-and-combat.md)、[物品/图鉴/关系](docs/mechanics/world-systems.md)、[场景/配乐/媒体](docs/mechanics/stage-and-media.md)、[语义代理/自主角色](docs/mechanics/agents-and-actors.md)）。
- **[世界包创作指南](docs/authors.md)** —— `world.json` 字段、多语言拆分、扩展包、防剧透与 [`templates/world/`](templates/world/)。
- **[沙箱插件开发](docs/plugins.md)** —— 从 [`templates/plugin/`](templates/plugin/) 起步，覆盖契约、视图、`form` 表单块与 QuickJS 沙箱。
- **[主题包与安全模式](docs/themes.md)** —— 用纯 CSS、声明式控件与 `data-slot` 钩子定制深浅双色外观。
- **[安装与创作资源包](docs/packs.md)** —— 创作工坊、对话生成世界、世界编辑器与社区目录规范。
- **[插件与 CLI 参考](docs/reference/plugins.md)** —— 全部 35 个官方插件、三方可见性矩阵，以及 [CLI、模型与存档](docs/reference/cli-and-models.md)。
- **[部署与更新源](docs/deployment.md)** —— Docker、PostgreSQL、Render Blueprint 与[更新日志/更新源说明](docs/updates.md)。
- **官方社区目录** —— 浏览或投稿资源包：[covel-plugins](https://github.com/covel-ai/covel-plugins) · [covel-worlds](https://github.com/covel-ai/covel-worlds)。

架构设计、接口规范与工程实践见 [dev/design.md](dev/design.md)、[dev/spec.md](dev/spec.md) 与 [dev/practices.md](dev/practices.md)。

## 许可证

[MIT](LICENSE)。内置字体保留 `themes/` 下各自的 SIL Open Font License (OFL) 许可文件。
