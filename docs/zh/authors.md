# 从故事设定到可游玩世界

将本页与故事设定原文一起交给制作资源包的作者或代理即可开始。请在已安装 Node 26 与 pnpm 的 Covel 仓库目录下操作。

## 从第一个决定开始

先通读设定，梳理玩家开局已经知道什么：他们身处何处、刚刚发生了什么变化，以及此刻就能做出的第一个选择。例如在大雪封山的驿站里，第一个决定也许是是否烧掉最后一块煤——结果保持开放，不要提前写死。

再读一遍设定，挑出所有会随剧情变化的事物，并为每一项指定唯一所有者：一袋钱币归 `items`，因善意上升的信任度归 `sheet`，第六天重新通行的山路归 `plot`。至于背叛背后的真相，先放在一旁，等明确何时揭晓再写入。

可以直接从 [templates/world](../../templates/world/world.json) 起步，也可以参考仓库内置的四个风格迥异的双语世界：[mistport](../../worlds/mistport/world.json)（`ink-mist` 主题、潮汐时钟 `time`、`scene` 与角色阵容、`relations`、`rules`、百分制 1d100 `checks`、`music`）、[lantern-barrow](../../worlds/lantern-barrow/world.json)（`lantern-chronicle` 主题、购点建角 `character`、`combat-dnd`、`scene`、`relations`、`music`）、[last-train](../../worlds/last-train/world.json)（`midnight-dossier` 主题、`time`、失败时钟与动态增难 `harder` `checks`、`relations`、`scene`、`music`）以及 [haruka-academy](../../worlds/haruka-academy/world.json)（`breeze-stage` 主题、`narrator-dialogue`、昼夜 `scene`、好感 `affinity`、`time`、`relations`、纪念道具 `items`、`music`）。目录名即资源包 ID，仅使用字母、数字、连字符与下划线。

```sh
pnpm install --frozen-lockfile
mkdir -p ~/.covel/packs
cp -R templates/world ~/.covel/packs/pass
```

编辑复制后的 `world.json`，按语言填写 `title` 与可选 `summary`（例如 `{"en":"The Pass","zh":"山口"}`），这两项对玩家可见。可选 `cover` 指定 PNG、JPG 或 WebP 封面图。关于 `theme`、`style` 与 `themeSettings`，见[主题包指南](themes.md)。

在 `plugins` 中列出所需插件，将 `main` 设为 `official.narrator`。若开局需要先完成建角问答，请加入 `official.character` 并将 `first` 设为它的 ID。所有插件配置都写在 `settings` 下对应的完整插件 ID 中；移除插件时一并清理无用配置。

## 每个字段谁能看到？

下表列出各字段的直接读取方。叙述者可能转述它获知的信息；记录员（bookkeeper）负责阅读每段正文并决定调用哪些工具；玩家也可以直接检查本地文件与存档。

