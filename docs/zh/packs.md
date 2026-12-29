# 安装与创作资源包

Covel 将世界、主题与插件统一视为存放在 `~/.covel/packs/` 下的资源包。你可以直接安装社区资源包、通过对话生成纯数据世界、用自动生成的表单编辑世界，或者在**创作工坊（Pack Studio）**里一次完成三类包的创作与预览。

## 安装、更新与卸载

通过**设置 → 安装资源包**或 `cli/pack.ts` 管理资源包：

```sh
node cli/pack.ts install ./my-world.zip --id my-world
node cli/pack.ts install covel-ai/example-pack@main --subpath packs/example
node cli/pack.ts install "https://api.covel.cc/v1/catalog?kind=worlds&status=indexed&limit=24" --entry example-world
node cli/pack.ts update my-world
node cli/pack.ts update my-world --zip ./my-world-next.zip
node cli/pack.ts remove my-world
node cli/pack.ts sources add github:author/*
```

默认受信任源包括 `github:covel-ai/*`、`https://api.covel.cc`、`https://plugins.covel.cc` 与 `https://worlds.covel.cc`。第三方 GitHub 仓库或目录源需先通过 `sources add` 加入白名单（写入 `trusted.json` 旁的 `sources.json`）。

## 安全解包与 V1 拒绝

- **归档上限**：ZIP 压缩包上限 **20 MiB**、单文件上限 **10 MiB**、解压总计上限 **25 MiB**；先解包到独立临时目录，拦截路径穿越、符号链接、加密条目与解压炸弹。
- **V1 包识别拒绝**：静态检测并拒绝旧版 Covel V1 资源包（`world.yaml`、`world.yml`、`WORLD.md`、`PLUGIN.md` 或 V1 `manifest.json` 键）。
- **执行前授权**：安装或更新绝不会自动执行插件代码。带代码插件在经 `node cli/pack.ts trust <id>` 或**设置 → 权限**确认前保持未信任（代码更新后状态变为 `changed`）；卸载时同步撤销授权。

## 目录 JSON 格式

受信任目录接口可返回顶层 JSON 数组，或包含 `entries`、`packs`、`items` 字段的对象（`nextCursor` 分页上限 `20` 页、每页 `2 MiB`）。若多个条目共用同一 `id`，请传入 `--entry <key>`。

```json
{
  "entries": [
    {
      "id": "lantern-island",
      "title": "灯笼岛",
      "summary": "一座海雾缭绕的悬疑岛屿世界。",
      "version": "1.0.0",
      "kind": "world",
      "archiveUrl": "/archives/lantern-island-1.0.0.zip",
      "sha256": "<64-hex-sha256>"
    },
    {
      "id": "harbor-dice",
      "title": "港口骰子",
      "github": "covel-ai/example-packs@main#packs/harbor-dice"
    }
  ]
}
```

不含 `archiveUrl`（`downloadUrl`/`url`）或 `github`（`repo`、`owner/repo[@ref][#subpath]`）的旧版 V1 目录条目会显示为不兼容且不可安装。

## 穿进一本书

选择一本你有权使用的本地书籍。导入器会生成可编辑的世界包，用固定回答跑通校验，保留原文件。故事从第一章开始，接下来由你决定如何改写。

```sh
node cli/pack.ts import-book ./island.epub --id island --chapters 12
node cli/play.ts --new --world island --demo
```

- EPUB 按书内的阅读顺序导入。请使用未加密、正文和标记均为 UTF-8 的文件，压缩包大小受上述 ZIP 限制。
- UTF-8 编码的 `.txt` 支持中文章回标题、带编号的英文标题（如 `Chapter 1`、`Part II`、`Book Three`），以及 `Prologue` 和 `Epilogue`。`.md` 和 `.markdown` 同样使用 UTF-8，按围栏代码块外的 `#`、`##` 标题分章。文件开头可用 YAML 单行字段填写 `title`、`author`、`language`（或 `lang`）和 `summary`。首个标题前的正文会单独作为引子。没有标题时，每约 3,500 个字符分一节，优先在段落之间切分。
- 源文件最大 20 MiB。默认导入前 24 章，用 `--chapters` 可指定 1 至 60 章。导入器优先采用 `--language`，其次读取书中标注的语言，否则根据正文推断中文或英文。指定语言只影响穿书引导语，不会翻译原文。
- 世界包保留短摘录、固定开场、按关键词唤起的章节资料和前六章依次衔接的剧情节点。导入在本地完成。游玩时，摘录可能发送给你配置的模型，存档也会保留世界包设置。

如果想选章、查看原著剧情或记录蝴蝶效应，先安装并审阅**穿书罗盘**插件，再授权并加上 `--transmigrate` 导入。自行指定 `--packs` 和 `--games` 时，各步请使用相同路径。

```sh
node cli/pack.ts install covel-ai/covel-plugins --subpath plugins/book-transmigrate
node cli/pack.ts trust covel.book-transmigrate
node cli/pack.ts import-book ./island.md --id island-compass --transmigrate
```

选章默认使用**静默定位**。跳章会改变罗盘指向和叙述者关注的章节，保留当前场景和已有的任务进度。静默跳章、查看原著、翻到下一章和记录变化都不调用模型。选择**用旁白开启场景**可能调用付费模型。

## 对话创作、修改与翻译世界包

宿主插件 `official.world-author` 支持无需手写 JSON 直接生成纯数据世界包（仅限私有模式且已配置资源包目录；`--public` 模式下禁用）：

```sh
node cli/pack.ts create "云海峡谷上的黄铜天文台" --id cloud-lens --gameplay chronicle --language zh
node cli/pack.ts revise cloud-lens "在北侧增加一架裂开的青铜望远镜"
node cli/pack.ts translate cloud-lens en
node cli/pack.ts check ~/.covel/packs/cloud-lens
```

- **纯数据约束**：只生成 `world.json`、`.md` 与 `.json` 数据文件，绝不写入 `.ts` 或 `.js` 代码。
- **原子提交**：每次草稿都会在临时目录通过 `checkPack` 全量校验（含双语结构与引用一致性、开场与一轮演示回合），通过后才落盘替换；失败不会修改现有文件。
- **受保护目标**：内置 `worlds/` 目录、符号链接、路径穿越与含代码插件包均禁止覆盖。

## 创作工坊与世界编辑器

- **创作工坊（`official.studio`）**：私有模式下可从首页进入，在独立内核（`studio.db`）中通过对话创作、二创、实时预览并校验世界包、主题包与沙箱插件。工坊会读取官方指南与精确的 Zod JSON Schema，调用 `edit_files` 实时校验，经 `official.agent` + `official.watch` 跟踪持久创作需求（`track_requirement`），运行隔离的一回合世界试玩（`studio@1/playtest`），并支持绑定源码摘要且需用户确认的 QuickJS 试运行（`studio@1/dryRun`）。
- **世界编辑器**：`~/.covel/packs/` 中的纯数据世界包在私有模式首页显示**编辑世界**按钮。界面直接依据各插件 JSON Schema 生成分语言表单；**检查**在临时目录运行 `checkPack` 不改磁盘，零错误时点击**保存**原子写入并立即热重载。
