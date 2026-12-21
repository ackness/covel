---
name: create-world
description: 创建 Covel 世界包。根据用户概念直接生成 world.yaml + WORLD.md 写入 worlds/ 目录并验证。当用户想创建新世界、新地图、新世界观设定、或者说"帮我搞一个 XX 风格的世界"时使用。
---

# 创建 Covel 世界

根据用户的世界观概念，生成完整的世界包并写入 `worlds/`。

字段表、数据契约和插件清单**不写在这个 skill 里**。每次都向当前版本查询，这样框架和插件更新后这里不用改，也不会过期。

## 流程

### 1. 理解概念

用户给出概念后，如果足够清晰就直接开始。如果模糊，最多追问 1-2 个问题（不要追问技术参数——id、tags 等由你自主决定）：

- 核心冲突是什么？
- 力量体系偏哪种？

### 2. 查询当前版本能写什么

```bash
pnpm describe:authoring
```

输出包含：

- 世界包有哪些文件，各自的字段表在哪。
- 内置与插件契约目标（`world.dimensions@1`、`characters@1`、`quests@1`、`world.flow@1`、`story.events@1` 等）：契约 ID、接收插件、可见域（`content/` 公开或 `hidden/` 隐藏）、读写模式（`seed` / `readonly`）、可翻译路径与写作提示。
- 插件目录：ID、简介、提供和依赖的契约、可以用 `pluginSettings` 预置的设置项。

只使用这里列出的插件 ID、契约和设置项。需要机器可读的结果时加 `--json`；社区插件用 `--plugins <dir>` 一并扫描。

### 3. 选玩法和内容

- 按玩法选一个内置玩法包写进 `plugins` 的 `pack:<id>` 引用：传统叙事 `traditional-story`，对话/校园/群像 `dialogue-mode`，省 token `low-cost`。世界不能自己定义玩法包。
- 从第 2 步的内容列表里挑与概念相符的。实际预置内容会推导唯一合格接收者；不要为数据重复请求插件。只有没有种子数据的玩法或有意指定多个候选之一时才写 `plugin:<id>`。规则见 `docs/reference/world-data.md#data-receivers`。
- 准备页默认使用公开名称、简介和标签介绍玩法，不读取私有设定或调用模型。需要覆盖时才写 `pluginPitch`（`label`、`description`、`reason`），每项独立可省略。字段见 `docs/reference/world-data.md` 的“插件选择”。
- 第一个 `pack:` 引用决定初始包，后续引用只排列备选；未知首包给提示但不改选其他包。省略 `plugins` 或写 `[]` 都保留通常的 core 默认。用 `contract:name@version` 声明非数据能力请求；缺提供者只减少该功能，不阻止开局。
- 视觉小说世界再声明 `defaultViewMode: stage`。立绘和场景图是渐进增强，没有也能运行。
- `world.yaml` 不写 `id`：世界的 ID 就是 `worlds/` 下的文件夹名。`characterSchema.types` 和默认的 `[npc, companion]` 相同时不写。
- 世界自带封面图时，才在 `world.yaml` 写 `cover: assets/<子目录>/<文件>`（并在 `assets/manifest.yaml` 编目，校验会查）和 `accentColor`；没有图就两项都不写，界面会用默认背景和按世界 ID 派生的颜色。

成品参考（直接读这些目录，它们随框架同步更新）：

| 世界                    | 玩法                         |
| ----------------------- | ---------------------------- |
| `worlds/mistport`       | 传统叙事调查剧，含隐藏剧情   |
| `worlds/haruka-academy` | 视觉小说，立绘加场景背景     |
| `worlds/last-train`      | 英文世界，多语言示范  |
| `worlds/lantern-barrow` | 跑团：开局配点加掷骰检定     |

### 4. 写文件

```
worlds/<id>/
├── world.yaml                  # schemaVersion: 2，字段表：docs/reference/schema/world-manifest.md
├── WORLD.md                    # 玩家可见的公开 lore（800-1500 字）
├── narrator.md                 # 可选：仅旁白可见的导演/叙事指引与暗线（不进入玩家公开视图）
├── content/
│   ├── dimensions.yaml         # world.dimensions@1 公开记录，见 references/dimensions.md
│   └── *.yaml                  # 其余公开记录列表（每条含 contract / key / order? / value）
├── hidden/
│   └── *.yaml                  # 可选：隐藏记录列表（如 story.events@1、character.secrets@1）
├── assets/
│   └── manifest.yaml           # 可选：封面、立绘、场景、音乐统一编目，记录里通过 assetId 引用
└── locales/<locale>/           # 可选：第二语言覆盖（world.yaml / WORLD.md / narrator.md / content/ / hidden/）
```

