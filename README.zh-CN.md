# Covel

[English](README.md) · **简体中文**

> **开发中：** 这是基于新内核重构的下一代 Covel（`next` 分支）。版本迭代期间存档格式可能变化。如需稳定版本，请使用 [`main`](https://github.com/ackness/covel/tree/main) 分支。

一个极简内核加上随时可替换的插件。你可以在网页端（`web-ui/`）、命令行或桌面壳中游玩：模型负责讲述故事，规则插件负责记账、判定、时间、场景与战斗。

## 快速开始

需要 Node 26 与 pnpm。

```sh
pnpm install
pnpm --dir web-ui install && pnpm --dir web-ui run build
node web/serve.ts        # 打开 http://localhost:3300
```

不配置模型也能直接试玩，此时系统会返回演示回复。想接入真实模型，可以在网页的**设置 → 模型**中填写服务商、密钥与角色（内置 OpenAI、Anthropic、Google、OpenRouter、DeepSeek、通义千问 DashScope、Vercel AI Gateway 与 Ollama 预设，支持一键**拉取模型列表**与连接测试、按任务配置参数与单价，并在**设置 → 网络**中配置 HTTP/HTTPS 代理），也可以编辑 `~/.covel/models.json`：

```json
{
  "providers": {
    "main": { "type": "openai-compatible", "url": "https://example.com/v1", "key": "MY_MODEL_KEY" }
  },
  "text": { "default": "main/some-model", "judge": "main/a-fast-model" }
}
```

服务商支持 `openai`、`anthropic`、`google`、`vercel`（Vercel AI Gateway）与 `openai-compatible`（默认）。`key` 填写保存密钥的环境变量名，而不是密钥本身；在网页中直接输入的密钥则保存在 `models.json` 旁边的受限密钥文件中。文本角色涵盖 `narrate`、`judge`、`suggest`、`compact`、`plan`、`actor`、`author`，未单独配置时自动回退到 `default`。可选的 `decision`（`decision@1/decide` 决策模型）、`speech`（按需**朗读**）、`transcribe`（按需输入框语音转文字）与 `image`（按需**配图**，按回合持久化并随刷新与派生存档保留）只在显式请求时触发，且不会回退到 `default`。

## 内置世界、阅读视图与游玩方式

`worlds/` 目录随仓库提供四个玩法各异的中英双语世界，均配有专属视觉主题、场景背景与原创无缝循环环境音（`.ogg`）：

- **`mistport`**（《雾港：雾静之时》，`ink-mist` 主题）：港城探案，包含六段潮汐时钟（`official.time`）、场景与立绘（`official.scene`）、人物/势力关系、世界规则、百分制（`percentile` 1d100）检定、任务图鉴、背包与海港雾音。
- **`lantern-barrow`**（《提灯冢：灰苇挽歌》，`lantern-chronicle` 主题）：桌游风格地城探索，包含一次性购点属性、装备词条、D&D 风格战术遭遇战（`official.combat-dnd`）、短/长休、场景立绘、势力关系与地城环境音。
- **`last-train`**（《十一月的末班车》，`midnight-dossier` 主题）：密闭灾变求生，包含世界时间、失败时钟、递增检定难度、人物/势力关系图、任务时限、隧道场景与地铁环境音。
- **`haruka-academy`**（《遥风学园：海风文化祭》，`breeze-stage` 主题）：视觉小说风校园故事，包含对话叙述（`official.narrator-dialogue`）、昼夜背景立绘、好感度等级、隐藏选项、纪念小物背包与海风黄昏环境音。

任何世界都可以按默认配置两步开局（当安装超过四个世界时自动提供按名称/简介搜索筛选），也可以在首页展开**自定义玩法与插件**（或在命令行使用 `--gameplay`、`--plugins`、`--without`），在八套纯数据玩法包（`story`、`tabletop-rpg`、`visual-novel`、`chronicle`、`minimal`、`ensemble`、`gm`、`spectator`）、五种官方叙述插件（`official.narrator`、`official.narrator-dialogue`、`official.narrator-cast`、`official.narrator-gm`、`official.narrator-spectator`）以及自然语言持续状态与语义代理（`official.agent`、`official.watch`）与可选角色包代理（`official.actors`）之间自由组合。游玩时可在**阅读**（支持安全 GFM Markdown、思考过程折叠、备选回复、持久化的段内配图与灯箱预览及 BGM 平滑淡入淡出/避让）与**舞台**（含沉浸全屏）视图间无缝切换，通过顶栏搜索或 `Ctrl/Cmd+K` 在不可变剧情摘要与完整历史间全文检索（`history@1`），拖拽调节或浮动停靠**侧栏面板**（含可缩放拖拽的关系图），导出 Markdown 故事记录，并通过插件驱动的一次性交互表单完成各类操作。

## 存档树、分支、派生新档与边玩边改

所有存档均以仅追加步骤树的形式保存在 `~/.covel/games.db`（网页端与命令行共用）。如需改用 PostgreSQL，可设置环境变量 `COVEL_DATABASE_URL=postgres://...`（推荐，避免凭据出现在进程参数里）或传入 `--games postgres://...`，首次运行时会自动建表。旧版 Covel V1 的数据库与导出档会被只读识别并给出明确提示，不会改动原文件。

- **撤销、版本对比、分支与派生新档（Fork）：** 可原地改写任意玩家发言、并排对比不同回复版本、回溯到历史步骤（`goto`），或从任意步骤**派生为独立新档**（`POST /games/:id/fork`，支持 `mode: "line" | "all"`，保留 `forkedFrom` 血缘并克隆隔离媒体资产；命令行使用 `/fork [step]`）。
- **导出、恢复与管理：** 支持在首页或局内下载完整 JSON 存档（含全部分支与世界秘密）、通过**打开存档**恢复为独立副本、改名或永久删除。
- **边玩边改：** 开局前可勾选世界扩展，游玩中点**调整本局**可添加扩展、开关插件、修改玩家可见插件设置，或通过自然语言提案新增人物、地点与目标（命令行 `/add`），一切修改原子提交且可随时撤销。

## 异地访问与公开试玩模式

网页默认只监听 `127.0.0.1`。跨设备访问时先设置访问密码，再挂一层隧道：

```sh
COVEL_PASSWORD=... node web/serve.ts
cloudflared tunnel --url http://127.0.0.1:3300
```

知道密码的人共用同一批存档与模型设置。如需运行公开试玩服务（按访客内存隔离、浏览器 IndexedDB 存档、未配模型时按世界给出配置引导、顶部可关闭开源部署哈希提示栏、提供 `GET /healthz` 健康检查）：

```sh
docker build --build-arg COVEL_BUILD_COMMIT="$(git rev-parse HEAD)" -t covel .
docker run --rm -p 127.0.0.1:3300:3300 covel
```

容器会构建并打包 `web-ui/dist/`，以非 root 用户 `node` 运行，并在 `ENTRYPOINT` 中固定 `--public`，监听 `0.0.0.0:$PORT`（默认 `3300`），无认证暴露 `GET /healthz`。如需允许公开访客使用自己的模型密钥（保存在访客浏览器，游玩时仅在服务器内存中临时使用并请求访客选择的服务商、绝不写入服务器持久化存储，且在服务重启后自动恢复），推荐通过 `COVEL_PUBLIC_MODEL_ORIGINS`（逗号分隔的 HTTPS 接口白名单，或填 `default` 放行 OpenAI / Anthropic / Google 官方端点）或追加 `--allow-model <url|default>` 启用：

```sh
docker run --rm -p 127.0.0.1:3300:3300 \
  -e COVEL_PUBLIC_MODEL_ORIGINS=default \
  covel
```

默认 `CMD` 附带 `--trust-proxy`，仅适用于前置可信反向代理（Cloudflare、Caddy、nginx）的部署：建议由反代处理 TLS 与 gzip/brotli 压缩、关闭 SSE 接口（`/games/:id/events`）的代理缓冲，并将宿主机端口绑定在 `127.0.0.1` 防止绕过反代直连。若直接对外暴露容器而无反向代理，请覆盖 `CMD` 去掉 `--trust-proxy`（例如 `docker run --rm -p 3300:3300 covel --port 3300`）。如需在容器中以私有自托管模式持久化存档，请覆盖 entrypoint 去掉 `--public`、挂载数据卷、仅监听回环地址并设置 `COVEL_PASSWORD`：

```sh
docker run --rm -p 127.0.0.1:3300:3300 -v covel-data:/data -e COVEL_PASSWORD=... \
  --entrypoint node covel web/serve.ts --host 0.0.0.0 --games /data/games.db --models /data/models.json --packs /data/packs
```

### 部署参数与环境变量速查

| 参数 / 环境变量 | 适用模式 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--port <n>` / `PORT` | 通用 | `3300` | HTTP 监听端口 |
| `--host <ip>` / `COVEL_HOST` | 通用 | `127.0.0.1`（Docker 内为 `0.0.0.0`） | HTTP 监听地址 |
| `COVEL_PASSWORD` | 通用 | 未设置 | 除 `/healthz` 外全部接口的 HTTP Basic Auth 访问密码（仅支持环境变量，避免暴露在进程参数里；常用于私有部署） |
| `--games <path\|url>` / `COVEL_DATABASE_URL` | 私有 | `~/.covel/games.db` | SQLite 路径或 `postgres://` 连接串（`--games` 未改为非默认值时生效 `COVEL_DATABASE_URL`） |
| `COVEL_HOME` | 私有 / 桌面端 | `~/.covel` | 统一的玩家数据目录（`games.db`、`studio.db`、`models.json`、`update.json`、`packs/`、`assets/`、`backups/`，与旧版 `covel.db`/`config.toml` 文件名互不冲突）；Windows 便携版旁若存在 `covel-data/` 目录会自动启用随身模式 |
| `--models` / `--packs` / `--debug` | 私有 | `~/.covel/models.json`、`~/.covel/packs`、调试日志关闭 | 模型与密钥配置、额外扩展包目录及可选 JSONL 调试日志路径 |
| `--worlds` / `--themes` | 通用 | 内置 `worlds/`、`themes/` | 覆盖内置世界或主题包目录 |
| `--public` | 公开站 | `false`（`Dockerfile` 默认固定开启） | 按访客内存隔离、访客数据不落盘持久化，禁用创作工坊与装包 |
| `--trust-proxy` | 公开站 | `false`（`Dockerfile` `CMD` 默认开启） | 信任前置反代的 `X-Forwarded-For` / `X-Forwarded-Proto` |
| `--allow-model <url\|default>` / `COVEL_PUBLIC_MODEL_ORIGINS` | 公开站 | 未设置（纯演示） | 放行访客自带密钥的 HTTPS 上游白名单（可重复传参或逗号分隔；`default` 放行 OpenAI / Anthropic / Google） |
| `COVEL_BUILD_COMMIT` / `COVEL_PUBLIC_REPO` | 通用 | 依次取首个非空的 `COVEL_BUILD_COMMIT` / `GIT_SHA` / `SOURCE_COMMIT` / `GITHUB_SHA` / `build-info.json` / `git HEAD`，仓库默认 `https://github.com/ackness/covel` | 在 **设置 → 通用**（及公开站顶部提示栏）显示的提交哈希与干净 HTTPS 开源仓库地址 |
| `COVEL_UPDATE_SOURCE` / `COVEL_UPDATE_URL` / `COVEL_NO_UPDATE_CHECK` | 私有 / 桌面端 | `github`、未设置、未设置 | 覆盖更新通道（`github` 或 `custom` 静态 CDN / Cloudflare R2 基础地址）或禁用启动静默检查（`1`）；也可在 **设置 → 通用** 或 `<dataDir>/update.json` 中直接切换 |
| `COVEL_HEALTH_FILE` | 通用 | 未设置（Docker 内为 `/tmp/covel-health.json`） | 监听就绪后写入的独占探活标记，供 `node web/healthcheck.ts` 探测 `GET /healthz` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | 私有 | 未设置 | 模型出站代理（可在网页 **设置 → 网络** 覆盖） |

## 命令行游玩

`node cli/play.ts` 无需浏览器即可游玩：直接输入你的行动，遇到编号选项输入数字即可。内置命令包括 `/undo` 撤销、`/retry` 重试、`/fork [step]` 派生新档、`/search <关键词>` 与 `/expand <起> <止>` 全文检索并展开已压缩历史、`/form <序号> [键=值 ... | auto]` 提交插件表单（支持带引号的键与值）、`/set` 修改玩家插件设置、`/time` 查看世界时间（启用 `official.time` 时）、`/roll` 无状态掷骰工具（启用 `official.checks` 时）、`/auto [轮数]` 自动推进（旁观模式）与 `/quit` 退出。运行 `node cli/play.ts --help` 查看全部参数。

## 多语言、创作与扩展包

界面、插件与主题内置英文（`en`）、简体中文（`zh`）、日语（`ja`）与俄语（`ru`）四种语言。菜单与提示可随时立即切换，故事保持开局语言；新增语言只需在对应 `texts/` 下添加翻译目录。

阅读[从故事到可玩世界](docs/authors.md)，从 [`templates/world/`](templates/world/) 或 [`templates/plugin/`](templates/plugin/) 起步；私有模式下可在首页打开**创作工坊（Pack Studio）**以对话方式创建、二创、实时预览、校验并原子保存世界、主题或沙箱插件（新建插件需显式授权后运行），也可以直接编辑或删除自创纯数据世界，或在**设置 → 扩展包**与 `cli/pack.ts` 中管理：

```sh
node cli/pack.ts list
node cli/pack.ts check <目录>
node cli/pack.ts trust <插件ID>
node cli/pack.ts install <zip|owner/repo@ref>
node cli/pack.ts install <目录URL> --entry <条目ID>
node cli/pack.ts create "云海峡谷上方的黄铜天文台" --id cloud-lens --language zh
```

外部插件必须先经审阅权限并授权（`cli/pack.ts trust` 或**设置 → 权限**），才会在无 Node API、无文件与无网络访问的 QuickJS 沙箱中运行；对外公开部署时请同时做好操作系统层面的隔离。

## 主题包与四层安全模式

网页端在 `themes/<id>/` 下内置五套支持明暗双色的结构化主题包：`default`（默认，含影院画幅 / 杂志双栏 / 极简工作台三种首页版式）、`ink-mist`（水墨雾港）、`lantern-chronicle`（提灯纪事）、`midnight-dossier`（子夜档案）与 `breeze-stage`（海风舞台）。每个主题包可声明主题参数，在**设置 → 外观**与**本局设置**中自动渲染，支持**全局 / 当前世界 / 当前存档**三层作用域、实时排版配色微调、按类别选择性导入导出设置，以及纯 JSON 自定义主题导入导出。

外部与自定义主题内置**四层零代码安全模式保护**：`?safe=1` 应急入口、2 秒内连按 5 次 `Escape` 紧急脱困、外部/自定义主题 15 秒试用确认与自动回滚，以及 300ms 页面可见性哨兵（主区域或设置入口被隐藏/遮挡时自动退回默认主题）。详见[主题说明](docs/themes.md)。

## 桌面壳与文档站

- **桌面端（`desktop/`）：** 独立于根目录 workspace 的可选 Electron 外壳，打包 `web-ui/dist/` 并在 `127.0.0.1` 上以每次启动独立认证令牌运行本地服务，内置秒开启动页与 Portable 便携版解压闪屏；玩家数据默认统一存放在易编辑的 `~/.covel/`（与旧版文件名及 Electron `userData/runtime/` 更新缓存完全分离）。支持在 **GitHub Releases** 与 **自定义 CDN / Cloudflare R2** 之间自由切换通道，并支持 **三层增量更新**（`code`/`deps`/`worlds` 复用未变层）与 **全量覆盖更新**（Ed25519 验签 + 崩溃自动回滚；运行 `pnpm --dir desktop run runtime:keygen` 可生成签名密钥对并配置 `COVEL_UPDATE_PRIVATE_KEY` / `COVEL_UPDATE_PUBLIC_KEY`）。
- **静态文档站（`site/`）：** 直接从 `README*.md` 与 `docs/*.md` 生成中英文静态站点（`pnpm --dir site run check`、`build`、`preview`）。

架构设计、接口规范、工程实践与后续方向见 [dev/design.md](dev/design.md)、[dev/spec.md](dev/spec.md)、[dev/practices.md](dev/practices.md) 与 [dev/later.md](dev/later.md)。

## 许可证

[MIT](LICENSE)。内置字体保留 `themes/` 下各自的 SIL Open Font License (OFL) 许可文件。
