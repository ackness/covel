# 部署、配置与环境变量

Covel 开箱即可零配置本地运行，也支持通过 Node 26（`mise.toml` 锁定 Node `26.13.1` 与 pnpm `12.30.1`）或 Docker 以私有自托管或公开试玩模式部署。

## 存储与数据目录

所有个人存档、模型设置、已安装资源包、媒体资产、备份与更新渠道偏好都统一保存在同一目录中（默认 `~/.covel/`，可通过 `COVEL_HOME` 覆盖）：

- `games.db`：仅追加的 SQLite 步骤树存档（Web、CLI 与桌面端共享）
- `studio.db`：创作工坊（Pack Studio）草稿与会话
- `models.json`：模型提供方地址与任务分配（API 密钥按环境变量名存放，或保存在 `models.json` 旁受权限保护的侧车文件中）
- `packs/`：已安装或自建的世界包、主题包与插件（CLI、桌面端与本地 Web 默认共享；可通过 `covel --home <dir> config` 或 `covel --home <dir> plugin add ...` 指向其他目录）
- `.agents/skills/`：标准 Agent Skills（`create-world`、`create-plugin`），由 `install.sh` 与 `covel skills sync` 自动同步
- `assets/`：本地生成或上传的媒体资产
- `backups/`：更新前的自动 SQLite 快照（桌面端）
- `update.json`：更新渠道偏好（`github` 或 `custom` 自定义 CDN / Cloudflare R2）
- `ignored-update.json`：最近忽略的桌面端更新提醒版本（在回环端口重启后仍保持记忆）

当 Windows 便携版可执行文件旁存在 `covel-data/` 目录时，程序会自动切换到随身便携模式。旧版 Covel V1 数据库与导出归档会被只读识别并给出明确提示后拒绝，不会修改原有文件。

如需改用 PostgreSQL 存储游戏存档，可设置 `COVEL_DATABASE_URL=postgres://...`（或 `postgresql://...`，推荐通过环境变量传入，避免凭据出现在进程列表中），或传入 `--games postgres://...`。数据表会在首次使用时自动创建。

## 从其他设备访问（私有模式）

默认情况下，`node web/serve.ts` 仅监听 `127.0.0.1:3300`。如需安全开放私有实例，请设置 `COVEL_PASSWORD` 并在前方配置 TLS 或隧道：

```sh
COVEL_PASSWORD=... node web/serve.ts
cloudflared tunnel --url http://127.0.0.1:3300
```

持有密码的访问者共享同一套存档与模型配置。

## Docker 部署

### 公开试玩模式（默认镜像）

仓库内置的 [`Dockerfile`](../../Dockerfile) 会构建 `web-ui/dist/`，以非 root 用户 `node` 运行，在 `ENTRYPOINT` 中固定 `--public`，监听 `0.0.0.0:$PORT`（默认 `3300`），并暴露免鉴权的 `GET /healthz`：

```sh
docker build --build-arg COVEL_BUILD_COMMIT="$(git rev-parse HEAD)" -t covel .
docker run --rm -p 127.0.0.1:3300:3300 \
  -e COVEL_PUBLIC_MODEL_ORIGINS=default \
  covel
```

在 `--public` 模式下：

- 每位访客都会获得独立的内存运行时，存档保存在访客浏览器的 IndexedDB 中。
- 浏览器将访客的模型配置和 API 密钥加密后写入 localStorage，加密用的不可导出 AES-GCM 密钥单独保存在 IndexedDB。加载时会迁移旧配置，服务器重启后可自动恢复。服务器只在内存中暂存凭据。如果 Web Crypto 或 IndexedDB 不可用，新密钥仅限当前会话使用。请使用可信的 HTTPS 站点，同源脚本仍可调用浏览器中的加密密钥。
- 用 `COVEL_PUBLIC_MODEL_ORIGINS` 或可重复的 `--allow-model` 设置访客能连接的接口。留空时只允许演示模式。
- 默认 `CMD` 启用了 `--trust-proxy`，适用于位于可信反向代理（Cloudflare、Caddy、nginx）后的部署。请在代理层配置 TLS 与 gzip/brotli，关闭 SSE 流（`/games/:id/events`）的代理缓冲，并将宿主机端口绑定在 `127.0.0.1` 以防客户端绕过代理。如不使用反向代理，可覆盖 `CMD` 去掉 `--trust-proxy`（例如 `docker run --rm -p 3300:3300 covel --port 3300`）。