| 插件与字段 | 玩家 | 叙述者 | 记录员 |
| --- | --- | --- | --- |
| `official.narrator` · `world`、`openings[]`、`compactAt`，以及玩家设置 `perspective`、`length`、`dialogue`、`note` | 剧情正文、开场选择器（`openings` ≥ 2 时）、设置中的文风与作者备注控件，以及压缩后的摘要 | 背景、叙事口吻、规则、开场场景、压缩摘要与最新消息中的风格/备注偏好 | 剧情正文 |
| `official.narrator-dialogue` · `world`、`openings[]`、`compactAt`，以及玩家设置 `perspective`、`length`、`note` | 纯文本 `Name: "..."` 对白行（启用 `official.scene` 时在阅读模式渲染铭牌与头像）、旁白、设置控件与压缩摘要 | 世界规则、对白格式规则、不可变章节摘要、当前风格/备注与最新事实 | 剧情正文 |
| `official.narrator-cast` · `world`、`openings[]`、`compactAt`、`cast[]`（`id`、`name`、`aliases[]`、`voice`、`rules[]`、`secrets[]`），以及玩家设置 `maxSpeakers`（`1..4`）、`strategy` | 纯文本 `Name: "..."` 对白行（启用 `official.scene` 时显示铭牌）与发言角色设置 | 每位发言角色仅接收自己的角色声音、规则、私有秘密（与 `official.lore` 合并）、世界背景、独立角色摘要、按在场状态隔离的对话与最新事实 | 合并后的正文 |
| `official.narrator-gm` · `world`、`openings[]`、`compactAt`、可选 `party` | 主角与队伍对玩家 GM 场景的回应，以及压缩摘要 | 世界规则、队伍设定、GM 场景、不可变章节摘要与最新事实 | 剧情正文 |
| `official.narrator-spectator` · `world`、`openings[]`、`compactAt` | 自动推进的正文、「继续故事」建议、有上限的自动推进条（`1..20`）与停止按钮、压缩摘要 | 世界规则、续写提示或轻度引导、不可变章节摘要与最新事实 | 剧情正文 |
| `official.character` · 可选 `questions[]`、`profile`（`fields[]`、`presets[]`）、`attributes[]`、`pointBuy` | 建角标题、选项、购点分配与结构化角色档案卡（`character@1/describe`） | 已选标题、结构化档案与属性 | 已选标题、档案字段与属性 ID |
| `official.persona` · 玩家设置 `name`、`text`（在未启用 `official.character` 的世界中配置后自动生效） | 面板中的人设卡与设置可编辑字段 | 玩家姓名与人设描述 | 精简的玩家姓名与人设摘要 |
| 建角选项 · 跨问题唯一的 `id`、`name`、可选 `about`、`tell`、`items[]` | 名称、简介与选中后的初始物品 | 选中名称、简介、`tell` 与自由描述 | 选中名称与简介 |
| `official.items` · `start[]` 与角色物品（`name`、可选 `about`、`count`、`slot`、`equipped`、`equippable`、`usable`、`droppable`、`price`、`effects`），以及可选 `currency`、`shop[]`、`shopPlaces[]` | 持有物品、装备栏、商店（位于允许地点时）与货币 | 持有物品与已装备道具 | 同左，外加生成 ID 与交易/使用工具 |
| `official.lore` · `entries[]`（`id`、`name`、`text`、可选 `keys[]`、`secondaryKeys[]`、`caseSensitive`、`priority`、`tags[]`、`rarity`、`always`、`person`、`category`、`hidden`、`about`、`image`、`voice`、`rules[]`、`secrets[]`） | 发现后的图鉴条目（名称、分类、标签、稀有度、简介与配图） | 名称、正文及受限长度的 `voice`/`rules`（在场 `person` 优先，再按 `priority` 排序；由 `scene@1` 在场、关键词匹配或 `always: true` 触发，`hidden` 绝不触发）；`secrets[]` 仅插件通过 `lore@1/profiles` 读取 | 发现（`learn`）工具与已知条目 |
| `official.sheet` · `values[]`（`id`、`name`、`rule`、`start`、可选 `hidden`、`forward`、`health`、`world`、`person`、`levels[]`）及可选 `rules[]` | 非隐藏数值、等级、世界规则与变化记录 | 名称、当前值、等级与世界规则（含隐藏值） | ID、名称、规则、隐藏标记、等级与当前值 |
| 数值边界 `min`、`max`、可选 `health`、`levels[]`（`min`、`name`）或有序 `stages[]` | 非隐藏时的范围、好感等级或当前阶段 | 范围、等级或当前阶段 | 范围、等级或全部阶段与当前阶段 |
| `official.plot` · `points[]`（`id`、`when`/`if`、可选 `after[]`、`cancels[]`、`tell`、`stage`、`hidden`、`choices[]`、`rewards[]`、`giver`、`reward`、`deadline`）及可选 `planner` | 已达成阶段、可见任务/期限与已解锁的隐藏选择 | 达成后的 `tell`、当前主线阶段与进行中任务 | 任务名称（关闭 `official.agent` 时含符合条件的 `when`；启用 `official.agent` 时由 `official.plot` 在每回合后分批调用 `agent@1/judge` 核验公开与隐藏 `when`） |
| 可选 `quest` 与 `goal`（成对出现）、可选 `about` | 满足前置后显示三者及任务状态 | 未完成任务名称与目标 | 任务名称 |
| `official.time` · `clock`（可选 `parts[]`、`start`、`day`、`year`、`month`、`weekday`、`era`、`months[]`、`weekdays[]`、`turnsPerPart`、`rule`） | 日期、星期、时段与 `/time`（`time@1/now`） | 当前时间 | 时段、推进节奏、规则、当前时间与 `time@1/skip` 工具 |
| `official.scene` · 可选 `places[]`（`image`、`foreground`、`images[]`）、`cast[]`、`times[]`、`start` | 舞台端显示当前地点背景、透明前景层与在场角色立绘 | 当前地点、氛围、在场角色与表情 | 地点/角色 ID、别名、表情、当前场景与 `move`/`cast` 工具（及运行时生成素材的 `scene@1/setMedia`） |
| `official.music` · `tracks[]`（`id`、`title`、`place`、`mood`、`time`、`tags[]`、`asset`、`loop`） | 开启声音后播放背景音乐与顶栏曲目切换器 | — | 曲目列表/标签、播放模式与 `music@1/play`、`auto`、`silence` 工具（不含主音量工具） |
| `official.relations` · `entities[]`（`id`、`name`、`kind`、`aliases[]`、`about`、`hidden`）与 `relations[]`（`from`、`to`、`label`、`attitude`、`mutual`、`note`、`hidden`） | 可见人物、势力与关系图/列表 | 最新消息中的可见关系 | 可见实体、关系与 `set`/`remove` 工具 |
| `official.bookkeeper` · 无配置 | 工具执行结果 | 下一段正文生效的新事实 | 正文、事实与工具 |
| `official.journal` · 可选 `blocks[]`（`id`、`name`、`hint`） | 核心记忆笔记（按声明 `blocks` 或主题分组） | 最新消息中的核心记忆 | 声明区块、自由笔记、主题与 ID |
| `official.guide` · 无配置 | 每段正文后额外请求生成的行动建议 | — | — |
| `official.checks` · 可选 `system`、`kinds[]`、`costs[]`、`harder[]` | 掷骰结果、修正值、增难原因、持续状态优劣势、判定结果与代价 | 掷骰规则、大成功/大失败规则、生效惩罚、活跃状态说明、结果与已结算代价 | `attempt` 工具与检定类别（启用 `official.watch` 时通过 `agent@1/judge` 评估玩家/场景/目标相关状态） |
| `official.combat` · 无配置 | 敌人、生命值与行动选项 | 战斗结果 | 开战工具 |
| `official.combat-dnd` · 可选 `foes[]`、`attackAttrs[]`、`armorAttr`、`restAttr`、`parleyAttr`、`hitDie`、`hitDice`、`proficiency`、`downed`、`shortRestParts`、`restPlaces[]`、`poison` | 回合数、AC、状态、可用武器、待确认的裁定、敌人与休整选项 | 战果、遗留状态（启用 `official.watch` 时存入其中）与倒地规则 | 预设敌人、开战工具与 `encounter@1/rest` |
| `official.agent` · 无配置 | — | — | 共享的 `agent@1/judge` 与 `agent@1/act` 语义判断服务（绝不持有 `kernel.useTool`；对外部插件标记为敏感计费契约） |
| `official.watch` · 可选 `initial[]`、`autoReview`、`maxActive` | 持续状态、到期时间与缺席地点 | 活跃持续状态（`watch/<id>`） | 活跃列表与 `watch@1/publish`（关闭 `official.agent` 或 `autoReview` 时提供 `watch@1/resolve`；两者均开启时每回合自动经 `agent@1/judge` 核验结束条件并发出 `signals@1/changed`） |
| `official.actors` · 可选 `enabled`、`maxPerTurn`、`actors[]`（`id`、`name`、`role`、`goals[]`、`when`、`actions[]`、`presentOnly`、`inventory[]`） | 商人报价行与校验后的领域动作 | 通过 `watch@1`、`relations@1`、`plot@1` 或 `scene@1` 写回的变更 | 可选自主角色代理，可在任意叙述模式下按在场或 `signals@1` 唤醒（关闭时零调用） |
| `official.author` · 无配置 | 待审批的补充提案 | 批准后的内容遵循所属插件规则 | 同左 |

数值字段请使用整数。对于阶段（`stages`），`start` 为从 0 开始的索引；`forward: true` 表示只进不退；把一个非负下限的可见数值标为 `health: true` 即可在战斗间继承伤势。编写 `rule` 时应明确触发条件与变动幅度。

所有官方叙述者均支持可选 `openings[]`（`{ id, title?, summary?, text }`）：只有 1 项时无需调用模型即可原样输出开场正文（包括 `official.character` 建角完成后）；包含 2 项及以上时会在开局展示选择面板（`opening@1/pick`）。

任意配置值都可使用 `{"file":{"en":"world.en.md","zh":"world.zh.md"}}` 引用外部文件：JSON 文件直接提供结构化值（如整张数组），其他文件提供纯文本，且文件不能嵌套再引用文件。图鉴图片使用 `{"image":"keeper.webp"}` 并将图片放在清单同目录。翻译时请保持 ID、顺序、引用关系与数值完全一致，同步翻译文本与条件中的阶段名；缺失语言会自动回退至英文。

