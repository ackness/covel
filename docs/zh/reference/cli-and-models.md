# CLI、模型配置与存档

查阅独立无前端 **`covel` CLI**（交互式终端、单步无状态命令、NDJSON `--stdio` 协议与通用插件交互）、资源包工具（`covel pack`）、`models.json` 配置（含 `decision@1` 与 Vercel AI Gateway）、仅追加步骤树存档，以及 Web HTTP/SSE 接口摘要。

## 独立安装无前端 CLI

`covel` CLI 是 Covel 内核的原生无头宿主客户端，完整包含极简内核、36 个官方插件、内置世界、QuickJS 外部插件沙箱、SQLite/PostgreSQL 存档与模型客户端——**不附带** `web/`、`web-ui/`、主题 CSS/字体或桌面端外壳。

在 Linux 或 macOS（`x64` / `arm64`）上一键安装：

```sh
curl -fsSL https://raw.githubusercontent.com/ackness/covel/main/install.sh | bash
```

- **安装布局**：程序文件安装在 `${PREFIX:-$HOME/.local}/lib/covel/`（`versions/<version>/` 与原子切换的 `current` 软链），并在 `${PREFIX:-$HOME/.local}/bin/covel` 写入受管入口；玩家存档、模型配置、资源包与自动同步的 Agent Skills 独立存放在 `${COVEL_HOME:-$HOME/.covel}`，天然与桌面版和本地网页版共用（传 `--home <dir>` 即可切换操作 Docker 挂载目录或独立测试目录）。
- **自动兜底 Node 26**：若当前环境已有 `node >= 26`，安装器会直接复用；否则自动下载对应平台的私有 Node 26 并校验 SHA-256，安装到 `$PREFIX/lib/covel/node/`，不污染系统全局 Node。
- **自动随版本更新 Agent Skills**：每次运行 `install.sh` 安装或升级时，都会自动把 Covel 内置的标准 Agent Skills（`create-world`、`create-plugin` 及其离线参考文档）同步到 `${COVEL_HOME:-$HOME/.covel}/.agents/skills/`；也可随时用 `covel skills sync [dir]` 更新任意项目目录。
- **指定版本、升级与卸载**：可通过 `COVEL_VERSION=0.1.0-rc1` 指定版本，重跑 `install.sh` 即可升级；执行 `bash install.sh --uninstall` 仅移除受管程序文件，保留 `${COVEL_HOME:-$HOME/.covel}` 中的用户数据。
- **从源码目录使用**：执行 `export PATH="$PWD/bin:$PATH"` 即可直接敲 `covel`（也兼容直接运行 `node cli/covel.ts`、`node cli/play.ts` 与 `node cli/pack.ts`）。

## `covel` 命令树

```text
covel                              # 启动交互式终端（等价于 covel play）
covel play [options]               # 交互式 REPL 终端游玩
covel play --stdio [options]       # 常驻 NDJSON v1 stdin/stdout 机器协议
covel new [options]                # 新建对局并执行开场
covel screen --game <id>           # 读取完整玩家可见画面快照（只读）
covel view --game <id>             # 查看当前视图（只读，绝不自动 resume）
covel inspect [method] --game <id> # 发现当前局所有 player 可调用契约方法与 Schema
covel call <method> [json|-|k=v]   # 直接调用任意 player 可调用契约方法
covel say <text> --game <id>       # 等价于 covel call main@1/respond '{"text":...}'
covel pick <n> --game <id>         # 选择当前视图中的第 n（从 1 开始）项操作
covel resume --game <id>           # 显式恢复挂起或失败的交接步骤
covel steps --game <id>            # 查看已提交步骤（只读，支持 --tail <n>、--all）
covel games <list|save|restore|fork|rename|remove>
covel plugin <list|search|add|trust|revoke|update|remove|sources>
covel init <world|plugin> [dir]    # 创建示例世界包或 QuickJS 插件包（附带标准 Agent Skills）
covel skills <list|sync|path> [dir]# 查看或同步 .agents/skills/ 供 Coding Agent 使用
covel config                       # 查看当前生效配置、数据目录、模型、来源、资源包与 Skills 版本
covel models [list|check]          # 无需打开网页，直接查看并校验 models.json
covel pack <subcommand>            # 资源包列表、校验、授权、安装与创作
```

