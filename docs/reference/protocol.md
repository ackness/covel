# SSE 协议

这一页讲客户端和 Covel 服务端之间怎样通讯：客户端发什么请求，服务端推什么事件，每个事件带什么数据，断线之后怎样恢复。

它适合三类读者：写自己的客户端的人、把 Covel 运行时嵌进自己宿主的人，以及改内置网页端或服务端的人。只写插件一般用不到这一页；插件能发的事件见[工具参考](./tools.md)，HTTP 接口的完整说明见 [api.md](./api.md)。

类型定义在 `packages/shared/src/types/protocol.ts`。

## 声明式授权语义

插件摘要必须提供宿主推导的 `executionMode`。新鲜的 `declarative` 状态使创建、启用和 runtime 调用免去代码与 runtime 提示，但不产生授权记录；`serverCodeApproved` 仍只报告真实授权，`approvalRequired` 不再把这些包列为待批准。`code` 和 `unknown` 恢复普通路径。过期审批返回 `409 approval_obsolete`，浏览器把这个响应视为请求已消费，不保存授权；允许操作的调用方保留会话导航检查，再按当前策略重试原始启用或运行。字段定义见[API 状态](./api.md#声明式插件的-api-状态)。

没有新增 SSE 事件或 RPC 通配授权。逐操作、工具、服务提供者和内容绑定的沙箱会话读取授权独立。模型用量提示是启用前的信息，不是 runtime 授权或费用确认。

## 架构总览

所有通讯分成三类：

| 类别            | 方向            | 形式                                                             |
| --------------- | --------------- | ---------------------------------------------------------------- |
| 命令（Command） | 客户端 → 服务端 | `POST` 等请求，会改变状态。回答是 JSON（马上返回）或 SSE（流式） |
| 事件（Event）   | 服务端 → 客户端 | 两条独立的 SSE 流，见下表                                        |
| 查询（Query）   | 客户端 → 服务端 | `GET` 请求，只读，普通的 REST JSON 回答                          |

SSE 是服务端在一条 HTTP 连接上持续推送文本的方式。Covel 有两条 SSE 流，它们的格式不一样：

|            | 主通道 `POST /api/actions`                                    | 辅助通道 `GET /api/events/stream`                                                                        |
| ---------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 用途       | 一次玩家动作（一个回合）期间的事件                            | 回合之外的持续订阅：后台任务、别处的改动                                                                 |
| 帧的样子   | 只有 `data:` 行，**没有 `event:` 头**                         | 命名事件：`event: <type>\ndata: ...`                                                                     |
| 外层结构   | `SseEnvelope`（`requestId` / `traceId` / `flowId` / `seq` …） | `ProtocolEvent`（`id` / `source` …）                                                                     |
| 客户端读法 | `fetch` + `ReadableStream`，逐行读 `data:`                    | `fetch` 读流，按 `event:` 头分发                                                                         |
| 其他       | 流随动作结束而结束                                            | 按 topic 订阅；连接时发 `system.connected`，每 30 秒发 `system.heartbeat`；带 `lastEventId` 重连可以补发 |

> [!WARNING]
> `/api/actions` 的帧没有 `event:` 头。所以 `EventSource.addEventListener('narrative.completed', …)` 这种按事件名订阅的写法，在这条流上**永远不会**触发。读回合内的事件，请用 `apps/web/src/services/api/actions.ts` 的 `sendAction`（它用 ReadableStream 解析），或者自己用 `fetch()` 读 `data:` 行。按事件名订阅只对 `/api/events/stream` 有效。

## 宿主执行与提交边界

这一节写给把 `@covel/runtime` 嵌进自己服务的人。核心只有一句：**执行成功不等于提交成功**。一次执行先算出结果，再由宿主把结果写进存储；只有写成功了，才算数。

### 执行和提交是两步

`@covel/runtime.executeTurn` 和 `resumeSuspendedRuntime` 返回 `{ result, commit }`：

- `result` 是可以用来回答客户端的执行结果。
- `commit` 是留在宿主手里的完整提交计划。它包含顶层和递归的结果、待提交的命令、对话 journal、暂停记录、Hook 设置的快照、回合计数的责任，以及执行时加载的输出 schema。

宿主调用 `commitExecution({ execution, store, completion, ...services })` 完成提交。宿主不用自己收集这些字段，提交时也不会重新加载插件。公开的执行入口要求 `deps.store`。

宿主在 `extraInTx` 中使用 `CommitIsolation.deferredFollowers` 和 `deferredRuntimeJobs` 入队。内核已经按实际生产者筛掉不能继续的工作，也更新了延后作业的输入。恢复执行走同一条规则，宿主不用自己配对来源。没有计划安排延后作业时，`deferredRuntimeJobs` 省略；计划过但全部被筛掉时，它是空数组。

```ts
const execution = await executeTurn(input, runtimes, deps);
const outcome = await commitExecution({
  store: deps.store,
  execution,
  completion: {
    kind: "turn",
    turnId: execution.result.turnId,
    durationMs: execution.result.durationMs,
  },
  // This host has no job queue; see the host responsibilities below.
  enqueueReleasedJobsInTx: refuseReleasedJobs,
});
// Respond only after interpreting the durable commit outcome.
return { result: execution.result, committed: outcome.status === "committed" };
```

> [!IMPORTANT]
> 只把 `result` 发给客户端。不能把 `commit` 发出去，也不能接受客户端提交的 `commit`。两者都不带收尾函数。

### 宿主负责的事

- 鉴权、会话锁、请求取消，以及执行和恢复的 claim，仍然由宿主负责。上面的调用要遵守宿主自己的锁策略。
- 玩家这一回合的身份通过 `input.logicalTurnId` 明确传入。
- 有暂停记录时，回合计数推迟。同一个逻辑回合的最后一次成功恢复，通过 ledger 计数一次。失败的恢复不能确认 continuation。
- 后台执行在提交锁里重新检查启用的插件集合，并通过 `commitExecution.activePluginIds` 缩小 Hook 的范围。这个参数只能过滤执行时已经记下的插件，不能加入后来才启用的插件。设置仍然用执行时的快照。
- 暂停的回合会扣下它的后台作业。一次提交可能结束另一个暂停的回合：新的暂停替换了同一个 runtime 较早的一条，或者某个 continuation 所在的运行在提交时被丢弃。这时那个回合扣下的作业要在同一个事务里排队。宿主必须传 `commitExecution.enqueueReleasedJobsInTx` 来排队。没有作业队列的宿主传 `@covel/runtime` 导出的 `refuseReleasedJobs`，这样的提交会回滚，作业不会丢。

### 什么时候不提交

- 提交计划里保留了 TurnStart Hook 的否决原因，以及执行期间看到的取消状态。
- 这样的执行，`commitExecution` 返回失败：在域事务之前停下，不允许宿主的 `extraInTx` 写入，也不产生成功的完成事件或快照。之前已经保存的客户端输入保留。
- 没有提交的执行结束时，客户端撤下这次执行生成的 assistant 内容，保留玩家的输入。
- 本地输入回显按动作的 `requestId` 认领 `turnId`。被拒绝的输入不会归到后续动作；回显在权威消息替换之前不参与历史分页游标。
- 声明了 `output.recordAs` 的成功结果，必须有执行时记下的输出 schema。缺少依赖会让整次提交回滚，不会悄悄跳过导出。已加载的 schema 对单次导出值的校验、媒体的整理和修订冲突的处理，仍然遵循[事务契约](./transactions.md)。

### 挂起和恢复

- function runtime 挂起时，continuation 保存还没提交的命令、输入和导出的绑定，以及 activation。
- 恢复时使用这些冻结的快照。还没提交的命令仍然可以被这次运行读到，并在恢复成功时一起原子提交。
- 恢复失败会丢弃这些域写入。
- continuation 不保存 `ctx.recursiveCall` 子调用的结果：调用过它的 handler 不能挂起，嵌套运行自己也不能挂起，见[嵌套调用](./plugins.md#嵌套调用ctxrecursivecall)。
- agent runtime 挂起时，continuation 保存已用普通步数、当前步数上限、各类纠正的用量和上限、拒绝次数、激活的延迟工具、准入时的输出 schema 和必需工作规则，以及提示词片段。执行器持有的业务工具结果单独保存，用来恢复必需工作证据和 effects。恢复不会提高已保存的步数或纠正上限，也不重新组装上下文；普通回复、被拒绝的候选和公开工具记录都不能证明输出已接受。
- continuation 还记下挂起时历史里的玩家回合数和插件版本。恢复时任一项变了，挂起项就被作废，不再运行，见[过时的挂起项](./api.md#过时的挂起项)。
- 恢复的运行可以再次挂起。新挂起项接着同一次执行，原执行的身份、逻辑回合和扣下的后台作业都转给它，见[再次挂起](./api.md#再次挂起)。
- 恢复的运行照常发出 `runtime.started`，带 `resumed: true`。`PreRuntime` 和 `PostContextAssembly` 不再触发；`PostRuntime` 在挂起时不触发，到真正结束时触发一次，见 [Hook](./hooks.md#postruntime)。

> [!WARNING]
> 此格式变更要求重建活跃的开发期 agent continuation，以及包含它们的快照和 checkpoint。已提交的故事历史保持有效。旧的完成工具输出和插话正文不再单独保存，也不做格式迁移。

### 工具产生的命令

工具作者返回的 `PluginToolResult` 见[工具结果协议](./tools.md)。内核解包之后，把命令放进 `RuntimeResult.pendingProposals`，业务内容留在 `output`。命令不会出现在公开的执行结果里，也不会出现在保存下来的 turn history 里。

`executeTurn` 的返回值是上面的 `{ result, commit }`，不是 `TurnResult`。`collectExecutionJournal` / `collectExecutionSuspensions` 不是公开 API。

### 并发时的几条规则

- 会话创建冻结本世界的准备计划；其他世界和无关插件的变化不会使它过期。过期拒绝的诊断字段见 [API](./api.md)，比较范围见[世界数据接收规则](./world-data.md#data-receivers)。
- 执行期间提交表单时，先检查互斥，再去取得流的所有权。所以它抢不走正在进行的 action 流。
- 叙事结束之后才到的插话不会被接收，因为模型已经没有机会读它。插话保存下来的记录和实时消息使用同一个身份。
- 生成、修订、翻译这些 SSE 操作有“同一时间只跑一个”的标记。这个标记一直保持到流的回调完成，包括清理阶段。
- 后台作业等待会话锁时，超时之后可以继续等，并且响应取消。普通的交互请求仍然在锁超时后返回“忙碌”。

## 一、事件类型（CovelEvent）

所有服务端发给客户端的事件，都是 `packages/shared/src/types/protocol.ts` 里**同一个联合类型** `CovelEvent` 的成员，形状是 `{ type; payload }`。事件名、转发白名单和前端的穷尽检查都以它为准。事件名的类型是 `CovelEventType`。

新增一个 SSE 事件要改两处：

1. 在 `CovelEvent` 里加一个成员。
2. 在 `COVEL_EVENT_META` 里加一条元数据。

两处由 `satisfies Record<CovelEventType, CovelEventMeta>` 互相约束，漏改任何一处都会编译失败。

网页端的事件路由表 `SSE_EVENT_ROUTES`（`apps/web/src/stores/session-store/sse-event-routes.ts`）同样按 `CovelEventType` 穷尽：新事件必须在表里登记处理函数，或明确标成 `"ignored"`，否则网页端编译失败。

下面各表列出稳定的事件类型。两条流用的是同一组 `type` 字符串：

- `/api/events/stream` 总是用命名事件帧发送（`event: <type>\ndata: ...`）。
- `/api/actions` 把它放在 `SseEnvelope.type` 里，包在只有 `data:` 的帧中。

`/api/actions` 还会转发一些运行时内部事件和 trace 事件（见本章末尾的“转发的运行时内部事件”）。它们也在 `CovelEvent` 里，是否转发由 `COVEL_EVENT_META[type].forwardToActionStream` 决定。

表里的“S→C”表示服务端发给客户端。

### 叙事事件

| 事件类型              | 方向 | 描述             | 负载                                                                                |
| --------------------- | ---- | ---------------- | ----------------------------------------------------------------------------------- |
| `narrative.completed` | S→C  | 完整的已提交叙事 | `{ content, kind, messageId, runtimeId, pluginId, segments?, unresolvedSpeakers? }` |

- `narrative.completed` 和 `runtime.started` 带 `kind`，客户端直接读取。
- 故事只有持久提交后才成为消息。提交工具接受值和 `runtime.completed` 只说明计算结束，不写入故事。回滚、拒答和取消都不产生消息；提交前玩家看到的只是草稿（见下一节）。
- action、准备/开场、恢复和状态订阅使用同一提交边界。恢复 HTTP 响应返回已提交事件，断线恢复读取已保存消息。子 agent 的输出只交给父方，经过组合与提交后才成为玩家故事。
- 等待期间使用 runtime/step/tool/job 事件显示进度。`step.completed.notes` 的 `output-rejected` 只带安全类别和整数尝试次数，不带审查文字或参数，也不表示百分比。
- 没有 `narrative.delta`，也没有宿主 `onDelta` 回调。提交前的故事只以草稿事件出现。
- 故事里有说话人或在场名字没能解析成角色（没有匹配，或匹配到多个）时，`narrative.completed` 带 `unresolvedSpeakers`：这些名字按首次出现的顺序排列，没有时省略。
- 故事的 `narrative.completed` 带 `segments`：提交时解析过说话人的段落，形状和 `/messages` 的 `segments` 相同（见 [api.md](./api.md#get-apisessionsidmessages)）。客户端用它给刚看完的这一回合显示名牌和说话人，不必再读消息；其他 `kind` 的事件没有这个字段。

### 草稿事件

故事 runtime 写 `submit-output` 时，服务端把已经写出的部分作为草稿发给玩家。草稿只走 `/api/actions` 的流，不进 trace、不存库、不经过状态订阅；断线后只能看到提交后的故事。

| 事件类型           | 方向 | 描述                       | 负载                                                              |
| ------------------ | ---- | -------------------------- | ----------------------------------------------------------------- |
| `output.draft`     | S→C  | 到目前为止写出的草稿       | `{ turnId, runtimeId, pluginId, draftId, mode, units, partial? }` |
| `output.retracted` | S→C  | 这份草稿作废               | `{ turnId, runtimeId, pluginId, draftId, reason }`                |
| `output.accepted`  | S→C  | 提交工具接受了它，等待提交 | `{ turnId, runtimeId, pluginId, draftId, units }`                 |

- 每个事件都带完整的草稿，不是增量：客户端用新的替换旧的，漏掉中间几个也不影响结果。服务端发不出去时只保留同一 `draftId` 的最新一份。
- `units` 是写完的段落：`{ text, meta? }`。故事输出有 `segments` 时，每段是一个单元，`meta` 带 `kind` 和 `speaker`；否则整段 `narrativeOutput` 是一个单元。`mode: "text"` 时 `partial` 是正在写的那一段。
- `draftId` 区分一次模型请求里的一次尝试。重试、换服务商或提交被拒绝时，先发 `output.retracted`（`reason: "revising"`），再开始新的草稿；runtime 失败或挂起时 `reason` 为 `"stopped"`。
- `output.accepted` 不是提交。`narrative.completed` 到达时它变成消息；执行结束而没有提交时，客户端丢掉所有草稿。
- 只有故事 runtime（`io.visibility: story`）且输出由模型写出时才有草稿；`io.concealed`、`io.output.from` 和 function runtime 没有。作者用 `io.output.live` 选择粒度，玩家的“生成中显示故事”只能更保守，见 [plugins.md](./plugins.md)。

### 交互事件

| 事件类型                | 方向 | 描述                           | 负载                                                       |
| ----------------------- | ---- | ------------------------------ | ---------------------------------------------------------- |
| `interaction.requested` | S→C  | 请求玩家输入（表单/选择/确认） | `{ block: { id, type, data, meta }, runtimeId, pluginId }` |

### 状态事件

| 事件类型                 | 方向 | 描述                   | 负载                                               |
| ------------------------ | ---- | ---------------------- | -------------------------------------------------- |
| `event.emitted`          | S→C  | 已提交的游戏业务事件   | `{ topic?, type?, eventType?, data?, pluginId? }`  |
| `domain-event.previewed` | S→C  | 已校验业务事件即时预览 | `{ runtimeId, pluginId, toolCallId, topic, data }` |

`domain-event.previewed` 是“预览”，不是“已保存”：

- 它在 `emit-event` 工具完成 schema 校验、产出 `emittedEvents` 之后马上发出，早于回合的事件链和最终的事务提交。
- 它只能用来驱动可以撤销的显示效果。它不代表业务状态已经保存，也不满足 runtime 的 binding 和 gate。
- 网页端不直接保存或读取这个事件。服务端将它投影为 `ui.slot.preview`；网页端通过 UI slot 事件显示和清除预览。

这样舞台动画可以在叙事还在生成时就有反应，同时整个回合的事务仍然是原子的。

### 执行生命周期事件

| 事件类型                | 方向 | 描述                                                                                  | 负载                                                                                                                    |
| ----------------------- | ---- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `execution.started`     | S→C  | 回合执行开始                                                                          | `{ runtimeCount }`                                                                                                      |
| `interaction.submitted` | S→C  | `submit_actions` 里的交互回答已落库、后续回合已开始；先于该回合的 `execution.started` | `{ interactionTurnId, results: [{ submissionId, interactionId, values, filledNarrative }], message?: { id, content } }` |
| `runtime.started`       | S→C  | 单个 runtime 开始                                                                     | `{ runtimeId, pluginId, kind, turnId, runId, label, stage?, resumed?, resumeSourceRunId? }`                             |
| `runtime.deferred`      | S→C  | staged runtime 已随原始回合提交并转入后台                                             | `{ runtimeId, pluginId, jobId, sourceTurnId }`                                                                          |
| `runtime.completed`     | S→C  | 单个 runtime 完成                                                                     | `{ runtimeId, pluginId, turnId, runId, status, durationMs, stopReason? }`                                               |
| `runtime.failed`        | S→C  | 单个 runtime 失败                                                                     | `{ runtimeId, pluginId, turnId, runId, status, durationMs, error, errorKind?, failureTarget?, stopReason? }`            |
| `execution.completed`   | S→C  | 请求执行终态                                                                          | `{ runtimeCount, resultCount, durationMs, committed, error?, abortReason?, resync? }`，各字段见下                       |

`runtime.started.resumed` 只在从挂起中恢复的运行上出现，值为 `true`，同时带上 `resumeSourceRunId`：内核从 continuation 的 `lifecycle.progressRunId` 读取的最初调用 ID。再次挂起和失败重试沿用这个来源，恢复本身仍有新的 `runId`。客户端只在同一 `(turnId, pluginId, runtimeId, resumeSourceRunId)` 链内替换旧运行；同 runtime 的其他调用仍参与状态汇总。同一个逻辑 runtime 每次运行都有自己的 `runtime.started` 和终态事件，挂起的那次以 `status: "suspended"` 结束。trace、快照、浏览器 checkpoint 和本地执行历史都保留该来源身份。

已有恢复历史但缺少 `resumeSourceRunId` 的开发期会话、快照、浏览器 checkpoint 和本地执行历史需重建；不按 runtime ID 和时间猜测旧记录的归属。continuation 的字段形状不变。

挂起的那次运行以 `runtime.completed`（`status: "suspended"`）结束。之后服务端为它追加修正：最后恢复提交后追加 `success`，已准入的恢复失败或回滚则追加 `runtime.failed`，放弃、过期或作废则追加 `runtime.skipped`（`reason: "suspension-abandoned"`）。这些修正始终使用原来的 `(turnId, runtimeId, runId)`，更新原始行而不新增运行；原来的 trace 行仍是历史。重试可以把内核标记的失败修正为成功或再次挂起。修正同时持久化并送到动作流和订阅流，客户端按 run 合并重复投递。恢复本身仍有新的 run ID。浏览器 checkpoint 对最近执行和未解决挂起项保留每个 run 最新的开始与有效终态，避免压缩诊断历史后恢复到暂时的成功。

`runtime.started.stage` 记录这次 runtime 的阶段，取值为 `setup`、`pre-turn`、`narrative`、`post-turn` 或 `audit`；没有阶段的 event/manual runtime 不带此字段。持久 trace 保留它，客户端从实时事件和历史 trace 恢复到同一条执行步骤，后续终态事件不清除阶段。某个执行组有 `stage: "setup"` 的步骤时，时间线显示中性的“开局准备”摘要，不提供单任务重试；会话进入 `playing` 或页面刷新后也不变。不要按当前会话阶段或插件名称推断历史执行的阶段。

`execution.completed` 的字段：

| 字段          | 含义                                                                                                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `committed`   | 描述最后一个实际执行：`true` 表示它的 proposal、journal 和时钟已保存；`false` 表示该执行失败，之前已提交的消息仍然保留                                                     |
| `error`       | `committed: false` 时带上 proposal 错误或通用的事务错误                                                                                                                    |
| `abortReason` | 只在回合被中止时出现。玩家主动停止时，值是 `"aborted-by-player"`                                                                                                           |
| `resync`      | 请求中任意一轮提交后有一部分事件没发出去时为 `true`。数据已经保存，客户端应该去读已保存的状态，不要等那些事件。订阅流同时会收到 `system.reset`，`reason: "publish-failed"` |

> [!NOTE]
> **开场接力。** 一次玩家动作完成了最后一个 setup runtime 时，`POST /api/actions` 的同一条 SSE 流会自动接着跑一个主循环回合（见 [api.md § POST /api/actions](./api.md)）。这时流里至少会出现**两轮** `execution.started` 和 runtime 生命周期事件，它们外层的 `turnId` 不同（setup 回合和接力回合）。但只有**一个** `execution.completed` 收尾。前端靠它结束“执行中”的状态，并按 `committed` 处理先行显示的内容。setup 提交失败时不会启动接力，直接以 `committed: false` 结束。玩家在接力开始前停止时，接力不再开始，`execution.completed` 带接力回合的 `turnId` 和 `abortReason: "aborted-by-player"`。

`runtime.failed.errorKind` 是可选的模型失败类别，取值见 [模型失败分类](./slots.md#连接测试与失败原因)。`missing_key` 表示内置远程服务商在发请求前就发现缺少密钥。回合失败提示复用连接测试的处理建议，服务商的原话保留在可展开的详情里。无法分类的异常用 `unknown`；没有模型异常的失败可以不带此字段。`io.concealed` 仍用固定文本替换错误详情，但保留类别，因为类别不含隐藏内容。

提交纠正耗尽时，`Output rejected (...)` 属于输出无效，界面提示玩家重试此任务或查看详情。括号里的固定类别可以是 `invalid-json`、`invalid-output`、`missing-submission`、`required-work`、`review-rejected` 或 `submission-batch`；它们不应退化为通用请求错误。

`runtime.failed.failureTarget` 是可选的 `{ provider, model? }`，只来自实际失败的模型异常，不从错误文字推断。它保存在 runtime result 和 trace 中，并随 SSE、会话快照恢复到执行记录。备用目标失败时记录备用目标；修改模型设置不会改写历史目标。此字段只含服务商和模型标识，不含密钥或连接配置。客户端用当前 active runtime 的模型用途和当前路由，列出同一服务商可能受影响的用途。

`runtime.completed.stopReason` 和 `runtime.failed.stopReason` 说明 agent runtime 的工具循环怎样结束，取值见下面的结束原因表，和 `RuntimeResult.stop.reason` 相同。函数 runtime 和 guard 不带这个字段。循环里抛出、又没有哪个调用点能归类的内部错误（比如工具执行器或 Hook 自身的缺陷）也不带。

<a id="stop-reasons"></a>

#### 结束原因

agent runtime 的工具循环每一种结束方式都对应一个结束原因（`StopReason`）。它写进 `RuntimeResult.stop`、runtime 生命周期事件的 `stopReason`，以及结束循环的那一步的 `step.completed`。

<!-- prettier-ignore -->
| 标识符 | 结束原因 | 含义 | runtime 结果 |
| --- | --- | --- | --- |
| `completed` | 完成 | `submit-output` 通过全部接受条件 | 成功；接受不代表写入已提交 |
| `tool-finished` | 工具结束请求 | Hook 可用此值请求停止 | 没有已接受提交时实际以 `invalid-output` 失败；业务工具不能完成 agent |
| `max-steps` | 步数上限 | 用完普通步骤 | 失败；一次收尾提交通过时成功，带 `stop.finalizer: true` |
| `deadline` | 超时 | 截止时间已到或进入时限预留 | 失败；预留收尾提交通过时成功，带 `stop.finalizer: true` |
| `context-overflow` | 上下文超限 | 压缩和裁剪后请求仍装不下 | 保留超限文字；允许的单次收尾提交通过时成功，带 `stop.finalizer: true` |
| `cancelled` | 取消 | `stop.cancelledBy` 说明是谁：`player`（玩家停止）、`parent`（上级执行取消或超时）、`hook`（`PreStep` 的 `stop`） | 失败 |
| `model-error` | 模型错误 | 模型调用在重试用尽后仍然失败 | 失败 |
| `invalid-output` | 输出无效 | 提交纠正预算用尽，或 Hook 停止时仍无已接受提交 | 失败；不借用其他类别的剩余纠正预算 |
| `loop-detected` | 循环检测 | 扰动后仍重复同一业务工具调用 | 失败；`fallback: submit-output` 首次检测时先改为只提供提交工具的普通步骤 |
| `suspended` | 挂起 | 调用了 `suspend` 工具，等待玩家输入 | 挂起 |

**收尾步骤。** 步数耗尽、进入已配置的时限预留或上下文超限时，最多追加一个仅提供 `submit-output` 的收尾请求。请求沿用冻结的工具定义和同一接受条件，步号加 1，不触发 `PreStep`；`PreLLMCall` 不能恢复业务工具。只有必需工作已成功、没有未解决的必需业务失败且截止时间至少还剩 3 秒才尝试。上下文超限还要求至少一个完整工具步骤；按[提示词预算](./prompt-structure.md#预算)省略结果或生成摘要，最新一组也可处理。接受成功保留原来的界限原因并设置 `finalizer: true`；拒绝后没有第二轮修复：校验/审查计数已用尽时以 `invalid-output` 失败，否则保留阻止重试的界限原因。真实取消、供应商拒绝或请求错误保留自己的归因；收尾请求仍超限时保留原超限错误。

恢复的步号继续原循环。提交与 `suspend` 混在一个响应中会整批拒绝；已接受提交立即结束，因此不会随后挂起。计算完成仍可被 `PostRuntime`、proposal 校验或事务回滚拒绝；只有提交收据允许发布故事完成。

**循环内纠正。** JSON/schema/故事形状、缺少提交或混合批次使用 `outputRepair`（`story` 与 `actor` 默认 3，`system` 默认 1）；`PostLLMResponse` 与 `ReviewAgentOutput` 共用 `review`（默认 2）；未完成必需工作使用 `toolUse`（默认 1）。一次拒绝只归入一个类别，在还能调度下一请求时扣一次，使用普通步骤和截止时间。`step.completed.notes` 中的 `output-rejected` 只带安全的 `reason` 类别和从 1 开始的 `attempt`，不带审查文字或参数；没有循环后的 `repair` 步骤或 `repaired` 成功。

**`runtime.deferred` 是“移交公告”**

- 它只在原始回合和 `_runtime_jobs` 的 queued 记录原子提交成功、会话锁释放之后才发出。回滚时不会出现并不存在的后台任务。
- 服务端把它分别写进当前的 `/api/actions` 流，并通过 EventBus 的 `runtime` topic 发给 `/api/events/stream` 的订阅者。它的 `forwardToActionStream` 是 `false`，避免 EventBus 再转发一次，让 action 流里出现两条。
- 它不是作业的最新状态，可能比 worker 的状态事件晚到。网页端对同一个 `jobId` 已经看到的进度和终态会保留，迟到的公告不会把它改回 queued。

### 回合中控制（W4：steer / abort）

回合进行中的控制走 HTTP 接口，不是 SSE 事件（见 [api.md § 回合中控制](./api.md#回合中控制w4)）。

**steer：玩家在回合进行中插话**（`POST /api/sessions/:id/steer`）

- 消息进入服务端里这个会话的队列。story runtime 在下一次调用模型之前，把队列里的内容并进实时的对话记录。
- 如果插话在最终输出被接受之前到达，story runtime 会在收尾之前多做一步模型调用来处理它（受 maxSteps 限制）。
- 插话跟着回合一起保存。回合提交时，它在同一个事务里写进对话历史（排在玩家这一回合的消息之后），也写进聊天记录，之后的回合能读到它。插话不算一个新的玩家回合。回合被停止、失败或回滚时，两边都不留它。
- 客户端自己在本地显示这条插话就行，没有新增的 SSE 事件。

**abort：玩家停止这一回合**（`POST /api/sessions/:id/abort`）

- 停止作用于玩家的这次动作请求，不只是当前的一个回合。请求还在等会话锁或等记忆更新时停止，回合不再开始，流里只有一个带 `abortReason` 的 `execution.completed`。
- 它触发回合级的取消信号。重试层立刻切断正在进行的模型调用和流。玩家停止不会自动重试，也不会把半截叙事当成结果提交。
- executor 停止调度后面的 runtime 组，并跳过事件链。
- 被中止的 runtime 以失败上报（`runtime.failed`），它的提案不产出。最终提交时会检查玩家的取消信号：提交之前收到取消，整个回合都不提交。
- 这一次的 `execution.completed` 带 `abortReason: "aborted-by-player"`（常量 `PLAYER_ABORT_REASON`，定义在 `@covel/shared`）。

客户端收到这个值时，把它当成玩家主动造成的结束，不是错误：

- 保留之前已提交的消息并结束进度，不保留未保存的故事草稿。
- 显示“已停止，本轮未提交”和一个明确的重试入口，不显示通用的错误提示。开场接力停止时，恢复提示里的“继续”使用已确认的 `retry_turn` 动作；不需要刷新页面。
- 如果这次请求尚未收到 `execution.started`，就以玩家停止结束，玩家消息从先行显示的列表退回输入框。客户端保留后来新写的草稿，不查询上一回合的恢复动作。
- 其他的 `abortReason`（例如 TurnStart hook 中止了回合）仍然按错误显示。

### 会话生命周期事件

没有 `phase.changed` 事件。

会话进度的真实值是 `SessionRecord.phase`（`'setup' | 'playing'`）、`completedPlayerTurns` 和 `setupRuntimes`。`phase` 变化时不单独推送 SSE，客户端从会话的回答或快照里读这三个字段。

会话内的回合分支变动会推送以下两个事件（两者均会转发到 `/api/actions` 流）：

<!-- prettier-ignore -->
| 事件类型 | 方向 | 描述 | 负载 |
| --- | --- | --- | --- |
| `branch.switched` | S→C | 会话已切换路线投影（`branchEpoch` 递增；改写同一父节点时两个节点 ID 可相同） | `{ sessionId, activeNodeId, previousActiveNodeId, branchEpoch, reason? }` |
| `branch.updated` | S→C | 分支树已更新；`commit` 将 `activeNodeId` 前移到新子节点，不增加 `branchEpoch` | `{ sessionId, activeNodeId, branchEpoch, reason }`（`reason`: `"commit" \| "rename" \| "delete" \| "tail"`） |

### 系统事件

| 事件类型         | 方向 | 描述     | 负载                           |
| ---------------- | ---- | -------- | ------------------------------ |
| `error.occurred` | S→C  | 执行错误 | `{ message, code?, details? }` |

- `code` 是可选的、稳定的错误码（如 `"session_busy"`）。客户端可以据此做翻译和重试。没有 `code` 时按 `message` 显示。动作开始前被拒绝的 code 见 [api.md § 流里的拒绝](./api.md#流里的拒绝)。
- `details` 随 `code: "form_rejected"`（见[交互响应](#交互响应)）或 `code: "branch_unsettled_work"`（`{ activeJobs, pendingApprovals }`，见 `payload.branchFromNodeId`）出现。

世界翻译接口使用另一种独立的 SSE 事件 `{ type: "error", message }`，没有 `code` 字段：

- 流打开之后不再改变 HTTP 状态。
- 未知的生产环境错误，消息固定为 `Internal server error`，和 JSON 接口的做法一样。
- 锁超时使用一句固定的、安全的“忙碌”提示。
- 原始的诊断信息只进服务端日志。

这不影响 action 流里 `error.occurred` 的结构。

### 世界事件

| 事件类型                   | 方向 | 描述                       | 负载                         |
| -------------------------- | ---- | -------------------------- | ---------------------------- |
| `world.dimensions.changed` | S→C  | 作者维度声明变更（热更新） | `{ worldId, changedKeys[] }` |

这是“世界包的声明改了”的通知，不是会话当前值的更新。客户端不能据此把当前进度换成新的 `initialValue`。已有的会话需要明确执行 sync 并检查冲突。

### 会话维度事件

| 事件类型                        | 方向 | 触发点                                         | 负载                                                                                      |
| ------------------------------- | ---- | ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `dimensions.changed`            | S→C  | 初始化或当前值/有效定义提交                    | `{providerPluginId, dimensions: DimensionSnapshot, settlement?}`                          |
| `dimensions.settlement.changed` | S→C  | 登记 pending、结算失败，或无数值变化的终态回执 | `{providerPluginId, source:{resultId,turnNumber}, sourceTurnId, version, status, error?}` |

**负载的细节**

- `dimensions.changed.dimensions` 只包含变了的公开条目。客户端按 ID 合并，不是整份替换。
- 每个条目是 `{name,description?,schema,value,version}`。
- 可选的 `settlement` 和第二个事件使用同样形状的摘要（属主在外层），其中的 `version` 是回执的版本。摘要不含冻结的 definitions / readVersions，也不重复传叙事正文。
- `status` 有五种：`pending-settlement` / `settled` / `no-change` / `manual` / `skipped`。

**什么时候发**

- 两个事件都在事务提交之后发出。回滚、版本冲突或只有元数据变化时，不会发出虚假的数值变化事件。
- 没有变化、`manual` / `skipped` 的无值修改，以及失败和 pending，通过回执事件单独可见。数值变化的事件可以同时带回执摘要。

> [!IMPORTANT]
> `execution.completed.committed: true` 可以表示“叙事和待结算的义务已经提交”，不等于维度已经结算。客户端必须检查回执。不能因为 runtime 成功了、工具成功了，或者没收到变化事件，就推断结果是 `no-change`。

**恢复和重连**

- 从会话视图读取 `dimensions`、`dimensionSettlements`、宿主绑定的 `dimensionProviderPluginId`，以及经过验证的 `dimensionRecovery:{editorRuntimeId,trackerRuntimeId}`。
- 公共读取在一次执行里是冻结的。回合结束，或者新的手动修改执行完成之后，才装载已提交的快照，不会退回到世界的初始值。
- pending 状态下保留最后可用的值，并阻止下一次叙事。恢复通过 [manual/runtime RPC](./api.md#维度编辑与待结算恢复) 进行，不引入新的 action 类型。

### 插件数据事件

| 事件类型              | 方向 | 描述               | 负载                                                            |
| --------------------- | ---- | ------------------ | --------------------------------------------------------------- |
| `plugin-data.changed` | S→C  | 插件持久化数据变更 | `{ pluginId, changes: [{ namespace, key, value, operation }] }` |

**谁会触发它**

- 所有写入路径都会触发：数据集工具的写入、`ctx.pluginData`、DELETE `/plugin-data/...` 等。成功的 compare-and-set 写入也算（runtime job 的状态迁移、维度记录）。
- 它由 `wrapStoreWithPluginDataEvents` 在 store 层统一拦截，所以前端可以实时看到插件状态的变化。
- `plugin.data.update` 提交时也会触发：`value` 是应用操作之后的结果，`operation` 是 `set`；结果不存在而删掉了原来的行时，`operation` 是 `delete`。原本没有行、结果也不存在时什么都不写，也不触发。
- 后台任务的终态以 `job-status.updated` 为准。`_runtime_jobs` 行的变化只用于同步数据。

**负载**

- `operation` 是 `'set'` 或 `'delete'`。删除时 `value` 是 `null`。
- 负载只有 `pluginId` 和 `changes` 两个字段。事件不带写入的来源、runtime 或回合标识。
- 客户端把每条变化直接写进自己那份插件数据（`applyChanges`），不再回头去读接口。所以 `value` 带的是这一行完整的公开值。

**公开的范围**

事件和 REST 读取使用同一种公开形状：

- 隐藏的世界数据（`_hidden.*`）的变化不发出。
- `_runtime_jobs` 和维度记录只带公开的部分，不含任务的 `payload`、原始错误或维度规则。
- 以 `expectsBackgroundFollower` 排队的任务另外带 `phase: "prompt"`。

### 插件故障熔断

`origin: "manual"` 的执行不参与故障台账：失败不累加，成功也不清零。此规则覆盖同步与后台手动运行、同次执行的嵌套调用、服务、Hook、proposal 提交，以及手动挂起项的恢复。独立排队的 event follower 和 staged 后台执行仍按自动执行统计。手动运行继续遵守已有暂停状态、proposal 校验和事务边界；错误照常返回并保留执行诊断。

辅助插件在同一会话里连续三个逻辑输入因自身原因失败时，内核暂停它，并显示固定提示。插件列表显示“已暂停”，玩家可点“重新启用”清零。每个插件每个逻辑输入只计一次；同一输入的自动推进轮合并计数。同一次输入内故障优先于正常结果。一次真正提交的正常 runtime 运行清零；没有 runtime 的插件由正常完成的 Hook 清零。跳过、挂起等中性结果不改变计数。

`RuntimeResult.fault?: "runtime" | "timeout"` 是内核写入的归因标记。被收尾步骤救回的上下文超限是正常成功；没有救回时仍计作 `runtime` 故障。只统计插件自己的异常、自己的超时，以及 agent 的 `max-steps`、`invalid-output`、`loop-detected`、`context-overflow` 和自己的 `deadline`。`errorKind` 不能用来判断是不是插件的错。是否提供者错误由原始异常（含重试包装的 `cause`）判定，PostRuntime Hook 改写错误文本不改变归因。模型和提供者错误、所有取消（取消标记只属于被取消的那次运行：上级自己的超时取消子 agent 时，上级仍按自己的超时计数）、依赖或读取引起的连带丢弃、维度版本冲突、过时的挂起基线、无辜插件的整次回滚均不计数。setup runtime 使用自己的重试预算，不参与熔断。子 agent 的自身故障计在提供方插件：只有提供方自己的时限最紧（相同时提供方优先）时，`deadline` 才算它的超时；调用方更紧的预算或剩余时间不计。setup runtime 调用的子 agent 既不计数也不清零。运行结果随提交计划交到宿主边界：提供方自身故障在父执行失败或回滚时仍计数，但清零必须等执行真正提交；过时挂起基线使整次尝试保持中性。服务提供方自己的异常也参与熔断（`service`），规则见下文。服务异常保留失败调用的结构化来源；提供方抛错、服务不可用（包括提供方已暂停）、准入失败、服务调用自己的超时或取消均不记在调用方。调用方自己的 runtime 超时、无效调用选项和直接触发调用环或深度上限仍计数；嵌套提供方的调用错误不向外层调用方转嫁。

Hook 自己抛错或超时记在 Hook 所属插件；主动 `abort` 不是 Hook 故障。插件自己的 proposal 被处理器拒绝或被 `PreStateCommit` 主动否决，记在 proposal 所属插件；其他插件的 Hook 抛错或超时只记 Hook 所属插件。guard Hook 失败只拦住它判的那件事：它判的 runtime 被跳过，它判的 proposal 被拒绝。没有故事 runtime、又有 runtime 和故事一起排上的插件，`TurnStart` handler 失败时退出这次执行，而不是结束它，规则见 [Hook](./hooks.md#auxiliary-hook-failures)；这次失败仍然计数。提供当前 `outputKind: "story"` runtime 或维度契约的插件只记 trace，永不暂停。维度提供者的 runtime 失败时，故事照常运行和提交（除非它把 `world.dimensions@1` 当作必需输入），这次执行没有维度快照，见 [World Model](./world-model.md#回合时序与结算回执)。

执行中的服务调用按提供方归因：输出校验失败、自身未处理的异常，以及内核给导入工具设置的超时，计作 `service`。主动抛出的 `ToolError`（`invalid-input`、`not-found`、`ambiguous`、`refused`、`conflict`、`unavailable`、`cancelled`）不计；`internal` 仍计。服务不可用、准入失败、调用环、输入校验、无效选项、取消和调用方自选的超时均为中性。嵌套失败只记最深的失败提供方一次，不重复记中间提供方。成功调用只有在执行真正提交后才清零；setup runtime 发起的调用既不计数也不清零，它调用的子 agent 发起的调用也一样。执行外的 RPC 或内核扩展调用不参与。故事和维度提供方仍豁免暂停。

<!-- prettier-ignore -->
| 事件 | Payload | 投递 |
| --- | --- | --- |
| `plugin.fault.counted` | `{ sessionId, pluginId, reason, consecutiveFaults }` | 只保存 trace，不转发给玩家 |
| `plugin.fault.latched` | `{ sessionId, pluginId, reason }` | 玩家执行时进入 action 流，其他情况进入会话事件流 |
| `plugin.fault.cleared` | `{ sessionId, pluginId, by: "clean-run" \| "player" }` | 同上 |

`reason` 固定为 `"runtime" | "hook" | "proposal-rejected" | "timeout" | "service"`，不包含原始错误文本。`SessionPlugin.paused` 和实时会话视图的 `SnapshotPluginStatus.paused` 仅在暂停时出现，形状为 `{ reason }`。故障计数和暂停状态只在进程内存里，重启、结束或删除会话会清除，不进入保存的快照、fork、导出或 BrowserVault checkpoint。无需重建开发数据。

暂停从下一次执行开始生效：不调度它的 runtime，不运行它的 Hook，也不向它的 runtime 提供工具；服务和子 agent 调用返回 `unavailable`；暂停的子 agent 提供方仍参与歧义检查，不会悄悄改用其他提供方。当前执行冻结的注册表和启用集合保持到执行结束。玩家重新启用的 API 见[会话插件管理](./api.md#会话插件管理)。提交结果的连带原因见[事务](./transactions.md#回合级单事务)。

### 作业进度事件（job-status，实验性）

| 事件类型             | 方向 | 描述                     | 负载（完整 `JobStatusRecord`）                                                                                                                                                                            |
| -------------------- | ---- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `job-status.updated` | S→C  | 长任务作业进度（追加式） | `{ sessionId, progressScopeId, pluginId, runtimeId, jobId, state, progress?, message?, data?, sequence, createdAt }`；staged detached job 的 `data` 含 `{ originTurnId, durableStatus, reason?, error? }` |

**插件怎样上报进度**

耗时长的 function runtime（例如生成媒体）在收尾提交之前，可以调用：

```ts
ctx.progress.report({ jobId, state, progress?, message?, data?, sequence })
```

- 上报写进内核的 job-status 存储。它是追加式的，按 `(sessionId, progressScopeId, pluginId, runtimeId, jobId, sequence)` 去重。
- 写成功之后马上发出这个事件，并经 `/actions` SSE 转发。
- `state` 的取值：`queued | running | progress | waiting-input | succeeded | failed | cancelled`。
- 身份字段全部由内核填写，插件只提供作业的业务字段。

> [!NOTE]
> 这是“效果只在提交后生效”这条规则的**唯一实时例外**。进度上报不写游戏状态，不满足 binding 和 gate，也不随领域事务回滚。

**执行结束时的收尾**

执行结束之后，框架按最终保存的结果处理这次执行上报过的作业：

- 还没结束的作业，按 runtime 的结果换成终态。
- 插件已经上报了 `succeeded`，但这次的领域写入没有提交（整次执行回滚、这个 runtime 失败，或者它的写入在提交时被单独丢弃）：框架追加一条 `failed`，不保留成功状态。
- 嵌套子调用（`ctx.recursiveCall`）上报了 `succeeded`，但它的父 runtime 没有成功，子调用的写入随之丢弃：追加的是 `cancelled`，不是 `failed`，因为子调用不是一次独立失败的执行，它的成功只是被撤回。
- 插件自己上报的 `failed` / `cancelled` 不会被改写。
- 挂起的 runtime 的作业停在 `waiting-input`，已经上报的 `succeeded` 也退回等待。最后恢复成功提交后变成 `succeeded`；再次挂起继续等待；放弃、过期或作废变成 `cancelled`。
- 已准入的恢复失败、抛错、超时、被 `PostRuntime` 拒绝或提交回滚时，挂起的 runtime 的作业变成 `failed`，但挂起项和暂存的领域写入仍保留，释放占用后可重试。后续成功、再次挂起或放弃会修正内核写下的失败；插件自己报告的 `failed` / `cancelled` 保持不变。准入之前的校验、鉴权和占用冲突不改变任务。
- 每条挂起链沿用根执行的进度范围；收尾按插件、runtime 和内核记录的调用所有者选择任务，不能按 runtime 一并处理所有调用。公共去重身份仍是 `(sessionId, progressScopeId, pluginId, runtimeId, jobId, sequence)`：同一身份下相同的业务 job ID 仍是同一任务。
- `data._covel` 保留给内核，包含任务所有者 `runId`、上报所在尝试的 `attemptId` 和是否由框架收尾的 `settled`。插件提交的同名字段会被覆盖或移除；非对象的业务 `data` 在需要这些字段时放到 `data.payload`。这些元数据随 checkpoint 校验和保存，用于区分可修正的框架失败与插件自己的终态。

**后台作业的状态对应**

staged detached worker 也用这个事件报告持久状态：

| 持久状态（`data.durableStatus`）              | 公开的 `state` |
| --------------------------------------------- | -------------- |
| `queued`                                      | `queued`       |
| `claimed` / `running`                         | `running`      |
| `committing`                                  | `progress`     |
| `succeeded`                                   | `succeeded`    |
| `cancelled`                                   | `cancelled`    |
| `failed` / `timed_out` / `stale` / `orphaned` | `failed`       |

`data.originTurnId` 让网页端把后台任务挂回产生它的那个回合，而不是后台执行自己的 `backgroundTurnId`。

**客户端合并的规则**

- 对同一个持久作业的控制事件，网页端比较 `sequence`。重复的或更旧的状态不会覆盖新状态。恢复时读到的终态，也不会被旧的排队公告撤销。
- 控制通道的 `progressScopeId` 和 `jobId` 都是这个持久作业的 ID。
- 插件的子进度通过 `data.runtimeJobId` 关联到父任务，但有自己独立的序号。它不能和父任务的序号比较，也不能撤销父任务的终态。
- 不同 `jobId` 的重试可以重新开始。
- 普通插件先报 succeeded、随后因为提交失败被改报 failed 的情况，按最后一个事件更新。
- 恢复时读到的持久记录没有控制序号，合并时保留已经看到的序号。
- 同一个作业的 `queued → claimed → running → committing` 不能倒退。恢复读取可以把阶段往前推，或者补上终态。恢复期间新收到控制事件时，最后的合并也按这些规则。
- 网页端用持久作业的 `backgroundTurnId`，把恢复出来的 worker 推理内容挂到它来源回合的任务上。worker 另有自己的 trace ID，这个 ID 不能产生另一个玩家可见的回合，也不能产生“任务中断”的提示。trace 和作业的恢复可以按任意顺序到达；状态和失败详情以持久作业为准；重复恢复时推理内容不会重复。

> [!NOTE]
> 这条通道和框架保留的 namespace `_runtime_jobs` 并存。manual / event 的 `schedule.background: true` 和 staged 的 `schedule.detached` 都记录在里面。`job-status.updated` 是它的实时显示和恢复手段，不能代替领域结果的事务。

### 后台任务（保留命名空间 `_runtime_jobs`）

所有后台 runtime 都以 `_runtime_jobs/<jobId>` 作为可靠的状态来源。一共三种来源：

| `origin.activation` | 来源                                                                           |
| ------------------- | ------------------------------------------------------------------------------ |
| `"stage"`           | `turnCompletion.mode: detached` 的调度作业                                     |
| `"manual"`          | plugin-rpc 的 `schedule.background` 或 `expectsBackgroundFollower` 的手动激活  |
| `"event"`           | 事件链里 `schedule.background` 的 follower，在触发它的那次执行的提交事务里排队 |

- 插件不能写这个命名空间。
- queued 记录和原始回合的 proposal、journal、会话时钟在同一个事务里保存。
- worker 通过 `compareAndSetPluginData` 领取作业并续租，防止多个 Pod 重复执行，也防止迟到的结果把作业“复活”。

| durable status        | 语义                                                                                                                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`              | 已随原始回合提交，等待 worker；超过 `maxQueueMs` 转 `timed_out`。正常关闭时还没进入 `committing` 的作业也回到这里                                                                                                       |
| `claimed` / `running` | worker 已取得 CAS lease / 正在执行；同一 session/plugin/runtime 保持串行                                                                                                                                                |
| `committing`          | 已通过 owner CAS，正在 session lock 内做 stale/effect guard 和领域提交                                                                                                                                                  |
| `succeeded`           | 后台 proposal 已提交，`result` 保存 background turn/execution/runtime 摘要                                                                                                                                              |
| `failed`              | 执行、effect guard 或领域提交失败；`reason/error` 为权威原因。手动/事件激活中 runtime 自报失败（`runtime-reported-failure`）或未发出预期 follower（`follower-not-emitted`）时，该执行的领域写入与失败终态在同一事务提交 |
| `timed_out`           | 排队超过 `maxQueueMs`，或 runtime 执行超过 `maxExecutionMs`（执行返回后等待 session lock 提交的时间不计入）；迟到执行不能再进入 committing                                                                              |
| `cancelled`           | 控制面取消终态；不能转回 active 或接受迟到结果                                                                                                                                                                          |
| `stale`               | session inactive、session/plugin incarnation 或版本已变化；提交屏障以 `reason: commit-barrier-rejected` 拒绝结果                                                                                                        |
| `orphaned`            | 在途 owner 停止续租且 lease 过期；owner 自己连续续租失败直到 lease 过期时，会立即中止正在进行的执行并落此状态                                                                                                           |

**关闭和启动时的恢复**

- 正常关闭时，还没进入 `committing` 的作业等这次执行返回后放回 `queued`，jobId 不变，下次认领时 `attempt` 加 1。停下前对外做过的事会在重跑时再做一次。已经进入 `committing` 的作业照常提交完。
- 还没过排队期限的 `queued` 作业，继续执行。排队期限从最初入队时算起。
- 排队超时的，结束为 `timed_out`。
- 租约已经过期的 `claimed` / `running` / `committing` 作业，结束为 `orphaned`。
- 这些终态**不会自动重放**。原因：服务商可能已经计费，只是回答没保存下来；重放会重复扣费。

**提交之前的检查**

- 重新确认：会话仍然 active，会话的代次、插件的授权范围和版本都没有变。
- 用清单里隔离的 effects 白名单检查实际的 proposal。
- 领域结果和 `succeeded/result` 在同一个事务里保存。事务回滚不会留下一个“成功”的任务。
- 事务之后的通知失败，不改变任务的成功状态，也不会开放重试。

**保留和维护**

- 每个会话的每个 runtime 只保留最近 20 条终态作业。worker 在对账时删除更早的记录。
- 作业描述里，只为这个 runtime 声明依赖的上游保留完整输出。其他上游只保留身份和状态，并且不复制工具调用记录。
- `_runtime_jobs` 不进入快照和 fork 的内容，写入由框架控制。现有插件 store 对保留 namespace 的读取规则仍然适用。
- 恢复扫描只处理“扫描期间 revision 没变”的过期租约。
- worker 第一次唤醒时，以及之后每 30 秒的维护里，恢复过期的任务；失败之后 1 秒重试。
- `committing` 的作业要先取得非阻塞的会话提交锁。锁忙就推迟。
- 维护不占用执行的容量。关闭时等待实际的扫描和锁回调退出。

> [!NOTE]
> 以后扩展状态，或者给后台作业增加并行、过期之类的策略时，必须同时升级 schema version、合法的状态迁移图、SSE 的状态对应和客户端的恢复逻辑。目前没有“用旧值表达新策略”的兼容做法。

**读取时去掉了什么**

后台任务的 HTTP 读取出口共用一种公开形状。这些出口是：专用的 runtime-jobs 接口、通用的 plugin-data（全量 / 按 namespace / 按 key），以及 state。

- 去掉：冻结的输入 `payload` 和原始错误。
- 保留：作业、来源和后台执行的关联 ID，当前状态，业务结果。
- `job-status.updated` 同样只发送已知的 reason，以及按状态分类的固定安全错误文字。服务商或 handler 的异常原文不会透出去。
- 只有 reason 的排队超时，在页面重新加载之后也保留看得懂的失败说明。

这只是 HTTP 和 SSE 这两个出口的规则。内部任务错误、普通游戏结果、插件直接读取，以及其他 trace 和日志通道各有各的约定。它不等于对所有日志或游戏内容做了脱敏。

**客户端可以做的操作**

| 操作 | 接口                                 | 规则                                                                                                                                                         |
| ---- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 恢复 | `GET /api/sessions/:id/runtime-jobs` | 返回状态和成功的结果。回答里去掉了包含冻结输入、设置和审批身份的内部 `payload`                                                                               |
| 取消 | `POST .../:jobId/cancel`             | 只接受 `queued` / `claimed` / `running`，用 CAS 写入 `cancelled`。已经进入 `committing` 或终态的作业返回冲突                                                 |
| 重试 | `POST .../:jobId/retry`              | 只接受失败类的终态。明确创建新的 `jobId` 和 queued 记录，使用当前会话的代次、授权范围、locale 和 runtime model overrides。旧的终态不变，也不会被后台自动重放 |

detached runtime 内部通过 `ctx.progress` 发出的插件子任务消息，由内核在 `data` 里追加无法伪造的 `runtimeJobId` 和 `originTurnId`。客户端据此把它折叠到父任务下面，不会多出一行孤立的状态。

### 媒体资产事件

图像生成插件完成时，用 `assetGenerations[]` 输出结果。runtime 把每一项转成 `asset.generate` proposal，提交之后写进 trace 和 SSE。

```ts
type AssetGeneration = {
  ref: MediaRef;
  modality: string; // e.g. "image", "audio", "video", "file"
  meta?: Record<string, unknown>;
};
```

生成过程中的进度用另一个事件 `asset.progress`。function runtime 调用：

```ts
ctx.assetProgress({ phase, percent, assetId, modality, message, meta });
```

服务端把它写进 trace，并经 `/actions` SSE 转发。`percent` 的范围是 `0..100`。最终要保存的资产仍然通过 `assetGenerations[]` 走 `asset.generate` 的提交路径。

| 事件类型          | 方向 | 描述                                   | 负载                                                                                     |
| ----------------- | ---- | -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `asset.progress`  | S→C  | 多模态生成进度                         | `{ runtimeId, pluginId, turnId, assetId?, phase, percent?, modality?, message?, meta? }` |
| `asset.generated` | S→C  | 资产完成并通过 `asset.generate` commit | `{ proposalId, runtimeId, pluginId, asset: AssetGenerateView }`                          |

**规则**

- `ref` 必须来自 `ctx.media.put()` 或 `ctx.media.ingestUrl()`。
- provider 的 wire 层可能短暂地拿到 `b64_json`、远程的临时 URL 或 SDK 的字节结果。handler 要在返回之前把它们存进 MediaStore，之后只通过 `assetGenerations[]` 和业务索引记录对外给出 `MediaRef`。
- 图像画廊类的插件仍然可以用 `plugin_data.images` 保存查询用的索引，索引值形如 `{ status, ref, prompt, ... }`。`Image` / `Media` 组件接收 `MediaRef`，由框架解析成显示用的 URL。

**两种错误**

| 错误码                                    | 什么时候出现                                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `image.generate.asset_missing`            | 由启用的 `media.image-flow@1` 扩展声明的 asset runtime，完成时没有 `assetGenerations[]` |
| `image.generate.plugin_data_inline_media` | `plugin_data.images` 里出现了 `url` / `base64` / `dataUrl` 字段                         |

框架不会从这些内联字段合成 `asset.generated` 事件。

### LLM content parts

`@covel/ai-provider` 的 `TextMessage.content` 有三种形态：

| 形态            | 用途                                                                               | 生命周期 |
| --------------- | ---------------------------------------------------------------------------------- | -------- |
| `string`        | 纯文本消息快路径                                                                   | 长期保留 |
| `null`          | assistant tool-call 等 provider 允许空内容的消息                                   | 长期保留 |
| `ContentPart[]` | 多模态消息路径：`{ type: "text", text }` 与 `{ type: "image", image, mediaType? }` | 长期保留 |

**图片 part**

它的形状和 Vercel AI SDK 的同名 part 一致：

- `image` 是一个字符串，可以是纯 base64、`data:` URL 或 `http(s)` URL。
- `mediaType` 是 MIME 类型。纯 base64 没写它时，按文件头识别（PNG、JPEG、GIF、WebP）；识别不出来按 `image/png`。
- provider 层只负责把收到的内容编码成各家的格式。它不下载，也不读 MediaStore。
- 框架自己发图片时（见 [Prompt 结构参考：展示过的图片](./prompt-structure.md#展示过的图片)），由 runtime 从 MediaStore 读出字节，以纯 base64 加 `mediaType` 传入。在这之前，内核内部使用 `{ type: "media", ref: MediaRef }`，这种 part 不会到达 provider 层。

**各协议怎样发图片**

| Provider 路径                     | 内联数据（base64 / data URL）                                       | `http(s)` URL                                                                                    |
| --------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| OpenAI Chat                       | `{ type: "image_url", image_url: { url: "data:<mime>;base64,…" } }` | 同一形状，`url` 为原 URL                                                                         |
| OpenAI Responses                  | `{ type: "input_image", image_url: "data:<mime>;base64,…" }`        | 同一形状，`image_url` 为原 URL                                                                   |
| Anthropic Messages                | `{ type: "image", source: { type: "base64", media_type, data } }`   | `{ type: "image", source: { type: "url", url } }`                                                |
| Gemini native                     | `{ inlineData: { mimeType, data } }`                                | 仅已上传的 Google 文件 URI，转为 `fileData`（需要 `mediaType`）；其他 URL 以 `CONFIG_ERROR` 拒绝 |
| Gemini OpenAI-compatible endpoint | 跟随 OpenAI Chat 形状                                               | 跟随 OpenAI Chat 形状                                                                            |

[Google 原生图片输入说明](https://ai.google.dev/gemini-api/docs/image-understanding)区分内联数据和文件引用。

**模型不接受图片时**

- 目标模型已知只接受文本时（模型表或 `llm.toml` 的 `input` 里没有 `image`），请求里的图片 part 在编码之前被去掉。一条只有图片的消息换成文本 `[image]`。
- 能力未知的模型不做处理，由服务商决定接不接受。
- 回退时有一条例外：用途的首选模型已知接受图片（调用方因此才附了图），而这次调用回退到了另一个模型。这时后者只有在已知接受图片时才收到图片。能力未知的回退模型也只收到文本。
- 判断回退模型能不能装下请求时，一张图片按 1,600 token 算，不按它的 base64 长度算。
- 记录到 trace 的请求体里，超过 4,096 个字符的内联图片数据换成一句长度说明，这个请求的 `complete` 是 `false`。

### Gemini 原生文本协议

`google-generative-ai-v1` 调用 Google 的 `generateContent` / `streamGenerateContent`。

**支持的**

- 文本、结构化对象和流式文本生成。
- 发送图片输入和函数声明。
- `google` 服务商的内置地址是 `https://generativelanguage.googleapis.com/v1beta`，密钥取 `GOOGLE_API_KEY`。设置界面里可以选“Google Gemini”协议。
- `generateObject` 使用 `generationConfig.responseMimeType: "application/json"` 和 `generationConfig.responseJsonSchema`。返回之后仍然由 Covel 的 Zod schema 校验。

**用量的算法**

- 模型 `usage` 里的思考 token 计入输出 token。
- 报告的缓存 token 是输入 token 的一部分，不能和总输入再加一次。

**没有实现的**

Google 的 embedding、原生图片或音频生成、File API 上传，以及 grounding 工具。模型目录声称支持这些能力，也不会让文本适配器自动获得对应的 wire。

Gemini 原生的思考强度、`providerOptions.google.thinkingConfig`、`cachedContent`、`seed`，以及它和 OpenAI 兼容接口的差别，见[模型用途配置](./slots.md#思考强度)和 [Google thinking 文档](https://ai.google.dev/gemini-api/docs/generate-content/thinking)。

### Suspend / Resume 事件

| 事件类型         | 方向 | 描述                                                                                                                                                                                                                                                               | 负载                                                                                          |
| ---------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `turn.suspended` | S→C  | runtime 创建 suspension artifact；`finalizeExecution` 将记录与同一 execution 的写入提交成功后才发出。回滚不保留记录也不发事件。同一个 runtime 的旧挂起项在这次提交里作废，不另发事件，客户端收到后去掉它。恢复的 runtime 再次挂起时也发出，这时不发 `turn.resumed` | `{ sessionId, turnId, suspensionId, pluginId, runtimeId, suspendedAt, reason, resumeSchema }` |
| `turn.resumed`   | S→C  | suspension 资源的 `resume` 动作成功后由路由发出                                                                                                                                                                                                                    | `{ sessionId, turnId, suspensionId, pluginId, runtimeId, runId, resumeSourceRunId }`          |

`turn.resumed` 还携带完成的恢复调用的 `runId` 和同一条链的 `resumeSourceRunId`，客户端据此更新准确的执行行。缺少 `runId` 的通知只移除挂起卡片并触发读取，不推测要更新哪次调用。

收到 `turn.suspended` 或 `turn.resumed` 的订阅客户端还会读取权威会话快照，即使没有角色或维度写入，也能看到同次执行已保存的故事及其操作失败提示。挂起仍保持打开，不表示回合完成；恢复后读取还会更新已提交回合数。读取沿用合并刷新、恢复代次和执行归属检查，不覆盖健康的本地动作流，也不重跑操作。切换会话后或较新状态发布前发起的迟到读取不会覆盖当前状态。

### Snapshot / Fork 事件

所有 snapshot 事件由服务端通过 eventBus 广播（topic 是 `session`）。SSE 的命名事件名取自 payload 的 `_subType`。

| 事件类型                 | 方向 | 描述                                                                                                                                | 负载                                                                            |
| ------------------------ | ---- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `state.snapshot.created` | S→C  | 新 snapshot 已写入。由 turn-executor（auto）和 snapshots 路由（manual / fork）发出                                                  | `{ turnId, snapshotId, kind: 'auto' \| 'manual' \| 'fork', parentSnapshotId? }` |
| `session.forked`         | S→C  | `POST /api/sessions/:id/fork` 成功物化子 session 后由 snapshots 路由发出。fork 同时发出一条 `state.snapshot.created`（kind='fork'） | `{ parentSessionId, childSessionId, fromSnapshotId, forkSnapshotId }`           |

发射点对照：

| 触发路径                           | 事件序列                                                | 来源                                              |
| ---------------------------------- | ------------------------------------------------------- | ------------------------------------------------- |
| `commitExecution` 提交后捕获       | `state.snapshot.created` (kind=auto)                    | `packages/runtime/src/commit/commit-execution.ts` |
| `POST /api/sessions/:id/snapshots` | `state.snapshot.created` (kind=manual)                  | `apps/server/src/routes/api/snapshots.ts`         |
| `POST /api/sessions/:id/fork`      | `state.snapshot.created` (kind=fork) → `session.forked` | `apps/server/src/routes/api/snapshots.ts`         |

> [!NOTE]
> 内置网页端目前没有 snapshot / fork 的操作界面。外部客户端可以从 `session` topic 接收上面的事件。

**已提交的交互也走订阅通道**

已提交的 `interaction.requested` 和 `ui.rendered` 同时通过 `state` topic 推送，带 `block` 和 `turnId`。这样手动 runtime 或后台 runtime 生成的交互，不用刷新就能显示。

- 整个执行事务成功之后才发布，回滚不发布。
- 客户端按 `block.id` 合并，避免 action SSE 和订阅（或事件重放）产生重复的消息。
- 断线之后，仍然以会话视图为准来恢复。

### 世界模型、插件记忆与上下文压缩事件

- `character-schema.changed` 在 `character.schema.set` 提交之后发出，payload 是 `{schema: CharacterSchemaRecord}`。
- `character.upserted` 带 `{character}`。
- 客户端按领域记录更新角色和字段定义，不去读某个插件的数据镜像。

**插件记忆**

- 插件记忆和其他插件数据一样，提交之后发出 `plugin-data.changed`，更新哪些内容由所属插件的 namespace 决定。没有专门的“工作记忆变更”事件。
- detached 提取的失败和完成状态，通过通用的 job 和执行记录恢复。
- 后面的执行等 `settle: true` 的作业完成之后，读取已提交的快照。

**只进 trace 的事件**

- `context.compacted` 只写进 `trace_events`，由历史压缩的编排写入，不在 `CovelEvent` 里。摘要策略通过 `history.compact@2` 扩展提供。
- `recursive.calling/completed/failed` 和 [`subagent.*`](#子-agent-事件) 在 `CovelEvent` 里，但只通过订阅 topic `trace` 下发，不转发到 `/api/actions`。

| 事件                            | 触发点                 | payload                                                                                                                                 |
| ------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `character-schema.changed`      | domain schema 提交     | `{schema}`                                                                                                                              |
| `character.upserted`            | domain character 提交  | `{character}`                                                                                                                           |
| `dimensions.changed`            | dimension batch 提交   | `{providerPluginId, dimensions, settlement?}`                                                                                           |
| `dimensions.settlement.changed` | 回执提交               | `{providerPluginId, source, sourceTurnId, version, status, error?}`                                                                     |
| `plugin-data.changed`           | 所属插件数据提交       | pluginId、namespace 和受影响 key                                                                                                        |
| `proposal.failed`               | proposal 提交失败      | `{proposalId,proposalType,runtimeId,pluginId,error}`                                                                                    |
| `operation.failed`              | 已提交回合有操作未生效 | `{sessionId,turnId,count,messages: readonly {messageId,count}[]}`                                                                       |
| `context.compacted`             | 压缩摘要保存           | `{summaryId,summaryIds,messagesCompacted,tokenSavings,focusSections,summariesMerged,summaryTokens,totalSummaryTokens,summaryTruncated}` |

`operation.failed.messages` 是必填的安全回执列表，只含已保存提示的故事消息 ID 和正的安全整数计数。事件在事务成功、对应的 `narrative.completed` 发布之后发送，每次已提交执行仍只发一次，客户端只在故事下方显示持续的页脚，不再同时弹出通知；直接 action 路由规则和 `forwardToActionStream: false` 不变。`count` 保持整次执行的失败操作总数，辅助单元失败或没有公开故事时 `messages` 可以为空，各消息计数之和也可以小于总数。自动推进每轮用自己的 turn 和消息回执。

客户端按会话、turn 和持久消息 ID 设置或替换计数；重复回执不累加，不猜测最新故事。未知或未加载的 ID 等普通历史恢复。丢失事件时通过[保存的消息字段](./api.md#get-apisessionsidmessages)恢复提示，不重跑操作。非 action 提交沿用会话视图和订阅恢复，不重开流。服务端和 Web 必须一起更新，不接收旧事件形状。

提交失败会扣住“执行完成”这一步，客户端把错误显示成执行失败。故事附带的写服务操作只因自身写入被拒而丢弃时不算执行失败：action 流不发它的 `proposal.failed`，只发一次 `operation.failed`，回合照常提交。后台的结果不能重新打开已经结束的 action 流，重连时用保存下来的会话状态恢复。 读取基线的 `conflict` 沿用这些提案和操作边界，不新增事件或客户端指纹参数，见[事务](./transactions.md#read-baselines)。

### SSE 帧格式按通道区分

| 通道                          | 帧形态                                                                       | 客户端订阅方式                                                                                                                         | 文件                                               |
| ----------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `POST /api/actions`           | data-only（`data: <SseEnvelope JSON>`，**无 `event:` 头**）                  | `fetch()` + `ReadableStream`，按行扫 `data:` 解 JSON 后看 `envelope.type`                                                              | `apps/web/src/services/api/actions.ts: sendAction` |
| `GET /api/events/stream`      | 命名事件（`event: <type>\ndata: <ProtocolEvent JSON>`）                      | `fetch` 读流（`readSseStream`），按 `event:` 头分发 —— 没有处理器的事件被静默丢弃；不能设请求头的客户端才用 `EventSource` + 查询串令牌 | `apps/web/src/services/subscription.ts`            |
| `GET /api/model-relay/stream` | 命名事件 `ready` / `request` / `cancel`，每 15 秒一行注释；不进 `CovelEvent` | `fetch` 读流（`readSseStream`），请求头 `X-Model-Relay` 带页面的中继通道号；只在共享形态上打开                                         | `apps/web/src/services/model-relay.ts`             |

**订阅流的连接过程**

1. 连接建立时，先发一条 `system.connected`。
2. 之后每 30 秒发一条 `system.heartbeat`。
3. 重连游标可通过 `lastEventId` 查询参数或标准 `Last-Event-ID` 请求头传入；两者都有时，查询参数优先。游标的 epoch 仍有效时，先补发 EventBus 缓存里序号大于游标 seq 的事件，再切换到实时事件；无法补齐时发送 `system.reset`。

`system.connected` 的 data 里有 `cursor`：这一刻这个会话已经发出的最新事件 id（`${epoch}:${seq}`，还没发过事件时 seq 是 0）。

- 还没有游标的客户端把它记成 `lastEventId`。这样即使这条连接上一个事件都没收到，下次连接（例如一次 action 结束之后恢复订阅）也能补上这期间错过的事件。
- 已经有游标的客户端忽略它。

**第一次连接接上恢复的视图。** 打开会话时，订阅流和 `GET /api/sessions/:id/view` 几乎同时发出，服务端先处理哪个没有保证。视图的 `eventCursor` 是读视图之前这个会话最新的事件 id，客户端用它把两者接上：

- 第一次连接还没发出时，客户端把 `eventCursor` 当作 `lastEventId`，服务端补发读视图之后的事件。
- 第一次连接已经不带游标发出了，客户端拿它的 `system.connected` 里的 `cursor` 和 `eventCursor` 比：前者更新，或 epoch 不同，说明订阅在读视图之后才登记，中间的事件两边都没有，客户端重新读整个会话（和收到 `system.reset` 一样）。不比它新就什么都不做。

**订阅哪些 topic**

- `/api/events/stream` 接受的 topic 由 `@covel/shared` 的 `SUBSCRIPTION_TOPICS` 定义：`runtime / state / game / plugin / session / store / system / trace / hooks / job`。`subscribe.ts` 的 `VALID_TOPICS` 从它生成。
- `trace`（来自 TurnEmitter）和 `hooks`（来自 hook 管线）是运行时内部的观测 topic。`job` 承载 `job-status.updated`。
- TurnEmitter 另在公开的 `runtime` topic 发布 `step.started`、`step.completed`、`llm.calling` 和 `tool.calling/completed/failed` 的安全副本。副本只带身份、状态、计数、时长及用量；步骤 note 只保留固定拒绝类别与尝试次数，不含候选、参数或审查原文。这些副本进入普通重连回放；完整 trace 不进入回放缓存。网页端无需订阅 `trace` 就能显示工具活动和“正在修改回复”。action 流仅转发一次进度。
- `apps/web/src/services/subscription.ts` 默认订阅 `runtime / state / game / plugin / session / system`，不含 `store`。session store 为了恢复后台任务，另外明确订阅 `job`。
- 客户端按 `event.topic` 分发。新增 topic 或事件时，**必须同时更新这个文件**。
- `/api/actions` 的回合内事件（`narrative.completed` / `interaction.requested` / `plugin-data.changed` 等）由 `sendAction` 的回调处理，不经过 `subscription.ts`。
- `game` 的 `turn.completed` 表示回合已提交。旁观该会话的网页端收到后重读会话快照，更新消息和回合数；即使回合没有角色或维度写入也会刷新。复用现有的恢复代次和执行所有权检查，保留正在进行的本地 action 流。

**鉴权**

- `DEPLOYMENT_TIER=demo|commercial` 时，订阅接口强制要求会话归属者令牌。
- `self`（默认）通常不强制。但 `NODE_ENV=production`、并且实际使用的存储后端是 MemoryStore 时同样强制。判断依据是真正注入的后端，不只是 `STORE_BACKEND` 环境变量的值。
- 内置网页端用基于 fetch 的 SSE，并提交 `X-Session-Token`。原生 `EventSource` 客户端可以用 `?session_token=<ownerToken>`。
- 缺少或错误时返回 `401 { code: "session_owner_required" }`。

详见 [api.md](./api.md) 的鉴权章节。

**连接和写入的限制**

`/api/actions` 和 `/api/events/stream` 的每条连接都有一条有上限的、按顺序写的队列：

| 限制                                       | 值                           |
| ------------------------------------------ | ---------------------------- |
| 队列里“正在写 + 等待写”的帧数              | 最多 256，只有一个实际的写者 |
| 单次写入、收尾时排空队列、关闭，各自最多等 | 2 秒                         |
| 每个会话的订阅连接数                       | 8                            |
| 整个进程的订阅连接数                       | 512，超过返回 429            |

- 队列溢出、写入出错或超过期限之后：不再接收新的帧，丢掉还没开始的写入，并中止连接。不会在一次写入卡住之后另起一个替身。
- 订阅流的 connected、补发、reset 和 heartbeat 帧也受同样的限制。
- 监听器、pin、heartbeat 和连接额度在清理时释放。

**订阅关闭诊断**

服务端为每条获准的订阅生成随机 `connectionId`，放在响应头 `X-Covel-Subscription-Id` 和 `system.connected` 中。该响应头对获准的跨源请求可读；它只用于两端日志关联，不参与鉴权、游标或重连决策。客户端另记页面内的 `attemptId`，用于响应头尚未到达的请求。

- 服务端控制台 `[subscribe] stream opened` / `stream closed` 标记真实流生命周期，关闭记录含阶段与时长。固定原因区分 `session-invalidated`、`session-missing`、`session-replaced`、`identity-read-error`、`event-bus-reset`、`handshake-overflow`、`live-buffer-overflow`、`recheck-buffer-overflow`、`queue-overflow`、`write-error`、`write-deadline`、`drain-deadline`、`host-shutdown`、`peer-abort`、`stream-error` 与 `server-complete`。reset 另记总线的 `transport-gap` / `publish-failed`。收尾错误和截止以同一连接的 `cleanup failed` 记录，保留最初关闭原因。
- EventBus 记录 reset 的固定原因与范围；订阅回调把它关联到各条连接。握手时旧游标产生的 reset 不关流，不能把它当作实时总线失效。
- 浏览器控制台 `[subscription] stream diagnostic` 区分 `reader-done`、`read-error`、`parse-error`、`message-error`、`body-missing`、`abort`、`cancel` 和 `cancel-error`。非法 JSON 的 `parse-rejected` 与隔离订阅处理器的 `handler-error` 仍保留原来的跳过/隔离行为，不触发额外重连。`stream closed` 标记退出原因；主动终止另记关闭、手动重连、标签隐藏、action 暂停或客户端错误上限。
- 日志只含连接标识、固定类别、阶段、状态码、计数和时长。错误名也归一化为固定类别，不记录原始异常、事件正文、密钥、owner token 或 URL。`peer-abort` 只说明服务端观察到对端断开，无法单凭它判断浏览器、代理或网络谁先触发；需对照同一连接的客户端日志。

健康空闲连接不产生关闭记录。读取器隔离诊断回调失败，取消和 reader 锁释放不依赖回调成功，原读取／解析／处理异常仍传播。此诊断不改变退避、心跳、deadline 或重连策略。没有原始异常连接的双端证据时，反复重连仍属待定位；健康测试通过不能证明根因已修复。

**action 流和业务执行互不拖累**

- action 流里每一帧的 seq、回合和 trace 身份、负载，都在入队那一刻定下来。已接受的帧按队列顺序写出。
- 业务锁里的执行和提交回调只负责入队，不等客户端读完。最后的排空发生在业务所有权之外。
- SSE 关闭或丢失不算业务执行失败：不会撤销已经提交的内容，不会重复调用模型，也不会开放恢复重放。客户端应该通过只读的 execution / session 状态来恢复。

**断流之后的恢复（网页端）**

- 网页端收到 reset 或重连之后，带着 revision 检查重新拉取：会话快照、插件列表、所有启用插件的数据、没解决的 suspension 和世界。这期间到达的实时事件先缓冲，之后再重放。
- 恢复时先核对会话与执行所有权，再按持久消息 ID 合并已提交消息；重复投递不会产生重复故事。
- 断流、失败和取消不创建草稿消息。保留先前的已提交故事，通过只读执行接口恢复进度；只有权威状态确认失败或中断后才开放重试。
- 恢复快照的最近窗口如果和已加载的历史接不上，客户端先通过现有的消息分页接口只读地补到旧的锚点，再合并发布。它不删除旧窗口，也不重新发送动作。

**给嵌入 `@covel/events` 的宿主**

`createEventBus(store?, options?)` 只需要一个可选的 `EventStore`。它有两个异步方法：`saveEvent(record)`，以及按会话隔离的 `getEventById(sessionId, id)`。

- 记录类型 `EventStoreRecord` 随包导出。现有的 DataStore 可以直接传入；独立的宿主不用实现其他数据库方法。
- 只有超出 transport 帧上限的普通事件才进入有上限的持久化队列，供其他进程按引用读取；本地事件和内联帧不写入 `events` 表。SSE 补发仍读取内存缓冲区。`flush()` 等队列排空，但不保证 transport 已经送达。
- 特别大的 transport 帧，在保存成功之后只发送一个引用，接收方通过同一个存储读出内容。

进程间的 transport 帧必须带非空 `stream`，标识发送端的这一代状态；缺少它的帧会被拒绝。发布端应一起升级并重启。追踪事件按扁平 payload 读取：嵌套的 `data` 是普通数据，不会合并到顶层。旧的嵌套追踪需重新生成，才能按当前调试界面查看。

**会话代次与订阅隔离**

订阅事件的 JSON 信封新增 `sessionIncarnation`，它是 `Session.incarnation` 使用的公开相等性标记。创建会话时，宿主已把随机 nonce 存进 metadata；同 ID 重建会生成新 nonce。标记取该身份的 SHA-256，不暴露 nonce 或 owner 凭据，也不是授权令牌。

- 生产者在执行准入、事务写入或投影视图开始时捕获代次。异步任务和大事件引用保留这个标记，不能在发送时用当前会话重新标记旧负载。
- 服务端以 `requireSessionIncarnation: true` 创建 EventBus。没有标记、试图更换受众或重新标记的本地事件会记录错误并丢弃，不让已提交的写入变成请求失败；测试可以启用 `strictEmissions: true` 抛错。无标记的远端帧会被丢弃并触发 reset。独立宿主的通用总线可以有非会话事件，但它们不能进入会话 SSE。
- 订阅先登记有上限的事件缓冲，再读一次会话并验证 owner，通过后才 pin 补发状态。未授权请求不会占用或挤掉补发状态。connected、补发、实时帧和 heartbeat 不逐帧读库。补发只取这一代的事件。
- 删除通过同一 transport 发布带代次的内部 `session.invalidated` 控制事件。匹配的订阅立即关闭，topic 过滤不影响它。它不向客户端写出，也不在已删除的会话下保存审计行。调试注入端点拒绝这个保留类型。
- 跨进程只保证每个来源的顺序。任何代次不匹配的实时帧都被丢弃，订阅重读一次会话。仍是已验证的代次时，保留连接；会话已变或读取失败才关闭。复核期间的事件有上限地缓冲，匹配的删除控制仍立即关闭连接。
- transport 报告可能丢帧或发现顺序缺口时，订阅失效。PostgreSQL 在重新 LISTEN 时通知失效；发送 NOTIFY 的连接池正常回收不触发失效。实时阶段重读一次会话；仍匹配才发 reset，然后关闭。握手或补发期间发生 reset 则直接关闭，让重连重新验证。即使删除通知丢失，其他代次的内容仍不能通过相等性检查。

所有服务进程需要一起升级并重启，以发送带代次的事件。现有会话 nonce 可直接使用，无须重建数据库。

#### 事件 id 形态：`${epoch}:${seq}`（H-05/H-06）

每条订阅事件的 `id` 是 `${epoch}:${seq}`。它同时是 SSE 的 `id:` 行，也是重连时的 `lastEventId` 游标。

- `seq`：每个会话里单调递增的序号。
- `epoch`：服务端这个会话的“补发状态”**每次（重新）创建**时生成的一个字符串。进程重启、被 LRU/TTL 清掉之后重建，都会换一个新的 epoch。客户端只比较它**相不相等**，不解析它的内容。epoch 变了，就表示游标已经失效，需要重置。

解析用 `@covel/shared` 的 `parseSubscriptionEventId(id) → { epoch, seq } | undefined`。纯数字的 id 解析为 `undefined`，服务端一律用 `system.reset` 回答。

**pin 和容量**

- 订阅还连着时，这个会话的补发状态被“钉住”（pin），不会被清掉，也不会换 epoch。
- EventBus 的 `MAX_TRACKED_SESSIONS`（当前是 256）是可以被清掉的补发状态的目标容量，不是活跃订阅的硬上限。
- pin 在容量清理之前登记。当所有状态都有活跃的 pin 时，允许暂时超过这个目标，包括第 257 个不同的会话。
- 最后一个 pin 释放之后，这个状态重新可以被 LRU/TTL 清掉。之后的访问或容量压力会触发清理；释放本身不会马上清掉它。
- 连接数量仍然由上面的 SSE 额度限制。

#### `system.reset` 控制帧（H-05）

带 `lastEventId` 重连时，如果服务端没法从这个游标接上，它**不会只补一部分**，而是发一条**不带 `id:` 头**的 `system.reset` 命名事件。客户端收到之后要做两件事，再继续接收实时事件：

1. 把本地游标（`lastEventId`）换成帧里的 `cursor`。
2. 重新拉取权威状态。

```
event: system.reset
data: {
  "sessionId": "<sessionId>",
  "reason": "gap" | "epoch-change" | "transport-gap" | "publish-failed",
  "epoch": "<current server epoch>",
  "oldestSeq": <number>,   // oldest seq still in the buffer (0 when none)
  "latestSeq": <number>,   // newest seq emitted in this epoch (0 when none)
  "cursor": "<epoch>:<latestSeq>",  // the cursor the client adopts
  "timestamp": "<ISO8601>"
}
```

触发条件：

| `reason`           | 什么时候发生                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `"epoch-change"`   | 游标的 epoch 和当前的不一样。包括状态被清掉或进程重启之后换了 epoch，也包括无法解析的旧格式游标                        |
| `"gap"`            | epoch 一样，但环形缓存已经越过了游标（`afterSeq` 早于 `oldestSeq`），或者游标的 seq 比 `latestSeq` 还大                |
| `"transport-gap"`  | 跨 pod 的 transport 发现序号真的缺了一段，或者已经收到的大事件引用没法还原（记录不存在、读取失败，或接收端没有 store） |
| `"publish-failed"` | 提交方已经把数据保存了，但提交之后的事件发布失败                                                                       |

`transport-gap` 的细节：

- 每个 `(origin, session, stream)` 从 `seq=1` 开始校验。新 stream 的第一帧大于 `1`，或者接收状态被淘汰之后第一帧大于 `1`，都会按缺口处理。
- 出问题的那一帧之前的事件交付完、之后的事件交付之前，本地的补发缓存被清空并换 epoch。所有已连接的客户端收到 reset 之后断线重连。
- 接收端给每个 `(origin, session)` 只留当前 stream 的状态。发送方换了 stream，旧 stream 的状态就收回；旧 stream 还有等着前一帧的事件时，先交付它们并 reset。
- 接收状态最多 1024 个，满了先淘汰最久没收到帧、也没有等待中事件的状态。都在等待时，淘汰最久没收到帧的那个，先交付它等着的事件并 reset。
- 发送方每个会话最多有 256 帧等着发出。transport 一直不返回、超过这个数时，新帧直接丢掉并告警。接收方等到之后的帧时会发现缺了一段，按缺口 reset。

`publish-failed` 的细节：

- `finalizeExecution` 和会话提交管线在事务提交之后，逐个执行缓冲着的发布。发布失败不回滚数据。
- 服务端写入 trace 事件 `commit.fanout.failed`（`{ failedCount, totalCount, errors }`，`forwardToActionStream: false`，在 `/debug` 里可以看到）。
- 随后清空这个会话的补发状态并换 epoch。已连接的订阅流收到 reset 之后重连，并完整地重新读取。
- 触发这一回合的 `POST /api/actions` 流照常以 `execution.completed` 收尾，并带 `resync: true`。

这一帧和 `system.connected` / `system.heartbeat` 一样**不带 `id:` 头**，所以它不会改掉 `EventSource` 的 `lastEventId`。

**本地模型中继的流。** 这条流不属于会话，也不是事件总线的一部分：它把服务端要发往玩家电脑或局域网的模型请求交给浏览器，浏览器用 `POST /api/model-relay/requests/:id/*` 回答。事件和回答的格式见 [API 参考](./api.md#本地模型中继-1)，安全边界见[安全边界](../internals/security.md#local-model-relay)。

浏览器按顺序发送响应分块，每块最多 256KiB。没有进行中的 POST 时，即使模型暂停，已缓冲字节也会在 50ms 合并窗口内发出。慢速确认返回后才开始下一批合并窗口，使已缓冲读取可以合并。每个响应最多有一个进行中的 chunk POST。`204` 仅确认字节接收，不代表玩家可见进度或 runtime 完成。

取消信号会在读取和发送边界检查：即使预读取已完成，取消后也不会继续提交它的缓冲块或发送 `end`。已发出的 POST 可以结束，但其确认不会恢复已取消的传输。

### 转发的运行时内部事件（`/api/actions` 转发，已纳入 `CovelEvent`）

下面这些事件由服务端通过 actions SSE 流转发，用于调试和 trace。

- 它们是 `CovelEvent` 的成员，在 `COVEL_EVENT_META` 里标记 `forwardToActionStream: true`。
- 服务端的转发白名单 `FORWARDED_EVENT_TYPES` 完全从这份元数据**生成**，不是手写的集合。
- 网页端的 actions 处理器对这些类型明确地什么都不做，它们通过订阅通道驱动 `/debug` 的时间线。因为它们在联合类型里，新增同类事件时，前端的穷尽检查会强制你决定“处理还是忽略”。

| 事件                                                       | 来源                                                                                          | 用途                                                                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `runtime.skipped`                                          | `apps/server/src/routes/api/actions/turn-execution.ts`                                        | 框架在运行前跳过了 runtime；`reason` 是代码，如 `setup-incomplete`、`upstream-failed`、`input-missing`、`hook-failed`  |
| `character.upserted`                                       | `packages/runtime/src/commit/session-commit-emitter.ts`（`character.upsert` proposal commit） | 角色快照事件                                                                                                           |
| `tool.calling` / `tool.completed` / `tool.failed`          | TurnEmitter                                                                                   | LLM 工具调用 trace                                                                                                     |
| `domain-event.previewed`                                   | ToolExecutor（`emittedEvents` 成功后）                                                        | 服务端投影成 UI slot 预览；前端不直接消费，不代表领域提交                                                              |
| `llm.calling` / `llm.responded`                            | TurnEmitter                                                                                   | LLM 调用 trace                                                                                                         |
| `step.started` / `step.completed`                          | TurnEmitter                                                                                   | agent 工具循环每一步的开始和结束，见下面的 trace 负载表                                                                |
| `block.emitted`                                            | TurnEmitter                                                                                   | 块发出 trace                                                                                                           |
| `hook.fired` / `hook.aborted`                              | TurnEmitter                                                                                   | Hook 行为 trace                                                                                                        |
| `gateway.calling` / `gateway.responded` / `gateway.failed` | TurnEmitter（`withGatewayTrace`）                                                             | function-runtime 和扩展点提供方的 `ctx.gateway` provider 调用 trace（与 `llm.*` 对等）；失败时带服务商已报告的 `usage` |

`runtime.skipped` 是 actions 路由自己写进流里的，它在元数据里的 `forwardToActionStream` 是 `false`。

本页其他小节里讲到的这些事件，同样标记为转发：`ui.rendered`、`asset.progress`、`world.dimensions.changed`、`plugin-data.changed`、`character-schema.changed`、`dimensions.changed`、`dimensions.settlement.changed`、`ui.slot.changed` / `ui.slot.preview` / `ui.slot.cleared`、`turn.suspended` / `turn.resumed`、`job-status.updated`、`plugin.fault.latched` / `plugin.fault.cleared`。

**不转发到 `/api/actions` 的内部事件**

它们只写进 `trace_events`，并通过订阅通道下发，用来驱动 `/debug`：

| 事件                                                                   | 说明                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message.completed`                                                    | 提交前已接受的计算结果 trace（TurnEmitter）；不转发到 action stream，也不表示已提交或已向玩家展示，负载见下文                                                                                                                                                                                                                                                               |
| `ui.part.update`                                                       | `ui.render` proposal 提交后按每个 part 各发一条（`session-commit-emitter.ts`）；不转发到 action stream，网页端明确忽略，负载见下文                                                                                                                                                                                                                                          |
| `hook.rewrote`                                                         | Hook 改写了内容                                                                                                                                                                                                                                                                                                                                                             |
| `function.executing` / `function.completed`                            | function-runtime 的 handler 开始和结束（TurnEmitter），和 `recursive.*` 同类                                                                                                                                                                                                                                                                                                |
| `presentation.completed`                                               | 呈现结算状态、固定原因、来源和预算；不包含故事内容，见下文。                                                                                                                                                                                                                                                                                                                |
| `utils.fetch.calling` / `utils.fetch.responded` / `utils.fetch.failed` | 插件自带 wire 的 provider HTTP 调用（`ctx.utils.fetchWithRetry`，图像生成插件走的路径；由 `withUtilsTrace` 在 function-runtime / agent-guard 注入的地方包起来）。轮询可能很频繁，所以不进 action 流。负载只有 host / method / status / durationMs，**绝不包含完整 URL、query 或 api key**                                                                                   |
| `context.pruned`                                                       | 提示词组装、`PostContextAssembly` 之后，或循环请求重放或新增裁剪决定时发出。负载为 `{ runtimeId, pluginId, prunedMessageCount }`；循环请求还带 `truncatedToolResultCount`、`truncatedSummaryCount`、`elidedToolResultCount`、`collapsedStepCount`。后两项是本次请求应用的累计账本计数，包含重放；任一计数非零就发事件。只进 trace，同一 runtime 可多次发出                  |
| `context.compaction.failed`                                            | 历史压缩尝试失败时发出，负载是 `{ pluginId, extensionId, reason, consecutiveFailures }`                                                                                                                                                                                                                                                                                     |
| `story-context.selected`                                               | 读内核输入 [`story-context@1`](./plugins.md#story-context) 的 runtime 绑定输入时发出，本次有说明（纳入或省略）才发。负载为 `{ runtimeId, pluginId, runId, budgetTokens, usedTokens, included, omitted }`，每行是 `{ title, pluginId?, runtimeId?, tokens?, reason? }`。`io.concealed` 提供方的行只有 `title`（包的显示名）和 `reason`，不含说明正文和它写的标题。只进 trace |
| `commit.fanout.failed`                                                 | 见上文“`system.reset` 控制帧”一节                                                                                                                                                                                                                                                                                                                                           |
| `plugin.fault.counted`                                                 | 插件自身故障的计数 trace；不转发给玩家，固定提示由 `plugin.fault.latched` / `plugin.fault.cleared` 发出                                                                                                                                                                                                                                                                     |

补充：

- 历史压缩连续失败每满 3 次，同一回合另外发一条 `job-status.updated`（`state: "failed"`，`message` 是按会话语言写给玩家的说明），借用执行时间线对失败任务的显示方式。
- 如果请求仍然装不下，循环在调用 provider 之前返回 `context-overflow`，满足条件时尝试收尾；否则 runtime 以超限文字失败。

**隐藏内容的 runtime**

声明了 `io.concealed: true` 的 runtime，它的 TurnEmitter 事件在保存和转发之前，只保留不含内容的字段，并带 `concealed: true`：

- 保留：`runtimeId`、`pluginId`、`toolName`、`toolCallId`、`status`、`durationMs`、`usage`、`finishReason`、`seq`，以及步骤事件的 `step`、`stopReason`、`finalizer`、`retries`、`notes` 等。
- 移除：`messages`、`text`、`toolCalls`、`arguments`、`result`、`parsedResult`、`output` 等内容字段。

## 二、命令类型（CommandType）

下面各表的“命令”一列（`session.create`、`turn.submit` 等）只是这份文档里给请求起的名字，方便称呼。代码里没有叫这些名字的标识符，也没有 `CommandType` 这个类型；请求由“方法 + 端点”和 `type` 字段决定。

### 会话管理

| 命令              | 方法   | 端点                     | 响应                    |
| ----------------- | ------ | ------------------------ | ----------------------- |
| `session.create`  | POST   | `/api/sessions`          | JSON: `SessionRecord`   |
| `session.restore` | GET    | `/api/sessions/:id/view` | JSON: `SessionSnapshot` |
| `session.delete`  | DELETE | `/api/sessions/:id`      | JSON: `{ deleted }`     |

`SessionSnapshot.messages` 的每一项是 `SnapshotMessage`。玩家消息带 `actions`：这条消息提交的解析后行动（存储里 `metadata.actions`，形状同 `GET /messages` 的 `actions`），故事消息带 `segments`。其他消息没有这两个字段。

故事消息还可带经过校验的 `operationFailures: { count }`，与消息历史使用相同投影；同 ID 的恢复可补齐提示。完整字段规则见[消息历史](./api.md#get-apisessionsidmessages)。

`SessionSnapshot` 顶层的 `dimensions` 是[当前值的公开快照](./world-model.md#动态维度快照)。可选的 `dimensionSettlements` 是回执摘要。provider 和 recovery 的元数据由宿主绑定并校验。

准备计划的两类需求分开冻结在会话 metadata 中：`requiredContracts` 对应能力，`requiredDataContracts` 对应数据 `accepts`；世界准备通过公开计划的 `selection` 读取 `plugins` 引用。创建请求提交明确的插件 ID 与排除项，服务端独立冻结世界的 `contract:` 引用；缺少功能只通过安全的 `dataNotices` / `worldDataNotices` 告知玩家（见[接收规则](./world-data.md#data-receivers)），不阻止游玩。

> [!WARNING]
> 不兼容旧的 raw dimension 格式。受影响的开发期世界、会话和快照需要重建。

### 回合执行（SSE 流式响应）

`/api/actions` 接受的 `type` 是一个封闭的集合，由 `packages/shared/src/schemas/api-contract.ts` 的 `actionRequestSchema` 定义（服务端通过 `validateActionRequest` 校验）：

| 命令             | 方法 | 端点                                           | 响应                  |
| ---------------- | ---- | ---------------------------------------------- | --------------------- |
| `turn.submit`    | POST | `/api/actions` `type: "submit_actions"`        | SSE: ProtocolEvent 流 |
| `turn.start`     | POST | `/api/actions` `type: "start_session"`         | SSE: ProtocolEvent 流 |
| `turn.retry`     | POST | `/api/actions` `type: "retry_turn"`            | SSE: ProtocolEvent 流 |
| `runtime.retry`  | POST | `/api/actions` `type: "retry_runtime"`         | SSE: ProtocolEvent 流 |
| `runtimes.retry` | POST | `/api/actions` `type: "retry_failed_runtimes"` | SSE: ProtocolEvent 流 |

一共五种。玩家的发言、行动、斜杠命令和[交互响应](#交互响应)都是 `submit_actions` 里的行动，见 [api.md § submit_actions](./api.md#submit_actions)。其他取值一律返回 400 `Unsupported action type`，包括已经删除的 `send_message`、`execute_command` 和 `submit_interaction`。插件要发事件，请用内置的 `emit-event` 工具。

流里的每一帧外层是 `SseEnvelope`，见下文“四、SSE 信封格式”。

**`start_session`**

要求会话已经带有非空的 `activePlugins`（创建会话时选定）。空集合直接返回 400，不会变成“启用所有已注册的插件”。详见 [api.md](./api.md#post-apiactions)。

**`retry_turn`**

- 普通请求的 payload 是空的。它用当前已提交的上下文启动一个新的主循环回合，不带玩家输入。提交成功之后，玩家回合数加一。
- 恢复一个回答过交互的玩家回合时，它从那个回合在 `turn.started` 里记下的行动重新运行，回答不会再次提交。
- 它不恢复、也不重新生成历史回合。

**恢复没有完成的回合**

- 上表的五种动作都可以附加 `payload.recoverFromTurnId`，并且必须和服务端返回的原 action 描述一致。
- 客户端从 `GET /api/sessions/:id/execution` 读取只读的状态。刷新页面不会重新提交动作。玩家明确点了恢复重试之后，才用新的 requestId 发送。
- 恢复轮询在成功时每 3 秒检查一次；失败后等待 3、6、12、24 秒，之后最多每 30 秒一次，成功后复位。状态请求不叠加 HTTP 重试；页面隐藏时暂停，重新显示时立即检查，同一观察不会并发轮询。
- 服务端在会话锁里校验来源回合。开场恢复保留 continuation 的来源，不增加玩家回合数。
- 执行状态查询在发送回答之前，会复核通过鉴权的会话代次。查询期间会话被删除，或者用同一个 ID 重建了，返回 `409 session_incarnation_changed`，而不是新会话的 `retry` 输入。这个只读的检查不等待正在运行的长回合，也不自动重新提交动作。

**`retry_runtime`**

- 必须提供 `payload.runtimeId`。
- 明确给出的 `retryFromTurnId` 必须指向一个已提交、并且仍然属于当前故事的原回合，而且目标仍然处于失败状态。
- 不带来源时，按普通的 manual 调用处理。

呈现选择器的限定重试使用宿主核验的已提交公开来源；未提供有效来源的手动调用被跳过。已有付费呈现作业保留来源与剩余额度，见[呈现 runtime](./plugins.md#presentation-runtimes)。

**`retry_failed_runtimes`**

- 必须提供原回合的 `retryFromTurnId`，以及 1–20 个不重复的 `runtimeIds`。
- 在锁里合并这个来源已提交的恢复尝试之后，只有仍然失败、并且 active 的目标可以重跑。
- 同一个 action 按 stage / DAG 执行，统一提交，不重新计回合数。
- 批量恢复和带来源的单任务恢复，都只执行选中的目标。不允许事件订阅者、递归或后台分发把范围扩大。普通的、不带来源的 manual / plugin-RPC 行为不变。
- 原来的故事和已提交成功的非目标结果只作为上下文，不重复提交。
- 事件触发的目标拿回原回合投递给它的事件；只有来源结果为 `failed` 的目标能调用写服务。两条规则对单任务和批量恢复相同，见 [API](./api.md#批量恢复的边界)。
- 一个目标失败、另一个因为依赖被跳过时，两者都仍然待恢复。
- 整个回合中断、没有已提交的来源时，应该先恢复原来的 action。不能把 trace 里的“成功”当成已提交的数据。

**恢复时的 trace 和摘要**

- 每次恢复的生命周期 trace / SSE payload 都带着 `sourceTurnId` 和这次的 `runtimeIds`。`turnId` 保留这次尝试自己的身份。
- 客户端在收到 `committed: true` 的回合或执行终态，或者确认了已提交的产物之后，才更新任务的恢复状态，并保留原来的失败记录。事务回滚和中断不会清除原来的失败。
- 批量操作中断时，`retry` 描述保留同一组目标。`recoverFromTurnId` 的校验不允许改动这一组。
- 新的 scope 还带着服务端验证过的 `sourceCommitted: true` 和 `sourceFailedRuntimeIds`。旧的 trace 可以没有这两个字段。
- 失败摘要完整地包含来源账本里仍然失败的 ID，包括 inactive 的，不按所选目标的上限截断。
- 执行中的摘要是开始之前的情况。已提交的终态按这次真实的结果结算：成功的移除，失败和 skipped 的保留。回滚或中断时不变。空数组也会发送。
- 客户端用最新的摘要替换旧的集合。同一次尝试里，已提交的终态优先于执行中的摘要。这样有上限的 trace 快照不会漏掉没恢复的任务，也不会让旧的失败重新出现。
- 一个 ID 不在摘要里，不等于有一个可以显示的成功步骤。成功步骤仍然需要真实的执行和提交证据。

**`payload.inputMessageId`**

`submit_actions` 可以提供它。流程是：浏览器先保存玩家的输入，再把它的 ID 随动作发出。

| 情况                                                       | 结果                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| 同一个会话里有同 ID、同内容、未提交的 user 记录            | 服务端在最终提交的事务里接管它，保留原来的时间戳，并写入 `metadata.turnId` |
| 同一回合重复提交相同的输入                                 | 保留原记录                                                                 |
| 这个 ID 已经关联了别的回合、内容对不上，或者被别的会话占用 | 提交失败                                                                   |
| 没有本地记录                                               | 按这个 ID 插入                                                             |
| 没有提供 ID                                                | 由服务端生成                                                               |

- ID 不同、文本相同，仍然是两条独立的输入。
- 失败恢复保留原来的 `inputMessageId`，不会再生成一份输入的副本。
- 这个字段不适用于 steering 请求。
- 已有开发数据里的重复记录不会自动合并，需要重新创建受影响的会话。

**`payload.branchFromNodeId`**

`submit_actions` 可以通过 `branchFromNodeId` 指定新回合的父节点。若要改写已有子回合，同时把它的 ID 放进 `payload.beforeNodeId`。两者必须是同一会话中的直接父子节点。新路线从原回合开始前的状态出发，不继承父节点后来的修改。

任一动作请求都可以带顶层 `expectedBranchEpoch`，取页面所显示的路线版本。服务端在准入时以及取得执行锁后检查版本；路线已切换时以 `branch_changed` 拒绝，不在新路线上执行旧动作。收到 `branch.switched` 后，Web 会在一次读取中取得同一版本的分支摘要和视图，再一起替换页面。暂时读不到时保留旧内容并自动重试；确认新视图之前不能提交动作。

- 节点不存在或不属于当前会话时，返回 `error.occurred`，错误码为 `branch_node_not_found`。
- 需要切换分支且仍有待审批项或后台作业时，返回 `error.occurred`，错误码为 `branch_unsettled_work`，`details` 包含 `activeJobs` 和 `pendingApprovals`。拒绝时不会创建待审批项或写入消息。
- 历史改写仍先经过结算屏障，随后在锁内复核目标。只有目标仍然有效，才会丢弃剩余的未结算工作。失败或取消导致投影恢复时，`branch.switched` 会带上 `reason: "rewrite-rollback"`，客户端应以恢复后的视图替换临时消息。
- 传入 `discardUnsettled: true` 可取消旧分支的后台作业并清除待审批项。切换成功后，`branch.switched` 在新回合的 `execution.started` 前发出。

**聊天回合和插件调用的区别**

- 玩家发送的自然语言走 `/api/actions` 的 `submit_actions`（一个 `say` 行动），触发写故事的主流程。
- 输入框先用 `GET /api/sessions/:id/plugins` 返回的会话命令目录匹配斜线命令。
  - 已知的命令走 `/api/sessions/:id/plugin-rpc` 的 `{ kind: "command", commandId, input }`，不经过写故事的主流程。
  - 未知的命令按输入框原有的规则处理（普通空闲时作为 `command` 行动提交）。
- 声明了 command 的插件 UI 按钮使用 JSON-RENDER 的 `invokeCommand`，走 `/api/sessions/:id/plugin-rpc` 的 `{ kind: "command", commandId, args }`。它不经过写故事的主流程，并且和输入框命令共用参数校验、上下文、审批、handler 和 trace。
- 其他自定义的 UI action 才使用 `invokePluginAction`。

### 交互响应

| 命令           | 方法 | 端点           | 响应                                                                                                        |
| -------------- | ---- | -------------- | ----------------------------------------------------------------------------------------------------------- |
| `input.submit` | POST | `/api/actions` | `type: "submit_actions"`（带 `interaction` 的行动）的 SSE 流：`interaction.submitted`，随后是后续回合的事件 |

保存回答和开始后续回合是一次操作：同一把会话锁，同一个事务。见 [api.md § 玩家交互](./api.md#玩家交互)。

- `interaction.submitted` 外层的 `turnId` 是后续回合的 ID。
- 客户端用 `results[].values`（服务端保存下来的值）把表单标成已提交。
- 客户端用 `message` 画出玩家的气泡。`message.id` 是保存下来的消息的 ID，所以回合结束后刷新不会多出一行。

回答没有被接受时，流里只有一个 `error.occurred`。没有内容被保存，也没有回合开始：

| `code`                            | 含义                                                                                         | 客户端怎么做                                                                                                                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"form_rejected"`                 | 玩家填的值没有通过校验。`message` 是按会话语言写给玩家的文字                                 | `details.issues` 按字段列出每条原因（`{ field?, message }`，没有 `field` 的属于整张表单）。把每条消息显示在对应字段下面，聚焦第一个出错的字段；整张表单的错误显示在字段上方。保留玩家已经填的内容，不进入“执行出错”状态 |
| `"interaction_already_submitted"` | 这个交互已经被回答了（另一个标签页，或者一次回答丢失的提交）                                 | 不重发。从会话视图的 `submittedInteractions` 标记表单，并用 `GET /api/sessions/:id/execution` 观察那次提交开始的回合                                                                                                    |
| `"form_validator_failed"`         | 来源插件的表单校验器抛了错。`message` 是按会话语言写的固定文字，插件抛出的原文只进服务端日志 | 按普通错误显示。表单可以再次提交                                                                                                                                                                                        |

连接在流开始之后中断时，同样不重发：回合在服务端一直运行到提交，客户端通过执行状态轮询和会话视图恢复。

表单交互可选的 `notice` 字段显示在字段上方。

### 插件管理

| 命令             | 方法   | 端点                                  | 响应                              |
| ---------------- | ------ | ------------------------------------- | --------------------------------- |
| `plugin.enable`  | PUT    | `/api/sessions/:id/plugins/:pluginId` | JSON: `{ ok, activePluginIds[] }` |
| `plugin.disable` | DELETE | `/api/sessions/:id/plugins/:pluginId` | JSON: `{ ok, activePluginIds[] }` |

### 插件 RPC

action 和插件 command 的 scoped store 只读：handler 只能查询、计算并返回结果，没有写入方法。要写入插件数据，用 `runtime` 级调用触发一个 `trigger.type: manual` 的函数 runtime，写入经 proposal 事务提交。handler 失败沿用已有 `handler-threw` 与生产安全的 `500` 响应；不增加事件或状态形状，不产生玩家回合或故事附带操作通知。原有隔离操作失败的固定提示与隐藏错误规则不变。

这是给插件发“结构化指令”的统一通道。它同时承载三种调用：action 级、runtime 级和命令级。

- action 级和 command 级返回一次 JSON。
- runtime 级按 `manifest.execution` 分成 sync 和 background 两种回答。

| 命令         | 方法 | 端点                           | 响应           |
| ------------ | ---- | ------------------------------ | -------------- |
| `plugin.rpc` | POST | `/api/sessions/:id/plugin-rpc` | JSON 变体,见下 |

**请求体（action / runtime / command 三选一）：**

```json
{
  "kind": "action",
  "pluginId": "my-plugin",
  "action": "my-action",
  "payload": {/* ... */}
}
```

```json
{
  "kind": "runtime",
  "pluginId": "my-plugin",
  "runtimeId": "my-plugin/my-runtime",
  "payload": {/* ... */}
}
```

```json
{
  "kind": "command",
  "commandId": "dice-check:roll",
  "input": "/roll 2d6"
}
```

```json
{
  "kind": "command",
  "commandId": "dice-check:roll",
  "args": { "notation": "2d6" }
}
```

- `kind` 必填。服务端只看它来决定走哪个分支，不根据其他字段去猜。
- command 请求的 `input` 和 `args` 必须提供一个，而且只能提供一个。
- 服务端把两种写法整理成同一个 `RpcCommandInvocation`。所以日志和后面的 handler 都用 `commandId + args` 来识别同一个业务操作。只有 `source` 保留入口的差别：`composer`（输入框）或 `plugin-ui`（插件界面）。

**响应分支：**

| 状态码 | 成功 `status` / 错误 `code`                                                                          | 触发                                                                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | `ok`                                                                                                 | action / command 级成功，或 runtime 级 sync 模式成功                                                                                        |
| 202    | `approval-required`                                                                                  | community-trust 首次调用(action、command 或 runtime 级)                                                                                     |
| 202    | `accepted`                                                                                           | runtime 级 `schedule.background: true` 或 `expectsBackgroundFollower`，含 `jobId` + `turnId`；状态走 `job-status.updated` + `_runtime_jobs` |
| 400    | 通用错误信封                                                                                         | kind/字段组合、参数或 payload 校验失败                                                                                                      |
| 404    | `unknown_action` / `runtime_not_active` / `command_not_active`                                       | action 未注册 / runtime 未激活 / command 不在当前会话目录                                                                                   |
| 409    | `approval_scope_changed` / `session_not_active` / `session_deleting` / `session_incarnation_changed` | 等锁期间授权/会话代次变化，或 session 已暂停、结束、删除中；客户端应刷新后重新发起                                                          |
| 429    | `queue_full`                                                                                         | pending approvals 超过 cap                                                                                                                  |
| 500    | `runtime_execution_failed` / `background_enqueue_failed` / `turn_commit_failed`                      | sync 执行异常 / 入队失败(background 模式下 runtime 内部异常走 SSE,不进 HTTP)                                                                |

所有非 2xx 的回答都使用 `{ error, code?, details? }`，不返回业务的 `status`。

**两次授权**

没有可信来源隐式授权时，带延迟 `entry` 的社区插件 action 会连续返回两次 `approval-required`：

1. 先授权 `covel:plugin-server-code`（运行服务端代码）。
2. 重试之后，再授权真正的 action。

内部审批键不能用作普通 action 名，请求会被拒绝，见 [action 接口](./api.md#post-apisessionsidplugin-rpc)。

客户端逐个阶段显示审批，并重试原来的请求。同一个请求重复索取相同的 `(pluginId, action)` 授权时，客户端停止，并拒绝跨会话的审批回答。

一次 `submit_actions` 里的一批回答可以涉及多个来源插件，不限制阶段的数量。所有来源的 server-code 授权都齐了，才校验并原子保存。

**框架默认 action：** 见 [api.md](./api.md#post-apisessionsidplugin-rpc) 的“框架默认 action”小节。

恢复挂起的 runtime 也逐项请求缺少的授权。审批期间释放客户端的会话队列；切换会话或拒绝审批会停止重试并保留挂起项。见 [恢复接口](./api.md#post-apisessionsidsuspensionssuspensionidresume)。

### RPC Approval

社区插件的逐操作 RPC 仍需明确批准；[可信来源](./plugin-installation.md#可信来源)只免去代码和 `runtime:*` 的提示，不改变 owner/operator 检查。框架返回 202 之后，前端通过下面的接口读取待批准的项，并提交决定。

| 命令              | 方法 | 端点                                  | 响应                                     |
| ----------------- | ---- | ------------------------------------- | ---------------------------------------- |
| `approval.list`   | GET  | `/api/sessions/:id/approvals`         | JSON: `{ items: RpcApprovalPending[] }`  |
| `approval.decide` | POST | `/api/approvals/:approvalId/decision` | JSON: `{ ok, decision, scope, pending }` |

**Decision 请求体：**

```json
{
  "decision": "allow",
  "scope": "once"
}
```

| 字段       | 取值                                                                    |
| ---------- | ----------------------------------------------------------------------- |
| `decision` | `"allow"` 或 `"deny"`                                                   |
| `scope`    | `"once"`（默认，60 秒内使用一次）或 `"session"`（在这个会话里一直有效） |

详细的流程图见 [api.md](./api.md#rpc-approval-流程)。

每个待批准项和每次授权，都绑定服务端保存的会话代次和插件的撤销代次。撤销、禁用、删除，或者用同一个 ID 重建之后，旧的决定返回 `409 approval_scope_changed`。旧 Pod 内存里的授权也不能用在新的代次上。

## 三、查询端点

只读的数据获取，普通的 REST GET 回答：

<!-- prettier-ignore -->
| 查询 | 端点 | 响应 |
| --- | --- | --- |
| 会话列表 | `GET /api/sessions?worldId=` | `{ items: SessionRecord[] }` |
| 会话详情 | `GET /api/sessions/:id` | `SessionRecord` |
| 会话视图 | `GET /api/sessions/:id/view` | `SessionSnapshot`（messages/steps 为最近窗口 + 不透明 `messagesCursor`；`submittedInteractions` 为窗口内回合已回答的交互） |
| 消息列表 | `GET /api/sessions/:id/messages` | `FlatMessage[]`（全量） |
| 消息分页 | `GET /api/sessions/:id/messages/page` | `CursorPage<FlatMessage>`（游标） |
| 角色列表 | `GET /api/sessions/:id/characters` | `{ items: CharacterRecord[] }` |
| 插件列表 | `GET /api/sessions/:id/plugins` | `{ active[], available[] }` |
| 状态查询 | `GET /api/sessions/:id/state` | `{ tables }` |
| 插件数据 | `GET /api/sessions/:id/plugin-data/:pluginId/:ns` | `{ items[] }` |
| 世界列表 | `GET /api/worlds` | `{ items: WorldRecord[] }` |
| 执行追踪 | `GET /api/traces/:sessionId` | `{ events[], nextCursor }`（最近 5000 条，游标读更早的） |
| 追踪分页 | `GET /api/traces/:sessionId/turns/page` | `{ turns[], nextCursor }`（游标） |
| 服务健康 | `GET /api/health` | `{ status, version, bootId, timestamp, storage, vector }` |

模型能力查询可通过 `credentials=1` 和现有 `X-Slot-Config` 请求头，同时取得自定义连接的服务端凭据可用性。它仍是只读 JSON 查询，不发起模型调用，也不增加 SSE 事件；参数、校验和布尔响应字段见[模型数据库 API](./api.md#模型数据库model-db)。

## 四、SSE 信封格式

`/api/actions` 流里的每一帧都用同一个外层结构（`packages/shared/src/types/api-contract.ts`）：

```typescript
interface SseEnvelope {
  type: string; // event type, one of CovelEventType
  requestId: string; // id of the request that opened the stream
  traceId: string; // trace id
  sessionId: string; // session id
  turnId: string; // turn id
  flowId: string; // mirrors traceId
  seq: number; // sequence number, increases monotonically
  timestamp: string; // ISO timestamp
  payload: Record<string, unknown>; // event data
}
```

`/api/events/stream` 的帧用的是另一个结构 `ProtocolEvent`：`{ id, type, sessionId, turnId?, source?: { pluginId, runtimeId }, payload, timestamp }`。

## 五、前端事件路由

`handleSseEvent` 是回合内事件唯一的处理器。它在路由表 `SSE_EVENT_ROUTES` 里查事件类型，把事件交给对应的状态片段；表里标成 `"ignored"` 的事件不改动状态，不认识的类型只在控制台警告：

```
narrative.completed   → messages (completed); drops that runtime's draft
output.draft          → outputDrafts (replaces the runtime's draft)
output.retracted      → outputDrafts (revising: keeps the place; stopped: removed)
output.accepted       → outputDrafts (accepted, awaiting commit)
interaction.requested → messages (block)
event.emitted         → ignored (no client state)
interaction.submitted → handled by the caller that submitted the form: SUBMIT_BLOCK + player bubble (not through handleSseEvent)
execution.started     → executionSteps
runtime.started       → executionSteps
runtime.deferred      → executionSteps (pending, attached to the source turn by sourceTurnId)
runtime.completed     → executionSteps
runtime.failed        → executionSteps
job-status.updated    → executionSteps (background terminal state, by data.originTurnId)
execution.completed   → committed=true: finalize; committed=false: settle progress + executionError; both set executing=false and drop the turn's drafts
error.occurred        → executionError
```

## 六、传输层（真实形态）

这一节描述的是真实的实现。**没有统一的 transport 抽象层**，也没有可以替换的 Transport 实现。

通讯由下面几条**具体**的路径承载（对应“架构总览”的三类）：

| 方向            | 真实实现                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command（上行） | REST `POST`，硬编码 `fetch('/api/...')`（`apps/web/src/services/`）                                                                               |
| 回合内 Event    | `POST /api/actions` 的 data-only SSE，`fetch` + `ReadableStream` 解析（`apps/web/src/services/sse.ts` / `api/actions.ts`，信封 = `SseEnvelope`）  |
| 辅助 Event      | `GET /api/events/stream` 的命名 SSE，`fetch` 读流 + `lastEventId` 查询参数重连（`apps/web/src/services/subscription.ts`，信封 = `ProtocolEvent`） |
| Query（只读）   | REST `GET`，标准 JSON                                                                                                                             |

唯一真正的部署抽象在**数据层**，不在传输层：`apps/web/src/services/data-service.ts` 的 `DataService` 区分 `local`（浏览器的 IndexedDB）和 `remote`（服务器 API）。但它**只管数据的增删改查**。回合执行和上面两条 SSE 流，即使在 `local` 模式下也仍然直接连服务器。

### WebSocket 升级路径

升级到 WebSocket **不是**“换一个 Transport 实现”那么简单。上行和下行现在都直接写在上面那些 `fetch` 调用的地方。要上 WebSocket，需要在服务器和前端两边分别新增 WS 的处理和帧的编解码。

## 七、Debug trace events

内置 `TurnEmitter` 的诊断事件，保存和广播都是“尽力而为”：

- 存储接口同步抛错或异步拒绝时，仍然尝试广播。
- 广播抛错时，仍然等已经开始的保存完成。
- 投递失败时的兜底告警只包含事件类型、sessionId、turnId 和 traceId，不复制原始异常或 trace 正文。
- Hook trace 投递失败，不改变已经接受的策略结果，也不触发重复的 runtime 收尾。
- 诊断记录缺失不代表领域提交失败。

### Thinking output and continuation

**思考内容放在哪里**

`LLMResponse.reasoningContent` 是服务商给出的思考文本或摘要，和叙事内容分开。服务商给出时，适配器从下面这些地方取出它：

| 协议        | 来源                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| Chat        | `reasoning_content` 或 `reasoning`（DeepSeek 和 DashScope 用前者；groq、OpenRouter 和较新的 vLLM 用后者） |
| Responses   | `output[].summary[].text`                                                                                 |
| Anthropic   | `thinking` 块                                                                                             |
| Gemini 原生 | thought part                                                                                              |

- 加密或打码的状态和签名，永远不会被当成可显示的文字。
- 服务商没有返回可读的内容时，不显示思考面板。

**写在正文里的 `<think>…</think>`**

有些模型把思考直接写在回答里（Qwen3、DeepSeek-R1 和它们的蒸馏版，前面有一个把它当正文透传的网关）。

- 这部分会从 Chat 和 Responses 的文本里移出来，放进 `reasoningContent` 和 `reasoning-delta`。流式回答也一样。做法和 AI SDK 的 `extractReasoningMiddleware` 相同。
- 被流的分片切开的标签，会先扣住，等凑完整了再处理。
- 回答在一个思考块里被截断时，从那里到结尾都算思考。
- 这种思考不会回传给模型：它的 continuation 记录来源是 `think`，对同一个目标的后续请求只发送回答的文字，这也是这些模型期望的。

**Chat 协议回传思考时用哪个字段**

回传思考用的字段是由接口地址决定的，所以 Covel 不维护一张服务商名单：

- 一个以 `reasoning` 字段到达的回答，带一个 `providerContinuation`，里面记下了这个字段。
- 请求带着这样的 continuation，并且协议、模型和地址都相同时，每条 assistant 消息的思考都用 `reasoning` 回传。
- 否则用通用的 `reasoning_content`，它也是 AI SDK 的 openai-compatible provider 的默认值。
- groq 拒绝 assistant 消息上的 `reasoning_content`。

**界面上怎样显示**

- 会话记录和 DEBUG 页面把这段文字放在一个默认折叠的展开区里。
- 会话里的条目按来源回合和 runtime 分组，每次完成的模型调用一条，包括 function 插件的 gateway 调用。
- 实时的 action 事件和从保存的 trace 恢复出来的内容使用同一个身份（`turnId`、runtime、事件类型、`flowId`、`seq`），所以重放不会产生重复的条目。
- 重新加载会恢复本地可用的执行历史，以及服务端保留的 trace 窗口。
- detached 任务完成时会触发快照恢复。
- 思考内容在每次调用结束之后才显示。界面上逐 token 的流式显示不属于这份约定。

**`reasoning-delta` 和超时**

`LLMStreamEvent.reasoning-delta` 和 `text-delta` 都是 provider 内部事件。它们算作“服务商有动静”：

- 它计入首 token 超时；第一次输出之后，它也计入空闲超时。
- 文本、思考和工具调用事件，每一个都让空闲等待重新开始。所以一条一直在写的流没有总时长的限制。
- 服务商要求的退避时间不算在内：一次被限流或失败的传输尝试（HTTP 429 / 5xx，遵守 `retry-after`）之后，首 token 超时暂停；后面的尝试得到回答时，它重新开始计时。
- runtime 的期限和请求预算仍然适用。

**`providerContinuation`：工具续调时带回原生内容**

`tool-argument-delta` 报告活动，并在服务商提供时带上参数片段（`index`、`id`、`name`、`argumentsDelta`，或替换全部参数的 `arguments`）。gateway 换到下一个服务商之前发 `stream-reset`，之前的片段作废。完整调用仍然等待协议终态和拒绝检查之后才交给循环；即使完整工具块已到达，后续拒绝仍使本次调用失败。片段只用来生成故事草稿，不是工具结果，也不直接变成玩家正文。strict 选择与端点范围见[工具提交能力](./slots.md#tool-submission-capabilities)。

- 它按原顺序保存服务商原生的回答条目，包括签名和加密的思考。只在协议、模型和地址都相同时，用于工具续调。
- Gemini 原生的工具回合保留带 `thoughtSignature` 的、有顺序的 part。
- 一个 Gemini 原生的 continuation 进来时，协议没变但模型或地址变了，带签名的续调以 `CONFIG_ERROR` 失败。
- 换到另一种协议时，重新构建通用的历史，不回放 Gemini 的签名。
- runtime 带着这个不解释的字段经过流的完成、assistant 的工具调用消息和挂起的历史。用于显示和回答的 trace 负载只使用 `reasoningContent`。
- 请求的 trace 里可能包含回放的原生条目，因为它反映的是实际发出去的请求。

**参考**

这种分离参考了 [AI SDK 的 reasoning 流协议](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)和[各家 Responses 的续调做法](https://github.com/vercel/ai/blob/main/packages/openai/src/responses/convert-to-openai-responses-input.ts)。Covel 保留自己的 gateway，不增加 SDK 依赖。Gemini 原生请求的形状参考了 [Google generateContent](https://ai.google.dev/api/generate-content)、[thought signatures](https://ai.google.dev/gemini-api/docs/thought-signatures) 和 [AI SDK 的 Google 语言模型](https://github.com/vercel/ai/blob/main/packages/google/src/google-language-model.ts)。这些参考只指导已经实现的那一部分，不表示和 AI SDK 的功能完全对等。请求格式的行为还参考了[阿里云的 Chat API](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions)、[OpenAI reasoning](https://developers.openai.com/api/docs/guides/reasoning) 和 [Anthropic thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)。

### trace 事件的负载

这些事件使用标准的 SSE 信封，同时保存进 `trace_events`。它们由 runtime 的 `TurnEmitter`（`packages/runtime/src/trace/turn-emitter.ts`）发出，去两个地方：

- `trace_events`，供 `/api/traces` 读取接口和 `/debug` 检查器使用。
- 全局的 `EventBus`。`/api/actions` 的 SSE 路由再按 `FORWARDED_EVENT_TYPES`（由 `COVEL_EVENT_META[type].forwardToActionStream` 生成的集合）转发它们。

下表列出完整诊断负载。游戏流使用后文说明的不含正文的进度投影。

<!-- prettier-ignore -->
| Type | Payload |
| --- | --- |
| `tool.calling` | `{ runtimeId, pluginId, toolName, toolCallId, label, arguments, source, approvalStatus, skipped?: true, skipReason? }` |
| `tool.completed` | `{ runtimeId, pluginId, toolName, toolCallId, label, result, parsedResult, durationMs, approvalStatus, success: true }` |
| `tool.failed` | `{ runtimeId, pluginId, toolName, toolCallId, label, code, error, hint?, details?, durationMs, approvalStatus, success: false, skipped?: true, skipReason? }`  `code` 使用 `ToolErrorCode`；`error` 是完整消息，`hint` 是可选修正提示。错误码为 `invalid-input`、`not-found`、`ambiguous`、`refused`、`unavailable`、`timeout`、`conflict`、`cancelled`、`internal`。 |
| `domain-event.previewed` | `{ runtimeId, pluginId, toolCallId, topic, data }`。`emit-event` 校验成功后的临时显示信号；持久的业务状态仍然由正常的事件链提交 |
| `llm.calling` | `{ runtimeId, pluginId, slot, model, provider?: string \| null, messages, tools, attempt, startedAt, queueWaitMs?, streaming? }`。`slot` 是 runtime 请求的用途；生产环境的 gateway 在调用之前把它解析成 `model` / `provider`。不支持用途解析的自定义 adapter 可以不给 `provider` |
| `llm.responded` | `{ runtimeId, pluginId, text?, reasoningContent?, toolCalls?, usage, finishReason, durationMs, attempt, error? }`。`usage` 是 `{ inputTokens, outputTokens, cachedInputTokens?, cacheWriteInputTokens? }`，其中 `inputTokens` 是包含缓存读写的总输入，后两项是服务商报告的子集。不完整的 provider 响应按失败上报，不保留截断叙事。 |
| `step.started` | `{ runtimeId, pluginId, turnId, runId, step, maxSteps, toolCount, toolChoice, finalizer? }`。每个普通请求在 `PreStep` 后、`llm.calling` 前发出；单次收尾带 `finalizer: true`，仅提供提交工具，`toolChoice: { name: "submit-output" }`。 |
| `step.completed` | `{ runtimeId, pluginId, turnId, runId, step, durationMs, finishReason?, usage?, toolCalls, retries, notes, stopReason?, finalizer? }`。每个开始的步骤在全部工具事件后恰好关闭一次。`toolCalls` 为 `[{ name, success }]`，包括提交尝试；`retries` 为 `[{ attempt, reason }]`。`notes` 为 `[{ kind, count?, ignored?, reason?, attempt? }]`，kind 为 `output-rejected`、`submission-only`、`loop-perturbation`、`late-steering`、`tool-activated`、`tool-narrowed`，只含类别和计数。`stopReason` 只在终止步骤出现。 |
| `gateway.responded` | function-runtime gateway 的成功结果。文本和对象调用带 `{ runtimeId, pluginId, method, finishReason, usage, reasoningContent?, model?, provider?, durationMs }`，`model/provider` 是回退之后实际命中的目标。转写调用同样带可用的 `usage/model/provider`。旧的 trace，或者不支持这些元数据的自定义 gateway，可以没有它们 |
| `message.completed` | `{ runtimeId, pluginId, turnId, runId, content, len }`。仅进 trace，记录提交前已接受的计算结果，不转发为玩家叙事。 |
| `block.emitted` | `{ runtimeId, pluginId, proposalId, source, block }` |
| `ui.rendered` | `{ runtimeId, pluginId, proposalId, source, render, block }`。action 流和 `state` topic 发送相同的已提交负载；`block` 的 ID 和元数据来自提交结果 |
| `ui.part.update` | `{ runtimeId, pluginId, proposalId, part }`。`ui.render` proposal 提交后为 `parts` 中每一项各发一条；`forwardToActionStream: false`，仅进 trace 与订阅通道 |
| `hook.fired` | `{ event, hookName, pluginId, runtimeId?, targetId?, targetType, proposalType? }` |
| `hook.rewrote` | `{ event, hookName, pluginId, runtimeId?, targetId?, diff?, proposalType? }` |
| `hook.aborted` | `{ event, hookName, pluginId, runtimeId?, targetId?, reason, proposalType? }` |
| `command.invoked` | `{ invocationId, commandId, command, pluginId, action, source, canonical, raw, argv, args }`。输入框和 JSON-RENDER 使用同一个结构 |
| `command.completed` | `command.invoked` 的字段 + `{ durationMs, resultOk? }` |
| `command.failed` | `command.invoked` 的字段 + `{ durationMs, error }` |

`tool.completed` 表示执行器已接受工具结果，不表示 proposal 已提交。接受前取消只报 `tool.failed`；接受后的取消不再为同一调用发失败事件。工具 trace 或领域事件预览发送失败只告警，不把工具成功改为失败。没有执行的调用发出 `tool.calling` / `tool.failed` 一对事件，不发 `tool.completed`；两者都带 `skipped: true`、`skipReason`（`hook-aborted`、`suspended`、`terminated` 或 `aborted`）、`durationMs: 0` 和 `approvalStatus: "auto-allowed"`。它们只进入对话和 trace，不进入已执行工具记录、失败计数或 `step.completed.toolCalls`；concealed runtime 仍会剥除 `code`、`error`、`skipped` 和 `skipReason`。

游戏 action 流和普通状态订阅会移除 step/LLM/tool/hook/子调用/function/gateway 进度中的提示词、回复、参数、结果及审查细节。concealed 步骤移除 `toolCalls`，只为成功提交保留 `submissionAccepted: true`；它表示接受输出，不代表提交成功，收尾步骤也保留此标记。完整诊断仍保存在 trace 和显式 `topics=trace` 订阅中，遵守 concealed 与委托隐私规则，不能投影为玩家故事。`message.completed` 记录接受时刻；提交后的 `narrative.completed` 记录显示时刻。

**`command.*`**

- 由 action 级的命令分发器的 TurnEmitter 写进 `trace_events`，并发布到 `trace` 订阅 topic。`forwardToActionStream: false`，所以它们不会出现在游戏的 `/api/actions` 流里。
- 三个事件共用 `invocationId` 作为 `traceId/turnId`。
- 日志不保存 handler 完整的返回值，只记录终态、耗时和可选的 `resultOk`。

> [!WARNING]
> `raw` / `args` 会按设计进入 trace。命令参数里不能放 API key、凭据或其他秘密。

**负载的补充说明**

读取接口 `/api/traces/*`：

- 它不修改原始的 `payload`，另外给每条事件补上三样：保存下来的 `id`、这次回答里单调递增的 `eventOrder`，以及统一的 `diagnostic` 摘要。客户端可以直接用 `diagnostic.error` 找到失败，用 `diagnostic.prompt` 找到提示词的规模和正文的路径，不用按事件类型去猜 `payload` 里的字段。
- `eventOrder` 从 0 开始。它只表示当前这次 API 回答（全量结果或单页）里按时间排的记录顺序。它不是全局的数据库序号，不能跨页比较。
- `diagnostic.severity` 是 `info` / `warning` / `error`，错误优先。成功的 `llm.responded`、`gateway.responded`、`utils.fetch.responded`、`tool.completed`、`runtime.completed`、`function.completed` 耗时达到 1000ms 时标为 `warning`，并带 `diagnostic.warning = { code: "slow", thresholdMs: 1000 }`。
- `tool.*` 事件带 `diagnostic.tool` 摘要：name、callId、参数和结果是否可用、`payload.arguments` / `payload.result` 等内容的路径、success、durationMs。原始的参数和结果仍然只在 `payload` 里。

`llm.calling` 的时间字段：

- `payload.startedAt`（同时出现在 `diagnostic.startedAt`）记录真正开始请求服务商的时间。事件自己的 `timestamp` 仍然是 trace 行保存的时间。有些 adapter 为了先确认最终的 provider/model，会晚一点才写 calling 事件。判断耗时要结合 `startedAt` 和 responded 的 `durationMs`。
- `queueWaitMs` 是这次尝试实际等待框架并发槽的毫秒数。模型调用的 `durationMs` 从拿到并发槽之后开始算，包含读取回答流的时间。历史数据或不经过重试层的调用可以没有队列指标，不能把“没有”理解成 0。

runtime 的终态：

- 新执行的 runtime 终态，在 `PostRuntime` 和输出 / 取消校验之后发布：最终失败用 `runtime.failed`，最终成功或暂停用 `runtime.completed`。action SSE 把“跳过”对应成 `runtime.skipped`。
- 终态的 payload 保留 `turnId` 和 `runId`。它不等于事务提交成功。
- 回合提交成功、但某个可选 runtime 的写入被单独丢弃时，主回合在 `execution.completed` 之前给它补发一条 `runtime.failed`（带丢弃的原因）。客户端用它覆盖之前的 `runtime.completed`。
  - 和它一起丢弃的嵌套运行（`ctx.recursiveCall`）也各补发一条。载荷带被丢弃那次运行的 `runId` 和 `turnId`。
  - 客户端按回合和 runtime 显示一个步骤。所以同一个 runtime 在顶层的那次运行已经提交时，不为它被丢弃的嵌套运行补发，以免把已提交的运行显示成失败。
- 历史数据里 `runtime.completed` 的 `status: "failed"`、`turn.completed` 的 `committed: false`，仍然属于诊断上的失败。
- 一次 LLM 尝试失败、重试之后成功，失败记录仍然保留。界面应该把“已恢复的尝试”和任务的最终状态分开显示。

`llm.calling` 里的请求内容：

- 可以附带 `responseFormat`、`defaults`、`maxOutputTokens`，描述 runtime 请求的结构化输出和生成限制。实际发给服务商的请求在可选的 `providerRequests` 数组里。只提供自定义 LLM adapter、又没有实现观察入口时，这个数组不存在；这时不应该从逻辑消息去猜最终的请求。
- `providerRequests[]` 的格式：`{ schemaVersion: 1, provider, protocol, body, complete, omittedFieldCount, startedAt, durationMs, transportAttempt, statusCode?, failed? }`。
  - `body` 来自 HTTP adapter 序列化之后的 JSON，包括 adapter 加上的结构化提示、消息和工具的转换，以及参数覆盖之后的值。
  - 数组的顺序保留了目标回退和 HTTP 重试的先后。`transportAttempt` 在每个协议请求里从 0 开始。
  - 关联靠外层的 trace / turn / runtime / attempt 标识。它不新增领域写入，也不是恢复时的依据。
- 同一个 `providerRequests` 数组里，完全相同的请求体只保存一次。重复的项使用 `schemaVersion: 2`，用 `bodyRef` 代替 `body`，其余的尝试元数据各自保留。
  - `bodyRef` 是同一个数组里更早的、带完整请求体的那一项的下标（从 0 开始）。不允许引用链、向后引用或跨 trace 引用。
  - HTTP 观察回调仍然返回完整的 v1 请求，只有 trace 序列化时才去重。
  - 调试页兼容历史上的完整项，在查看和复制时解析引用。无效的引用显示为“不可用”，不去猜正文。
  - 逻辑消息和实际的协议请求仍然分别保留。
- 观察入口在 HTTP 返回或失败时报告。所以 `statusCode: 200` 只代表 HTTP 被接受，流式输出之后仍然可能失败。以 `llm.responded` 和 runtime 的结算为准。
- 文本流发出第一个片段之前，对应的 HTTP 请求内容就已经保存了。进程在 HTTP 返回之前退出时可能没有记录。trace 是尽力而为的，不保证崩溃时审计完整。
- `llm.calling.tools` 是 `Array<{ name, description, jsonSchema }>`。它由 `LLMToolDefinition.parameters` 转换而来，保留逻辑上的 schema；`providerRequests` 里是最终按协议写出的样子。
- `llm.calling.provider` 在直接调用 `generate` / `generateStream`、拿不到解析后的 provider 字符串的地方是 `null`。按用途路由的调用会填上 provider 名（`openai`、`anthropic`、`deepseek`、`qwen`）。

隐私边界：

- 不收集认证头、API key、provider 的 base URL 或配置对象。
- 任意额外的 metadata 只记录被省略的字段数量。
- 带查询参数、凭据或片段的资源 URL 被隐去，并标记 `complete: false`。
- 遇到不支持的版本、`complete: false`，或者外部资源已经失效时，离线工具必须报告“无法完整重建”。
- `complete: true` 只说明 JSON 请求内容是完整的。它不保证资源永久有效、HTTP 头可以重建，或者真实的模型结果是确定的。
- 请求正文沿用现有 trace 的敏感内容访问和留存规则。它包含玩家的文字，不能当成可以公开导出的脱敏日志。
- function runtime 的 `gateway.*` 仍然只记录形状，不扩大正文的收集范围。

### 子 agent 事件

`delegate-batch` 沿用现有工具/子 agent 事件。每个尝试项都有唯一 `subagentCallId`，`parentCallId` 指向外层 batch 工具，并在子事件中携带无内容的零起始 `batchIndex`，拒绝项也一样。完成顺序可以交错；子项完成仍须等外层工具成功才能接受，其终态事件不会因外层取消而重复发出。根执行委托用量按名额认领计数，不按事件总数。费用只累计已报告的叶子 `llm.responded` / gateway 用量一次，包括后来失败前已完成的步骤；子 agent 摘要与工具结果不增加计费调用。

[子 agent](./plugins.md#子-agent) 的一次运行发出 `subagent.*`。它们和 `recursive.*` 一样只进 trace（`forwardToActionStream: false`）。

<!-- prettier-ignore -->
| Type | Payload |
| --- | --- |
| `subagent.started` | `{ subagentCallId, parentCallId, parentRuntimeId, parentPluginId, runtimeId, pluginId, turnId }`。找到提供方、开始运行时发出 |
| `subagent.completed` | `subagent.started` 的字段 + `{ stopReason, durationMs, usage? }`。`usage` 是这次运行各步之和 `{ inputTokens, outputTokens }` |
| `subagent.failed` | `{ subagentCallId, parentCallId, parentRuntimeId, parentPluginId, turnId, code, error, durationMs, runtimeId?, pluginId?, stopReason?, cancelledBy?, fault? }`。`code` 是 `ctx.agents.run` 的错误码，`error` 是固定的说明文字。还没找到提供方就被拒绝（请求不合法、达到上限、没有或有多个提供方）时没有 `runtimeId` / `pluginId`。提供方因会话故障暂停而被拒绝时仍带它的 `runtimeId` / `pluginId`。`fault?` 是内核归因的 `"runtime"` 或 `"timeout"`。`cancelledBy` 是 `parent` 或 `player` |
| `subagent.writes-dropped` | 子 agent 的标识 + `{ count }`。正常情况下不会出现：子 agent 只有只读工具。万一有写入或事件，它们被丢弃并记下数量 |

- `subagentCallId` 是内核给这次运行分配的 ID，也是子 agent 各步 `step.*` 的 `runId`。`parentCallId` 是 `delegate` 工具调用的 `toolCallId`，或者调用 `ctx.agents.run` 的函数 runtime 的 `runId`。
- 子 agent 自己发出的 `step.*`、`llm.*`、`tool.*` 等事件照常保存，`runtimeId` 是子 agent 的，另外带 `subagentCallId`、`parentCallId` 和 `parentRuntimeId`。这些 ID 不算内容：`io.concealed` 的 runtime 隐去内容时，它们和 `cancelledBy` 一起保留。
- `delegate` 调用本身在调用方的 trace 里是普通的 `tool.calling` / `tool.completed` / `tool.failed`，`approvalStatus` 是 `auto-allowed`。

## Event bus lifecycle and client handler failures

**`flush()` 和 `close()`**

- `EventBus.flush()` 等超大事件的有上限持久化队列排空。它不等跨进程的投递，也不阻止新的事件。
- `EventBus.close()` 可以重复调用。它依次：停止本地的发出和远端的接收；在支持的地方取消订阅；清掉“等待缺口”的定时器；等没完成的持久化、有顺序的发布和已收到引用的读取结束；最后关闭它自己拥有的 transport。
- 关闭之后调用 `emit()` 会被忽略。
- transport 可以从 `subscribe()` 返回一个取消订阅的函数，并在自己持有资源时实现 `close()`。PostgreSQL 的实现通过这个生命周期释放它的 LISTEN/NOTIFY 客户端。
- 服务器的关闭顺序：先关 worker，再关 bus，最后关 bus 背后的存储。

**世界文件监听器**

- 世界文件监听器在 worker 关闭之前停止接收，并等已经接受的重新加载完成。
- 同一个物理世界目录的重新加载按顺序执行。所以一次较早的、较慢的加载，不会盖掉一次较晚的重新加载的结果。
- 如果某个生产者超过了排空的时间预算，关闭流程会让依赖保持打开，交给进程退出去处理。

**浏览器里的事件处理器**

- 动作流只暂停同一会话的后台订阅，暂停按会话计数。切换会话不会中止旧动作流或它的检查点提交；新会话的订阅可以立即连接。页面隐藏时暂停订阅，重新显示时恢复。
- 浏览器的订阅把每个事件处理器隔离开。
- 一个处理器同步抛错时，上报会话 id、事件 id / 类型和错误类型。它不记录事件的负载或异常消息，其他订阅者继续运行。
- 连接恢复和 `system.reset` 仍然从权威状态重建。只有一条处理器警告，不会改变补发的游标，也不会触发重试。

**批量通知**

- 批量的插件数据通知按 `(sessionId, pluginId)` 划分，即使一次 store 调用写了几个会话也一样。
- 事务里的通知先缓冲，到提交时才发出；回滚时丢弃。

**媒体解析的警告**

浏览器里媒体解析的警告写明会话、媒体 id，以及 HTTP 状态或错误类型。它不包含签名 URL 和异常消息，这样媒体访问令牌不会进入诊断日志。

### UI slot projection events

| 事件                                                      | 作用                                           |
| --------------------------------------------------------- | ---------------------------------------------- |
| `ui.slot.changed { slot, key?, value, revision }`         | 更新已提交的 UI 状态                           |
| `ui.slot.preview { slot, key?, value, revision, turnId }` | 暂时盖上某一回合的显示内容，不改变已提交的状态 |
| `ui.slot.cleared { turnId }`                              | 移除这一回合的预览                             |

- 这些事件同时转发到 action 流和后台订阅。
- 回合完成、失败和取消时，客户端也会清掉预览。离开会话或卸载会话宿主时，清掉该会话的整份 slot 缓存；回来时重读权威状态。同一会话内刷新不会清掉正在进行的预览。
- 给一个已经结束的回合迟到的预览会被忽略。明确地开始一次新的执行，允许同一个回合 ID 重试。
- 一个在更新的 SSE 事件之前发出的 GET，它的回答到达时不能覆盖那些更新。

客户端舞台退场仅暂存已显示的公开图片，不新增 `ui.slot.*` 事件或桥接载荷，也不改变 revision 顺序。槽位仍立即反映当前演员；动画与重置规则见[界面槽位](./ui-panels.md#stagecast1)。

## 来源执行快照

插件读“玩家这次输入了什么”时有两个值：

- `ctx.playerMessage`：当前这次执行的文本命令。
- `ctx.session.lastPlayerInput`：来源执行被接受之后记下的、最近一次结构化提交。形状是 `{ id, sessionId, turnId, formId, values, createdAt }`；没有提交时是 `null`。

关于 `lastPlayerInput`：

- “最近”按保存下来的 UTC `createdAt` 判断。时间戳相同时，按 `id` 的字典序决出先后，不依赖数据库的枚举顺序。
- `values` 只接受 JSON 数据。
- 表单可能来自更早的回合。使用它的插件要按来源标识来解释它，不要自动把旧的表单当成这一次的命令。

`turn-digest@1` 包含 `turnId/playerMessage/locale/narrativeText/toolCallSummaries/lastPlayerInput/runtimeResults`：

- `runtimeResults` 只列出记录那一刻、来源回合已经看到的 `runtimeId` 和状态（`success/failed/skipped/suspended`）。它不包含还没运行的使用者，也不包含其他回合的重试种子。
- 只有成功的故事和已接受的工具调用进入文本摘要。声明 `io.concealed: true` 的 runtime，其工具调用不进入 `toolCallSummaries`；`runtimeResults` 仍保留它的 ID 和状态。

快照怎样保存：

- 内核复制并冻结提交和摘要，在作业的事务里保存同一份来源快照。
- worker 恢复时用共享的 schema 校验它，不能重新去查最新的表单。
- 正常执行、manual 和 resume，各自在新的执行被接受之后记录一次。

> [!WARNING]
> 这份约定只支持当前格式。缺少新字段的旧作业和旧会话快照需要重建。

## 插件调用 trace

`plugin.service.completed` 是只进 trace 的事件，`forwardToActionStream: false`。

- payload 包含 `callId/parentCallId?/sessionId/turnId?/runtimeId?/toolCallId?/callerPluginId/providerPluginId/name/contract/durationMs/outcome/errorCode?`。工具发起的调用（包括 agent 导入的服务工具）带 `toolCallId`，对得上同一次工具调用的 `tool.*` trace。
- `errorCode` 是固定分类：`invalid-options`、`cycle-or-depth-limit`、`admission-error`、`unavailable`、`input-validation`、`invocation-error`、`output-validation`、`timeout`、`cancelled`。`input-validation` 表示提供方拒绝了输入。
- 扩展调用另外带宿主登记的元数据 `extension: { point, id, slot? }`。
- 不记录输入、输出、原始异常或私有的 `diagnosticScope`。

**怎样计数和计时**

- 输出的原始校验、归属处理 `attributeOutput` 和最终校验，都在同一次调用的完成边界里进行。失败记为一次 `output-validation`。
- 缓存命中不新增调用。
- 有真实 TurnEmitter 的执行复用它的 `traceId/retryScope/seq`，并等保存的尝试结束。`durationMs` 不包含 trace 的读写时间。
- 观察失败只发一条固定的警告，不改变插件的结果。
- 没有回合 emitter 的 UI 后台显示，只进入一个有上限的进程内窗口，不伪造回合的 trace。

**诊断事件不占补发缓存**

- 诊断用的 `trace` 事件在 event bus 上只实时发送。它们不占订阅的补发缓存，也不在 `events` 里重复保存负载。重连之后通过 trace API 读取诊断。
- 跨进程的大 trace 帧引用原来保存的 trace 行。普通的状态事件保留有顺序的补发和缺口检测。
- 一个只实时发送的 trace 引用丢失或读不出来，只记日志，不会让状态的补发失效。
- 状态事件的引用读取失败，仍然触发补发重置。原因：丢了它，使用者看到的已提交状态就不一样了。

## 插件视图的只读端口

声明式 [SessionMessages / SessionComposer](./ui-components.md#实时会话视图组件) 由宿主直接渲染，不使用此端口。输入复用 `submit_actions` 的玩家来源行动和现有交互协议，拒绝或忙碌时保留草稿；UI 回调不是插件 RPC，也不代表已经提交。

插件视图复用沙箱的 MessagePort：完整 `{ type: "state", value }` 在 `value.session` 中携带版本 4 投影：消息只含已提交的故事，还没提交的故事按玩家设置放在 `drafts`，没有故事追加通道。这不是新的 HTTP 或 SSE 端点。读取能力绑定插件 ID 与 spec + HTML 内容哈希，撤销后关闭页面。逐项声明、经校验的公开方法只返回安全结果。投影与授权规则统一见[插件视图](./ui-panels.md#插件视图)。

<a id="auto-advance-events"></a>

### 自动推进事件

网页端提交新输入时，先停止旧请求并等浏览器 checkpoint 完成，再发送已接收的输入。等待期间再次提交会显示会话忙碌提示，保留新的文字、字段和排队选择。提交调用返回未接收时，输入框不能清空草稿。

| 事件                        | 载荷                                                                                                                                                                  | 客户端处理                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `execution.round.completed` | `requestId`, `rootId`, `turnId`, `round`, `limit`，以及完成载荷 `runtimeCount`, `resultCount`, `durationMs`, `committed`, `error?`, `abortReason?`, `resyncRequired?` | 只结算指定执行的消息和步骤；保持请求运行 |
| `execution.advance`         | `requestId`, `rootId`, `phase: waiting \| running \| stopped`, `round`, `limit`, `turnId?`；停止时还有 `reason`                                                       | 显示或清除推进进度；不生成故事文字       |

根执行和 setup/开场也各发出一条 round 完成事件，自动轮从 `round: 1` 开始。顺序为：根执行 started → round completed → advance waiting → 下一轮 started → advance running → runtime/故事事件 → round completed；可重复下一轮，最后 advance stopped → 唯一一条请求终态 `execution.completed`。开场接力仍保留原来的未开始即停止标记。基础设施错误保留 `error.occurred` 路径；已开始请求仍收尾。没有开始执行的拒绝不产生 round 事件。

停止原因是有限枚举：`yielded-to-player`、`no-eligible-story`、`ambiguous-story`、`limit`、`disabled`、`player-stop`、`new-input`、`pending-input`、`session-unavailable`、`execution-failed`、`prerequisite-unavailable`。`pending-input` 表示有未解决的挂起，或玩家最后一条消息之后还有未回答的表单、选择或确认；玩家用输入代替回答的旧交互不再挡住推进，和界面的判断一致。原因不携带模型内容。到达上限或交还玩家是正常结束。后续失败只丢弃该轮未提交内容；终态 `resync: true` 汇总任意一轮的提交后发布失败。

setup 执行后的 `no-eligible-story` 不证明准备完成。客户端仍检查会话时钟；已尝试但未完成且没有待答交互时，即使消息列表为空，也显示[准备提示](./api.md#setup-runtime-控制重试--跳过)。

恢复状态的可选 `advance` 使用同一载荷；`unknown` 不证明完成。客户端按请求所有权处理事件，忽略旧请求收尾和倒退的进度。新事件不包含提示词、工具参数、操作摘要或 concealed 内容。前台所有轮共用一个故障计数身份：故障立即去重计数，干净结果等组关闭才清零；较新的后台结果不会被旧组清零。setup 不参与，后台任务继续独立计数。

## 委托的私有投影

角色 `intent` 只留在编排方的实时内存对话里。内核按已解析提供方与工具调用 ID 记录来源，过滤子模型 trace、父方 delegate 参数/结果、持久工具记录和父方后续 `llm.calling` 的对话副本；`/turns`、动作流及 trace API 读取过滤后的值。concealed 提供方的完整委托内容也如此。实时模型对话仍保留一一配对的工具调用和结果。完成工具直接转成输出时，普通角色只交付公开 segments，concealed 委托不交付内容。不会按任意业务 JSON 里的 `intent` 键猜测来源。

一旦执行中记录了私有委托，公开请求副本也会去掉各条消息的原生续接状态（`providerContinuation`）和推理（`reasoningContent`），防止其中重复的参数或私有结果外泄。上下文预算把工具步骤压缩成摘要时，内核保留每行的调用来源，公开副本只将私有调用对应的行替换为固定标记。模型收到的原生续接、推理和压缩摘要保持不变。

角色失败或名额拒绝沿用 `subagent.failed`，不增加 actor 事件族，不为隔离失败发 `runtime.failed` 或执行错误。故事可以提交；独立操作被拒时仍只有既有的固定 `operation.failed` 提示。调用方故意把私密内容改写为正文不属于此结构化投影保证。

## 创建身份与现有动作协议

创建请求的可选 seatRole 只决定新的人类座位；字段、默认与拒绝规则见[创建接口](./api.md#创建身份)。主持人允许导演指示/旁白/推进，旁观者只有推进。后续动作仍由服务端填写 source，沿用现有 execution.round.completed、execution.advance 和单一 execution.completed 生命周期；此选择不引入新事件或新调度器。

<a id="presentation-completed"></a>

## `presentation.completed`

呈现每次结算记录一条 trace 终态，不转发到 `/api/actions`，不生成玩家无产出通知。负载的宿主身份是 `pluginId`、`runtimeId`、可选 `runId` / `turnId` / `jobId`，来源是 `sourceTurnId` 和 `sourceExecutionId`；`status` 为 `updated`、`no-op` 或 `failed`。无产出总有固定 `reason`，代码见[呈现 runtime](./plugins.md#presentation-runtimes)。

```json
{
  "pluginId": "gallery-display",
  "runtimeId": "gallery-display/render",
  "sourceTurnId": "source",
  "sourceExecutionId": "execution",
  "status": "no-op",
  "reason": "budget-exhausted",
  "budget": {
    "calls": { "limit": 2, "used": 2 },
    "generations": { "limit": 1, "used": 1 }
  }
}
```

事件不含原始输入、自由原因、素材路径、回复或凭证。派发与缓存命中沿用 `gateway.calling` / `gateway.responded`，只记录方法和命中标志；提供方错误不进入呈现诊断。

## 沙箱会话页面协议

普通会话 webview 使用单一 MessagePort，公开投影为版本 4；`pending[].interaction` 和当前 frame 的不透明句柄替代原始 block，`input` 提供人类座位和当前可用行动。逐能力授权后，页面可请求玩家行动、交互回答、所属插件的手动 runtime、停止和所属面板导航。回复仅含固定安全结果，不传递执行内部对象。协议、上限、重放限制与失效规则的唯一字段表见[会话界面桥](./ui-panels.md#sessionprojection版本-4)。正常 HTTP/SSE 协议和服务端鉴权、提案提交保持原边界。

### 会话主题快照

`GET /api/ui-specs` 的只读 `theme` 数组提供已校验的静态外观。玩家选择使用设备 SettingsStore，不新增主题 action、RPC、SSE 或能力授权；现有页面写协议和内容授权保持独立。已有沙箱 `theme` 快照可携带对应会话的有效安全配色、明暗模式和包内容身份，以及宿主字体/圆角；不发送 CSS、资源清单、设置条目、宿主标记或会话 ID。无会话调用仍使用基础外观。详见[主题契约](./theme-packages.md#在会话中选择)。

## 沙箱区域生命周期

主视图和输入框共用已有公开会话协议；ready、固定 page-error、带递增 id 的 ping/pong 与关闭信号使用同一 MessagePort，没有新增 HTTP/SSE 通道。每个 frame 的租约和句柄独立，失效后不能发送投影、追加或回复；修改和审批授权还在凭据读取后、HTTP 派发前核对租约。应用脚本资源加载失败也发送固定 page-error，即使 HTML 和桥接脚本已成功加载。协议字段、可见性宽限与恢复规则见[页面失效与恢复](./ui-panels.md#页面失效与恢复)。
