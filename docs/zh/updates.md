# 更新日志与更新源说明

打开**设置 → 通用 → 版本与更新 → 更新日志**，即可离线阅读当前已安装版本的变更，或查看待安装更新的说明。关闭更新提醒后，浏览器会记住对应版本；桌面端还会在数据目录中持久化最近忽略的版本，即使回环端口重启也不会反复打扰。若当前有其他弹窗打开，自动提醒会延后显示。公开试玩模式不启用此功能。

## 准备一次发布

在 [web/covel-changelog.json](../../web/covel-changelog.json) 的 `releases` 数组开头追加一条记录，保留历史版本以便跨版本升级的玩家查阅。顶层对象包含 `schema: 1` 与非空数组 `releases`，单条发布记录示例如下：

```json
{
  "version": "0.2.0",
  "date": "2026-12-27",
  "items": [{
    "category": "features",
    "area": {"en": "Studio", "zh": "创作工坊"},
    "summary": {"en": "Preview changes", "zh": "预览修改"},
    "details": [{"en": "themes", "zh": "主题"}, {"en": "worlds", "zh": "世界"}],
    "pr": 42
  }]
}
```

- 使用不带前缀 `v` 与构建元数据的唯一语义化版本号；ISO 日期可选；至少包含一条 `items` 变更项。
- `category` 可选 `features`、`improvements`、`performance`、`fixes` 或 `other`，`summary` 写成简短独立的一句话。可选字段包括模块名 `area`、展示在括号内的细项列表 `details`，以及正整数 PR 编号 `pr`。
- 每条 `summary`、`area` 与 `details` 都必须提供非空的英文 `en` 文本，可按需补充 `zh`、`ja`、`ru`；缺失的语言会逐字段回退至英文。所有字段均为纯文本。
- 桌面端运行时打包脚本会校验该文件结构、核对首条版本与运行时一致，并生成精简的 `covel-changelog.json`（上限 256 KiB）。手动发布工作流（`.github/workflows/release.yml`，通过 `workflow_dispatch` 触发，支持可选 `site_base` 与 `publish_release` 参数）在构建前会先运行 `preflight` 任务（校验版本一致、更新日志契约、高危依赖审计以及正式发布的标签/不可变性/密钥前置检查）。干跑演练（`publish_release: false`）不会读取 `COVEL_UPDATE_PRIVATE_KEY`；启用 `publish_release: true` 时要求当前位于 `origin/main` 历史中的匹配 `v*` 附注标签且同名正式版或残留草稿 Release 均不存在，强制要求配置 `COVEL_UPDATE_PRIVATE_KEY` 与 `COVEL_UPDATE_PUBLIC_KEY`，仅在独立签名步骤中生成并反验 `covel-runtime-manifest.json.sig`（详见[桌面端更新签名密钥](deployment.md#桌面端更新签名密钥)），逐层校验清单内全部归档的大小、摘要与 `SHA256SUMS.txt`，附加构建溯源证明，先创建草稿并核对全部远端附件 SHA-256 摘要后再一次性公开，同时将带 `-` 的预发布标签（如 `v0.1.0-rc1`）标记为预发布。使用自定义 CDN 时，请将 `covel-changelog.json` 与 `covel-runtime-manifest.json.sig` 放到运行时清单同级 HTTPS 目录。

## 读取更新说明

私有模式客户端会按需请求 `GET /update?notes&language=zh`，服务端根据当前生效的桌面端或独立更新渠道拉取内容。GitHub 渠道优先读取仓库的 `releases/latest/download/covel-changelog.json`；若该资产缺失（HTTP 404），则回退发起一次 `/repos/{owner}/{repo}/releases?per_page=40` 请求。手动撰写 GitHub Release 说明时，可遵循如下英文 Markdown 约定（语义版本标签、分类标题、可选模块标题、单行条目与可选末尾 PR 编号）：

```md
## fixes
### Desktop
- Restore the previous window size (#42)
```

回退流程会跳过草稿与预发布版本（GitHub 的 `releases/latest` 端点同样只返回正式版，因此像 `0.1.0-rc1` 这样的预发布构建依赖随包内置的 `web/covel-changelog.json` 或自定义 HTTPS CDN / R2 渠道）。自定义渠道仅读取 `<base>/covel-changelog.json` 且只允许同源重定向。每次请求上限 256 KiB、最多 5 次重定向、超时 8 秒；远程说明不做缓存，切换更新渠道会立即丢弃在途请求。

更新弹窗会统计从当前已安装版本之后直至目标版本（含）之间的全部匹配发布，并把最新的 40 条按分类与模块分组展示。即使远程说明为空或拉取失败，安装与重启更新控件仍保持可用；更新说明文本绝不控制下载或安装流程，运行时签名与完整性校验始终独立执行。