跨命令通用的全局参数（支持写在子命令前或后）：`--home <dir>`、`--games <path|url>`、`--packs <folder>`、`--models <file>`、`--debug <file>`、`--game <id>`、`--language <tag>`、`--display <id|path>`、`--safe`、`--demo`、`--with-views`、`--json`、`--version`（`-v`）、`--help`（`-h`）。

支持的环境变量默认值（显式命令行参数始终优先）：`COVEL_HOME`、`COVEL_GAMES`、`COVEL_MODELS`、`COVEL_PACKS`、`COVEL_DEBUG`、`COVEL_GAME`、`COVEL_LANGUAGE`、`COVEL_DISPLAY`、`COVEL_SAFE`。

## CLI 如何与全部插件交互

Covel 严格保持 `plugin · contract · step` 三个核心概念——CLI 不会为每个插件维护硬编码命令表。**全部 36 个官方插件以及任意经授权的外部 QuickJS 沙箱插件**，都通过两条互补路径与 CLI 交互：

1. **声明式视图（`view@1` → `text`、`card`、`choices`、`form`、`sound`）**——*插件当前引导玩家做什么*：
   - `choices` 选项自带 `{ label, description, call, input, repeat }` 与可选 `layout`（`grid` 网格、`hand` 手牌、`spatial` 空间节点地图）。REPL 输入编号、单步命令用 `covel pick <n>`，或 `--stdio` 直接发出 `{ call, input }` 即可触发。选项序号仅对**当前**视图有效——视图变化后若用相同的 `--request` 重试 `covel pick 1`，会把 `1` 重新解析为新视图的选项并可能返回 `conflict`。需要可重试的客户端与脚本应保存并重发原始 `call` 与 `input`（使用 `covel call` 或 `--stdio` 的 `op: "call"` 并带上原请求 ID）。
   - `form` 表单块声明 `number`/`select`/`text` 字段、可选 `budget`/`costs`、`nest` 与目标 `call`。REPL 用 `/form <n> [auto | key=val ...]` 提交，自动化脚本可直接 `covel call`。
   - `card` 行上的 `share` 会以百分比展示进度，`media` 打印媒体摘要而不拉起外部程序；`scene` 与 `sound` 在结构化输出（`covel view --json`）与终端摘要中完整保留。
2. **通用契约发现与直调（`game.methods()` → `inspect` / `call`）**——*插件允许玩家做什么*：
   - `covel inspect --game <id>`（或在 REPL 输入 `/inspect`）调用内核只读 API `game.methods()`，共享内核真实路由规则：自动枚举 builtin（`kernel@1`）与所有已启用插件（包括 QuickJS 外部插件）中 `callers` 含 `"player"` 的方法，准确反映当前 `main@1` 接力棒持有者、排除未实现的 optional 方法、显式标记多提供方冲突，并输出 `input`/`output` 的 JSON Schema。
   - `covel call <contract@1/method> [json|-|key=value...] --game <id>`（或 REPL `/call`）通过 `game.call()` 调用任意已发现方法，透传可选的 `--request`、`--seen`、`--actor`、`--with-views` 与 `--viewer`。支持传 `-` 从 stdin 读 JSON、按 Schema 自动类型转换的 `key=value` 简写（如 `covel call check@1/roll dice=2d6 label=侦查`），省略参数时自动按 Schema 推断默认值（无必填字段的 object 传 `{}`，其余传 `null`）。

```sh
# 发现当前对局所有玩家可调用契约（含外部 QuickJS 插件自定义契约）
covel inspect --game smoke --json
covel inspect check@1/roll --game smoke --json

# 无需 CLI 硬编码，直接调用任意插件契约（支持 JSON 或 Schema 驱动的 key=value / 点号嵌套 a.b=value）
covel call check@1/roll dice=2d6 label=侦查 --game smoke --json
covel call character@1/allocate scores.might=12 scores.mind=10 --game rpg --json
covel call time@1/now --game smoke --json
covel call watch@1/list --game smoke --json   # 省略入参：按 Schema 自动传 {}
covel screen --game smoke --tail 5 --section views
covel say "查看码头石阶" --game smoke --with-views --json
```

## 可插件化的终端展示（`display.json`）、安全模式与外部 TUI 客户端

Covel 把标准 JSON 投影当作终端的“DOM”，核心只提供精简安全的底层能力与基础默认体验：

