# 玩法预设与叙述者

每个世界都有默认的插件组合，但 Covel 不会把故事锁死在单一题材里。玩家可以在开局前自由切换玩法预设或插件，作者也可以在 `world.json` 中替换 `main@1` 下的叙述者插件。

## 八套玩法预设

玩法预设以纯数据保存在 [`cli/gameplay.json`](../../../cli/gameplay.json)。玩家可在首页展开**自定义玩法与插件**选择，或在命令行传入 `--gameplay <pack>`。

| 预设 ID | `main` 叙述者 | 启用的插件 |
| --- | --- | --- |
| `story` | `official.narrator` | `narrator`、`guide` |
| `tabletop-rpg` | `official.narrator` | `narrator`、`agent`、`bookkeeper`、`character`、`scene`、`sheet`、`items`、`checks`、`combat-dnd`、`plot`、`lore`、`time`、`watch`、`journal`、`guide` |
| `visual-novel` | `official.narrator-dialogue` | `narrator-dialogue`、`agent`、`bookkeeper`、`scene`、`sheet`、`relations`、`plot`、`lore`、`time`、`watch`、`journal`、`guide` |
| `chronicle` | `official.narrator` | `narrator`、`agent`、`bookkeeper`、`sheet`、`lore`、`relations`、`plot`、`time`、`watch`、`journal`、`guide` |
| `minimal` | `official.narrator` | `narrator` |
| `ensemble` | `official.narrator-cast` | `narrator-cast`、`agent`、`bookkeeper`、`scene`、`relations`、`lore`、`watch`、`journal` |
| `gm` | `official.narrator-gm` | `narrator-gm`、`agent`、`bookkeeper`、`scene`、`relations`、`plot`、`lore`、`watch`、`journal` |
| `spectator` | `official.narrator-spectator` | `narrator-spectator`、`bookkeeper`、`scene`、`relations`、`lore`、`journal` |

为便于阅读，上表省略了 `official.` 前缀；在 `world.json` 与 CLI 参数中请使用完整插件 ID（例如 `official.combat-dnd`）。

## 开局前自选插件

有两个槽位互斥：

- **叙述者槽位（`main@1`）**：只能从 `official.narrator`、`official.narrator-dialogue`、`official.narrator-cast`、`official.narrator-gm`、`official.narrator-spectator` 中选一个。
- **战斗槽位（`combat@1`）**：`official.combat` 与 `official.combat-dnd` 最多选一个。

在官方叙述者之间切换时，服务端和 CLI 会自动迁移世界的 `world` 提示词并剔除不再使用的插件配置；面向已关闭插件的扩展包条目也会被干净过滤，不会报错崩溃。

```sh
# 以群像模式启动雾港，并去掉持续状态插件
covel play --world mistport --gameplay ensemble --without official.watch

# 启动提灯冢并指定明确的插件清单（支持逗号分隔或重复传参）
covel play --world lantern-barrow --plugins official.narrator,official.bookkeeper,official.sheet,official.adjudicate
```

存在互斥冲突、未授权的外部插件或空插件集合时，会在建档前直接拒绝。

## 可选的行动裁定

`official.adjudicate` 默认关闭。开局前可在**附加插件**中勾选**行动裁定**。世界作者也可以把 `"official.adjudicate"` 加入 `world.json` 的 `plugins` 列表。上面的 CLI 示例用 `--plugins` 指定了完整列表。

当玩家尝试违反明确限制的行动时（例如角色双手被绑却想拉弓），插件会在叙述前判断哪些部分无法完成。结果不确定的行动仍交给掷骰或检定。裁定只约束本次叙述，受限或受阻时，正文后会显示简短说明。

普通、对白和群像叙述者仅在有公开事实可用时，才会为玩家行动额外调用一次 `judge` 模型。模型会参考公开规则、物品和当前场景等信息。群像模式下，所有发言角色共用一次裁定，只参考他们共同知晓的事实和共同在场时听到的上段内容。主持人模式、旁观模式和游戏事件跳过裁定。模型出错、12 秒无输出，或 60 秒内未完成时，叙述照常继续。点击**停止**仍会取消整个回合。

## 五个官方叙述者对比

五个叙述者共用 `openings[]`、`compactAt`、`history@1`、`facts@1`、`review@1` 与 `after@1`，因此时间、数值、剧情、记录员、场景、撤销与分支在每种模式下都能照常工作。

