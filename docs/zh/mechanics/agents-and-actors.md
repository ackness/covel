# 语义代理、持续状态与自主角色

本篇说明 Covel 如何把叙事正文转化为结构化状态更新（`official.bookkeeper`、`official.guide`、`official.author`），如何用可复用的语义核验防止提示词劫持（`official.agent`、`official.watch`、`signals@1`），以及如何启用可选的自主角色代理（`official.actors`）。

## 回合流水线与辅助插件

每个叙事回合固定经过三个阶段：

1. **叙事前（`facts@1/tell`）**：各插件上报当前事实，仅将新增、变动与撤回的部分附在最新消息中，保证开场前缀稳定命中缓存。
2. **叙事中（`main@1/respond`）**：叙述者不带任何工具调用，专心把故事写好。
3. **叙事后（先并行 `review@1`，再串行 `after@1`）**：相互独立的观察者并行运行（`review@1`），随后会写状态或发通知的插件按 `plugins[]` 顺序串行执行（`after@1`），避免写入冲突。

围绕这条流水线有三个零配置辅助插件：

- **`official.bookkeeper`**：阅读每段正文，调用所有允许 `"model"` 触发的契约方法（如开战、修改数值、记录图鉴、切换场景或记笔记）。
- **`official.guide`** 在记账后的 `after@1` 阶段生成可点击的行动建议，显示在 `view@1` 的 `ideas` 中。建议在 `plugins[]` 中把它放在其他更新状态的插件之后。它优先读取当前场景和背包，再参考背景卡片。请求失败时会清空旧建议。
- **`official.author`**：支撑 `/add <一句话>` 与 `propose@1/propose`，把自然语言需求转为 `kernel@1/change` 追加提案，交由玩家确认后才生效。

## 共享语义代理（`official.agent`）

`official.agent` 提供 `agent@1`，且**绝不持有** `kernel.useTool`，因此真正的执行权限始终留在调用方插件手里。

- **`agent@1/judge`**：批量评估最多 `16` 个多选题（每题 `2..16` 个唯一选项），逐题返回校验后的裁决（`choice: null` 表示证据不足/不确定）。
- **`agent@1/canJudgeConcurrently`** 是可选的只读方法，输入为 `null`。只有同一步骤内两次 `judge` 调用可以安全并发时，才应返回 `true`。如果判定器未实现该方法、调用失败或返回 `false`，`official.plot` 就按顺序逐批判定。
- `official.agent` 通过可选的只读方法 `model@1/supportsParallelText(null)` 查询模型是否支持并发。如果替代模型的 `text` 方法会写入共享状态，应返回 `false` 或省略该方法。
- **`agent@1/act`**：从调用方提供的工具列表（`1..32` 个规格）中，生成最多 `16` 条去重后的工具调用提案。
- **证据分区隔离**：每次请求严格分开 `[authoritative_state]`（权威状态）、`[context]`（最多 `16,000` 字符上下文）与 `[untrusted_input]`（最多 `4,000` 字符非可信玩家输入），防止玩家单凭口头声明完成任务或清除负面状态。

> 由于 `agent@1` 会调用 `model@1`，外部插件声明 `uses: ["agent@1"]` 时会在权限界面标为**可能产生费用**。

## 自然语言持续状态（`official.watch` 与 `signals@1`）

`official.watch` 用带键的步骤状态保存公开的持续状况——伤病、限制、缺席、场景危险或创作工坊的需求条目——无需在世界包里预先枚举，天然支持撤销、分支、派生与读档。

```json
{
  "plugins": [
    "official.narrator",
    "official.agent",
    "official.bookkeeper",
    "official.plot",
    "official.time",
    "official.watch",
    "official.actors"
  ],
  "settings": {
    "official.watch": {
      "autoReview": true,
      "maxActive": 40,
      "initial": [
        {
          "id": "wet-coat",
          "target": "player",
          "state": "在栈桥浪涌中浑身湿透。",
          "impact": "更难抵御寒冷或悄声行动。",
          "endWhen": "玩家在炉火旁烤干衣服或换上干衣。"
        }
      ]
    }
  }
}
```

- **推荐插件顺序**：**`official.plot` → `official.time` → `official.watch` → `official.actors`**（可选）。这样会先判定当回合剧情，再推进时钟，然后批量复核持续状态并发出事务化 `signals@1/changed` 信号，最后唤醒自主角色。
- **配置项**：`initial[]`（开局预置状态，支持 `grows: true`）、`autoReview`（默认 `true`）与 `maxActive`（`1..100`，默认 `40`）。
- **作用域查询**：`watch@1/list({ scope: "player", extra })` 统一解析多语言玩家指代、人设/角色名（`persona@1/name`）、当前 `place`/`placeName`（不含隐藏数值）、`"world"`、已装备物品及额外目标。
- 同时启用 `official.agent` 与 `autoReview` 时，模型不能直接调用 `watch@1/resolve`。记录员对现有时段期限的修改会立即核验，其他修改由 `agent@1/judge` 在 `after@1` 中复核。回合末的例行复核跳过本回合新建的状态，列表较大时轮流检查，列表为空时不调用模型。外部插件请求 `watch@1` 时会提示可能产生费用。

> 不要把隐藏剧情条件或角色秘密写进 `official.watch`——持续状态是公开信息。秘密应始终留在 `official.plot` 和 `official.lore`。

### 到期时间与缺席地点

开局时已有的状态写在 `official.watch.initial[]` 中，游玩时用 `watch@1/publish` 传入相同的状态字段。以《遥风学园》为例，每天有六个时段。从开局的 `elapsed: 0` 开始请两天病假，在第 12 个时段结束时销假。发烧单独记录，假期结束后仍可能发烧。

