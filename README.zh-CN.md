# Covel V3

[English](README.md) · **简体中文**

> **开发中：** 这是基于新内核重构的下一代 Covel（`next` 分支）。版本迭代期间存档格式可能变化。如需稳定版本，请使用 [`main`](https://github.com/ackness/covel/tree/main) 分支。

一个极简内核加上随时可替换的插件。你可以在浏览器网页或命令行里游玩：模型负责讲述故事，规则插件负责记账、判定与战斗。

## 快速开始

需要 Node 26 与 pnpm。

```sh
pnpm install
node web/serve.ts        # 打开 http://localhost:3300
```

不配置模型也能直接试玩，此时系统会返回固定的演示回复。想接入真实模型，可以在网页的**设置 → 模型分工**中直接填写服务商、密钥与角色并测试连接，也可以手动编辑 `~/.covel-v3/models.json`：

```json
{
  "providers": { "main": { "url": "https://example.com/v1", "key": "MY_MODEL_KEY" } },
  "text": { "default": "main/some-model", "judge": "main/a-fast-model" }
}
```

服务商支持任意 OpenAI 兼容接口；`key` 填写保存密钥的环境变量名，而不是密钥本身。`narrate` 负责叙事，`judge` 负责记账与规则判定，`suggest` 负责行动建议，未单独配置的角色默认回退到 `default`。

## 存档、调整与远程游玩

所有存档都保存在 `~/.covel-v3/games.db`，网页端与命令行端共用同一份数据。如需改用 PostgreSQL，可设置环境变量 `COVEL_DATABASE_URL=postgres://...`（推荐，避免凭据出现在进程参数里）或传入 `--games postgres://...`，首次运行时会自动建表。

- **下载与恢复：** 在首页或局内菜单可以下载完整存档（含全部剧情与世界秘密），也可以通过**打开存档**导入为独立新局（需要相同世界、扩展与插件），还能改名、切换故事路线或删除存档。
- **边玩边改：** 开局前可勾选世界扩展，游玩中点右上角**调整本局**可以添加扩展或开关插件；接入模型后还可以直接描述想加入的人物、地点或目标，确认后再写入故事，随时可用**撤销**回退。
- **手机或异地访问：** 网页默认只监听本机。如需跨设备访问，先设置访问密码，再挂一层隧道：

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

如需允许公开访客在当前会话内存中使用自己的模型密钥，推荐通过环境变量 `COVEL_PUBLIC_MODEL_ORIGINS`（逗号分隔的 HTTPS 接口白名单，不覆盖默认 `CMD`）或追加 `--allow-model <url>` 启用：

```sh
docker run --rm -p 127.0.0.1:3300:3300 \
  -e COVEL_PUBLIC_MODEL_ORIGINS=https://api.openai.com/v1 \
  covel-v3
```

默认 `CMD` 附带 `--trust-proxy`，仅适用于前置了可信反向代理（如 Cloudflare、Caddy 或 nginx）并由代理写入 `X-Forwarded-For` / `X-Forwarded-Host` / `X-Forwarded-Proto` 的部署；若直接对外暴露容器而无反向代理，请覆盖 `CMD` 去掉 `--trust-proxy`（例如 `docker run --rm -p 3300:3300 covel-v3 --port 3300`），避免客户端伪造代理头。

## 命令行游玩

`node cli/play.ts` 无需浏览器即可游玩：直接输入你的行动，遇到编号选项输入数字即可。支持 `/undo` 撤销、`/retry` 重试、`/quit` 退出。

常用选项：`--help` 查看帮助，`--demo` 即使已配置模型也强制使用固定演示回复，`--game <名>` 继续已有存档，`--new` 开新局，`--language zh` 指定界面语言，`--save <文件>` 导出存档，`--restore <文件>` 从存档恢复新局。

## 多语言、主题与创作

- **语言：** 网页默认跟随浏览器语言，可在**设置**中随时切换；命令行跟随系统语言或 `--language`。故事使用开局时的语言书写，界面按钮、战斗提示与说明则会立即切换。为插件新增语言不需要改代码，在 `texts/` 下新建对应语言目录即可，缺失条目自动回退英文。
- **创作自己的世界与插件：** 阅读[从故事到可玩世界](docs/authors.md)，从 [`templates/world/`](templates/world/) 或 [`templates/plugin/`](templates/plugin/) 起步，并用 `node cli/pack.ts check <目录>` 校验。外部插件需要你审阅权限并授权后，才会在 QuickJS 沙箱中运行；对外公开部署时请同时做好操作系统层面的隔离。
- **主题：** 内置面板（Panel）、书卷（Book）、舞台（Stage）与夜幕（Nocturne）四套纯数据主题，详见[主题说明](docs/themes.md)。

架构与设计说明见 [dev/design.md](dev/design.md)。

## 许可证

[MIT](LICENSE)。内置字体保留 `themes/` 下各自的 SIL Open Font License (OFL) 许可文件。
