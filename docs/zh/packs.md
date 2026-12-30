# 安装与创作资源包

Covel 将世界、主题与插件统一视为存放在 `~/.covel/packs/` 下的资源包。你可以直接安装社区资源包、通过对话生成纯数据世界、用自动生成的表单编辑世界，或者在**创作工坊（Pack Studio）**里一次完成三类包的创作与预览。

## 安装、更新与卸载

通过**设置 → 安装扩展包**或 `covel pack`（源码目录也兼容 `node cli/pack.ts`）管理资源包：

```sh
covel pack install ./my-world.zip --id my-world
covel pack install covel-ai/example-pack@main --subpath packs/example
covel pack install "https://api.covel.cc/v1/catalog?kind=worlds&status=indexed&limit=24" --entry example-world
covel pack update my-world
covel pack update my-world --zip ./my-world-next.zip
covel pack remove my-world
covel pack sources add github:author/*
```

默认受信任源包括 `github:covel-ai/*`、`https://api.covel.cc`、`https://plugins.covel.cc` 与 `https://worlds.covel.cc`。第三方 GitHub 仓库或目录源需先通过 `sources add` 加入白名单（写入 `trusted.json` 旁的 `sources.json`）。

世界可以[自带多个游戏插件](authors.md#随世界打包多个插件)。这些插件随世界一起安装，首次运行前请到**设置 → 权限**逐个审查。若世界通过 `pluginSources` 列出外部插件，请在**安装扩展包**里核对插件 ID 和来源，或运行 `covel pack fetch-plugin <world> <id>`。确认下载后还需单独授权。可选插件可以跳过，也可以在开新游戏时到**自定义玩法与插件 → 附加插件**中勾选。卸载世界会撤销随包插件的授权，另行安装的插件会保留。

## 安全解包与 V1 拒绝

- **归档上限**：ZIP 压缩包上限 **20 MiB**、单文件上限 **10 MiB**、解压总计上限 **25 MiB**；先解包到独立临时目录，拦截路径穿越、符号链接、加密条目与解压炸弹。
- **V1 包识别拒绝**：静态检测并拒绝旧版 Covel V1 资源包（`world.yaml`、`world.yml`、`WORLD.md`、`PLUGIN.md` 或 V1 `manifest.json` 键）。
- **执行前授权**：安装或更新绝不会自动执行插件代码。带代码插件在经 `covel pack trust <id>` 或**设置 → 权限**确认前保持未信任（代码更新后状态变为 `changed`）；卸载时同步撤销授权。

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

## 对话创作、导入书籍与翻译世界包

宿主插件 `official.world-author` 支持通过对话、导入你有权使用的本地书籍（`.epub`、UTF-8 `.txt` 或 `.md`/`.markdown`），或两者结合来直接生成纯数据世界包（仅限私有模式且已配置资源包目录；`--public` 模式下禁用）：

```sh
covel pack create "云海峡谷上的黄铜天文台" --id cloud-lens --gameplay chronicle --language zh
covel pack create "从第二章以流亡炼金术士身份切入" --book ./island.epub --id island --gameplay chronicle --chapters 24
covel pack revise cloud-lens "在北侧增加一架裂开的青铜望远镜"
covel pack translate cloud-lens en
covel pack check ~/.covel/packs/cloud-lens
```

- **纯数据约束**：只生成 `world.json`、`.md` 与 `.json` 数据文件，绝不写入 `.ts` 或 `.js` 代码。
- **零依赖书籍解析**：在网页**创作新世界**弹窗中附带书籍文件，或通过 `covel pack create --book <file>` 导入（最大 **20 MiB**，支持 **1–60 章**，默认 `24` 章），全程在本地解析且不修改原文件。未加密的 UTF-8 EPUB 按阅读顺序与目录标签提取；`.txt` 支持中文章回、带编号英文标题及 `Prologue`/`Epilogue`；`.md`/`.markdown` 按代码块外的 `#`/`##` 标题和单行 YAML 前置字段（`title`、`author`、`language`/`lang`、`summary`）分章。语言依次取 `--language`、书籍元数据或中英文推断。
- **原生复用世界机制**：导入的书籍直接走所选玩法包的现有插件体系（`world.md`、多开场选择 `openings`、`official.lore`、`official.plot`、`official.scene`、`official.relations`、`official.sheet` 等）并经 `checkPack` 校验，无需额外伴生插件。配置在线模型执行 `create` 时，书籍元数据、全部已提取章节的开头摘要（每章最多 320 字）与最多六段抽样正文摘录（每段最多 1,200 字）会发送给该模型；离线演示模式完全在本地完成。在网页端附带书籍后也可点击**在工坊中细化**进入 Pack Studio：原书摘录仅保存在 `base/` 目录之外的只读 `book` 指南中，初始 `world.md` 只写入书名、可选作者、简介与你的指导（绝不会将原书摘录复制进初始草稿或导出到最终世界包）；在工坊对话使用在线模型时，调用 `read_guide({ topic: "book" })` 会按需将对应章节摘录（对于总长不超过 8,000 字符的短书，无参读取会一次返回全部章节摘录）发送给该模型。
- **原子提交**：每次草稿都会在临时目录通过 `checkPack` 全量校验（含双语结构与引用一致性、开场与一轮演示回合），通过后才落盘替换；失败不会修改现有文件。
- **受保护目标**：内置 `worlds/` 目录、符号链接、路径穿越与含代码插件包均禁止覆盖。

## 创作工坊与世界编辑器

- **创作工坊（`official.studio`）**：私有模式下可从首页进入，在独立内核（`studio.db`）中通过对话创作、二创、实时预览并校验世界包、主题包与沙箱插件。工坊会读取官方指南与精确的 Zod JSON Schema，调用 `edit_files` 实时校验，经 `official.agent` + `official.watch` 跟踪持久创作需求（`track_requirement`），运行隔离的一回合世界试玩（`studio@1/playtest`），并支持绑定源码摘要且需用户确认的 QuickJS 试运行（`studio@1/dryRun`）。
- **世界编辑器**：`~/.covel/packs/` 中的纯数据世界包在私有模式首页显示**编辑世界**按钮。界面直接依据各插件 JSON Schema 生成分语言表单；**检查**在临时目录运行 `checkPack` 不改磁盘，零错误时点击**保存**原子写入并立即热重载。
