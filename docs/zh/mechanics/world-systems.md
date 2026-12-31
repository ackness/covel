# 物品、图鉴、记忆与关系图

本篇介绍背包与交易（`official.items`）、玩家安全图鉴与选择性设定注入（`official.lore`）、核心记忆分区（`official.journal`），以及人物与势力关系图（`official.relations`）。

## 装备、消耗品与交易（`official.items`）

轻量世界只需在 `start[]` 里写 `name`、可选 `about` 与 `count`。需要装备、消耗品与商店时，可补充 `currency`、`shop[]`、可选 `shopPlaces[]` 与物品属性：

```json
{
  "official.items": {
    "currency": { "value": "gold", "name": "金币" },
    "shopPlaces": ["harbor-market"],
    "start": [
      {
        "id": "blade",
        "name": "短剑",
        "slot": "weapon",
        "equipped": true,
        "price": 6,
        "effects": { "damage": "1d6", "check": { "attribute": "might", "modifier": 2 } }
      },
      {
        "id": "potion",
        "name": "疗伤药剂",
        "count": 2,
        "price": 8,
        "effects": { "heal": "2d4+2" }
      },
      {
        "id": "pass-letter",
        "name": "封缄港口通行证",
        "about": "盖有公会火漆的通行凭据。",
        "droppable": false
      }
    ],
    "shop": [
      {
        "id": "shield",
        "name": "铁盾",
        "slot": "armor",
        "price": 15,
        "about": "包铁橡木盾牌。",
        "effects": { "armor": 2 }
      }
    ]
  }
}
```

- **装备（`equip` / `unequip`）**：带 `slot`、`equipped`、`equippable` 或 `effects.damage`/`armor`/`check` 的物品可穿戴与卸下；穿戴到已占用槽位时自动替换原装备。战斗与检定通过 `items@1/list` 与 `modifiers@1` 读取生效加成。
- 带有 `usable: true`、`effects.heal`（整数或 `2d4+2` 等骰子表达式）、`effects.change`、`effects.move` 或 `effects.clears` 的物品都可用 `items@1/use` 消耗。`clears` 列出目标为 `"player"` 的持续状态 ID。满血时玩家无法使用纯回血物品，但仍能服用对应解药。若物品只能解除状态且没有匹配项，就不会扣除。任一效果执行失败，扣除、治疗与解除状态一起回滚。
- 同一段剧情里先服药再攀爬时，记录员应先调用 `items@1/use`，再调用 `check@1/attempt`。`items@1/lose` 只移除物品。明确配置了 `clears` 的药物直接生效，无需模型判断。开启自动复核后，其他消耗品也会根据实际用药记录立即复核。休整也在动作完成时结算。检定读取动作完成后的状态和时钟，此时还没到回合末自动推进时间的环节。
- **丢弃（`drop`）**：可丢弃非货币携带物品；标记 `"droppable": false` 的关键道具禁止玩家丢弃和出售（也从下拉框中隐藏），但叙事 `items@1/lose` 仍可移除。
- **交易（`buy` / `sell`）**：`currency` 可绑定面板数值（`{ value: "gold", name: "金币" }`）或背包物品（`{ item: "coin", name: "铜币" }`）；`shopPlaces[]` 限定仅在匹配 `place` ID 时显示商店与允许交易。余额不足或无标价出售会干净拒绝，绝无部分扣款。独占 `activity@1` 锁定期间拦截一切玩家物品变更。

## 图鉴分类与选择性触发（`official.lore`）

`official.lore` 同时充当玩家安全的**图鉴（Codex）**（分为 `person`、`place`、`item`、`legend` 四类）与叙述者的按需背景库。

```json
{
  "official.lore": {
    "entries": [
      {
        "id": "pier",
        "name": "灯笼栈桥",
        "category": "place",
        "keys": ["下层码头"],
        "secondaryKeys": ["退潮"],
        "caseSensitive": false,
        "priority": 10,
        "tags": ["港口", "走私"],
        "rarity": "常见",
        "about": "伸入浓雾中的木质栈桥。",
        "text": "退潮时走私客会从三号栈桥底下的暗门进出。",
        "image": { "image": "pier.webp" }
      },
      {
        "id": "su-yao",
        "name": "苏遥",
        "category": "person",
        "person": true,
        "about": "潮汐公会的夜班文书。",
        "text": "手里留着一份复写货单。",
        "voice": "声音轻缓，日期记得极准，从不正面回答问题。",
        "rules": ["每次数钱都要数两遍。"],
        "secrets": ["周二那枚港口印章是她伪造的。"]
      },
      {
        "id": "crypt",
        "name": "沉没地窖",
        "category": "place",
        "hidden": true,
        "about": "栈桥下方被海水淹没的拱室。",
        "text": "里面藏着 1984 年的原始总账。"
      }
    ]
  }
}
```

