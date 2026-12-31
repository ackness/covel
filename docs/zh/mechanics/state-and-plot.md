# 数值、剧情与时间

本篇介绍三个核心状态插件：`official.sheet`（数值、阶段、好感与世界规则）、`official.plot`（任务、主线阶段、秘密、隐藏选项、奖励与期限），以及 `official.time`（历法与自动推进节奏）。

## 数值、阶段、生命值与世界规则（`official.sheet`）

凡是需要由模型根据剧情判断变动幅度的数值或阶段，都放在 `official.sheet`。每条记录需要唯一 `id`、展示名 `name`、初值 `start`，以及同时写明**触发条件与变动幅度**的 `rule`（供记录员判断）。

```json
{
  "official.sheet": {
    "rules": [
      {
        "id": "decree",
        "name": "封潮令",
        "category": "律法",
        "text": "未经许可严禁进入栈桥闸门以下区域。"
      }
    ],
    "values": [
      { "id": "hp", "name": "生命", "min": 0, "max": 20, "start": 20, "health": true, "rule": "仅在战斗受伤或治疗时变化。" },
      { "id": "trust", "name": "港务信任", "min": 0, "max": 10, "start": 2, "rule": "履行承诺 +1；说谎被拆穿 -1 到 -2。" },
      { "id": "exposure", "name": "失温度", "min": 0, "max": 4, "start": 0, "forward": true, "rule": "仅由检定失败代价推进，记录员勿重复累加。" },
      { "id": "tide", "name": "潮汐", "stages": ["预警", "退潮", "显露", "涨潮"], "start": 0, "world": true, "rule": "随海面涨落依次推进。" },
      { "id": "culprit-lead", "name": "疑点计数", "min": 0, "max": 3, "start": 0, "hidden": true, "rule": "每发现一处伪造船印 +1。" }
    ]
  }
}
```

`values[]` 的关键标记（数值一律用整数；对于 `stages[]`，`start` 是从 `0` 开始的下标）：

- `health: true`：标记为唯一的战斗生命值（必须可见且 `min >= 0`，不能与 `person: true` 共存）。
- `forward: true`：禁止回退，适合危机时钟和不可逆进度。
- `world: true`：从顶部状态栏移入独立的**世界数值**卡片（不能与 `person: true` 共存）。
- `hidden: true`：对玩家与提示通知隐藏，叙述者和记录员仍可见。
- `rules[]`：只读世界规则/禁忌（`{ id, name, text, category? }`），通过 `facts@1` 发给叙述者一次，并在侧栏**世界规则**卡片展示。
- `manualCorrection`（玩家设置，默认 `false`）：开启后解锁 `sheet@1/set` 与 `world: true` 数值卡片上的内联调节控件，方便在记录员误记时在声明范围内纠偏。隐藏值及 `activity@1` 锁定期间拒绝修改；纠偏作为普通可撤销步骤记录，允许回退 `forward: true` 数值并通知 `changes@1` 监听者。

## 人物好感（`person: true`）

把数值或阶段条目标记为 `person: true`（不可同时设 `health: true` 或 `world: true`），即可将全部可见角色聚合成侧栏中的一张**好感**卡片，自动带进度条与等级徽标。

```json
{
  "official.sheet": {
    "values": [
      {
        "id": "haruka",
        "name": "遥",
        "person": true,
        "start": 0,
        "min": -100,
        "max": 100,
        "rule": "日常互动变动 1 到 5，关键转折最多变动 20。"
      },
      {
        "id": "mio",
        "name": "神代澪",
        "person": true,
        "stages": ["陌生", "相识", "朋友", "亲密"],
        "start": 1,
        "rule": "共同完成任务、守信或失信后调整阶段。"
      }
    ]
  }
}
```

- **默认六档等级**：未提供 `levels[]` 的 `person: true` 数值会按范围自动映射六个本地化档位（在 `-100..100` 下：敌对 `-100..-60`、冷淡 `-59..-20`、中立 `-19..19`、友善 `20..59`、亲近 `60..84`、挚交 `85..100`）。
- **自定义等级**：传入 `levels: [{ "min": -100, "name": "..." }, ...]`，`min` 须严格递增、首项 ≤ 数值下限、末项 ≤ 数值上限且名称唯一。跨语言翻译时保持 `min` 阈值不变。
- **派生 `<id>.level` 数值**：带 `person: true` 或 `levels[]` 的数值会同时向 `values@1` 与 `changes@1` 暴露 `<id>` 和 `<id>.level`，因此剧情条件和检定增难可直接写 `{ "haruka.level": ["冷淡", "敌对"] }`。
- **好感检定惩罚**：`official.sheet` 提供 `modifiers@1/forCheck`。当检定指定了可见的 `person: true` NPC（或在 `what` 中提及）时，冷淡增难 1 档、敌对增难 2 档（上限 `extreme`）；隐藏好感永不惩罚也不泄密。

