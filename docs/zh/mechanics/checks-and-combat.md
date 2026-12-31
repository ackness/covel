# 检定、战斗与属性

本篇覆盖建角与购点（`official.character`）、轻量人设（`official.persona`）、检定规则与危机时钟（`official.checks`），以及两套战斗插件（`official.combat` 与 `official.combat-dnd`）。

## 建角、档案卡与购点（`official.character`）

加入 `official.character` 并在 `world.json` 中设置 `"first": "official.character"`，即可在叙述者开局前运行建角流程。包含四个可选配置段：

- `questions[]`：按顺序提问的单选题。每个选项需要全局唯一的 `id`、`name`，可选 `about`（玩家与检定裁判可见）、`tell`（仅叙述者可见）与 `items[]`（选中后通过 `items@1/gain` 发放）。
- `profile`：结构化角色卡，包含 `fields[]`（`1..6` 项：`{ id, label, placeholder?, default?, options? }`，默认字段 ID 为 `name`、`look`、`note`）和 `presets[]`（最多 `4` 个快速填入预设 `{ label, fields }`）。
- `attributes[]`：初始属性，通过 `values@1`、`character@1/attributes` 与 `modifiers@1/forCheck` 暴露。
- `pointBuy`：`{ budget, costs?, exact }`（`budget` 范围 `0..500`，最多 `40` 项属性）。问答结束后会自动生成一次性 `type: "form"` 购点表单（`character@1/adjust`、`character@1/allocate`）。省略 `costs` 表示 1 比 1 线性加点；传入累积数组则表示 `base + i` 的阶梯消耗（例如 D&D 5e `[0, 1, 2, 3, 4, 5, 7, 9]`）。

```json
{
  "official.character": {
    "profile": {
      "fields": [
        { "id": "name", "label": "姓名", "placeholder": "塔姆辛·里德" },
        { "id": "role", "label": "职业", "options": ["守夜人", "书吏", "工兵"], "default": "守夜人" }
      ],
      "presets": [
        { "label": "老练守夜人", "fields": { "name": "塔姆辛", "role": "守夜人" } }
      ]
    },
    "attributes": [
      { "id": "might", "name": "体魄", "about": "负重、破门", "base": 8, "min": 8, "max": 15, "formula": "score" },
      { "id": "wits", "name": "机敏", "about": "侦查线索、机关", "base": 8, "min": 8, "max": 15, "formula": "score", "kinds": ["search"] }
    ],
    "pointBuy": { "budget": 10, "costs": [0, 1, 2, 3, 4, 5, 7, 9], "exact": true }
  }
}
```

`formula` 控制 `d20` 体系下的修正算法：

- `"score"`（默认）：`floor((v - 10) / 2)`
- `"value"`：`v`
- `"range"`：`round(((v - min) / (max - min)) * 10)`

在 `percentile`（百分制）与 `pool`（骰池）下，属性值直接作为基础目标值或骰池骰子数量。

> 对于**未启用** `official.character` 的世界，玩家在**设置 → 插件**中填写 `name`（最多 80 字符）与 `text`（最多 600 字符）（或通过 CLI `--persona-name` / `--persona` 传入）时，`official.persona` 会自动生效；启用 `official.character` 时它保持静默以免冲突。

## 检定规则体系（`official.checks`）

未配置 `system` 时，`official.checks` 默认使用 `1d20` 掷高对抗 `7 / 11 / 15 / 19`（`easy` / `normal` / `hard` / `extreme`），差值 `3` 以内算代价成功（`partial: 3`），开启优劣势（`edge: true`）。可通过 `system` 切换三种内置体系：

| `system.kind` | 判定方式 | 默认值与关键字段 |
| --- | --- | --- |
| `"d20"` | 掷高（`NdS[khK\|klK][+/-B]`） | `dice: "1d20"`、`targets: { easy: 7, normal: 11, hard: 15, extreme: 19 }`、`edge: true`、`partial: 0`、可选 `critical: { success?, failure? }`（按天然骰面判断） |
| `"percentile"` | 掷低 | `dice: "1d100"`、`base: 50`、`targets` 可为固定整数或按 `base` 缩放的 `{ percent, shift }`、`edge: true`（优势取低、劣势取高）、`partial: 0`、可选 `critical` |
| `"pool"` | 统计骰面 ≥ `success` 的颗数 | `dice: 3`、`sides: 10`、`success: 8`、`targets: { easy: 1, normal: 2, hard: 3, extreme: 4 }`、`edge: "dice" \| "reroll" \| "off"`、`partial: 0`、可选 `critical`（大成功按命中数，大失败按零命中时的 `1` 数量） |