网页会提示当前是在生成故事、结算回合，还是更新选项。启用 `official.guide` 后，行动建议模型若 12 秒内无首字或后续 token 输出（含输出前的重试），或总计超过 60 秒仍未完成，则会超时。超时后仍可保存正文，上回合的建议会清除。生成或结算期间点击**停止**，会取消尚未提交的步骤。

| 插件 ID | 叙述风格与回合模型 | 专属配置 | 玩家可调文风字段 |
| --- | --- | --- | --- |
| `official.narrator` | 标准互动小说散文 | `world` | `perspective`、`length`、`dialogue`、`note` |
| `official.narrator-dialogue` | 纯文本 `角色名："..."` 对白行 + 旁白 | `world` | `perspective`、`length`、`note` |
| `official.narrator-cast` | 每位发言角色独立调用一次 `model@1`，历史与秘密隔离 | `world`、`cast[]`、`maxSpeakers`（`1..4`，默认 `2`）、`strategy`（`"mention"` / `"round-robin"` / `"smart"`） | `maxSpeakers`、`strategy` |
| `official.narrator-gm` | 角色互换：玩家当 GM，模型扮演主角或队伍 | `world`、`party` | *（无）* |
| `official.narrator-spectator` | 故事自主推进，玩家可轻度引导或点「继续」 | `world` | *（无）* |

### 对白叙述者示例（阅读铭牌）

当 `official.narrator-dialogue` 搭配 `official.scene` 使用时，网页阅读模式会识别行首匹配在场角色的 `角色名："..."` 对白并渲染说话人铭牌与圆形头像，而 CLI 依然保持清爽可读的纯文本。

```json
{
  "main": "official.narrator-dialogue",
  "plugins": ["official.narrator-dialogue", "official.bookkeeper", "official.scene"],
  "settings": {
    "official.narrator-dialogue": {
      "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } }
    },
    "official.scene": {
      "places": [{ "id": "pier", "name": "雾港码头", "image": "myworld/pier.webp" }],
      "cast": [{ "id": "su", "name": "苏遥", "image": "myworld/su.webp" }],
      "start": { "place": "pier", "present": ["su"] }
    }
  }
}
```

### 多角色群像示例（`official.narrator-cast`）

每位发言角色读取自己的 `voice`、`rules` 与私有 `secrets`（启用 `official.lore` 时还会通过 `lore@1/profiles` 自动合并）。配合 `official.scene` 后，只有当前在场的角色会开口，且每位角色只能听到自己在场期间的对话。`strategy: "smart"` 会在配置了决策模型时使用 `decision@1` 选人，否则自动回退 `"mention"`。若某位角色调用失败，其余角色仍会完成本回合发言。

```json
{
  "main": "official.narrator-cast",
  "plugins": ["official.narrator-cast", "official.scene", "official.time"],
  "settings": {
    "official.narrator-cast": {
      "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } },
      "maxSpeakers": 2,
      "strategy": "mention",
      "cast": [
        {
          "id": "su",
          "name": "苏遥",
          "aliases": ["文书"],
          "voice": "说话克制的港口文书，撒谎时会避开视线。",
          "rules": ["不要当着外人提起公会账册。"],
          "secrets": ["她昨晚偷偷誊抄了潮汐货单。"]
        },
        {
          "id": "lin",
          "name": "林船长",
          "aliases": ["老林"],
          "voice": "直来直去的走私客，重人情轻律法。"
        }
      ]
    }
  }
}
```

### 旁观模式自动推进

启用 `official.narrator-spectator` 后，网页端输入框上方会出现一条精简控制栏，提供**继续**、回合数（`1..20`，默认 `3`）、**自动推进**和**停止**按钮。点击停止、发生错误、出现 `focus` 选择/表单、玩家手动输入、撤销、编辑或离开页面都会立即中止。命令行中可使用 `/auto [count]`（`1..20`，默认 `3`），按 `Ctrl+C` 停止。

## 固定开场（`openings[]`）

所有官方叙述者都支持可选的 `openings[]` 数组（`{ id, title?, summary?, text }`）：

- **1 项**：无需调用模型，直接原样输出开场正文（包括 `official.character` 建角完成后）。
- **2 项及以上**：开局前弹出焦点选择面板（`opening@1/pick`），由玩家挑选起点或视角。

