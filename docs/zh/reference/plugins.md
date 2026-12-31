# 插件与可见性矩阵

Covel 共内置 **36 个官方插件**：26 个游戏插件（可在 `world.json` 中组合启用）与 10 个宿主/工坊插件（由运行时自动装配）。

## 游戏插件（26 个）

| 插件 ID | 提供契约 | 关键配置 | 详尽指南 |
| --- | --- | --- | --- |
| `official.narrator` | `main@1`、`narration@1`、`opening@1`、`activity@1`、`history@1`、`view@1` | `world`、`openings[]`、`compactAt`、`perspective`、`length`、`dialogue`、`note` | [玩法与叙述者](../start/gameplay.md) |
| `official.narrator-dialogue` | `main@1`、`narration@1`、`opening@1`、`activity@1`、`history@1`、`view@1` | `world`、`openings[]`、`compactAt`、`perspective`、`length`、`note` | [玩法与叙述者](../start/gameplay.md) |
| `official.narrator-cast` | `main@1`、`narration@1`、`opening@1`、`activity@1`、`history@1`、`view@1` | `world`、`openings[]`、`compactAt`、`cast[]`、`maxSpeakers`、`strategy` | [玩法与叙述者](../start/gameplay.md) |
| `official.narrator-gm` | `main@1`、`narration@1`、`opening@1`、`activity@1`、`history@1`、`view@1` | `world`、`openings[]`、`compactAt`、`party` | [玩法与叙述者](../start/gameplay.md) |
| `official.narrator-spectator` | `main@1`、`narration@1`、`opening@1`、`activity@1`、`history@1`、`view@1` | `world`、`openings[]`、`compactAt` | [玩法与叙述者](../start/gameplay.md) |
| `official.adjudicate` | `adjudicate@1` | *（无）* | [玩法](../start/gameplay.md) |
| `official.bookkeeper` | `review@1` | *（无）* | [代理与角色](../mechanics/agents-and-actors.md) |
| `official.guide` | `review@1`、`view@1` | *（无）* | [代理与角色](../mechanics/agents-and-actors.md) |
| `official.author` | `propose@1` | *（无）* | [代理与角色](../mechanics/agents-and-actors.md) |
| `official.character` | `main@1`、`character@1`、`activity@1`、`values@1`、`persona@1`、`modifiers@1`、`facts@1`、`view@1` | `questions[]`、`profile`、`attributes[]`、`pointBuy` | [检定与战斗](../mechanics/checks-and-combat.md) |
| `official.persona` | `persona@1`、`facts@1`、`view@1` | `name`、`text`（无 `character` 时自动启用） | [检定与战斗](../mechanics/checks-and-combat.md) |
| `official.sheet` | `sheet@1`、`values@1`、`health@1`、`modifiers@1`、`facts@1`、`view@1` | `values[]`、`rules[]`、`manualCorrection` | [数值、剧情与时间](../mechanics/state-and-plot.md) |
| `official.plot` | `plot@1`、`changes@1`、`review@1`、`after@1`、`facts@1`、`view@1` | `points[]`、`planner` | [数值、剧情与时间](../mechanics/state-and-plot.md) |
| `official.time` | `time@1`、`values@1`、`after@1`、`facts@1`、`view@1` | `clock` | [数值、剧情与时间](../mechanics/state-and-plot.md) |
| `official.items` | `items@1`、`modifiers@1`、`facts@1`、`after@1`、`view@1` | `start[]`、`currency`、`shop[]`、`shopPlaces[]` | [物品、图鉴与关系](../mechanics/world-systems.md) |
| `official.lore` | `lore@1`、`facts@1`、`view@1` | `entries[]` | [物品、图鉴与关系](../mechanics/world-systems.md) |
| `official.journal` | `journal@1`、`facts@1`、`view@1` | `blocks[]` | [物品、图鉴与关系](../mechanics/world-systems.md) |
| `official.relations` | `relations@1`、`facts@1`、`view@1` | `entities[]`、`relations[]` | [物品、图鉴与关系](../mechanics/world-systems.md) |
| `official.checks` | `check@1`、`facts@1`、`view@1` | `system`、`kinds[]`、`costs[]`、`harder[]` | [检定与战斗](../mechanics/checks-and-combat.md) |
| `official.combat` | `combat@1`、`main@1`、`activity@1`、`view@1` | *（无）* | [检定与战斗](../mechanics/checks-and-combat.md) |
| `official.combat-dnd` | `combat@1`、`encounter@1`、`signals@1`、`facts@1`、`main@1`、`activity@1`、`view@1` | `foes[]`、`attackAttrs[]`、`armorAttr`、`restAttr`、`parleyAttr`、`hitDie`、`hitDice`、`proficiency`、`downed`、`shortRestParts`、`restPlaces[]`、`poison` | [检定与战斗](../mechanics/checks-and-combat.md) |
| `official.scene` | `scene@1`、`signals@1`、`values@1`、`facts@1`、`view@1` | `places[]`、`cast[]`、`times[]`、`start` | [场景、配乐与媒体](../mechanics/stage-and-media.md) |
| `official.music` | `music@1`、`facts@1`、`view@1` | `tracks[]` | [场景、配乐与媒体](../mechanics/stage-and-media.md) |
| `official.agent` | `agent@1` | *（无）* | [代理与角色](../mechanics/agents-and-actors.md) |
| `official.watch` | `watch@1`、`changes@1`、`review@1`、`after@1`、`facts@1`、`view@1` | `initial[]`、`autoReview`、`maxActive` | [代理与角色](../mechanics/agents-and-actors.md) |
| `official.actors` | `signals@1`、`after@1` | `enabled`、`maxPerTurn`、`actors[]` | [代理与角色](../mechanics/agents-and-actors.md) |