所有结构化数据都写成记录列表（每条声明 `contract`、`key`、`value`），按可见域分别放进 `content/*.yaml`（公开）或 `hidden/*.yaml`（隐藏）；不再使用 `worldData` 或 `world.data.yaml`（规则见 `docs/reference/world-data.md`）。

要求：

- `world.yaml` 第一行写 `# yaml-language-server: $schema=../../packages/shared/schemas/world-manifest.schema.json`，并声明 `schemaVersion: 2`。
- 维度作为 `contract: world.dimensions@1` 记录写在 `content/dimensions.yaml`（支持内嵌确定性 `transitions` 与 `x-format` 展示提示），不内联在 `world.yaml`。
- 每条数据记录按第 2 步给出的契约 schema、可见域与示例来写；可复用的条件可写成 `contract: world.conditions@1`，并在流程、事件或任务中以 `conditionRef` 同域引用。
- 多个文件提到同一个角色、物品或地点时，使用完全相同的 ID 和名字，并与 `WORLD.md` 一致。
- 角色基础资料写在 `content/characters.yaml`（`characters@1`），角色扮演蓝图写在 `content/blueprints.yaml`（`character.blueprints@1`），仅对授权插件可见的角色秘密写在 `hidden/`（`character.secrets@1`）。
- 玩家能读到 `WORLD.md`（右侧“世界”页签）。只给旁白看的暗线、谜底与导演指引放进独立的 `narrator.md`（各语言对应 `locales/<locale>/narrator.md`），不要再在 `WORLD.md` 里写 `<!-- narrator-only -->` 注释；见 `docs/reference/world-data.md`。
- 角色类型和属性写在 `characterSchema: {types, attributes}`。属性的 `category`：检定和配点用的能力放 `abilities`，状态栏量条（生命、压力）放 `stats`，关系放 `social`，身份放 `bio`，随身物品放 `equipment`。
- 所有 ID（world id、记录 `key`、资源 `assetId`）用 kebab-case 英文。
- 避免泛化的奇幻套路，追求独特的设定。
- 用户给了署名信息时，在 `world.yaml` 写 `author`（`name`，可选 `url`、`about`、`links`）、`license`、`homepage`；没给就不写，不要编造作者或链接。链接只能是 `https`。作者名和许可证不翻译，`about` 和链接的 `label` 可以在 `locales/<locale>/world.yaml` 里翻译。字段见 `docs/reference/plugins.md` 的“作者信息”。
- 每个文件只写一种语言（`world.yaml` 的 `defaultLocale`）。要加别的语言时，放到 `locales/<locale>/` 下对应相对路径（`locales/en-US/world.yaml`、`locales/en-US/WORLD.md`、`locales/en-US/narrator.md`、`locales/en-US/content/*.yaml`、`locales/en-US/hidden/*.yaml`），只覆盖允许翻译的路径、不重复结构或修改逻辑枚举。`<locale>` 写成完整 BCP 47 标签（如 `en-US`、`zh-CN`）。主文件里不要写 `{ zh: …, en: … }` 这样的内联映射，校验会报错。
- 写进本仓库 `worlds/` 的中文世界，`world.yaml` 的展示字段（`name`、`summary`、`pluginPitch`、属性的 `name` / `description` 等）必须在 `locales/en-US/world.yaml` 里有英文译文，仓库门禁会检查。`WORLD.md` 和 `content/` / `hidden/` 的内容用用户的语言即可。

### 5. 验证

```bash
pnpm validate:world worlds/<id>
```

它校验清单、lore、插件 ID 和契约，并按接收插件的 schema 逐条校验每个数据文件。每条诊断带文件、位置和修法。有 error 就按提示改完重跑，直到通过；warning 逐条判断是否需要处理。

世界写进本仓库时使用 `pnpm validate:world --strict worlds/<id>` 并跑 `pnpm check:plugins`。准备对外发布时，按 `references/world-validation.md` 做引用一致性、lore 覆盖度和真实跑一回合的检查。

### 6. 展示结果

给用户一个简洁摘要：世界名称、地区数、阵营数、力量体系、开场场景、预置了哪些内容、校验结果。问是否需要调整。

## References

- `references/dimensions.md`：怎么写维度，含一份经 CI 校验的示例。
- `references/world-validation.md`：校验器的检查项，以及发布前的人工检查。

权威文档是 `docs/reference/world-data.md`；冲突时以它和 `pnpm describe:authoring` 的输出为准。