需要模型驱动状态更新时加入 `official.bookkeeper`，需要持有物品加入 `official.items`，需要任务与剧情节点加入 `official.plot`。建议在 `world.md` 中为每个关键角色保留一行身份骨架（或将对应 `official.lore` 条目标记 `always: true`），避免角色尚未登场时被模型临时编造设定。

## 目标与秘密

例如在 `official.sheet` 中定义了 `tide` 与 `trust` 后，可在 `official.plot.points` 中编写：

```json
[
  { "id": "cross", "quest": "Over the river", "goal": "Cross the bridge",
    "about": "The ferry has stopped.", "when": "The player reached the far bank." },
  { "id": "flood", "if": { "tide": ["flood"], "trust": { "min": 3 } },
    "tell": "The ferryman cut the bridge ropes.", "cancels": ["cross"] }
]
```

`if` 中的所有条件必须同时满足；阶段数组匹配其中任意一项即可；数值 `min` 与 `max` 均为闭区间。带有 `when` 时还需记录员（或 `official.agent`）确认事件已发生；不带 `when` 则条件满足后自动触发。每个节点只会触发一次；`after` 要求所有前置节点已完成；`cancels` 会取消尚未完成的指定节点。

秘密真相只写在隐藏节点的 `tell` 中，省略 `quest` 与 `goal`，使用看不出剧透的 `id`，并在 `when` 中描述可观察到的证据。不要把答案写进图鉴、角色描述、隐藏数值、标题或开场提示——哪怕是“不要透露是谁割断了缆绳”这类反面指令也可能剧透。

如需扩展已有世界，新建一个目录（如 `visitors`）并写入 `world.json`：

```json
{ "title": { "en": "Visitors" }, "extends": "mistport",
  "settings": { "official.lore": { "entries": [
    { "id": "piper", "name": "Piper", "text": "Piper repairs the tide bell." }
  ] } } }
```

扩展包可以启用额外插件，并向可增长列表（图鉴、面板数值、剧情节点等）追加新 ID。既有存档会保留开局时的配置，修改后请开启新存档测试。

## 世界时间

当故事需要追踪日期与时段时，加入 `official.time`。无配置时默认从第 1 天开始，按游戏语言提供四个时段（清晨、午后、傍晚、深夜）。如需自定义历法或时段，可在 `official.time` 下填写 `clock` 或引用双语 JSON 文件 `{"file":{"en":"time.en.json","zh":"time.zh.json"}}`：

```json
{
  "official.time": {
    "clock": {
      "era": "Campus year",
      "year": 1,
      "month": 4,
      "day": 8,
      "weekday": 0,
      "start": 0,
      "months": [{ "name": "January", "days": 31 }, { "name": "February", "days": 28 }, { "name": "March", "days": 31 }, { "name": "April", "days": 30 }],
      "weekdays": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
      "parts": ["Morning", "Midday", "After school", "Evening"],
      "rule": "Sleep or an explicit cut to the next day skips to Morning."
    }
  }
}
```

默认每经过一次玩家回合自动推进一个时段（也可通过 `turnsPerPart` 设定每 N 回合推进一次）；故事明确跨天或睡眠时，记录员可调用 `time@1/skip`。玩家与插件可通过只读 `time@1/now`（返回 `{ day, part, days, elapsed, year?, month?, weekday?, era?, formatted, parts, rule? }`）或 CLI 命令 `/time` 读取当前时间。剧情节点 `if` 可直接判断 `day`、`part`、`days`（已过整天数）、`elapsed`（已过时段数）以及已声明的 `weekday`、`month`、`year`。跨语言翻译时请保持每月天数与起始数值一致。

要精确推进三个时段，可调用 `time@1/skip({ parts: 3 })`，即使跨过午夜也按三个时段计。`parts` 取值为 1 到 1000，不能与 `days` 或 `to` 同传。跳时后本回合不再自动推进，`turnsPerPart` 重新计数。时段的长度由世界定义。例如每天分成 48 个连续的半小时时段，就可以用一个时段表示半小时药效。

## 当规则需要代码时

只要模型能可靠判断何时变动，优先用 `official.sheet`。需要精确规则时再编写插件——例如每回合严格推进天数，并在第 2 天当步完成目标。

不要把时钟完全交给模型。实测一局 45 回合的对局里，“时间流逝”工具只被调用了四次，结果只过了一天半。应当用代码按玩家回合推进，让工具只在显式跳转时叠加。

将 [templates/plugin](../../templates/plugin/) 复制到 `~/.covel/packs/watch/` 查看其 5 个文件（世界与插件可共处同一目录）：

```sh
cp -R templates/plugin ~/.covel/packs/watch
```

- [`world.json`](../../templates/plugin/world.json)：同时启用 `ann.clock`、`official.narrator` 与 `official.plot`，并定义 `day >= 2` 时完成的任务。
- [`plugin.json`](../../templates/plugin/plugin.json)：声明插件 ID（`ann.clock`）、调用的契约（`uses: ["changes@1"]`）与多语言标题简介。社区目录还接受可选字段 `version`、`covel`、`license`、`tags`。
- [`index.ts`](../../templates/plugin/index.ts)：在插件状态中维护 `day`，通过 `values@1` 暴露数值，在 `review@1` 中按 `[player]` 回合推进并通知 `changes@1` 监听者，通过 `view@1` 渲染面板块。
- [`texts/en/texts.json`](../../templates/plugin/texts/en/texts.json) 与 [`texts/zh/texts.json`](../../templates/plugin/texts/zh/texts.json)：玩家可见文案，保持相同的 `{day}` ICU 占位符。

插件只允许导入 `#kernel`、`#contracts/*`、`zod` 以及同目录相对模块。所有异步调用都要 `await`，只写入自身状态。在 `values@1/values(null)` 中按唯一 ID 返回全部追踪数值与阶段名；写入后通知所有 `changes@1` 监听者。独立的回合后观察者实现 `review@1`（并行执行）；若需在记录员之后写入状态或触发 `changes@1` 以避免写冲突，请实现顺序执行的 `after@1`（如 `official.time` 与 `official.plot` 的周期规划器）。传给叙述者的事实走 `facts@1/tell`，记录员规则走 `facts@1/check`。模型文案用 `ctx.t`，玩家界面用 key 与参数对象，多语言保持相同 ICU 占位符。

### 视图、`card.media`、`type: "form"` 表单块与存档谱系