- **声明式 CLI 显示扩展（`--display <id|path>`、`display.json`）**：纯数据、零脚本，自动发现世界/插件目录及 `--packs` 中的 `display.json`（`covel pack list` 会列出 `display` 条目）。规则按 `plugin`、`place`、`type` 与 `layout`（`grid`/`hand`/`spatial`）定制 `density`（`compact`/`normal`/`expanded`）、`border`（`none`/`line`/`box`）、`numberStyle`（`dot`/`bracket`/`paren`）、`currentMarker`、`mapStyle`（`inline`/`list`/`graph`）、`showShareBar`、`collapseChars`、`hideMedia` 与 `hideSound`。显示规则**绝不能**篡改 `call`、`input`、选项编号或隐藏可操作控件；无效配置会自动回退到内置渲染。
- **安全模式（`--safe` / `COVEL_SAFE=1`）与终端注入净化**：`--safe` 在启动前禁用所有显示扩展和第三方宿主 Provider 插件。全部人类可读输出（包括跨分片流式预览）统一剥离 VT/OSC/CSI 转义、C0/C1 控制字符与危险 BiDi 控制符，防范终端注入。
- **外部 TUI / 终端浏览器客户端**：任何第三方全屏终端客户端（Node/Ink、Go/Bubble Tea、Rust/Ratatui、Python/Textual 等）只需拉起 `covel play --stdio --game <id>`，即可消费标准 NDJSON v1 自由渲染。

## 单步无状态命令 vs. 常驻 NDJSON v1 `--stdio`

- **单步命令（`--json`）**：适合 Shell 脚本、CI 验证和快速复现内核问题。每条命令打开 SQLite/PostgreSQL 存档执行一次操作后干净退出。只读命令（`screen`、`view`、`inspect`、`steps`）绝不自动触发 `resume()`；机器模式下拼错 `--game` 不会隐式创建新存档。
- **常驻 NDJSON v1（`covel play --stdio`）**：适合外部终端渲染器、百轮长程实测、AI Agent 对战、流式输出和重度 QuickJS 插件会话。单进程持有热 `Program` 与 `Game`，通过 `stdin`/`stdout` 直接通信，彻底摆脱 socket 桥接脚本和提示符正则匹配。

在 `stdin` 每行写入一条 JSON 指令：

```json
{"id":"s1","op":"screen","v":1,"tail":20}
{"id":"1","op":"view"}
{"id":"2","op":"inspect","name":"check@1/roll"}
{"id":"3","op":"call","name":"main@1/respond","input":{"text":"推开铁门"},"seen":12,"request":"turn-13","withViews":true}
{"id":"4","op":"resume","withViews":true}
{"id":"5","op":"steps","tail":5}
{"id":"6","op":"stop","request":"turn-13"}
```

`stdout` 按行流式返回 JSON 事件（提示与诊断信息只输出到 `stderr`）：

```json
{"id":"3","type":"generating_story"}
{"id":"3","type":"preview","text":"门轴发出低沉的吱呀声……"}
{"id":"3","type":"settling"}
{"id":"3","type":"step","seq":13,"parent":12,"said":"推开铁门","shows":[{"plugin":"official.narrator","block":{"type":"text","text":"……"}}]}
{"id":"3","type":"result","ok":true,"value":null,"seen":13}
```

- `op: "screen"` 返回严格过滤的玩家可见快照（`v: 1`、`game`、`world`、`language`、全局头序号 `seen`、仅含 `said`/`shows` 的近期主线 `steps`——绝不泄露原始 `settings` 或内部状态——以及 `views`、`methods`、`canUndo`、`canChange`、`hasModel`、`phase`）。
- 流式生命周期事件与 Web SSE 对齐：`generating_story`、`preview`、`settling`、`discard`（步骤中止/无变化）、`step`、`screen`（外部变更重载）以及每请求恰好一条终态 `type: "result"`（附带全局最新 `seen`）。
- 普通请求按序串行执行；`op: "stop"` 绕过队列立即生效，可直接取消执行中的调用（关闭 `stdin` / EOF 退出）。
- 当玩家写入本身已提交成功，但随后的自动内核交接失败时，终态 `result` 保持 `ok: true` 并将后续错误单独记录在 `handoffError` 中，避免 Agent 重复重放已提交回合（此时只需调用 `op: "resume"` 恢复交接）。

