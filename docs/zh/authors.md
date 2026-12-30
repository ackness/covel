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
  "cast": [{ "name": { "en": "Old Hal", "zh": "老哈尔" }, "image": "hal.webp" }],
  "theme": "lantern-chronicle",
  "style": "style.css",
  "themeSettings": { "chronicleRules": true, "lanternGlow": 20 },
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
| `cast` | 否 | 最多 `8` 项阵容预览（`{ name, image }`），显示在首页世界卡片上。 |
| `theme` / `style` / `themeSettings` | 否 | 绑定的主题包 ID、主题之后加载的世界专属 CSS 文件，以及最多 `32` 项经校验的主题参数覆盖。详见[主题包指南](themes.md)。 |
| `main` | 独立世界 | 初始负责回应玩家的 `main@1` 叙述者 ID；仅在使用 `extends` 时省略。 |
| `first` | 否 | 在 `main` 之前运行的开局前置插件（通常是 `official.character`）。 |
| `plugins` | 独立世界 | 按序排列的启用插件 ID。使用语义核验时推荐 `official.plot` → `official.time` → `official.watch` → `official.actors`。 |
| `extends` | 扩展包 | 作为扩展层叠在哪个基础世界目录 ID 之上（见下文）。 |
| `settings` | 否 | `<plugin-id>` → 对应插件的校验配置对象。 |

## 文件拆分、素材与多语言

把大段配置拆到同级文件，能让 `world.json` 保持清爽：

- **外部文件引用**：`{"file":{"en":"world.en.md","zh":"world.zh.md"}}`。`.json` 文件加载结构化值（数组或对象），其他文件按纯文本加载；文件引用不能嵌套。
- **图片引用**：`official.lore` 与 `official.scene` 配置中用 `{"image":"keeper.webp"}`，图片放在 `world.json` 同目录，便于 `cli/pack.ts check` 在所有语言中逐一核对存在性。
- **翻译一致性**：翻译面向玩家/模型的文本、名称以及 `if` 条件里的阶段名；保持所有 `id`、数组顺序、引用关系、`months[].days`、数值边界与图片文件名完全一致。缺失语言自动回退到英文。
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