可见性与触发规则：

- **玩家安全与秘密隔离**：`text`、`voice` 与 `rules[]` 绝不出现在 `view@1`、`lore@1/search` 或 `facts@1/check` 中；角色私有 `secrets[]` 甚至不进入 `facts@1/tell`，仅 `official.narrator-cast`、`official.actors` 等插件通过 `lore@1/profiles` 读取。
- **触发顺序**：非隐藏条目可通过 `always: true`、关键词匹配（`name`/`keys[]`，若设 `secondaryKeys[]` 则须同时命中至少一个，遵守 `caseSensitive`），或在 `person` 角色现身于 `scene@1/current` 时自动触发。在场 `person` 条目始终排在离场条目之前，再按 `priority` 降序排列。
- **隐藏与发现（`lore@1/learn`）**：标为 `hidden: true` 的条目在记录员或插件调用 `lore@1/learn` 解锁前**绝不**自动触发。动态新发现支持填入玩家安全的 `about` 简介，重复提及同一名称或别名会追加事实而不会产生重复条目。记录员可以用已有姓名为预设人物补充事实，不能为其新增别名。有争议的称呼应写进日记，并注明是谁的说法。
- **检索（`lore@1/search`）**：只读按分类与关键词查询，不写入步骤历史。

## 核心记忆与分区（`official.journal`）

记录员通过 `journal@1/note` 记录持久事实、线索与承诺（单条 `text` 上限 `300` 字符，可选 `topic`：`"plot"`、`"people"`、`"world"` 或 `"promise"`）。自由笔记上限为 **`12` 条**，迫使模型整理而非堆积。

世界还可声明最多 **`12` 个**结构化记忆分区 `blocks[]`（`{ id, name, hint? }`），在记忆面板中独立成卡，并把各分区的当前内容或引导提示传给记录员。笔记通过 `facts@1` 送达叙述者，无内容时隐藏记忆面板。

```json
{
  "official.journal": {
    "blocks": [
      { "id": "clues", "name": "已确认线索", "hint": "与港口失踪案直接相关的实证。" },
      { "id": "debts", "name": "人情与承诺", "hint": "向 NPC 或势力许下的承诺。" }
    ]
  }
}
```

## 人物与势力关系图（`official.relations`）

在 `entities[]` 与 `relations[]` 中声明人物、势力与初始连线。没有可见条目的世界自动隐藏关系标签页。

```json
{
  "official.relations": {
    "entities": [
      { "id": "su-yao", "name": "苏遥", "kind": "person", "aliases": ["文书"], "about": "港口文书" },
      { "id": "guild", "name": "潮汐公会", "kind": "faction", "about": "码头商行" },
      { "id": "fangs", "name": "盐牙帮", "kind": "faction", "about": "敌对走私团伙", "hidden": true }
    ],
    "relations": [
      { "from": "su-yao", "to": "guild", "label": "文书", "attitude": "ally", "mutual": true },
      { "from": "guild", "to": "fangs", "label": "血仇", "attitude": "hostile", "mutual": true, "note": "栈桥纵火", "hidden": true }
    ]
  }
}
```

- **五种态度**：`"ally"`、`"friendly"`、`"neutral"`、`"tense"`、`"hostile"`。
- **双向与单向**：`mutual: true` 表示双向关系，`false` 表示单向关系；同一对节点间可共存方向相反的两条单向关系。引用节点支持 `id`、`name` 或 `aliases[]`。
- **实时维护**：记录员通过 `relations@1/set` 与 `relations@1/remove` 新建实体、揭示隐藏配置、更新或移除关系并输出简短提示。
- **保密与展示**：标记 `hidden: true` 的实体或连线在揭示前绝不出现在面板、SVG 关系图、`relations@1/list` 或 `facts@1` 中。网页端渲染可缩放、拖拽、点击聚焦的交互式 SVG 图谱（圆形代表人物，圆角矩形代表势力）。`entities[]` 与 `relations[]` 均支持局内增长（`grows: true`）。