## 交互式终端（`covel play`）参数与斜杠命令

| 参数 | 作用 |
| --- | --- |
| `--world <id\|folder>` | 起始世界（默认 `mistport`）。 |
| `--with <id\|folder>` | 开局叠加扩展包（可重复传入）。 |
| `--gameplay <pack>` | 使用 `cli/gameplay.json` 中的玩法预设覆盖默认配置。 |
| `--plugins <ids>` / `--without <ids>` | 显式覆盖或移除插件 ID（支持逗号分隔或重复传参）。 |
| `--persona-name <n>` / `--persona <text>` | 为未启用 `official.character` 的世界设置 `official.persona`。 |
| `--game <name>` / `--new` | 打开指定存档（默认 `"default"`）或生成全新 ID。 |
| `--save <file>` / `--restore <file>` | 导出存档到文件后退出，或从文件导入为新副本。 |
| `--language <tag>` | 选择阅读语言及新开局语言。 |
| `--demo` / `--models <file>` / `--debug <file>` | 启用演示回复、指定 `models.json` 路径，或追加私有 JSONL 调用日志。 |

游戏内斜杠命令：

| 命令 | 功能 |
| --- | --- |
| `/help` | 显示当前语言的游戏内斜杠命令帮助。 |
| `/status`、`/view`、`/screen [步数]` | 查看完整未折叠的状态面板、全部当前视图或近期画面快照。 |
| `/inspect [filter]` | 列出当前可调用的 `player` 契约方法（传入精确方法名时打印入参 Schema）。 |
| `/call <contract@1/method> [参数]` | 直接调用任意 `player` 可调用契约方法（支持 JSON 或 `key=value` / `a.b=value`）。 |
| `/set [插件 键 值]` | 无参数时列出当前可由玩家调整的设置；带参数时通过 `kernel@1/change` 修改设置。 |
| `/quit` | 干净退出终端会话。 |
| `/undo` | 撤销上一步（`kernel@1/undo`）。 |
| `/retry` | 重试上次失败的调用或恢复中断回合。 |
| `/fork [step]` | 从当前分支（或指定 `step`）派生为独立新存档。 |
| `/add <text>` | 调用 `official.author` 根据自然语言生成追加提案（`propose@1/propose`，需人工确认）。 |
| `/set <plugin> <field> <value>` | 修改 `.meta({ player: true })` 玩家可调设置（合法 JSON 自动解析）。 |
| `/roll <expr> [label]`（或 `/r`） | 只读掷骰工具（`check@1/roll`），不影响存档或撤销栈。 |
| `/time` | 读取当前世界时间（`time@1/now`）。 |
| `/search [query]` | 查看章节目录或全文搜索历史对话（`history@1/search`）。 |
| `/expand <from> [until]` | 按从 1 开始的回合号展开原文切片（`history@1/expand`）。 |
| `/form <n> [args]` | 提交当前第 `n` 个可见的 `type: "form"` 表单块。 |
| `/auto [count]` | 在 `official.narrator-spectator` 下自动推进 `1..20` 回合（默认 `3`）。 |

## 插件管理（`covel plugin`）、脚手架（`covel init`）、Agent Skills 与 `covel config`

CLI、桌面端与本地网页版默认共用 `${COVEL_HOME:-$HOME/.covel}`（`games.db`、`packs/`、`trusted.json`、`installed.json`、`models.json`、`.agents/skills/`）。传入 `--home <dir>` 即可直接管理本地 Docker 私有部署的数据挂载目录、Windows 便携版 `covel-data/` 或独立测试目录，不污染本机 `~/.covel/`。

```sh
# 一览当前生效路径、模型配置、受信任源、资源包统计与 Agent Skills 同步状态
covel config

# 类 npm 方式安装插件（安装阶段绝不执行代码，需显式审阅授权）
covel plugin search atlas
covel plugin add atlas                              # 官方 covel-ai/covel-plugins（plugins/atlas）
covel plugin add covel.openai-codex@v0.1.0          # 官方仓库锁定版本
covel plugin add covel-ai/covel-plugins/schedules   # 仓库名 + 插件名简写
covel --home ./docker-data plugin add atlas         # 直接给 Docker 挂载目录安装插件
covel plugin trust covel.atlas                      # 审阅 uses/权限与 SHA-256 摘要并授权
covel plugin list
covel plugin revoke covel.atlas
covel plugin remove atlas

# 创建示例世界包或 QuickJS 插件包（默认附带标准 .agents/skills/）
covel init world ./frost-harbor
covel init plugin ./timer --id demo.timer
covel skills list
covel skills sync .                                 # 将当前目录的 .agents/skills/ 更新到最新 CLI 版本
```

