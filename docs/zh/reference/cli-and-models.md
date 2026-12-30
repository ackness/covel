# CLI、模型配置与存档

查阅终端游玩（`cli/play.ts`）、资源包工具（`cli/pack.ts`）、`models.json` 配置（含 `decision@1` 与 Vercel AI Gateway）、仅追加步骤树存档，以及 Web HTTP/SSE 接口摘要。

## `cli/play.ts` 参数与斜杠命令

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
| `/quit` | 退出终端会话。 |
| `/undo` | 撤销上一步（`kernel@1/undo`）。 |
| `/retry` | 重试上次失败的调用或恢复中断回合。 |
| `/fork [step]` | 从当前分支（或指定 `step`）派生为独立新存档。 |
| `/add <text>` | 调用 `official.author` 根据自然语言生成追加提案（`propose@1/propose`）。 |
| `/set <plugin> <field> <value>` | 修改 `.meta({ player: true })` 玩家可调设置（合法 JSON 自动解析）。 |
| `/roll <expr> [label]`（或 `/r`） | 只读掷骰工具（`check@1/roll`），不影响存档或撤销栈。 |
| `/time` | 读取当前世界时间（`time@1/now`）。 |
| `/search [query]` | 查看章节目录或全文搜索历史对话（`history@1/search`）。 |
| `/expand <from> [until]` | 按从 1 开始的回合号展开原文切片（`history@1/expand`）。 |
| `/form <n> [args]` | 提交当前第 `n` 个可见的 `type: "form"` 表单块。 |
| `/auto [count]` | 在 `official.narrator-spectator` 下自动推进 `1..20` 回合（默认 `3`）。 |

## `cli/pack.ts` 子命令

| 命令 | 作用 |
| --- | --- |
| `list` | 列出已发现的资源包，绝不执行代码。 |
| `check <folder>` | 校验清单、Schema、引用、图片并跑通开场与一轮演示回合。 |
| `trust <id>` | 审阅 `uses` 与摘要后将授权记录写入 `trusted.json`。 |
| `install <source>` | 从 ZIP、`owner/repo[@ref]` 或受信任目录 URL 安装（支持 `--id`、`--entry`、`--subpath`）。 |
| `update <slug>` / `remove <slug>` | 更新（支持 `--zip <file>`）或卸载资源包并撤销授权。 |
| `sources [add\|remove <s>]` | 查看或维护受信任的 GitHub/目录源（`sources.json`）。 |
| `create [prompt]` | 对话或附带 `--book <file>`（EPUB/TXT/Markdown，最大 20 MiB，`--chapters 1–60`）生成纯数据世界包（`--id`、`--gameplay`、`--language`、`--models`）。详见[资源包文档](../packs.md#对话创作导入书籍与翻译世界包)。 |
| `revise <id> <request>` | 原子修改已有纯数据世界包。 |
| `translate <id> <lang>` | 翻译已有纯数据世界包并校验跨语言结构一致。 |

## 模型配置与 `decision@1`

推荐在**设置 → 模型**中配置（密钥存入 `models.json` 旁受权限保护的侧车文件），也可直接编辑 `~/.covel/models.json`。若想从环境变量读取密钥，将 `"key"` 字段设为环境变量名即可（如 `"DEEPSEEK_API_KEY"` 或 `"OPENAI_API_KEY"`）。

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
- **派生独立存档（Fork）**：`POST /games/:id/fork`（`{ step?, mode?: "line" | "all" }`）或 CLI `/fork [step]` 会创建独立存档，在第 0 步记录 `forkedFrom: { game, step }`，并克隆引用的 `assets@1` 文件，此后删除或修改任一存档互不影响。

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