`view@1/show` 返回落在 5 个区域（`status`、`panel`、`focus`、`ideas`、`scene`）的 5 种视图原语（`text`、`card`、`choices`、`form`、`sound`）。除 `card.image` 外，`card` 还支持可选 `media: { kind: "image" | "audio" | "video" | "web", src, alt?, title? }`：对于 `kind: "web"`，内核强制校验 `http(s):` 地址（拒绝 `javascript:`/`data:`）；对于非网页资产 ID，`forkGame` 会自动克隆并重写 `card.media.src`。网页端通过 `<MediaView />` 通用渲染（图片灯箱、原生音视频控件、安全外链卡），CLI 输出精简摘要。需要一次性交互表单（购点分配、数值微调、批量交易、自定义检定或筛选）时，直接使用 **`form`** 原语，无需任何插件专属前端代码：

```json
{
  "type": "form",
  "title": { "key": "allocate_title" },
  "submit": { "key": "confirm" },
  "call": "character@1/allocate",
  "input": {},
  "nest": "scores",
  "inline": false,
  "budget": { "total": 10, "exact": true, "costs": [0, 1, 2, 3, 4, 5, 7, 9] },
  "fields": [
    { "kind": "number", "name": "might", "label": "Might", "value": 8, "min": 8, "max": 15, "step": 1, "base": 8, "display": "score" }
  ]
}
```

- **字段（`1..40` 个）**：支持 `number`（整数 `value`/`min`/`max`，可选 `step`、`base`、`display: "score" | "value" | "range"`、`note`）、`select`（最多 100 项 `options`）与 `text`（可选 `placeholder`）。设置 `nest` 时字段值会嵌套在 `input[nest]` 下，否则直接合并到 `input`。`inline: true` 渲染紧凑工具条表单，`inline: false` 渲染完整卡片/焦点表单（自动接入 `data-slot="form-block"` 与 `data-plugin`，可停靠在侧栏或浮动面板中）。
- **安全不变量**：`form`（与 `choices` 一样）只允许出现在 `view@1` 中，步骤历史 `shows`（含 `ctx.show` 与 `kernel.restore`）一律拒绝；目标方法不能指向 `kernel@1/*`；字段 `name` 必须唯一，并拒绝 `__proto__`、`constructor`、`prototype` 等原型保留键。
- **仅追加步骤树与派生独立存档（Fork）**：每个已提交步骤保存 `{ seq, parent, call, result, changes, shows }`。玩家可通过 `goto`、撤销，或将任意步骤派生为独立新存档（`POST /games/:id/fork`，`mode: "line" | "all"` 与可选 `step`，或 CLI `/fork [step]`）。派生会在第 0 步记录 `forkedFrom: { game, step }`，并克隆引用的 `assets@1` 文件，删除或修改任一存档互不影响。

## 校验并试玩

在仓库根目录运行命令。纯数据资源包无需信任授权。带代码的插件必须在 `plugin.json` 的 `uses` 中列出所有调用的契约（包含经 `every` 调用的契约）。输入 `yes` 授权前请先审阅代码与权限请求；代码、文案或申请契约发生任何变化后都需要重新授权。调用 `model@1` 可能产生费用，`facts@1` 与 `values@1` 可能接触剧情秘密。

外部插件每次方法调用都在全新的 QuickJS 沙箱中执行，没有 Node API、文件系统或网络访问能力。所有持久数据请写入插件状态，代码模块与文案总大小不超过 1 MB；配置标签不接受参数；避开 `then`、`toJSON`、`constructor` 等保留方法名；Schema 需兼容 JSON 且无循环引用。外部插件仅能调用 `kernel@1` 中的 `kernel@1/handoff`（传自身 ID 接管或省略交还控制权）。

```sh
node cli/pack.ts list
node cli/pack.ts trust ann.clock
node cli/pack.ts check ~/.covel/packs/watch
node cli/play.ts --demo --new --world watch --language zh
```

输入任意行动后，确认出现 `第 2 天` 与已完成目标，再测试 `/undo` 与 `/quit`。对前文示例包，按目录执行 `check`，然后用 `--world pass` 或 `--world mistport --with visitors` 启动（两项均支持直接传目录路径）。网页端重启服务即可刷新资源包列表。

`check` 校验通过时静默退出，它会用固定演示回复跑通开场与一轮玩家行动。若要单独执行 TypeScript 类型检查，可在插件目录保存以下 `tsconfig.json`（将 `/path/to/covel` 替换为仓库绝对路径）并运行 `pnpm exec tsc -p ~/.covel/packs/watch`：

```json
{ "compilerOptions": {
  "target": "es2024", "module": "preserve", "strict": true, "skipLibCheck": true,
  "allowImportingTsExtensions": true, "noEmit": true, "erasableSyntaxOnly": true,
  "paths": { "#kernel": ["/path/to/covel/kernel/index.ts"],
    "#contracts/*": ["/path/to/covel/contracts/*.ts"], "zod": ["/path/to/covel/node_modules/zod"] }
}, "include": ["index.ts"] }
```

| 报错信息 | 排查方向 |
| --- | --- |
| `not trusted` 或 `not trusted (code changed)` | 审阅当前代码、文案与申请契约，按提示命令重新执行 `trust`。 |
| `duplicate id` 或 `already has` | 为每条列表项分配不重复的新 ID。 |
| `Several plugins provide value day` | 只保留一个所有者，移除重复的计数器。 |
| `unknown value` 或 `unknown stage` | 检查提供该数值的插件、ID 与翻译后的阶段拼写。 |
| `quest and goal belong together` | 两者要么同时提供，要么同时省略。 |
| `has no text "today"` | 检查键名以及 `texts/en/` 下的英文基础文案。 |

## 失败代价与危机时钟

危机时钟不需要额外插件：在 `official.sheet` 上定义一个 `forward: true` 的数值（如 `start: 0`、`min: 0`、`max: 4`），把时钟走满的后果写进 `official.plot.points`（如 `{"exposure":{"min":4}}`），再配置 `official.checks` 在检定失败时自动结算代价，并在时钟走满后抬高对应检定难度。

```json
{
  "kinds": [
    { "id": "stamina", "about": "Enduring cold, wading, forcing heavy doors" },
    { "id": "wayfinding", "about": "Finding a route in the dark" }
  ],
  "costs": [
    { "id": "torch-lost", "kind": "wayfinding", "difficulty": "hard",
      "text": "Your torch slips into the black water.", "item": "item-1" },
    { "id": "soaked", "kind": "stamina",
      "text": "The water gets inside your clothes.", "value": "exposure", "by": 1 },
    { "id": "car-hears-it",
      "text": "Word of the setback spreads through the car.", "value": "panic", "by": 1 }
  ],
  "harder": [
    { "id": "cold", "if": { "exposure": { "min": 4 } },
      "kinds": ["stamina"], "reason": "Cold and wet", "steps": 1 }
  ]
}
```