## 宿主与工坊插件（10 个）

宿主插件标记为 `scope: "host"`，默认对游戏插件不可见。`official.studio` 运行在独立的隔离内核（`studio.db`）中。

| 插件 ID | 提供契约 | 职责 |
| --- | --- | --- |
| `official.models` | `model@1`、`decision@1` | Vercel AI SDK 提供方（`openai`、`anthropic`、`google`、`vercel`、`openai-compatible`） |
| `official.model-demo` | `model@1`、`decision@1` | 离线确定性演示回退 |
| `official.media-models` | `speech@1`、`transcribe@1`、`image@1` | 按需语音合成、语音转写与图像生成（依赖 `assets@1`） |
| `official.assets` | `assets@1` | 两阶段生成/上传媒体资产存储与魔数校验 |
| `official.storage-sqlite` | `storage@1` | 默认本地 SQLite 步骤树存储（`~/.covel/games.db`） |
| `official.storage-postgres` | `storage@1` | 可选 PostgreSQL 步骤树存储（`COVEL_DATABASE_URL`） |
| `official.storage-memory` | `storage@1` | 内存存储（用于 `--public` 模式与测试） |
| `official.world-author` | `world-author@1` | 纯数据世界包的对话创作、修改、翻译与分类 |
| `official.debug-jsonl` | `debug@1` | 私有 JSONL 调用轨迹日志（`--debug <file>`） |
| `official.studio` | `main@1`、`studio@1`、`signals@1`、`relations@1`、`view@1` | 独立创作工坊，支持对话式制作世界、主题与插件 |

## 字段可见性矩阵

仅列直接读取方（叙述者可能转述它获知的内容；玩家始终可以直接检查本地资源包与存档）：