## 剧情节点、任务、主线与期限（`official.plot`）

`official.plot.points[]` 中的每个节点最多触发一次，可用于可见任务、主线阶段、秘密揭晓或限时分支。

```json
{
  "official.plot": {
    "points": [
      { "id": "act-1", "stage": "三声钟警", "about": "选出你的第一条线索。" },
      { "id": "act-2", "stage": "遗迹显露", "about": "在涨潮前收集证据。", "after": ["act-1"], "if": { "tide": ["显露"] } },
      {
        "id": "deliver-lamp",
        "quest": "送灯人",
        "about": "把冷光灯送到灯塔。",
        "giver": "苏遥",
        "reward": "信号哨",
        "goal": "在第 2 天前把灯送到",
        "when": "玩家把冷光灯交给守塔人。",
        "deadline": {
          "if": { "day": { "min": 2 } },
          "label": "第 2 天前",
          "missed": "浓雾封住了航道，灯塔彻底熄灭。"
        },
        "rewards": [{ "item": "信号哨", "about": "可用来呼叫渡船。" }]
      },
      {
        "id": "ropes",
        "if": { "tide": ["涨潮"], "trust": { "min": 3 } },
        "tell": "摆渡人割断了桥上的缆绳。",
        "cancels": ["deliver-lamp"]
      }
    ]
  }
}
```

条件规则：

- `if`：所有键必须同时满足当前 `values@1`。阶段数组匹配其中任意一项；`{ min, max }` 为闭区间整数判断。
- `when` 是语义条件。`official.plot` 会在 `after@1` 中把公开和隐藏条件分开，交给 `agent@1/judge` 核验玩家的说法。每批最多 8 个问题。`official.agent` 最多同时处理两批，其他判定器默认逐批处理，除非明确支持并发。结果按批次顺序生效，每次生效前都会重新确认剧情点仍然开放。省略 `when` 时，只要满足 `if` 与 `after` 就会自动触发。
- `after[]` / `cancels[]`：`after` 要求全部前置节点已完成；`cancels` 会在本节点触发后取消尚未完成的指定节点。
- `quest` + `goal`：必须成对出现（秘密节点两者都省略）。可选 `about`、`giver`、`reward` 与 `deadline`。
- `stage`：已达成阶段展示在**主线（已完成/总数）**卡片中，绝不泄露未到达阶段。阶段节点可以省略 `when` 与 `if`，用于开局激活或随 `after` 自动推进。
- `deadline`：`{ if, label?, missed? }`。任务仍未完成而 `deadline.if` 已成立时，自动标记为 `missed` 并将 `deadline.missed` 交给叙述者。未启用 `official.time` 时，依赖时间的期限会一直保持开启。
- 如果记账时的变化将使原本可完成、带 `when` 的目标过期或自动取消，剧情插件会先请裁判确认正文是否明确写出玩家在此之前已完成目标。先后顺序不明时不发奖励。已经落空的目标不会在以后的回合重新开启。
- `plot@1/search`：只读查询接口，按 `status`（`all` / `open` / `done` / `missed`）、`giver` 与关键词 `query` 筛选可见任务，绝不返回隐藏或未解锁节点。

> 防剧透原则：秘密真相只写在隐藏节点的 `tell` 里，省略 `quest`/`goal`，用不起眼的 `id`，并在 `when` 里只写可观察证据。不要在 `world.md`、图鉴、标题或开场里提及答案——连“不要透露是谁割断了缆绳”这种反面指令都会泄密。

## 隐藏事件、隐藏选项、奖励与周期规划器

标记 `hidden: true`（或省略 `quest`/`goal`）的节点在触发前完全不可见。一旦达成，`tell` 传递给叙述者、`rewards[]` 自动结算，`choices[]` 会出现在 `view@1` 的 `ideas` 区域（带 `[Hidden]` 前缀）。