- **匹配优先级与回退**：每次失败最多结算一条代价，按最具体匹配优先（`kind` → `difficulty` → `outcome` → 列表顺序）。带代价成功（`cost`）默认不触发失败代价，除非显式指定 `"outcome": "cost"`。若目标道具已遗失或时钟已满，`checks` 会跳过并尝试下一条匹配代价。
- **数值与物品目标**：代价可通过 `value` 与 `by`（默认 `1`）增减数值、通过 `value` 与 `to` 推进阶段，或通过 `item` 与 `count` 移除道具。编写时钟的 `rule` 时请避免记录员在检定已经结算后重复累加。
- **动态增难（`harder`）**：复用 `official.plot` 的 `if` 条件语法。生效后会将匹配的 `kinds`（留空则全部检定）难度上调 `steps` 档（上限 `extreme`），在检定回执上标出原因，并在生效期间向叙述者提示一次。`kinds`、`costs` 与 `harder` 均支持扩展与局内增长。

## 检定规则体系

未配置 `system` 时，`official.checks` 默认使用 `1d20` 对抗 `7 / 11 / 15 / 19`（差 3 以内为代价成功，开启优势/劣势）。添加 `system` 可切换为世界专属规则：

- **`d20`（掷高成功）**：`"kind": "d20"`，可选 `dice`（默认 `"1d20"`，支持 `NdS[khK|klK][+/-B]` 如 `"2d6+1"`、`"2d20kh1"`）、`targets`（`easy`/`normal`/`hard`/可选 `extreme`）、`edge`（默认 `true`）、`partial`（默认 `0`）与 `critical`（天然骰面判定）。
- **`percentile`（百分制掷低成功）**：`"kind": "percentile"`，可选 `dice`（默认 `"1d100"`）、`base`（默认 `50`）、`targets`（固定值或按 `base` 缩放的 `{"percent":50,"shift":0}`，越难阈值越低）、`edge`（优势取较低值、劣势取较高值）、`partial` 与 `critical`。
- **`pool`（骰池）**：`"kind": "pool"`，支持 `dice`（骰数，默认 `3`）、`sides`（面数，默认 `10`）、`success`（成功面阈值，默认 `8`）、`targets`（所需成功数）、`edge`（`"dice"` 增减 1 颗骰、`"reroll"` 重掷整池或 `"off"`）、`partial` 与 `critical`。

```json
{
  "system": {
    "kind": "percentile",
    "base": 60,
    "targets": { "easy": { "percent": 150 }, "normal": {}, "hard": { "percent": 50 }, "extreme": { "percent": 20 } },
    "partial": 10,
    "critical": { "success": 5, "failure": 96 }
  },
  "costs": [
    { "id": "crit-loss", "outcome": "critical-failure", "text": "Your lantern shatters.", "item": "item-1" },
    { "id": "fallback", "text": "Panic rises.", "value": "panic" }
  ]
}
```

未指定 `outcome` 的代价同时适用于 `failure` 与 `critical-failure`；显式声明 `"outcome": "critical-failure"` 的条目在大失败时优先结算。

## 主线阶段、世界规则与世界数值

- **主线阶段（`official.plot.points`）**：为有序剧情节点添加 `stage`（阶段标题）与可选 `about`。可省略 `when` 与 `if` 让开场阶段立即激活，或在前置 `after` 完成后自动推进。已达成阶段会显示在任务面板顶部的 `Main line (done/all)` 卡片中，绝不剧透未到达阶段。
- **世界规则（`official.sheet.rules`）**：列出 `{ id, name, text, category? }` 定义律法、禁忌与世界铁律，通过 `facts@1` 发送给叙述者并在侧栏只读展示。
- **世界数值（`official.sheet.values`）**：为可见数值设置 `world: true` 后会单独归入侧栏「世界数值」卡片，不占用顶部状态栏。
- **手动纠偏（`sheet@1/set`）**：默认关闭以防误改。玩家在插件设置中开启 `manualCorrection` 后，可在声明的数值范围或阶段列表内修正记录员误记的可见值；隐藏值及建角/战斗锁定期间拒绝修改，所有纠偏均作为常规步骤入栈，支持撤销、导出与恢复。

## 装备、消耗品与交易

普通世界只需在 `official.items.start[]` 中写 `name`、`about` 与 `count`。需要完整装备与交易系统时，可补充 `currency`、`shop[]`、`shopPlaces[]` 以及物品字段 `id`、`slot`、`equipped`、`equippable`、`usable`、`droppable`、`price` 与 `effects`：

- **装备**：含 `slot`、`equipped`、`equippable` 或 `effects.damage`/`armor`/`check` 的物品支持穿戴与卸下（`items@1/equip`、`unequip`），穿戴到已占用槽位时自动替换原装备。战斗等插件通过 `items@1/list` 读取生效加成。
- 带有 `usable: true`、`effects.heal`（整数或 `2d4+2` 等骰子表达式）、`effects.change`、`effects.move` 或 `effects.clears` 的物品都可用 `items@1/use` 消耗。`clears` 列出目标为 `"player"` 的持续状态 ID。满血时玩家无法使用纯回血物品，但仍能服用对应解药。若物品只能解除状态且没有匹配项，就不会扣除。任一效果执行失败，扣除、治疗与解除状态一起回滚。
- 同一段剧情里先服药再攀爬时，记录员应先调用 `items@1/use`，再调用 `check@1/attempt`。`items@1/lose` 只移除物品。明确配置了 `clears` 的药物直接生效，无需模型判断。其他消耗品可根据实际用药记录立即复核。休整也在动作完成时结算。检定读取动作完成后的状态和时钟，此时还没到回合末自动推进时间的环节。
- **丢弃**：`items@1/drop` 可丢弃非货币携带物品；标记 `"droppable": false` 的关键道具禁止玩家丢弃或出售，但叙事 `items@1/lose` 仍可移除。
- **交易**：`currency` 可绑定面板数值（`{ "value": "...", "name": "..." }`）或背包物品（`{ "item": "...", "name": "..." }`），`shopPlaces[]` 可限定仅在指定地点展示商店与允许交易。所有玩家物品变更在独占 `activity@1` 锁（战斗、建角等）期间均会被拦截。

## 隐藏事件、隐藏选项、奖励与周期规划器