## `covel pack` 子命令

| 命令 | 作用 |
| --- | --- |
| `list` | 列出资源包，不执行代码。`--json` 为随包子插件提供 `pack` 字段，为有待下载插件的世界提供 `missingPlugins`。 |
| `check <folder>` | 校验清单、Schema、引用、图片并跑通开场与一轮演示回合。 |
| `trust <id>` | 审阅 `uses` 与摘要后将授权记录写入 `trusted.json`。 |
| `install <source>` | 从 ZIP、`owner/repo[@ref]` 或受信任目录 URL 安装（支持 `--id`、`--entry`、`--subpath`）。 |
| `fetch-plugin <world> <id>` | 核对世界列出的 GitHub 来源，输入 `yes` 下载独立游戏插件。可用 `--id <slug>` 指定安装目录名。运行前需另行授权。 |
| `update <slug>` / `remove <slug>` | 更新（支持 `--zip <file>`）或卸载资源包并撤销授权。 |
| `sources [add\|remove <s>]` | 查看或维护受信任的 GitHub/目录源（`sources.json`）。 |
| `create [prompt]` | 对话或附带 `--book <file>`（EPUB/TXT/Markdown，最大 20 MiB，`--chapters 1–60`）生成纯数据世界包（`--id`、`--gameplay`、`--language`、`--models`）。详见[资源包文档](../packs.md#对话创作导入书籍与翻译世界包)。 |
| `revise <id> <request>` | 原子修改已有纯数据世界包。 |
| `translate <id> <lang>` | 翻译已有纯数据世界包并校验跨语言结构一致。 |

## 模型配置与 `decision@1`

推荐在**设置 → 模型**中配置（密钥存入 `models.json` 旁受权限保护的侧车文件），也可直接编辑 `~/.covel/models.json`，并在终端运行 `covel models check` 校验配置。若想从环境变量读取密钥，将 `"key"` 字段设为环境变量名即可（如 `"DEEPSEEK_API_KEY"` 或 `"OPENAI_API_KEY"`）。

- **支持的提供方类型**：`"openai"`、`"anthropic"`、`"google"`、`"vercel"`（Vercel AI Gateway，默认地址 `https://ai-gateway.vercel.sh/v4/ai`）、`"openai-compatible"`（默认预设 DeepSeek，以及通义千问、OpenRouter、Moonshot、智谱、火山方舟、硅基流动、xAI、Mistral、Groq、Together、Fireworks、Ollama、LM Studio、llama.cpp、vLLM、LiteLLM、Magpie 与自定义兼容网关），以及 `"plugin"`（仅私有模式生效、经显式授权的外部宿主机提供方插件，如 `covel-plugins` 中的 `covel.openai-codex`，凭据以 `0600` 权限隔离保存在 `plugin-secrets/`）。
- 在**任务分工**中，给故事叙述（`narrate`）选一个文风合意的模型，给记账与判定（`judge`）选一个响应快、支持工具调用的模型。行动建议（`suggest`）留空时，点击**复制判定模型**即可填入当前选择。复制后两项仍可独立修改，保存后生效。
- 历史摘要（`compact`）也可单独指定模型。未指定模型的文本任务（包括 `author` 和自定义的 `plan` 等）使用 `text.default`。`decision`、`image`、`speech` 与 `transcribe` 协议任务不使用默认模型，均可直接在**设置 → 模型**测试，或调用 `POST /models/test`（`kind: "decision" | "image" | "speech" | "transcribe"`）。
- **协议能力支持**：`"openai"`、`"google"` 与 `"vercel"` 支持全部五类协议（`text`、`decision`、`image`、`speech`、`transcribe`）；`"openai-compatible"` 支持 `text`、`image`、`speech`、`transcribe`；`"anthropic"` 支持 `text` 与 `decision`。
- **决策模型（`decision@1/decide`）**：针对共享 `state` 执行快速的 `choice`、`score`、`boolean` 结构化裁决。支持 `"openai"`、`"anthropic"`、`"google"`、`"vercel"` 及声明 `decision` 能力的 `"plugin"`（`"openai-compatible"` 返回 `not_allowed`）。`official.model-demo` 提供离线确定性回退。

## 仅追加步骤树与派生独立存档（Fork）

每个已提交步骤保存 `{ v: 1, seq, parent, time, call, result, changes, shows }`：

- `seq` 单调递增，`parent` 指向该步骤接续的父步骤。
- 相同的 `request` ID 会直接返回首次结果，不会重复执行（重启后依然生效）。
- `goto`、`undo`、多版回复与分支都是在旧父节点上追加新步骤，游玩过程中绝不删改历史。
- **导出的存档 JSON 不含标题与资源二进制文件**：`covel games save` 与 `GET /games/:id/save` 仅写入 `{ covel: 1, steps }`，不包含存档显示标题与已存储的 `assets@1` 文件（上传或生成的立绘、图片、音频）。导入到其他数据目录时，标题会为空，且原 `asset-…` 引用在缺少原资源目录文件时无法加载。
- **派生独立存档（Fork）**：`POST /games/:id/fork`（`{ step?, mode?: "line" | "all" }`）、`covel games fork <id> [--step <n>]` 或 REPL `/fork [step]` 会创建独立存档，在第 0 步记录 `forkedFrom: { game, step }`，并克隆引用的 `assets@1` 文件，此后删除或修改任一存档互不影响。

## HTTP 与 SSE 接口摘要（供自定义客户端）

`web/serve.ts` 提供精简核心协议与管理接口（完整约定见 `dev/spec.md` §4）：

- **对局与流**　向 `POST /games/:id/call` 发送 `name`、`input`、`request` 和 `seen`。旧屏幕上的操作返回 `expired`。成功响应包含最新的 `seen`。如果序号增加，等到收到该步骤或更新步骤的 `views` 再操作。通过 `POST /games/:id/events?language=...` 接收 SSE 事件（部分免费隧道会缓冲 GET 响应）。
- `generating_story` 表示叙述者开始生成正文，先于首个 `preview` 片段到达。没有流式预览时也会发送。`settling` 表示正文已生成，回合还在结算。这两个事件都只在当前步骤有效。中途接入的页面可从 `screen.phase` 获取当前阶段，不会收到之前的草稿。
- 收到 `step` 后显示已保存的内容，收到 `discard` 后立即清空当前草稿和推理。只有玩家行动的请求 ID 与 `discard.request` 一致时，才移除对应的临时气泡。下一回合可能先于 `views` 开始，客户端要等到 `views` 到达后再更新选项和 `seen`，并开放输入。迟到的 HTTP 响应只处理对应的请求，不能清除新草稿。开场生成期间接入的多个页面共用同一次生成请求。
- **停止**　向 `POST /games/:id/stop` 发送 JSON `null` 可停止当前步骤。恢复存档期间，发送重放请求的 ID（1–128 个字符的 JSON 字符串），可单独取消排队中或执行中的该请求，不会中断其他回合。每个运行中的对局也会记住最近一次停止的 ID，拦住迟到的请求。已经提交的步骤会保留。
- **发现与存档**：`GET /start`、`POST /games`、`GET /games/:id/save`、`POST /games/:id/rename`、`POST /games/:id/fork`、`POST /games/:id/remove`、`POST /restore`。
- **静态资源与媒体**：`/worlds/:id/:file`、`/themes/:id/:file`、`/assets`、`/assets/:id`、`/assets/upload`、`POST /speech`、`POST /transcribe`、`POST /image`。
- **模型设置**　启用[访客模型](../deployment.md#公开站点的模型设置)后，`POST /models`、`POST /models/test` 和 `POST /models/discover` 也接受访客配置。查询模型列表时传入 `type`、`url` 和可选的 `apiKey`，需要确认授权的套餐还要传 `planAuthorized: true`。访客无法查询站长的模型配置或插件。最多返回 500 个模型 ID，有创建时间时按从新到旧排列。
- **私有管理接口**：`/network`、`/packs`、`/permissions`、`/debug`、`GET/POST /update`、`/worlds/author/*`、`/worlds/editor/*`、`/studio/*`，以及免鉴权的 `GET /healthz`。
