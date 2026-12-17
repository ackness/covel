# Covel

**可组合的智能体 AI RPG 框架与游玩工作室。插件组装玩法，世界包交付设定。**

[English](./README.md) · **简体中文**

[![Version](https://img.shields.io/badge/version-v0.0.59-8b5cf6)](./docs/CHANGELOG.md#0059---2026-12-17)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Stage](https://img.shields.io/badge/stage-early--access-orange)](./docs/CHANGELOG.md)
[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-0b7285?logo=readthedocs&logoColor=white)](https://deepwiki.com/ackness/covel)

[![Covel 演示：挑选世界、在掷骰判定后写出的一回合，以及舞台模式 —— 更多内容见 covel.cc](./.assets/images/demo.gif)](https://covel.cc/)

**[▶ 在 covel.cc 观看完整演示](https://covel.cc/)** · **[🎮 在 demo.covel.cc 直接用浏览器玩](https://demo.covel.cc/)** · **[📖 文档](https://covel.cc/docs/)**

Covel 既是一套开箱即玩的 AI RPG 工作室，也是一个模块化开源框架：NPC 关系、世界图鉴、任务、背包、故事记忆、舞台调度与多媒体内容都会随回合演进。

> [!WARNING]
> **当前处于早期预览阶段（v0.0.59）**：API、世界数据格式与插件清单仍在快速演进。
>
> - **桌面端与运行环境**：当前发布未签名测试安装包（macOS Apple Silicon 13.5+ 与 Windows x64，附 `SHA256SUMS.txt` 校验；macOS 构建未公证）。源码与 Docker 部署需 Node 26.13.1。
> - **从 v0.0.58 升级**：不需要新建数据库，无破坏性变更（仍是 schema 10，浏览器存档仍是 v3 检查点）。
> - **从 v0.0.57 升级**：不需要新建数据库，但 v0.0.58 更改了检定记录和回执字段，升级前打开的检定表单需要重新打开；想用 D&D 购点建角，请新开一局「提灯冢」。
> - **从 v0.0.56 或更早版本升级**：先等后台任务结束，再备份 SQLite 或 PostgreSQL 数据库。即使从未创建过剧情分支，新版也必须使用新建的数据库（schema 10），不会迁移旧存档。保留备份，以便用旧版本继续游玩。浏览器私有存档另算：v0.0.56 的 v3 检查点可以继续使用，v0.0.55 及更早版本的存档需要重建。
> - 详见 [v0.0.59 更新日志](./docs/CHANGELOG.md#0059---2026-12-17)、[v0.0.58 破坏性变更](./docs/CHANGELOG.md#breaking-changes-in-v0058)、[v0.0.57 升级说明](./docs/CHANGELOG.md#upgrade-notes-for-v0057)与[数据、备份与升级](./docs/start/data-and-upgrade.md)。跨多版本升级时请一并对照 [`docs/CHANGELOG.md`](./docs/CHANGELOG.md) 中对应版本的说明（v0.0.42 之前版本见 [v0.0.42 升级指南](./docs/internals/upgrade-0.0.42.md)）。

## 亮点

- 🎭 **舞台模式** —— 全屏视觉小说：场景背景、角色立绘、打字机对话框与选择肢浮层。背景来自世界包的场景图；没有对应场景图的地点显示世界主图。社区生图插件提供独立的剧情插画与画廊流程，见[图像生成](./docs/reference/image-generation.md)。
- ⚙️ **可组合的插件 runtime** —— 在一条能力驱动的管线中组合 LLM agent、确定性函数、UI 面板、数据 schema、事件和生命周期 hook。
- 🎲 **内置 RPG 玩法** —— 预掷骰判定（可视化回执）、自动跟踪的任务日志、玩家可直接操作的背包、逐 NPC 好感度。全部是可选插件；世界包可以预置任务、开局装备与初始好感。
- 🧩 **插件保持可替换** —— 内核通过版本化契约和声明的输出可见性发现能力，框架代码不按具体插件 ID 分支。
- 📐 **可选配点规则** —— `tabletop-rules` 使用第三方 ZIP 包同样可用的类型化表单、校验器和确定性工具接口。两个叙事插件均支持视角设置；正文边写边流式展示，完成时替换为检查后的终稿。
- 🌍 **可移植世界包** —— 用同一套 `WorldData` 导入协议携带世界观、角色 schema、主要角色、规则、记忆块、任务、物品、立绘、场景与插件默认值。
- 🔄 **共享 WorldIR** —— 回合后先生成一次插件中立事实投影，任务、背包、好感、图鉴与关系插件复用同一份证据，不再各自重读故事。
- 🕯️ **隐藏剧情事件** —— 世界包可以携带隐藏剧情：在维度、世界时间或前置事件条件满足之前，它们不会出现在提示词、工具和公开 API 中；可选的剧情规划器还会在游玩过程中埋下后续事件。
- 🔌 **自带模型** —— OpenAI / Anthropic / DeepSeek / Qwen 模型槽位。本地优先：SQLite 落盘；Web 模式将 API 密钥存入浏览器 localStorage，桌面模式将密钥以明文保存到 `~/.covel/keys.env`。

## 两种界面模式

|                                舞台模式（视觉小说）                                 |                             阅读模式（文字）                             |
| :---------------------------------------------------------------------------------: | :----------------------------------------------------------------------: |
| ![遥风学园的舞台模式：背景、角色立绘与对话](./.assets/images/readme/stage-mode.png) | ![阅读模式：正文、判定与任务日志](./.assets/images/readme/text-mode.png) |
|                背景、立绘与打字机对话；随探索匹配世界包已有的场景图                 |    经典文字回合，内嵌行动建议与交互表单；侧栏面板由启用的插件实时更新    |

世界可声明默认视图（`defaultViewMode: stage`），游玩中可随时切换。

## 四套风格，一处切换

|                                  面板                                  |                                   书卷                                    |                               舞台                               |                                   夜幕                                    |
| :--------------------------------------------------------------------: | :-----------------------------------------------------------------------: | :--------------------------------------------------------------: | :-----------------------------------------------------------------------: |
| ![面板风格：雾港的一回合](./.assets/images/gallery/panel-mistport.jpg) | ![书卷风格：十一月的末班车](./.assets/images/gallery/book-last-train.jpg) | ![舞台风格：遥风学园](./.assets/images/gallery/stage-haruka.jpg) | ![夜幕风格：提灯冢](./.assets/images/gallery/nocturne-lantern-barrow.jpg) |
|               应用式：图标导航、带标签的选项卡片、状态条               |                  阅读优先：宋体正文、编号选项、页边批注                   |             场景优先：场景图铺满、在场角色、键帽选项             |         夜色玻璃面板：回合阶段进度条、提交脉冲、视图切换转场动画          |

风格方案改的不只是配色，还有结构和动效：导航放在哪、选项怎么画、会话怎样使用世界美术，以及回合推进时界面怎样动起来。在**设置 → 外观**里选一套；原来的几套主题成了另一种风格「经典」下的配色。方案就是主题包，可以另存为自己的，也可以导入别人的（[指南](./docs/recipes/themes.md)）。插件界面不需要知道当前是哪套方案，会自动跟随。更多实机截图（不同风格、不同世界，中英文各一套）见 [`.assets/images/gallery/`](./.assets/images/gallery/)。

## 三层怎样配合

| 层级       | 负责什么             | 常见内容                                                            |
| ---------- | -------------------- | ------------------------------------------------------------------- |
| **内核**   | 稳定原语与编排       | 调度、上下文装配、工具、提案、校验、持久化、渲染                    |
| **插件包** | 可复用的玩法行为     | agent/function runtime、UI、schema、工具、事件、投影、生命周期 hook |
| **世界包** | 可移植设定与产品组合 | 世界观、角色、规则、插件策略/设置、记忆块、WorldData、立绘、场景    |

这条边界让三者可以独立演进：世界可以换叙事者或不启用任务系统而无需修改内核；插件可以服务多个世界而无需知道世界 ID；世界作者也可以加入题材专属数据而无需 fork 插件。

## 插件是能力包

插件不一定是一个自主 agent。它可以只有一个 runtime，也可以由多个 runtime 协作；可以完全不调用 LLM，也可以只声明 UI 或数据契约。

| 形态                 | 职责                                       | 内置示例                                               |
| -------------------- | ------------------------------------------ | ------------------------------------------------------ |
| **Agent runtime**    | 用模型完成叙事或结构化抽取                 | `narrator`、`codex`、`world-ir`                        |
| **Function runtime** | 执行确定性、零 token 的游戏逻辑            | `pregame`、`inventory/ledger`、`scene-stage/cast`      |
| **混合插件包**       | 在同一个包里组合确定性函数与 agent         | `npc-graph`、`world-time`                              |
| **生命周期 hook**    | 在调度、模型、工具与提交边界执行横切策略   | `narrator`（草稿审查）、`char-creator`（角色资料保护） |
| **UI 与数据契约**    | 声明面板、记忆块、schema 或 WorldData 目标 | `memory`、`character-blueprint`                        |

根 `PLUGIN.md` 声明包 `requires` 的版本化契约，以及工具、事件、UI、设置等共享 `contributes`。其余可由加载器推导：ID 可从目录名取得，包提供各 runtime 的 `io.output.contract`，有 `function` 块的 runtime 是函数，没有的是 agent。最小的插件只是一个 `PLUGIN.md`：一句说明、一个阶段和一段提示词。单 runtime 放在明确的 `runtime` 字段中；多 runtime 包则把执行清单放在 `runtimes/*/RUNTIME.md`：

```text
plugins/npc-graph/
├── PLUGIN.md                         # package identity, contracts, contributions
└── runtimes/
    ├── rag-retriever/RUNTIME.md      # deterministic pre-turn retrieval
    └── extractor/RUNTIME.md          # post-turn relationship agent
```

两种布局不能混用。仅含 entry、Hook、UI 或数据声明的包无需 runtime。runtime 以 `io.visibility` 声明可见性，需要发布公共输出契约时使用 `io.output.contract`；agent 使用自己清单的正文作为模型指令。运行结果区分业务 `output`、显式 `effects` 和 `completion`，普通数据字段不会意外触发写入或结束 setup。作者格式和结果边界见[插件契约参考](./docs/reference/plugins.md)。

内核通过契约、类型化扩展点和公共 UI 槽位连接这些模块。叙事者、图像服务商、舞台导演或规则系统都能被替换，无需在框架里为某个插件 ID 添加特例。

扩展应按独立 community 包开发并验证安装、授权、重启和卸载，见[插件测试](./docs/plugins/testing.md)与
[玩家流程验收](./docs/internals/e2e-testing.md#发版前的玩家流程验收)。框架统一版本，插件和世界包可独立维护版本。

## 世界包让设定真正可玩

世界包是可移植的内容层。`world.yaml` 描述身份、语言、呈现方式、角色属性和期望的插件组合；`WORLD.md` 保存权威世界观；`data/world.data.yaml` 把类型化 source 映射到世界 metadata、角色、资料库、媒体索引或插件自己的 namespace。

```text
worlds/my-world/
├── world.yaml                        # identity, plugins, pluginPitch, pluginSettings
├── WORLD.md                          # canonical setting and opening premise
├── data/
│   ├── world.data.yaml               # ordered source → schema → target imports
│   ├── dimensions.yaml
│   └── rules/
├── characters/characters.json         # characters, with roleplay notes
└── media/
    ├── portraits/
    ├── scenes/
    └── presence and scene indexes
```

`plugins` 列出带 `pack:`、`plugin:`、`contract:` 前缀的引用；版本化契约负责解析依赖，玩家开局前仍可改选。`contract:action-check@1` 这样的引用声明世界请求的能力，可由任何实现该契约的插件满足。缺少可启用的提供者时，开局准备页提示缺少的功能，仍可继续开局。`pluginSettings` 提供低于玩家覆盖优先级的世界默认值。通过 WorldData 导入 `memory.blocks@1`，可以加入线索、嫌疑人、信号日志、倒计时等题材记忆定义，无需修改 memory 插件。

`WorldData` 是统一导入协议，不是第二种世界格式。source 可以是 YAML、JSON、Markdown、文本或媒体，目标可以是通用角色/资料库，也可以是明确接受 WorldData 的插件 namespace。应用内 AI 构筑器生成的也是同一套标准包：它会根据结构化创作简报生成 manifest、世界观、维度、主要角色、资料库和规则。文件型世界包可以携带完整媒体；浏览器或 store 中的 AI 世界保留可移植文本回退，媒体仍由文件或资源存储承载。

## 贯穿界面、插件与世界包的 i18n

Covel 内置 `zh-CN`、`en-US` 与 `ru-RU` 三套界面词典。界面语言只决定标签。一局会话只有一种内容语言，在创建会话时确定，而且一定是这个世界已有的语言版本。每个内容文件只写一种语言；译文是它旁边的一个文件，只写翻译后的文字：

```text
apps/web/src/i18n/locales/ja-JP.json       # application UI catalog
plugins/my-plugin/locales/ja.yaml          # a plugin's labels, UI text and messages
worlds/my-world/world.ja.yaml              # world name, summary, attribute names
worlds/my-world/WORLD.ja.md                # localized setting document
worlds/my-world/characters/characters.ja.json
worlds/my-world/data/rules/core.ja.yaml
```

世界包用 `defaultLocale` 声明自己的语言，每个 `world.<locale>.yaml` 或 `WORLD.<locale>.md` 再加一个语言版本。某个语言版本没翻译的文字回退到世界自己的语言，因此只完成部分翻译也不会影响游玩，`pnpm validate:world` 会列出还缺什么。四个内置世界都带中英两个版本：**十一月的末班车（Last Train Under Calder）** 用英文写成（`defaultLocale: en-US`），其余三个用中文写成。世界没有玩家的语言时，可以在应用里翻译，也可以用 `pnpm i18n translate`。

玩家、世界作者和插件作者都可以按照 [i18n 指南](./docs/reference/i18n.md)自行加入新的语言支持。`apps/web/src/i18n/locales/` 中的完整 JSON 词典会在构建时自动发现并加入 Web 语言选项，无需手工注册；新增词典后需要重新构建，未随包提供对应翻译的 Electron 原生文案会回退英文。若要本地化内容，按需补充语言文件：插件里的 `locales/<lang>.yaml`，世界里的 `world.<lang>.yaml`、`WORLD.<lang>.md` 以及 `data/rules/core.<lang>.yaml` 这样的数据文件。插件提示词保持英文，可附带一份中文变体；模型按会话语言输出。只翻译自然语言内容，稳定 ID、契约、工具、路径和调度配置继续以权威定义为准。完成后可运行 `pnpm check:i18n` 校验。

## 端到端调试每个回合

每个回合的正文下方都有一行 **执行 · N 个运行任务**，展开即可核对各个任务的结果与耗时。需要完整细节时，从侧栏打开 **调试**：内置追踪检查器先按会话与回合组织完整执行链，再展开每个 runtime 以及流程、LLM、工具、消息、块、状态和 hook 事件。展开 runtime 可以检查调用顺序、token、耗时、工具参数与结果；点开单个事件还能查看请求元数据、提示消息、可用工具定义和原始载荷。独立的会话数据与成本视图，让同一套工作区同时服务游戏 QA、插件开发和模型成本分析。

## 每一次判定都有回执

![本回合的骰子判定与行动建议，右侧是背包中的已装备物品](./.assets/images/readme/rpg-systems.png)

有风险的行动，判定用的骰子在叙事**动笔之前**就已经掷好，结果不会被行文倒推改写 —— 算式直接落在正文里：`19 + 2 = 21 vs DC 16`。任务推进、装备变动、好感升降也以同样方式回执在这一回合里，再沉淀进各自的面板。骰子、任务、背包、好感是四个独立插件；世界包预置开局任务、初始装备与初始好感，也可以一个都不装。

## 回合之间延续了什么

游戏中随手打开侧栏，看到的是世界包与当前会话共同延续的状态：核心记忆（进行中的剧情、当前场景、主角状态）、NPC 人物关系、世界图鉴与在场角色。世界作者可以预置角色、规则、任务、物品、好感和媒体；插件让这些状态随游玩继续演化，再把相关部分带入后续回合。

## 快速开始

### 在浏览器里玩

打开官方的公开体验站 **[demo.covel.cc](https://demo.covel.cc/)**，填上你自己的 API 密钥就能玩。存档和密钥保存在你的浏览器里；服务器只在内存里临时保留运行需要的副本，不会把密钥写入磁盘、数据库或日志。页面顶部的提示链接到体验站正在运行的那个开源提交，它由本仓库自动部署。

这是跑在免费实例上的体验站：15 分钟没人访问就休眠（之后第一次打开要等一分钟左右），服务器重启后生成的图片会丢失，目前也不能导出存档，重要进度请用桌面版。请专门为体验创建一个临时 API 密钥并设好消费上限，体验结束后到服务商后台删除或轮换它：我们已尽力保护你的数据，但密钥毕竟要经过服务器。数据存在哪里、谁可能看到你的密钥，见[在公开体验站上玩](./docs/start/hosted-trial.md)；自己部署一个，见[在 Render 上部署体验站](./docs/start/deploy-render.md)。

### 安装桌面版

从 [Releases](https://github.com/ackness/covel/releases) 下载 **macOS Apple Silicon（macOS 13.5 及以上）** 或 **Windows x64** 安装包。首次进入世界选择页会显示新手引导：先选择界面语言，再在“配置服务商与模型”中添加连接和模型、测试连接，在 **AI 分工** 中核对模型分配，再选世界、确认玩法并开始游戏。已有配置可以直接沿用。

可以先跳过引导浏览世界，但生成剧情前需要完成模型配置；以后可在世界选择页点击“新手引导”重看。游戏可能先要求创建角色或完成开场选择，之后再输入行动推进故事。

配置、密钥、SQLite、自定义世界和日志默认都在 `~/.covel/`；如果 `config.toml` 重定向了 `data_root`，数据也会位于那个独立目录。升级前请阅读[桌面配置指南](./docs/reference/desktop-config.md)和[`docs/CHANGELOG.md`](./docs/CHANGELOG.md)。

### 获取插件与世界包

- **[插件目录](https://github.com/covel-ai/covel-plugins)** —— 官方生图、TTS 插件、Jev Demo 与开发示例，社区插件单独收录。
- **[世界目录](https://github.com/covel-ai/covel-worlds)** —— 官方世界示例与社区世界列表，方便发现新的故事设定。

两个目录默认展示英文，并提供中文及其他已有译文的快速链接。在 **设置 → 安装与管理** 粘贴 GitHub 仓库或资源包目录链接，预览其中的插件和世界包，勾选要安装的内容并一次确认风险。所选内容作为一个整体安装（先插件后世界），世界包和它需要的插件可以一起装好；作者也可以用[合集](./docs/ship/collections.md)清单列出这样一组内容，包括其他仓库里的包。下载遵循已配置的代理。插件安装后需要重启后端并在会话中授权；新安装的世界包立即可用。

点击已安装资源包旁的 **检查更新** 可查看变化，确认的更新在重启后端后生效；本地修改会阻止覆盖。详见[插件安装说明](./docs/reference/plugin-installation.md)和[世界包安装说明](./docs/reference/world-installation.md)。

### 从源码运行

```bash
pnpm install --frozen-lockfile
cp .env.example .env              # server and storage settings
cp llm.toml.example llm.toml        # model IDs and endpoints
cp .env.llm.example .env.llm        # provider API keys
pnpm dev                            # web :5173 + server :3001 (SQLite)
```

打开 <http://localhost:5173>，调试工具在 `/debug`。个人使用可直接在设置里填写连接地址、模型和密钥，`.env.llm` 可不创建；网页选择覆盖项目 `llm.toml`，不回写文件。浏览器设置和密钥属于当前浏览器，Electron 使用 `~/.covel` 下的个人文件。SQLite / PostgreSQL 保存的是实例存档。Docker 默认也是仅绑定回环地址的个人实例，不作为公开多人服务。Docker 启动、浏览器存档和配置优先级见[环境变量注册表](./docs/reference/env-registry.md)。

## 内置世界

- **雾港：雾静之时（Mistport: Quiet Fog）** —— 阅读模式示范，黑暗奇幻调查。自定义插件组合、中英双语世界观、调查记忆、角色档案、规则与立绘，展示世界如何在不 fork 框架的前提下形成自己的玩法。
- **遥风学园：海风与四月（Harukaze Academy: Salt Air, April）** —— 舞台模式示范，校园群像恋爱。对话策略、角色关系、题材记忆、透明立绘与日夜场景注册表，把同一套内核组合成视觉小说。
- **十一月的末班车（Last Train Under Calder）** —— 默认语言为英文（`en-US`），另带中文版，展示多语言世界。现代都市求生，采用阅读模式：风暴潮令考尔德全城停电，末班车困在河底隧道，水正在往里灌；你是下班回家的站台工作人员。预置任务、背包、好感、规则、角色档案与五项判定属性，另有水位、电池、消息和先行小队的实时面板。附带封面和五张以车厢为背景的人物卡。
- **提灯冢：灰苇挽歌（Lantern Barrow: Elegy of Greyreed）** —— 跑团玩法示范，中英双语的经典跑团地城探索。开局配点、d20 属性检定、任务、背包、队友好感，以及地城地图、警戒、提灯与名望面板；它以 `action-check@1` 契约声明对判定能力的依赖，而不是点名某个骰子插件。

## 创造你自己的

在世界选择页使用 **AI 创建世界**，即可把一份创作简报变成校验通过、可以直接游玩的世界包。先选择小说叙事或角色对话，再按需加入主要角色、图鉴资料、规则、题材记忆与开局配置。

面向源码创作者的内置工作区指令（在编程助手工作区中使用）：

- **`/create-world`** —— 生成并校验 `world.yaml`、`WORLD.md` 与 WorldData 文件。桌面版世界包放入 `<data_root>/worlds/`（默认 `~/.covel/data/worlds/`）；源码运行使用 `COVEL_USER_WORLDS_DIR`，默认使用 `$COVEL_HOME/worlds/`（未设置时为 `~/.covel/worlds/`）。
- **`/create-plugin`** —— 按能力需求搭建 runtime manifest、handler、schema、工具、UI 与测试的正确组合。

欢迎向 [covel-plugins](https://github.com/covel-ai/covel-plugins) 或 [covel-worlds](https://github.com/covel-ai/covel-worlds) 提交目录条目 PR，展示自己的作品。资源包可以保留在作者仓库中，提交方式见对应目录的贡献指南。

## 开发

- [插件编写指南](./docs/plugins/essentials.md) —— 从这里开始；[`plugins/`](./plugins/) 下的内置插件都是可运行的参考
- [设计原则](./docs/internals/design-principles.md) —— 什么该进内核，什么该交给插件
- [架构与回合管线](./docs/internals/flow.md) —— 一个回合如何流经触发 → 调度 → runtime → 提交
- [世界数据](./docs/reference/world-data.md)与[合集](./docs/ship/collections.md) —— 编写世界包，并连同配套插件一起发布
- [真实游玩与截图验收](./docs/internals/e2e-testing.md#桌面版与部署版的本机模型中继验收) —— 发版前用默认插件实际游玩桌面版和部署版中继并重启恢复，再更新本页展示图
- 参考：[插件契约](./docs/reference/plugins.md) · [扩展点](./docs/reference/extension-points.md) · [工具](./docs/reference/tools.md) · [HTTP API](./docs/reference/api.md) · [完整文档索引](./docs/README.md)

pnpm workspaces + Turborepo · ESM-only · TypeScript strict · React 19 + Hono + Drizzle。仓库布局与包清单 → [`AGENTS.md`](./AGENTS.md#monorepo-structure)。

## 路线图

- Linux / Intel Mac 构建（macOS arm64 与 Windows x64 已发布）
- 插件与世界目录的网页版本
- 桌面应用内置插件市场

## 贡献与许可

欢迎 Issue 和 PR —— 请先阅读 [`docs/CONTRIBUTING.md`](./docs/CONTRIBUTING.md) 和[行为准则](./CODE_OF_CONDUCT.md)。发布由 Git 标签驱动：推送 `v*` 标签即由 [GitHub Actions](./.github/workflows/release.yml) 构建并发布 macOS 与 Windows 安装包。

[MIT](./LICENSE) © 2026 Covel Contributors

## Star 趋势

<a href="https://www.star-history.com/?repos=ackness%2Fcovel&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=ackness/covel&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=ackness/covel&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=ackness/covel&type=date&legend=top-left" />
 </picture>
</a>