- **隐藏事件（`hidden: true`）**：不含 `quest`/`goal` 或显式标为 `hidden: true` 的剧情节点在触发前对玩家和叙述者完全不可见；达成后立即向叙述者传递 `tell`、结算 `rewards` 并解锁 `choices`。
- **隐藏选项（`choices[]` 与 `plot@1/choose`）**：每条选项定义唯一 `id`、`label`，以及可选 `tell`、`rewards`、`if` 条件与 `needsItem` 道具要求。解锁后在 `view@1`（`ideas` 区域，带 `[Hidden]` 前缀）出现，点击即执行单步可撤销的 `plot@1/choose`。同一节点上的选项默认互斥（`exclusiveChoices: true`），设为 `false` 可各自独立领取一次。
- **自动奖励（`rewards[]`）**：支持发放物品（`items@1/gain`）或调整已声明的 `official.sheet` 数值/阶段（由 `cli/pack.ts check` 校验 ID 合法性）；若对应插件关闭则静默降级不阻断剧情。
- **可选周期规划器（`planner`）**：默认关闭（`{ "enabled": false, "every": 5, "maxPlanned": 6 }`）。开启后每隔 `every` 回合调用一次 `model@1`（`purpose: "plan"`）生成最多 2 个基于 live `values@1` 校验的隐藏事件，存入独立状态以免与记录员并发冲突。

## 图鉴分类与探索发现

`official.lore` 同时充当玩家安全的图鉴（Codex）。`entries[]` 支持可选 `category`（`"person"`、`"place"`、`"item"`、`"legend"`）、`hidden: true`、`secondaryKeys[]`、`caseSensitive`、`priority`、`tags[]` 与 `rarity`：

- **可见性与秘密隔离**：`text`、`voice`、`rules[]` 永不展示给玩家；角色私有 `secrets[]` 也不进入 `facts@1/tell`，仅插件经 `lore@1/profiles` 读取。启用 `official.scene` 时，当前在场且非隐藏的 `person` 条目自动触发并排在离场条目之前。标记 `hidden: true` 的条目在经 `lore@1/learn` 解锁前绝不自动触发。
- **记录员发现（`lore@1/learn`）**：剧情中出现新人物、地点、道具或传说时，记录员可解锁已有隐藏条目或新建带玩家安全简介 `about` 的新条目，重复提及同一名称或别名会自动追加事实而不产生重复项。
- **分类与检索（`lore@1/search`）**：已发现条目在面板中按人物、地点、物品、传说分组，并支持只读分类/关键词检索。

## 人物好感

在 `official.sheet` 中将数值或阶段条目标记 `person: true`（不可与 `health: true` 或 `world: true` 同时设置），即可在侧栏自动聚合成「好感」卡片：

- **默认六档等级**：`-100..100` 数值未提供 `levels` 时自动映射六个本地化档位（敌对、冷淡、中立、友善、亲近、挚交），也可传入严格递增的自定义 `levels` 数组。
- **数值与触发**：同时向 `values@1` 与 `changes@1` 暴露 `<id>`（分值）与 `<id>.level`（当前档位名），供 `official.plot` 的 `if` 与 `official.checks` 的 `harder` 直接联动。
- **提示与保密**：可见好感变动会输出含增量与跨档变化的剧情提示；标为 `hidden: true` 时在揭示前完全保密。

## 属性、购点建角与检定修正

世界包可在 `official.character` 中声明 `attributes[]` 与 `pointBuy`（支持自定义阶梯消耗 `costs`，如 D&D 5e `[0, 1, 2, 3, 4, 5, 7, 9]`），建角问答结束后会自动呈现一次性 `type: "form"` 购点表单（`character@1/allocate`），非法边界或预算不符直接拒绝提交。

- **检定联动（`modifiers@1`）**：`official.character` 向检定与战斗提供属性修正（`d20` 下支持 `"score"` = `floor((v - 10) / 2)`、`"value"` 与 `"range"`；百分制与骰池下设定基础目标或骰数）。
- **好感惩罚**：`official.sheet` 同样实现 `modifiers@1/forCheck`：当检定涉及好感低于中立的可见 NPC 时，冷淡增难 1 档、敌对增难 2 档（上限 `extreme`）；隐藏好感永不泄密或惩罚。

## 场景与角色立绘

加入 `official.scene` 可追踪当前地点、随时间变化的背景图、场景氛围与在场角色（含多表情立绘）。不启用该插件或无舞台端（如 CLI）时自动静默忽略。

- **昼夜与时段背景**：配合 `official.time` 时自动读取当前 `part` 匹配 `places[].images[]`（支持精确匹配、自定义 `times[]` 规则、内置四时段与 `day`/`night` 回退）。
- **舞台视图与契约**：`view@1` 输出 `place: "scene"` 卡片（地点背景在前，在场角色在后）；记录员通过 `scene@1/move` 与 `scene@1/cast` 更新场景，并经 `values@1`/`changes@1` 暴露 `place` 与 `mood`。
- `official.watch` 按角色和地点的确切 ID 限制出场。角色请假时如果已经在受限地点，会从在场名单中移除。`scene@1/move` 保留名单里其他可出场的角色，`scene@1/cast` 会拒绝受限角色进入，即使用别名也一样。所有相关限制都解除后，角色才能随剧情再次入场。发消息和在其他地点见面不受影响。
- **图片校验**：将图片文件名包在 `{"image":"file.webp"}` 中，`node cli/pack.ts check` 会逐一核对磁盘文件存在及跨语言一致。

## 任务元数据、期限与筛选

`official.plot` 任务支持可选 `giver`（委托人）、`reward`（奖励说明）、值驱动截止期限 `deadline`（`{ if, label?, missed? }`，期限条件满足而任务仍未完成时自动标为 `missed` 并通知叙述者），以及只读筛选接口 `plot@1/search`（按状态、委托人与关键词筛选可见任务）。

## 人物与势力关系图

启用 `official.relations` 可在 `entities[]` 中声明人物（`kind: "person"`）与势力（`kind: "faction"`），在 `relations[]` 中声明单向或双向关系（`attitude`: `ally` / `friendly` / `neutral` / `tense` / `hostile`）。记录员经 `relations@1/set` 与 `remove` 实时维护关系网；网页端关系标签页会渲染可缩放、拖拽、点击聚焦的交互式 SVG 关系图，标记 `hidden: true` 的实体与连线在揭示前严格保密。

## 掷骰工具与检定日志

启用 `official.checks` 时，叙事检定通过 `check@1/attempt` 触发并在侧栏保留只读检定日志（展示最近 12 条本地化回执、当前生效的增难项与规则体系）。CLI 还提供不改写存档状态的只读掷骰命令 `/roll <expr> [label]`（或 `/r`）。

