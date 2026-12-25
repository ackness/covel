# Covel V3

[English](README.md) · **简体中文**

> **开发中：** 这是基于新内核重构的下一代 Covel（`next` 分支）。版本迭代期间存档格式可能变化。如需稳定版本，请使用 [`main`](https://github.com/ackness/covel/tree/main) 分支。

一个极简内核加上随时可替换的插件。你可以在浏览器、命令行或桌面壳中游玩：模型负责讲述故事，规则插件负责记账、判定、时间、场景与战斗。

## 快速开始

需要 Node 26 与 pnpm。

```sh
pnpm install
node web/serve.ts        # 打开 http://localhost:3300
```

不配置模型也能直接试玩，此时系统会返回固定的演示回复。想接入真实模型，可以在网页的**设置 → 模型分工**中填写服务商、密钥与角色并测试连接（支持按任务配置参数与单价，并在**设置 → 网络**中配置 HTTP/HTTPS 代理），也可以编辑 `~/.covel-v3/models.json`：

```json
{
  "providers": {
    "main": { "type": "openai-compatible", "url": "https://example.com/v1", "key": "MY_MODEL_KEY" }
  },
  "text": { "default": "main/some-model", "judge": "main/a-fast-model" }
}
```

服务商支持 `openai`、`anthropic`、`google` 与 `openai-compatible`（默认）。`key` 填写保存密钥的环境变量名，而不是密钥本身；在网页中直接输入的密钥则保存在 `models.json` 旁边的受限密钥文件中。文本角色涵盖 `narrate`、`judge`、`suggest`、`compact`、`plan`、`actor`、`author`，未单独配置时自动回退到 `default`。可选的 `speech`（按需**朗读**）与 `image`（按需**配图**）只在玩家或插件显式请求时触发，且不会回退到 `default`。

## 内置世界与游玩方式

`worlds/` 目录随仓库提供四个中英双语世界：

- **`mistport`**（《雾港：雾静之时》）：港城探案，包含开局问答、任务线、图鉴、背包、检定、战斗与隐藏秘密。
- **`lantern-barrow`**（《提灯冢：灰苇挽歌》）：桌游风格地城探索，包含购点属性、装备词条、D&D 风格战术遭遇战（`official.combat-dnd`）与短/长休。
- **`last-train`**（《十一月的末班车》）：密闭灾变求生，包含世界时间、失败时钟、递增检定难度、人物/势力关系图与任务时限。
- **`haruka-academy`**（《遥风学园：海风文化祭》）：视觉小说风校园故事，包含对话叙述（`official.narrator-dialogue`）、昼夜背景立绘、好感度等级与隐藏选项。

任何世界都可以按默认配置两步开局，也可以在首页展开**自定义玩法与插件**（或在命令行使用 `--gameplay`、`--plugins`、`--without`），在四套纯数据玩法包（`story`、`tabletop-rpg`、`visual-novel`、`chronicle`）以及五种官方叙述插件（`official.narrator`、`official.narrator-dialogue`、`official.narrator-cast`、`official.narrator-gm`、`official.narrator-spectator`）之间自由组合。

## 存档、调整与远程游玩

所有存档都保存在 `~/.covel-v3/games.db`，网页端与命令行端共用同一份数据。如需改用 PostgreSQL，可设置环境变量 `COVEL_DATABASE_URL=postgres://...`（推荐，避免凭据出现在进程参数里）或传入 `--games postgres://...`，首次运行时会自动建表。旧版 Covel V1 的数据库与导出档会被只读识别并给出明确提示，不会改动原文件。

- **下载、路线与恢复：** 在首页或局内菜单可以下载完整 JSON 存档（含全部剧情、分支与世界秘密），也可以通过**打开存档**导入为独立新局（需要相同世界、扩展与插件），并支持改名、分支切换、回复版本对比与永久删除。
- **边玩边改：** 开局前可勾选世界扩展，游玩中点右上角**调整本局**可添加扩展、开关插件或修改玩家可见插件设置；接入模型后还可直接描述想加入的人物、地点或目标，审阅确认后再写入故事，随时可用**撤销**回退。
- **手机或异地访问：** 网页默认只监听 `127.0.0.1`。如需跨设备访问，先设置访问密码，再挂一层隧道：

```sh
COVEL_PASSWORD=... node web/serve.ts
cloudflared tunnel --url http://127.0.0.1:3300
```

浏览器会弹出用户名与密码框（用户名任意）。知道密码的人共用同一批存档与模型设置。

如需运行公开试玩服务（按访客内存隔离、浏览器 IndexedDB 存档、提供 `GET /healthz` 健康检查）：

```sh
docker build -t covel-v3 .
docker run --rm -p 127.0.0.1:3300:3300 covel-v3
```

容器以非 root 用户 `node` 运行，并在 `ENTRYPOINT` 中固定了 `--public`（追加 `--allow-model`、`--port` 等参数不会退回私有磁盘模式），监听 `0.0.0.0:$PORT`（默认 `3300`），`GET /healthz` 无需认证即可探测。

如需允许公开访客在当前会话内存中使用自己的模型密钥，推荐通过环境变量 `COVEL_PUBLIC_MODEL_ORIGINS`（逗号分隔的 HTTPS 接口白名单，或填 `default` 放行 OpenAI / Anthropic / Google 官方端点，不覆盖默认 `CMD`）或追加 `--allow-model <url|default>` 启用：

```sh
docker run --rm -p 127.0.0.1:3300:3300 \
  -e COVEL_PUBLIC_MODEL_ORIGINS=https://api.openai.com/v1 \
  covel-v3
```

默认 `CMD` 附带 `--trust-proxy`，仅适用于前置了可信反向代理（如 Cloudflare、Caddy 或 nginx）并由代理写入 `X-Forwarded-For` / `X-Forwarded-Host` / `X-Forwarded-Proto` 的部署；若直接对外暴露容器而无反向代理，请覆盖 `CMD` 去掉 `--trust-proxy`（例如 `docker run --rm -p 3300:3300 covel-v3 --port 3300`），避免客户端伪造代理头。

## 命令行游玩

`node cli/play.ts` 无需浏览器即可游玩：直接输入你的行动，遇到编号选项输入数字即可。内置命令包括 `/undo` 撤销、`/retry` 重试、`/set` 修改玩家插件设置、`/roll` 与 `/check` 主动掷骰检定（启用 `official.checks` 时）、`/auto [轮数]` 自动推进（旁观模式）与 `/quit` 退出。

运行 `node cli/play.ts --help` 查看完整选项（`--world`、`--with`、`--gameplay`、`--plugins`、`--without`、`--game`、`--new`、`--save`、`--restore`、`--language`、`--demo`、`--models`、`--debug`、`--packs`、`--games`）。

## 多语言、创作与扩展包

- **语言：** 界面、插件与主题内置英文（`en`）、简体中文（`zh`）、日语（`ja`）与俄语（`ru`）四种语言。网页默认跟随浏览器，可在**设置**中随时切换；命令行跟随系统语言或 `--language`。故事使用开局时的语言书写，界面按钮、提示与战斗信息则会立即切换。为插件新增语言不需要改代码，在 `texts/` 下新建对应语言目录即可，缺失条目自动回退英文。
- **创作、编辑与安装扩展包：** 阅读[从故事到可玩世界](docs/authors.md)，从 [`templates/world/`](templates/world/) 或 [`templates/plugin/`](templates/plugin/) 起步；也可以直接在私有网页端或通过 `cli/pack.ts` 校验、安装或对话生成纯数据世界包，并通过命令行导入 SillyTavern 角色卡与世界书（`import-sillytavern` 仅限命令行）：

```sh
node cli/pack.ts list
node cli/pack.ts check <目录>
node cli/pack.ts trust <插件ID>
node cli/pack.ts install <zip|owner/repo@ref>
node cli/pack.ts install <目录URL> --entry <条目ID>
node cli/pack.ts import-sillytavern card.png --out ~/.covel-v3/packs --id my-world
node cli/pack.ts create "云海峡谷上方的黄铜天文台" --id cloud-lens --language zh
```

外部插件必须先经你审阅权限并授权（`cli/pack.ts trust` 或**设置 → 权限**），才会在无 Node API、无文件与无网络访问的 QuickJS 沙箱中运行；对外公开部署时请同时做好操作系统层面的隔离。

## 主题

网页端内置八套纯数据主题（`panel` 面板、`book` 书卷、`stage` 舞台、`nocturne` 夜幕、`abyss` 深渊、`aurora` 极光、`modern` 现代与 `paper` 纸笺），并支持在**设置 → 外观**中实时微调配色与排版、保存或导入/导出纯数据自定义主题，详见[主题说明](docs/themes.md)。

## 桌面壳与文档站

- **桌面端（`desktop/`）：** 独立于根目录 workspace 的可选 Electron 外壳，在 `127.0.0.1` 上以每次启动独立认证令牌与隔离数据目录拉起 V3 服务：
  ```sh
  pnpm --dir desktop install
  pnpm --dir desktop run dev        # 或 dist:mac / dist:win / dist:linux
  ```
- **静态文档站（`site/`）：** 直接从 `README*.md` 与 `docs/*.md` 生成中英文静态站点：
  ```sh
  pnpm --dir site run check
  pnpm --dir site run build
  pnpm --dir site run preview
  ```

架构设计、接口规范、工程实践与后续方向见 [dev/design.md](dev/design.md)、[dev/spec.md](dev/spec.md)、[dev/practices.md](dev/practices.md) 与 [dev/later.md](dev/later.md)。

## 许可证

[MIT](LICENSE)。内置字体保留 `themes/` 下各自的 SIL Open Font License (OFL) 许可文件。