```json
{
  "official.checks": {
    "system": {
      "kind": "percentile",
      "base": 60,
      "targets": { "easy": { "percent": 150 }, "normal": { "percent": 100 }, "hard": { "percent": 50 }, "extreme": { "percent": 20 } },
      "partial": 10,
      "critical": { "success": 5, "failure": 96 }
    }
  }
}
```

### 掷骰工具与检定日志

- **CLI 只读掷骰**：`/roll <expr> [label]`（别名 `/r`）调用 `check@1/roll`，不修改存档状态、事实或撤销历史。
- **检定日志面板**：叙事检定（`check@1/attempt`）写入只读日志，侧栏展示最近 `12` 条本地化回执、当前生效的 `harder` 增难项与规则摘要。未自定义配置的轻量世界在首次检定前隐藏检定标签页。

## 失败代价、危机时钟与动态增难

无需写代码就能搭出危机时钟：在 `official.sheet` 定义一个 `forward: true` 数值（如 `exposure`，`0..4`），在 `official.plot.points` 写下满格后果（`if: { exposure: { min: 4 } }`），再在 `official.checks` 中配置 `kinds[]`、`costs[]` 与 `harder[]`。

```json
{
  "official.checks": {
    "kinds": [
      { "id": "stamina", "label": "耐力", "about": "抗寒、涉水、强行破门" },
      { "id": "wayfinding", "label": "寻路", "about": "在黑暗中辨认方向" }
    ],
    "costs": [
      { "id": "crit-loss", "outcome": "critical-failure", "text": "你的提灯摔碎了。", "item": "item-1" },
      { "id": "torch-lost", "kind": "wayfinding", "difficulty": "hard", "text": "火把滑进了黑水里。", "item": "item-1" },
      { "id": "soaked", "kind": "stamina", "text": "冷水浸透了你的衣服。", "value": "exposure", "by": 1 },
      { "id": "car-hears-it", "text": "受挫的消息在车厢里传开。", "value": "panic", "by": 1 }
    ],
    "harder": [
      { "id": "cold", "if": { "exposure": { "min": 4 } }, "kinds": ["stamina"], "reason": "湿冷交加", "steps": 1 }
    ]
  }
}
```

- **匹配优先级与回退**：每次失败最多结算一条代价，按最具体条件优先（`kind` → `difficulty` → `outcome` → 列表顺序）。未填 `outcome` 的条目同时匹配 `failure` 与 `critical-failure`；代价成功（`cost`）默认不触发失败代价，除非显式声明 `"outcome": "cost"`。目标道具已遗失或时钟已满时自动跳过并尝试下一条。
- **已结算的代价** 会随检定结果传递。事件中的 `cost` 描述情节，`costApplied` 标明已扣除的物品数量、数值变化量或到达的阶段。后续只记录另外发生的交接或损失，即使涉及同一件物品。
- **目标类型**：`{ value, by }`（默认 `by: 1`，不可为 `0`）、`{ value, to }`（推进阶段）或 `{ item, count }`（默认 `1`，对应 `items@1/lose` ID 如 `item-1`）。记得在对应 `sheet` 规则中写明避免记录员在检定结算后重复累加。
- **动态增难（`harder[]`）**：复用 `official.plot` 的 `if` 条件语法。生效后将匹配的 `kinds`（留空则全部检定）难度提升 `1..3` 档（上限 `extreme`），在回执卡片显示 `reason`，并向叙述者提示一次。三张列表均支持局内增长（`grows: true`）。

## 简易战斗与 D&D 战术战斗

两套战斗插件共用 `combat@1`，同一世界只能二选一：

| 对比项 | `official.combat` | `official.combat-dnd` |
| --- | --- | --- |
| 适用场景 | 无属性的轻量单敌对决 | 多敌人战术 RPG 遭遇战 |
| 配置项 | *（无）* | `foes[]`、`attackAttrs[]`、`armorAttr`、`restAttr`、`parleyAttr`、`hitDie`、`hitDice`、`proficiency`、`downed`、`shortRestParts`、`restPlaces[]` |
| 机制 | 敌人血量与基础行动 | 先攻、AC、武器伤害骰、豁免检定、4 种状态（`prone`/`poisoned`/`frightened`/`stunned`）、士气溃逃、交涉劝降（`encounter@1/parley`）、短休/长休（`encounter@1/rest`） |

```json
{
  "official.combat-dnd": {
    "attackAttrs": ["might", "agility"],
    "armorAttr": "agility",
    "restAttr": "endurance",
    "parleyAttr": "presence",
    "hitDie": "1d8",
    "hitDice": 2,
    "proficiency": 2,
    "shortRestParts": 1,
    "restPlaces": ["inn", "camp"],
    "downed": "你倒下昏迷，醒来时火把已经熄灭。",
    "foes": [
      {
        "id": "bog-hound",
        "name": "沼泽猎犬",
        "about": "饥肠辘辘的荒原恶犬。",
        "hp": 9, "ac": 12, "attack": 4, "damage": "1d6+2",
        "morale": 3, "initiative": 2, "parley": true,
        "onHit": { "condition": "prone", "save": "might", "dc": 11 }
      }
    ]
  }
}
```

