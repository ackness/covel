# 插件扩展点

有些事情内核自己不做，而是交给插件：往提示词里加一段话、压缩历史、给界面的某个位置填内容。内核为每件这样的事定一份带版本号的约定，叫**扩展点**。实现它的插件叫**提供者**。

世界数据的静态发现、接收者推导与缺失提示见[接收规则](./world-data.md#data-receivers)。接收声明不满足服务或 runtime 能力依赖。

本页说明怎样声明和注册一个提供者、内核怎样组合多个提供者，以及会话世界上下文和历史压缩这两个扩展点的输入输出。写提供者的插件作者需要它。

包与包之间需要请求结果或触发工作时，按[通信方式](./plugin-extensions.md#选择通信方式)选择服务或事件；`ctx.recursiveCall` 的[嵌套调用](./plugins.md#嵌套调用ctxrecursivecall)留在本包内。服务可以由函数 runtime、工具调用，标记为给模型用的服务还能被 agent 导入成工具，见[工具和 agent 怎样用服务](./plugin-extensions.md#工具和-agent-怎样用服务)。

要让另一个 agent 回答一段简报时，不需要扩展点：提供方是声明了 `schedule.subagentOnly` 和 `io.output.contract` 的 agent runtime，调用方用 `ctx.agents.run` 或 `delegate` 工具把它作为[子 agent](./plugins.md#子-agent) 运行。子 agent 在调用方的执行里运行，按契约可以找到其他包的提供方，交回输出；允许时可通过写服务暂存操作，随调用方一起提交。

独立的 agent 工作可以使用 [`delegate-batch`](./tools.md#delegate-batch) 有界并发。它复用子 agent 准入和隔离，不增加扩展点或调度器。

框架拥有 schema 不代表内核扩展点：[`turn-policy@1` 与 `character-actor@1`](./plugin-extensions.md#orchestration-contracts) 是可选的服务/runtime 契约，不享有故事依赖的扩展点豁免。

## 声明式消费者

[声明式插件](./plugin-installation.md#声明式插件)可以通过版本化契约导入读/写服务，但不能注册可执行服务或扩展提供者。静态提示段和 UI 由宿主读取。服务解析仍要求唯一、活动且独立获准的提供者；缺失、暂停和歧义保持原有语义，不猜第一个提供者。导入默认可选，不会使一个无关插件自动启用。写服务保持提供者身份与既有提交规则，调用方的免代码审批不能授权提供者的服务器代码。

## 声明与注册

分两步，和工具、Hook 一样：

1. 在根 `PLUGIN.md` 的 `contributes.extensions` 里声明 `{point, id}`。
2. 在 `entry` 模块（默认 `server/index.js`）里用相同的 `{point, id}` 调用 `covel.provideExtension()`。

加载器两边都核对：声明了没注册，或注册了没声明，插件都加载失败。

```yaml
contributes:
  extensions:
    - point: prompt.segment@1
      id: direction
```

```js
export default function (covel) {
  covel.provideExtension("prompt.segment@1", "direction", {
    handler: (_input, ctx) => [
      {
        id: "direction",
        content: `Locale: ${ctx.locale}`,
        position: "system",
        audience: "story",
        volatility: "stable",
      },
    ],
  });
}
```

上例只展示声明与注册的形状。真实的提示词内容和缓存规则见[提示词结构](./prompt-structure.md)和 [memory 插件的实现](../../plugins/memory/PLUGIN.md)。

只有在当前会话里已启用、并且拿到所需授权的提供者才会被调用。

## 组合模式

一个扩展点可能有多个提供者。内核按扩展点的模式决定怎么用它们：

| 模式       | 组合方式                                       | 当前例子                                                             |
| ---------- | ---------------------------------------------- | -------------------------------------------------------------------- |
| `single`   | 解析一个有效提供者，缺失时由调用点决定默认行为 | `session.world-context@1`、`history.compact@2`、`media.image-flow@1` |
| `collect`  | 收集各提供者通过校验的输出                     | `prompt.segment@1`、`channel.bridge@1`                               |
| `pipeline` | 按声明顺序传递上一个有效结果                   | `prompt.history-transform@1`、`ui.slot@1`                            |

每个扩展点在 `packages/shared/src/extension-points/` 里定义自己的输入、输出、模式、超时和失败策略。失败策略 `onError` 有两种：`skip`（跳过这个提供者，继续）和 `fail-turn`（整个回合失败）。

| 扩展点                       | 模式       | 超时     | `onError`   |
| ---------------------------- | ---------- | -------- | ----------- |
| `prompt.segment@1`           | `collect`  | 500 毫秒 | `skip`      |
| `prompt.history-transform@1` | `pipeline` | 500 毫秒 | `skip`      |
| `ui.slot@1`                  | `pipeline` | 500 毫秒 | `skip`      |
| `media.image-flow@1`         | `single`   | 500 毫秒 | `skip`      |
| `session.world-context@1`    | `single`   | 500 毫秒 | `fail-turn` |
| `history.compact@2`          | `single`   | 60 秒    | `skip`      |

## 依赖一个扩展点

根 `requires` 可以写扩展点或 UI 槽位。这表示“会话里要有人实现它”。规则如下：

- 解析器从 `contributes.extensions[].point` 和 `ui.slot@1` 的 `slot` 认出提供者。
- 非空的 `contributes.prompt` 算作实现了 `prompt.segment@1`（由宿主代为实现）。
- 只在根 `provides` 里写一个内核契约的名字，不能满足别人的依赖。
- 客户端预选和服务端激活用同一套规则。没有授权或被明确排除的提供者不会被自动加入。
- `conflicts` 不能引用内核扩展点或具体槽位。作者校验和直接调用会话解析器都返回 `invalid-conflict`。
- 每局只有一个提供者的框架契约（`narrative-engine@2`）像 `single` 扩展点一样自带互斥（`single-provider-conflict`）；写在 `conflicts` 里会被忽略。
- `single` 的互斥由模式本身保证；`collect` / `pipeline` 允许多个实现并存。

## handler 能拿到什么

提供者的 handler 收到两个参数：扩展点规定的输入，以及上下文 `ctx`。

- `ctx.pluginData` 只读，只能读提供者自己的数据。它读不到 `_hidden.*` 隐藏世界数据，因为扩展点的输出会进入提示词或客户端。它没有 `set` 和 `update`：扩展点 handler 不写数据。写入属于 runtime，函数 runtime 用 `ctx.pluginData.set` 或操作式的 `ctx.pluginData.update`，在执行结束时随 proposal 一起提交（见[本地代码 · 改数据](../plugins/local-code.md#改数据)和[事务 · 操作式写入](./transactions.md#操作式写入plugindataupdate)）。
- `ctx.world` 是会话的 World Model 视图：`characters`、`characterSchema`、`dimensions`，以及会话的座位 `seats`。每个调用点都给出这一局的视图，回合外的调用（图片流程、历史压缩、界面槽位）也一样，读到的是已提交的状态。
- `ctx.getOwnSettings()` 返回提供者自己的设置，已冻结；提供者调用的服务读自己的设置时也一样。回合、恢复和提交传入它们解析好的设置，含玩家的值。其他回合外的调用（界面槽位、会话视图、单独的图片流程请求）读包级 `userSettings` 的默认值加上这个世界的预设，因为这些请求不带玩家设置。
- 要找玩家此刻扮演的角色，用 SDK 的 `actingCharacterOf([], ctx.world.characters, ctx.world.seats)`，不要用 `find(type === "player")`：一局可以有多个 `type: player` 的角色。扩展提供者没有行动，传 `[]`，返回主座位的当前角色。完整规则见[座位](./world-model.md#座位)。
- 不能通过这里读其他插件的私有 namespace。
- 提供者的 `ctx.utils` 和它的 `covel.http` 一样，只能访问它自己包的 `permissions.http` 列出的源（见[插件参考](./plugins.md#runtime-分组字段)）。

服务与扩展上下文共用 `sessionId`、`locale`、提供者自己的 `messages`、只读 `pluginData`、`world` 和 `getOwnSettings()`；服务的执行内可见规则见[服务上下文](./plugin-extensions.md#服务能拿到什么不能拿到什么)，扩展仍读取自己的执行快照。

`ctx.pluginData` 的读取方法在四个地方形状相同：函数 runtime 的 handler、runtime 的 guard、扩展点的 handler、服务的 handler。代码可以在它们之间直接搬用。

| 方法                  | 返回                                                                                |
| --------------------- | ----------------------------------------------------------------------------------- |
| `get(namespace, key)` | 存储的值本身；不存在时返回 `null`。                                                 |
| `list(namespace)`     | `{ key, value, createdAt, updatedAt }` 数组，按创建顺序排列，不带存储用的标识字段。 |

扩展点的 handler 只有这两个读取方法，没有 `set` / `delete`。

输入和每一份输出都按扩展点的 schema 校验。超时和异常按该扩展点的 `onError` 处理。

> [!TIP]
> 扩展点不是插件之间互相调用的途径。要向另一个插件发请求并拿回结果，用公开的服务契约。要读同一回合里上游 runtime 的结果，用 runtime 的 `io.inputs`。怎么选、各自的事务边界，见[插件扩展边界与通信](./plugin-extensions.md#选择通信方式)。

`prompt.segment@1` 的提供者只拿到 `{ turnId, playerMessage }`，看不到本回合其他 runtime 的结果：扩展上下文在执行创建时冻结。要把本回合算出的内容（检定结果、刚触发的事件、此刻的时间）交给故事，在 `pre-turn` runtime 上声明 `io.storyContext`，叙事读内核输入 [`story-context@1`](./plugins.md#story-context)。声明式包也能这样做。

## 提示词片段 `prompt.segment@1` 的两个字段

### `volatility`

`volatility` 只在 `prompt.segment@1` 里有效，取值 `stable` / `session` / `turn`。它告诉内核这段内容多久变一次，内核据此安排提示词缓存的边界。其他扩展点不读这个字段；UI 槽位、历史变换、压缩的缓存策略由它们各自的实现决定。

它目前只对两类片段生效：

| 片段                                                    | `volatility` 的效果                                                                                                                                                  |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `position: "system"`                                    | `stable` / `session` 进入系统提示词的稳定区。`turn` 进入历史之后的[回合上下文](./prompt-structure.md#回合上下文)（仍是 system 角色）。这样系统提示词每个回合都不变。 |
| `position: "pre-history"` 且 `role` 为 `system`         | 都留在系统提示词里，`turn` 的排在最后一个缓存边界之后。                                                                                                              |
| `pre-history` 的非 system 消息、`post-history`、`depth` | 忽略此字段。缓存行为由消息历史整体的 cache_control 布局决定。                                                                                                        |

### `order`

同一个 `volatility` 层级内，片段先按 `priority` 排列，顺序为 `high`、`normal`、`low`，默认 `normal`。优先级相同时按 `order` 升序排列，默认 0。

多个插件用了相同的 `order` 时，顺序由 `providerPluginId`（字典序）决定，再看 `id`。这个顺序是确定的，但它只是实现细节，不是承诺：插件改名会悄悄改变它在同层里的位置。需要明确先后的插件应该设不同的 `order`。

### 四阶段提示词治理与 `when` 条件

静态段（`contributes.prompt`）和动态 `prompt.segment@1` 都支持按跨插件事实库键（`<domain>.<key>`）求值的 `when` 条件、显式优先级与 token 预算上限（默认段预算 2000）。框架核心块（`framework.preamble`、`world.lore`、`plugin.instructions`、`player.message`、`history`）受保护，不能被插件关闭；可抑制块（`world.info.before`、`world.info.after`、`session.events`、`operation.notices`）受治理流程管控，避免提示词失控膨胀。

## 其他扩展点在哪里讲

- `ui.slot@1`：提供者还要声明 `slot`，可选 `order` / `watch` / `preview`。服务端负责投影、校验和缓存，前端使用通用槽位，不读插件的 namespace。见 [UI 槽位](./ui-panels.md#kernel-ui-slots)。
- 舞台的三个数据槽位是 `stage.backdrop@1`、`stage.cast@1`、`stage.choices@1`；对白名牌来自故事段落，不是槽位。handler 返回所选槽位的值，或 `null`；不需要改动时返回 `previous`。字段、必填项、枚举和上限见[舞台槽位值](./ui-panels.md#舞台槽位值)。每份输出按所选槽位校验；非法输出只跳过该提供者，保留前一个有效值。 `stage.cast@1` 可通过 `exitTransition` 选择从名单差异推断的退场；省略时关闭，与已送达的显式退场独立。见[舞台名单](./ui-panels.md#stagecast1)，无需新的扩展点或持久缓存。
- 想让插件的状态出现在玩家的状态条或场景 HUD 上，提供 `session.summary@1`。见[状态摘要](./ui-panels.md#session-summary)。
- 想让会话有背景音乐，提供 `stage.music@1`。见[背景音乐](./ui-panels.md#stage-music)。
- `channel.bridge@1`：实例插件用 `covel.dispatchChannelBridge(input)` 分发 `inboundMessage`、`beforeRender` 和 `outboundEvent` 三种阶段。调用方和提供者都需要 `channel.bridge` 权限。宿主收集提供者通过校验的结果，每个处理器限时 5 秒，失败的结果跳过。
- 世界上下文、历史变换与压缩挂在流程的哪个位置，见[插件契约](./plugins.md#提示词与记忆扩展)。

## 会话世界上下文

`session.world-context@1` 向 runtime 和客户端提供会话当前的世界状态。它是 `single` 模式：只用一个提供者，不合并多个插件的状态。

输出的字段都是可选的。还没有初始化任何内容时可以返回 `{}`，空的 map 或 entries 也合法。

| 字段                        | 形状                                  | 说明                                                                 |
| --------------------------- | ------------------------------------- | -------------------------------------------------------------------- |
| `schema`                    | `Record<string, unknown>`             | 会话角色 schema                                                      |
| `entries`                   | `Record<string, unknown>`             | 其他世界上下文条目，不作为维度当前值副本                             |
| `dimensions`                | `DimensionSnapshot`                   | `{id: {name, description?, schema, value, version}}`，不含初值或规则 |
| `dimensionRecovery`         | `{editorRuntimeId, trackerRuntimeId}` | 已注册的同属主恢复 runtime 全名，由 host 校验                        |
| `dimensionProviderPluginId` | string                                | host 按实际提供者注入，不采纳插件自报的属主身份                      |

注意世界包里的维度**声明**和这里的会话**快照**是两种形状。

维度的规则：

- 世界声明了维度时，会话里必须有且只有一个启用的 `world.dimensions@1` 提供者。这个契约定义公开快照的形状，也用来找到提供者。
- 真正的输出由一个只读的 pre-turn runtime 发布。它不是让各个插件把私有 namespace 拼成一条状态总线。
- 内置提供者 `world-init` 的 `dimension-context` 只读已提交的 `_dimensions`。`session.world-context@1` 把同样形状的快照交给 runtime 和客户端。
- 提供者被移除，或权威读取失败时，不会退回去用作者写的初值。

读取和恢复：

- 公开读取在一次执行内是冻结的。post-turn 的更新提交之后，下一次执行重新发布新版本。
- 两个恢复入口分别指向手动的 editor 和 tracker。玩家重试时直接触发 tracker，并带上 `retryFromTurnId`；不是由 editor 再去调用 tracker。

参见[动态维度快照](./world-model.md#动态维度快照)与[编辑及恢复 API](./api.md#维度编辑与待结算恢复)。

## 历史压缩 `history.compact@2`

对话变长之后，内核请这个扩展点的提供者把较早的消息写成摘要。

### 输入

| 字段                | 含义                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `messages`          | 待压缩的消息                                                                             |
| `existingSummaries` | 已有的摘要段                                                                             |
| `locale`            | 会话语言                                                                                 |
| `estimatedTokens`   | 估算的 token 数                                                                          |
| `contextWindow`     | story 和 fast 两个模型各自扣掉回答预留之后，较小的那个容量。用来算触发阈值和摘要总预算。 |
| `inputWindow`       | fast 模型自己的输入容量。摘要请求必须装得进这个容量。                                    |
| `summaryBudget`     | `{maxTokens, maxSegmentTokens, maxSegments}`                                             |

### 输出

输出是 `null`，或者：

```text
{
  summaries: [{ messageIds, replacesSummaryIds, content, focusSections, truncated? }],
  deferred?: { reason }
}
```

- 每一段必须覆盖下面两者之一：一段连续的、还没压缩的消息前缀；或最旧的一段连续摘要。
- 宿主校验引用、顺序和预算，然后在一个事务里只替换被列出的摘要和对应消息的标记。
- 默认提供者保持分段稳定，只有超出总预算或超过八段时才合并最旧的连续段。单段预算随源文本量和窗口增长。具体预算见[提示词结构](./prompt-structure.md)。

### 新摘要写好了，但合并旧摘要失败

提供者不丢掉新摘要。它只返回新摘要，并带上 `deferred: {reason}`，把合并留给之后的回合。

- 宿主照常保存，并把 `reason` 按一次失败记录（`context.compaction.failed`，计入连续失败次数）。
- 这种情况下摘要总量可以暂时超出预算，上限是预算的两倍（段数和 token 都是）。超过两倍时结果被拒绝。

### 压缩失败时怎么报告

`null` 只表示“没有可压缩的内容”。

提供者没能完成一次压缩时（模型报错或超时、摘要为空、合并失败、输入装不进窗口），必须**抛出带原因的错误**，不要返回 `null`。之后发生的事：

- 宿主按 `onError: "skip"` 跳过该提供者，把原因随回合 trace 记为 `context.compaction.failed`，在 `/debug` 里能看到。
- 每个超过阈值的回合都会重试一次。
- 同一会话连续失败 3 次后，玩家会在执行时间线里看到一条已失败的任务，说明故事记忆无法压缩，以及可以做什么。之后每再失败 3 次重复一次。
- 一次成功的压缩，或一次没有失败的运行，会把计数清零。
- 计数只存在服务进程里，重启后重新累计。

## 契约版本与兼容性

契约 ID 里的 `@N` 是版本号，例如 `prompt.segment@1`。每个扩展点只有一个当前版本。内核不做版本协商，旧版本没有兼容期。

- 不兼容的修改用新的契约 ID（`@2`、`@3`）发布。内核和全部内置提供者在同一次变更里一起升级，旧版本随即失效。
- `pnpm validate:plugin` 始终按当前内核的契约校验插件。

仓库之外的插件需要跟着主仓的契约升级。CHANGELOG 会标出不兼容的变更和迁移说明。

## 公开 SDK 里的辅助函数

插件代码只依赖 SDK（`@covel/plugin-handlers-utils`），不需要为下面这些东西引入宿主的内部包。宿主自己也用同一份实现。

| 需要                                | 从哪里拿                                                                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 估算 token 数                       | `estimateTokens`                                                                                                                                                  |
| 内置工具的名字表                    | `FRAMEWORK_TOOL_NAMES`                                                                                                                                            |
| 解析多语言文本                      | `resolveI18nText` / `resolveI18nDeep`，以及 locale registry                                                                                                       |
| 表单工具、角色字段校验              | SDK 根入口                                                                                                                                                        |
| `world.dimensions@1` 提供者用的类型 | `@covel/plugin-handlers-utils/dimensions` 的 schema 与 materializer                                                                                               |
| 条件路径读取与叶子比较              | `@covel/plugin-handlers-utils/conditions`，见下文                                                                                                                 |
| 骰式、掷骰与判定系统                | `@covel/plugin-handlers-utils/dice`，见下文                                                                                                                       |
| 加载插件自己的提示词模板（Node）    | `@covel/plugin-handlers-utils/prompts` 的 `createPromptLoader(root)`，只读 English 的 `<name>.md` 和简体中文的 `<name>.zh.md`。这个子入口不进入浏览器用的根模块。 |

Hook 的返回规则见 [Hooks](./hooks.md#how-an-event-runs)：不返回值表示继续；可以拦截的事件上 handler 出故障算作拒绝；其他事件上出故障的 handler 被跳过，之前成功的改写保留。

<a id="condition-helpers"></a>

### 条件辅助函数

从 `@covel/plugin-handlers-utils/conditions` 导入下列纯函数和常量。宿主为内置与安装的社区插件提供同一子入口；无需把 SDK 打包进插件。

| 导出                                           | 用途                                                                                                                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONDITION_OPERATORS` / `ConditionOperator`    | 运算符元组及其联合类型：`equals`、`notEquals`、`in`、`gte`、`gt`、`lte`、`lt`、`exists`                                                                              |
| `NUMERIC_CONDITION_OPERATORS`                  | 数字比较运算符列表：`gte`、`gt`、`lte`、`lt`                                                                                                                         |
| `readConditionPath(value, path?)`              | 读取字符串点路径或只读的 `(string \| number)[]` 路径；省略或空路径返回原值，缺失或途经非对象时返回 `undefined`，数组段按数字索引读取                                 |
| `compareCondition(operator, actual, expected)` | `equals`、`notEquals`、`in` 复用 `/dimensions` 的 JSON 相等规则；数字比较要求 actual 是数字，expected 由调用方校验并保留 JavaScript 边界转换；未知运算符返回 `false` |
| `conditionOperatorOf(leaf)`                    | 仅有一个自有运算符字段时返回它；零个或多个返回 `null`，即使字段值为 `undefined` 也计数                                                                               |

`exists` 把 `null` 与 `undefined` 视为不存在；只有 `expected === false` 时检查不存在，其余期望均检查存在。SDK 不读取游戏状态，也不规定叶子类型或 `all` / `any` / `not` 等组合树结构，这些由插件自己实现。

```js
import {
  compareCondition,
  conditionOperatorOf,
  readConditionPath,
} from "@covel/plugin-handlers-utils/conditions";

const leaf = { path: ["items", 0, "count"], gte: 2 };
const operator = conditionOperatorOf(leaf);
const met =
  operator !== null &&
  compareCondition(
    operator,
    readConditionPath({ items: [{ count: 3 }] }, leaf.path),
    leaf[operator],
  ); // true
```

<a id="dice-helpers"></a>

### 骰子与判定系统

从 `@covel/plugin-handlers-utils/dice` 导入。函数都是纯函数，自己不取随机数：掷骰时传入 `ctx.random.int`。这样预先掷骰的 runtime、核对回执的 hook 和落库的 runtime 用同一份骰子得到同一个结果。

| 导出                                                          | 用途                                                                                                        |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `parseDice(notation)` / `formatDice(spec)`                    | 读写 `NdM`、`kh` / `kl` 和加值，如 `2d20kh1`、`3d6+2`；1 到 100 颗、2 到 1000 面                            |
| `rollDice(spec, int)`                                         | 掷一次，返回每颗骰、保留的骰和合计                                                                          |
| `readCheckSystem(raw)` / `DEFAULT_CHECK_SYSTEM`               | 读取世界的[判定系统](./world-data.md#check-system)，读不懂时返回给作者看的错误；没有数据时是默认的 d20 规则 |
| `attributeRating(system, value, declared?)`                   | 把属性值换成评级（`range`、`score`、`value`），并限制在系统的范围内                                         |
| `rollCheck(system, int)` / `isCheckDice(system, value)`       | 预掷一次判定要用的骰子（系统有优势时掷两组）；检查存下来的骰子形状                                          |
| `resolveSystemCheck(system, dice, rating, difficulty, edge?)` | 结算：结果、用到的骰子、得分、目标值和一段说明文字                                                          |
| `outcomeRuns(system, dice, difficulty, edge?)`                | 一次预掷的判定在每个评级下是什么结果，按连续区间给出，用来生成给叙事看的结果表                              |

结果是 `critical-failure`、`failure`、`partial-success`、`success`、`critical-success` 之一，系统没开的那几种不会出现。

## 角色编排示例

`turn-policy@1` 和 `character-actor@1` 是可选的服务/runtime 契约，不是内核扩展点。内置对话叙事的只读规划器与故事 agent 通过[普通通信接口](./plugin-extensions.md#orchestration-contracts)组合它们。

## 呈现状态与界面槽位

呈现函数不是新的扩展点。它用受限输入更新自己的展示数据；`ui.slot@1` 提供方按原有接口消费这些数据。缺少素材或呈现无产出只降级对应位置。槽位本身的普通上下文不被扩展，见[呈现 runtime](./plugins.md#presentation-runtimes)。

## 静态主题不是扩展提供者

主题通过 `contributes.ui.theme` 声明，由宿主校验文件后发现；不需要 `provideExtension`、`ui.slot@1` 或服务注册，也不增加版本化扩展点。见[插件主题](./theme-packages.md#插件提供的受限主题)。