## D&D 风格战术战斗与休整

将 `official.combat` 替换为 `official.combat-dnd` 即可启用多敌人先攻战斗、AC、豁免检定、异常状态（`prone`、`poisoned`、`frightened`、`stunned`）、士气溃逃、交涉劝降（`encounter@1/parley`）以及短休/长休（`encounter@1/rest`）。两套战斗插件共享 `combat@1` 契约，可按世界需要自由二选一。

启用 `official.agent` 且有相关持续状态时，遭遇战会分别裁定各个敌人和已装备的武器。被限制的武器仍保持装备。模型离线或无法判断时，对应攻击或武器会暂时停用。自动攻击会选已确认可用的最佳武器，不会因缺少裁定就自动改成徒手攻击。玩家可用 `encounter@1/reassess` 只重试待确认项，不掷骰也不消耗战斗轮。防御和撤退仍可用。

战斗外需要恢复时，玩家和记录员都可以调用 `encounter@1/rest`。短休消耗一枚生命骰，按 `hitDie` 加 `restAttr` 修正值恢复生命并解除恐惧。配置了 `shortRestParts` 时还会推进指定的时段数。长休回满生命，恢复生命骰上限的一半（至少一枚），解除恐惧，启用 `official.time` 时还会推进一天。`restPlaces` 只限制玩家主动长休的地点，记录员仍可根据剧情安排异地扎营。

### 中毒与解药

默认的 `poison: "standard"` 沿用原有规则。战斗中新中的毒持续两轮，离场时仍生效的毒可能延续到战后，可用解药或长休解除。若要让中毒从首次豁免失败起一直持续，请启用 `official.watch`，并在 `settings` 中配置中毒规则和解药。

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

## 叙述者文风设置

`official.narrator` 暴露 4 项玩家可调设置（`.meta({ player: true })`）：`perspective`（人称视角）、`length`（篇幅）、`dialogue`（对白比例）与 `note`（最多 400 字的作者备注）。保持默认时不向模型注入额外指令；修改后仅附在最新消息的 `[facts]` 块中，保持开场前缀字节稳定以命中 KV 缓存，并随 `/undo` 干净回滚。

## 生成与上传媒体资产

内置宿主插件 `official.assets` 提供 `assets@1` 两阶段资产流程（步骤内 `reserve` 占位返回 `asset-<id>`，生成完成后 `put` 写入或 `fail` 标失败），避免异步生成结果错位或破坏撤销/分支。文件按魔数严格校验（PNG/JPEG/WebP ≤ 5 MB；MP3/WAV/OGG/WebM ≤ 15 MB），通过 `/assets/<id>` 以 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'` 安全分发。

## 对白叙述者与阅读铭牌

视觉小说或强对话世界可将 `main` 切换为 `official.narrator-dialogue`，引导模型以纯文本 `Name: "..."` 输出对白。当配合 `official.scene` 时，网页阅读模式会自动匹配在场角色，渲染说话人铭牌与圆形头像，同时在 CLI 中保持干净可读。

## 核心记忆与长篇压缩

- **核心记忆（`official.journal`）**：记录员通过 `journal@1/note` 写入持久事实、线索与承诺；世界可声明最多 12 个结构化记忆分区 `blocks[]`。
- **不可变章节压缩（全部 5 个官方叙述者）**：存档中的完整步骤历史永远仅追加不截断。当未压缩对话达到 `compactAt`（默认 `24000` 字符且至少 6 轮对话）时，叙述者将最早约 60% 的未压缩回合冻结为不可变章节摘要（事件、决定与承诺、悬而未决线索、状态变化），作为独立消息对发送以保证既有前缀字节完全一致、持续复用 KV 缓存；`official.narrator-cast` 按角色各自隔离压缩。
- **分支安全的全文历史检索（`history@1`）**：所有官方叙述者均实现只读 `history@1/search`（支持 NFKC、拉丁/西里尔词项与 CJK 二元/一元分词及短语加权）与 `history@1/expand`，严格跟随 `/undo`、`/goto`、`fork` 与读档状态，永不泄露 `system`/`[facts]` 或角色私有秘密。

## 玩法预设与开局自选插件

玩家可两步直接按世界默认配置开局，也可在首页展开**自定义玩法与插件**（或通过 `cli/play.ts` 的 `--gameplay`、`--plugins`、`--without` 参数）切换 `cli/gameplay.json` 定义的 8 套纯数据玩法预设（`story`、`tabletop-rpg`、`visual-novel`、`chronicle`、`minimal`、`ensemble`、`gm`、`spectator`）。叙述者槽位与战斗槽位互斥，切换官方叙述者会自动迁移世界设定提示词并清理无效配置。

## 更多游玩形态

除默认叙述者与对白叙述者外，另有三种官方叙述者同处 `main@1` 契约之下，完整兼容时间、数值、任务、记录员、场景与撤销/分支：

- **多角色群像（`official.narrator-cast`）**：每位发言角色使用独立 `model@1` 调用与独立历史，支持从 `official.lore` 继承 `voice`/`rules`/`secrets`，支持按在场隔离信息、调节 `maxSpeakers`（`1..4`）与选人策略（`mention` / `round-robin` / `smart`）。
- **主持人模式（`official.narrator-gm`）**：角色互换，由玩家担任 GM 描述场景与危机，模型扮演 `party` 定义的主角或队伍。
- **旁观模式（`official.narrator-spectator`）**：故事自主推进，网页端在输入框上方提供有上限的自动推进条（`1..20` 回合，随时可点停止），CLI 提供 `/auto [count]`。

## 语义代理、持续状态与自主角色（`agent@1`、`watch@1`、`signals@1`）

1. **共享语义代理（`official.agent` / `agent@1`）**：提供批量多选裁决 `agent@1/judge`（不确定返回 `null`）与受限工具提案 `agent@1/act`，严格区分 `[authoritative_state]`、`[context]` 与 `[untrusted_input]`，防止玩家话术自说自话完成任务。
2. **自然语言持续状态（`official.watch` / `watch@1` + `signals@1`）**：在步骤状态中追踪公开的持续状况、限制或提醒，推荐插件顺序为 **`official.plot` → `official.time` → `official.watch`**（可选 `official.actors` 在后），每回合末尾批量复核并发出事务化 `signals@1/changed`。
3. **各插件如何使用这些状态**
   - `official.combat-dnd` 开战时读取与玩家和敌人相关的状态，判断可用武器以及对每个敌人的攻击是否受阻或有优劣势。相关状态变化前，已确认的裁定会一直保留。休整后立即复核与玩家相关的状态。
   - `official.checks` 在 `check@1/attempt` 中结合玩家与目标的状态施加优劣势并展示原因。
   - 无论玩家还是记录员使用物品，`official.items` 都会直接结算明确配置的解除效果。其他消耗品则按玩家和已用物品的作用范围复核。
   - `official.plot` 分批隔离核验公开与隐藏的 `when` 条件。创作工坊（`official.studio`）在独立内核中追踪创作需求。