```json
{
  "official.narrator": {
    "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } },
    "openings": [
      {
        "id": "pier",
        "title": "雾港码头",
        "summary": "搭夜渡靠岸，三声慢钟刚刚敲响。",
        "text": "渡船擦过木桩。三声缓慢的钟响先在水面荡开，栈桥灯笼才从雾里晃了出来。"
      },
      {
        "id": "archive",
        "title": "公会档案室",
        "summary": "开局就发现桌上第四册账本少了一页。",
        "text": "有人用剃刀划开了第四册的装订线，撕口边缘还沾着没干透的盐粒。"
      }
    ]
  }
}
```

## 文风设置与提示词缓存

玩家可调字段（`.meta({ player: true })`）既可以在**设置**里修改，也能在局内用 `/set <plugin> <field> <value>` 调整：

- `perspective`：`"default"`、`"first"`、`"second"`、`"third"` 或 `"omniscient"`
- `length`：`"short"`、`"medium"`（默认）或 `"long"`
- `dialogue`（仅 `official.narrator`）：`"low"`、`"balanced"`（默认）或 `"high"`
- `note`：可选作者备注（最多 `400` 字符，默认 `""`）

所有字段保持默认时不向模型注入任何额外文字；修改后指令**仅附在最新消息的 `[facts]` 块中**，确保开场前缀字节完全稳定以命中 KV 缓存，并可随 `/undo` 干净回滚。

```text
/set official.narrator perspective first
/set official.narrator note 描写雨雾时保持克制简练。
```

## 长篇压缩与全文历史检索

存档里的完整步骤历史永远仅追加、不截断。

如果摘要生成失败或返回空白，叙述者会保留原文，跳过下一回合再尝试。连续失败时，间隔会增加到 2 回合，最多 4 回合。不同角色各自计算重试时间，撤销时也会恢复相应分支的重试进度。

对话再增加 `compactAt` 个字符时，叙述者会提前重试。如果摘要模型在输出前明确提示内容过长，叙述者会缩短摘录。每次只摘取完整的回合或场景记录，剩余内容保留原文。叙述者会把需要重述的事实也算进去，只有完整的叙事提示词变短了，才会采用摘要。

如果叙事模型在输出前提示上下文过长，叙述者会立即补做推迟的摘要。如果摘录太短，留下的原文仍然过多，叙述者会在摘要模型接受和拒绝的两种长度之间继续尝试。每次提交行动时，每份历史最多请求 3 次摘要，正文最多用更短的提示词重试 1 次。点击**停止**也会取消这次重试。

如果回合仍然失败，可以在当前会话里原样重发刚才的行动，或在命令行使用 `/retry`。叙述者会先尝试生成摘要。角色的对话和错过的场景分别生成摘要，重试时可以沿用其中一份最省字数的摘录长度，调整另一份的长度。叙述者只在内存中记录长度范围和节省的字符数，不缓存原文或摘要。行动完成、取消、改换行动或读档后，这些记录就会清除。

- **不可变章节压缩**：当未压缩对话达到 `compactAt`（`1000..500000` 或 `null`，默认 `null`——自动计算，优先采用模型提供的预算建议，无建议时为 `96000` 字符）且至少有 `6` 轮对话时，叙述者会把最早约 60% 的未压缩回合冻结为不可变章节摘要（`purpose: "compact"`），涵盖事件、决定与承诺、悬而未决线索与状态变化，并原样保留最近至少 `2` 轮对话。每段摘要作为独立 user/assistant 消息对发送，保证更早的前缀字节不变；`official.narrator-cast` 按角色各自隔离压缩。
- **分支安全的全文历史检索（`history@1`）**：全部 5 个叙述者都实现了只读 `history@1/search`（NFKC 规范化、拉丁/西里尔词项、CJK 二元/一元分词、短语加权与章节目录）以及 `history@1/expand`（按范围读取原文）。查询不阻塞流式输出，永不泄露 `system`、`[facts]` 或角色私有 `secrets`，并严格跟随 `/undo`、`/goto`、`fork` 与读档状态。网页端点击顶栏搜索按钮使用，CLI 使用 `/search [query]` 和 `/expand <from> [until]`。
- **压缩评测**：运行 `scripts/playtest.ts` 时可加 `--compact-at <chars>`，在 `summary.json` 中查看 `compaction.events`、`brokenPrefixes` 与 `forgottenBefore`/`forgottenAfter`。
