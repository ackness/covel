# 世界包创作指南

Covel 世界是一个可移植的文件夹，里面包含 `world.json`、Markdown 提示词、JSON 数据文件，以及可选的图片、音频和 CSS。制作内容丰富的可游玩世界**不需要**写任何 TypeScript 代码。

## 从第一个决定开始

先通读你的设定，写下玩家在开局第 0 分钟已经知道的事：身处何处、刚刚发生了什么，以及此刻就能做出的开放选择。再挑出所有会随剧情变化的事物，为每一项指定**唯一所有者**：

- 钱币与装备 → [`official.items`](mechanics/world-systems.md#装备消耗品与交易officialitems)
- 信任、生命、潮汐阶段或危机时钟 → [`official.sheet`](mechanics/state-and-plot.md#数值阶段生命值与世界规则officialsheet)
- 第 6 天重新通行的山路或隐藏背叛 → [`official.plot`](mechanics/state-and-plot.md#剧情节点任务主线与期限officialplot)
- 日期与昼夜时段 → [`official.time`](mechanics/state-and-plot.md#世界时间与自定义历法officialtime)
- 中毒、病假和临时限制 → [`official.watch`](mechanics/agents-and-actors.md#到期时间与缺席地点)

从 [`templates/world`](../../templates/world/world.json) 复制一份到 `~/.covel/packs/` 最快上手（目录名即资源包 ID，仅用字母、数字、连字符和下划线）：

```sh
pnpm install --frozen-lockfile
mkdir -p ~/.covel/packs
cp -R templates/world ~/.covel/packs/pass
```

仓库内置的四个双语世界是最好的活参考：

| 世界 | 主题 | 重点机制 |
| --- | --- | --- |
| [`mistport`](../../worlds/mistport/world.json) | `ink-mist` | 潮汐时钟 `time`、`scene` 与 7 人阵容、`relations`、`rules`、百分制 1d100 `checks`、`music` |
| [`lantern-barrow`](../../worlds/lantern-barrow/world.json) | `lantern-chronicle` | 购点建角 `character`、`combat-dnd`、`scene`、`relations`、`music` |
| [`last-train`](../../worlds/last-train/world.json) | `midnight-dossier` | `time`、失败时钟与 `harder` `checks`、`relations`、`scene`、`music` |
| [`haruka-academy`](../../worlds/haruka-academy/world.json) | `breeze-stage` | `narrator-dialogue`、昼夜 `scene`、`affinity`、`time`、`relations`、纪念道具 `items`、`music` |

## 世界清单（`world.json`）

独立世界必须提供 `title`、`main` 与 `plugins`。每个插件的配置写在 `settings` 下对应的完整插件 ID 中；移除插件时一并清理无用配置。

```json
{
  "title": { "en": "The Pass", "zh": "山口" },
  "summary": { "en": "A snowbound mountain post with one sack of coal left.", "zh": "大雪封山的高山驿站，炉边只剩最后一袋煤。" },
  "cover": "cover.webp",
  "gallery": ["cover.webp", "pass-dusk.webp"],
  "cast": [{ "name": { "en": "Old Hal", "zh": "老哈尔" }, "image": "hal.webp" }],
  "theme": "lantern-chronicle",
  "style": "style.css",
  "themeSettings": { "chronicleRules": true, "lanternGlow": 20 },
  "themePresets": { "gallery": { "tone": "limestone" } },
  "main": "official.narrator",
  "first": "official.character",
  "plugins": ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.plot"],
  "settings": {
    "official.narrator": { "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } } }
  }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 多语言标题对象（`{ "en": "...", "zh": "..." }`）。 |
| `summary` | 否 | 展示在首页世界卡片上的多语言简介。 |
| `cover` | 否 | 与 `world.json` 同级的封面文件名（`.webp`、`.png` 或 `.jpg`）。 |
| `gallery` | 否 | 最多 `24` 张与 `world.json` 同级的场景文件名（`.webp`、`.png` 或 `.jpg`），供启用轮播的画廊首页主题展示。 |
| `cast` | 否 | 最多 `8` 项阵容预览（`{ name, image }`），显示在首页世界卡片上。 |
| `theme` / `style` / `themeSettings` / `themePresets` | 否 | 绑定的主题包 ID、主题之后加载的世界专属 CSS 文件、绑定主题最多 `32` 项参数覆盖，以及最多 `16` 组按主题 ID 声明的参数预设（`{ "<theme-id>": { ... } }`，激活对应主题时生效）。详见[主题包指南](themes.md)。 |
| `main` | 独立世界 | 初始负责回应玩家的 `main@1` 叙述者 ID；仅在使用 `extends` 时省略。 |
| `first` | 否 | 在 `main` 之前运行的开局前置插件（通常是 `official.character`）。 |
| `plugins` | 独立世界 | 按序排列的启用插件 ID。使用语义核验时推荐 `official.plot` → `official.time` → `official.watch` → `official.actors`。 |
| `pluginSources` | 否 | 最多列出 32 个外部游戏插件 ID 及其 GitHub 来源，每次下载都需要玩家确认。 |
| `extends` | 扩展包 | 作为扩展层叠在哪个基础世界目录 ID 之上（见下文）。 |
| `settings` | 否 | `<plugin-id>` → 对应插件的校验配置对象。 |

## 随世界打包多个插件

世界和扩展包可以在 `plugins/` 下放置最多 32 个游戏插件。每个子目录必须包含自己的 `plugin.json` 和 `index.ts`，翻译文件放在各自的 `texts/` 下。`plugins/` 中只允许插件目录，不接受符号链接、散放的文件、嵌套的世界、主题或插件包。宿主插件（`scope: "host"`）必须独立安装。

```text
harbor/
  world.json
  plugins/
    forecast/
      plugin.json
      index.ts
      texts/
    routing/
      plugin.json
      index.ts
```

Covel 按目录名顺序把子插件加入世界的开局列表，跳过 `plugins` 中已有的 ID。根目录也可以放一个游戏插件，如需启用，请在 `plugins` 中明确列出。各包的插件 ID 必须唯一。每个插件单独在沙箱中运行，分别授权。更新一个子插件时，其他未改动的插件保留授权。

要推荐单独下载的插件，可在 `world.json` 中添加以下字段。请使用非 `official.` 开头的插件 ID 和可信的 GitHub 来源。每条来源最多 512 个可见 ASCII 字符。建议将版本固定到具体的提交。

```json
{
  "plugins": ["official.narrator", "ann.mail"],
  "pluginSources": {
    "ann.mail": "example/mail@v1#mail",
    "ann.tools": "https://github.com/example/tools/tree/v1/workshop"
  }
}
```

`ann.mail` 在开局列表中，属于必需插件。玩家可以跳过 `ann.tools`，或在开局时将它选为附加插件。列出来源不会触发下载。玩家可在「设置 → 安装扩展包」里确认下载，也可以运行 `covel pack fetch-plugin harbor ann.mail`，核对来源后输入 `yes`。下载的包必须只包含与指定 ID 匹配的独立游戏插件。运行前还要在「权限」中单独授权，或运行 `covel pack trust ann.mail`。

## 文件拆分、素材与多语言

把大段配置拆到同级文件，能让 `world.json` 保持清爽：

- **外部文件引用**：`{"file":{"en":"world.en.md","zh":"world.zh.md"}}`。`.json` 文件加载结构化值（数组或对象），其他文件按纯文本加载；文件引用不能嵌套。
- **图片引用**：`official.lore` 与 `official.scene` 配置中用 `{"image":"keeper.webp"}`，图片放在 `world.json` 同目录，便于 `cli/pack.ts check` 在所有语言中逐一核对存在性。
- **翻译一致性**：翻译面向玩家/模型的文本、名称以及 `if` 条件里的阶段名；保持所有 `id`、数组顺序、引用关系、`months[].days`、数值边界与图片文件名完全一致。缺失语言依次按完整标签、区域/文字变体、基础语言、英文回退（显式指定文字时优先匹配该文字）。内置四个世界目前提供英中双语内容，日文和俄文界面的世界正文与选项会回退到英文。
- **离场角色稳定度**：在 `world.md` 中给每个关键 NPC 留一行身份骨架（或将其 `official.lore` 条目标记 `always: true`），避免角色尚未登场时被叙述者临时编造冲突设定。

## 扩展包与局内追加

如需在不复制原世界的前提下补充内容，新建一个如 `~/.covel/packs/visitors/` 的目录，写入带 `extends` 的 `world.json`：

```json
{
  "title": { "en": "Visitors", "zh": "访客" },
  "extends": "mistport",
  "settings": {
    "official.lore": {
      "entries": [
        { "id": "piper", "name": "派珀", "text": "派珀负责维修潮钟。" }
      ]
    }
  }
}
```

扩展包可以启用额外插件，并向可增长列表（`grows: true`，如图鉴、面板数值、剧情节点、场景地点/角色、音轨、关系、检定、预设敌人、初始持续状态、自主角色）追加**全新的 ID**。既有条目在游玩途中不可修改或删除，因为插件在步骤历史里按 ID 记住已触发过的内容。存档会固化开局时的配置——修改资源包后请开新存档测试。

## 防止秘密剧透

把秘密真相**只**写在隐藏剧情节点的 `tell` 字段里：

- 省略 `quest` 与 `goal`。
- 取一个看不出剧透的 `id`（用 `"ropes"`，别用 `"ferryman-betrayal"`）。
- 在 `when` 中只写可观察证据（如 `"玩家在渡口下方找到被割断的麻绳纤维"`）。
- 不要把答案写进 `world.md`、图鉴、隐藏数值名、标题或开场指令——哪怕写“不要透露是谁割断了缆绳”，也会把剧透漏给模型。

拿不准某个字段会被谁直接读取时，查[插件与可见性矩阵](reference/plugins.md#字段可见性矩阵)。

## 校验、试玩与常见报错

使用独立 `covel` CLI（或在源码目录执行 `export PATH="$PWD/bin:$PATH"`；纯数据世界包无需 `trust` 授权）：

```sh
covel pack list
covel pack check ~/.covel/packs/pass
covel play --demo --new --world pass --language zh
# 在内置世界上叠加测试扩展包：
covel play --demo --new --world mistport --with visitors
```

`covel pack check` 校验通过时输出 `OK: <folder>`（会检查 Schema、跨语言引用、图片文件，并跑通开场与一轮演示回合）。重启 `web/serve.ts` 即可刷新新添加的资源包。

| 报错信息 | 排查方向 |
| --- | --- |
| `duplicate id` 或 `already has` | 给每条列表项分配不重复的新 ID。 |
| `Several plugins provide value day` | 每个数值只保留一个所有者，移除重复计数器。 |
| `unknown value` 或 `unknown stage` | 核对提供方 ID 以及翻译后的阶段名拼写。 |
| `quest and goal belong together` | `quest` 与 `goal` 必须同时填写，或同时省略作为秘密节点。 |
| `has no text "today"` | 检查翻译键是否存在于 `texts/en/`。 |

更深入的机制配置见[数值、剧情与时间](mechanics/state-and-plot.md)、[检定与战斗](mechanics/checks-and-combat.md)、[物品、图鉴与关系图](mechanics/world-systems.md)、[场景、配乐与媒体](mechanics/stage-and-media.md)、[语义代理与自主角色](mechanics/agents-and-actors.md)与[沙箱插件开发](plugins.md)；对话生成与编辑器见[安装与创作资源包](packs.md)。