4. **自主角色代理（`official.actors`）**：可选开启，兼容任意叙述模式，按在场或 `signals@1/changed` 唤醒，仅读取自身秘密与私有记忆，并通过受校验的领域契约行动。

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
- 跳时前排好的描述修改不会让已经到期的状态重新生效。要延续原状态，请沿用原 id 并填写新的 `expiresAt`。无论延期是否获批，后续治疗仍可满足单独设置的 `endWhen`，提前解除状态。
- 状态再次发生时，省略 `id` 即可生成新记录。若解药需要匹配原来的固定 id，可传入 `{ "id": "venom", "newOccurrence": true, "target": "player", "state": "再次被毒蛇咬伤" }`。新记录不继承旧字段，也不能覆盖仍然生效的状态。
- `maxActive` 限制普通叙事记录的数量。列表已满时，仍能记录持续中毒等由玩法插件管理的状态。只有玩法插件可以标记 `managed` 或解除受保护的记录。

## 随场景与氛围切换的背景音乐

配合 `official.scene`（或任意暴露 `scene.place`/`scene.mood`/`part` 的插件）启用 `official.music`，按权重 `place`（4）+ `mood`（2）+ `time`（1）自动匹配无缝循环音轨（支持世界目录下的 `.ogg`/`.mp3`/`.wav`/`.webm` 或 `assets@1` 生成音轨）。玩家、记录员与插件均可通过 `music@1` 切换、静默或交回自动匹配，主音量与静音始终仅归客户端控制。网页端默认静音，需玩家在顶栏或**设置 → 声音**手动开启。

## 对话创作、修改与翻译世界包

在私有模式下，无需手写代码即可通过命令行或首页创作纯数据世界包：

```sh
node cli/pack.ts create "云海峡谷上的黄铜天文台" --id cloud-lens --gameplay chronicle --language zh
node cli/pack.ts revise cloud-lens "在北侧增加一架裂开的青铜望远镜"
node cli/pack.ts translate cloud-lens en
node cli/pack.ts check ~/.covel/packs/cloud-lens
```

每份草稿都会先在临时目录中通过 `checkPack` 全量校验（含双语结构一致与演示回合跑通），通过后才原子提交；内置世界、符号链接与含代码插件包不可被覆盖。需要同时对话创作、二创、实时预览并校验世界包、主题包与沙箱插件时，可直接从首页进入**创作工坊（Pack Studio）**。

## 世界编辑器

位于个人资源包目录中的纯数据世界包，在首页私有模式下还提供**编辑世界**入口：基于各插件 JSON Schema 自动生成分语言配置表单，点击**检查**在隔离临时目录运行 `checkPack`，零错误时点击**保存**原子落盘并立即热重载。

## 决策模型与 Vercel AI Gateway（`decision@1`）

宿主插件 `official.models` 提供 `decision@1/decide`（`effect: "write"`，不可在 `view@1` 中调用）与 `"vercel"` 提供方（Vercel AI Gateway），支持 `choice`、`score`、`boolean` 三类结构化快速裁决。在**设置 → 模型**中将 `"openai"`、`"anthropic"`、`"google"` 或 `"vercel"` 分配给可选 `"decision"` 任务即可启用（不回退至 `text.default`，可用内联按钮直接测试决策模型）。

## 多模态媒体（`official.media-models`：`speech@1`、`transcribe@1`、`image@1`）

语音朗读、语音输入与场景配图均为严格按需开启，绝不在回合中擅自调用：

- **配置方式**：在**设置 → 模型**中为 `"speech"`、`"transcribe"`、`"image"` 分别指定 `"openai"`、`"openai-compatible"`（如通义千问兼容接口、本地 Whisper/Kokoro/ComfyUI 网关）、`"google"` 或 `"vercel"`；留空即关闭，不回退 `"default"`。
- **表现力朗读（`speech@1/speak`）**：支持 `emotion`、`instructions`、`speed` 与舞台行内语气标签（如 `[whisper]`、`[tense]`，渲染字幕时自动剥离），舞台朗读开启时自动预取下一句并将背景音压低至 25%。
- **语音输入（`transcribe@1/transcribe`）**：按音频魔数严格校验（`wav`/`mp3`/`ogg`/`webm`/`m4a`，上限 10 MB），清理报错与转写中的凭据，并在私有模式输入框显示麦克风按钮。
- **带标签配图（`image@1/generate`）**：仅允许 PNG/JPEG/WebP（≤ 5 MB，拒绝 SVG/HTML），支持两阶段 `pending` → `ready` 异步就位替换，不污染步骤历史与撤销。

## 安装与管理社区资源包

可通过命令行或**设置 → 安装资源包**从本地 ZIP、GitHub 仓库或受信任目录安装、更新与卸载资源包：

```sh
node cli/pack.ts install ./my-world.zip --id my-world
node cli/pack.ts install covel-ai/example-pack@main --subpath packs/example
node cli/pack.ts install "https://api.covel.cc/v1/catalog?kind=worlds&status=indexed&limit=24" --entry example-world
node cli/pack.ts update my-world
node cli/pack.ts update my-world --zip ./my-world-next.zip
node cli/pack.ts remove my-world
node cli/pack.ts sources add github:author/*
```

- **默认受信任源**：`github:covel-ai/*`、`https://api.covel.cc`、`https://plugins.covel.cc` 与 `https://worlds.covel.cc` 默认受信任；其他 GitHub 仓库或目录源需先通过 `sources add` 显式加入白名单（保存在 `trusted.json` 旁的 `sources.json`）。
- **安全解包与 V1 拒绝**：ZIP 包（压缩 ≤ 20 MiB、单文件 ≤ 10 MiB、解压总计 ≤ 25 MiB）先在独立临时目录解包，拦截路径穿越、符号链接、加密条目与解压炸弹，并静态识别拒绝旧版 Covel V1 包（`world.yaml`、`WORLD.md`、`PLUGIN.md` 等）。
- **执行前授权**：安装或更新绝不会自动执行任何插件代码；带代码插件在运行 `node cli/pack.ts trust <id>` 或在**设置 → 权限**中明确授权前均处于未信任状态，卸载时同步撤销授权。