```json
{
  "official.plot": {
    "planner": { "enabled": true, "every": 5, "maxPlanned": 6 },
    "points": [
      {
        "id": "secret-drawer",
        "hidden": true,
        "if": { "trust": { "min": 5 } },
        "tell": "苏遥的目光瞥向了上锁的抽屉。",
        "rewards": [{ "item": "未登记提灯", "about": "散发冷光的潮石提灯。", "count": 1 }],
        "exclusiveChoices": true,
        "choices": [
          {
            "id": "ask-register",
            "label": "私下追问苏遥那本复写账册",
            "tell": "苏遥从桌下推出一本沾满盐渍的抄本。",
            "if": { "tide": ["退潮", "显露"] },
            "needsItem": "brass-key",
            "rewards": [{ "item": "账册笔记" }, { "value": "trust", "by": 1 }]
          }
        ]
      }
    ]
  }
}
```

- **`choices[]` 与 `plot@1/choose`**：每个选项需要全局唯一的 `id`、`label`（最多 160 字符），可选 `tell`、`if`、`needsItem`（物品 ID 或名称）及 `rewards[]`。同一节点的选项默认互斥（`exclusiveChoices: true`），设为 `false` 可分别独立领取一次；独占 `activity@1` 锁定期间禁止点击。
- **`rewards[]`**：支持 `{ item, about?, count? }`（`items@1/gain`）、`{ value, by }`（`sheet@1/change`）或 `{ value, to }`（`sheet@1/move`）。`cli/pack.ts check` 会核对 `value` ID 是否存在于 `official.sheet`；若对应插件关闭则静默降级不阻塞剧情。
- **周期规划器（`planner`）**：默认关闭（`{ enabled: false, every: 5, maxPlanned: 6 }`，`every` 与 `maxPlanned` 范围 `1..20`）。开启后每隔 `every` 个玩家回合调用 `model@1`（`purpose: "plan"`）生成最多 2 个基于实时 `values@1` 校验的隐藏事件，存入独立状态以免与记录员并发冲突。

## 世界时间与自定义历法（`official.time`）

需要追踪日期与时段时启用 `official.time`。不传配置时默认从第 1 天开始，按游戏语言提供四个时段（清晨、午后、傍晚、深夜）。要自定义历法，可直接在 `clock` 中配置或引用双语 JSON 文件（`{"file":{"en":"time.en.json","zh":"time.zh.json"}}`）：

```json
{
  "official.time": {
    "clock": {
      "era": "学年",
      "year": 1,
      "month": 4,
      "day": 8,
      "weekday": 0,
      "start": 0,
      "turnsPerPart": 1,
      "months": [
        { "name": "一月", "days": 31 },
        { "name": "二月", "days": 28 },
        { "name": "三月", "days": 31 },
        { "name": "四月", "days": 30 }
      ],
      "weekdays": ["周一", "周二", "周三", "周四", "周五", "周六", "周日"],
      "parts": ["清晨", "午间", "放学后", "傍晚"],
      "rule": "入睡或明确切到次日时跳至清晨。"
    }
  }
}
```

- **自动推进节奏**：在 `after@1` 中每经过 `turnsPerPart`（`1..20`，默认 `1`）个玩家回合自动推进一个时段（按 `official.plot` → `official.time` 排序可确保先判定当回合剧情再推进时间）。故事明确睡觉或跨天时，记录员也可调用 `time@1/skip`。
- 要精确推进三个时段，可调用 `time@1/skip({ parts: 3 })`，即使跨过午夜也按三个时段计。`parts` 取值为 1 到 1000，不能与 `days` 或 `to` 同传。跳时后本回合不再自动推进，`turnsPerPart` 重新计数。时段的长度由世界定义。例如每天分成 48 个连续的半小时时段，就可以用一个时段表示半小时药效。
- **读取时间**：玩家和插件可通过只读 `time@1/now`（返回 `{ day, part, days, elapsed, year?, month?, weekday?, era?, formatted, parts, rule? }`）或 CLI 命令 `/time` 读取。
- **暴露数值**：`day`、`part`、`days`（已过整天数）、`elapsed`（已过时段数），以及声明后的 `weekday`、`month`、`year`，都可直接写在 `official.plot` 的 `if` 与 `deadline.if` 里。
- **翻译约定**：跨语言翻译时保持 `months[].days`、`start`、`day`、`month`、`year` 与 `weekday` 一致，只翻译 `era`、`months[].name`、`weekdays`、`parts` 与 `rule`。

完整双语样例可参考 [`worlds/mistport/`](../../../worlds/mistport/world.json) 与 [`worlds/haruka-academy/`](../../../worlds/haruka-academy/world.json)。