| 插件 | 玩家可见 | 叙述者可见 | 记录员可见 |
| --- | --- | --- | --- |
| `official.narrator` | 正文、开场选择器、文风控件、摘要 | `world`、口吻、规则、摘要、最新消息中的文风/备注 | 正文 |
| `official.narrator-dialogue` | `角色名："..."` 行（含阅读铭牌）、文风控件 | 规则、格式、摘要、文风/备注、事实 | 正文 |
| `official.narrator-cast` | `角色名："..."` 行、发言人控件 | 各角色声音、规则、私有 `secrets`、独立摘要与按在场隔离的对话 | 合并正文 |
| `official.narrator-gm` | 主角/队伍回应、摘要 | `world`、`party`、GM 场景、摘要、事实 | 正文 |
| `official.narrator-spectator` | 自动推进正文、控制栏（`1..20`）、摘要 | `world`、续写提示、摘要、事实 | 正文 |
| `official.adjudicate` | 正文之后的行动限制说明 | 仅本次请求中的 `[ruling]` | 仅正文 |
| `official.character` | 问答、购点表单、档案卡 | 已选标题、档案、属性 | 已选标题、档案字段、属性 ID |
| `official.persona` | 人设卡与设置 | 姓名与人设文本 | 精简姓名与摘要 |
| `official.items` | 持有物品、装备、商店（允许地点）、货币 | 持有物品与已装备道具 | 同左 + ID + 交易/使用工具 |
| `official.lore` | 已发现图鉴（`name`、`category`、`tags`、`rarity`、`about`、`image`） | `name`、`text`、受限 `voice`/`rules`（在场优先，跳过 `hidden`，不含 `secrets[]`） | `learn` 工具与已知条目 |
| `official.sheet` | 非隐藏数值、等级、世界规则、通知 | 全部数值（含隐藏）、等级、世界规则 | ID、名称、规则、隐藏标记、等级、当前值 |
| `official.plot` | 已达主线阶段、可见任务/期限、已解锁隐藏选项 | 达成后的 `tell`、当前阶段、进行中任务 | 任务名（关闭 `agent` 时含符合条件的 `when`） |
| `official.time` | 日期、星期、时段、`/time` | 当前时间和时钟规则 | 时段、节奏、规则、时间、`time@1/skip` |
| `official.scene` | 背景、前景、在场立绘（舞台端） | 地点、氛围、在场角色与表情 | ID、别名、表情、场景、`move`/`cast`/`setMedia` |
| `official.music` | 音频与顶栏曲目切换（开启声音后） | *（无）* | 曲目列表/标签、模式、`play`/`auto`/`silence` |
| `official.relations` | 可见实体与 SVG 关系图/列表 | 最新消息中的可见关系 | 可见实体/关系、`set`/`remove` |
| `official.journal` | 核心记忆（按 `blocks` 或主题分组） | 最新消息中的核心记忆 | 分区、自由笔记、主题与 ID |
| `official.checks` | 掷骰、修正、增难原因、状态优劣势、结果与代价 | 规则/暴击、惩罚、活跃状态说明、结果与代价 | `attempt` 工具与检定类别 |
| `official.combat` / `combat-dnd` | 敌人、回合、AC、HP、状态、可用武器、待确认的裁定、休整 | 战果、遗留状态、倒地规则 | 预设敌人、`start`、`rest` |
| `official.watch` | 持续状态、到期时间、缺席地点 | 活跃状态（`watch/<id>`） | 活跃列表、`publish`（关闭 `agent`/`autoReview` 时含 `resolve`） |
| `official.actors` | 商人报价与校验后的领域动作 | 通过领域契约写回的变更 | *（在 `after@1` 中自主运行）* |

## 契约索引

在首个正式公开版本发布前，所有契约统一保持 `@1` 并原地演进：

| 分层 | 契约（`contracts/*.ts` 与内核内置） |
| --- | --- |
| **内核内置** | `kernel@1`（`goto`、`undo`、`change`、`additions`、`handoff`、`tools`、`useTool`）、`main@1`（`respond`、`takeOver`）、`view@1`（`show`）、`debug@1`（`record`）、`storage@1`（`append`、`head`、`read`、`list`、`rename`、`remove`、`restore`） |
| **回合与状态** | `adjudicate@1`、`after@1`、`review@1`、`facts@1`、`values@1`、`changes@1`、`activity@1`、`narration@1`、`opening@1`、`history@1`、`propose@1` |
| **玩法与世界** | `character@1`（含 `persona@1`）、`sheet@1`、`health@1`、`plot@1`、`time@1`、`items@1`、`lore@1`、`journal@1`、`relations@1`、`check@1`、`modifiers@1`、`combat@1`（含 `encounter@1`） |
| **舞台与媒体** | `scene@1`、`music@1`、`assets@1`、`speech@1`、`transcribe@1`、`image@1` |
| **代理与工具** | `agent@1`、`watch@1`（含 `signals@1`）、`model@1`、`decision@1`、`studio@1`、`world-author@1` |

`contracts/` 下的共享辅助模块（`narrator.ts`、`compaction.ts`）为上述契约提供公共实现，不新增独立契约名。

### 实现存储和剧情插件

- `storage@1/head({ game })` 从同一快照读取存档标识和步骤总数，返回 `{ generation, length }`。存档不存在时返回 `null`。`read` 返回 `{ generation, steps }`，无存档时返回 `{ generation: null, steps: [] }`。新建存档或执行原子恢复 `restore` 时，保存内核传入的 `generation`。之后每次 `append` 都要在同一次写入中核对标识和预期步数。缺少标识的旧档只与 `null` 匹配。导出步骤时不要包含该标识。
- 可选方法 `plot@1/facts(null)` 返回 `{ facts, arrivals }`。`facts` 用事实 ID 对应正文。若本步骤内换场触发了某条事实，在 `arrivals` 中用同一 ID 标明目的地。即使角色到达后才通过裁决或数值变化满足其余条件，也要标明目的地。不同角色可能分别见证的任务目标应各用独立的 ID。