- **派生战斗数值**：玩家 AC = `10 + armorAttr 修正 + 最优已装备护甲`（读自 `official.items`），攻击加值 = `attackAttrs 中最高修正 + proficiency`，武器伤害骰 = 可用的已装备武器中最优的 `effects.damage`（徒手 `1d4`）。缺少 `official.character` 或 `official.items` 时自动降级。
- **预设敌人** 在模型发起的战斗中沿用世界设定的战斗数值，先攻修正仍可随遭遇调整。插件可显式覆盖数值。同名敌人用编号区分。
- **状态与暴击**：`prone`（倒地）让敌人攻击享有优势直到起身；`poisoned`/`frightened` 让你的攻击陷入劣势；`stunned` 跳过一回合行动。天然 20 双倍武器骰，天然 1 必失手，**防御**让敌人攻击陷入劣势。
- **士气与交涉**：带 `morale` 的存活敌人血量降至该值及以下会溃逃。只要仍有允许 `parley: true` 的站立敌人，`encounter@1/parley` 会按先攻顺序判定（DC 12；若有敌人受伤或倒下则为 DC 10）。
- **攻击裁定** 启用 `official.agent` 且有相关持续状态时，遭遇战会分别裁定各个敌人和已装备的武器。被限制的武器仍保持装备。模型离线或无法判断时，对应攻击或武器会暂时停用。自动攻击会选已确认可用的最佳武器，不会因缺少裁定就自动改成徒手攻击。玩家可用 `encounter@1/reassess` 只重试待确认项，不掷骰也不消耗战斗轮。防御和撤退仍可用。
- **休整** 战斗外需要恢复时，玩家和记录员都可以调用 `encounter@1/rest`。短休消耗一枚生命骰，按 `hitDie` 加 `restAttr` 修正值恢复生命并解除恐惧。配置了 `shortRestParts`（0 到 4）时还会推进指定的时段数。长休回满生命，恢复生命骰上限的一半（至少一枚），解除恐惧，启用 `official.time` 时还会推进一天。`restPlaces` 只限制玩家主动长休的地点，记录员仍可根据剧情安排异地扎营。

### 中毒与解药

默认的 `poison: "standard"` 沿用原有规则。战斗中首次中毒后，效果持续两轮，离场时仍生效的毒可能延续到战后，可用解药或长休解除。若要让中毒从首次豁免失败起一直持续，请启用 `official.watch`，并在 `settings` 中配置中毒规则和解药。

```json
{
  "official.combat-dnd": { "poison": "untilCured" },
  "official.items": {
    "start": [
      { "id": "antidote", "name": "解药", "effects": { "clears": ["combat-poisoned"] } }
    ]
  }
}
```

`untilCured` 只允许明确的治疗效果解毒。`untilLongRest` 还允许通过长休解毒。两种模式下，敌人的 `onHit` 引发中毒且玩家豁免失败时，战斗插件会立即写入受玩法规则保护的 `combat-poisoned`。逃跑、存读档、再次遇敌或关闭战斗插件后，记录仍然有效。叙述者和 `official.checks` 读取同一条记录。中毒会直接使攻击处于劣势。战斗外，若检定系统支持优劣势，则由 `official.agent` 判断中毒是否妨碍这次检定。单靠口头宣称痊愈无法清除该记录。

## 深入理解：修正、持续状态与锁定协同

三个契约在不耦合插件的前提下完成检定与战斗联动：

- **`modifiers@1/forCheck`**：汇总 `official.character`（属性修正）、`official.items`（已装备 `effects.check`）与 `official.sheet`（低好感增难）。
- `combat-dnd` 在 `takeOver` 时调用 `watch@1/list({ scope: "player", extra: foeNames })`，结合 `agent@1` 的裁定限制攻击目标和 `combat@1/attack` 的可选 `weapon`。相关的 `signals@1/changed` 会使缓存的裁定失效。`official.checks` 在支持 `edge` 的规则下也会在 `check@1/attempt` 时查询相关状态。
- **`activity@1`**：建角流程、多开场选择与战斗会持有独占锁，在完成前拦截 `items@1/buy`、`items@1/drop`、`plot@1/choose`、`sheet@1/set` 等旁路操作。

完整样例见 [`worlds/lantern-barrow/`](../../../worlds/lantern-barrow/world.json) 与 [`worlds/last-train/`](../../../worlds/last-train/world.json)。