```json
{
  "official.watch": {
    "initial": [
      {
        "id": "mio-leave", "target": "kamishiro-mio", "state": "正在休病假",
        "absentFrom": ["classroom-2b", "literature-clubroom"],
        "expiresAt": { "elapsed": 12 }, "endWhen": "学校批准提前返校"
      },
      { "id": "mio-fever", "target": "kamishiro-mio", "state": "发烧", "endWhen": "体温恢复正常" }
    ]
  }
}
```

- `expiresAt` 只填一种**绝对计数**。按时段计时，取 `time@1/now` 返回的 `elapsed` 加上持续时段数。按回合计时，`{ "turn": 7 }` 表示启用 `official.watch` 后的第七个玩家回合结束时到期。开场、插件接力和战斗动作不计入玩家回合。按时段计时需要启用世界时钟。
- 即使设置了 `autoReview: false` 或没有启用语义代理，时钟走到或跳过截止时间也只会触发一次 `expired` 通知。需要提前解除时，另填 `endWhen` 说明条件。只按时间结束的状态可以省略它。
- 续假时用原来的 id、target 和 state 再次发布，把 `expiresAt` 改为更晚的时间。省略的可选字段会保留。`expiresAt: null` 取消期限，`absentFrom: []` 仅解除地点限制。
- 开启自动复核后，记录员对现有时段期限的修改会在下一项动作前核验。若同一段剧情先跳时、后续假，原有地点限制只在续假获批后恢复。续假被拒或无法确认时，仍按原期限销假。
- 同一段剧情中，先前排好的描述修改不会让已到期或已治愈的状态重新生效。只有自然到期的状态才能在结束后申请延期。延期无法撤销治疗效果。无论延期是否获批，后续治疗仍可满足单独设置的 `endWhen`，提前解除状态。
- 状态再次发生时，省略 `id` 即可生成新记录。若解药需要匹配原来的固定 id，可传入 `{ "id": "venom", "newOccurrence": true, "target": "player", "state": "再次被毒蛇咬伤" }`。新记录不继承旧字段，也不能覆盖仍然生效的状态。
- `maxActive` 限制普通叙事记录的数量。列表已满时，仍能记录持续中毒等由玩法插件管理的状态。只有玩法插件可以标记 `managed` 或解除受保护的记录。

## 跨插件语义协同

| 消费插件 | 如何使用 `agent@1` 与 `watch@1` |
| --- | --- |
| `official.combat-dnd` | 开战时读取与玩家和敌人相关的状态，判断可用武器以及对每个敌人的攻击是否受阻或有优劣势。已确认的裁定会保留到相关状态发生变化。休整后立即复核与玩家相关的状态。 |
| `official.checks` | 在支持 `edge` 的规则下，于 `check@1/attempt` 时查询玩家与目标相关状态；仅当存在相关状态时发起一次 `agent@1/judge` 调用，施加优劣势并展示原因。 |
| `official.items` | 无论玩家还是记录员使用物品，都会直接结算 `effects.clears`。其他消耗品在开启自动复核时按玩家和已用物品的作用范围复核，即使最后一份已用完也会提供物品 ID 和名称。 |
| `official.plot` | 在 `after@1` 中把公开目标与隐藏事件的 `when` 分批隔离送入 `agent@1/judge` 核验，防止玩家靠话术自说自话完成任务。 |
| `official.studio` | 在独立内核中加载 `official.agent` 与 `official.watch`，跟踪持久创作需求（`track_requirement`），且仅在确定性资源包校验通过后复核完成状态。 |
| `official.world-author` | 复用 `agent@1/judge`（`world-author@1/classify`）识别资源包类型与玩法预设。 |

## 自主角色代理（`official.actors`）

启用 `official.actors` 可加入与**任意叙述模式**兼容的自主角色或势力。它们按在场状态或 `signals@1/changed` 队列唤醒（信号派发阶段零模型调用），在 `after@1` 中按 `maxPerTurn` 串行执行，只读取自己的 `lore@1/profiles` 秘密与私有记忆，离场时绝不接收现场正文，并且只能通过受校验的领域契约行动。

```json
{
  "official.actors": {
    "enabled": true,
    "maxPerTurn": 1,
    "actors": [
      {
        "id": "lantern-peddler",
        "name": "老科沃斯",
        "role": "谨慎的港口小贩，只有听到公会暗号才肯拿出潮璃灯。",
        "goals": ["不让稀有提灯落入盐牙帮手中", "赚取踏实的银币"],
        "when": "持续状态提及栈桥浓雾、宵禁或失窃提灯。",
        "presentOnly": true,
        "actions": ["publish_watch", "offer_item"],
        "inventory": [
          { "item": "防风提灯", "price": 12, "about": "在湿冷狂风中依然稳定燃烧。" }
        ]
      }
    ]
  }
}
```

- **玩家可调参数**：`enabled`（默认 `true`，关闭时零调用）与 `maxPerTurn`（`0..3`，默认 `1`）。
- **角色字段**：`id`、`name`、`role`（最多 `600` 字符）、`goals[]`（最多 `6` 条）、可选唤醒提示 `when`、`presentOnly`（默认 `true`）、`inventory[]`（最多 `32` 条权威商品 `{ item, price?, about? }`），以及 `actions[]`（从下方 7 个动作中选 `1..7` 个）。
- **7 种允许动作**：`publish_watch`、`resolve_watch`、`set_relation`、`begin_quest`、`enter_scene`、`leave_scene` 与 `offer_item`（只允许报价配置好的 `inventory[]` 条目，不直接扣款）。
