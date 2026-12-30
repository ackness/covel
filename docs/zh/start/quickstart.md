# 快速开始与核心概念

Covel 是一个由极简内核与可替换插件组成的叙事 RPG 引擎。无需配置模型也能用内置演示回复立即开玩，也可以接入自己的大模型、编写纯数据世界包，或在沙箱里开发 TypeScript 插件。

## 三个核心概念

Covel 里的一切都只由三个概念组成：

| 概念 | 含义 | 具体例子 |
| --- | --- | --- |
| **插件（Plugin）** | 独立的功能单元，覆盖叙事、掷骰、战斗、存储、模型或界面视图。 | `official.narrator`、`official.checks` 或自定义的 `ann.clock` |
| **契约（Contract）** | 带类型的 JSON 消息接口（`name@1/method`），供插件、玩家、模型和客户端调用。 | `combat@1/start`、`sheet@1/change`、`time@1/now` |
| **步骤（Step）** | 排入队列并原子提交的状态变化，追加写入存档树（`{ seq, parent, call, result, changes, shows }`）。 | 发送一轮发言、执行一次检定或运行 `kernel@1/undo` |

如果你想继续往深处理解，这四条设计决定值得记住：

- **接力棒（`main@1`）**：当前提供 `main@1` 的插件负责回应玩家。叙述者触发战斗时，`combat@1/start` 把接力棒交给 `official.combat`（或 `official.combat-dnd`），战斗结束后再交回。
- **插件间禁止直接 import**：插件只能调用契约、只写入自己的状态。因此任意插件都能被替换，外部资源包代码也能放进 QuickJS 沙箱隔离运行。
- **仅追加存档**：当前状态由步骤树推导得出，游玩过程不覆盖、不删除任何步骤。撤销、重写、对比多版回复、跳转和派生独立存档都在同一份日志上完成。
- **缓存友好提示词**：工具列表、系统规则和世界设定在开局时固定，变化的事实只附在最新一条消息里，最大化命中模型服务商的 KV 缓存。

## 跑起第一局游戏

### 从源码启动（网页版）

需要 Node 26 与 pnpm（`mise.toml` 锁定 Node `26.13.1` 与 pnpm `12.30.1`）：

```sh
pnpm install --frozen-lockfile
pnpm --dir web-ui install --frozen-lockfile && pnpm --dir web-ui run build
node web/serve.ts
```

浏览器打开 `http://localhost:3300`。未配置模型时会以固定演示回复直接进入游玩。要接入真实模型，打开**设置 → 模型**添加提供方（支持 OpenAI、Anthropic、Google、OpenRouter、DeepSeek、通义千问、Vercel AI Gateway、Ollama 或任意 OpenAI 兼容接口）。

### 从终端启动（独立无前端 CLI）

在 Linux 或 macOS 上一键安装不含前端的独立 `covel` CLI（缺失 Node 26 时自动安装私有隔离版本）：

```sh
curl -fsSL https://raw.githubusercontent.com/ackness/covel/main/install.sh | bash
covel --demo --new --world mistport --language zh
```

在源码目录中只需 `export PATH="$PWD/bin:$PATH"` 即可直接运行 `covel`（同时兼容 `node cli/play.ts` 与 `node cli/pack.ts`）。在 `~/.covel/models.json` 配好模型后去掉 `--demo`（可用 `covel models check` 校验）。完整子命令（含 `inspect`、`call`、`--stdio`）请运行 `covel --help`。

### 桌面端与在线试玩

- **浏览器试玩**：打开 [demo.covel.cc](https://demo.covel.cc/) 免安装体验，存档保存在浏览器 IndexedDB 中。
- **桌面客户端**：从 [GitHub Releases](https://github.com/ackness/covel/releases) 下载 macOS（Apple Silicon）或 Windows x64 构建。数据默认位于 `~/.covel/`（Windows 便携版旁存在 `covel-data/` 时自动启用随身模式）。

## 阅读、舞台与非线性存档

任意一局中都可以随时切换，无需重启：

- **阅读模式**：正文排版、对白铭牌与圆形头像（启用 `official.scene` 时）、检定回执、行动建议，以及可拖拽调节或独立浮动的侧栏面板。
- **舞台模式**：全幅场景背景、透明前景层、在场角色立绘、字幕、按需语音朗读与沉浸全屏。
- **非线性剧情树**：支持撤销任意步骤、原地改写上一轮输入、并排对比多版回复、跳回早先节点（`goto`）、将任意步骤派生为独立新存档（`/fork [step]` 或 `POST /games/:id/fork`），以及跨压缩章节搜索全文历史（`/search <query>`）。

## 常用命令速查

| 任务 | 命令 |
| --- | --- |
| 用演示模式试玩内置世界 | `covel play --demo --new --world lantern-barrow` |
| 切换玩法预设或自选插件 | `covel play --world mistport --gameplay ensemble` |
| 查看当前生效配置、模型与 Skills 状态 | `covel config` |
| 创建示例世界包或插件包（附带 Agent Skills） | `covel init world ./my-world` / `covel init plugin ./timer --id demo.timer` |
| 同步最新 `.agents/skills/` 到项目目录 | `covel skills sync .` |
| 安装官方或社区插件 | `covel plugin add atlas` / `covel plugin add owner/repo/name` |
| 发现当前局所有玩家可调用插件方法 | `covel inspect --game smoke --json` |
| 直接调用任意契约方法（脚本/测试） | `covel call check@1/roll dice=2d6 --game smoke --json` |
| 启动常驻 NDJSON 会话（Agent/长测） | `covel play --game smoke --demo --stdio` |
| 列出已发现的资源包（不执行代码） | `covel pack list` |
| 校验世界、主题或插件包 | `covel pack check ~/.covel/packs/my-world` |
| 授权外部插件运行 | `covel plugin trust ann.clock` |
| 对话生成纯数据世界包 | `covel pack create "冬日里的迷雾灯塔镇" --id frost-light --language zh` |

独立安装、NDJSON `--stdio` 协议、全部子命令与游戏内斜杠命令见[CLI、模型配置与存档](../reference/cli-and-models.md)。

## 下一步去哪看

| 如果你想…… | 从这里开始 |
| --- | --- |
| 了解玩法预设、叙述模式与长篇压缩 | [玩法预设与叙述者](gameplay.md) |
| 配置数值、任务、时间、检定、战斗、物品、图鉴或场景 | [数值、剧情与时间](../mechanics/state-and-plot.md) |
| 把一份故事设定做成双语世界包 | [世界包创作指南](../authors.md) |
| 在沙箱中编写自定义规则插件 | [沙箱插件开发](../plugins.md) |
| 制作明暗双色纯 CSS 主题包 | [主题包与安全模式](../themes.md) |
| 查阅全部 35 个官方插件与可见性规则 | [插件与可见性矩阵](../reference/plugins.md) |
| 用 Docker、PostgreSQL 或 Render 自托管 | [部署、配置与环境变量](../deployment.md) |