### 公开站点的模型设置

在**设置 → 模型**中选择预设或填写接口地址，选择协议和模型，然后测试连接并保存。每位访客一次使用一个文本模型。支持 OpenAI 兼容的 Chat Completions、OpenAI Responses、Anthropic Messages、Google Gemini 和 Vercel AI Gateway。宿主插件只在私有模式下可用。

OpenAI、Claude 和 Gemini 默认选中轻量模型。可点击示例切换档位，或点**获取模型**向当前接口查询最新列表。列表较长时可以搜索，刷新不会改变当前选择。列表中的模型能否使用取决于账号权限。如果服务商未提供列表接口，仍可手动输入模型 ID。OpenRouter 和 Vercel AI Gateway 的公开列表无需密钥。使用千问或 GLM 订阅时，获取列表、测试和保存前都要确认授权。

如需自动跟随某个系列的新版本，可在 OpenRouter 的列表中搜索 `latest` 并选择[模型别名](https://openrouter.ai/docs/guides/features/latest-resolution)，例如 `~openai/gpt-luna-latest`。实际版本由 OpenRouter 根据账号权限和路由策略选择。

站长可用逗号组合以下选项。`default` 内置名单会随版本更新。若要固定允许的接口，请只填写具体的 HTTPS 基础地址。

- `default` 包含 DeepSeek、OpenAI、Anthropic、Google、OpenRouter、Groq 以及下表中的四个订阅入口。也可以列出具体的 HTTPS 基础地址，如 `https://gateway.example.com/team/v1`，限制域名、端口和路径前缀。
- `custom` 允许访客自行指定公网 HTTPS 基础地址，会放开上述白名单限制。请勿在地址中填写凭据、查询参数或片段。站点服务器会向该地址发送模型请求，拒绝私网解析结果和重定向。只想开放指定服务商时，请省略此项。
- `relay` 允许浏览器访问玩家本机（如 `http://127.0.0.1:11434/v1` 或 `http://localhost:1234/v1`）以及有可信 HTTPS 证书的局域网服务（私有 IPv4 或 `.local` 主机名）。本地密钥可留空。模型服务的 CORS 设置必须允许当前站点的来源（含协议和端口），例如 `https://demo.covel.cc`。按浏览器提示允许访问本地网络，游玩时保持页面打开。

中继模式下，提示词和回复仍经过站点服务器，填写的密钥也会暂存于服务器内存。只在信任的站点使用。反向代理须关闭 `/models/discover`、`/models/test` 和 `/games` 下各请求的流式响应缓冲，并允许 `POST /models/relay` 分块回传。

### 订阅通道

以下预设使用中国大陆站点的 OpenAI 兼容接口。选择与订阅匹配的地址和密钥。Covel 不会在请求失败后改用按量计费接口。

| 套餐 | 接口基础地址 | 使用条件 |
| --- | --- | --- |
| [Qwen Coding Plan](https://help.aliyun.com/zh/model-studio/base-url) | `https://coding.dashscope.aliyuncs.com/v1` | 仅限指定工具的交互场景，不允许用于自定义应用后端。 |
| [Qwen Token Plan](https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage) | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` | 同样限制后端调用，不能与 Coding Plan 混用密钥。 |
| [GLM Coding Plan](https://docs.bigmodel.cn/cn/coding-plan/tool/others) | `https://open.bigmodel.cn/api/coding/paas/v4` | 智谱限定可用工具，Covel 未列入名单。 |
| [MiniMax M Plan](https://platform.minimax.cn/docs/m-plan/faq) | `https://api.minimax.cn/v1` | 订阅密钥使用套餐额度和积分。普通 API 密钥会按量计费。 |

Covel 通过服务器请求公网模型。在公开站使用千问或 GLM 订阅前，请先取得服务商对该用途的明确授权，再在模型设置中确认。确认开关只记录你的声明，不会授予权限。切换地址或协议后需要重新确认。OpenRouter 和 Groq 使用各自的 API 密钥。

### Render Blueprint（公开试玩）

仓库根目录包含 [`render.yaml`](../../render.yaml) Blueprint，可直接构建 [`Dockerfile`](../../Dockerfile)、监听 `0.0.0.0:10000`、探测 `GET /healthz`，将 V8 老生代内存上限设为 `256 MB` 以适配 Render 512 MB 免费档位，启用 `COVEL_PUBLIC_MODEL_ORIGINS=custom,relay`，并在 `COVEL_PUBLIC_REPO` 旁展示 Render 注入的 `RENDER_GIT_COMMIT`。在 Render 控制台通过 **New → Blueprint** 连接仓库即可部署（如从 Fork 部署，请同步修改 `COVEL_PUBLIC_REPO`）。

### 私有自托管容器

覆盖入口命令去掉 `--public`，为 `/data` 挂载持久卷，绑定回环地址并设置 `COVEL_PASSWORD`：

```sh
docker run --rm -p 127.0.0.1:3300:3300 -v covel-data:/data -e COVEL_PASSWORD=... \
  --entrypoint node covel web/serve.ts --host 0.0.0.0 \
  --games /data/games.db --models /data/models.json --packs /data/packs
```

### 使用 `.env` 文件

Covel 不会自动加载 `.env` 文件。请复制 [`.env.example`](../../.env.example) 为 `.env`，并在启动 Node 或 Docker 时显式传入：

```sh
node --env-file=.env web/serve.ts
docker run --rm --env-file .env -p 127.0.0.1:3300:3300 covel
```

## 独立无前端 CLI 与模型配置

在 Linux 或 macOS（`x64` / `arm64`）上安装不含前端的独立 `covel` CLI 包（`covel-cli-<version>.tar.gz`，排除 `web/`、`web-ui/`、主题 CSS/字体与 `desktop/`）：

```sh
curl -fsSL https://raw.githubusercontent.com/ackness/covel/main/install.sh | bash
```

- 程序安装在 `${PREFIX:-$HOME/.local}/lib/covel/`（`versions/<version>/` 与原子切换的 `current` 软链），入口 shim 位于 `${PREFIX:-$HOME/.local}/bin/covel`；存档、模型配置、资源包与已同步的 Agent Skills 独立保存在 `${COVEL_HOME:-$HOME/.covel}`（默认与桌面端和本地 Web 共享）。
- 每次安装或升级会自动将随版本打包的 Agent Skills（`create-world`、`create-plugin`）同步到 `${COVEL_HOME:-$HOME/.covel}/.agents/skills/`。可通过 `covel --home <dir> ...` 查看配置（`covel config`）或为 Docker 挂载卷 / 便携目录安装插件（`covel plugin add ...`）。
- 若本机 `PATH` 中缺少 `node >= 26`，`install.sh` 会自动下载并校验私有 Node 26 到 `$PREFIX/lib/covel/node/`，不修改系统 Node。
- 安装器支持的环境变量：`PREFIX`、`COVEL_VERSION`、`COVEL_RELEASE_BASE_URL`、`COVEL_NODE_VERSION`、`COVEL_NODE_BASE_URL`、`COVEL_NODE`。执行 `bash install.sh --uninstall` 可仅卸载受管程序文件并完整保留 `${COVEL_HOME:-$HOME/.covel}`。
- 从源码构建无前端 CLI 发行包：`node scripts/pack-cli.ts --out <dir>`。

在私有网页或桌面端接入真实模型时，打开**设置 → 模型**，选择提供方并填入 API 密钥（密钥存入 `models.json` 旁受权限限制的侧车文件）。纯 CLI 环境下可直接编辑 `~/.covel/models.json`（将 `"key"` 字段设为环境变量名，如 `OPENAI_API_KEY`），再用 `covel models check` 校验配置。

完整 `covel` 命令树（`play`、`new`、`screen`、`view`、`inspect`、`call`、`say`、`pick`、`resume`、`steps`、`games`、`models`、`plugin`、`init`、`skills`、`config`、`pack`）与 NDJSON `--stdio` 协议见[CLI、模型配置与存档](reference/cli-and-models.md)。

## 命令行参数与环境变量（Web 服务）

| 参数 / 环境变量 | 模式 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--port <n>` / `PORT` | 全部 | `3300` | HTTP 监听端口 |
| `--host <ip>` / `COVEL_HOST` | 全部 | `127.0.0.1`（Docker 中为 `0.0.0.0`） | HTTP 监听地址 |
| `COVEL_PASSWORD` | 全部 | 未设置 | 除 `/healthz` 外所有路由的 HTTP Basic Auth 密码（仅支持环境变量，避免暴露在进程参数中） |
| `--games <path\|url>` / `COVEL_DATABASE_URL` | 私有 | `~/.covel/games.db` | SQLite 文件路径或 `postgres://` / `postgresql://` 连接串（除非显式传入非默认 `--games`，否则优先使用 `COVEL_DATABASE_URL`） |
| `COVEL_HOME` | 私有 / 桌面端 | `~/.covel` | 统一的玩家数据目录（`games.db`、`studio.db`、`models.json`、`update.json`、`packs/`、`assets/`、`backups/`） |
| `--models` / `--packs` / `--debug` | 私有 | `~/.covel/models.json`、`~/.covel/packs`、关闭 | 模型配置/密钥路径、外部资源包目录，以及可选的 JSONL 调试日志 |
| `--worlds` / `--themes` | 全部 | 内置 `worlds/`、`themes/` | 覆盖内置世界目录或主题目录 |
| `--public` | 公开 | `false`（`Dockerfile` 默认固定开启） | 隔离的内存访客池；服务端磁盘零持久化；禁用创作工坊与资源包安装 |
| `--trust-proxy` | 公开 | `false`（`Dockerfile` `CMD` 默认开启） | 信任前置反向代理传入的 `X-Forwarded-For` 与 `X-Forwarded-Proto` |
| `--allow-model <url\|default\|custom\|relay>` / `COVEL_PUBLIC_MODEL_ORIGINS` | 公开 | 未设置（仅演示模式） | 访客模型选项（可重复参数或逗号分隔环境变量） |
| `COVEL_BUILD_COMMIT` / `COVEL_PUBLIC_REPO` | 全部 | 依次读取 `COVEL_BUILD_COMMIT` / `RENDER_GIT_COMMIT` / `GIT_SHA` / `SOURCE_COMMIT` / `GITHUB_SHA` / `build-info.json` / `git HEAD`，以及 `https://github.com/ackness/covel` | 显示在**设置 → 通用**与公开试玩提示栏中的提交哈希与仓库 HTTPS 地址 |
| `COVEL_UPDATE_SOURCE` / `COVEL_UPDATE_URL` / `COVEL_NO_UPDATE_CHECK` | 私有 / 桌面端 | `github`、未设置、未设置 | 覆盖更新源（`github` 或 `custom` 自定义 HTTPS CDN / Cloudflare R2 基础 URL），或设为 `1` 关闭启动时的静默检查 |
| `COVEL_HEALTH_FILE` | 全部 | 未设置（Docker 中为 `/tmp/covel-health.json`） | 启动就绪后写入的独占标记文件，供 `node web/healthcheck.ts` 配合 `GET /healthz` 检查 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | 私有 | 未设置 | 模型请求的出站代理（可在**设置 → 网络**中覆盖） |

## 桌面端更新签名密钥

桌面端的增量更新与全量覆盖更新在应用代码层之前，都会校验 Ed25519 清单签名：

```sh
pnpm --dir desktop run runtime:keygen
```

请仅将私钥存放在 GitHub Actions Secret `COVEL_UPDATE_PRIVATE_KEY` 中，将公钥存放在 GitHub Actions Variable `COVEL_UPDATE_PUBLIC_KEY`（或 `desktop/src/update-key.ts`）中。在 `.github/workflows/release.yml` 中，干跑演练（`publish_release: false`）不会注入私钥；正式发布（`publish_release: true`）强制要求同时配置公私钥，且仅在独立的 `pack-runtime.ts sign` 步骤中注入私钥、使用 `COVEL_UPDATE_PUBLIC_KEY` 反验 `covel-runtime-manifest.json.sig`，缺密钥或验签失败均会直接阻断发布。更新清单与更新日志规范见[更新日志与更新源说明](updates.md)。

## 安全说明

- 外部插件必须经过明确授权（`covel pack trust <id>` 或**设置 → 权限**），且在 QuickJS 沙箱中执行，无法访问 Node、文件系统或网络 API。
- 外部与自定义主题仅包含纯 CSS 与 JSON（不含任何脚本），并由四层安全模式兜底（`?safe=1`、连按 5 次 `Escape`、15 秒试用倒计时与 DOM 可见性哨兵）。
- 面向公网部署时，请始终将 `--public` 与容器/系统隔离及反向代理配合使用。
