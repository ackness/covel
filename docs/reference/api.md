# HTTP API

Covel 的服务器对外只有一套 HTTP JSON 接口。网页和桌面应用用的就是它，所以你不开界面，只发 HTTP 请求，也能玩完一整局。

这一页列出全部端点、请求字段、响应和错误码。写脚本、做自己的客户端、排查某个请求为什么失败时来查它。第一次用，先照[快速开始](#快速开始)跑一遍。

**在本机怎么调用**

- 地址：`pnpm dev:server` 启动后是 `http://localhost:3001/api/`。
- 请求体：JSON，带 `Content-Type: application/json`。
- 鉴权：默认的本机 personal 实例不检查会话 token；桌面配置和文件接口可能要求启动令牌。browser-private 与托管实例还检查会话或运维令牌，见[鉴权：Session owner token](#鉴权session-owner-token)。
- 回合不是普通的请求-响应：发消息、开局、提交选择都走 `POST /api/actions`，响应是一条 SSE 流。

**这一页怎么组织**

| 部分                                                      | 内容                                          |
| --------------------------------------------------------- | --------------------------------------------- |
| [概览](#概览)                                             | 存储后端、响应和错误的统一格式、鉴权          |
| [Personal configuration API](#personal-configuration-api) | 模型配置、服务器设置、provider key 是否已配置 |
| [快速开始](#快速开始)                                     | 用 `curl` 从建会话到多轮对话                  |
| [端点列表](#端点列表)                                     | 按功能分组的全部端点，每个一行                |
| [详细文档](#详细文档)                                     | 常用端点的字段、示例和错误码                  |
| [SSE 协议](#sse-协议)                                     | 事件类型和信封格式                            |
| [存储模式说明](#存储模式说明)                             | 三种部署方式、环境变量、配置文件端点          |

**按任务找端点**

<!-- prettier-ignore -->
| 我想…… | 端点 | 在哪一节 |
| --- | --- | --- |
| 确认服务器活着 | `GET /api/health` | [健康检查](#健康检查) |
| 列出、创建、修改世界 | `GET` / `POST /api/worlds`，`PATCH /api/worlds/:id` | [世界管理](#世界管理) |
| 建一局、列出、删除会话 | `POST` / `GET /api/sessions`，`DELETE /api/sessions/:id` | [会话管理](#会话管理) |
| 开局、发消息、提交选择 | `POST /api/actions` | [Turn 执行](#turn-执行) |
| 打断或引导正在跑的回合 | `POST /api/sessions/:id/abort`、`/steer` | 端点列表的“回合中控制（W4）” |
| 回答回合里弹出的表单或选项 | `POST /api/actions`（`submit_actions`） | [玩家交互](#玩家交互) |
| 查一局能提交哪些行动 | `GET /api/sessions/:id/action-kinds` | [行动类型目录](#行动类型目录) |
| 读聊天记录 | `GET /api/sessions/:id/messages` | [消息历史](#消息历史) |
| 读会话、角色和插件数据的数据库视图 | `GET /api/sessions/:id/state`、`/characters` | [状态查询](#状态查询)、[角色数据](#角色数据) |
| 给一局开关插件 | `PUT` / `DELETE /api/sessions/:id/plugins/:pluginId` | [会话插件管理](#会话插件管理) |
| 调用插件的手动功能 | `POST /api/sessions/:id/plugin-rpc` | [插件 RPC 通道](#插件-rpc-通道) |
| 批准或拒绝插件的请求 | `POST /api/approvals/:approvalId/decision` | [RPC Approval 流程](#rpc-approval-流程) |
| 读写插件自己的数据 | `/api/sessions/:id/plugin-data/...` | 端点列表的“插件数据（Plugin Data）” |
| 存档、分支 | `POST /api/sessions/:id/snapshots`、`/fork` | 端点列表的“Snapshot / Fork” |
| 订阅一局的实时事件 | `GET /api/events/stream?sessionId=...` | [事件系统](#事件系统) |
| 测试模型连接、让 AI 生成世界 | `POST /api/ai/ping`、`/api/ai/generate-world` | [AI 生成](#ai-生成) |
| 看一个回合里发生了什么 | `GET /api/traces/:sessionId` | [Trace 调试](#trace-调试) |
| 管理图片等媒体 | `/api/media/...` | [媒体管理](#媒体管理) |
| 安装插件或世界 | `/api/install/...` | 端点列表的“插件与世界安装（Install）” |
| 看或改配置 | `/api/config/...`、`/api/llm-config` | [配置信息](#配置信息) |

**请求体的基本检查**

- 要求 JSON 对象的端点，收到 `null`、数组或单个值时直接返回 `400`，不会进入处理逻辑。
- Lorebook 写入、模型列表和模型连通性测试使用统一的 JSON 读取错误：语法错误返回 `400 invalid_json_body`，非对象返回 `400 invalid_request_body`。
- 会话执行状态、引导、停止和世界数据同步找不到会话时返回 `404 session_not_found`。插件 RPC 的字段校验会指出字段名；客户端不要依赖错误文本。
- 审批决定先检查 `decision` 和 `scope` 是不是合法取值，通过了才会消耗那条待决审批。
- 事件注入先检查各个标识符是字符串、`payload` 是对象，然后才发布。

插件摘要新增 `acceptsWorldData`；世界计划新增 `selection.requiredDataContracts` 和安全的 `dataNotices`。创建由服务端推导需求并写入 `metadata.pluginSelection.requiredDataContracts`，不信任客户端提示；准备接口接收 `excludedPlugins`。过期创建返回 `409 world_data_create_plan_stale`，`details.reason` 为 `world_content_changed`、`world_files_changed`、`plugin_manifest_changed` 或 `plugin_authorization_changed`，分别指本世界记录内容、包文件、计划所用插件的注册身份或授权变化；诊断不带世界或插件 ID。详见[接收规则](./world-data.md#data-receivers)。

世界数据导入失败返回固定说明与 `world_data_import_failed`，开发模式也不返回作者诊断；详细原因只记服务端日志。

世界 API 的 `dimensions` 与 `metadata.dimensions` 是解析后的记录投影，不是 `world.yaml` 字段；现有 metadata 规范化入口检查定义，顶层值优先，空表明确清空。生成器的可携带结果使用 `packageContent.dimensions`；生成／修订 API 的 `done.world` 继续返回解析后的世界记录。详见[生成与导出](./world-data.md#ai-生成结果与文件导出)。

## 声明式插件的 API 状态

插件摘要（列表、详情和会话列表）必含 `executionMode: declarative | code | unknown`。`executionDiagnostics` 可选，只有包内文件、字段和原因；不公开宿主证明、绝对路径或提示词。GitHub 预览也带分类，`hasServerCode` 对 `code` 和 `unknown` 均为真。静态校验的 `summary` 带 `executionMode` 与 `executionDiagnostics`。

新鲜的 `declarative` 包可在创建、启用、普通/手动/事件执行、恢复和委托时跳过代码与 runtime 授权；托管会话仍检查 owner，但不要求专用于执行社区代码的 operator 权限。`approvalRequired: false` 只说明没有阻止当前选择的代码审批。`serverCodeApproved` 仅指真实显式或来源授权，绝不由声明式状态置真；没有真实授权就不返回 `serverCodeApprovedBy`。action/event 的独立审批保持不变。

文件变成代码或无法检查时立即失去豁免；没有独立有效授权则恢复 `202 approval-required` 或相应的拒绝。开发重载保留安装权限检查，可以不导入代码而发布待批准元数据。过期的代码/runtime 审批在包已变成声明式时返回 `409 approval_obsolete`，消耗待决项但不写 grant；刷新后重试操作。无需数据库迁移或删除会话数据，当前客户端和录制的摘要必须补上新字段。详细分类规则见[安装参考](./plugin-installation.md#声明式插件)。

## 概览

- **基础 URL**：`http://localhost:3001/api/`
- **协议**：HTTP JSON API（`Content-Type: application/json`）
- **服务器框架**：[Hono](https://hono.dev/)

### 存储后端

服务器把数据存在哪里，由环境变量 `STORE_BACKEND` 决定：

| 后端       | 值               | 用途                                                                                                                                                             |
| ---------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite     | `sqlite`（默认） | 桌面客户端和自部署网页版都用它，普通玩家不用换。文件位置由 `SQLITE_PATH` 决定（桌面客户端在 `<data_root>/covel.db`）                                             |
| Memory     | `memory`         | 测试，以及浏览器私有模式下的回合执行（存档在浏览器里；为以后的官方网页版准备）。进程重启后数据丢失                                                               |
| PostgreSQL | `pg`             | 给专业开发者和有特殊需求的用户，例如多进程部署、要接已有的数据库。需要 `DATABASE_URL`。和 SQLite 对外行为相同（多进程的限制见[多实例能力边界](#多实例能力边界)） |

相对数据库路径以服务端工作目录为准，`pnpm dev` 下是 `apps/server/`。没有路径配置且 Covel 主目录不存在时，回退到 `apps/server/data/covel.db`；完整的路径选择见[环境变量](./env-registry.md#plugin-extension-development-data)。

补充两点：

- 浏览器私有模式下，服务器用 `memory`，数据由浏览器里的 BrowserVault 保存。
- 用 `pg` 跑多个实例时，会自动启用 `pg_advisory_lock` 会话锁：不同 Node 进程不会同时写同一个会话。

> [!NOTE]
> `idb` 不是服务器的存储后端。它只在浏览器里用，给 MediaStore 和 BrowserVault 存数据。服务器部署只用 `memory`、`sqlite`、`pg`。

### 多实例能力边界

选 `pg` 之后，数据是共享的，一部分跨进程的协调也有了。但不是每种能力都会变成共享服务。

<!-- prettier-ignore -->
| 能力 | Memory / SQLite | PostgreSQL 多实例 |
| --- | --- | --- |
| 会话写入互斥 | 进程内的锁，按单进程部署使用 | 共享数据库的 advisory lock |
| 事件投递给 SSE 订阅者 | 只在当前进程内广播 | 通过 PG `LISTEN/NOTIFY` 转发 |
| 事件游标 | 同一进程内有效 | 只在发出它的实例上有效；换到别的实例时，客户端需重新读取会话，带旧游标订阅会收到 `system.reset` |
| 活跃回合的 `steer` / `abort` | 操作当前进程持有的执行句柄 | 仍然只在进程内有效 |
| 后台任务 `_runtime_jobs` | 能不能保住取决于存储后端 | 通过 CAS 和可续期的租约认领 |
| 媒体二进制数据 | 由单独的 `MEDIA_BACKEND` 决定 | `mirror` 存进 PG；本地媒体后端的文件不会自动共享 |
| 插件和世界包文件 | 在本机磁盘上 | 每个实例各有一份本机磁盘，包文件不会同步 |
| 玩家自带密钥（BYOK）交给后台任务 | 进程内的交接表 | 只在收下请求的那个实例里；别的实例认领任务时用不到 |
| 请求限流 | 进程内计数 | 每个实例各自计数，互不共享 |

PostgreSQL 一列的细节：

- **事件投递**：`LISTEN/NOTIFY` 初始化失败时，服务器拒绝启动，不会悄悄退回进程内广播。
- **`steer` / `abort`**：请求必须到达正在执行那个回合的实例。到了别的实例，就算数据库显示回合在执行，也返回 `409`。
- **后台任务**：包括 detached 的 stage，以及在后台运行的手动或事件触发的 runtime。实例正常关闭时，还没提交的任务放回队列，由下一个 worker 重跑。实例崩溃时，租约过期的 `claimed` / `running` / `committing` 任务会标成 `orphaned`，不会自动重放已经对外产生的效果。
- **插件和世界包文件**：包文件装在处理安装请求的那个实例的本机磁盘上。安装、更新和开发热重载（`POST /api/plugins/:id/reload`）都不会通知其他实例，Covel 也不会把包文件同步过去。世界包的记录写进共享数据库，但包目录只在安装它的那个实例上。会话启用了哪些插件存在数据库里，每个回合开始时，实例会按这份记录重新对齐自己的启用状态；这只对齐“哪些插件启用”，不会补齐缺失的包文件。某个实例没有装这个插件时，会略过它，该插件的功能在这个实例上缺失，回合照常进行。多实例部署要自己把同一份插件和世界包目录分发到每个实例；插件安装本来就要重启后端才生效，所以要逐个实例重启。
- **玩家自带密钥**：请求里带来的密钥只放在收下请求的那个进程的内存里，不写入数据库。后台任务入队时，这个进程为它放一份限时的交接记录（默认 5 分钟），任务因此能用这个请求的密钥执行。别的实例认领了这个任务，找不到交接记录，只会用服务器自己配置的密钥。服务器也没有可用的密钥时，这个实例不认领它，任务留在队列里。
- **请求限流**：限流是进程内的滑动窗口，每个 IP 每个路径每分钟计数，实例重启后清零。几个实例各算各的，同一个玩家实际能用到的额度大约是单实例额度乘以实例数。需要全局限流的部署，在负载均衡或反向代理一层做。限流怎样判断来源 IP，见[环境变量](./env-registry.md)里的 `TRUSTED_PROXY_IPS`。

所以，需要可靠地控制当前回合的部署，应当用单实例，或者保证一个动作和它的 `steer` / `abort` 请求被路由到同一个实例。实例退出后，内存里的执行句柄不能搬到别处；数据库共享，不代表另一个实例能接手正在跑的回合。

任务恢复的细节见 [Protocol](./protocol.md)。浏览器和服务器各自以谁的数据为准，见 [Storage Architecture](../internals/storage.md)。

### 响应格式约定

所有普通的 JSON 端点用同一套外层结构：

| 情况                       | 响应                                                 |
| -------------------------- | ---------------------------------------------------- |
| 查询、创建或替换单个资源   | 直接返回资源对象，外面不再包一层 `{ resource: ... }` |
| 查询集合                   | `{ "items": [...] }`                                 |
| 命令或删除，不产生独立资源 | `{ "ok": true, ... }`，其余字段只放有用的确认信息    |
| 聚合视图                   | 保留自己的字段，不是普通的资源列表                   |

- 集合带游标分页时，多一个不透明的字符串 `nextCursor`。取下一页时原样传回：`?cursor=<nextCursor>`。
- 聚合视图的例子：state 的 `tables`、trace 的 `turns`、UI spec 的 `slots`、LLM 配置的 `slots` / `providers`。

成功的状态码：

| 状态码         | 什么时候         |
| -------------- | ---------------- |
| `201 Created`  | 通常是新建了资源 |
| `202 Accepted` | 已接受，异步处理 |
| `200 OK`       | 其他成功的请求   |

失败一律用非 2xx 状态码，加上这个错误信封：

```jsonc
{
  "error": "string", // 必有：人类可读的错误消息
  "code": "snake_case", // 可选：稳定的机器可读错误码
  "details": {}, // 可选：结构化诊断（如 Zod 校验错误数组）
}
```

`error` 一定有。需要客户端按错误码分别处理的端点（如 `plugin-rpc`、`media`）会同时给 `code`。

这是 HTTP 错误格式。模型工具的公共结果不带 `ok` 字段：成功时是 `{summary?, data?, staged?}`，失败时是 `{error:{code,message,hint?}}`，见[工具](./tools.md#统一返回格式与错误码)；不要把 HTTP 的 `error` 字符串当成工具错误对象。

`code` 使用小写字母、数字以及 `_` 或 `-` 分隔符；插件选择错误会沿用 `missing-provider` 这样的求解器错误码。

几种全站统一的错误：

| 状态码 | 响应体                                                                 | 什么时候               |
| ------ | ---------------------------------------------------------------------- | ---------------------- |
| 413    | `{ "error": "Payload Too Large" }`                                     | 请求体超过上限         |
| 503    | `{ "error": "Session is busy, please retry", "code": "session_busy" }` | 等这个会话的执行锁超时 |
| 404    | `{ "error": "Session not found: <id>", "code": "session_not_found" }`  | 会话不存在             |

- **请求体上限**。超限的请求不会进入处理逻辑。带 `Content-Length` 的请求和不带它的流式请求用同一个额度。

  | 路径                                       | 上限   |
  | ------------------------------------------ | ------ |
  | 普通 API                                   | 1 MiB  |
  | `/api/install` 及其子路径、`/api/media`    | 20 MiB |
  | `PUT /api/sessions/:id/browser-checkpoint` | 64 MiB |

- **`session_busy` 可以重试，不是服务器故障**。任何路由等锁超时（PG 部署默认 30 秒）都返回它。比如后台在生成媒体，正常会持锁几分钟，这期间玩家的动作就会碰到它。监控里不要把它算成 5xx 故障。原始错误消息带着 sessionId 和内部模块名，只写日志，不返回给调用方。
- **`session_not_found` 对所有会话端点一致**。路径里带 `:id` 的会话端点，和把会话 ID 放在 query 或 body 里的端点，都返回同一个 `code`。
- **`plugin-rpc` 的 4xx / 5xx 也用这个信封**。它响应里的 `status` 字段只出现在 2xx 的业务结果里。
- **未知异常返回 500**。插件 RPC 和安装路由只在本地处理它们认得的错误：校验、授权、队列、HTTP 领域错误。其余异常交给全局处理器，日志里记下 method、脱敏后的 URL 和 stack。生产环境对未知异常只返回 `500 Internal server error`。文件权限错误和数据库错误不会被安装器改写成 400。
- **`200` 加 `ok: false` 不是 API 失败**。连通性探测和配置重载可能返回 `200 { "ok": false, "error": "..." }`，意思是“请求执行成功了，但被探测的东西不可用”。

### 鉴权：Session owner token

会话鉴权由[宿主配置](../internals/security.md#host-profile)决定。默认的本机 personal 实例不检查会话 owner token，依靠回环监听和 Host 检查；桌面壳配置了启动令牌时，配置和文件接口仍要求该令牌。生产环境的 MemoryStore 使用 browser-private 形态，即使 `DEPLOYMENT_TIER=self` 也检查 owner token。

**owner token 是什么**

`POST /api/sessions` 创建会话时，服务器生成一个猜不到的 owner token，放在响应的 `ownerToken` 字段里。它只在这一次响应里出现，服务器只保存它的 SHA-256 哈希。

框架私有的元数据不会出现在任何响应里：owner 哈希、approval / session incarnation、lifecycle 和 delete lease 等，在会话的增删改查、快照和 `/state` 的虚拟表响应里都会被去掉。

**各部署层级怎样检查会话 owner token**

| `DEPLOYMENT_TIER`     | 行为                                                                 |
| --------------------- | -------------------------------------------------------------------- |
| `self`（默认）/ 桌面  | 通常不检查。带了 token 也不校验。例外见下面的“生产 MemoryStore 例外” |
| `demo` / `commercial` | 强制检查                                                             |

`self` 和桌面（生产 MemoryStore 例外除外）靠网络边界保护：服务器默认只监听回环地址（`COVEL_BIND_HOST=127.0.0.1`，见 [env-registry](./env-registry.md)），并且只回答 `Host` 是 `localhost`、`127.0.0.1`、`[::1]` 或列在 `COVEL_ALLOWED_HOSTS` 里的请求，其他请求返回 `403 { code: "host_not_allowed" }`。

`demo` / `commercial` 的规则：

- 所有会话作用域的端点，token 缺失或不对时返回 `401 { code: "session_owner_required" }`。会话不存在时返回 404。
- “会话作用域”包括两类：
  - 路径里带会话 ID 的：会话增删改查、messages、traces、actions、plugin-rpc、steer / abort、SSE subscribe、snapshots、state 等。
  - 会话 ID 在 query、body 里，或者被间接引用的：approvals 的列表、撤销和决定，`POST /api/media?sessionId=`，`/api/worlds/:id/world-data/preflight`、`sync-data`、`sync-dimensions`，`GET /api/ui-specs?sessionId=`。
- 没有保存哈希的历史会话一律拒绝。
- `GET /api/sessions` 只对带运维 token 的调用方返回内容，其他人拿到空列表。
- `POST /api/sessions` 创建会话需要运维 token，缺失时返回 `401 { code: "operator_token_required" }`。
- `POST /api/sessions/:id/fork` 也会创建会话，所以问的是同一个问题：只带 owner token 不能分叉，要运维 token，缺失时同样返回 `401 { code: "operator_token_required" }`。

> [!NOTE]
> 创建会话要运维 token，这是“只有一个运维方”的门禁。完整的用户身份、租户隔离和配额还没有实现。

**生产 MemoryStore 例外**

即使 `DEPLOYMENT_TIER=self`，只要 `NODE_ENV=production` 而且实际用的存储是 MemoryStore（browser-private 形态，公开体验站用它）：

- 会话仍然强制检查 owner token。任何人都可以创建会话。
- 全局世界的创建、修改、删除、维度导入，以及服务端生成后保存，强制要求运维 token。
- 社区插件服务端代码的批准和激活、诊断信息（包括 `GET /api/provider-keys`）、模型数据库刷新、宿主配置接口、媒体清理，同样要求运维 token。服务端设置的写入一律拒绝。
- 列出服务商的模型和测试模型保持开放：访客用自己的密钥在设置页里做这件事。
- 没有配置运维 token 时，上面这些操作保持关闭。公开读取和合法的会话访问照常可用。
- 不做 `Host` 检查，`COVEL_ALLOWED_HOSTS` 会让启动失败。模型地址不能指向回环或内网地址。

这个判断看的是服务器实际注入的存储后端，不看请求参数，也不看可能和运行实例不一致的 `STORE_BACKEND` 环境变量。

**Token 提交方式**（三选一）：

1. `Authorization: Bearer <ownerToken>`
2. `X-Session-Token: <ownerToken>`
3. `?session_token=<ownerToken>` query 参数（给不能设置 header 的 EventSource / SSE 客户端用）

**运维 master token**

设置了 `COVEL_DESKTOP_REST_TOKEN` 之后，把这个值当作 Bearer token：

- 可以通过任何会话的 owner 检查。管理工具和 e2e harness 用它。
- 在托管层级，它还是下面这些操作的凭证：
  - 创建会话、分叉会话
  - 世界写入、维度导入
  - AI 世界生成
  - 模型探测和刷新
  - 查询 provider key 是否已配置（`GET /api/provider-keys`）
  - 激活 community 插件的服务端代码

community 插件的 ESM 代码会在服务器进程里注册全局能力，所以托管层级激活它时同时要求 owner token 和运维 token。这是目前“只有一个运维方”的信任模型，不提供多租户的代码沙箱。

`DEPLOYMENT_TIER=demo|commercial` 启动时如果没有配置这个 token，服务端会直接拒绝启动。这些规则都来自启动时定下的宿主配置，每条路由要什么见 [安全边界](../internals/security.md#host-profile)。

纯 Web 客户端可以在 **设置 → 高级 → 运维访问** 里输入或清除这个 token：

- 凭据只保存在当前浏览器的 `localStorage`。
- 只在上面这些需要运维 token 的同源请求里，以 `Authorization: Bearer <token>` 发送。
- 保存或清除后，客户端会重新加载，用新凭据重新取会话和世界数据。
- personal 的普通会话请求不要求 owner token；桌面配置和文件接口仍遵守上面的启动令牌门禁。生产 MemoryStore 按上面的例外处理。

**Web 客户端怎样保存 owner token**

自己写客户端时可以参考这套做法：

- 保存位置：按 sessionId 存在单独的 IndexedDB 数据库 `covel-browser-credentials` 里。不放进显示缓存、游戏 checkpoint 或设置导出。客户端不读取 localStorage 里旧格式的 token，用旧格式凭证的开发会话要重建。
- 创建：等凭证写入完成，创建操作才返回。同一个 ID 的创建如果有迟到的响应，不能覆盖另一个操作已经保存的新凭证。
- 读写都是异步的。`clearSessionToken(sessionId, capturedToken)` 在同一个事务里先核对、再删除捕获的那个 token。当前 token 未知或和它不同时，保留不动。
- 删除会话：HTTP 请求用同一份捕获的 token。请求成功，或者确认是 404，才清理凭证。鉴权失败和其他失败都保留凭证。清理失败不会撤销服务端的删除；之后再删一次得到 404 时可以重试清理。
- 重试与取消：同一个请求的传输重试沿用已经捕获的请求头。凭证存储失败不当作网络故障重试。读取凭证时被取消，就不再发出请求。

删除世界时的核验：

- 不管世界删除成功、部分失败，还是世界已经不存在，客户端都会核验这个浏览器里保存的会话凭证。
- 每个核验请求带上捕获的 owner token。只有会话 `GET` 明确返回 `404` 且 `code: "session_not_found"`，才按捕获的值清理。
- 服务端的会话列表可能隐藏会话，不能当作“会话不存在”的证据。凭证表也不另外记录会话属于哪个世界。
- 之前删掉的、或者在别的设备上删掉的会话，会一起回收。还存在的、鉴权失败的、无法确认的记录保留。
- 所有核验请求共用 3 秒的截止时间，不重试。
- 核验或清理失败不会改变世界删除本身的结果。核验失败的日志只报数量，存储读取失败只报通用诊断，都不含凭证、身份或响应正文。

创建会话后的核验：

- 创建响应必须带当前的 `incarnation`。
- 凭证保存后，客户端用刚拿到的 token 核验这个身份。这是为了处理“创建响应比世界删除的清理到得更晚”的情况。
- 确认会话不存在或身份变了：按捕获的值清理，并报告这次创建已失效。
- 无法核验：保留已经创建并保存好的凭证，记录诊断。
- 这些核验不是客户端和服务器之间的分布式事务。离线，或者之后在别处删除，仍然要等下一次操作才能确认。

**community server-code grant 是 session 授权、进程级生效**

玩家批准一个 community 插件运行服务端代码时，实际发生两件作用范围不同的事。

审批记录按 `(sessionId, session incarnation, pluginId, action)` 保存。`session incarnation` 是服务器私有的随机 nonce（历史会话用 owner token 的哈希代替），不会出现在 API 响应里。

它批准的动作是把插件的服务端代码 `import()` 进 Node 进程。ESM 模块只加载一次，entry factory 也只运行一次（按 pluginId 记住）。所以第一个批准这个插件的会话，就把它注册的 tool、RPC handler、media wire 装进了**进程级**的注册表。之后别的会话不用再批准，也能看到这些注册项存在。

因此边界分两层：

| 层面                                                | 作用域                                           |
| --------------------------------------------------- | ------------------------------------------------ |
| **代码加载 / 能力注册**                             | 进程级，一次性，不能撤销。任何一个会话批准就完成 |
| **调用（RPC dispatch / runtime 加载 / hook 执行）** | 每次仍然按发起请求的会话检查 grant               |

非声明式包在没有批准的会话里，过不了 `covel:plugin-server-code` 和 `runtime:<name>` 的检查，hook 也会被跳过（返回 `continue`）。

**revoke 边界**

`DELETE /api/sessions/:id/approvals` 和禁用插件，都会撤销授权。做法是：

1. 在会话锁内，轮换持久化的 session / plugin 授权代次。
2. 清掉当前进程里按会话缓存的 grant、一次性 grant 和待决的审批。

结果：

- 其他 Pod 即使内存里还有旧的 grant，也会因为代次不匹配而拒绝。
- 用旧的 approvalId 做决定，返回 `409 approval_scope_changed`。
- 撤销**不会**卸载已经导入的模块，也不会注销已经注册的 tool、RPC handler 和 wire。JavaScript 没有可靠的模块卸载办法。已经进了进程的代码要到重启才消失。
- 进程重启会清空全部易失的 grant（见 [Snapshot / Fork](#snapshot--fork) 一节）。

在“只有一个运维方”的模型下这可以接受：批准 community 代码，就等于信任它在本进程里运行。多租户隔离需要真正的代码沙箱，还没有实现。

> [!IMPORTANT]
> CORS（`CORS_ORIGIN`）只是浏览器策略，**不是鉴权**。真正的授权边界是 owner token、部署层级和回环监听。

CORS 只能阻止网页读取响应，所以另有一道写入来源检查：

- 对象：带 `Origin` 头的 `POST` / `PUT` / `PATCH` / `DELETE` 请求。
- 规则：`Origin` 不在允许列表里，且完整协议加主机也不匹配请求自身来源（来自 `TRUSTED_PROXY_IPS` 时按转发头解析；在明文 `http:` 服务端收到 `X-Forwarded-Proto: https` 或 `Forwarded: proto=https` 时，仅将同一 `Host` 的预期协议提升为 `https:`）时，在进入任何路由之前返回 `403 { "code": "origin_not_allowed" }`。
- 不带 `Origin` 的非浏览器客户端不受影响。

在 CORS 之前还有第二道检查，适用于所有方法的 `/api` 和 `/api/*`：`Origin` 去空格、不区分大小写后为 `null`，或者 `Sec-Fetch-Dest` 为 `iframe`、`frame`、`embed`、`object` 时，返回 `403 { "code": "foreign_request_refused" }`，不带 CORS 允许头。GET 和 OPTIONS 同样拒绝。不检查 `Sec-Fetch-Site`；普通 fetch、媒体和顶层文档请求照常工作。`/plugin-assets/*`、`/plugin-frame.html` 和应用主页面不受这道检查影响。

## Personal configuration API

这一节是模型配置和个人设置相关的端点。

**`GET /api/llm-config`** 返回当前生效的模型槽位。字段：

| 字段                           | 说明                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| 各槽位的 `serverKeyConfigured` | 布尔值，服务器是否为它配置了 key                                                                        |
| 各槽位的 `builtinDefault`      | 布尔值，当前模型配置是否来自内置默认；公开目录也返回，不包含配置路径                                    |
| `source`                       | `{ kind: "file" \| "builtin", path }`，配置来自文件还是内置默认                                         |
| `error`                        | 可选。加载配置时的错误                                                                                  |
| `envKeyOverrides`              | provider ID 列表。桌面端在“设置”里保存的 key 被服务器环境变量盖住时列在这里，“设置”会为它们显示一条提示 |

**`POST /api/llm-config/reload`** 重新读取配置文件。TOML 有效时就地生效。无效时返回 `ok: false`，继续使用当前生效的配置。

界面里的设置只是随请求带上的覆盖值，不会写进 TOML。

**托管层级（`demo` / `commercial`）的差别**

- 公开的 `GET /api/llm-config` 返回客户端启动需要的模型目录，省略 `source`、`envKeyOverrides` 和加载 `error`。`GET /api/llm-config` 和 `GET /api/presets` 仅在生效的内置配置使用服务商官方远程端点时公开 `baseUrl`。运维请求可读取诊断字段和自定义端点。
- 公开的 `GET /api/config/info` 返回 `isDesktop: false`、`requiresAuth: true`，路径字段都是 `null`。带运维 token 的请求能拿到完整的部署路径。
- 本机 `self` 和桌面端的响应不受影响。

### Server settings

“服务器设置”是由服务器自己执行的设置，也就是设置注册表里 `scope: "server"` 的条目，见 [`settings-store.md`](./settings-store.md)。

**`GET /api/config/server-settings`**

所有层级都能调用，不需要 token，里面没有秘密。它为每个服务器设置返回三样东西：当前生效的值、值的来源、现在写入会不会起作用。

```json
{
  "settings": {
    "diagnostics.traceRetention": {
      "value": "30",
      "source": "default",
      "settable": true
    },
    "trust.sources": {
      "value": [],
      "source": "default",
      "settable": true
    },
    "permissions.policy": {
      "value": {},
      "source": "default",
      "settable": true
    }
  }
}
```

| 字段       | 说明                                                                             |
| ---------- | -------------------------------------------------------------------------------- |
| `value`    | 当前生效的值                                                                     |
| `source`   | `env`（运维方的环境变量）、`setting`（保存过的值）或 `default`                   |
| `settable` | 环境变量固定了这个键时为 `false`。`demo` / `commercial` 部署里所有键都是 `false` |

`source` 是 `env` 时，`value` 可能是设置界面不提供给玩家的值。例如 `COVEL_TRACE_RETENTION_DAYS=14` 对应 `"14"`。

`trust.sources` 保存规范化的 GitHub `owner` 或 `owner/repo` 数组，默认 `[]`；`COVEL_TRUSTED_SOURCES` 覆盖它。`permissions.policy` 保存 L2 实例级能力策略覆盖对象（映射 `CapabilityKey` 到 `"allow"` / `"ask"` / `"deny"`，高风险能力禁止设为 `"allow"`），默认 `{}`，由 `COVEL_PERMISSIONS_POLICY` 覆盖。两者均仅 personal 形态可写，host profile 的 `server.settings` 决定权限；browser-private 和托管形态由运营者通过环境变量设置。语法与规则分别见[可信来源](./plugin-installation.md#可信来源)与[实例策略与持久化授权](../internals/security.md#实例策略与持久化授权)。

**`PUT /api/config/server-settings`**

请求体是 `{ "entries": { "<key>": <value> | null } }`。它保存每个值（`null` 表示删掉保存的值），返回和 `GET` 一样的响应体。

- 只在 personal 形态接受；browser-private 和托管形态均拒绝。
- 桌面外壳设置了 bearer token 时必须带上它，否则返回 `401 desktop_rest_token_invalid`。
- 一个请求里只要有一条被拒绝，就什么都不写。
- 保存的值在下一次提交或清理时生效，不用重启。

| 状态码 | `code`                          | 什么时候                                        |
| ------ | ------------------------------- | ----------------------------------------------- |
| 403    | `server_settings_operator_only` | `demo` / `commercial`，不管调用方带什么 token   |
| 400    | `invalid_server_settings_body`  | 请求体不是 `{ entries: object }`                |
| 400    | `unknown_server_setting`        | 某个键不是服务器设置（见 `details.key`）        |
| 400    | `invalid_server_setting_value`  | 某个值不符合该设置的 schema（见 `details.key`） |
| 409    | `server_setting_fixed`          | 环境变量固定了这个键（见 `details.key`）        |

**配置端点的其他规则**

- 配置文件系统出错、文件管理器启动失败，都交给全局错误处理器并写日志。生产环境的响应是通用的 500。
- 提交的 TOML 或代理配置无效时，仍然返回带具体诊断的 400。
- 已有的配置读不出来时，保留原配置，不当作“输入有误”。

**`GET /api/provider-keys`**

只返回 `{ providers: { [provider]: { configured: true } } }`，数据来自运行时当前的凭证表。任何 key 的原文或打码形式都不会经过这个端点，带了桌面鉴权的请求也一样。浏览器不会把这些服务器默认值导入到个人密钥里。

**桌面端的文件管理 API**

- `COVEL_HOME` 只用来选目录。
- 桌面端管理文件系统的 API 必须显式设置 `COVEL_DESKTOP_REST=1` 才启用。Electron 会提供自己的 sidecar token。
- 普通浏览器即使连到开启了这项能力的服务器，也仍然用自己 localStorage 里的设置。

## 快速开始

下面用 `curl` 走一遍完整流程：启动服务器，建一局，开局，对话几轮，最后删掉会话。

### 1. 启动服务器

```bash
# 安装依赖
pnpm install

# 启动开发服务器 (SQLite 默认后端, 端口 3001)
pnpm dev:server
```

### 2. 健康检查

```bash
curl http://localhost:3001/api/health
```

### 3. 浏览可用世界

```bash
curl http://localhost:3001/api/worlds
```

### 4. 查看可用插件

```bash
curl http://localhost:3001/api/plugins
```

### 5. 创建游戏会话

```bash
curl -X POST http://localhost:3001/api/sessions \
  -H "Content-Type: application/json" \
  -d '{
    "worldId": "mistport",
    "locale": "zh-CN",
    "plugins": ["pregame", "narrator", "codex"]
  }'
```

记下响应里的 `id`。它的格式是 `{worldId}-{uuid8}`，例如 `mistport-a1b2c3d4`。后面的请求都要用它。

### 6. 开局（激活插件并跑 setup）

回合只有一个入口：[`POST /api/actions`](#post-apiactions)。**没有**会话级的 `/turn` 端点。响应是一条只含 `data:` 行的 SSE 流，所以 `curl` 要加 `-N` 关掉缓冲。

```bash
curl -N -X POST http://localhost:3001/api/actions \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-001",
    "type": "start_session",
    "sessionId": "<sessionId>",
    "payload": {}
  }'
```

### 7. 执行第一个 Turn（玩家发言）

```bash
curl -N -X POST http://localhost:3001/api/actions \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-002",
    "type": "submit_actions",
    "sessionId": "<sessionId>",
    "payload": { "actions": [{ "kind": "say", "text": "我环顾四周，观察这个陌生的世界" }] }
  }'
```

### 8. 查看游戏状态

```bash
# 查看角色列表
curl http://localhost:3001/api/sessions/<sessionId>/characters

# 查看消息历史
curl http://localhost:3001/api/sessions/<sessionId>/messages
```

### 9. 继续对话

```bash
curl -N -X POST http://localhost:3001/api/actions \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-003",
    "type": "submit_actions",
    "sessionId": "<sessionId>",
    "payload": { "actions": [{ "kind": "say", "text": "走向远处的城镇" }] }
  }'
```

### 10. 提交玩家交互（如果 Turn 返回了 pendingInputs）

回合有时会停下来等玩家回答，比如让你在几个选项里选一个。这时把答案作为 `submit_actions` 里的一个行动提交，`kind` 用交互声明的 `actionKind`；没有声明时，选项用 `say`，表单和确认框用 `act`。`turnId` 和 `interactionId` 来自上一条 SSE 流。

```bash
curl -N -X POST http://localhost:3001/api/actions \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "req-004",
    "type": "submit_actions",
    "sessionId": "<sessionId>",
    "payload": {
      "actions": [
        {
          "kind": "say",
          "interaction": { "turnId": "<turnId>", "interactionId": "<interactionId>", "type": "choice" },
          "fields": { "selectedId": "option_1", "selectedLabel": "接受任务" }
        }
      ]
    }
  }'
```

### 11. 删除会话

```bash
curl -X DELETE http://localhost:3001/api/sessions/<sessionId>
```

> [!CAUTION]
> 这会删除这个会话和它的全部存档数据（消息、状态、快照等），不能恢复。

## 端点列表

这一节按主题列出全部端点，每张表后面是这组端点共用的规则。请求体、响应示例和错误码在后面的[详细文档](#详细文档)里。

### 健康检查

| 方法 | 路径          | 描述     |
| ---- | ------------- | -------- |
| GET  | `/api/health` | 健康检查 |

### 本地模型中继

| 方法 | 路径                                  | 描述                               |
| ---- | ------------------------------------- | ---------------------------------- |
| GET  | `/api/model-relay/stream`             | 浏览器的中继通道（SSE）            |
| POST | `/api/model-relay/requests/:id/head`  | 浏览器转回一个请求的状态码和响应头 |
| POST | `/api/model-relay/requests/:id/chunk` | 浏览器转回一段响应正文             |
| POST | `/api/model-relay/requests/:id/end`   | 浏览器告知正文结束                 |
| POST | `/api/model-relay/requests/:id/fail`  | 浏览器告知这个请求失败             |

只有共享形态的服务端回答这组端点，详见[本地模型中继](#本地模型中继-1)。

### 世界管理

<!-- prettier-ignore -->
| 方法 | 路径 | 描述 |
| --- | --- | --- |
| GET | `/api/worlds` | 列出所有世界的摘要（不含 `lore` / `dimensions`） |
| GET | `/api/worlds/:id` | 获取世界完整记录 |
| POST | `/api/worlds` | 创建世界；ID 已存在返回 `409 world_already_exists` |
| PATCH | `/api/worlds/:id` | 部分更新世界（支持顶层 `dimensions`，`metadata` 与现有值合并） |
| DELETE | `/api/worlds/:id` | 删除世界及其全部会话，规则见下文 |
| GET | `/api/worlds/:id/dimensions/export` | 导出世界维度（YAML / JSON） |
| POST | `/api/worlds/:id/dimensions/import` | 导入世界维度 |
| POST | `/api/worlds/:id/restore-package` | 把改过的包世界换回世界包里的版本 |
| POST | `/api/worlds/:id/sync-dimensions` | 作者和工具：把世界维度同步到指定的一个活跃会话 |
| POST | `/api/worlds/:id/world-data/preflight` | 只读地预演 worldData 导入 |
| POST | `/api/worlds/:id/sync-data` | 作者和工具：同步由导入器管理的 worldData 行，默认 dry-run |
| POST | `/api/worlds/:id/translate` | 用配置的模型为用户世界目录里的世界包增加一种语言版本（SSE） |
| GET | `/api/worlds/:id/gallery` | 列出世界包自带的图片（场景、立绘） |
| GET | `/api/media/library` | 玩家的媒体库（仅 `self` / 桌面端） |
| POST | `/api/media/library/delete` | 删除玩家选中的媒体，或所有没有会话使用的媒体 |
| GET | `/api/worlds/:id/gallery/:source/:file` | 读取 gallery 列表里的一张图片 |

几条补充：

- `POST /api/worlds/:id/sync-dimensions` 只处理指定会话受保护的 `_dimensions` 记录和导入账本，不写 lorebook；见下文的端点说明。
- `POST /api/worlds/:id/world-data/preflight` 构建 worldData 的导入计划但不写入，返回 diagnostics、计划写入的数量和目标摘要。
- `POST /api/worlds/:id/sync-data` 依据来源账本（provenance ledger）判断哪些行归导入器管理。
- `GET /api/worlds/:id/gallery` 让世界列表和世界详情在还没有会话时也能展示图片。
- `GET /api/media/library` 分页列出已存储的媒体、使用它的会话和可释放的空间。

#### 删除世界

`DELETE /api/worlds/:id` 的限制：

- 内置世界（`source: "file"`）返回 `403`。
- 文件世界按存储绑定和清单 ID 定位。找不到或有歧义时返回 `409 world_package_unresolved`。
- 托管层级（`demo` / `commercial`）和生产 MemoryStore 需要运维 token。

删除分几步进行：

1. 服务端短暂持有世界锁，记录“删除中”状态，然后释放世界锁。
2. 逐个走完整的会话删除流程：等待执行中的写入、运行生命周期钩子、清理媒体引用和进程内状态。
3. 删除世界记录和对应的文件包。

文件包先移出加载目录，再删除记录和文件。中断后的启动恢复规则见[世界安装](./world-installation.md#更新与数据保护)。

> [!NOTE]
> 底层 `DataStore.deleteWorld` 只删除世界记录。需要连带清理会话的调用必须走这个 API。

世界处于“删除中”时：

- 仍然可以读取。
- 世界 PATCH、维度导入、会话创建、fork 和 browser checkpoint 写入返回 `409 world_deleting`。checkpoint 同时检查原世界和目标世界。
- 启动加载和文件监听不会覆盖删除状态，也不会用等锁之前读到的旧数据重建已删除的文件世界。
- `metadata.worldDeletion` 由服务端管理。客户端不能通过世界写入或 checkpoint 设置或清除它。

锁的顺序：

- 服务端的创建、fork 和 checkpoint 写入按“会话锁 → 世界锁”提交。
- 世界 DELETE 不会拿着世界锁去等会话锁、后台执行或插件钩子。
- 浏览器私有模式的 Web Locks 是独立的客户端协议，有自己的锁顺序，见[浏览器私有工作区](#浏览器私有工作区)。

级联删除不是覆盖全部会话的一次数据库事务：

- 部分清理失败时，已删除的会话不恢复，世界保留一个可重试的标记。
- 再次 DELETE 会继续清理。普通的失败重试不会重复已完成的 SessionEnd。
- 运行中的 SessionStart 等生命周期钩子可能让删除返回 `409 session_lifecycle_busy`。
- 进程中断后遗留的删除租约，10 分钟后可由后续的 DELETE 接管。

### 会话管理

| 方法   | 路径                                     | 描述                                               |
| ------ | ---------------------------------------- | -------------------------------------------------- |
| GET    | `/api/sessions`                          | 列出所有会话（可选 `?worldId=` 过滤）              |
| POST   | `/api/sessions`                          | 创建新会话                                         |
| GET    | `/api/sessions/:id`                      | 获取会话信息                                       |
| PATCH  | `/api/sessions/:id`                      | 更新会话字段（`status` / `runtimeModelOverrides`） |
| DELETE | `/api/sessions/:id`                      | 删除会话                                           |
| GET    | `/api/sessions/:id/memory-index`         | 记忆索引用的向量模型，以及它是否还是当前配置的模型 |
| POST   | `/api/sessions/:id/memory-index/rebuild` | 用当前配置的向量模型重建记忆索引                   |

#### 会话身份 `incarnation`

会话列表、创建、详情和 PATCH 的响应都带 `incarnation`。它是同一条持久化会话的身份标记：

- 稳定、不透明。普通字段的修改不会改变它。
- 会话删除后用相同 ID 重建，会得到新的标记，即使创建时间恰好相同。
- 客户端只比较它是否相等，不从中推导业务含义。
- 它不授予权限，也不替代 owner token。
- 它由服务端从内部身份派生，客户端不能设置。内部 nonce 和凭据哈希不公开。
- 服务端会话必须已有持久化的 incarnation nonce。缺少该字段的开发期数据需要重建。

#### Web 客户端的显示缓存（远程模式）

这一段说的是 Web 客户端自己的行为，直接调用 API 的客户端可以跳过。

远程模式下，表单提交标记和历史执行时间线存在独立的浏览器缓存里（IndexedDB），不存在服务端。

缓存怎么确认归属：

- 每次缓存调用都带上界面当时的会话身份（`id`、`worldId`、`incarnation`）。
- 读取时、首次建立归属时、更换归属时，向服务端核对一次（多一次会话 GET）。已核验归属的显示更新直接存在浏览器，流式输出的每一段不会都去请求服务端。
- 所有操作都在 IndexedDB 事务里检查两件事：会话和世界的删除时序，以及缓存是否已经绑定到另一条同 ID 的会话。
- 响应里没有有效身份属于契约错误，缓存操作失败。
- 网络错误或鉴权错误不当作“会话不存在”，也不会用旧缓存代替服务端的数据。

缓存里存什么：

- 表单的增量在事务内合并。时间线保存的是显示快照。
- 远程和本地模式下，每个会话的时间线缓存最多保留最近 1000 条执行记录。更早的记录按首次写入的顺序移出。
- 本地和远程模式各用各的缓存表。远程模式只读当前格式（缓存库 v2，记录会话身份和世界归属），显示历史从当前会话重新积累。服务端的游戏状态不受缓存影响。

删除时怎么清理：

- 远程删除在发出服务端请求之前和之后，都会让相关的缓存操作失效。之后核对已缓存的会话，清掉已消失或被替换的记录。
- 世界只删除了一部分时，也清理已确认删除的那部分，并保留失败响应和仍然有效的缓存。
- 缓存出错不会撤销服务端的删除。之后的删除或缓存读取可以重试清理。
- 这套协调只用 IndexedDB，不需要 Web Locks。
- 会话在其他设备上被删除后，本浏览器在下次核对时清理。离线的浏览器不保证立即清除。

给前端开发者：`DataService` 的四个表单 / 时间线缓存方法要求调用方传入操作发起时的会话对象（`id`、`worldId`、`incarnation`），不能在异步等待之后重新推断归属。前后端按当前契约一起更新，不支持混合版本。

### 浏览器私有工作区

这两个端点是 Web `LocalDataService` 的内部同步协议，不是通用的远程存储 API。

- 只在 `STORE_BACKEND=memory` 的浏览器私有配置（browser-private profile）下可用。
- 鉴权和其他会话端点一样，使用 owner token。

新建本地存档时，客户端先 `POST /api/sessions` 在服务端创建会话（解析插件、导入世界数据、运行生命周期钩子），再请求 `browser-commit`，body 为 `{ actionId: "local:create:<sessionId>", baseRevision: 0 }`。服务端还没有这个会话的 head、且会话还没有完成任何玩家回合时，把当前状态导出为 revision `1`，客户端把它存成存档的第 1 版。浏览器不自己生成初始存档；之后任何一版上传都按整体替换处理，没有特殊的初始化分支。用同一个 actionId 重试会拿到同一个 commit。第一份导出失败时，客户端尽力删除刚创建的服务端会话。

从快照分叉时，客户端向新会话请求同样的首次导出，并带上 `/fork` 返回的 `forkSnapshotId`。服务端核对快照属于新会话、由这次分叉创建，并且玩家回合计数与新会话相同。这样即使源快照已包含玩家回合，新存档也能从 revision `1` 开始。

| 方法 | 路径                                   | 描述                                                                          |
| ---- | -------------------------------------- | ----------------------------------------------------------------------------- |
| PUT  | `/api/sessions/:id/browser-checkpoint` | body `{ checkpoint }`；事务性地替换临时 MemoryStore 工作区                    |
| POST | `/api/sessions/:id/browser-commit`     | body `{ actionId, baseRevision, forkSnapshotId? }`，导出下一版完整 checkpoint |

- 公开体验站的浏览器可以先向 `browser-checkpoint` 只发送 `{ revision, actionId }`。服务端检查会话归属和当前版本；返回 `unchanged: true` 时无需重传。返回 `uploadRequired: true`（没有匹配的副本或需要核对后台任务）时，再发送 `{ checkpoint }`。服务重启导致会话不存在时，浏览器先重建会话，再上传存档。普通玩家的上传用 `world: null` 引用服务端已有的世界，不改写共享目录。
- `browser-checkpoint` 拒绝过期的 revision，也拒绝 revision 相同但 head 不同的分叉。
- 整体替换时，会话元数据以浏览器存档为准（包括玩家的插件选择 `pluginSelection`）；服务端只保留自己的凭据和能力代次，例如 owner token 哈希与会话 incarnation。
- `browser-commit` 对重复的 `actionId` 是幂等的，返回同一个 commit。
- `SessionCommit` 的形状是 `{ baseRevision, revision, actionId, checkpoint }`。

#### 校验与错误

| 状态码 | `code`                             | 什么时候                                                                               |
| ------ | ---------------------------------- | -------------------------------------------------------------------------------------- |
| 400    | `invalid_checkpoint`               | checkpoint 结构不合法，包括 `checkpoint.messages` 里有重复的消息 ID                    |
| 400    | `invalid_checkpoint_scope`         | checkpoint 的 `sessionId` 和路径里的 `:id` 不一致，或 `profile` 不是 `browser-private` |
| 400    | `session_record_scope_conflict`    | 快照、挂起记录或世界导入账本的全局记录 ID 已经属于其他会话                             |
| 401    | `operator_token_required`          | 普通所有者通过 checkpoint 引用服务端还没有的世界（见下文“共享部署”）                   |
| 401    | —                                  | 排队期间会话的所有者变了                                                               |
| 409    | `browser_private_profile_required` | 服务端的存储不是 MemoryStore                                                           |
| 409    | `unsupported_browser_mutation`     | 有 durable detached job 时，上传删除或改写了执行域，或改变了会话身份                   |
| 409    | `world_deleting`                   | 原世界或目标世界正在删除                                                               |
| 409    | `browser_checkpoint_required`      | 还没有上传过 checkpoint，且本次请求不符合新存档或分叉存档的首次导出条件                |
| 409    | —                                  | revision 冲突、会话实例变了或会话正在删除                                              |
| 413    | —                                  | `browser-checkpoint` 的请求体超过 64 MiB                                               |

校验规则：

- 当前 `BrowserCheckpoint` 的 `schemaVersion` 是 `3`。其他版本直接拒绝。
- 边界上校验必填的会话时钟（session clock）、规范的 `origin` / `commitStatus` 和快照 schema。
- 所有外部记录用 Zod 校验结构。
- 顶层和快照内的会话域记录必须属于 checkpoint 的 `sessionId`，`world.id` 必须等于 `session.worldId`。违反时返回 `400`。
- `session_record_scope_conflict` 会回滚整个 checkpoint 写入。
- 重复消息 ID 的校验会指出重复项的 `messages[index].id`，并且在替换事务、删除原会话或写入世界之前就拒绝。这是 messages 表的身份规则，不要求不同记录域或快照里的历史引用使用不同的 ID。
- checkpoint 不能携带 provider key、owner token 或其他凭据。

两个端点都在拿到会话锁之后，重新验证所有者、会话实例和删除状态，然后才读取 revision 或幂等缓存。相同 ID 的新会话不继承旧实例的 revision、head 和 commit。

#### 请求体上限

- `PUT /api/sessions/:id/browser-checkpoint` 的完整 JSON 请求体上限是 **64 MiB**，其中包含全部消息、轨迹和快照。超过返回 `413`。
- 这个额度只给该路径的 `PUT`。`browser-commit` 等普通 API 仍然是 **1 MiB**。
- 协议不支持分块上传，所以完整的 checkpoint 必须放得进这个额度。
- Web 客户端在请求体达到额度的 80% 时提示玩家一次（每个会话、每次页面载入一次）。

#### 幂等重放缓存

- 每个会话最多缓存最近 16 个完整 commit，用于幂等重放。
- 会话删除成功时，该 API 实例持有的 revision、head 和所有重放 payload 一起释放。其他会话的重试缓存不受影响。
- 删除失败而会话还在时，缓存保留。只有数据确实删除了才清理缓存。

#### 有后台作业时上传 checkpoint

如果服务端已经有验证过的 head，并且存在 durable detached job，checkpoint 上传会保留服务端的作业、租约和执行结果，只接纳相对上次 head 的这些变化：

- 新增的用户消息；
- 会话的 `status` 和模型覆盖（model overrides）；
- 已授权的世界修改。

其他情况：

- 删除、改写执行域或改变会话身份，返回 `409 unsupported_browser_mutation`。
- 成功响应带 `reconcileRequired: true`，同一次上传的幂等重试也带。
- 客户端必须先持久化 `hydrate:<revision>` pending marker，再下载并应用对应的 browser commit，然后才能继续执行。
- 没有已有 head 的首次同步，以及服务端重启后的恢复，仍然由完整的浏览器 checkpoint 重建。

#### 共享部署

启用了会话所有者鉴权的共享部署，以及 production + MemoryStore 的 `self` 部署：

- 普通的 checkpoint 同步保留服务端已有的全局世界记录，忽略上传的世界内容。后续 commit 返回服务端的世界版本。
- 通过 checkpoint 创建或修改全局世界，必须另外持有运维 token。
- 普通所有者引用服务端还没有的世界时，返回 `401 operator_token_required`。checkpoint 里省略 `world` 内容也一样。

开发和桌面单用户模式下，世界照常随 checkpoint 同步。

浏览器在准备或恢复已有世界时会自动同步世界：

- 收到确切的 `401 operator_token_required` 时，保留服务端的共享世界，继续同步会话。
- 其他鉴权、网络和服务端错误照常返回给调用方。
- 创建服务端还没有的本地世界仍然需要管理员凭据。
- 显式的世界编辑 API 不会把“写入被拒绝”当成成功。

#### Web 客户端的协调（私有模式）

以下是 Web 客户端自己的行为，写给改前端的人看。

**一次动作的完整流程。** Web 私有模式按 vault 数据库和 session ID 取得跨标签页的 Web Lock，并在同一次持锁期间完成：

1. 恢复上一次遗留的 pending；
2. 持久化本次输入；
3. 上传 checkpoint；
4. 记录本次 pending；
5. 执行；
6. 下载 commit 并清理 pending。

- 普通的本地 checkpoint 修改和会话删除也用同一把锁。
- 排队期间已经失效的动作不会持久化新输入。
- 其他会话仍然可以独立执行。
- 页面关闭会释放锁，另一个页面可以接着恢复。仍由活跃页面持有的操作不会被提前导出成旧结果。
- 服务端单次请求的会话锁和 revision 检查，不能代替客户端这一整套协调。

**`actionId` 冲突。** 客户端的 `applySessionCommit` 拒绝同一个 `actionId` 携带不同内容的提交，抛出 `BrowserVaultConflictError`。调用方通过错误类识别冲突，消息中带有 `actionId`。这个本地错误没有 `code` 字段；HTTP 响应里的错误码由端点定义。

**世界锁和会话锁。** 顺序固定：先世界，后会话。

- 会话的创建、修改、删除和完整工作区操作，持有世界的共享锁。
- 世界字段修改、生成结果整条保存和删除，持有世界的独占锁。
- 不同会话仍然可以并行。世界修改会等正在执行的会话完成，避免 checkpoint 里的旧世界副本覆盖新数据。
- 删除世界时，先等已获准的会话操作全部结束，再枚举并清理会话。删除之后才排到的新建会话会重新检查世界是否存在，不存在就失败。
- 世界字段的 patch 在锁内合并最新记录。`saveGeneratedWorld` 是显式的整条替换。

**样例世界。** 浏览器首次打开时导入服务端目录中的世界。之后每次打开页面时检查目录，把此前未导入过的新世界加入本地列表。导入会跳过服务端用于运行浏览器存档的临时世界副本。

- 世界和已导入的 ID 在同一个事务里提交。多个标签页同时导入时，已有世界优先。
- 浏览器保留已有世界及其存档，包括已从服务端移除的世界。目录暂不可用时继续显示本地列表。
- 删除世界后，浏览器保留已导入的 ID。刷新只补入目录中新出现的 ID。旧版列表没有导入历史，升级后首次刷新可能重新加入此前删除的样例。
- 重置浏览器游戏数据会清理世界草稿和会话界面缓存，并删除整个 vault。页面重新加载后会导入当前目录。

**表单和时间线缓存。** 它们存在独立的缓存库里，不替代 checkpoint，也不替代游戏状态。

- 保存沿用世界 / 会话锁，排队结束后检查会话是否还在。迟到的保存会失败，不会重建已删除会话的缓存。
- 表单和时间线的保存在入队前复制输入。表单在事务内合并，时间线替换显示快照。
- 删除会话（包括删除世界时清理它的会话）会等表单和时间线缓存全部清理完。
- 缓存失败不会撤销已提交的游戏状态或会话删除。清理失败时在开发环境输出警告，再次删除可以重试清理。
- 远程模式不会因此得到本地 vault 的这套生命周期协调。

**运行环境。**

- 浏览器私有执行需要支持 Web Locks 的 HTTPS 或 localhost 环境。缺少这项能力时，在发送动作之前就报告工作区错误，不会降级成只在当前标签页排队。
- 锁只协调共用同一个同源 vault 的页面，不跨独立的浏览器，也不跨 origin。远程存储模式仍然由服务端协调。
- `LocalDataService` 的工作区回调提供已经持锁的输入 / 同步操作，调用方必须等这些操作完成。不要在回调里再调用会去拿本地世界锁或会话锁的公开方法。

### 会话快照

| 方法 | 路径                      | 描述                                                         |
| ---- | ------------------------- | ------------------------------------------------------------ |
| GET  | `/api/sessions/:id/view`  | 获取会话聚合视图，用于客户端恢复和重连                       |
| GET  | `/api/sessions/:id/turns` | 列出持久化的回合执行记录（`turn_results`），返回 `{ items }` |

`GET /api/sessions/:id/turns`：

- 每项带 `commitStatus` 和 `origin`。
- `runtimeResults[].operations` 列出这个 runtime 通过[写服务](./plugin-extensions.md#写服务)暂存的操作和它们提交后的状态（`committed` / `failed` / `discarded` 及原因），形状见[操作记录](./transactions.md#操作记录)。没有调用写服务的 runtime 没有这个字段。
- `?limit=n` 的上限是 500。
- 声明了 `io.concealed` 的 runtime，结果里的 `output` 和工具参数 / 结果会被清空。它的操作记录（包括它作为子 agent 记在可见调用方结果上的操作）去掉 `request`、`result`，`summary` 换成固定文字。
- 这是一条很薄的路由，主要给真实模型验证工具（见 [用真实模型验证](../ship/real-model.md)）使用。

`GET /api/sessions/:id/view` 有几点要知道：

- **只含最近窗口。** `messages` 最多返回最近 80 条消息。服务端从最近 600 条 trace 事件中构建 `executionSteps`。
- **按分支恢复。** `executionSteps` 保留当前节点及其祖先的回合，以及在当前 `branchEpoch` 启动的回合。切换分支后，旧 epoch 的失败或中断回合不会出现在 `execution` 中。
- **故事消息带 `segments`**，形状和 [`GET /messages`](#get-apisessionsidmessages) 相同，舞台据此显示每段的说话人。
- **玩家消息带 `actions`**：这条消息提交的解析后行动（`SnapshotMessage.actions`，和 `GET /messages` 的 `actions` 相同）。恢复后的聊天据此显示“角色名 · 类型名”署名；没有记录行动的旧消息没有这个字段。
- **向上翻页。** 视图带一个不透明的 `messagesCursor`。前端向上滚动时，把它原样作为 `?cursor=` 传给 `GET /api/sessions/:id/messages/page`。
- **窗口外的旧回合**不渲染执行时间线。
- **会话时钟。** 视图内嵌的 session 对象带有和会话 API 相同的必填时钟：`phase`、`completedPlayerTurns`、`setupRuntimes`。恢复和重连只以这些字段判断进度。
- **事件游标。** `eventCursor` 是读视图之前这个会话最新的订阅事件 id（`${epoch}:${seq}`）。第一次订阅用它接上视图，见[订阅流的连接过程](./protocol.md)。

视图的 `submittedInteractions` 列出玩家已经回答过的交互，形状是 `{ turnId, interactionId, values }[]`。`values` 是服务端保存的值。

- 只返回 `messages` 窗口内的消息所在回合的回答（按消息的 `turnId`，或表单块自己的 `meta.turnId`）。它的用途是给窗口里的表单块打标记。更早的表单随历史分页载入，按位置视为已回答。
- 答案和它的后续回合在同一个 `submit_actions` 请求里保存和开始。所以列在这里的交互一定已经有回合跟上。
- 客户端把对应消息里的表单标成已提交并回填，不再发送。
- 刷新、换设备或在第二个标签页打开，看到的都和提交的那个浏览器一致。浏览器自己的缓存只在提交和下次恢复之间有效，以服务端记录为准。
- 提交的响应丢失时，客户端从这里得知答案已经保存，并通过 `execution` 状态观察那个回合。

恢复已有会话时，如果最近窗口和已加载的消息不重叠：

- 客户端用同一个 `/messages/page` 接口向旧锚点补读，再把连续的窗口合并起来。
- 中间页不会被当作全局最旧的一页，旧历史和它的分页游标不会被覆盖。
- 补读失败时保留旧窗口并提示，重试只做只读恢复。
- 这种补读不需要新的 API，也不会重发回合。

### 刷新与未完成回合恢复

`GET /api/sessions/:id/execution` 返回 `SessionExecutionStatus`，说明这个会话现在有没有回合在跑。它使用和其他会话端点相同的归属校验。`GET /api/sessions/:id/view` 的可选字段 `execution` 给出同一份状态。

| 字段          | 说明                                                                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state`       | `idle`、`running`、`completed`、`failed`、`interrupted` 或 `unknown`                                                                                                                                                            |
| `turnId`      | 可选                                                                                                                                                                                                                            |
| `requestId`   | 可选                                                                                                                                                                                                                            |
| `startedAt`   | 可选                                                                                                                                                                                                                            |
| `origin`      | 可选，`player` 或 `continuation`：这个前台动作属于玩家回合还是开场延续，重试按它决定怎样重跑。它不是执行来源：重跑 runtime（`retry_runtime`、`retry_failed_runtimes`）时，回合结果的 `origin` 是 `manual`，这里仍是它所在的流程 |
| `abortReason` | 可选                                                                                                                                                                                                                            |
| `retry`       | 可选，`{ type, payload }`，玩家显式重试时使用。`type` 是 `submit_actions`、`start_session`、`retry_turn`、`retry_runtime` 或 `retry_failed_runtimes`                                                                            |

这个接口不会去等长回合的锁。PostgreSQL 下用非阻塞的 advisory lock 探测：

- 另一个进程还持有锁时，返回 `running`，这时可能没有回合标识。
- 锁连接池在很短的等待（200 毫秒）里给不出连接时，返回 `unknown`。这表示服务端没能检查，不知道有没有回合在跑；它不会因为没查到记录就报 `idle`。

客户端把 `unknown` 当成回合可能还在跑：不提供重试，保留已提交的故事，也不把步骤标成结束。它隔一段时间再查，间隔逐次加长；连续五次都是 `unknown`，就停止自动检查，提示玩家点“检查状态”再查。

#### 会话在查询期间被替换

`/execution` 把通过 owner 校验的会话 incarnation 绑定到响应一侧的读取上。如果查询期间会话消失了，或者同 ID 的会话被删除后重建，返回：

```json
{
  "error": "Session was replaced while the request was reading",
  "code": "session_incarnation_changed"
}
```

状态码是 `409`，响应里不会带新会话的重试输入。这次复核不等长回合结束。请求开始时会话就不存在，仍然返回 `404`；owner 校验失败仍然返回 `401`。

#### 各种情况下的状态

- **玩家停止了回合，回合还没提交。** `state` 是可重试的 `"failed"`，并带 `abortReason: "aborted-by-player"`。界面应该显示“主动停止”，不是通用错误。停止原因从持久化的 `turn.completed` 读取，刷新不会丢，也不会自动重试。
- **网页刷新或 SSE 断开。** 原回合不会被取消。客户端只查询状态，恢复已提交的消息、时钟和任务步骤，不会自动重新调用模型。
- **服务器进程停止。** 前台的内存执行会丢失。没有活跃的锁、没有已提交的记录、也没有终止记录时，状态是 `interrupted`。
- **已经提交、但来不及记录终止 trace 的回合**仍然是 `completed`。
- **浏览器里的旧步骤**只用来补充服务端快照缺少的信息，不能把终态改回 `running`。`runtime.completed` 的 `payload.status` 决定一个步骤是成功、失败、跳过还是挂起。

#### 重试

- `retryFromTurnId` 指向逻辑回合的顶层持久化记录。递归执行可能保存同一个 turnId 的子记录；服务端不会把子记录选为重试源，也不会把同一回合的子记录当成后续的故事推进。actions 和 runtime RPC 用同一套筛选规则。
- 玩家显式重试时，使用 `retry` 里的描述和一个新的 `requestId`，并在 payload 里加上 `recoverFromTurnId`。
- 服务端在会话锁内再次核实源回合。重复点击，或原回合已经结束，都不会再执行一次。
- 开场延续的重试保留 `origin: continuation`，不增加玩家回合数。
- 新回合的 `turn.started` 只记录恢复所需的动作输入，不记录请求头和凭据。玩家回合还记下解析后的行动和聊天消息的 ID（`playerInput`）；回答过交互的回合用 `retry_turn` 从它重跑。
- 对于旧日志，只有同一请求的 traceId 能证明它是开场延续时，才提供无输入的重试；否则要求玩家重新输入。
- 批量辅助任务的恢复使用 `retry_failed_runtimes`。中断之后必须按 `retry` 的描述恢复同一组目标。没有提交的成功任务不能算作已恢复，也不能用作上下文。

### Turn 执行

回合执行的唯一入口是 [`POST /api/actions`](#post-apiactions)（SSE 桥接）。没有会话级的回合端点。

有些 runtime 不需要回合等它跑完：安全的叶节点 runtime 声明 `schedule.detached: true` 后，会在原回合的事务里进入持久化队列，成为后台作业（runtime job）。下面的端点管理这些作业：

| 方法 | 路径                                           | 描述                                                         |
| ---- | ---------------------------------------------- | ------------------------------------------------------------ |
| GET  | `/api/sessions/:id/runtime-jobs`               | 列出该会话的后台 runtime job，不返回内部冻结的 `payload`     |
| POST | `/api/sessions/:id/runtime-jobs/:jobId/cancel` | 取消仍处于 `queued` / `claimed` / `running` 的 job           |
| POST | `/api/sessions/:id/runtime-jobs/:jobId/retry`  | 为失败类终态显式创建新的 queued job；返回 `202` 和新 `jobId` |

### 回合中控制（W4）

| 方法 | 路径                      | 描述                                           |
| ---- | ------------------------- | ---------------------------------------------- |
| POST | `/api/sessions/:id/steer` | 向进行中的回合插话。body `{ message: string }` |
| POST | `/api/sessions/:id/abort` | 停止玩家进行中的动作。幂等                     |

两个端点在没有进行中的回合时都返回 `409`。`abort` 停止的是玩家的这次动作请求：请求的最后一个回合结束以后，它也返回 `409`。

`steer`（插话）：

- 消息并入 story runtime 的下一次 LLM 调用。回合提交时，它和回合在同一个事务里保存到对话历史和聊天记录；回合没有提交，就不保存。
- 只对 `outputKind: story` 的 runtime 生效。其他 runtime 执行的是结构化任务，不接受插话。
- 插话在最终输出被接受之前到达时，story runtime 在收尾前追加一步 LLM 调用来消化它（受 maxSteps 约束）。

`abort`（中止）：

- 立刻切断进行中的 LLM 流，不保留已生成的部分内容，不保存任何半截提案，并停止调度后面的 runtime。
- 当次 action SSE 的 `execution.completed` 载荷带 `abortReason: "aborted-by-player"`。
- 提交前收到停止信号时，本次执行不提交消息、领域状态和回合计数。已经提交的回合不回滚。
- 回合开始前和提交前，如果正在等上一轮的记忆更新，也会响应停止：取消当前的等待并释放会话执行锁。上一轮已提交回合的记忆更新会独立完成。
- 回合还没开始就停止（还在等会话锁、等记忆更新，或者在自动重试上一轮没结算的维度），这次动作不再开始：什么都不保存，流里只有一个 `execution.completed`，带 `committed: false` 和 `abortReason: "aborted-by-player"`。
- setup 回合已经提交、开场接力还没开始时停止，开场不再开始，见[开场接力](#开场接力opening-continuation)。

两者共同的限制：

- 回合的控制注册表在进程内。多 pod（PG）部署下，steer / abort 只能到达同一个 pod 上的回合。跨进程的执行状态探测不改变这一点。
- 动作请求一进来就登记，所以等待中也能被停止。拿到会话锁之后，它才成为会话当前的回合：覆盖准备、模型执行、提交和收尾，直到 action 完成才释放。所以刷新时不会在提交还没完成时误判为空闲。
- 有回合正在执行时，停止只作用于它，不会落到排在后面等锁的请求上；排队的请求也不会覆盖当前回合的控制注册。
- 没有正在执行的回合时，`abort` 会停掉当前进程里这个会话所有还在等待的动作请求。
- 停止信号不能撤回已经完成的事务。

### Setup runtime 控制（重试 / 跳过）

会话停在 setup 阶段时，再发一次 `start_session` 就是“重试 setup”：

- 它不记录玩家消息，只运行还没完成的 setup runtime。`pending` 的重新执行，`done` 的不动。
- 已保存的表单提交照常被读取。
- 玩家提交表单之后、后续动作发出之前关掉了页面，回来后也用它继续。

Web 在准备已尝试、会话仍处于 setup、屏幕上没有待答交互且没有执行在跑时显示提示和按钮，即使尝试没有生成任何消息也会显示。玩家可继续准备，或在「已加载插件」中关闭仍在等待的步骤所属插件。有 runtime 记录了 `lastError` 时，提示为失败并显示错误。未执行过的会话仍显示「开始冒险」。数据推导不会给没有 setup 的组合增加准备步骤，见[数据接收规则](./world-data.md#data-receivers)。

setup runtime 反复失败、用完重试预算（`maxTriggerCount`）后进入 `blocked`：

- 会话会停在 setup 阶段。该插件的其他 runtime 被跳过，原因是 `skipped: setup-incomplete`。
- `blocked` 的 runtime 不会被 `start_session` 重新执行，要先用下面的端点解封。
- Web 的“重试”按钮先对每个 `blocked` 的 runtime 调用 `retry`，再发 `start_session`。

setup runtime 挂起等玩家回答时，这次尝试不占重试次数。挂起项被放弃、过期或作废时，这次尝试记为失败，runtime 回到 `pending`（用完次数时进入 `blocked`），可以照常重试或跳过。

这两个端点使用和其他会话端点相同的 owner token 鉴权。

| 方法 | 路径                                       | 描述                                                             |
| ---- | ------------------------------------------ | ---------------------------------------------------------------- |
| POST | `/api/sessions/:id/setup/:runtimeId/retry` | 把 `blocked` 的 setup runtime 复位为 `pending`                   |
| POST | `/api/sessions/:id/setup/:runtimeId/waive` | 跳过 `blocked` 的 setup runtime。body 必须是 `{ confirm: true }` |

两个端点都返回 `{ ok, runtimeId, state }`。

- `retry` 把 runtime 写回新的 `pending`：`generation + 1`、`attempts = 0`，下次执行时重新跑一遍。
- `waive` 把 runtime 标记为 `done{resolution:"waived"}`，并附一条降级 `warning`。这样它所属插件的会话门就算满足了。
- `:runtimeId` 是完整的 runtime id（`<pluginId>/<runtimeName>`），需要 URL 编码。
- 幂等：`retry` 对已经是 `pending` 的目标、`waive` 对已经是 `waived` 的目标，都返回 `200`，没有副作用。
- 两个端点只更新 `setupRuntimes`。`phase` 的切换仍然由下一回合的 finalize 事务负责。

| 状态码 | `code`             | 什么时候                                                                                           |
| ------ | ------------------ | -------------------------------------------------------------------------------------------------- |
| 400    | `confirm_required` | `waive` 的 body 缺少 `{ confirm: true }`                                                           |
| 404    | —                  | 会话不存在                                                                                         |
| 409    | —                  | 目标不是 `blocked`（例如 `done{completed}`、`pending`）；`error` 里说明只有 blocked 才能重试或跳过 |

### 会话座位

会话记录的 `seats` 是会话的[座位](./world-model.md#座位)：谁在玩、以什么身份、控制哪些角色。新会话有一个默认座位 `[{ "id": "main", "controller": "human", "role": "player", "characters": "auto" }]`，它绑定所有 `type: player` 的角色。

| 方法  | 路径                              | 描述                   |
| ----- | --------------------------------- | ---------------------- |
| PATCH | `/api/sessions/:id/seats/:seatId` | 切换座位当前扮演的角色 |

请求体只能是 `{ "currentCharacterId": "<角色 id>" }`，其他字段返回 400。

- 鉴权和其他会话端点一样（owner token）。
- 写入持有会话锁，和回合串行，从下一回合起生效。不发事件。
- 会话处于 `active` 或 `paused` 时可以切换。
- 成功时返回 `200 { "seats": [...] }`，是写入后的全部座位。

网页客户端按会话依次发送角色切换，保证连续选择按点击顺序保存；提交行动会等当前会话的切换完成。换到另一存档后，输入不等待前一存档的切换，也不使用它返回的座位来显示行动角色。

| 状态码 | `code`                   | 什么时候                                        |
| ------ | ------------------------ | ----------------------------------------------- |
| 400    | `invalid_body`           | 请求体不是 `{ currentCharacterId }`             |
| 404    | `session_not_found`      | 会话不存在                                      |
| 404    | `seat_not_found`         | 会话里没有这个座位                              |
| 409    | `seat_not_human`         | 座位不是由人控制的（`controller` 不是 `human`） |
| 409    | `seat_character_unbound` | 角色不存在，或者没有绑定在这个座位上            |

### 行动类型目录

玩家每次提交的是一组**行动**（见 [`submit_actions`](#submit_actions)）。这个端点列出一局能用的行动类型，以及每个座位现在能提交哪些。输入框按它显示可选的模式，服务端校验行动时用的也是同一份目录。

| 方法 | 路径                             | 描述                       |
| ---- | -------------------------------- | -------------------------- |
| GET  | `/api/sessions/:id/action-kinds` | 这局的行动类型和各座位权限 |

鉴权和其他会话端点一样（owner token）。响应：

```json
{
  "kinds": [
    {
      "kind": "say",
      "source": "framework",
      "roles": ["player"],
      "text": "required",
      "actor": true,
      "display": { "label": { "zh": "说", "en": "Say" } }
    },
    {
      "kind": "whisper-pack/whisper",
      "source": "plugin",
      "pluginId": "whisper-pack",
      "roles": ["player"],
      "text": "optional",
      "actor": true,
      "display": { "label": { "zh": "耳语", "en": "Whisper" }, "icon": "ear" },
      "fieldsSchema": { "type": "object", "required": ["target"] }
    }
  ],
  "seats": [
    {
      "seatId": "main",
      "role": "player",
      "controller": "human",
      "allowed": ["say", "act", "command", "whisper-pack/whisper"]
    }
  ]
}
```

- `kinds` 先列六个基础类型（`say`、`act`、`narrate`、`direct`、`advance`、`command`），再按插件顺序列出这局可运行插件在 `contributes.actionKinds` 里声明的类型。插件类型的 `kind` 是 `<pluginId>/<name>`。
- `text` 是文字规则：`required` 必须有文字，`optional` 可有可无，`none` 不能带文字。`actor` 表示这种行动是否以角色的身份进行。
- `fieldsSchema` 是插件类型的 `fields` 要符合的 JSON Schema；没有它的类型不接受 `fields`。
- `seats[].allowed` 是座位身份能提交的类型；没有人控制的座位（`controller` 不是 `human`）为空。身份和基础类型的对应见[座位](./world-model.md#座位)。
- 输入框的模式就是输入框所属座位的 `allowed` 里除 `command` 以外的类型，名称、图标和占位符取自 `display`。`fieldsSchema` 在输入框里只显示一个子集，见[输入框模式](./ui-panels.md#输入框模式)。

### 玩家交互

| 方法   | 路径                                  | 描述                                                          |
| ------ | ------------------------------------- | ------------------------------------------------------------- |
| POST   | `/api/sessions/:id/plugin-rpc`        | 统一的插件 RPC 通道（action / runtime / command / event 级）  |
| GET    | `/api/sessions/:id/approvals`         | 列出该会话待批准的 RPC 请求与活动会话授权 `{ items, grants }` |
| DELETE | `/api/sessions/:id/approvals`         | 撤销该会话已缓存的授权，返回 `{ ok, cleared }`                |
| POST   | `/api/approvals/:approvalId/decision` | 提交玩家的审批决定（allow / deny + once / session）           |

`DELETE /api/sessions/:id/approvals` 可以用 `?pluginId=` 只撤销一个插件的授权。撤销后，下次调用会重新弹出审批。

### 权限与策略

<!-- prettier-ignore -->
| 方法 | 路径 | 描述 |
| --- | --- | --- |
| GET | `/api/permissions/snapshot` | 返回当前部署形态、L1 天花板、L2 实例策略与能力目录 |
| PUT | `/api/permissions/policy` | 更新 L2 实例策略（仅 personal 且未被环境变量固定时可用） |
| GET | `/api/permissions/plugins` | 列出所有插件的完整性、能力声明与 L3 持久化授权状态 |
| PUT | `/api/permissions/plugins/:pluginId/grants` | 为社区插件写入或更新 L3 持久化能力决策（`decisions`） |
| DELETE | `/api/permissions/plugins/:pluginId/grants` | 删除社区插件的 L3 持久化授权并撤销关联会话授权 |
| POST | `/api/plugins/:pluginId/actions/:action` | 调用实例级插件声明的 `appActions`（`host.config`） |
| GET | `/api/plugins/:pluginId/instance-data/:namespace` | 读取实例作用域插件的非秘密命名空间条目（禁止 `_` 前缀，`host.config`） |
| POST | `/api/plugins/:pluginId/flows/:flowId/start` | 启动声明的 Config Flow 向导会话（`host.config`） |
| GET | `/api/plugins/:pluginId/flows/:flowId/runs/:runId` | 轮询 Config Flow 运行状态快照（用于 OAuth 回调或设备码等） |
| POST | `/api/plugins/:pluginId/flows/:flowId/runs/:runId/step` | 提交 Config Flow 当前步骤表单或确认动作并推进下一步 |
| DELETE | `/api/plugins/:pluginId/flows/:flowId/runs/:runId` | 取消并清理进行中的 Config Flow 会话及临时回调监听器 |

### 会话插件管理

| 方法   | 路径                                  | 描述                                       |
| ------ | ------------------------------------- | ------------------------------------------ |
| GET    | `/api/sessions/:id/plugins`           | 列出会话插件，每项携带 `active` / `locked` |
| PUT    | `/api/sessions/:id/plugins/:pluginId` | 启用插件                                   |
| DELETE | `/api/sessions/:id/plugins/:pluginId` | 禁用插件（必需的 core 插件返回 `403`）     |

`GET` 只读已经保存的会话记录，不等正在运行的回合，也不等后台任务。回合进行中刷新页面，插件面板和命令列表照样立刻拿到。

### 全局插件

| 方法   | 路径                          | 描述                                                                       |
| ------ | ----------------------------- | -------------------------------------------------------------------------- |
| GET    | `/api/framework/capabilities` | 框架级能力索引：manifest 枚举、工具、proposal、world-data URI              |
| GET    | `/api/framework/authoring`    | 世界创作面：世界包文件、内置数据目标、各数据契约的创作说明与示例、插件目录 |
| GET    | `/api/plugins`                | 列出 registry 中的插件及其注册 / 错误状态（`PluginSummary`）               |
| GET    | `/api/plugins/:id`            | 获取插件详情及完整的 manifest 开发契约                                     |
| DELETE | `/api/plugins/:id`            | 卸载第三方插件（删除 `~/.covel/plugins/<id>`）                             |
| GET    | `/api/plugin-flows`           | 开局前流程的预览数据（插件列表 + 分段步骤），供开局准备页展示              |

`GET /api/plugins` 的数据来自 registry 快照。加载失败的插件也会返回，是一条 `status: "error"` 的 item。它的 `error` 文字里，插件目录的服务器绝对路径写成 `<plugin>`（例如 `<plugin>/PLUGIN.md: …`）；完整原文只写进服务器日志。

`GET /api/plugin-flows` 的 `plugins` 和 `steps` 条目用 `kind`（`core` 或 `plugin`）表示插件类别，不返回 `pluginType`。

`DELETE /api/plugins/:id`：

- 鉴权：桌面端要求 bearer token；没有 token 的生产部署要求 `COVEL_INSTALL_API_ENABLED=1`。
- 成功返回 `{ ok, id, restartRequired: true }`。
- 先改名移出加载目录，再清理文件。改名失败返回 500，原包保持完整；清理失败仍返回成功并记日志，下次启动重试清理。

| 状态码      | 什么时候      |
| ----------- | ------------- |
| `400`       | id 格式非法   |
| `401`/`403` | 鉴权失败      |
| `404`       | 插件没有安装  |
| `409`       | id 是内置插件 |

### 插件与世界安装（Install）

这组端点安装插件和世界，有两种来源：

- 上传 `.zip` 包；
- GitHub 链接。解析和下载遵循现有的网络代理设置。

世界包见 [世界目录与安装](./world-installation.md)，插件见 [插件目录与安装](./plugin-installation.md)。

鉴权：

- 基础鉴权和 `DELETE /api/plugins/:id` 相同：桌面端要求 bearer token；没有 token 的生产部署要求 `COVEL_INSTALL_API_ENABLED=1`。
- 在 `demo` / `commercial` 层级，所有安装管理接口必须持有运维 token。启用安装 API 不会绕过这项检查。
- 世界安装还要满足全局世界写入的鉴权：生产 MemoryStore（包括 `self`）和 托管层级必须持有运维 token。启用安装 API 同样不会绕过。

<!-- prettier-ignore -->
| 方法 | 路径 | 请求 | 描述 |
| --- | --- | --- | --- |
| POST | `/api/install/validate/plugin` | multipart `file` 或 JSON `{source}` | 静态校验插件，返回 `200 PackageValidationReport` |
| POST | `/api/install/validate/world` | multipart `file` 或 JSON `{source}` | 静态校验世界，返回 `200 PackageValidationReport` |
| POST | `/api/install/plugin` | multipart 字段 `file` | 把插件 `.zip` 解压到用户插件目录 |
| POST | `/api/install/world` | multipart 字段 `file` | 把世界 `.zip` 解压到用户世界目录 |
| POST | `/api/install/st-import` | multipart `file`（可重复）、`locale?`、`name?`、`preview?` | 把 SillyTavern 内容转成一个世界；预览不写入 |
| POST | `/api/install/plugin/github/preview` | `{ url }` | 解析公开的 GitHub 仓库或子目录并返回预览；不安装、不执行插件 |
| POST | `/api/install/plugin/github` | `{ token, acceptRisk: true }` | 校验已确认的预览并安装 |
| POST | `/api/install/world/github/preview` | `{ url }` | 同上，对象是世界包 |
| POST | `/api/install/world/github` | `{ token, acceptRisk: true }` | 校验已确认的预览并安装世界 |
| POST | `/api/install/{plugin,world}/github/update/preview` | `{ id, url? }` | 检查一个从 GitHub 安装的包有没有更新 |
| POST | `/api/install/{plugin,world}/github/update` | `{ token, acceptRisk: true }` | 应用已预览的更新 |
| DELETE | `/api/install/{plugin,world}/github/update/:id` | — | 取消还没有应用的更新，返回 `{ ok: true }` |
| POST | `/api/install/github/preview` | `{ url }` | 一次预览链接下的插件、世界或合集成员 |
| POST | `/api/install/github/batch` | `{ tokens, acceptRisk: true }` | 把已预览的包作为一个整体安装，失败时回滚本次写入 |
| POST | `/api/install/collection` | multipart 字段 `file` | 导入打包好的合集 ZIP |
| GET | `/api/install/plugins` | — | 列出用户插件目录中的包及可用的来源记录 |
| GET | `/api/install/worlds` | — | 列出用户世界目录中的包及可用的来源记录 |

各端点接受什么、返回什么：

- `POST /api/install/plugin`：接受根目录有 `PLUGIN.md` 的 `.zip`（`package.json` 可选，多 runtime 布局也可以），或者只有一个顶层文件夹、`PLUGIN.md` 在那个文件夹里的 `.zip`。返回 `201 { ok, kind: "plugin", id, restartRequired: true, hasServerCode }`。
- `POST /api/install/world`：接受根目录有 `world.yaml` + `WORLD.md` 的 `.zip`。返回 `201 { ok, kind: "world", id, restartRequired: false }`。
- `POST /api/install/st-import`：`preview=true` 返回 `200`，否则返回 `201`，响应为 `{ ok: true, preview, kind: "world", id, restartRequired: false, report }`。需要 `host.files` 和 `world.write`。`locale` 是规范化的 BCP 47（默认 `DEFAULT_LOCALE`）；`name` 可选。报告含 `sources`、`world: { id, name, locale, summary }`、`counts: { characters, loreEntries, hasCover }` 和 `items: [{ level, code, source?, field?, count?, message }]`。说明为英文，客户端翻译已知代码。上限：8 个文件、6 张卡、每文件 8 MiB、请求体 20 MiB、解码后的角色卡 JSON 3 MiB、PNG 4096 块、资料条目总计 2000 条（超出部分报告并略过）、单条正文 20000 字符、生成的资料库 YAML 2 MiB。无效内容返回 `400`，单文件超限返回 `413`，ID 候选耗尽返回 `409`；转换错误带 `details: { code }`。复用 ZIP 的清单校验和原子世界激活；并发 ID 冲突返回 `409`，可重试。预览和导入均仅在恰好有一张角色卡时为独立世界书替换角色名；卡内世界书始终使用所属角色，无卡或多卡的独立世界书删除并报告角色宏。上传顺序不影响关联，详见[导入指南](../worlds/import-sillytavern.md#世界书怎样转换)。
- `POST /api/install/plugin/github/preview`：返回固定的提交、摘要和签名预览。
- `.../github/update/preview`：返回 `{ status: "current" }`、`{ status: "pinned" }`，或 `{ status: "available", ... }` 加预览。更新端点的完整契约见[插件安装](./plugin-installation.md#http-契约)和[世界安装](./world-installation.md)。
- `POST /api/install/plugin/github`：返回 `201 { ok, kind: "plugin", id, restartRequired: true }`。
- `POST /api/install/github/preview`：返回 `{ collection, items, problems }`，见[插件安装](./plugin-installation.md#http-契约)。
- `POST /api/install/github/batch`：返回 `201 { ok, installed, restartRequired }`。
- `POST /api/install/collection`：响应和 batch 相同。

批量安装失败的撤回结果见[插件安装](./plugin-installation.md#多包预览和批量安装)：`details.rolledBack` 和 `details.retained` 分别列出已撤回和保留的包。

GitHub 插件安装和更新预览始终返回 `capabilities` 与 `trustedSource`；前者包含代码、HTTP、钩子、工具、操作、服务契约、wires、扩展、表单和数据集的声明快照。`GET /api/install/plugins` 的每项还返回 `integrity` 和 `trustedSource`。字段和快照规则见[插件安装](./plugin-installation.md#可信来源)。

- `GET /api/install/plugins`：列表里包含还没有重启加载的插件。

`/api/install/world` 在写入世界记录之前检查 worldData 的 diagnostics：

- 有 error 时返回 `400`，删除本次新建的目录，不创建记录。修复后可以用同一个 ID 重试。
- warning 不阻止安装。
- 校验复用现有的 descriptor、source 和 schema 校验器，不使用本机的 overrides，也不执行社区插件的代码。

> [!IMPORTANT]
> **插件身份**：插件的唯一身份是它的 ID，也就是运行期的 `pluginId`。
>
> - 安装时 ID 依次取 `PLUGIN.md` 的 `id`、包所在的文件夹名、`package.json` 的包名（去掉 scope 和精确的 `plugin-` 前缀），见[插件安装](./plugin-installation.md#安装器做什么不做什么)。写了 `id` 时，`package.json` 的包名不参与。
> - 内置保留 ID 的检查、安装目录和返回的 `id` 都使用这个 ID。没有写 `id`、也没有顶层文件夹的包，`package.json` 写 `@covel/plugin-narrator` 时会命中保留 ID，返回 `409`。
> - 启动时的插件发现把目录名作为 ID。`PLUGIN.md` 写了不同的 `id` 时，插件注册为 `hostState: "error"`，不加载任何 runtime、tool、hook 或 wire。

### 应用内校验

两个校验端点复用安装的 `host.files` 权限，世界校验不额外要求 `world.write`。上传使用 multipart 字段 `file`，上限 20 MiB；ZIP 内容由归档读取器检查，不信任 MIME 类型。JSON 可以指定已安装包或允许根目录内的目录：

```json
{ "source": { "kind": "installed", "id": "my-package" } }
```

```json
{ "source": { "kind": "path", "path": "/allowed/packages/my-package" } }
```

完成校验就返回 `200`，即使发现错误。已安装世界的清单损坏或缺失时，仍返回包含 `manifest-invalid` 的报告；`404` 表示找不到包目录。问题中的路径始终相对于包，不含主机路径。

上传包的 ID 推导失败也返回 `200`，报告含 `identity-invalid` 错误、`ok: false`，不含 `id`。清单解析失败由静态校验器单独报告。报告示例：

```json
{
  "kind": "plugin",
  "id": "my-package",
  "ok": false,
  "counts": { "errors": 1, "warnings": 0 },
  "issues": [
    {
      "severity": "error",
      "code": "unknown-field",
      "file": "PLUGIN.md",
      "field": "future",
      "message": "unknown field"
    }
  ]
}
```

请求不合法为 `400`；找不到包为 `404`；世界 ID 有多个匹配为 `409`；目录在允许根之外为 `403 path-outside-roots`；上传过大为 `413`；插件目录不可用为 `503`。详细报告与路径处理见[插件安装](./plugin-installation.md#应用内校验)和[世界安装](./world-installation.md#应用内校验)。

### 状态查询

| 方法 | 路径                      | 描述                                 |
| ---- | ------------------------- | ------------------------------------ |
| GET  | `/api/sessions/:id/state` | 读取会话、角色和插件数据的数据库视图 |

恢复整个会话用 `GET /api/sessions/:id/view`。物化存档的创建、列表和读取统一使用 `/api/sessions/:id/snapshots` 资源，见 [Snapshot / Fork](#snapshot--fork)。

### 消息历史

| 方法   | 路径                                | 描述                                                      |
| ------ | ----------------------------------- | --------------------------------------------------------- |
| GET    | `/api/sessions/:id/messages`        | 获取会话完整消息列表（`{ items }`；长会话优先用 `/page`） |
| GET    | `/api/sessions/:id/messages/page`   | keyset 游标分页消息（最新窗口 + 向上加载更旧）            |
| POST   | `/api/sessions/:id/messages/sync`   | 按稳定 ID 幂等追加消息（外部客户端用）                    |

### 统一翻译层（Runtime Outputs / Interaction Records）

服务器为每次执行留两种规范记录，方便其它 runtime 和观测工具读取：

- 每次 runtime 执行，写一条 `RuntimeOutput`。
- 每次外部输入（玩家消息、插件界面操作、RPC 调用），写一条 `InteractionRecord`。

它们和 `trace_events` 并存。这两种记录给程序读；trace 给人在调试时看细节。

内置 Web 界面不调用下面这些查询端点（调试页用的是 `/api/traces/*` 和 `/api/sessions/:id/view`）。它们面向观测工具和 API 客户端。

| 方法 | 路径                                                      | 描述                          |
| ---- | --------------------------------------------------------- | ----------------------------- |
| GET  | `/api/sessions/:id/runtime-outputs`                       | 列出该会话的 runtime 输出记录 |
| GET  | `/api/sessions/:id/runtime-outputs/:outputId`             | 获取单条 runtime 输出记录     |
| GET  | `/api/sessions/:id/runtime-outputs/:outputId/full-prompt` | 重建该次调用时的消息历史      |
| GET  | `/api/sessions/:id/interaction-records`                   | 列出该会话的外部输入记录      |

查询参数：

| 端点                  | 可用的过滤参数                                      |
| --------------------- | --------------------------------------------------- |
| `runtime-outputs`     | `?runtimeId=`、`?pluginId=`、`?since=`、`?limit=`   |
| `interaction-records` | `?type=`、`?source=`、`?targetPluginId=`、`?limit=` |

- `runtime-outputs` 列表按 `timestamp` 降序返回；`?limit=` 上限为 500（超出时截断到 500）。
- `full-prompt` 从 `turn_messages` 重建历史，只是尽力而为：不含 system prompt 和注入段。
- runtime 声明了 `io.concealed` 时，前两个端点返回的记录里 `results` 是空数组，`metaData.toolCallList` 各项的 `input` / `output` 是 `null`。

**`RuntimeOutput` 结构**：

```ts
{
  id: string,
  sessionId: string,
  turnId: string,
  runtimeResultId?: string,  // 对应 turn_results.runtimeResults 中该 runtime 的 runId
  pluginId: string,
  runtimeId: string,         // "{plugin}" 或 "{plugin}/{runtime}"
  timestamp: string,
  results: [{ text: string, structured?: unknown }],
  metaData: {
    turn: number,
    preGameDone?: boolean,                  // Pre-Game runtime 声明自身初始化已完成
    outputResponses?: string[],             // 流式输出合并后的裸文本
    toolCallList?: [{ tool, input, output, status, durationMs }],
    modelSlot?: string,
    tokenUsage?: { input, output },
  }
}
```

**`InteractionRecord` 结构**：

```ts
{
  id: string,
  sessionId: string,
  turnId?: string,
  timestamp: string,
  source: 'player' | 'plugin-ui' | 'external-api',
  channel: 'web' | 'cli' | 'api' | 'external',
  type: 'message' | 'click' | 'form-submit' | 'rpc-call' | 'skill-invoke',
  targetPluginId?: string,
  targetRuntimeId?: string,
  payload: unknown,
  metaData?: { selectionSnapshot?, userAgent? }
}
```

> [!NOTE]
>
> - 这两种记录的写入是尽力而为的。写入失败只记一条警告日志，不会让回合失败。
> - `full-prompt` 只回放 `turn_messages`。会话做过压缩（compaction）后，结果也不完全精确。粗略调试够用；要精确重建或审计，请读 `trace_events`。

### 插件数据（Plugin Data）

> [!NOTE]
> 内置 Web 界面只用这里的 GET 端点读取插件数据（右侧面板、消息区界面、插件数据缓存）。PUT / DELETE 是给管理工具和 API 客户端的运维覆盖入口，不检查数据集 schema 或 `ops`；仍需通过会话授权、插件启用、保留命名空间与大小检查。插件 runtime 自己写数据时，推荐用 plugin-data 工具、插件 RPC 或 proposal。

| 方法   | 路径                                                      | 描述                                    |
| ------ | --------------------------------------------------------- | --------------------------------------- |
| GET    | `/api/sessions/:id/plugin-data`                           | 一次列出会话内所有已激活插件的可读数据  |
| GET    | `/api/sessions/:id/plugin-data/:pluginId`                 | 列出某插件的全部数据                    |
| GET    | `/api/sessions/:id/plugin-data/:pluginId/_index`          | 列出某插件各 namespace 下的 key，不含值 |
| GET    | `/api/sessions/:id/plugin-data/:pluginId/:namespace`      | 列出某 namespace 下的数据               |
| GET    | `/api/sessions/:id/plugin-data/:pluginId/:namespace/:key` | 获取单条数据                            |
| PUT    | `/api/sessions/:id/plugin-data/:pluginId/:namespace/:key` | 写入或更新数据                          |
| DELETE | `/api/sessions/:id/plugin-data/:pluginId/:namespace/:key` | 删除数据                                |

会话级列表（第一行）：

- `items[]` 的每一项带 `pluginId`。Web 客户端用它一次恢复全部插件数据。
- 只包含会话已激活、并且已注册的插件。未激活插件的数据仍可以用按插件的路径读取。

三种列表（会话级、按插件、按 namespace）用同一套规则：

- 可见性相同：`_hidden.*` 和归内核所有的行不返回；维度行只返回公开的形状。
- 会话访问校验相同：托管部署下需要 owner token。

以 `_` 开头的 namespace 保留给内核：

- PUT / DELETE 不能修改 `_dimensions` 和 `_dimension-settlements`；数据集名以字母开头，数据集工具也到不了它们。
- `_hidden.<namespace>`（`visibility: hidden` 的世界数据）不出现在列表、`/state` 和 discovery 里。单条读取返回 404。
- 玩家修改维度走 [manual runtime RPC](#维度编辑与待结算恢复)。公共读取用 session view，不去扫描提供者的私有规则。

### 插件记忆

故事记忆由 `memory` 插件管理，内核没有单独的记忆 CRUD 路由，也没有记忆块的专用存储表。

读取：

- 已提交的记忆块：`GET /api/sessions/:id/plugin-data/memory/blocks`。
- 世界定义：该插件的 `definitions/world` 记录。

记忆怎么产生、怎么用：

- 后台提取是一个 detached runtime，声明了 `settle: true`，所以下一次执行会等它完成。
- 已提交的记忆块通过 `prompt.segment@1` 进入后续提示词。

插件自己读写数据：

- 在插件内，用绑定了当前会话和插件的 `ctx.pluginData`，或 RPC 里的 `ctx.store`。
- 插件要提供自定义编辑操作时，必须在 `contributes.actions` 里声明，并通过通用的 plugin-RPC 路由调用。
- 公共服务只能访问提供者自己的只读快照。

### Lorebook

这一组端点对会话里的 lorebook 词条做增删改查。

词条通常由插件通过 proposal 提交写入（存储层的 `lorebook_entries` 表）。这里的管理端点给玩家界面和程序用，**不走提案系统**。

词条归谁所有：

- 词条的身份键是 `(sessionId, owner, entryId)`。
- `owner` 是 `{kind:"world"}`、`{kind:"player"}` 或 `{kind:"plugin",pluginId}`。不同所有者可以用相同的 ID。
- 列表包含所有所有者的词条。
- 这里的创建、更新和删除固定作用于 `player` 所有者，不能覆盖世界导入的词条或插件的词条。
- 插件 `lorebook.upsert` 的所有者由提案来源决定。

| 方法   | 路径                                  | 描述                                              |
| ------ | ------------------------------------- | ------------------------------------------------- |
| GET    | `/api/sessions/:id/lorebook`          | 列出该会话的全部词条，按 `insertionOrder` 升序    |
| POST   | `/api/sessions/:id/lorebook`          | 创建词条                                          |
| PUT    | `/api/sessions/:id/lorebook/:entryId` | 完整替换词条，或按指定 id 创建                    |
| PATCH  | `/api/sessions/:id/lorebook/:entryId` | 切换词条的 `enabled`，body `{ enabled: boolean }` |
| DELETE | `/api/sessions/:id/lorebook/:entryId` | 删除单条词条                                      |

响应：

| 方法     | 响应                                                                       |
| -------- | -------------------------------------------------------------------------- |
| `GET`    | `{ items: LorebookEntryRecord[] }`（类型见 `packages/store/src/types.ts`） |
| `POST`   | `201` 和 `LorebookEntryRecord`                                             |
| `PUT`    | `LorebookEntryRecord`                                                      |
| `PATCH`  | `{ ok: true, entryId, enabled }`                                           |
| `DELETE` | `{ ok: true }`                                                             |

会话不存在或 `entryId` 不存在时返回 404。这组端点没有功能开关，始终启用。

禁用一条词条（`enabled: false`）的效果：

- 它被完全排除：自动注入、archival 关键词检索和向量检索都不再用它。不用等后台 ingestion 清理旧向量。
- 管理列表仍然包含它。禁用不删除记录，也不改变 `(sessionId, owner, entryId)` 的归属。
- 重新启用后恢复可检索。关键词检索不依赖索引，立即可用；如果索引已被清理，语义检索要等后续 ingestion 重建后才恢复。

内置界面目前不使用这组端点：右侧面板的“世界”标签页显示的是 WORLD.md（见 [ui-panels.md](./ui-panels.md)）。插件可以在自己的 `ui.right` JSON spec 里使用它们。

### Suspend / Resume

| 方法   | 路径                                                 | 描述                                         |
| ------ | ---------------------------------------------------- | -------------------------------------------- |
| POST   | `/api/sessions/:id/suspensions/:suspensionId/resume` | 用提交的 data 重新启动该挂起项对应的 runtime |
| GET    | `/api/sessions/:id/suspensions`                      | 列出当前会话所有未解决的挂起项               |
| DELETE | `/api/sessions/:id/suspensions/:suspensionId`        | 放弃一个挂起项（删除记录）                   |

### Snapshot / Fork

> [!NOTE]
> 内置 Web 界面的 **菜单 → 快照与分叉…** 支持保存快照、查看快照列表和从快照另开存档。恢复和重连使用 `GET /api/sessions/:id/view`。

| 方法 | 路径                                      | 描述                                                     |
| ---- | ----------------------------------------- | -------------------------------------------------------- |
| POST | `/api/sessions/:id/snapshots`             | 创建一份手动快照（kind=`manual`）                        |
| GET  | `/api/sessions/:id/snapshots`             | 分页列出快照元数据（auto / manual / fork，不含 payload） |
| GET  | `/api/sessions/:id/snapshots/:snapshotId` | 按 id 获取单个快照（含完整 payload）                     |
| POST | `/api/sessions/:id/fork`                  | 从指定 `snapshotId` 生成一个新会话                       |

`POST /api/sessions/:id/fork`：

- 新会话（child）拷贝快照里的状态，以及截至 cursor 的消息。
- 响应里一次性返回 child 的 `ownerToken`。
- 分叉和创建会话走同一个授权检查：托管层级要运维 token；`self` 和生产 MemoryStore 上，能访问这个会话的人就能分叉。

自动快照被刷新时：

- 同一会话内刷新已有的自动快照，快照 ID 不变，payload 和采集时间 `createdAt` 会更新。
- 单条读取和元数据分页都按更新后的采集时间排序。

fork 和社区插件的授权：

- fork 不继承社区插件的服务端代码授权（community server-code grant）。代码包在 child 里保持未激活，需要在新会话里重新启用并批准。当前文件仍被验证为声明式的包保留启用与数据，无须继承或生成授权。
- 快照绑定的维度 provider 是社区插件时，child 在创建时无法启用它：
  - 快照里有该 provider 的维度数据或结算回执：fork 返回 `409 { "code": "dimension_provider_required" }`，不创建子会话。
  - 快照里没有维度数据：子会话正常创建，但不带这个绑定。
- 进程重启后，易失的授权同样不会恢复。`GET /api/sessions/:id/plugins` 把缺少当前授权的非声明式社区插件显示为未激活（`approvalRequired: true`），但保留会话里保存的插件选择，方便之后重新授权。

### 回合分支接口

<!-- prettier-ignore -->
| 方法 | 路径 | 描述 |
| --- | --- | --- |
| GET | `/api/sessions/:id/branches` | 获取会话回合分支树拓扑摘要 |
| POST | `/api/sessions/:id/branches/switch` | 在单事务内切换到指定分支节点并返回最新视图 |
| PATCH | `/api/sessions/:id/branches/nodes/:nodeId` | 设置或清除非根分支节点标签 |
| DELETE | `/api/sessions/:id/branches/nodes/:nodeId` | 在单事务内删除非根分支子树（若含活跃节点则自动回退切换） |

### 角色数据

> [!NOTE]
> 内置 Web 界面主要通过 `GET /api/sessions/:id/view` 拿角色视图。这一节的端点是轻量的读取和管理 API。在插件里，用 `sync-characters` 的 creates / updates 写角色，用 `list-characters` / `get-character` 读取。

角色 `id` 只需要在当前会话内唯一。不同会话可以放心使用同一个 ID。

| 方法 | 路径                           | 描述             |
| ---- | ------------------------------ | ---------------- |
| GET  | `/api/sessions/:id/characters` | 获取会话角色列表 |
| POST | `/api/sessions/:id/characters` | 创建或更新角色   |

### Actions（SSE 桥接）

| 方法 | 路径           | 描述                                                       |
| ---- | -------------- | ---------------------------------------------------------- |
| POST | `/api/actions` | SSE 动作桥接（发送消息/执行命令 → Turn 执行 → SSE 事件流） |

### 事件系统

| 方法 | 路径                               | 描述                                    |
| ---- | ---------------------------------- | --------------------------------------- |
| GET  | `/api/events/stream?sessionId=xxx` | SSE 实时事件流（支持 topic 过滤和重放） |
| POST | `/api/events/emit`                 | 注入外部事件                            |

### AI 生成

下表里的“托管部署”指 `DEPLOYMENT_TIER` 为 `demo` 或 `commercial`。

| 方法 | 路径                     | 描述                                               |
| ---- | ------------------------ | -------------------------------------------------- |
| POST | `/api/ai/ping`           | 测试 LLM 提供商连通性                              |
| POST | `/api/ai/models`         | 读取服务商端点提供的模型 ID；托管部署需运维 token  |
| GET  | `/api/ai/protocols`      | 可配置的协议：内置协议和已加载插件注册的文本协议   |
| POST | `/api/ai/generate-world` | AI 生成世界包；托管部署需运维 token                |
| POST | `/api/ai/revise-world`   | 按一句话修改应用内创建的世界；托管部署需运维 token |

### 模型数据库（Model DB）

| 方法 | 路径                                                       | 描述                                 |
| ---- | ---------------------------------------------------------- | ------------------------------------ |
| GET  | `/api/model-db`                                            | 获取模型数据库信息                   |
| GET  | `/api/model-db/search?q=xxx`                               | 搜索模型                             |
| GET  | `/api/model-db/lookup?model=xxx&provider=yyy&protocol=zzz` | 查找模型能力、匹配来源和价格性质     |
| POST | `/api/model-db/refresh`                                    | 刷新模型数据库；托管部署需运维 token |

`GET /api/model-db/search` 返回 `{ items: ModelSearchResult[] }`。

`GET /api/model-db/lookup`：

- `model` 被当作不透明的 ID，服务器不会改写你实际请求用的模型 ID。
- `matchedModelId`、`matchKind` 和 `candidates` 只说明能力资料是怎么匹配上的。
- `source` 是 `known`、`model-database` 或 `protocol-default`。
- 价格字段只在 `capability.pricing` 中返回，如 `inputPerMToken`、`outputPerMToken`；`capability` 不再重复这些字段。调用方需要改读嵌套字段，不需要重建保存的数据。
- `pricingKind=reference` 表示这是通过聚合服务商匹配到的上游模型参考价，实际账单可能不同。
- `reasoning` 返回按上游模型家族识别出的思考强度档位、默认值和家族名称，供生成参数界面使用。

可选的 `credentials=1` 同时查询自定义连接能否使用服务端现有凭据。`X-Slot-Config.customPresets` 必须恰有一个连接，其 `provider`、`model`、`protocol` 与查询参数一致；不合法时返回 `400 invalid_llm_configuration`。响应增加 `serverCredentialsAvailable: boolean`（绑定有效 `provider.source@1` 时同样据此判定）；没有该参数则省略此字段。判断包含可信来源上的 API key、认证 headers、有效插件 `providerSources` 与无需密钥的回环地址，不调用模型或验证服务商认证，也不返回地址或凭据。

`POST /api/model-db/refresh`：

- 在线获取 LiteLLM 的最新数据。
- 在桌面和自部署环境中，数据会写入用户配置目录。之后启动时，这份缓存优先于安装包自带的固定快照。
- 成功返回 `{ ok: true, count, persisted }`。
- 上游下载或解析失败返回 `502 { error, code: "model_db_refresh_failed" }`。

### Trace 调试

| 方法 | 路径                                | 描述                                                        |
| ---- | ----------------------------------- | ----------------------------------------------------------- |
| GET  | `/api/traces/:sessionId`            | 会话最近的 trace 事件，一次最多 5000 条，`?cursor` 读更早的 |
| GET  | `/api/traces/:sessionId/turns`      | 同一窗口按 Turn 分组                                        |
| GET  | `/api/traces/:sessionId/turns/page` | 最近事件窗口分组为 Turn + 游标（向上加载更旧）              |

调试页顶部的回合数读取会话视图的 `session.completedPlayerTurns`，只计已提交的玩家回合。trace 分组还包含手动运行、准备、开场和失败尝试，分组数量不用于计算故事回合数；分页只影响事件计数的完整性。

### 媒体管理

| 方法 | 路径                                | 描述                                                    |
| ---- | ----------------------------------- | ------------------------------------------------------- |
| GET  | `/api/media/:id?token=<signed>`     | 按内容寻址下载媒体（校验 HMAC token 和会话引用）        |
| GET  | `/api/sessions/:id/media-token?id=` | 为指定 mediaId 颁发短时签名 token，供上面的下载端点使用 |
| POST | `/api/media?sessionId=<id>`         | 玩家上传图片，返回 `201 { id, mime, size }`             |
| POST | `/api/media/cleanup`                | 破坏性的维护端点，默认禁用                              |

`POST /api/media?sessionId=<id>`（上传图片）：

- body 是文件的原始字节，`Content-Type` 是文件的 MIME。
- 只接受 `image/*`，大小不超过 20MB（超出返回 `413` `limit_exceeded`）。
- 字节必须以 PNG、JPEG、GIF、WebP、AVIF 或 BMP 的文件头开头，否则返回 400。
- 入库的 MIME 取自文件头判定的类型，不取请求头。
- 图片按内容寻址入库，并记下会话的所有权和引用。

> [!WARNING]
> `image/svg+xml` 一律以 400 拒绝。SVG 是可执行的内容类型，内联渲染时会在应用的源下执行脚本。

`POST /api/media/cleanup`（清理媒体）：

- 默认禁用，用 `COVEL_MEDIA_CLEANUP_ENABLED` 打开。
- `demo` 层级需要运维 token。
- `commercial` 层级返回 503。
- `dryRun:false`（真正删除）还要带请求头 `X-Confirm-Cleanup: yes`。

### 配置信息

<!-- prettier-ignore -->
| 方法 | 路径 | 描述 |
| --- | --- | --- |
| GET | `/api/presets` | 列出配置的模型预设（`{ items }`） |
| GET | `/api/worlds/:id/plugin-plan` | 返回某个世界的插件方案 `WorldPluginPlan` |
| GET | `/api/ui-specs?sessionId=<id>` | 列出插件的 UI 声明，按 slot 分组 |
| GET | `/plugin-assets/:pluginId/:digest/*` | 公开、无需凭据的插件页面文件 |
| GET | `/api/llm-config` | 返回 slot 配置与能力信息 |
| POST | `/api/llm-config/reload` | 重读 `llm.toml` 并应用，无需重启 |
| GET | `/api/provider-keys` | 返回哪些 provider 配置了密钥，不含密钥内容 |
| GET | `/api/provider-sources` | 列出已加载插件的 `provider.source@1` 摘要状态与关联账号（`host.config`） |
| GET | `/api/provider-sources/:pluginId/:sourceId/usage` | 查询插件供应商源额度或用量摘要（可选 `?account=`，`host.config`） |
| GET | `/api/config/info` | 返回当前部署信息（`isDesktop`、`covelHome`、`dataRoot` 等） |
| GET | `/api/config/server-settings` | 所有层级：返回服务端设置的生效值、来源和能否设置 |
| PUT | `/api/config/server-settings` | 仅 `self` 层级：保存服务端设置 |
| GET | `/api/config/keys` | 仅桌面：以 `{ items: string[] }` 列出已配置的 provider（不返回值） |
| PUT | `/api/config/keys` | 仅桌面：写入 `<covelHome>/keys.env`；body `{ provider: value }` |
| GET | `/api/config/settings` | 仅桌面：读取 `<covelHome>/settings.json`（统一的 SettingsStore） |
| PUT | `/api/config/settings` | 仅桌面：原子写 `settings.json`；body `{ entries: Record<string, unknown> }` |
| GET | `/api/config/proxy` | 仅桌面：读取出站请求的代理模式与生效状态 |
| PUT | `/api/config/proxy` | 仅桌面：写入代理并立即应用 |
| GET | `/api/app-update/latest` | 仅桌面：查询 GitHub 上最新的稳定 Release |
| PUT | `/api/config/data-root` | 仅桌面：改写 `config.toml` 的 `data_root` 行，需要重启服务器 |
| POST | `/api/config/open-folder` | 仅桌面：打开 config / data / logs 目录，或 `llm.toml` / `keys.env` |
| GET | `/api/config/raw` | 列出可以在应用内当文本编辑的配置文件 |
| GET | `/api/config/raw/:name` | 读取一个配置文件的文本和 `digest` |
| PUT | `/api/config/raw/:name` | 校验并保存文本；body `{ content, baseDigest }` |

各端点的补充说明：

- `GET /api/worlds/:id/plugin-plan`：返回 `selection: { requestedPluginIds, requiredContracts, requiredDataContracts }`、按世界偏好排序的全部 `packs`、可选 `selectedPackId`、`defaultPluginIds` 和最多 256 条 `diagnostics`。
  - 只有第一个玩法包引用决定初始包。未知首包报告 `unknown-pack`，不自动选别的包；备选包不展开为默认请求。
  - 独立插件请求与选中包的请求构成 `defaultPluginIds`。提交的 ID 都已安装；`missing-plugin` 诊断带 `pluginId`、`path` 和可选 `packId`。其他诊断码为 `invalid-reference`、`redundant-reference`、`unknown-pack`，可带 `reference`。
  - 初始包使用公开世界名称、简介与标签，`pluginPitch` 逐字段覆盖；派生介绍不保存，见[插件选择](./world-data.md#插件选择pluginpolicy)。
- `GET /api/ui-specs`：带 `sessionId` 时只返回该会话已激活的插件；不带则返回全部插件。详见[下文](#get-apiui-specs)。
- `GET /api/llm-config`：`llm.toml` 解析失败时回退到默认配置，并附带 `error` 字段。当 `X-Slot-Config.customPresets` 中的条目或预设通过 `source`（`<pluginId>/<sourceId>`）和可选 `account` 绑定插件供应商源时，`GET /api/llm-config` 与 `GET /api/presets` 会附带 `source`、`account` 及就绪标识 `credentialSource`（如适用），不泄露私钥或未公开的插件内部端点。
- `POST /api/llm-config/reload`：原地应用到运行中的 gateway，返回 `{ ok, slots, error? }`。
- `GET /api/provider-keys`：
  - 只返回 `{ providers: { [provider]: { configured: true } } }`。
  - 状态来自对所有 `*_API_KEY` 的动态扫描。不含原始或掩码后的密钥内容，桌面客户端也一样。
  - `demo` / `commercial` 层级**需要运维 token**，因为已配置的 provider 清单属于运维信息。
- `GET` / `PUT /api/config/server-settings`：这些是由服务端执行的设置（`scope: "server"`）。PUT 的 body 是 `{ entries: { [key]: value | null } }`，按注册表校验。详见上文 [Server settings](#server-settings)。
- `GET /api/config/proxy`：返回 `{ mode, url?, effective, systemAvailable }`。
- `PUT /api/config/proxy`：body 是 `{ mode: "direct" | "system" | "http" | "socks", url? }`。HTTP/S 和 SOCKS5 地址可以在 URL 里带认证信息。
- `GET /api/app-update/latest`：通过当前代理查询，返回 `{ version, name, publishedAt }`。
- `GET /api/config/raw`：可编辑的文件是 `llm.toml`，桌面模式下还有 `config.toml`。返回 `{ items: [{ name, path, exists, applies }] }`。
- `GET /api/config/raw/:name`：文件不存在时，`content` 是一份起始内容。
- `PUT /api/config/raw/:name`：`llm.toml` 保存后立即重载。

`PUT /api/config/proxy` 按固定顺序执行，写盘失败不会留下半套状态：

1. 先准备并验证新的传输。
2. 再原子地把配置写入磁盘。
3. 最后在进程内生效。

磁盘写入失败时，原来的 dispatcher 和 GET 返回的状态都保持不变。

> [!NOTE]
> 给服务器代码的作者：底层 `prepareOutboundProxy()` 提供 `commit()` / `dispose()`，没有提交的传输由调用者释放；`configureOutboundProxy()` 用于立即应用。

#### GET /api/config/keys

`GET /api/config/keys` 和写入接口一样：设置了 `COVEL_DESKTOP_REST_TOKEN` 时，必须携带匹配的 Bearer token，否则返回 `401`。

#### PUT /api/config/keys

仅桌面可用。把 provider 密钥写入 `<covelHome>/keys.env`。

- body 是 `{ provider: string | null }`。空字符串或 `null` 表示删除这个密钥。
- 整批输入先校验。值里有换行，或者是其它类型时，返回 `400`，文件和运行时都保持原状。
- 文件原子写入成功后，运行时的密钥才更新，立即对回合、连接测试和模型列表生效。外部环境（shell、`.env`、`.env.llm`）的密钥始终优先；删除或替换本地密钥只改变保存的副本，不清除或覆盖外部密钥。

桌面应用（Electron）保存密钥时的行为：

- 它提交完整的密钥列表。已有、但这次没出现的 provider 会被转成显式删除。
- 清空最后一个密钥时，文件和运行时的值一起清除。
- 只有连不上 sidecar 时才回退到本地保存。HTTP 请求被拒绝不会触发本地覆盖。

<a id="get-plugin-assetspluginiddigest"></a>

#### GET /plugin-assets/:pluginId/:digest/*

所有宿主配置中均公开，不验证会话、令牌或 cookie。只读取当前非错误插件的已索引 UI 根目录。依次检查 ID 和摘要、原始及解码路径段、发布清单和读取时的真实路径边界。隐藏路径、遍历、编码分隔符、链接、未发布文件、大小或内容哈希变化和过期摘要都返回同一份 `404 { "error": "File not found" }`，带 `Cache-Control: no-store` 和 `X-Content-Type-Options: nosniff`。

`/plugin-assets` 及其子路径中不匹配资源路由的请求也返回相同的 404，包括编码点路径段规范化后缺少插件 ID 或摘要的路径；不会进入公共静态文件或应用首页的回退路由。

成功的 GET 和 HEAD 带清单中的 MIME、`nosniff`、`ETag`、`Content-Length`、`Referrer-Policy: no-referrer`。入口 HTML 使用 `Cache-Control: no-cache`，其余资源使用 `Cache-Control: public, max-age=31536000, immutable`。入口 ETag 包含宿主桥脚本的摘要，使宿主升级能在同一个插件 URL 上刷新 HTML。精确匹配的 `If-None-Match` 返回 304、无响应体，并保留相应缓存策略。不发送 Set-Cookie 或 Cross-Origin-Resource-Policy。只有已校验的公开页面 JavaScript（包括桥）在 GET、HEAD 和 304 响应中发送 `Access-Control-Allow-Origin: *`，供不透明源匿名加载脚本并报告未处理的 Promise 拒绝；不允许凭据。其他资源和缺失文件不发送 CORS 允许头，`/api` 的来源拒绝规则不变。入口 HTML 使用[页面 CSP 和宿主注入的桥](./ui-panels.md#多文件页面)；其他文件使用 `Content-Security-Policy: sandbox`。保留 `X-Frame-Options: SAMEORIGIN`。不走媒体令牌处理。

#### GET /api/ui-specs

声明式实时视图可组合 [SessionMessages / SessionComposer](./ui-components.md#实时会话视图组件)。它们复用现有 `/api/actions` 的玩家来源行动及交互响应，无新增路由、事件或桥接能力。读取视图不执行运行时或写插件数据。

返回插件的 UI 声明，按 slot 分组。前端在启动时调用它，用来动态构建右侧面板的标签页、消息区的 block 渲染器和插件视图导航。

单文件 webview 返回 `webview: { html, height? }`，多文件视图返回 `webview: { url, height? }`，不返回作者字段 `root` 和 `entry`。URL 包含全部发布文件的摘要；重新注册后重建索引，旧 URL 返回 404。只有视图允许 `root`；在 `right` 或 `message` 中声明会得到 `webview.root` 诊断。

**查询参数：**

| 参数        | 类型           | 说明                                                                                                   |
| ----------- | -------------- | ------------------------------------------------------------------------------------------------------ |
| `sessionId` | string（可选） | 指定后只返回该会话已激活的插件；会话不存在返回 `404 session_not_found`；省略时返回 registry 中全部插件 |

**响应格式**：

```json
{
  "right": [
    {
      "pluginId": "codex",
      "specs": [{
        "specVersion": 1,
        "id": "codex",
        "group": "codex",
        "label": { "zh": "知识图鉴", "en": "Codex" },
        "icon": "book-open",
        "dataSource": { "namespace": "entries" },
        "view": { "component": "Stack", "children": [...] }
      }]
    }
  ],
  "message": [...],
  "view": [...],
  "segment": [...],
  "theme": [...],
  "diagnostics": []
}
```

每个 slot 是一个数组，元素为 `{ pluginId, specs[] }`。`theme` 使用独立的已解析主题类型；其他位置从插件的 `ui/*.json` 加载面板、视图或模板 spec。

**校验与 `specVersion`**：

- 聚合时，每个 spec 都用 `pnpm validate:plugin` 的同一套规则校验（结构、`specVersion`、数据归属、`webview`）。
- `specVersion` 可以省略，按 v1 处理。声明的版本高于服务端支持的版本（当前 `CURRENT_UI_SPEC_VERSION = 1`）会被拒绝。
- 一个 spec 校验失败，**不会影响整个响应**：只把它从所在的 slot 里去掉。
- 失败原因写在顶层的 `diagnostics[]` 里，每项是 `{ pluginId, runtimeId, slot, specIndex, declaredPath?, specId?, issues[{ path, message, code }] }`（`declaredPath` 是清单里写的 spec 路径），说明是哪个插件、哪个字段、什么问题。文件读不出来（不存在、不是 JSON、指向插件目录以外）也写在这里；`code` 都是 `invalid`。
- 带 `sessionId` 时，`diagnostics` 只包含该会话已激活的插件。

`view` 始终为数组（可以为空），项为 `{ pluginId, specs }`。仅列出当前会话活跃插件的视图；同一插件重复的视图 ID 保留第一份，其余报告 `slot: "view"` 诊断。这里只读取 UI JSON、HTML 和已发布资源，不导入插件代码，不需要服务端代码审批。读取会话的玩家授权在浏览器挂载前单独处理，见[插件视图](./ui-panels.md#插件视图)。

`segment` 始终为数组（可以为空），项为 `{ pluginId, specs }`，是 `contributes.ui.segment` 的段落模板，按与 `message` 相同的会话筛选，插件的顺序就是模板同级时的先后。缺少 `match`、写了 `webview` / `dataSource` 等面板字段或带 `on` / `watch` 的模板报 `slot: "segment"` 诊断，同一插件的其他模板照常返回。见[段落模板](./ui-panels.md#段落模板)。合法的说话人头像模板 `CharacterAvatar` 走相同校验、逐项诊断与正文回退路径，响应字段不变。

`theme` 必须为 `{ pluginId, specs: ResolvedPluginTheme[] }` 数组，与视图使用相同的会话 owner 门禁和可运行插件筛选。返回完整本地化文本映射、校验后的 tokens/layout、生成的 `cssText`、完整 SHA-256 `contentHash` 和可选 `assets: { digest, files: [{ path, mime, size }] }`；不暴露源 CSS、磁盘根目录、会话数据或能力。诊断使用 `slot: "theme"`，CSS 问题可含包内 `file`。位图通过既有无凭据 `/plugin-assets/<pluginId>/<digest>/<path>` 路由提供 GET/HEAD、ETag、不可变缓存和 `nosniff`，没有 HTML 入口或 bridge。过期、未列出或被替换文件统一 404，页面规则不变。编译和身份规则以[插件主题](./theme-packages.md#插件提供的受限主题)为准；玩家通过设备 SettingsStore 选择；主题没有新增 action、RPC、SSE 或能力授权。现有页面主题快照只投影当前会话的安全配色和身份，详见[主题契约](./theme-packages.md#在会话中选择)。

**开发热重载**：`POST /api/plugins/:id/reload` 重新加载一个社区插件。

- 请求 body：`{ "sessionId"?: string }`。
- 响应：`{ "ok": true, "pluginId": string, "generation": string }`。
- 只在开发环境、只对社区插件可用，需要通过安装 API 的鉴权。新鲜证明为声明式的包无需代码授权即可发布；其他包的代码导入要求该会话当前持有服务端代码授权，未授权时仅发布元数据。
- 重载失败返回 `409 plugin_reload_failed`，旧的一代继续生效。
- 功能关闭时返回 `403 plugin_reload_disabled`。
- 已经开始的执行继续用旧一代的能力、handler 和 guard；之后的执行用新一代。
- 资源排空，以及哪些模块会重新加载，见[开发时单插件热重载](./plugin-extensions.md#开发时单插件热重载)。

**读取模型**（这些数据从哪里来）：

- UI 声明来自启动时发布到 registry 的 manifest 快照。静态的 `ui/*` 资源按这份快照惰性加载并缓存。
- runtime 的 UI 资源目录和文档路径，取自 discovery 快照里保存的实际 `PLUGIN.md` / `RUNTIME.md` 路径，不从 runtime ID 里的斜杠推断目录。
- GET 请求不会重新发现插件，不会重读 `PLUGIN.md`，也不会把 UI 定义写入 `plugin_data`。
- 开发模式下，社区插件目录有变化时 registry 自动重载；也可以显式调用 `POST /api/plugins/:id/reload`。
- builtin 插件和生产环境需要重启服务器。

## 详细文档

下面按功能分组，逐个说明端点的请求、响应和错误。通用的响应外形、错误信封和鉴权方式见[概览](#概览)，这里不再重复。

### 健康检查

#### `GET /api/health`

检查服务器是否在运行，并报告当前使用的存储。

**响应:**

```json
{
  "status": "ok",
  "version": "1.0.0",
  "bootId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "timestamp": "2025-01-15T10:00:00.000Z",
  "operatorTokenRequired": false,
  "deployment": {
    "form": "personal"
  },
  "storage": {
    "data": {
      "backend": "sqlite",
      "durable": true,
      "frontendMode": "remote"
    },
    "media": {
      "backend": "sqlite",
      "configuredBackend": "mirror",
      "enabled": true,
      "durable": true
    },
    "vector": {
      "backend": "embedded",
      "capable": true,
      "driver": "sqlite-vec",
      "modelCount": 0,
      "tableCount": 0
    },
    "migrations": [
      {
        "id": "browser:idb:cache-media",
        "domain": "browser",
        "backend": "idb",
        "version": 1,
        "status": "managed-by-backend",
        "description": "Browser UI state and media caches use a lightweight IndexedDB schema; durable game data lives in the separate Dexie BrowserVault."
      }
    ]
  },
  "vector": {
    "capable": true,
    "driver": "sqlite-vec",
    "modelCount": 0,
    "tableCount": 0
  }
}
```

| 字段                                      | 说明                                                                                                                                                                                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`                                 | 应用版本号。                                                                                                                                                                                                                       |
| `bootId`                                  | 服务器启动 ID（UUID）。每次重启都会变，可以用它发现服务器重启过。                                                                                                                                                                  |
| `operatorTokenRequired`                   | 管理请求是否校验运维 token。除 personal 形态外都是 `true`：browser-private 形态和 `demo` / `commercial`。                                                                                                                          |
| `deployment.form`                         | 宿主配置的形态：`personal` / `browser-private` / `hosted`。规则见[安全边界](../internals/security.md#host-profile)。                                                                                                               |
| `deployment.modelRelay`                   | 服务端是否经玩家浏览器访问玩家电脑或局域网上的模型（[本地模型中继](#本地模型中继-1)）。personal 形态是 `false`，共享形态是 `true`。                                                                                                |
| `deployment.capabilities`                 | 宿主启动时解析的 L1 能力天花板映射（键名来自 `@covel/shared/permissions` 中的 `CAPABILITY_KEYS`），值为 `enabled` / `operator-only` / `disabled`。规则见[安全边界](../internals/security.md#能力天花板l1)。                        |
| `deployment.source`                       | 这个构建来自哪份源代码，只在运营者配置了时出现。`repository` 是 `COVEL_SOURCE_REPOSITORY` 的 `https` 地址；`commit` 是 `COVEL_SOURCE_COMMIT`，没设置时取 Render 的 `RENDER_GIT_COMMIT`，必须是 7–40 位十六进制。不合格的值不返回。 |
| `storage.data.backend`                    | 服务端当前的数据存储后端：`memory` / `sqlite` / `pg`，默认 `sqlite`。                                                                                                                                                              |
| `storage.data.frontendMode`               | 前端数据模式。`local`：数据存在浏览器的 BrowserVault 里。`remote`：数据经服务端 API 存在服务端。                                                                                                                                   |
| `storage.media`                           | 媒体存储的配置值、实际后端、是否启用、是否持久。                                                                                                                                                                                   |
| `storage.migrations`                      | 已登记的迁移域、版本和状态。SQL 迁移由服务端执行，IndexedDB 迁移在浏览器升级数据库时执行。                                                                                                                                         |
| `vector.capable`                          | 当前后端能否做向量检索。取决于存储类型，以及向量扩展是否可用。                                                                                                                                                                     |
| `vector.driver`                           | `sqlite-vec` / `pgvector` / `in-memory` / `external` / `none`                                                                                                                                                                      |
| `vector.modelCount` / `vector.tableCount` | 已注册的 embedding 模型数量，以及对应的物理表数量（每个模型一张表）。                                                                                                                                                              |

Web 设置页根据 `operatorTokenRequired` 决定是否显示“运维访问”页。`deployment.form` 不是 `personal`、并且 `storage.data.frontendMode` 是 `local` 时，Web 页面顶部显示公开体验站的提示，链接到[在公开体验站上玩](../start/hosted-trial.md)和 `deployment.source`。顶层的 `vector` 与 `storage.vector` 是同一份数据。

### 本地模型中继

共享形态的服务端访问不到玩家的电脑和局域网，模型地址在那里时，请求由玩家的浏览器转发。规则和安全边界见[安全边界](../internals/security.md#local-model-relay)。

**通道号。** 浏览器为每个页面生成一个随机通道号（32–128 个 `A-Z a-z 0-9 _ -` 字符），放在 `X-Model-Relay` 请求头里：

- 这组端点的每个请求都必须带它，缺失或格式不对返回 `400 model_relay_channel_required`。
- 模型请求（和 `X-Provider-Keys` 一起）也带它。服务端只把这个请求里、地址在本机或局域网上的模型调用交给它点名的通道。
- personal 形态的服务端对这组端点返回 `404 model_relay_unavailable`，也不使用这个请求头。

#### `GET /api/model-relay/stream`

SSE。先发一个 `ready` 事件，之后每 15 秒发一行注释保持连接。事件：

| 事件      | `data`                                                                                   |
| --------- | ---------------------------------------------------------------------------------------- |
| `ready`   | `{}`                                                                                     |
| `request` | `{ "type": "request", "id", "url", "method": "GET" \| "POST", "headers": {…}, "body"? }` |
| `cancel`  | `{ "type": "cancel", "id" }`：服务端不再需要这个请求的回答                               |

同一个通道号重新连接时，新连接替换原来的连接，服务端关闭原来的流，原连接上还没回答完的请求失败。打开这条流和事件流一样按 IP 限流（`RATE_LIMIT_RPM`，超出时 `429`）；每个进程最多 512 个通道，超出时返回 `503 model_relay_busy`。

#### `POST /api/model-relay/requests/:id/head|chunk|end|fail`

浏览器按顺序回答一个请求：

- `head`：JSON `{ "status": 200–599, "statusText"?, "headers": { … } }`，最多 100 个响应头。
- `chunk`：`application/octet-stream` 的一段正文，每次不超过 1 MiB。
- `end`：正文结束。
- `fail`：JSON `{ "message" }`（1–500 字符）。服务端把它作为 `Local model relay: <message>` 错误交给模型调用。

成功返回 `204`。请求号不属于这个通道时返回 `404 model_relay_request_unknown`；顺序不对返回 `409 model_relay_out_of_order`；状态行或响应头格式不对（响应头名不是 HTTP token，值或 `statusText` 里有换行等控制字符）返回 `400`，平台仍拒绝构造这个响应时返回 `400 model_relay_invalid_answer`，这两种情况下请求都会失败；回答超过 64 MiB 返回 `413 model_relay_too_large`，服务端同时发出 `cancel`。

### 世界管理

#### `GET /api/worlds`

列出所有已加载的世界。每一项是**摘要**（`@covel/shared` 的 `WorldSummary`），只带世界列表、卡片和开局准备页头部要显示的字段，不带大块内容。

摘要里有什么、没有什么：

- 没有 `lore` 和 `dimensions`。
- 顶层可选的 `updateAvailable` 比较包文件与记录导入时保存的摘要：不同为 `true`，相同为 `false`。没有包、没有已保存摘要，或包当前不可读时省略。每次读取重新检查，不写世界记录，也不查询 GitHub。
- `metadata` 只保留这些键：`source`、`storage`、`packageManaged`、`generated`、`cover`、`accentColor`、`supportedLocales`、`packageInfo`、`defaultViewMode`、`pluginSettings`、`plugins`、`pluginPitch`，以及 `localizedText` 里的 `name` / `description`。
- 各语言的设定正文 `localizedText.lore` 不在摘要里。
- 其余键（`dimensions`、`embeddedCharacters`、`embeddedLorebook`、`characterSchema`、`worldData` 等）要用 `GET /api/worlds/:id` 读完整记录。
- 世界的插件选择解析结果见 `GET /api/worlds/:id/plugin-plan`。

内置四个世界的列表约 3.9 KB。

**响应:**

```json
{
  "items": [
    {
      "id": "mistport",
      "name": "云溟界",
      "description": "一个漂浮于云层之上的奇幻世界...",
      "locale": "zh-CN",
      "metadata": {
        "source": "file",
        "supportedLocales": ["zh-CN", "en-US"],
        "cover": "media/gallery/cover.webp",
        "accentColor": "#5b8def",
        "packageInfo": {
          "version": "0.3.0",
          "author": { "name": "Covel Contributors" },
          "license": "MIT"
        },
        "localizedText": {
          "name": { "en-US": "Mistport" },
          "description": { "en-US": "A fantasy world above the clouds..." }
        }
      },
      "createdAt": "2025-01-15T10:00:00.000Z",
      "updatedAt": "2025-01-15T10:00:00.000Z"
    }
  ]
}
```

#### `GET /api/worlds/:id`

读取一个世界的**完整记录**：`lore`、`dimensions` 和全部 `metadata`。列表只返回摘要，所以需要设定正文或维度的地方（开局准备页、世界详情、世界编辑器）读这一条。响应也带与列表相同规则的可选 `updateAvailable`。

**参数:**

| 参数 | 位置 | 说明                     |
| ---- | ---- | ------------------------ |
| `id` | 路径 | 世界 ID（如 `mistport`） |

**响应 200:**

```json
{
  "id": "mistport",
  "name": "云溟界",
  "description": "一个漂浮于云层之上的奇幻世界...",
  "locale": "zh-CN",
  "metadata": {
    "source": "file",
    "dimensions": {},
    "plugins": [
      "pack:traditional-story",
      "plugin:character-blueprint",
      "plugin:story-events"
    ],
    "worldData": {
      "schemaVersion": 1,
      "sources": [
        {
          "id": "dimensions",
          "target": "world:metadata.dimensions",
          "digest": "sha256:...",
          "order": 0,
          "origin": "world",
          "diagnostics": { "info": 0, "warning": 0, "error": 0 }
        }
      ]
    }
  },
  "createdAt": "2025-01-15T10:00:00.000Z",
  "updatedAt": "2025-01-15T10:00:00.000Z"
}
```

**响应 404:**

```json
{
  "error": "World not found"
}
```

#### `POST /api/worlds`

创建一个世界记录。

- `id` 可以省略，服务端会生成 `world-<uuid8>`。
- `id` 已存在时不会覆盖，返回 `409 world_already_exists`。
- 修改已有世界用 `PATCH /api/worlds/:id`。

**请求体:**

```json
{
  "id": "my-world",
  "name": "自定义世界",
  "description": "我的自定义世界描述",
  "locale": "zh-CN",
  "metadata": {}
}
```

**响应 201:**

```json
{
  "id": "my-world",
  "name": "自定义世界",
  "description": "我的自定义世界描述",
  "locale": "zh-CN",
  "metadata": {},
  "createdAt": "2025-01-15T10:00:00.000Z",
  "updatedAt": "2025-01-15T10:00:00.000Z"
}
```

#### `GET /api/worlds/:id/dimensions/export`

导出作者写的全部维度定义（含 `schema`、`initialValue` 和可选的 `updateRule`），格式是 YAML 或 JSON。它导出的是定义，不是某个会话里维度的当前值。

**参数:**

| 参数     | 位置 | 说明                    |
| -------- | ---- | ----------------------- |
| `id`     | 路径 | 世界 ID                 |
| `format` | 查询 | `yaml`（默认）或 `json` |

**响应:** 以 `Content-Disposition: attachment` 返回维度数据文件。

**错误:**

| 状态码 | 什么时候                      |
| ------ | ----------------------------- |
| 400    | `format` 不是 `yaml` / `json` |
| 404    | 没有这个世界                  |

#### `POST /api/worlds/:id/dimensions/import`

用请求里的内容**整体替换**世界的维度定义。

- 导入后，活跃的会话会收到“作者源已变化”的通知。
- 来自世界包的世界被标上 `packageModified`，和 `PATCH` 一样。
- 会话里的当前值不会自动重置。已有会话要显式调用同步端点来采用新定义，同步时会检查冲突。
- 任何合法的维度 ID 都用同一种定义格式。

**请求体:**

```json
{
  "dimensions": {
    "reputation": {
      "name": "声望",
      "schema": { "type": "integer", "minimum": 0, "maximum": 100 },
      "initialValue": 0,
      "updateRule": "完成居民委托后增加 5，只计已完成的委托。"
    }
  }
}
```

**响应:** 更新后的 WorldRecord。

**错误:**

| 状态码 | 什么时候                                                      |
| ------ | ------------------------------------------------------------- |
| 400    | 请求体里没有对象类型的 `dimensions`                           |
| 422    | 维度定义、schema 或初值校验失败。未知的 schema 关键字会被拒绝 |

校验不会替你转换类型，也不会补默认值。格式与限制见 [World Data](./world-data.md#动态世界维度dimensions)。

> [!IMPORTANT]
> 只接受上面这种统一的维度定义。用其他格式写的世界文件需要改写，受影响的开发世界、会话与快照需要重建；没有格式迁移，也没有读取回退。

#### `PATCH /api/worlds/:id`

部分更新一个世界。可以更新基础字段，也可以直接提交顶层的 `dimensions`。

行为：

- 顶层 `dimensions` 会写入 `metadata.dimensions`。浏览器本地编辑同样更新这份规范字段与展示字段，空表在存档点上传／恢复后仍保持清空。
- `metadata` 是合并写入：没提到的同级字段保留原样。
- `dimensions` 与 `metadata.dimensions` 都会经过世界维度校验。
- 新会话、预检和同步用这条记录里的维度和 `characterSchema`，不读世界包里的文件。
- 世界来自世界包（`metadata.source` 是 `file` 或 `generated-file`，或者带 `packageManaged`）时，记录被标上 `packageModified: true`。之后启动加载、文件重载和更新都保留这条记录，不用包文件覆盖它。规则见[世界记录和世界包](./world-data.md#世界记录和世界包)。

**请求体示例:**

```json
{
  "description": "更新后的描述",
  "dimensions": {
    "cityWall": {
      "name": "城墙耐久",
      "schema": { "type": "number", "minimum": 0, "maximum": 100 },
      "initialValue": 100,
      "updateRule": "只根据明确发生的损坏或修复更新；程度不明时保持原值。"
    }
  }
}
```

#### `POST /api/worlds/:id/restore-package`

把包世界换成磁盘上的包版本，可应用 `updateAvailable` 提示的更新，也可撤销应用里的修改。

- 服务端重新读取世界包，用读到的数据和设置替换世界记录，并去掉 `packageModified`、更新 `metadata.packageDigest`。包没有再变化时 `updateAvailable` 变为 `false`。已保存的会话数据保留。之后启动加载和文件重载重新让记录跟随文件。
- 世界的来源（`metadata.source`、`metadata.storage`）和创建时间保持原值。
- 维度定义变了时，使用这个世界的会话收到 `world.dimensions.changed` 通知。会话里已有的值不会被重置。
- 请求体可以是空对象。

**响应:** 恢复后的 WorldRecord。

**错误:**

| 状态码 | `code`                   | 什么时候                                               |
| ------ | ------------------------ | ------------------------------------------------------ |
| 404    | `world_not_found`        | 没有这个世界                                           |
| 409    | `world_not_from_package` | 这个世界不是从世界包来的（例如存在数据库里的生成世界） |
| 409    | `world_package_missing`  | 世界目录里找不到这个世界的包                           |
| 409    | `world_deleting`         | 世界正在删除                                           |
| 422    | `world_package_invalid`  | 世界包读不出来；改过的记录保持原样                     |

#### `POST /api/worlds/:id/sync-dimensions`

作者和工具用的接口，把世界记录里当前的维度定义同步到 `sessionId` 指定的一个活跃会话。应用没有供玩家操作的入口。这个端点直接尝试写入，不支持 dry-run；想先预览，或者需要通用的同步选项，用 [`sync-data`](#post-apiworldsidsync-data)。

它只处理维度：使用 `world_data_import_ledger` 账本和受保护的 `_dimensions` 记录，不写 `entries`，也不写常驻 lorebook，也不清理其他导入的数据。

每个维度按下面的规则处理：

| 情况                                 | 结果                                     |
| ------------------------------------ | ---------------------------------------- |
| 定义没变                             | 保留已经演化的值，不重新应用初值。       |
| 新增的维度                           | 用合法的初值初始化。                     |
| 定义被修改或删除                     | 只有值还等于导入基线的记录可以直接应用。 |
| 值已演化、被手改，或还有待结算的义务 | 报告冲突，定义、值和版本都保持原样。     |

- 有冲突的维度保持原样并列在报告里，其余维度照常应用。
- 写入事务内会再校验一次，并发的写入不会被覆盖。
- schema 变了不会自动迁移当前数据。
- 成功后，公共读取会按已提交的当前值重新发布。

**请求体:**

```json
{ "sessionId": "mistport-abcd1234" }
```

**响应:**

```json
{
  "ok": true,
  "imported": true,
  "dryRun": false,
  "diagnostics": [],
  "planned": 2,
  "upserted": 1,
  "deleted": 0,
  "unchanged": 1,
  "conflicts": [],
  "mediaRefs": []
}
```

#### `POST /api/worlds/:id/world-data/preflight`

预检与 `sync-data`、`sync-dimensions` 共用接收者准入顺序：先检查当前授权、加载错误和故障暂停，再解析固定插件集合的依赖。直接或间接依赖不可用时，接收者也不参与写入，已有托管数据保留。公开来源的省略提示可以携带声明标题 `publicLabel`；隐藏来源不携带标题或身份。

预检也检查接收插件声明的[维度引用和候选值](./world-data.md)，错误诊断使用 `dimension-reference`。玩家响应只返回安全说明；文件和记录位置保留在作者校验里。正式导入与同步使用同一检查。

只读地预检一次 worldData 导入：告诉你会导入多少条、写到哪里，但什么都不写。目的数据集违反 schema 或 `set` 规则时返回安全的 error 诊断；来源位置和记录详情只在作者校验中提供。媒体占位值只检查 `set` 准入，实际索引记录的 schema 与最终大小在 apply 时检查；预检不物化媒体。

请求有两种写法：

- 传 `sessionId`：使用这个会话固定集合中当前已授权且未熔断的插件，以及会话内容语言。请求里的 `plugins`、`excludedPlugins` 和 `locale` 会被忽略。
- 只传 `plugins`：作为新会话请求，与实际数据需求及 `excludedPlugins` 一起解析；可用 `locale` 预览世界支持的内容版本。

维度和角色 schema 读世界记录，和创建会话一样；其他数据读世界包的 `data/`。

预检不会加载也不会执行 `worldProjections` handler，所以 projection 的输出不计入 `planned` / `targets`。响应会带安全的 warning；这部分推迟到真正导入或同步时执行。

世界声明了维度，而这组插件里没有提供 `world.dimensions@1` 的，响应带一条 `code: "dimension-provider-missing"` 的 warning：这些维度不会导入。开局准备页据此提示玩家。

这组插件里有不止一个提供 `world.dimensions@1` 的，返回 `409 { "code": "dimension_provider_conflict", "details": { "candidates": [...] } }`，不管世界有没有声明维度。一局游戏只用一个负责维度的插件，服务端不替玩家挑：开局准备页列出 `candidates`，让玩家留下一个。`sync-data` 和 `sync-dimensions` 遇到同样的情况也返回这个 409。

**请求体:**

```json
{ "plugins": ["character-blueprint", "char-creator", "living-world-rules"] }
```

或：

```json
{ "sessionId": "haruka-academy-abcd1234" }
```

**响应:**

```json
{
  "imported": true,
  "planned": 12,
  "diagnostics": [],
  "targets": [
    {
      "kind": "plugin-data",
      "target": "contract:character.blueprints@1",
      "sourceId": "cast",
      "pluginId": "character-blueprint",
      "namespace": "blueprints",
      "key": "kamishiro-mio"
    }
  ]
}
```

#### `POST /api/worlds/:id/sync-data`

作者和工具用的接口，把世界包里更新过的 worldData 同步到 `sessionId` 指定的一个已有会话。应用目前没有供玩家操作的同步入口。**默认只预览（dry-run）**，传 `dryRun: false` 才写入；实际写入要求会话为 `active`。

更新世界包、文件热更新、启用插件和批准插件运行服务端代码都不会自动调用它。接口使用会话已保存的 `activePlugins`，不启用插件，不重新运行开局流程，也不重写历史故事。玩家要使用新的开局数据，请新开会话；正文仍按[世界数据](./world-data.md)中“改文件后自动重载”的规则更新。

**请求字段:**

| 字段        | 类型    | 必填 | 说明                                                            |
| ----------- | ------- | ---- | --------------------------------------------------------------- |
| `sessionId` | string  | 是   | 要同步的会话，必须属于这个世界                                  |
| `dryRun`    | boolean | 否   | 默认 `true`。`false` 才写入                                     |
| `force`     | boolean | 否   | 覆盖普通导入 row 的 `modified` / `missing` 冲突。不绕过维度保护 |

真正移除托管记录需要目的数据集的 `delete`；替换只需要 `set`。dry-run 和 apply 都报告拒绝，整次同步不做语义变化；`force` 不能绕过数据集 schema、`ops` 或大小规则。可选投影的无效输出则 warning 并推迟，保留旧记录和账本。

**同步哪些数据:**

- 已有记录的覆盖和删除，只处理账本 `world_data_import_ledger` 里 `managed=true`、属于当前世界的 row；本次计划里的新记录也会导入并记入账本。
- 用 `valueHash` 判断玩家或插件有没有改过目标数据。
- 维度定义也在同一本账里。维度来自世界记录，所以在应用里改过的维度也会同步；其他 worldData 来自世界包的 `data/`。

**冲突怎么处理:**

- 有冲突的 row 保持原样并列在 `conflicts` 里，其余 row 照常同步。`upserted` / `deleted` 是实际写入和删除的数量。
- 冲突不会拦住别的 row。玩过的会话总有已经演化的维度；如果冲突拦住全部同步，世界包后来新增的资料（例如立绘）就永远进不了旧会话。
- 维度的源没变时，不重置进度。
- 作者修改或移除了维度，而会话里的值已演化、被手改，或还有待结算的回执时，报告冲突。
- `force: true` 不解除这些维度保护，不触发结构迁移，也不强制重置。
- 会话现在没有启用提供 `world.dimensions@1` 的插件时，维度不参与同步：已有的维度记录原样保留，响应带一条 `dimension-provider-missing` warning。

**并发:**

- 读取 source、校验 schema 和运行 projection Worker 都在会话写锁之外完成。dry-run 全程只读。
- 真正写入时，服务端先取一把短锁，再重新核对世界、locale、活跃插件和审批范围。准备计划期间这些发生了变化，返回 `409`（`world_data_sync_plan_stale`）。

**请求体:**

```json
{ "sessionId": "haruka-academy-abcd1234" }
```

执行写入：

```json
{ "sessionId": "haruka-academy-abcd1234", "dryRun": false }
```

强制覆盖普通导入 row 的 modified/missing 冲突（不绕过维度保护）：

```json
{ "sessionId": "haruka-academy-abcd1234", "dryRun": false, "force": true }
```

**响应:**

```json
{
  "ok": true,
  "imported": true,
  "dryRun": true,
  "diagnostics": [],
  "planned": 12,
  "upserted": 2,
  "deleted": 1,
  "unchanged": 9,
  "conflicts": [
    {
      "target": "contract:character.blueprints@1",
      "key": "kamishiro-mio",
      "sourceId": "cast",
      "reason": "modified"
    }
  ]
}
```

**错误:**

| 状态码 | `code`                       | 什么时候                                       |
| ------ | ---------------------------- | ---------------------------------------------- |
| 400    | —                            | 缺少 `sessionId`，或会话不属于这个世界         |
| 404    | —                            | 会话不存在                                     |
| 409    | `world_data_sync_plan_stale` | 准备计划期间，世界、locale、插件或审批范围变了 |

#### `POST /api/worlds/:id/translate`

给一个世界包增加一种语言版本。

服务端做这几件事：

1. 找出这种语言还缺哪些文字。
2. 请配置好的模型翻译：先列出世界里的名字和术语，再译名字字段，最后译正文。同一个名字只有一种译法。
3. 把译文写成世界包里主文件旁边的语言文件：`world.<locale>.yaml`、`WORLD.<locale>.md`、`data/*.<locale>.yaml`。
4. 译文里既没有 `world.<locale>.yaml` 也没有 `WORLD.<locale>.md` 时，写一份空的 `world.<locale>.yaml`。这两个文件有一个在，世界就有这种语言的版本；`world.yaml` 不变。

之后用这种语言创建的会话就使用这个版本。

**请求体:**

```json
{ "locale": "ja-JP", "idleTimeoutMs": 300000 }
```

| 字段            | 类型   | 必填 | 说明                                                                                          |
| --------------- | ------ | ---- | --------------------------------------------------------------------------------------------- |
| `locale`        | string | 是   | 要增加的语言标签                                                                              |
| `idleTimeoutMs` | number | 否   | 每次模型请求等待下一段输出的最长时间（毫秒）。含义和范围与 `POST /api/ai/generate-world` 相同 |

**限制:**

- 只写**用户世界目录**（`COVEL_USER_WORLDS_DIR`）里的世界包，也就是应用内生成的和安装的世界。
- 内置世界自带语言版本；只存在数据库或浏览器里的世界没有文件可写。这两种都返回 409。
- 译文是模型的草稿。人名、地名和语气需要人看一遍。
- 托管部署（`demo` / `commercial`）需要运维 token。

**写入的时机:**

- 模型生成期间，服务端不持有世界操作锁，也不写语言文件。
- 发布时才取锁。锁内核对世界的创建时间、包的实际路径与目录身份，在暂存副本里写语言文件，读回预检通过后替换目录并保存记录。模型等待期间你保存的编辑会保留。
- 写文件或读回失败时丢弃暂存副本；保存记录失败时恢复原包。媒体、作者文件和生成标记都随副本保留。
- 世界正在删除、已经删除，或用同一个 ID 重建过时，请求收到 SSE `error`。旧请求不会往新包里写文件，也不会清理新包的文件。

**响应:** SSE 事件流。

| `type`     | 字段                                     | 含义                                                               |
| ---------- | ---------------------------------------- | ------------------------------------------------------------------ |
| `progress` | `step`, `done`, `total`                  | `step` 为 `glossary`、`names`、`texts` 或 `long texts`             |
| `done`     | `world`, `total`, `translated`, `failed` | 重新加载后的 `WorldRecord`；原本缺多少条、译出多少条、多少条没译成 |
| `error`    | `message`                                | 失败原因；模型一条也没译出时也走这里，世界包不变                   |

**错误（流开始之前）:**

| 状态码 | `code`                     | 含义                                               |
| ------ | -------------------------- | -------------------------------------------------- |
| 400    | —                          | `locale` 不是语言标签，或 `idleTimeoutMs` 超出范围 |
| 404    | `world_not_found`          | 没有这个世界                                       |
| 409    | `world_not_translatable`   | 世界包不在用户世界目录里                           |
| 409    | `world_already_translated` | 这种语言已经没有缺的文字                           |
| 409    | `world_deleting`           | 世界正在删除                                       |

**流开始之后的失败:** HTTP 状态保持 200，失败用 `{ type: "error", message }` 表示。

- 未知的存储或 provider 错误：生产环境的 `message` 是 `Internal server error`，开发环境保留原始诊断。
- 等锁超时：`message` 是 `Session is busy, please retry`。
- 全部文本都被拒收：`message` 是第一条被拒的原因（没有翻译、回复不是 JSON、占位符被改动）。内部原因记在服务端日志里。
- 世界已删除或被替换：`message` 保留这条提示。

无论 `message` 怎么写，语言文件的发布仍是“要么全部写入，要么不写”。

#### `GET /api/worlds/:id/gallery`

列出世界包自带的图片。

世界包里 `kind: media` 的来源要到创建会话时才导入媒体库。世界列表和世界详情页还没有会话，所以这个端点直接从世界包读文件。

**有 `media/gallery.json` 时**，画廊就是这份清单：按清单顺序列出图片，并带上名称、简介和分类。清单字段见[画廊资料与前端使用](../worlds/art-direction.md#画廊资料与前端使用)。接口只读其中这些：

- `id`、`kind`（`hero` / `map` / `scene` / `still` / `portrait`；不认识的值按普通图片展示）。
- `filename` 与可选的 `webFilename`：相对 `media/` 的路径，必须是“一层目录 / 文件名”。有 `webFilename` 时展示它（体积小得多）。
- `name`、`description`、`background`、`location`：`gallery.<locale>.json` 里的译文会并成语言表，由查看者选语言。
- `spoilerLevel`：画廊在开始游玩之前展示，只列出没有声明或声明为 `opening` 的图片。

**没有这份清单（或清单无法解析）时**，列出世界数据描述符里公开的 `kind: media` 来源中的图片。`enabled: false` 和 `visibility: hidden` 的来源不列出。图片按来源顺序、文件名排序，没有名称和分类。

两种情况共同的规则：

- 只列 PNG / JPEG / WebP，最多 60 张。
- 读不出像素尺寸的文件不列出。
- 没有世界包的世界（只存在数据库或浏览器里）返回空列表。
- 世界不存在返回 404。
- 读权限与 `GET /api/worlds` 相同：这些图片是世界包的分发内容，不属于任何会话。

**封面与主题曲:**

- `world.yaml` 声明了 `cover`（`media/` 下一层目录里的图片）时，同一个文件接口也返回它，地址为 `/api/worlds/:id/gallery/<目录>/<文件名>`。世界记录的 `metadata.cover` 与 `metadata.accentColor` 原样带着这两项声明，不需要先读图集。
- `world.yaml` 声明了 `themeMusic` 且文件可以播放时（`media/` 下一层目录里的 `.mp3` / `.wav`），响应多一个 `themeMusic: { url, mime }`。地址形状与图片相同，由同一个文件接口返回。

**响应:**

```json
{
  "items": [
    {
      "id": "literature-clubroom",
      "source": "gallery",
      "url": "/api/worlds/haruka-academy/gallery/gallery/literature-clubroom.webp?v=mutk9d2a-4441o",
      "width": 1536,
      "height": 1024,
      "kind": "scene",
      "name": {
        "zh-CN": "文艺部的春日下午",
        "en": "A Spring Afternoon in the Literature Club"
      },
      "description": {
        "zh-CN": "旧社团楼三层的活动室里，稿纸、旧刊与海风等待下一次校稿。"
      }
    }
  ]
}
```

| 字段               | 说明                                                                        |
| ------------------ | --------------------------------------------------------------------------- |
| `source`           | 地址的前半段。清单里的图片是 `media/` 下的目录名，否则是描述符里的来源 ID。 |
| `url`              | 带文件版本（修改时间和大小）。文件变了，地址就变。                          |
| `width` / `height` | 读自实际展示的文件。                                                        |

前端按 `kind` 使用图片：

| `kind`            | 用法                                                       |
| ----------------- | ---------------------------------------------------------- |
| `scene` / `still` | 可以铺满屏幕作背景                                         |
| `portrait`        | 作为人物图                                                 |
| `map`             | 只完整显示                                                 |
| `hero`            | 世界自己的封面。应用没有内置封面的世界用它开场             |
| 没有 `kind`       | 按宽高比区分：宽图（宽 ≥ 高的 1.2 倍）作背景，其余作人物图 |

#### `GET /api/worlds/:id/gallery/:source/:file`

返回一张图片（或世界主题曲）的字节。

- 只响应 `GET /api/worlds/:id/gallery` 会列出的文件。
- 其他路径一律 404，包括 `..`、符号链接、未列出的目录或来源，以及清单里超出开局范围的图片。

**缓存:**

- 响应带 `ETag`。`If-None-Match` 命中时返回 304。
- 地址里的 `v` 与当前文件版本一致时，`Cache-Control: public, max-age=31536000, immutable`；否则是 `no-cache`。

### 会话管理

#### `GET /api/sessions`

列出所有游戏会话。可以用 `?worldId=` 只看某个世界的会话。

有备注名的会话返回 `saveName`。分叉存档另有 `forkOrigin`，其中 `completedPlayerTurns` 是分叉时的回合数，`parentSessionId` 是直接来源存档的 ID。来源快照已移除时，`parentSessionId` 为 `null`。

> [!NOTE]
> **隐私门禁**：同时满足下面三条时，本端点固定返回 `{ "items": [] }`，防止公网共享部署下玩家互相枚举会话。
>
> - 服务器以 `STORE_BACKEND=memory` 运行（前端是 local 模式，服务端的会话只是执行回合用的临时副本）；
> - `NODE_ENV=production`；
> - 没有设置 `ENABLE_DEBUG_PAGE`。
>
> local 模式的前端不调用这个端点（它的列表读浏览器里的数据），所以产品功能不受影响。

**响应:**

```json
{
  "items": [
    {
      "id": "mistport-a1b2c3d4",
      "worldId": "mistport",
      "status": "active",
      "phase": "setup",
      "completedPlayerTurns": 0,
      "setupRuntimes": {},
      "locale": "zh-CN",
      "activePlugins": ["pregame", "narrator"],
      "createdAt": "2025-01-15T10:00:00.000Z",
      "updatedAt": "2025-01-15T10:00:00.000Z"
    }
  ]
}
```

#### `POST /api/sessions`

创建一个新的游戏会话。

**请求体:**

```json
{
  "worldId": "mistport",
  "locale": "zh-CN",
  "plugins": ["pregame", "narrator", "codex"]
}
```

| 字段               | 类型     | 必填 | 说明                                                                                   |
| ------------------ | -------- | ---- | -------------------------------------------------------------------------------------- |
| `worldId`          | string   | 否   | 已存在、且没有在删除中的世界 ID（校验：`/^[a-z0-9_-]{1,64}$/i`）。省略时创建无世界会话 |
| `locale`           | string   | 否   | 玩家想用的内容语言，默认 `zh-CN`。见下方“内容语言”                                     |
| `plugins`          | string[] | 否   | 要激活的插件 ID 列表                                                                   |
| `id`               | string   | 否   | 客户端自定义的会话 ID。不提供时自动生成 `{worldId}-{uuid8}`                            |
| `loreOverride`     | string   | 否   | 本次会话使用的世界背景文本。见下方“世界背景”                                           |
| `autoAdvanceLimit` | number   | 否   | 自动推进上限，见[会话推进设置](#auto-advance)                                          |
| `saveName`         | string   | 否   | 存档备注名，去掉首尾空白后最多 80 个 UTF-16 码元。                                     |
| `seatRole`         | string   | 否   | 新会话的游戏身份：`player`（默认）、`host` 或 `spectator`；后两者没有角色绑定          |

**内容语言（`locale`）:**

- 会话的内容语言必须是世界实际有的语言版本。世界有这种语言（或同语言、同文字的其他地区）的版本，就用那个版本；否则用世界自己的语言。
- 实际语言与请求的不同时，响应另带 `requestedLocale`（你请求的语言）。客户端据此提示玩家：这个世界没有该语言的版本，故事将用世界的语言进行。
- 世界的语言版本是 `defaultLocale`，加上世界包根目录里每个 `world.<locale>.yaml` 或 `WORLD.<locale>.md` 的语言；加载时记进世界记录的 `metadata.supportedLocales`。应用内生成的世界只有生成时的那一种语言。
- 语言在创建后锁定。之后的回合、手动 runtime 与后台任务都用它，请求改不了。

**世界背景（`loreOverride`）:**

- 它是字符串，格式与世界文档里的背景相同。空字符串表示显式清空。
- 它在创建会话的同一次操作里保存到会话的 metadata。
- 之后的开始冒险、刷新和恢复都使用会话保存的这份背景。它不会重新读取按世界共享的编辑草稿，也不随世界后续的编辑改变。
- 不传这个字段时，会话使用世界原文。已有的会话不会自动导入世界草稿。
- Web 开局准备页把当前显示的背景文本随创建请求传入。浏览器私有模式先把它存进 BrowserVault 的会话 checkpoint，建立服务端镜像时也传入同一个值。后台草稿保存失败不影响本次会话的选择。

**模型选择:** 会话不保存独立的 `presetId`。模型路由使用槽位配置、请求级覆盖与 `runtimeModelOverrides`。

**世界包里影响创建的字段:**

| 字段                          | 作用                                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `metadata.plugins`            | 有序的 pack/plugin/contract 引用，见[插件选择](./world-data.md#插件选择pluginpolicy)                                        |
| `metadata.pluginPitch`        | 可选的 label/description/reason 覆盖；派生值不保存                                                                          |
| `metadata.packageInfo`        | 世界包的 `version` 和[作者信息](./plugins.md#作者信息)（`author`、`license`、`homepage`）。只用于世界卡片展示，不进入提示词 |
| `metadata.characterSchema`    | 创建会话时写入角色 schema（`types` / `attributes`），版本由内核管理                                                         |
| `metadata.embeddedCharacters` | 没有文件型 worldData 时，把通用的 `{id,name,aliases?,type,description?,fields?}` 记录导入会话的 `characters`                |
| `metadata.embeddedLorebook`   | 没有文件型 worldData 时，导入归世界所有的会话 lorebook                                                                      |

补充说明：

- `metadata.plugins`：解析器结合插件包声明的契约依赖和授权状态，算出激活集。它不强制锁定 core 插件。
- `contract:` 引用：
  - 创建时，世界作为一个依赖方参与解析。某个契约只有一个提供者时，它会被自动加入。
  - 这些需求随会话保存在 `metadata.pluginSelection.requiredContracts`。之后的启停与重载沿用它，不再读取世界。
  - 有需求没满足时会话照常创建：没有已安装的提供者，有多个提供者而请求里没有指定，玩家显式停用了提供者，或提供者是还在等授权的社区插件。响应在 `unmetRequirements` 里列出每一项 `{ contract, code, candidates? }`，`code` 是 `missing-provider`、`ambiguous-provider`、`excluded` 或 `approval-required`。前两种还会在服务端日志里记一条 warning。
- 世界声明了维度，而本次启用的插件里没有提供 `world.dimensions@1` 的，维度不导入，会话照常创建。响应的 `ignoredDimensions` 列出这些维度 ID；会话在没有维度的情况下运行。
- 世界数据契约没有接收插件（未安装或没有启用）时，跳过对应契约写入，会话照常创建。已启用的投影仍独立处理；同步保留被跳过写入的已有托管数据。响应的 `worldDataNotices` 带 warning；会话预检和开局后的导入或同步遵守同一条[接收规则](./world-data.md#target-uri)。
- 依赖缺失的插件：它依赖的契约没有提供者（例如玩家关掉了提供者）时，会话照常创建，这个插件自动停用。玩家要的和 `kind: core` 的这类插件仍写进 `activePlugins`，`GET /api/sessions/:id/plugins` 把它们列在 `unavailable`，依赖回来后自动恢复。规则见[会话插件选择](./plugins.md#会话插件选择)。
- `metadata.characterSchema`：Web 私有模式创建本地会话时写入同样的 schema。预设不合法时，会话不创建。
- `metadata.embeddedCharacters`：世界的角色记录，和角色文件一样导入。记录里插件声明的字段（`characterField`）交给接收的插件，键是角色 ID；角色记录本身不复制进插件数据。
- `metadata.embeddedLorebook`：AI 生成的 `server-store` / `return-only` 世界用它携带资料与规则。

**响应 201:**

```json
{
  "id": "mistport-a1b2c3d4",
  "worldId": "mistport",
  "locale": "zh-CN",
  "status": "active",
  "phase": "setup",
  "completedPlayerTurns": 0,
  "setupRuntimes": {},
  "seats": [
    {
      "id": "main",
      "controller": "human",
      "role": "player",
      "characters": "auto"
    }
  ],
  "activePlugins": ["pregame", "narrator", "codex"],
  "createdAt": "2025-01-15T10:00:00.000Z",
  "updatedAt": "2025-01-15T10:00:00.000Z",
  "metadata": {},
  "ownerToken": "e7b2c4d1-…"
}
```

响应是会话记录，加上一次性的 `ownerToken`。

**响应字段**:

| 字段                   | 类型                                             | 说明                                                                                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ownerToken`           | string                                           | 会话的 owner token，**只在这里返回一次**（服务端只存哈希）。什么时候必须携带见下方                                                                                                                                                                                             |
| `locale`               | string                                           | 会话实际的内容语言                                                                                                                                                                                                                                                             |
| `requestedLocale`      | string（可选）                                   | 只在实际语言与请求不同时出现                                                                                                                                                                                                                                                   |
| `pluginsWithoutLocale` | string[]（可选）                                 | 已启用、但没有会话语言文字的插件 ID（只有英文标签，面板显示英文）。只是提示，不影响创建                                                                                                                                                                                        |
| `unmetRequirements`    | `{ contract, code, candidates? }[]`（可选）      | 世界必需、但本会话没有启用提供者的契约。会话少了这部分照常运行。只是提示，不影响创建                                                                                                                                                                                           |
| `ignoredDimensions`    | string[]（可选）                                 | 世界声明了、但没有启用的插件能保存的维度 ID。它们没有导入。只是提示，不影响创建                                                                                                                                                                                                |
| `worldDataNotices`     | `{ level, sourceId?, code?, message }[]`（可选） | 世界数据里没有导入的部分（warning 和 error），例如只有还在等批准的社区插件接收的数据。游戏界面显示给玩家：有 `code` 的（如 `dimension-provider-missing`）换成界面语言的说明，其余的英文 `message` 收在“详情”里；见[开局后加入的接收插件](./world-data.md#开局后加入的接收插件) |
| `status`               | `'active' \| 'paused' \| 'ended'`                | 会话生命周期状态                                                                                                                                                                                                                                                               |
| `phase`                | `'setup' \| 'playing'`                           | 会话处在开局准备还是正式游玩。激活集里有 setup runtime 时初始为 `setup`，否则为 `playing`；全部 setup runtime 完成后变成 `playing`                                                                                                                                             |
| `completedPlayerTurns` | number                                           | 已提交的正式玩家回合数。setup 阶段的交互不计入；同一回合不会被重复计数                                                                                                                                                                                                         |
| `setupRuntimes`        | `Record<runtimeId, SetupRuntimeState>`           | 每个 setup runtime 的状态。见下表                                                                                                                                                                                                                                              |
| `seats`                | `Seat[]`                                         | 会话的座位。新会话是一个绑定所有玩家角色的人类玩家座位，见[会话座位](#会话座位)                                                                                                                                                                                                |

`worldDataNotices` 只在创建会话的响应里返回，服务器不保存；刷新页面后，这些提示就不见了。

`ownerToken` 什么时候必须携带：

- `DEPLOYMENT_TIER=demo|commercial`：所有会话作用域的端点都要求携带。
- `DEPLOYMENT_TIER=self`，且 `NODE_ENV=production`、实际存储为 MemoryStore：同样要求携带。
- 其余本地会话可以忽略它。详见[鉴权：Session owner token](#鉴权session-owner-token)。

`SetupRuntimeState` 有三种状态：

| `state`   | 字段                                                                                       | 含义                                                                                              |
| --------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `pending` | `generation`, `attempts`, `lastError?`                                                     | 还没完成                                                                                          |
| `done`    | `resolution: "completed" \| "waived"`, `generation`, `attempts`, `completedAt`, `warning?` | 已完成。`waived` 表示玩家跳过了它，按降级完成处理                                                 |
| `blocked` | `generation`, `attempts`, `reason`, `blockedAt`, `lastError?`                              | 用完了 `maxTriggerCount` 的尝试次数仍未完成。会话停在 setup 阶段，要用 `retry` / `waive` 端点解开 |

- `attempts` 是当前这一代里已经结束（且不是挂起）的尝试次数。
- `blocked.lastError` 是用完次数的那次尝试的错误。
- 三种状态都带 `pluginVersion`。插件版本变了，旧的 `done` 失效，runtime 以 `generation + 1` 重跑。

**错误:**

| 状态码 | `code`                        | 什么时候                                                                                              |
| ------ | ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| 400    | `plugin_rejected`             | 玩家要的插件因冲突等原因被拒（不包括依赖缺失）；`details` 是这条拒绝                                  |
| 401    | `operator_token_required`     | 托管部署（`demo` / `commercial`）下创建会话没有带运维 token                                           |
| 404    | `world_not_found`             | 提供了 `worldId`，但世界不存在                                                                        |
| 409    | `world_deleting`              | 世界正在删除                                                                                          |
| 409    | `session_already_exists`      | 客户端自定义的 `id` 已存在                                                                            |
| 409    | `dimension_provider_conflict` | 启用的插件里有不止一个提供 `world.dimensions@1` 的；`details.candidates` 列出它们。玩家留下一个再开局 |

- `id` 已存在时的响应体是 `{ "error": "Session already exists: <id>", "code": "session_already_exists" }`。创建不会覆盖原会话，也不会把原会话的子记录当成新会话的数据。
- 服务端在准备资源之前和提交会话时各检查一次世界。准备阶段不建立媒体归属；失败后留下的无引用字节由媒体 GC 回收，不会强删可能被其他会话使用的内容。

> [!NOTE]
> **Session ID 格式**: 自动生成的 ID 是 `{worldId}-{uuid8}`（如 `mistport-a1b2c3d4`），后缀来自 `crypto.randomUUID()`，防止被枚举。没有提供 `worldId` 时前缀是 `session`。

#### `GET /api/sessions/:id`

读取一个会话的完整信息。

**参数:**

| 参数 | 位置 | 说明    |
| ---- | ---- | ------- |
| `id` | 路径 | 会话 ID |

**响应 200:**

```json
{
  "id": "mistport-a1b2c3d4",
  "worldId": "mistport",
  "status": "active",
  "phase": "playing",
  "completedPlayerTurns": 3,
  "setupRuntimes": {
    "pregame": { "state": "done", "resolution": "completed" },
    "world-init/schema-gen": { "state": "done", "resolution": "completed" }
  },
  "locale": "zh-CN",
  "activePlugins": ["pregame", "narrator"],
  "createdAt": "2025-01-15T10:00:00.000Z",
  "updatedAt": "2025-01-15T10:05:00.000Z"
}
```

**响应 404:**

```json
{
  "error": "Session not found: <id>",
  "code": "session_not_found"
}
```

#### `GET /api/sessions/:id/view`

返回恢复或重连时用的聚合视图 `SessionSnapshot`：一次请求拿到消息、角色、插件和执行状态。顶层另有维度的公开快照和结算摘要：

| 字段                        | 说明                                                                              |
| --------------------------- | --------------------------------------------------------------------------------- |
| `dimensions`                | `{id: {name,description?,schema,value,version}}`，当前值而非作者初值              |
| `dimensionProviderPluginId` | 可选，宿主绑定的活跃提供者 ID                                                     |
| `dimensionRecovery`         | 可选，宿主验证过的 `{editorRuntimeId,trackerRuntimeId}`                           |
| `dimensionSettlements`      | 回执摘要数组：`{source:{resultId,turnNumber},status,sourceTurnId,version,error?}` |

- 回执摘要的 `status` 是 `pending-settlement` / `settled` / `no-change` / `manual` / `skipped` 之一。
- 回执摘要的 `version` 是回执的版本，不是某个维度的值版本。
- 响应不包含维度规则、初值，也不包含完整回执的 `definitions` / `readVersions`。
- 会话还没初始化维度时，`dimensions` 可以为空。
- 已绑定的提供者没有在运行时（没有安装、加载失败，或者缺依赖），维度暂停：响应照常带已保存的 `dimensions` 和 `dimensionProviderPluginId`，但没有 `dimensionRecovery`，游戏界面提示玩家维度暂停了。
- 已绑定的提供者在运行、但读取失败时，端点明确报错，不会退回去读 `WorldRecord.metadata.dimensions`。

浏览器私有模式用相同的快照形状，并通过一次原子的 BrowserVault checkpoint 保存当前值、版本与结算义务。字段与冻结时序见 [World Model](./world-model.md#动态维度快照)。

#### `PATCH /api/sessions/:id`

更新会话字段。可以改 `saveName`、`status`、`runtimeModelOverrides` 与 [`autoAdvanceLimit`](#auto-advance)。

**参数:**

| 参数 | 位置 | 说明    |
| ---- | ---- | ------- |
| `id` | 路径 | 会话 ID |

**请求体:**

```json
{
  "status": "paused",
  "runtimeModelOverrides": {
    "narrator": "story",
    "npc-graph/extractor": "fast"
  }
}
```

**字段说明:**

| 字段                    | 类型                              | 必填 | 说明                                                       |
| ----------------------- | --------------------------------- | ---- | ---------------------------------------------------------- |
| `autoAdvanceLimit`      | number                            | 否   | 推进上限，见[会话自动推进设置](#auto-advance)              |
| `saveName`              | string                            | 否   | 备注名，去掉首尾空白后最多 80 个 UTF-16 码元。传空串清除。 |
| `status`                | `'active' \| 'paused' \| 'ended'` | 否   | 会话生命周期状态                                           |
| `runtimeModelOverrides` | object                            | 否   | 给单个 runtime 指定模型槽位：`runtimeId → 槽位名`          |

`status`：

- 不是合法枚举值时返回 400。
- `ended` 是终态，不能再改回 `active` / `paused`（返回 `409 session_ended`）。

`seats` 不能用这个 PATCH 修改，切换当前角色用 [`PATCH /api/sessions/:id/seats/:seatId`](#会话座位)。

`phase`、`completedPlayerTurns` 与 `setupRuntimes` 不能用 PATCH 修改，它们由服务端在回合提交时维护：

- `phase` 与 `completedPlayerTurns` 只在回合收尾的事务里写入。
- `setupRuntimes` 另外在这些时候更新：事务之后结算尝试次数（回滚的尝试仍然消耗次数）；执行器发现 `needs(scope: session)` 成环时预先阻断；调用 `retry` / `waive` 端点。

`runtimeModelOverrides`：

- key 是 runtime ID（`pluginId` 或 `pluginId/runtimeName`），必须匹配 `/^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)?$/`。
- value 是 `llm.toml` 里定义的槽位名，如 `story` / `utility` / `fast`。
- 每个回合执行前，框架读取一次这个字段。这里的显式选择最优先；没设置时按[实际选择优先级](./slots.md#实际选择优先级)往下找。
- 空对象 `{}` 清除所有覆盖。
- 插件列表与开局准备页会显示 runtime 声明的槽位。声明的槽位没配置时，界面提示补上 `[covel.<slot>]`，不会悄悄改绑到不相关的文本槽位。
- 这里只存槽位名。**Provider 与 API key 仍由前端保存，随请求放在 `X-Provider-Keys` 头里，不入库。**

**校验规则(runtimeModelOverrides):**

- 必须是对象。`null`、数组或其他类型返回 400。
- 最多 64 条。
- key 是空字符串、value 不是字符串、key 不匹配上面的格式：这些条目被静默丢弃。
- 请求里没有这个字段：现有的覆盖不变。

**响应 200:** 合并后的会话对象，含 `status`、`phase` / `completedPlayerTurns` / `setupRuntimes` 和 `runtimeModelOverrides`。

**错误:**

| 状态码 | `code`                   | 什么时候                                                                |
| ------ | ------------------------ | ----------------------------------------------------------------------- |
| 400    | —                        | `status` 不合法，或 `runtimeModelOverrides` 不是对象                    |
| 409    | `session_ended`          | 会话已经 `ended`                                                        |
| 409    | `session_deleting`       | 会话正在删除                                                            |
| 409    | `session_lifecycle_busy` | 要改 `status`，而 `SessionStart` / `SessionEnd` hook 还在运行。稍后重试 |

#### `DELETE /api/sessions/:id`

删除一个游戏会话，以及它的全部数据。不可恢复。

**参数:**

| 参数 | 位置 | 说明    |
| ---- | ---- | ------- |
| `id` | 路径 | 会话 ID |

**响应 200:**

```json
{
  "ok": true
}
```

**响应 404:**

```json
{
  "error": "Session not found: <id>",
  "code": "session_not_found"
}
```

**删除按这个顺序进行:**

1. 在会话锁内：停止接收新的操作，写入删除标记，并轮换授权范围。
2. 从持久化的 `_runtime_jobs` 里找出还没结束的作业（`queued` / `claimed` / `running` / `committing`），等它们对应的后台 runtime 锁排空。
3. 不持有会话锁，运行只观察、不能改写的 `SessionEnd` hook。
4. 短暂持有会话锁：清理媒体存储里这个会话的归属和引用，然后级联删除数据存储里的记录。

旧的后台任务在最后检查会话范围和状态时会失败，所以删除之后不会有孤儿记录被写回来。媒体的会话归属和引用随删除清除，用同一个 ID 新建的会话不会继承旧媒体的访问权。

**冲突与重试:**

| 状态码 | `code`                   | 什么时候                                                                 |
| ------ | ------------------------ | ------------------------------------------------------------------------ |
| 409    | `session_lifecycle_busy` | `SessionStart` / `SessionEnd` 正在运行时改动生命周期。等 hook 完成后重试 |
| 409    | `session_deleting`       | 删除正在进行                                                             |

- hook 运行期间只挡住生命周期类的改动，同一会话的普通 API 不受影响。
- 排空作业、清理媒体或删除数据库任何一步失败时：会话保持 `paused`，授权范围保持已轮换，删除标记保持有效，普通的写操作继续被拒绝。
- 失败后服务端记下一次性的重试凭据。下一次 `DELETE` 可以接手继续删，并且不会重复触发已经跑完的 `SessionEnd`。
- 进程在恢复之前崩溃时，删除租约在 10 分钟后过期，之后新的 `DELETE` 可以接手。

**复用同一个 ID:** 只有旧会话完全删除之后，用同一个 ID 创建才会成功。删除还在 hook 或排空阶段时，创建返回 ID 重复的 `409`；等 `DELETE` 成功后再重试。

**较早创建的会话:** 没有私有身份标记的会话仍然可以删除。服务端只在请求隔离检查里，用它已有的 owner 哈希或持久化的 `(id, createdAt)` 作为它的身份。新建的会话总是带随机的身份标记，用同一个 ID 重建不会继承旧身份。

#### `GET /api/sessions/:id/memory-index`

会话的记忆第一次建索引时，锁定当时配置的向量（embedding）模型。这个端点返回锁定的模型和当前配置选中的模型。请求带上和回合相同的 `X-Slot-Config`，判断才按玩家这次会用的模型设置来做。

**响应 200:**

```json
{
  "available": true,
  "locked": {
    "provider": "openai",
    "modelName": "text-embedding-3-small",
    "dim": 1536,
    "lockedAt": "2025-01-15T10:00:00.000Z"
  },
  "configured": { "provider": "ollama", "modelName": "nomic-embed-text" },
  "stale": true
}
```

| 字段         | 说明                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `available`  | 服务端有没有向量索引。没有向量能力或 `VECTOR_BACKEND=none` 时为 `false`，其余字段为空                                    |
| `locked`     | 索引用的模型。会话还没建过索引时为 `null`；没有记录锁定时间时 `lockedAt` 为 `null`                                       |
| `configured` | 当前配置选中的向量模型。没有配置时为 `null`                                                                              |
| `stale`      | `configured` 不是 `locked` 的模型时为 `true`。这时记忆检索只按关键词匹配，新内容也不进索引，直到重建索引或换回原来的模型 |

`stale` 为 `true` 时，Web 客户端在会话里显示提示和“重建索引”按钮；没有配置向量模型时，按钮是“清除索引”。

#### `POST /api/sessions/:id/memory-index/rebuild`

用当前配置的向量模型重建会话的记忆索引。请求带上和回合相同的 `X-Provider-Keys` 与 `X-Slot-Config`。

1. 先向当前配置的模型发一次向量请求，测出维度。请求失败时返回 `502`，原来的索引不动。
2. 等这个会话正在进行的索引写入结束。
3. 在一个事务里删掉会话在旧模型下的全部向量和索引进度，把会话锁到新模型。没有配置向量模型时，会话改为未锁定；以后配置了模型，下一个回合会重新锁定。
4. 在后台从第一条消息开始重新建索引。建好之前，记忆检索用关键词补足。

旧向量随重建删除，不再占空间。用同一个旧模型的其他会话不受影响。

**响应 200:** 与 `GET /api/sessions/:id/memory-index` 相同，是重建之后的状态。

**错误:**

| 状态码 | `code`                        | 什么时候                                                                |
| ------ | ----------------------------- | ----------------------------------------------------------------------- |
| 409    | `memory_index_unavailable`    | 服务端没有向量索引                                                      |
| 502    | `embedding_unavailable`       | 当前配置的向量模型没有回答。`details.reason` 是原因，原来的索引保持不变 |
| 409    | `memory_index_changed`        | 重建期间，会话锁定的模型被另一个请求改了。重新读取状态后再试            |
| 409    | `session_incarnation_changed` | 请求等待期间，会话被删除后用同一个 ID 重建了                            |

### Turn 执行

回合（Turn）是游戏的基本交互单元。玩家每发一次言就触发一个回合：服务器调度所有活跃的 runtime，收集模型输出并返回。

唯一的入口是 [`POST /api/actions`](#post-apiactions)。请求体、SSE 帧格式与开场接力见该章节。

**回合语义：**

- runtime 按 stage 依次执行：`setup` / `pre-turn` / `narrative` / `post-turn` / `audit`。一个 stage 全部结束后才开始下一个。
- 同一个 stage 里，互不依赖的 runtime 并行执行；有依赖的按 `needs` / `after` / `inputs` 排序。
- `session.completedPlayerTurns` 是已提交的正式玩家回合数。setup 阶段的执行会保存 `turn_results`，但不计入。`phase` 变成 `playing` 之后，第一个成功的玩家回合把它推进到 `1`。
- 服务端用 `commitExecution` 在一个事务里提交顶层执行和递归子执行的结果、journal 与挂起。事务里对每个结果先规范化、再提交状态；事务提交之后才发布 SessionEvent。
- runtime 的输出里有 `pendingInputs` 时，玩家的回答作为 `POST /api/actions` 的 `submit_actions` 里的行动提交。同一个请求既保存回答，又运行读取它的回合。
- `schedule.detached` 只对通过安全检查的 `post-turn` / `audit` function 叶节点生效：
  - 它的上游结果、来源执行、模型和设置在原始回合里冻结；
  - 排队记录与原始回合在同一个事务里提交；
  - 静态检查认为不安全的声明仍在前台执行，并产生一条诊断。

### Staged Runtime 后台作业

这组端点管理调度器因 `schedule.detached` 创建的后台作业（`_runtime_jobs`）。它与 plugin-rpc 的 `schedule.background` / `_jobs` 协议是两套东西，互不影响。

- 鉴权方式与其他会话端点相同（owner token）。
- 成功作业的 `result` 包含后台回合、执行和 runtime 的身份、耗时，以及 runtime 的 `output`。
- 内部冻结的输入与设置放在 `payload` 里，任何响应都不返回它。

**后台作业用谁的模型凭据:**

- worker 优先使用来源请求在内存里短期保留的 adapter / gateway。凭据不写进作业。
- 来源凭据过期，或进程重启之后：只有服务端解析出的有效模型配置带 API key 或认证头时，才改用服务端的 adapter。
- 否则作业保持 `queued`，等一个带凭据的新执行请求来提供服务，或者等到排队期限。
- 服务端有默认的 adapter 对象，不等于已经配置了凭据。

**“能不能跑”是怎么判断的:**

- 判断与执行使用同一套模型解析和环境密钥来源校验。
- 使用来源请求的服务时，两者都按那个请求的模型配置（槽位绑定、自定义预设）和凭据解析。
- 使用服务端 adapter 时，只按服务端配置解析，不受碰巧唤醒 worker 的其他请求影响。
- 它无法静态证明一个 function handler 会不会调用模型，也不会自动放行没有密钥的本地端点。
- 嵌入式宿主或测试可以通过 `ApiBootstrapConfig.canRunRuntimeJobWithServerServices` 显式确认自己的 adapter 可用。这个确认不改变运行时授权、会话身份校验或提交校验。

#### `GET /api/sessions/:id/runtime-jobs`

列出还保留着的作业，按 `enqueuedAt, jobId` 排序。

保留规则：

- 没结束的作业全部保留。
- 已结束的作业，每个 runtime 只保留最近 20 条。更早的由后台 worker 清理，清理之后不能再重试。

每个作业对象包含：

- `jobId` / `pluginId` / `runtimeId` / `status` / `origin` / `enqueuedAt` / `updatedAt` / `attempt`；
- 期限与租约时间；
- 后台回合和执行的身份；
- 结束后的 `result` / `error` / `reason`。

响应不返回内部的 `payload`，所以不会泄露冻结的输入、用户设置或审批范围。

```json
{
  "items": [
    {
      "schemaVersion": 1,
      "jobId": "job-uuid",
      "pluginId": "mimo-tts",
      "runtimeId": "mimo-tts/auto-narrate",
      "status": "running",
      "origin": {
        "activation": "stage",
        "sourceTurnId": "turn-uuid",
        "sourceExecutionId": "execution-uuid",
        "sourceRuntimeId": "mimo-tts/auto-narrate"
      },
      "enqueuedAt": "2026-09-03T06:00:00.000Z",
      "updatedAt": "2026-09-03T06:00:01.000Z",
      "attempt": 1,
      "maxQueueMs": 120000,
      "maxExecutionMs": 120000
    }
  ]
}
```

`status` 的全部取值：`queued | claimed | running | committing | succeeded | failed | timed_out | cancelled | stale | orphaned`。

`succeeded` 作业的 `result` 是后台回合、执行和 runtime 的摘要，不是插件数据的副本。插件数据以 proposal 提交之后的标准 API 和 SSE 为准。

取消和重试都会在取得会话锁后重新校验 owner、会话代次和删除标记。等待期间会话被同 ID 重建时，不会操作替代会话里的同名作业：owner 校验失败返回 `401`，代次不匹配返回 `409 session_incarnation_changed`。

#### `POST /api/sessions/:id/runtime-jobs/:jobId/cancel`

取消一个还没进入提交的作业。

- 可取消的状态：`queued` / `claimed` / `running`。服务端在会话锁内把它改成 `cancelled`，然后发出 `job-status.updated`。
- 成功时直接返回更新后的作业对象。
- 作业不存在、已进入 `committing` 或已经结束时，返回 `409`，`code: "runtime_job_not_cancellable"`。

取消之后作业不会再提交。已经发出的 provider 调用可能只能配合着停下来，但它迟到的结果进不了提交。

#### `POST /api/sessions/:id/runtime-jobs/:jobId/retry`

重试一个已经失败结束的作业。

- 可重试的状态：`failed` / `timed_out` / `cancelled` / `stale` / `orphaned`。会话必须仍是 `active`。
- 重试保留冻结的原始输入和稳定设置，并刷新这些：当前会话身份、插件审批范围、locale、`runtimeModelOverrides`。
- 重试创建一个**新的** `jobId`，状态是 `queued`；手动或事件激活的作业同时换用新的执行 `turnId`。原作业的终态不变。
- 成功时以 `202` 直接返回新作业对象。
- 持久化作业的执行载荷使用版本 2，必须包含准入时的路线版本。升级前请让未完成的作业运行完毕；旧载荷不迁移。仍需执行的旧作业，应在目标路线上重新触发原操作。
- 作业记录的 `expectedBranchEpoch` 与当前 `branchEpoch` 不同时，返回 `409 runtime_job_branch_mismatch`。其他不可重试的终态校验失败返回 `409 runtime_job_not_retryable`。

框架不会自动重跑失败类的作业，以免重复调用已经计费、但结果没有存下来的 provider。`queued` 作业在重启后会继续执行，包括正常关闭时放回队列的作业。

**作业是怎么执行的:**

- worker 先认领作业并持有一个可续期的租约。默认并发为 4；同一个 `(session, plugin, runtime)` 的作业串行执行。
- `maxQueueMs` 限制排队时间。
- `maxExecutionMs` 限制从 `running` 到 runtime 执行返回的时间。之后等会话锁来提交的时间不计入。
- 正常关闭时，还没进入 `committing` 的作业等这次执行返回后放回 `queued`，jobId 不变。已经进入 `committing` 的作业照常提交完。
- 重启后继续认领合法的 `queued` 作业。排队超时的作业标为 `timed_out`，租约过期的在途作业标为 `orphaned`。
- 提交之前再检查一次：会话是否仍 `active`、身份是否没变，插件的审批范围和版本，以及实际的 proposal effects。

检查失败时的终态：

| 终态     | `reason`                  | 什么时候                                 |
| -------- | ------------------------- | ---------------------------------------- |
| `stale`  | `pre-execution-rejected`  | 执行之前，会话或插件身份检查没通过       |
| `stale`  | `commit-barrier-rejected` | 到了提交这一步，会话或插件身份检查没通过 |
| `failed` | —                         | effect 检查或数据提交失败                |

这两种终态都不会写入任何游戏数据。

### 玩家交互

回合执行后可能产生 `pendingInputs`，例如表单、选择题、确认框。玩家的回答是 [`submit_actions`](#submit_actions) 里带 `interaction` 的行动。

**保存回答和开始后续回合是服务端的一次操作：**

1. 在同一把会话锁内校验回答，并确认它还没有被回答过。
2. 在一个事务里写入玩家输入和后续回合的 `turn.started`。
3. 在同一条 SSE 流上运行这个回合。回答填成的自然语言是这个行动的 `text`，按[渲染规则](#玩家消息怎么渲染)进入回合的玩家消息。

所以不存在“回答已保存、回合没有开始”的中间状态。第二个标签页或一次重试也不会让回合再跑一遍。

如果这个回合完成了最后一个 setup runtime，服务端会在同一条 SSE 流里，用新的 `turnId` 和独立的事务自动接着跑正式回合。也就是说，setup 完成和第一段正式叙事是两个回合。

#### `POST /api/actions`（回答交互）

用 `submit_actions` 提交一个或多个玩家交互的回答，并运行读取它们的回合。请求头、SSE 帧格式和开场接力见 [`POST /api/actions`](#post-apiactions)，行动的通用规则见 [`submit_actions`](#submit_actions)。

**请求体:**

```json
{
  "requestId": "req-003",
  "type": "submit_actions",
  "sessionId": "mistport-a1b2c3d4",
  "payload": {
    "actions": [
      {
        "kind": "act",
        "interaction": {
          "turnId": "a1b2c3d4-...",
          "interactionId": "char-creation-form",
          "type": "form"
        },
        "fields": {
          "name": "艾尔文",
          "class": "战士",
          "background": "孤儿出身的流浪剑客"
        }
      }
    ]
  }
}
```

**回答交互的行动:**

| 字段                        | 类型                                       | 说明                                                                  |
| --------------------------- | ------------------------------------------ | --------------------------------------------------------------------- |
| `kind`                      | string                                     | 交互声明的 `actionKind`；没有声明时选项用 `say`，表单和确认框用 `act` |
| `interaction.turnId`        | string                                     | 产生该交互的 Turn ID                                                  |
| `interaction.interactionId` | string                                     | 交互 ID，来自 Turn 输出的 `pendingInputs`                             |
| `interaction.type`          | `"form"` \| `"choice"` \| `"confirmation"` | 交互类型                                                              |
| `fields`                    | object                                     | 玩家输入的值                                                          |
| `seatId`、`actorId`         | string                                     | 可选，规则同其他行动                                                  |

- 回答不带 `text`：服务端用交互的叙事模板填出文字。
- 一次提交里的所有回答必须属于同一个 `turnId`；可以和普通行动混在一起。
- 回答按它的 `kind` 校验身份，所以旁观者不能回答表单（`action_kind_not_allowed`）。`kind` 必须是已提交的交互声明的类型（或它的默认类型），否则是 `invalid_action`。
- 行动只接受上表的字段。来源插件、字段定义和模板只从已提交的交互里读取。

**三种交互类型的 fields 格式：**

**表单 (form):** 每个字段名对应一个值

```json
{
  "kind": "act",
  "interaction": {
    "turnId": "t1",
    "interactionId": "character-opening",
    "type": "form"
  },
  "fields": { "name": "艾尔文", "class": "法师" }
}
```

**选择 (choice):** 提供 `selectedId` 和可选的 `selectedLabel`

```json
{
  "kind": "say",
  "interaction": {
    "turnId": "t1",
    "interactionId": "path-choice",
    "type": "choice"
  },
  "fields": { "selectedId": "forest_path", "selectedLabel": "穿越黑暗森林" }
}
```

**确认 (confirmation):** 提供 `confirmed` 布尔值

```json
{
  "kind": "act",
  "interaction": {
    "turnId": "t1",
    "interactionId": "accept-quest",
    "type": "confirmation"
  },
  "fields": { "confirmed": true }
}
```

**响应:** SSE 事件流。回答被接受时，第一个事件是 `interaction.submitted`，之后是一个普通回合的事件（`execution.started` … `execution.completed`）：

```json
{
  "type": "interaction.submitted",
  "turnId": "<后续回合的 turnId>",
  "payload": {
    "interactionTurnId": "a1b2c3d4-...",
    "results": [
      {
        "submissionId": "…",
        "interactionId": "char-creation-form",
        "values": { "name": "艾尔文", "class": "战士" },
        "filledNarrative": "旅人自称艾尔文，是一名孤儿出身的流浪剑客，以战士之姿行走江湖。"
      }
    ],
    "message": { "id": "…", "content": "旅人自称艾尔文，……" }
  }
}
```

| 字段                | 说明                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `interactionTurnId` | 产生该交互的回合。信封上的 `turnId` 是后续回合                                                                                       |
| `results[].values`  | 服务端保存的值。客户端用它回填表单，而不是用玩家键入的文字                                                                           |
| `message`           | 后续回合的玩家消息：`id` 是保存的聊天消息的 ID，`content` 是这次提交各行动的文字用换行连起来（回答的文字就是它的 `filledNarrative`） |

- `results[].values` 已经规范化：数字和布尔按字段类型转换，`selectedLabel` 取自原来的 option。
- 交互声明了 `submitBehavior.echoFilledNarrative: false` 时，它的叙事不计入 `message`。全部不计入时没有 `message`，回合不带玩家消息运行。

**拒绝:** 回答没有被接受时，流里只有一个 `error.occurred`，没有 `interaction.submitted` 和 `execution.started`。没有任何内容被保存，也没有回合开始。HTTP 状态是 200。

```json
{ "type": "error.occurred", "payload": {
    "message": "请填写“姓名”。", "code": "form_rejected",
    "details": { "issues": [{ "field": "name", "message": "请填写“姓名”。" }] } } }
{ "type": "error.occurred", "payload": {
    "message": "这项内容已经提交过了。……", "code": "interaction_already_submitted" } }
{ "type": "error.occurred", "payload": {
    "message": "Interaction not found: …", "code": "invalid_interaction_submission" } }
```

| `code`                           | 含义                                                       | 能否再次提交             |
| -------------------------------- | ---------------------------------------------------------- | ------------------------ |
| `form_rejected`                  | 玩家填的值没有通过校验                                     | 能，改正后提交同一张表单 |
| `interaction_already_submitted`  | 这个 `(turnId, interactionId)` 已经有保存的回答            | 不要重发                 |
| `invalid_interaction_submission` | 客户端不该发出的请求：交互不存在、类型不一致、值的形状不对 | —                        |
| `form_validator_failed`          | 来源插件的表单校验器自己抛了错（不是正常返回拒绝原因）     | 能，没有写入任何内容     |

`form_rejected`：

- 校验的内容：必填、数字、范围、步长、选项、文本长度，以及来源插件的表单校验器。
- 文本长度与一次提交的行动文字总长用同一个上限：100 000 个字符（`MAX_PLAYER_MESSAGE_CHARS`）。
  - 单个 `text` / `textarea` 字段超过时，按字段拒绝。
  - 各字段填成的整段玩家消息超过时，作为整张表单的错误拒绝。原因是这段文字就是后续回合的玩家消息，回合失败后的重试也把它当作一条消息发送。
- `message` 是按会话 locale 写给玩家的文字，用字段的 `label` 指出哪一项、该怎么改。
- `details.issues` 列出每条拒绝原因 `{ field?, message }`。`field` 是表单字段的 `name`；没有 `field` 的是整张表单的错误。所有出错的字段一次全部列出。`message` 就是这些条目用换行连起来的文字。
- 客户端把每条消息显示在对应字段下面，并聚焦第一个出错的字段；整张表单的错误显示在字段上方。不要把它当成请求失败。

`interaction_already_submitted`：

- 同样是写给玩家的文字，不带 `details`。
- 不管这次的值与已保存的是否相同，都返回它。
- 回答它的那个请求同时开始了后续回合，所以客户端不重发。客户端从 `GET /api/sessions/:id/view` 的 `submittedInteractions` 取已保存的值来标记表单，并通过 `GET /api/sessions/:id/execution` 观察那个回合（运行中、已提交，或失败后可以由现有的重试再跑）。

`form_validator_failed`：

- `message` 是按会话 locale 写的固定文字。
- 插件抛出的原文只进服务端日志（带请求方法、URL 和堆栈），开发环境下也不发给客户端。

**流开始之前的 JSON 响应：**

```json
{ "status": "approval-required", "approvalId": "…", "pending": { … } }   // 202
{ "error": "…", "code": "invalid_action_request" }                       // 400，请求体不合 schema
{ "error": "…", "code": "form_provider_inactive" }                       // 400
{ "error": "…", "code": "form_provider_unavailable" }                    // 400
{ "error": "…", "code": "form_validator_undeclared" }                    // 400
{ "error": "Session not found: <id>", "code": "session_not_found" }      // 404
```

**需要授权时（202）:** 带插件校验器的表单，在服务端重启或授权被撤销之后提交，会先返回 **202** `approval-required`，请求来源插件的 `covel:plugin-server-code` 会话授权。

- 来源插件只从已提交交互的 `sourcePluginId` 读取，客户端不能指定。
- 批量提交可能依次请求多个插件的授权。全部授权并校验通过之后，才一次性写入。
- 拒绝授权时，表单内容保留。
- 来源插件已禁用或已卸载时返回 400，不会自动启用它。
- Web 在授权之后用同一个 `requestId` 重发同一份提交。托管部署同时需要运维 token。
- 授权检查先于“是否已回答”的判定。对一张已经回答过、来源插件的授权又已失效的表单再次提交，会先得到 202，授权之后才得到 `interaction_already_submitted`。

**连接中断:** 回合一旦开始，就在服务端运行到提交，与这条连接无关。

- 响应丢失的客户端不知道回答有没有保存，所以不重发。它轮询 `GET /api/sessions/:id/execution`，并从聚合视图的 `submittedInteractions` 把表单标成已提交。
- 后续回合失败时，`execution.retry` 给出的是 `retry_turn`。服务端从这个回合在 `turn.started` 里记下的行动重新运行它，不会再次提交回答。

**使用说明:**

- 只接受当前会话对话记录里已经提交的 assistant 交互。`turnId` / `interactionId` / `type` 必须与原交互一致。客户端不能凭空构造表单，也不能改写交互类型。
- 各类型的校验：
  - `form`：校验必填、字段集合和字段类型。
  - `choice`：`selectedId` 必须来自原来的 options；`selectedLabel` 由服务端按原 option 规范化。
  - `confirmation`：`confirmed` 必须是 boolean。
- 同一个 `(turnId, interactionId)` 只能回答一次。
  - 两个请求同时提交同一个交互时，会话锁让它们一先一后：先到的保存回答并运行回合，后到的收到 `interaction_already_submitted`。
  - 同一批里对同一个交互重复给出相同的值，合并为一条。
  - 批量提交先全部校验，再与 `turn.started` 在同一个事务里写入。
- `filledNarrative` 是把玩家输入填进模板后的**纯自然语言**文本，不含 JSON 结构。它作为后续回合的玩家消息写入 `turn_messages`，供叙事者参考。
- 模板由插件提供，占位符写作 `{{fieldName}}`。
- 已提交的交互没有模板时，生成一段简单的回退叙事，如 `[玩家输入] name: 艾尔文, class: 战士`。
- **本地化**：下面两样按**会话 locale** 解析。
  - `confirmation` 的 `{{confirmed}}` 取值（确认 / 取消）。
  - 回退叙事的前缀（`[玩家输入]` / `[玩家选择]` / `[玩家确认]` / `[玩家取消]`）。
  - 内置文案支持 `zh-CN`、`en-US` 和 `ru-RU`。指定了但不支持的 locale 回退到 `en-US`。
  - `en-US` 下是 `Confirm` / `Cancel` 与 `[Player input]` / `[Player choice]` / `[Player confirmed]` / `[Player cancelled]`。

### 插件 RPC 通道

#### `POST /api/sessions/:id/plugin-rpc`

向一个会话里的插件发一条结构化指令。它不走聊天输入，也不产生玩家回合。请求体的 `kind` 决定指令的种类：

| `kind`    | 请求体                                   | 做什么                           | 返回                         |
| --------- | ---------------------------------------- | -------------------------------- | ---------------------------- |
| `action`  | `{ kind, pluginId, action, payload }`    | 调用插件注册的一个 RPC action    | 一次 JSON                    |
| `runtime` | `{ kind, pluginId, runtimeId, payload }` | 手动运行一次 runtime             | 同步结果，或 `202` + `jobId` |
| `command` | `{ kind, commandId, input }` 或 `args`   | 执行会话命令目录里的一个命令     | 与 action 相同               |
| `event`   | `{ kind, pluginId, topic, payload }`     | 插件界面发出一个本插件声明的事件 | `eventId` 和排入的后台任务   |

##### action 级

action 与插件支持的 command 的 scoped store 只读：handler 只能查询、计算并返回结果，没有 `setPluginData` 等写入方法。要写入插件数据，让界面改用 `runtime` 级调用（`invokeRuntime`）触发一个 `trigger.type: manual` 的函数 runtime，写入经 proposal 事务提交。action 不新增玩家回合或操作失败事件。handler 抛错沿用生产安全的 `500`，不返回原始记录、schema 或文件路径。

调用插件在 `entry` 里用 `covel.registerRpc` 注册的 handler，或者框架默认 handler（如 `slash-debug`）。

`action` 必须遵守[保留前缀规则](./plugins.md#contributes-字段)。把内部审批键作为普通 action 提交时返回 `400`，即使同名 handler 已在 registry 中也不会执行。

- 插件必须在会话当前启用、并且现在能运行的插件里。服务端在审批前检查一次，取得会话锁后再检查一次。插件已禁用时返回 `404 plugin_not_active`，不执行 handler，也不新增审批。玩家确认过、但现在不能运行的插件（见 `unavailable[]`）同样返回这个错误，错误信息写明原因。旧面板迟到的请求同样受这个检查约束。
- `pluginId: "framework"` 表示框架默认 action。它不属于插件启用集，按各自的准入条件执行。`framework` 是保留 ID，没有插件能用它，所以这样的请求只会执行框架默认 action；写插件 ID 的请求也只会执行该插件自己注册的 action。
- handler 在会话锁内运行，时限 30 秒。超时后 handler 的 `ctx.signal` 中止，之后它对 `ctx.store` 的调用一律被拒绝。已在进行的读取先完成，再返回 `504 handler_timeout` 并放开锁。

##### runtime 级

手动运行一次目标 runtime。手动尝试不增加也不清零[插件故障台账](./protocol.md#插件故障熔断)。它走完整的回合流程：组装 prompt、工具循环、提交 proposal。由事件触发的下游 runtime 会在同一回合内接着运行；同一事件有多个订阅者时按 `name` 排序。

目标是 `schedule.subagentOnly` 的 runtime 时返回 `409 runtime_subagent_only`，什么都不执行：它只作为[子 agent](./plugins.md#子-agent) 在别的 runtime 里运行。插件详情和执行流程里这样的 runtime 带 `subagentOnly: true`。

运行方式由 runtime 清单里的 `schedule.background` 决定：

- 不写（默认）：等 runtime 跑完并提交 proposal，然后返回汇总 JSON。
- `true`：在会话锁内排入一条持久后台任务（`_runtime_jobs`，`origin.activation: "manual"`），立即返回 `202` 和 `jobId`。
  - 后台 worker 认领并执行任务，在同一个事务里提交写入和任务终态。
  - 状态通过 `job-status.updated` 事件和 `_runtime_jobs` 的 `plugin-data.changed` 事件推送。
  - 入口 runtime 发出的后台 follower 在同一个提交事务里排成事件任务（`origin.activation: "event"`），记录在父任务的 `result.deferredJobs` 里。

##### command 级

执行会话命令目录里的一个命令。有两种互斥的写法，执行的是同一个命令：

- `{ kind: "command", commandId, input }`：来自输入框，`input` 是完整的原始输入。
- `{ kind: "command", commandId, args }`：来自插件 JSON-RENDER 界面的 `invokeCommand`，`args` 是命名参数。

服务端会重新确认插件仍然启用，校验并归一化参数，再从清单决定调用哪个 action、注入哪些上下文。客户端不能提交 `pluginId` 或 `payload`，也不能扩大 context scope。

##### event 级

插件自己的界面（JSON-RENDER 或 `webview` 的 `emitEvent`）发出一个本插件声明的领域事件。

- `topic` 必须在这个插件的 `contributes.events` 里。`advertise: false` 的内部 topic 也可以。别的插件声明的 topic 一律返回 `404 event_not_declared`。
- `payload` 按该 topic 的 schema 校验，不合格返回 `400 event_payload_invalid`。
- 校验和审批通过后，会话里所有订阅该 topic 的 runtime（`trigger: { type: event, topic }`，可以属于任何已启用的插件）在同一个事务里排成事件任务：`_runtime_jobs`，`origin.activation: "event"`，`origin.sourceTurnId` 是本次发射的 `eventId`。后台 worker 带着 `ctx.triggerEvent` 执行它们，各自提交。
- 请求本身不执行 runtime。它返回 `200 { status: "ok", eventId, topic, deferredJobs: [{ jobId, runtimeId }] }`。没有订阅者时 `deferredJobs` 为空数组。
- 和手动运行 runtime 一样，点击就是触发决定。订阅者的 `startTurn`、`maxTriggerCount`、`cooldownTurns` 不参与判断。
- 社区插件按 `event:<topic>` 走审批。订阅者里的非声明式社区 runtime 还各需要与手动运行相同的两项授权：服务端代码和 `runtime:<name>`，否则 runtime 加载器会拒绝执行。请求每次只返回缺少的第一项（`202 approval-required`）。客户端批准后重试，直到全部具备才排入任务。
- 后台任务只在会话有可用模型凭据时执行（与其他后台任务相同），否则保持 `queued`。

##### 写入什么时候生效

<!-- prettier-ignore -->
| 调用方式 | 写入时机 | 失败时 |
| --- | --- | --- |
| 插件注册的 RPC action（内置插件也一样） | 只读：scoped store 没有写入方法，界面写入走 runtime 级 | handler 失败不影响已提交数据 |
| 框架默认 action | 按各自的事务约定 | 按各自的事务约定 |
| runtime 级 | `ctx.pluginData` 写入和领域 effects 作为 proposal，执行成功后统一提交 | 提交失败会回滚本次全部领域写入 |

需要写入时，用 `trigger.type: manual` 的 function runtime，尤其多条记录要一起成功或一起失败时。它直接运行 JS handler，不需要 LLM。手动触发不会顺带运行叙事 runtime；只有显式声明的调度关系（如事件链）才会继续触发下游。见[函数 runtime 契约](./plugins.md#输入和输出)。

##### action 的 `context.store`

action handler 拿到的 `context.store` 绑定在当前会话和当前插件上，只提供：

- `getSession()`：当前会话的只读视图（见[会话视图](./plugins.md#会话视图storegetsession)）
- `listTurnMessages(limit?)`：只返回最近的已提交消息，最多 200 条；省略 `limit` 时也是 200。
- 本插件的 `getPluginData` / `listPluginData`（只读）

没有 `setPluginData`，也没有 `savePlayerInput`：action 不能写插件数据，也不能伪造玩家输入。玩家提交只能由表单提交通道写入，并经过表单校验；插件数据写入走 `runtime` 级的 proposal 提交。

##### 请求

**参数:**

| 参数 | 位置 | 说明    |
| ---- | ---- | ------- |
| `id` | 路径 | 会话 ID |

**请求体:**

action 级：

```json
{
  "kind": "action",
  "pluginId": "codex",
  "action": "regenerate",
  "payload": { "cardId": "shrine-of-stars" }
}
```

runtime 级：

```json
{
  "kind": "runtime",
  "pluginId": "dashscope-image-gen",
  "runtimeId": "dashscope-image-gen/prompt-generator",
  "payload": { "style": "cinematic" }
}
```

command 级，输入框写法：

```json
{
  "kind": "command",
  "commandId": "dice-check:roll",
  "input": "/roll 2d6"
}
```

command 级，JSON-RENDER 的结构化写法（`args` 与 `input` 互斥）：

```json
{
  "kind": "command",
  "commandId": "dice-check:roll",
  "args": { "notation": "2d6" }
}
```

| 字段                        | 类型    | 必填 | 说明                                                                     |
| --------------------------- | ------- | ---- | ------------------------------------------------------------------------ |
| `kind`                      | string  | 是   | `action` / `runtime` / `command` / `event`。服务端不会根据别的字段猜种类 |
| `pluginId`                  | string  | 否   | action / runtime / event 级的插件 ID。框架默认 handler 写 `framework`    |
| `action`                    | string  | 否   | RPC action 名，kebab-case。与 `runtimeId` / `commandId` 互斥             |
| `runtimeId`                 | string  | 否   | runtime 全名，如 `my-plugin/my-runtime`。与 `action` / `commandId` 互斥  |
| `commandId`                 | string  | 否   | 会话命令目录里的稳定 ID。与 `action` / `runtimeId` 互斥                  |
| `input`                     | string  | 否   | command 级输入框写法：完整的原始输入                                     |
| `args`                      | object  | 否   | command 级 JSON-RENDER 写法：命名参数                                    |
| `topic`                     | string  | 否   | 仅 event 级：本插件声明的事件 topic                                      |
| `payload`                   | unknown | 否   | 传给 handler 的输入数据                                                  |
| `expectsBackgroundFollower` | boolean | 否   | 仅 runtime 级。见下                                                      |
| `retryFromTurnId`           | string  | 否   | 仅 runtime 级。带着原回合的上下文重试，见下                              |

字段的补充规则：

- **必填字段随 `kind` 而定**：action 级要 `pluginId` + `action`；runtime 级要 `pluginId` + `runtimeId`；command 级要 `commandId`，再加 `input` 或 `args` 中的一个；event 级要 `pluginId` + `topic`。
- **command 级**不接受 `pluginId` 和 `payload`。`input` 与 `args` 必须提供一个，且只能提供一个。
  - `input`：服务端按命令声明重新分词、转换类型、校验。
  - `args`：未知字段、类型、`choices`、`required`、variadic 都按服务端的命令声明校验。
- **event 级**只接受 `pluginId`、`topic`、`payload`，其中 `payload` 必须是对象。
- **`payload`** 在 action 级是 handler 的输入；在 agent runtime 里是 manualPayload；在 function runtime 里是 `ctx.manualPayload`。
- **`expectsBackgroundFollower`**：一个 sync 的入口 runtime 如果只负责生成 prompt，并且预计会触发后台 follower，可以设为 `true`。框架会立即排入一条持久后台任务并返回 `202`，由 worker 执行入口 runtime 并排入 follower。这样界面不用等 prompt 的 LLM 调用结束就能显示任务。
- **`retryFromTurnId`**：服务端读取该回合已持久化的 `turn_results`，把里面记录的 runtime 输出当作本次执行的上游结果。目标 runtime 的 `io.inputs` / `schedule.needs` 因此按原回合的叙事解析（普通手动运行时这些都解析为空）。
  - 这些结果只当上下文用，不会被本次执行重复保存。
  - 服务端在会话锁内按当前路线校验来源：同步调用在执行前校验，后台调用在入队时和 worker 执行前都校验。找不到该回合或来源不在当前路线：`404 retry_turn_not_found`，不会退回无来源执行。
  - 该回合没有提交成功（`commitStatus` 不是 `committed`，即已回滚或还没结算）：`409 retry_source_not_committed`。没提交的回合里的成功结果不能满足下游的 `needs` 条件。
  - 这条路径不核对目标是否失败，所以不交还原回合的触发事件，写服务也得到 `unavailable`。它也不算这个来源的恢复：它的成功不会结束目标的失败，它的失败也不会让目标重新可重试。要恢复事件触发的任务或补上它的写服务操作，用 action 的 [`retry_runtime` / `retry_failed_runtimes`](#批量恢复的边界)。

**解析顺序(action 级):**

1. 插件在 `entry` 里注册的 action（按 `pluginId` 隔离）
2. 框架默认 action（全局）：`/debug` 用的 `slash-debug` 和 `/plugins` 用的 `slash-plugins`

**框架默认 action:**

| Action          | 说明                                                                                  |
| --------------- | ------------------------------------------------------------------------------------- |
| `slash-debug`   | 读取 `/debug` 声明的 session / runtime / model 上下文，并让客户端打开当前会话的调试页 |
| `slash-plugins` | 只接受 `framework:plugins` 命令上下文，打开当前会话的插件诊断视图，可带 `pluginId`    |

##### 响应

**响应 200 — action 级:**

```json
{
  "status": "ok",
  "result": {/* 取决于 handler */}
}
```

command 成功时用同一个结构，另外有这些约定：

- 命令声明了 `context` 时，响应顶层多一个 `environment`：action 完成后重新采集的最新环境，按 scope 裁剪过。
- handler 在 `ctx.environment` 里拿到的是执行前的快照。
- handler 在 `ctx.command` 和 payload 里拿到同一个对象：`{ invocationId, commandId, command, canonical, raw, argv, args, source }`。
- `source` 是 `"composer"`（输入框）或 `"plugin-ui"`（JSON-RENDER）。两个入口共用 `commandId`、类型化的 `args`、审批和 handler。

**响应 200 — runtime 级,sync 模式:**

```json
{
  "status": "ok",
  "turnId": "7f3e-...",
  "runtimeResults": [
    {
      "runtimeId": "dashscope-image-gen/prompt-generator",
      "pluginId": "dashscope-image-gen",
      "status": "ok",
      "durationMs": 3421,
      "output": {/* materialized runtime output */}
    }
  ],
  "durationMs": 3480
}
```

- 声明了 `io.concealed` 的 runtime，在这里和失败响应的 `details.runtimeResults` 里，`output` 都是 `null`。
- 回合被中止时多一个 `abortReason`。
- 有后台 follower 被排入时多一个 `deferredJobs: [{ jobId, runtimeId }]`。点名的 runtime 声明了 `schedule.detached` 时，它不在这次请求里运行，而是作为 staged 作业排入，也列在 `deferredJobs` 里，`runtimeResults` 里没有它。

##### 维度编辑与待结算恢复

改维度的值、处理待结算的来源，都用上面的 runtime 级 RPC，没有专用的 REST 写入端点。

> [!IMPORTANT]
> 客户端要从会话视图（`GET /api/sessions/:id/view`）的 `dimensionProviderPluginId` 和 `dimensionRecovery` 取插件 ID 和 runtime ID。下面例子里的 `world-init` 只是示例，通用客户端不能把它写死。

**普通改值**（不会自动解除任何待结算义务）：

```json
{
  "kind": "runtime",
  "pluginId": "world-init",
  "runtimeId": "world-init/edit-dimensions",
  "payload": {
    "updates": [{ "id": "reputation", "expectedVersion": 2, "value": 10 }]
  }
}
```

编辑器的 payload 是 `{ updates, resultId?, resolution? }`：

- `updates` 最多 64 项，`id` 不能重复，值按同一份 schema 校验。
- 不带来源（没有 `resultId` / `resolution`）时只改值，`updates` 至少要有一项。玩家不能在这里新建维度定义或修改 schema。
- 处理一个已有的待结算来源时，`resultId` 和 `resolution` 必须成对出现。`resolution` 取值：
  - `manual`：确认已经人工处理。可以同时提交修正，也可以用 `updates: []` 明确确认。
  - `skipped`：必须 `updates: []`。保留当前值并记录终态，这个来源以后不再补算。

**明确跳过**一个来源（`resultId` 取自 `dimensionSettlements[].source.resultId`）：

```json
{
  "kind": "runtime",
  "pluginId": "world-init",
  "runtimeId": "world-init/edit-dimensions",
  "payload": {
    "updates": [],
    "resultId": "narrative-result-1",
    "resolution": "skipped"
  }
}
```

**重试**：直接调用 `trackerRuntimeId`，带上该回执的 **`sourceTurnId`**（不是 `resultId`）：

```json
{
  "kind": "runtime",
  "pluginId": "world-init",
  "runtimeId": "world-init/dimension-tracker",
  "payload": {},
  "retryFromTurnId": "source-turn-1"
}
```

重试的规则：

- 服务端从已保存的原回合记录里取叙事和上游结果，不信任客户端提交的正文或来源号。这些结果只当上下文用，不重复提交。
- 普通的手动运行拿不到叙事输入。编辑器不会递归调用 tracker。已经终结的来源不会再次结算。
- 旧计划或读到的版本已过期时，回执保持 pending。必须明确人工处理、跳过，或做一次符合来源边界的重试；服务端不会自动 rebase。

**版本冲突**不按“最后写入获胜”处理：

- 编辑器的前置检查发现冲突时，在 runtime 的 `output` 里返回 `{ applied: false, code: "dimension-version-conflict", currentVersions }`。
- 提交阶段发现冲突时，RPC 返回 `409 { error, code: "dimension-version-conflict", details: { currentVersions } }`。
- 客户端要重新读取 `GET /api/sessions/:id/view`，核对值和回执后再提交。`status: "ok"` 或 `submitted: true` 都不能证明修改已经落库。
- 自动维护的结算被拒绝时，已提交的叙事可以保留，回执停在 `pending-settlement`，同样要检查回执。

**与回合的关系**：有待结算回执时，`POST /api/actions` 在开始回合前先自动重试一次（见[动态维度](./dynamic-dimensions.md)）。仍然没有结算的话，该回合以 `abortReason` 结束，文字里说明玩家可以做什么。回执的五种状态见 [World Model](./world-model.md#回合时序与结算回执)。

**图像/媒体生成输出:**

function handler 通过 `HandlerResult.success.effects.assetGenerations[]` 返回媒体产出。API 的 runtime `output` 里会带上这个数组。每一项会作为一条 `asset.generate` proposal 提交，并以 MediaRef 的形式进入 trace、SSE 和视图层。

```json
{
  "assetGenerations": [
    {
      "ref": {
        "id": "media_01HX...",
        "mime": "image/png",
        "sha256": "..."
      },
      "modality": "image",
      "meta": {
        "prompt": "A misty harbor stairway",
        "provider": "openai",
        "model": "gpt-image-1"
      }
    }
  ],
  "pluginData": [
    {
      "namespace": "images",
      "key": "img_01HX...",
      "value": {
        "status": "done",
        "ref": { "id": "media_01HX...", "mime": "image/png", "sha256": "..." }
      }
    }
  ]
}
```

provider 返回的原始内容只是 handler 的临时输入，例如 OpenAI 的 `b64_json`、SDK 的 `base64`、会过期的远程图片 URL。handler 在返回前必须把它们存进媒体库：

- 字节或 base64：调用 `ctx.media.put()`。
- 远程 URL：调用 `ctx.media.ingestUrl()`。

然后只通过 `assetGenerations[].ref` 和只含 ref 的业务记录暴露生成的媒体。

`ctx.media.ingestUrl()` 的出站规则：

- **重定向**
  - 底层的 `utils.fetchWithRetry` 从不自动跟随重定向。
  - `ingestUrl` 显式传 `redirect: "manual"`，拿到原始的 3xx 响应，然后对每一个 `Location` 重新做一遍 `validateBaseUrl`（SSRF 策略）和 `permissions.http` 判定。跳转超过 `maxRedirects`（默认 5）就失败。
  - 插件自己调用 `ctx.utils.fetchWithRetry` 时，默认（或 `redirect: "follow"` / `"error"`）遇到 3xx 会直接抛错。只有显式传 `redirect: "manual"` 才会把 3xx 交回调用方，由调用方负责校验每一跳。
- **权限**
  - `ctx.media` 和 `ctx.utils` 共用同一套 `permissions.http` 检查。
  - runtime（内置或社区）通过 `ingestUrl` 访问没有声明的 origin 会被拒绝（`http permission denied: …`）。`ctx.images.generate` / `ctx.speech.*` 返回的远程 URL 落库时也走这条路。即使这个 URL 只出现在 provider 的响应里也一样，所以图片 CDN 之类的 origin 必须写进 `permissions.http`。
  - 内置（受信任）runtime 不强制这份白名单。SSRF 策略对两者始终生效。

当前生效的 `media.image-flow@1` 扩展声明的素材 runtime 还有额外要求：

- 成功完成的 runtime 必须在 `HandlerResult.success.effects` 里返回至少一条有效的 `assetGenerations[]`。
- 扩展的提供方返回 `{ entryRuntimeId, assetRuntimeIds }`。宿主绑定 `providerPluginId`，并校验这些 runtime 确实属于它。
- `images` 命名空间里的 `pluginData` 记录必须保存 `ref`。已完成的输出里如果还带着 `url`、`base64` 或 `dataUrl` 图片字段，会报成 runtime 错误。

**响应 202 — runtime 级,background 模式:**

```json
{
  "status": "accepted",
  "jobId": "a3c9-...",
  "pending": true,
  "turnId": "7f3e-...",
  "runtimeId": "dashscope-image-gen/image-generator",
  "phase": "prompt"
}
```

`phase: "prompt"` 只在请求带了 `expectsBackgroundFollower: true`、而目标 runtime 本身是 sync 时出现。这时入口 runtime 作为后台任务执行：

- 排入了后台 follower：任务状态为 `succeeded`，`result.deferredJobs` 列出 follower 任务。
- 没有触发任何后台 follower：任务状态为 `failed`，`reason: "follower-not-emitted"`。

**后台任务记录（`_runtime_jobs`）:**

手动运行的后台任务、事件触发的后台 follower、调度器的 detached stage 共用同一个持久队列，每个任务一行。

- 插件**禁止**写入这个命名空间。
- 读取方式：SSE、`GET /api/sessions/:id/runtime-jobs`，或 plugin-data 查询。
- 读到的是公开投影：不含 `payload`，`error` 只给固定的诊断文案。

```
sessionId     : <session>
pluginId      : <所属插件>
namespace     : "_runtime_jobs"
key           : <jobId>
value         : {
  status: "queued" | "claimed" | "running" | "committing"
        | "succeeded" | "failed" | "timed_out" | "cancelled" | "stale" | "orphaned",
  runtimeId: string,
  origin: { activation: "stage" | "manual" | "event", sourceTurnId: string, sourceRuntimeId?: string },
  enqueuedAt: ISO8601,
  finishedAt?: ISO8601,
  result?: {                                  // 手动/事件激活提交后
    turnId: string,                           // 本次执行的 turnId（手动激活与 202 响应一致）
    durationMs: number,
    runtimeResults: RuntimeResultSummary[],
    deferredJobs?: { jobId: string; runtimeId: string }[]
  },
  reason?: "runtime-reported-failure" | "follower-not-emitted" | "execution-failed" | …,
  error?: string                              // 公开诊断文案
}
```

任务怎么结束：

| 情况                                                                                | 任务状态                                       | 写入                                         |
| ----------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------- |
| runtime 在自己的结果里报告失败（`status: "failed"`、`error` 或失败的 runtime 结果） | `failed`，`reason: "runtime-reported-failure"` | 照常提交，handler 可以借此记录自己的失败状态 |
| proposal 提交失败                                                                   | `failed`，`reason: "execution-failed"`         | 整次执行回滚，不排入任何 follower            |
| 执行期间会话被暂停、结束或撤销授权                                                  | `stale`                                        | 不提交                                       |

runtime 报告失败时，它的原始错误保留在 `result.runtimeResults` 里。

**重启与凭证**：

- 任务行是持久化的。服务重启后仍为 `queued` 的任务，会在凭证可用时继续执行：下一次带 provider key 的请求会重新交出凭证，或者服务端自己的凭证满足就绪检查。
- 服务正常关闭时，执行到一半的任务放回队列，重启后重跑。它停下前调用过的服务商会再被调用一次，所以作业要能安全地重跑。
- 进程崩溃时执行到一半的任务，在租约过期后标为 `orphaned`。框架不会自动重跑，避免图像或语音被二次计费。
- 失败或取消的任务可以用 `POST /api/sessions/:id/runtime-jobs/:jobId/retry` 重试，重试使用新的 `turnId`。

##### 错误

**错误响应:**

| 状态码 | `code` / 触发条件                                                                                                                                                                      |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `kind` 缺失或非法；该 kind 的必填字段缺失；字段跨 kind 混用；`RpcValidationError`；command 参数校验失败；`plugin_mismatch`；`event_payload_invalid`                                    |
| 404    | `session_not_found` / `plugin_not_active` / `unknown_action` / `runtime_not_active` / `command_not_active` / `event_not_declared` / `retry_turn_not_found`                             |
| 409    | `session_not_active` / `session_deleting` / `session_incarnation_changed` / `approval_scope_changed` / `command_changed` / `retry_source_not_committed` / `dimension-version-conflict` |
| 429    | `queue_full`（社区插件的待批准队列已满）/ `background_queue_full`（会话排队中的后台任务达到上限，默认 256）                                                                            |
| 500    | `turn_commit_failed`；handler 抛出未处理的异常；handler 模块加载失败                                                                                                                   |
| 504    | `handler_timeout`（action 级：handler 超过 30 秒没有结束）                                                                                                                             |
| 503    | `event_directory_unavailable`（event 级：事件目录不可用）                                                                                                                              |

几个要点：

- `plugin_mismatch`：runtime 级请求里的 `runtimeId` 不属于 `pluginId`。
- `command_changed`：请求等待期间，这个命令的声明变了。
- `turn_commit_failed` 以外的未知异常交给全局错误处理器，返回通用的 `500`，没有专门的 `code`。

> [!NOTE]
> background 模式下，runtime 内部的异常**不会**变成 5xx 状态码。`202` 已经发出，失败记录在那条后台任务上，前端通过 SSE 得知。

> [!IMPORTANT]
> **以提交结果为准。** runtime 可能返回 `success`，但它的 proposal 提交失败。这时：
>
> - 同步 RPC 返回 `500 turn_commit_failed`，诊断信息在通用错误信封的 `details` 里（`turnId`、`runtimeResults`）。
> - 后台任务标为 `failed`（`reason: "execution-failed"`），并且**不会**排入该回合的后台 follower，因为后续任务不应该建立在已回滚的状态上。
> - 主回合路径（`POST /api/actions`）遵循同一条规则。

社区插件的两步授权：

- **action（`entry` 注册的 action）**：第一次调用时 action 还没有注册。
  1. 服务端先返回一个审批，`action` 固定为 `covel:plugin-server-code`，表示“加载这个插件的服务端代码”。固定名称是为了防止调用方伪造 action 名来诱导加载代码。
  2. 玩家按会话范围批准后，服务端加载 entry 并检查 action 是否存在。不存在立即返回 404；存在则再返回一个针对真实 action 的独立审批。
  - 客户端要能处理这两个连续的 `approval-required` 响应。同一个请求反复索要同一个 `(pluginId, action)` 的授权时，应停止重试。
  - `demo` / `commercial` 部署层级下，两步都需要运维 token。
  - 内置插件的 entry 在服务启动时已经运行，未知 action 直接返回 404。
- **runtime（`runtimeId`）**：同样分两步。
  1. 缺少服务端代码授权时，第一次调用返回 `covel:plugin-server-code` 审批。
  2. 批准后重试，返回 `runtime:<runtimeId>` 审批。
  - 两个授权都**精确**存在时，runtime 才会加载执行。加载 entry 也只认精确的 `covel:plugin-server-code` 授权，别的 action 授权解锁不了模块加载。
  - 撤销时按 `(session, plugin)` 一起清除这两类授权。

### RPC Approval 流程

可信来源只隐式满足 `covel:plugin-server-code` 与 `runtime:*`，不满足 action；撤销会话授权也不会移除实例来源策略。

第三方插件（来源为 `community`）的 RPC action 在执行前需要玩家明确批准。这样没有审计过的代码不能自己操作会话。

#### 流程

```
┌─────────┐    POST plugin-rpc                   ┌────────┐
│ Client  │ ───────────────────────────────────► │ Server │
└─────────┘    {pluginId, action, payload}       └────────┘
                                                       │
                                                       ▼
                                          gate.evaluate()
                                                       │
                       ┌───────────────────────────────┤
                       │                               │
              builtin                         community
              + 不在 cache                        + 不在 cache
                       │                               │
                       ▼                               ▼
              直接执行 → 200 ok          创建 pending → 202 approval-required
                                                       │
                                            ┌──────────┴──────────┐
                                            │ Client 弹对话框      │
                                            │ POST decision        │
                                            └──────────┬──────────┘
                                                       │
                                            allow once / allow session / deny
                                                       │
                                            重新发起 plugin-rpc
                                                       │
                                                  允许 → 200 ok
```

用文字说：

1. 客户端调用 `plugin-rpc`。
2. 内置插件直接执行，返回 `200`。
3. 社区插件如果没有已缓存的授权，服务端创建一条待批准记录，返回 `202 approval-required`。
4. 客户端弹出对话框，玩家选择“允许一次”“本会话允许”或“拒绝”，客户端把决定发到 `POST /api/approvals/:approvalId/decision`。
5. 允许后，客户端重新发起同一个 `plugin-rpc` 请求，这次返回 `200`。

#### `POST /api/sessions/:id/plugin-rpc` 的额外响应状态

| 状态码 | 含义                                                              |
| ------ | ----------------------------------------------------------------- |
| 202    | 社区插件需要玩家批准。响应体见下                                  |
| 403    | 宿主能力、实例策略或持久化授权拒绝请求。L4 会话授权不能覆盖拒绝。 |

其余 4xx/5xx 使用本文开头的 `{ error, code?, details? }` 通用错误信封，不返回 `status: "error"`。

**202 响应体:**

```json
{
  "status": "approval-required",
  "approvalId": "9d8c-...",
  "pending": {
    "approvalId": "9d8c-...",
    "sessionId": "sess-...",
    "pluginId": "third-party-plugin",
    "action": "do-thing",
    "payload": {/* 原始 payload */},
    "trustLevel": "community",
    "requestedAt": "2026-04-15T20:00:00.000Z",
    "description": "Run the thing"
  }
}
```

#### `GET /api/sessions/:id/approvals`

列出这个会话当前所有等待批准的请求，以及当前授权代次下生效的会话级缓存授权。`grants` 中的会话授权仍需通过每次请求的权限检查。前端在页面刷新后用它重建对话框队列与会话授权视图。

**响应 200:**

```json
{
  "items": [
    { "approvalId": "9d8c-...", "pluginId": "...", "action": "...", ... }
  ],
  "grants": [
    { "pluginId": "third-party-plugin", "action": "covel:plugin-server-code" }
  ]
}
```

#### `POST /api/approvals/:approvalId/decision`

提交玩家对一条待批准请求的决定。

调用方必须是这条请求所属会话的 owner。社区插件的审批在 `demo` / `commercial` 部署层级下还需要运维 token。鉴权失败不会消费这条待批准记录。

**请求体:**

```json
{
  "decision": "allow",
  "scope": "once"
}
```

| 字段       | 类型                    | 必需        | 说明                            |
| ---------- | ----------------------- | ----------- | ------------------------------- |
| `decision` | `"allow"` \| `"deny"`   | 是          | 玩家的选择                      |
| `scope`    | `"once"` \| `"session"` | 仅 allow 时 | 授权范围，默认 `once`。限制见下 |

`scope` 的限制：

- 普通 action 可以选 `once`（默认）或 `session`。
- `covel:plugin-server-code` 和 `runtime:*` 会加载长期存在的模块，只接受 `session`。

**响应 200:**

```json
{
  "ok": true,
  "decision": "allow",
  "scope": "once",
  "pending": {/* 原始 pending 数据,已从队列移除 */}
}
```

`allow` 之后，服务端立即为这个会话加载该插件已获授权的 runtime。有 runtime 加载不了（handler 或 guard 模块导入失败）时，响应多一个 `runtimeLoadErrors: [{ runtimeId, error }]`：

- 批准的是 `runtime:<id>`：只包含这一个 runtime。
- 批准的是 `covel:plugin-server-code`：包含此前已获授权的全部 runtime。

授权本身仍然生效。加载不了的 runtime 在回合里按单个任务失败处理，不影响其他任务。

**错误响应:**

| 状态码 | 触发条件                                                                                                   |
| ------ | ---------------------------------------------------------------------------------------------------------- |
| 400    | `decision` 缺失，或不是 `allow` / `deny`；`scope` 非法；服务端代码或 runtime 的审批用了非 `session` 的范围 |
| 404    | `approvalId` 不存在或已被消费（`approval_not_found`）；所属会话不存在（`session_not_found`）               |
| 409    | 这条审批所属的会话授权已被撤销、插件已被禁用、会话已删除，或同 ID 的会话已重建（`approval_scope_changed`） |

#### `DELETE /api/sessions/:id/approvals`

撤销这个会话的授权：已缓存的会话授权、一次性授权和还在等待的请求都会清除。用于玩家中途收回对社区插件的信任。

**查询参数:**

| 参数       | 必需 | 说明                                       |
| ---------- | ---- | ------------------------------------------ |
| `pluginId` | 否   | 只撤销这一个插件的授权；省略则撤销整个会话 |

**响应 200:**

```json
{ "ok": true, "cleared": 2 }
```

`cleared` 是清除的授权条数（会话授权与一次性授权合计）。

其他规则：

- 带 `pluginId` 时只更换这个插件的授权代次；省略时更换整个会话的授权代次。代次是持久化的，所以撤销对共用 PostgreSQL 的其他实例同样生效。
- 等待中的请求按 `(会话授权代次, 插件, action, payload)` 去重。同一个 action 带不同参数，算不同的待批准请求。
- 禁用插件、因冲突移除插件时也会撤销。旧的 `approvalId` 之后不能再用来重新激活代码。

#### 插件来源与 approval 行为

| 插件来源    | 来源                        | Approval 行为                            |
| ----------- | --------------------------- | ---------------------------------------- |
| `builtin`   | 框架自带 / 框架默认 handler | 永远直接执行                             |
| `community` | 第三方，默认级别            | 每次都需要玩家批准，除非已有本会话的授权 |

> [!NOTE]
> 一次性授权的有效期是 60 秒，并且只能被一个 payload **结构完全相同**的请求消费一次（对象 key 的顺序不影响比较）。改了参数再重试不会复用旧授权，会重新走审批。玩家批准后 60 秒内没有发起对应请求，授权就过期。

> [!WARNING]
> 待批准的请求和授权内容只存在**当前进程的内存**里：
>
> - 服务器重启后全部清空。
> - 一个实例上批准的授权不会复制到另一个实例。
> - 持久化的只有会话和插件的撤销代次。它保证旧授权在其他实例上只会失效，不会误授权给删除后同 ID 重建的会话。
>
> 负载均衡下想避免重复弹窗，需要另外实现共享的持久化审批存储。

### 权限治理

在 L4 会话审批之前，所有受能力门控保护的请求会先检查 L1 宿主能力天花板、L2 实例策略与 L3 持久化插件授权；任一层拒绝时直接返回 `403`，错误码分别为 `capability_disabled`、`capability_denied_by_policy` 与 `capability_denied_by_grant`。模型说明见 [实例策略与持久化授权](../internals/security.md#实例策略与持久化授权)。

#### `GET /api/permissions/snapshot`

公开读取当前部署形态的 L1 能力天花板、生效中的 L2 实例策略及其来源，以及完整的 `CapabilityKey` 目录定义。

```json
{
  "deploymentForm": "personal",
  "capabilities": {
    "plugin.communityCode": "enabled"
  },
  "policy": {
    "overrides": { "compute.sandboxWorker": "deny" },
    "effective": {
      "plugin.communityCode": {
        "ceiling": "enabled",
        "policy": "ask",
        "effective": "ask"
      }
    },
    "source": "setting",
    "settable": true
  },
  "catalog": {
    "plugin.communityCode": {
      "key": "plugin.communityCode",
      "risk": "high",
      "defaultPolicy": "ask",
      "allowAutoPolicy": false
    }
  }
}
```

#### `PUT /api/permissions/policy`

更新或重置 L2 实例级能力策略覆盖（需要 `server.settings` 权限；仅 personal 形态可写）。请求体为 `{ "policy": Record<CapabilityKey, "allow" | "ask" | "deny"> | null }`，`null` 表示清除已保存的覆盖恢复默认策略；返回更新后的完整 snapshot。

| 状态码 | `code`                          | 触发条件                                                       |
| ------ | ------------------------------- | -------------------------------------------------------------- |
| 400    | `invalid_server_setting_value`  | 存在未知能力名，或把禁止自动放行的能力设为 `"allow"`           |
| 403    | `server_settings_operator_only` | 非 personal 形态（如 browser-private / `demo` / `commercial`） |
| 409    | `server_setting_fixed`          | 启动时已通过环境变量 `COVEL_PERMISSIONS_POLICY` 固定策略       |

#### `GET /api/permissions/plugins`

列出服务端已加载插件的安全与权限摘要（需要 `server.diagnostics` 权限），返回 `{ "items": [...] }`。社区插件会附带当前计算出的内容摘要、包完整性状态（`verified` / `modified` / `no-receipt` / `unreadable`）、是否命中 `trust.sources`、声明能力结构，以及 `plugin_grants` 记录和授权状态（`none` / `valid` / `stale-digest` / `capability-escalated` / `unreadable`）。

`sourceAutoApproved` 表示包符合[可信来源的自动批准条件](./plugin-installation.md#可信来源)，不代表最终授权。

#### `PUT /api/permissions/plugins/:pluginId/grants`

为社区插件写入或更新持久化能力授权（需要 `host.config`；若授权把 `plugin.communityCode` 设为 `"allow"`，同时需要 `plugin.community` 动作权限）。

```json
{
  "decisions": {
    "plugin.communityCode": "allow",
    "net.httpDeclared": "deny"
  },
  "expectedDigest": "sha256-..."
}
```

写入后会把决策与该插件当前的内容摘要及声明能力快照一并存入 `plugin_grants`，返回 `{ "ok": true, "plugin": { ... } }`。若新增 `"deny"` 或移除原有 `"allow"`，服务端会同时清除 `RpcApprovalGate` 中该插件的活动会话缓存授权。

| 状态码 | `code`                      | 触发条件                                                 |
| ------ | --------------------------- | -------------------------------------------------------- |
| 400    | `invalid_plugin_id`         | 路径中的插件 ID 格式不合法                               |
| 403    | `capability_disabled`       | 对 L1 天花板已设为 `disabled` 的能力写入 `"allow"`       |
| 404    | `plugin_not_found`          | 插件不在当前注册表中                                     |
| 409    | `builtin_plugin_immutable`  | 不允许为 `builtin` 插件写入持久化授权                    |
| 409    | `plugin_package_unverified` | 社区包缺少可绑定的摘要或能力声明                         |
| 409    | `plugin_digest_mismatch`    | 请求携带的 `expectedDigest` 与服务端当前包内容摘要不一致 |

#### `DELETE /api/permissions/plugins/:pluginId/grants`

删除指定插件在 `plugin_grants` 中的持久化授权记录（需要 `host.config`），并撤销 `RpcApprovalGate` 中该插件的活动会话授权缓存，返回 `{ "ok": true, "pluginId": "...", "revokedSessionGrants": 1 }`（插件 ID 格式非法时返回 `400 invalid_plugin_id`）。

### 实例插件动作、配置流与供应商源

仅实例作用域（`scope: instance` 或 `scope: both`）且通过 L1–L3 权限门控的插件可以使用下列宿主端点（统一要求 `host.config` 权限）：

- `POST /api/plugins/:pluginId/actions/:action`：调用清单 `contributes.appActions` 声明且入口注册的实例动作，返回 `{ ok: true, result }`；成功后会自动刷新该插件挂载的 `providerSources` 状态。
- `GET /api/plugins/:pluginId/instance-data/:namespace`：读取插件经 `covel.instanceData` 保存的非秘密 KV 条目（禁止 `_` 开头命名空间，返回 `400 invalid_namespace`），响应头含 `Cache-Control: no-store`，主体 `{ ok: true, entries: [{ key, value, updatedAt }] }`。
- `POST /api/plugins/:pluginId/flows/:flowId/start` / `GET …/runs/:runId` / `POST …/runs/:runId/step` / `DELETE …/runs/:runId`：启动、轮询、推进或取消 `contributes.flows` 声明的 Config Flow 多步骤向导，每个 run 首次进入 `completed` 时触发一次对应 `providerSources` 状态刷新，之后的 GET 只读取结果。插件重载或 run 过期后，迟到的表单、设备码和回环结果不会重新推进向导。
- `GET /api/provider-sources`：返回 `{ sources }`，每项为各 `provider.source@1` 的状态、允许协议/模式、关联认证流、只读端点与账号摘要（不含秘密令牌）；`browser-private` / 托管形态禁用 `plugin.providerSource`。
- `GET /api/provider-sources/:pluginId/:sourceId/usage?account=...`：按插件源和可选 `account` 查询用量或额度，返回 `{ usage }`；L1 天花板禁用时返回 `403 capability_denied`。

插件实例动作、配置向导和 GitHub 安装遇到上游传输故障时，可能返回 `502` 或 `504`，错误码为 `outbound_network_error`。错误详情可包含 `transportCode`、`proxyMode`、`proxyEffective` 和 `systemProxyAvailable`，不包含代理地址或凭据。

### 插件管理

#### `GET /api/framework/authoring`

返回“写一个世界可以填哪些内容”的清单，供世界创建界面和开发 Agent 使用。它反映服务端当前已加载的插件。

- 内容全部来自插件清单的 `contributes.data.*.authoring` 声明，没有写死的插件列表。
- `packs` 列出服务端玩法包目录（`packs/builtin.yaml`）里的全部玩法包：`id`、`label`、`description`、`tags`、`requested`、`recommended`，以及包写了的 `defaultViewMode`。世界在 `plugins` 中写 `pack:<id>`；AI 创建世界把它们作为选项。
- `pnpm describe:authoring` 输出的是同一份数据。
- 示例无法读取、不是 JSON，或可生成契约的 schema 缺失、无效或冲突时，只略过对应契约。可选的 `diagnostics` 数组逐项返回 `{ pluginId, namespace, message }`，服务端也记录警告；其他契约和插件仍可用。
- 查询参数 `locale` 决定 `title` 等展示文本的语言，省略时用服务端默认语言。
- 契约带 `characterField` 时没有 `source`：它的记录写在角色文件每条角色记录的这个字段里，`example` 是一个角色的那一条。

**响应节选:**

```json
{
  "files": [
    {
      "path": "world.yaml",
      "purpose": "World manifest: identity, locales, plugin selection, character schema.",
      "reference": "docs/reference/schema/world-manifest.md"
    }
  ],
  "destinations": [
    {
      "title": "Characters",
      "description": "Character records of the session's world model.",
      "source": {
        "id": "characters",
        "entry": {
          "kind": "json",
          "path": "characters/characters.json",
          "to": "characters",
          "key": "id"
        }
      }
    }
  ],
  "contracts": [
    {
      "contract": "memory.blocks@1",
      "pluginId": "memory",
      "namespace": "definitions",
      "title": "题材记忆块",
      "hint": "Write one object with `id: world` and a `blocks` list. …",
      "schema": "./schemas/block-definitions.schema.json",
      "source": {
        "id": "definitions",
        "entry": {
          "kind": "json",
          "path": "data/memory-blocks.json",
          "schema": "contract:memory.blocks@1",
          "to": "contract:memory.blocks@1",
          "key": "id"
        }
      },
      "example": { "id": "world", "blocks": [] },
      "generate": "default"
    }
  ],
  "plugins": [
    {
      "id": "memory",
      "displayName": "记忆",
      "description": "…",
      "tags": [],
      "provides": [],
      "requires": [],
      "settings": []
    }
  ],
  "packs": [
    {
      "id": "dialogue-mode",
      "label": "对话模式",
      "description": "对话优先叙事、场景演员、快速短句和角色资料。",
      "tags": ["mode:dialogue"],
      "requested": [
        "pregame",
        "world-init",
        "char-creator",
        "chat-mode-narrator"
      ],
      "recommended": ["memory", "npc-graph"],
      "defaultViewMode": "stage"
    }
  ]
}
```

| 字段           | 说明                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------- |
| `files`        | 世界包里有哪些文件，各自的字段表在哪里                                                        |
| `destinations` | 内核拥有的数据目标（维度、角色），不依赖任何插件                                              |
| `contracts`    | 每个有插件接收的数据契约：接收插件、标题、写作提示、可直接写进 `world.data.yaml` 的条目、示例 |
| `generate`     | 只在应用内生成器能生成这份内容时出现：`offer` 表示列为可选项，`default` 表示列出并默认选中    |
| `plugins`      | 插件目录：ID、名称、简介、提供和依赖的契约、可以用 `pluginSettings` 预置的设置项              |
| `packs`        | 玩法包目录：世界可以在 `plugins` 里写的玩法包，以及包写了的 `defaultViewMode`                 |

#### `GET /api/framework/capabilities`

返回框架能力的索引。第三方开发者、外部工具和 AI Agent 可以用它在程序里判断“Covel 当前支持哪些字段、URI、工具和事件”。它描述的是框架本身，不依赖某个具体插件。

**响应节选:**

```json
{
  "schemaVersion": 1,
  "framework": {
    "pluginManifest": {
      "triggerTypes": ["auto", "manual", "event"],
      "outputKinds": ["story", "system"],
      "runtimeTypes": ["agent", "function"],
      "executionModes": ["sync", "background"],
      "turnCompletionModes": ["await", "detached"],
      "inputInjectKinds": [
        "runtime",
        "plugin-data",
        "runtime-export",
        "kernel"
      ],
      "uiSlots": ["right", "message", "view", "segment", "theme"]
    },
    "scheduling": {
      "effectsPolicy": "warn"
    },
    "pluginData": {
      "scope": "(sessionId, pluginId, namespace, key)",
      "reservedNamespaces": ["_runtime_jobs", "_logs"],
      "writePaths": [
        "dataset-tool:<dataset>-upsert",
        "dataset-tool:<dataset>-update",
        "function-output:pluginData[]",
        "function-ctx.pluginData.update",
        "local-tool:withPendingProposals(plugin.data.update)",
        "management-api:PUT /api/sessions/:id/plugin-data/:pluginId/:namespace/:key"
      ]
    },
    "proposals": {
      "pluginDataTypes": [
        "plugin.data",
        "plugin.data.batch",
        "plugin.data.update"
      ]
    },
    "worldData": {
      "effects": ["characters", "projections"],
      "targetUris": [
        "world:metadata.<path>",
        "contract:<contractId>",
        "contract:<contractId>+lorebook"
      ],
      "schemaUris": [
        "covel://world/dimensions",
        "contract:<contractId>",
        "<local-json-schema-path>"
      ],
      "schemas": {}
    }
  }
}
```

> [!NOTE]
> **`triggerTypes` 的取值范围**：可用的触发类型只有 `auto` / `manual` / `event` 三种，`triggerTypes` 把它们全部列出。`auto` runtime 的节奏写在 `schedule.every`，runtime 摘要的 `trigger.every` 里给出。详见 [reference/plugins.md → Runtime 分组字段](./plugins.md#runtime-分组字段)。

**插件数据写入路径。** `pluginData.writePaths` 列出插件数据的全部写入方式，`proposals.pluginDataTypes` 列出写插件数据的 proposal 类型：

- 操作式写入有两条路径：function runtime 的 `function-ctx.pluginData.update`，以及插件本地工具通过 `withPendingProposals` 提交的 `plugin.data.update`。两者都产生 `plugin.data.update` proposal，在提交事务里对当前存的值应用操作。见[事务 · 操作式写入](./transactions.md#操作式写入plugindataupdate)。
- 产生 proposal 的路径（内置工具、`function-output:pluginData[]`、`function-ctx.pluginData.*`、本地工具的 `withPendingProposals`）在提交时按插件声明的[数据集](./plugins.md#数据集contributesdatasets)检查操作种类和记录 schema，违反时以 `code: "dataset-violation"` 拒绝。
- 插件 action / command RPC 的 `context.store` 只读，不再提供 `setPluginData`；世界导入与同步执行[目的数据集检查](./world-data.md#配套插件数据)，并在媒体转换后检查最终记录大小。
- `management-api:PUT …` / DELETE 仍是运维覆盖，不受数据集 schema / `ops` 限制，保留授权、启用状态、命名空间和大小检查。

#### `GET /api/plugins`

列出服务端发现的全部插件，返回 `{ items: PluginSummary[] }`。

`PluginSummary` 的字段：

<!-- prettier-ignore -->
| 字段 | 含义 |
| --- | --- |
| `id`, `displayName`, `description` | 包的身份和可本地化的描述 |
| `kind`, `source` | `core \| plugin` 与 `builtin \| community` |
| `trust?` | 社区包的 `{ source: string \| null, trustedSource, integrity, autoApproved }`；`source` 是安装记录的仓库，`integrity` 为 `verified \| modified \| no-receipt \| unreadable`。 |
| `hostState`, `error?` | 宿主状态 `discovered \| installed \| loaded \| error`，以及加载错误 |
| `disabledRuntimes?`, `ignoredFields?` | 不影响整个插件加载的诊断，见下 |
| `provides`, `requires`, `optional`, `conflicts` | 包级 contract 声明。`provides` 含各 runtime 的 `io.output.contract`；`optional` 由 Covel 推出：runtime 引用了、却不在 `requires` 里的契约 |
| `extensions` | 声明的扩展点、ID、顺序和监听信息 |
| `eventTopics` | `contributes.events` 声明的 topic |
| `runtimeCount`, `runtimes`, `tools`, `userSettings`, `tags` | runtime 摘要、工具和用户设置 |
| `languages` | `{ text: string[], instructions: string[] }`，见下 |
| `version?`, `author?`, `license?`, `homepage?` | 清单里的版本和[作者信息](./plugins.md#作者信息)，只用于展示 |

字段说明：

- `disabledRuntimes`：每项是 `{ sourcePath, message, outputContract? }`，对应加载时去掉的 runtime；它不计入 `runtimeCount`、`runtimes` 或包的输出契约。
- `ignoredFields`：每项是 `{ sourcePath, field, message }`，对应宿主忽略的未知字段。两组诊断没有项目时不返回。`sourcePath` 相对于插件根目录（例如 `runtimes/note/RUNTIME.md`）；`message` 中的文件路径也不含服务器安装目录。它们不把整个包标成 `hostState: "error"`，重载后反映当前注册的一版。
- 插件详情、会话插件列表和 `GET /api/plugin-flows` 的 `plugins[]` 返回相同的诊断字段；流程的 `steps[]` 只包含保留的 runtime。
- 流程步骤的 `docPath` 来自发现插件时记录的 `PLUGIN.md` 或 `RUNTIME.md` 路径。注册表没有该路径时返回空字符串，不根据 runtime ID 推测文件位置。
- `eventTopics`：会话解析插件集合时用它保证一个 topic 只有一个声明者。
- `languages.text`：插件有文字的语言，包括标签、界面文字、代码里的文字，以及翻译目录里的译文。`languages.instructions`：有指令（prompt 正文）的语言。两者都至少包含 `en`。
- `author.about` 和链接的 `label` 可能是按语言分的 map。
- 每个 runtime 摘要包含 `id`、`runtimeType`、`trigger`、`execution`、生效的 `turnCompletion`、`outputKind`、可选的 `outputContract` 等字段。 `tags` 属于包摘要，runtime 摘要不重复提供。
- 呈现 runtime 还带 `presentation: { budget: { calls, generations } }`，省略的计数按 0 返回。这是声明的额度上限，不含会话用量、剩余额度、源快照或编译期 namespace 元数据。没有声明呈现策略的 runtime 省略这个字段。规则见[呈现 runtime](./plugins.md#presentation-runtimes)。

`hostState` 说的是服务端有没有加载这个插件，不是某个会话有没有启用它。这是两种状态，列表不会把前者写成某个会话的 active。

- `loaded` 取自当前 entry 的实际发布状态，与 runtime 缓存无关。
- 第一次发布失败是 `error`。
- 重新加载失败、但旧的一版仍然可用时，仍是 `loaded`，并可以带 `error`。
- 只有声明、或只有 entry 的包可以没有 runtime。

界面应当按公开的 contract 和扩展点来发现行为，不能根据具体的插件 ID 推断能力。

#### `GET /api/plugins/:id`

返回一个插件的完整描述 `PluginDetail`。插件不存在时返回 `404`（`code: "plugin_not_found"`）。

`PluginDetail` 包含 `PluginSummary` 的全部字段，并增加：

| 字段                            | 说明                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| `dataSchemas`                   | 来自 `contributes.data`                                                                   |
| `worldProjections`              | 公开来源 contract 和输出的 namespace / key；不公开宿主路径和可执行的 handler              |
| `declaredPluginDataNamespaces`  | 声明的 plugin-data 命名空间，还包含各 runtime 注入自身数据（`io.selfData`）用到的命名空间 |
| `ui.right` / `message` / `left` | 聚合的 UI slot。每项保留 `path`；只有属于某个 runtime 时才带 `runtimeId`                  |
| `runtimes[]`                    | 完整的 runtime 开发契约                                                                   |

注意：

- `runtimes[].after` / `needs` / `inputs` / `effects` / `turnCompletion` 是编译后的执行描述，用来解释执行顺序、输入条件和 detached 行为。作者写的是另一种格式：在 `PLUGIN.md` 里声明包级 `contributes`，在 `RUNTIME.md` 的 `schedule` / `io` / `agent` / `function` 分组里声明执行配置。不要把这里的内部结构当作清单提交。
- UI 声明在包级 `ui` 字段中，`runtimes[]` 不提供 UI。`GET /api/plugin-flows` 的 runtime 项也不提供 `uiSlots`；UI 声明从插件详情或 `/api/ui-specs` 读取。
- 动态 key 不在清单里列举。用当前会话的 plugin-data 查询或 `_index` 端点读取。
- 服务、工具、action、slash command 和 extension 是不同的注册种类，必须分别声明。

### 会话插件管理

#### `GET /api/sessions/:id/plugins`

列出这个会话能看到的插件，以及会话当前可执行的命令。

- `items[]`：每项在 `PluginSummary` 的基础上增加 `active`、`locked`、`sessionState`、`serverCodeApproved`，以及可选的 `serverCodeApprovedBy: "session" | "trusted-source" | "persistent-grant"`、`approvalRequired`、`autoAdded`、`rejection`。`serverCodeApprovedBy` 区分显式会话批准、可信来源隐式授权与当前有效的 L3 持久化插件授权。
- `items[].paused?: { reason }`：只在本会话因故障暂停时出现；`active` 仍表示已选择的插件。重新启用见下方端点。
- `items[].runtimes` 与 `GET /api/plugins` 的形状完全相同。
- `commands[]`：唯一的可执行命令目录。它按当前启用的插件过滤，再加上框架命令。命令只在顶层列一次，不按插件重复返回。
- `unavailable[]`：玩家确认的插件里现在不能运行的那些，每项是一个 `rejection`（`pluginId`、`code`、`reason`）。原因可能是没有安装（`unknown-plugin`）、加载失败，或者当前版本缺少提供者、和别的成员冲突。游戏照常进行。
- 列表、命令和执行器读的是同一个集合：会话保存的 `activePlugins` 按当前安装的版本检查后的结果，不补入新插件。规则见[会话插件选择](./plugins.md#会话插件选择)。这个接口只读，不改写会话。

**响应:**

```json
{
  "commands": [
    {
      "id": "framework:plugins",
      "pluginId": "framework",
      "source": "framework",
      "name": "plugins",
      "description": { "zh": "查看插件注册能力与最近的服务调用" },
      "arguments": [{ "name": "pluginId", "type": "string" }],
      "action": "slash-plugins"
    },
    {
      "id": "framework:debug",
      "pluginId": "framework",
      "source": "framework",
      "name": "debug",
      "aliases": ["trace"],
      "description": { "zh": "打开当前会话的调试与执行跟踪视图" },
      "action": "slash-debug",
      "context": ["session", "active-runtimes", "models"]
    }
  ],
  "items": [
    {
      "id": "narrator",
      "displayName": "核心叙事者",
      "description": "主要叙事生成插件",
      "kind": "core",
      "hostState": "loaded",
      "active": true,
      "locked": false,
      "provides": ["narrative-engine@2"],
      "requires": [],
      "optional": [],
      "conflicts": [],
      "extensions": [],
      "eventTopics": [],
      "sessionState": "active",
      "serverCodeApproved": true,
      "tags": ["mode:traditional-story", "cost:llm"]
    }
  ]
}
```

#### `POST /api/sessions/:id/plugins/:pluginId/resume-fault`

在 `session.access` 鉴权下重新启用本会话因故障暂停的插件，并把计数清零。无需请求体。返回与 `GET /plugins` 相同的插件视图和命令目录；该插件不再带 `paused`。下次执行起重新运行。

- `404 session_not_found`：会话不存在；`404 plugin_not_found`：插件未知。
- `409 plugin_not_paused`：插件当前没有因故障暂停。
- 不改动保存的插件选择、授权或插件数据，也不写入快照。规则见[插件故障熔断](./protocol.md#插件故障熔断)。

#### `PUT /api/sessions/:id/plugins/:pluginId`

在这个会话里启用一个插件。服务端会重新计算会话的启用集合（按 contract 依赖求解）。

**响应:**

```json
{ "ok": true, "activePluginIds": ["pregame", "narrator", "codex"] }
```

响应里还有 `resolution`：本次求解的完整结果。

会话有世界、并且这次有插件新加入启用集合时，服务端为它们补导入一次世界数据（规则见[开局后加入的接收插件](./world-data.md#开局后加入的接收插件)），响应多一个 `worldData`：

| 字段        | 类型                              | 说明                                           |
| ----------- | --------------------------------- | ---------------------------------------------- |
| `receivers` | string[]                          | 第一次收到数据的插件                           |
| `imported`  | number                            | 写入的条数                                     |
| `conflicts` | number                            | 因为游戏改过而保持原样的条数                   |
| `notices`   | `{ level, sourceId?, message }[]` | 按现在启用的插件，世界数据里仍然没有导入的部分 |

规则（启用和禁用相同）：

- 启用、禁用与同一会话的其他写入共用会话锁，拿到锁后重新读取 `activePlugins`。先持久化成功，再更新进程内的注册表。这样并发请求不会互相覆盖，持久化失败也不会让内存和存储不一致。
- 会话已绑定的维度 provider 必须保持启用。它持有这个会话的 `_dimensions` 数据，快照和浏览器 checkpoint 都从它那里读。它在运行时，重新求解后的启用集合如果不再包含它，请求以 `409 { "code": "dimension_provider_required" }` 拒绝，会话的插件选择不变。`details` 里的 `pluginId` 和 `displayName` 指明是哪个 provider（它不一定是这次开关的插件）。
- 已绑定的 provider 本来就没在运行（没有安装、加载失败，或者缺依赖）时，其他插件照常启用和禁用。它留在会话的插件选择里，维度暂停；它回来后维度接着变化。
- 一局游戏只用一个负责维度的插件。这次改动让两个提供 `world.dimensions@1` 的插件同时启用，或者在已绑定的 provider 之外再启用一个时，请求以 `409 { "code": "dimension_provider_conflict", "details": { "candidates": [...] } }` 拒绝。会话里原来就有的冲突（例如插件更新后多声明了这个契约）不拦其他改动：回合会说明冲突，关掉其中一个就好。
- 这次新加入的是会话里第一个负责维度的插件时，世界的维度随上面的补导入马上写入。

#### `DELETE /api/sessions/:id/plugins/:pluginId`

在这个会话里禁用一个插件。

- 插件会从用户的 requested 集合移除，并加入 excluded 集合，然后重新求解 contract 依赖。
- 依赖它的插件可能因此被拒绝，或者改用其他可用的提供者。
- `kind: core` 不代表强制启用；目前 `locked` 始终为 `false`。
- 这个会话对该插件的授权会一并撤销。

**响应:** `{ ok: true, activePluginIds, resolution }`。`activePluginIds` 是求解后的启用集合，`resolution` 是求解的完整结果。

**错误:**

| 状态码 | `code`                        | 什么时候                                                              |
| ------ | ----------------------------- | --------------------------------------------------------------------- |
| 409    | `session_not_active` 等       | 会话不是 active、已进入删除流程，或等待期间被同 ID 的会话替换         |
| 409    | `dimension_provider_required` | 禁用的是会话已绑定的维度 provider，或禁用后求解会连带移除正在运行的它 |

游戏界面按启用、禁用插件失败的已知 `code` 显示本地化提示；未知错误显示通用提示。服务器原文和错误码保留在通知详情中。

出错时会话不被改动。

### 状态查询

数据库页签通过下面的只读端点查看会话、角色和插件数据。

#### `GET /api/sessions/:id/state`

返回 `tables` 数据库视图：`session` 始终存在；有角色时返回 `characters`；公开插件数据按 `plugin_data/<pluginId>:<ns>` 分组。角色按角色 ID、插件数据按记录的 key 索引。表名和数据的键按原名保留，包括 `__proto__` 这类合法的 JSON 键。数据库页签在挂载和手动刷新时读取。

限流：同一客户端对同一路径每分钟最多 120 次，超出返回 `429`（`code: "rate_limit_exceeded"`，带 `Retry-After`）。

**参数:**

| 参数 | 位置 | 说明    |
| ---- | ---- | ------- |
| `id` | 路径 | 会话 ID |

**响应 200:**

```json
{
  "tables": {
    "session": {
      "schema": {
        "name": "session",
        "fields": [
          {
            "name": "phase",
            "type": "string"
          }
        ]
      },
      "data": {
        "id": "session-1",
        "phase": "playing"
      }
    },
    "characters": {
      "schema": {
        "name": "characters",
        "fields": [
          {
            "name": "name",
            "type": "string"
          }
        ]
      },
      "data": {
        "hero": {
          "id": "hero",
          "name": "Hero",
          "type": "player"
        }
      }
    },
    "plugin_data/example:notes": {
      "schema": {
        "name": "plugin_data/example:notes",
        "fields": [
          {
            "name": "chapter",
            "type": "object"
          }
        ]
      },
      "data": {
        "chapter": {
          "title": "Arrival"
        }
      }
    }
  }
}
```

**响应 404:**

```json
{
  "error": "Session not found: <id>",
  "code": "session_not_found"
}
```

### 消息历史

#### `GET /api/sessions/:id/messages`

返回会话的**完整**消息列表，按时间升序。长会话请优先用 `/page`；这个端点留给没有快照时的兜底读取和批量同步。

限流与 `/page` 相同：同一客户端对同一路径每分钟最多 120 次，超出返回 `429`（`code: "rate_limit_exceeded"`，带 `Retry-After`）。

**参数:**

| 参数 | 位置 | 说明    |
| ---- | ---- | ------- |
| `id` | 路径 | 会话 ID |

**响应:** `{ items }`。每项是一条扁平的消息对象：存储里 `metadata` 下的 `turnId`、`runtimeId`、`kind`、`block` 被提到了顶层。玩家消息还带 `actions`：这条消息提交的解析后行动（见 [`submit_actions`](#submit_actions)）。

故事消息还带 `segments`：提交时记下的故事段落 `{ kind, speaker?, speakerId?, text }`。解析成角色的段落有 `speakerId`，`speaker` 是角色的当前名字；没解析的名字原样保留，旁白没有 `speaker`。`content` 是各段正文用空行连接的结果。纯文本故事的每个段落是一段 `narration`；这个改动之前创建的消息没有 `segments`。规则见[故事输出](./plugins.md#故事输出)。`/messages/page` 和 `/view` 的 `messages` 用同样的形状。

故事消息还可带 `operationFailures: { count: number }`，对应存储里的 `metadata.operationFailures`。它只用于 `assistant` 的 `kind: "story"` 消息，`count` 必须是正的安全整数，对象不能带其他字段；非法值和其他种类的消息不投影这个字段。完整历史、`/messages/page` 和 `/view` 用同一校验规则，只返回这个计数，不返回操作记录或任意 metadata。没有该字段表示没有记录提示，旧消息不会补写。

提示描述这条故事提交时未生效的附带操作；之后成功的操作或重试不会清除它。物化快照仍只捕获显示消息的边界，分叉只复制边界内的消息及其提示，并分配新消息 ID。完整 checkpoint 的导出、校验与替换保留 metadata；恢复不会重播操作或通知。重连合并同 ID 消息时补齐缺失的提示，保留实时正文和已加载的历史；较旧响应缺少字段不会清掉已有提示。恢复回执中迟到的 `narrative.completed` 若缺少提示，也保留同一持久消息 ID 已恢复的有效提示，并按消息 ID 合并，避免重复故事。完整状态替换按恢复内容替换消息。提示不进入模型对话日志。归属和计数见[事务](./transactions.md#写服务的操作)，实时传递见[协议](./protocol.md)。

```json
{
  "id": "msg-002",
  "role": "assistant",
  "kind": "story",
  "content": "雨停了。\n\n「走吧，船要开了。」",
  "segments": [
    { "kind": "narration", "text": "雨停了。" },
    {
      "kind": "dialogue",
      "speaker": "阿雅",
      "speakerId": "char-aya",
      "text": "「走吧，船要开了。」"
    }
  ]
}
```

```json
{
  "items": [
    {
      "id": "msg-001",
      "sessionId": "mistport-a1b2c3d4",
      "role": "user",
      "content": "我环顾四周",
      "turnId": "turn-1",
      "createdAt": "2025-01-15T10:00:00.000Z"
    }
  ]
}
```

#### `GET /api/sessions/:id/archive`

返回本存档当前历史的版本化玩家归档。沿用消息接口的会话所有者校验，响应设为 `Cache-Control: no-store`。读取不会修改存档，也不运行插件。任何必需的读取失败时，整个请求失败，不返回部分归档。浏览器私有模式直接从 BrowserVault 生成同一格式，不调用此端点。

<!-- prettier-ignore -->
| 字段 | 第 1 版 |
| --- | --- |
| `format`、`schemaVersion`、`exportedAt` | `"covel-player-archive"`、`1` 和 UTC 导出时间。 |
| `session` | ID、世界 ID（如有）、状态、阶段、内容语言、启用插件 ID、已完成的玩家回合数和时间。命名后，`metadata.saveName` 中会有存档名。 |
| `world`、`characters` | 世界标识、对应语言的标题和背景（若本局改过背景，则使用本局背景），以及角色标识、类型、简介和时间。背景排除仅供叙事者阅读的段落；没有世界记录时 `world` 为 `null`。 |
| `messages` | 从旧到新的全部已保存玩家消息，不受显示窗口或游标限制。包括已提交的故事段落和说话人，以及支持的表单、选项、卡片和媒体引用。未知展示块标记为 `unsupported`，不带原始负载。玩家消息可包含行为种类、行动角色、文本和交互引用，不含任意动作参数。 |
| `playerInputs` | 已持久化的提交，带提交时间、来源 `turnId` 和 `interactionId`。表单只保留对应回合的展示字段；选项保留选中 ID 和标签。展示过的选项、草稿和建议不算提交。 |
| `completedPlayerTurns` | 本局账本中已完成的玩家回合及完成时间（`logicalTurnId`、`completedAt`），即使没有展示消息也会保留。不按消息顺序推算回合数。 |
| `turns` | 回合 ID 与归档中该 ID 对应的最早和最晚时间；不是执行生命周期或逻辑回合序号。 |
| `pluginState` | 持久化 `message` 卡片状态中支持的展示字段，如行动建议、备选回复、当前选中或已采用的候选 ID，以及当前公开世界维度值。不读取任意插件命名空间，不渲染插件 spec，也不调用插件处理器。 |

媒体引用包含 `id`、`mime`、`size`，不含文件本体、签名 URL 或访问授权。归档可用于阅读和二次创作，不能导入或恢复游戏。它不含凭证、授权、隐藏插件数据、角色私有字段、诊断 trace、提示词和恢复 checkpoint。分享前请检查故事、回答及其他自由文本。

#### `GET /api/sessions/:id/messages/page`

分页读取消息，每页内**按时间正序（旧的在前）**。聊天界面向上滚动时用它一页一页加载历史。

- 不传 `cursor`：返回最新的一页。
- 传 `cursor`：返回它之前（更旧）的一页。

**参数:**

| 参数     | 位置 | 说明                                            |
| -------- | ---- | ----------------------------------------------- |
| `id`     | 路径 | 会话 ID                                         |
| `limit`  | 查询 | 每页条数，默认 80，上限 500                     |
| `cursor` | 查询 | 上一页响应里的 `nextCursor`，客户端必须原样回传 |

`cursor` 是不透明的字符串，客户端不要解析它。服务端在里面编码了带版本的 `(createdAt, id)` 位置，所以同一毫秒的记录不会漏也不会重复。非法或不支持的 cursor 返回 `400 invalid_cursor`。

**响应:**

```json
{
  "items": [
    {
      "id": "msg-041",
      "role": "user",
      "content": "…",
      "turnId": "turn-8",
      "createdAt": "…"
    }
  ],
  "nextCursor": "<opaque string>"
}
```

`nextCursor` 指向本页最旧的一条，用来取下一页（更旧的）。返回条数少于 `limit` 时，说明已经到了历史开头，`nextCursor` 为 `null`。

#### `POST /api/sessions/:id/messages/sync`

向服务端会话追加一批消息。内置 Web 客户端不调用它：浏览器私有会话改用 `PUT /api/sessions/:id/browser-checkpoint` 上传完整的 checkpoint。

**请求体:** `{ "messages": [...] }`，每条消息：

| 字段        | 类型   | 必填 | 说明                                     |
| ----------- | ------ | ---- | ---------------------------------------- |
| `role`      | string | 是   | `user` / `assistant` / `system` / `tool` |
| `content`   | string | 是   | 消息正文                                 |
| `id`        | string | 否   | 稳定的消息 ID。省略时由服务端生成        |
| `createdAt` | string | 否   | 创建时间。省略时用服务端当前时间         |
| `turnId`    | —      | 否   | 存进消息的 metadata                      |
| `runtimeId` | —      | 否   | 存进消息的 metadata                      |
| `block`     | —      | 否   | 存进消息的 metadata                      |

**响应:** `{ "ok": true }`

规则：

- `operationFailures`、`kind` 和任意 `metadata` 不属于客户端同步输入，发送这些字段会被忽略；此端点不能写入或覆盖宿主提示。完整 checkpoint 恢复继续遵守原有的所有者和校验规则。
- 同一个会话里，重复提交相同的 `id` 会被跳过。所以恢复存档或网络重试不会把整段历史再追加一遍。
- 不带 `id` 的消息每次都会得到新 ID，重复提交就会重复追加。
- 整批写入在会话锁和一个存储事务内执行。任何一条新消息写入失败，整批回滚。
- 会话必须是 `active` 状态。
- 每批最多 1,000 条消息，单条 `content` 最长 200,000 字符，`id` 非空且最长 200 字符，`createdAt` 必须是合法的时间戳字符串；超出或格式不合法返回 `400`。
- 限流：同一客户端对同一路径每分钟最多 60 次，超出返回 `429`（`code: "rate_limit_exceeded"`）。

### 插件数据（Plugin Data）

每个插件在每个会话里有一块自己的键值存储。一条数据由 `(sessionId, pluginId, namespace, key)` 四项定位，不同会话、不同插件之间互不可见。

> [!NOTE]
> 内置 Web UI 只用这里的读取端点（右侧面板、消息内 UI、插件数据缓存）。`PUT` / `DELETE` 是给管理工具和脚本用的写入口，内置 Web UI 不调用。插件自己的 runtime 请通过插件数据工具、插件 RPC 或 proposal 写数据。

读取端点的共同规则：

- 隐藏的世界数据（`_hidden.*` 命名空间）和内核记账数据不会返回。
- `pluginId` 不是已加载的插件时返回 `404`（`Unknown plugin: <id>`）。

写入端点（`PUT` / `DELETE`）的共同规则：

所有插件适用同一套写入规则，包括 `kind: core` 的插件。`kind` 只决定默认是否选用插件，不限制这里的写入权限。

<!-- prettier-ignore -->
| 状态码 | `code` | 什么时候 |
| --- | --- | --- |
| 403 | — | `namespace` 是内核保留的命名空间 |
| 403 | — | 插件没有在这个会话里启用 |
| 404 | — | `pluginId` 不是已加载的插件 |
| 409 | `session_not_active` | 会话不是 `active` 状态 |

#### `GET /api/sessions/:id/plugin-data/:pluginId/:namespace`

列出某个插件在某个命名空间下的全部数据。

**请求**

| 参数        | 位置 | 说明                               |
| ----------- | ---- | ---------------------------------- |
| `id`        | 路径 | 会话 ID                            |
| `pluginId`  | 路径 | 插件 ID（如 `world-init`）         |
| `namespace` | 路径 | 命名空间（如 `schema`、`entries`） |

**响应**

```json
{
  "items": [
    { "namespace": "schema", "key": "attributes", "value": { ... }, "updatedAt": "..." },
    { "namespace": "schema", "key": "skills", "value": { ... }, "updatedAt": "..." }
  ]
}
```

#### `GET /api/sessions/:id/plugin-data/:pluginId/_index`

列出某个插件在这个会话里已有的命名空间和 key，不返回 `value`。

适合三种用途：调试；让 AI Agent 自己发现当前会话的数据长什么样；让 UI 建一份轻量索引。

**响应**

```json
{
  "sessionId": "mistport-a1b2c3d4",
  "pluginId": "codex",
  "namespaces": [
    {
      "namespace": "entries",
      "count": 2,
      "latestUpdatedAt": "2026-05-07T10:00:00.000Z",
      "keys": [
        {
          "key": "codex-001",
          "createdAt": "...",
          "updatedAt": "...",
          "valueType": "object"
        },
        {
          "key": "codex-002",
          "createdAt": "...",
          "updatedAt": "...",
          "valueType": "object"
        }
      ]
    }
  ]
}
```

#### `GET /api/sessions/:id/plugin-data/:pluginId/:namespace/:key`

读取一条插件数据。这条数据不存在时返回 `404`。

**响应**

```json
{ "namespace": "schema", "key": "attributes", "value": { ... }, "updatedAt": "..." }
```

#### `PUT /api/sessions/:id/plugin-data/:pluginId/:namespace/:key`

写入或覆盖一条插件数据。

**请求**

```json
{ "value": { "dimensions": ["strength", "agility", "wisdom"] } }
```

| 字段    | 类型 | 必填 | 说明                                                   |
| ------- | ---- | ---- | ------------------------------------------------------ |
| `value` | 任意 | 是   | 要保存的值。序列化成 JSON 后最大 256 KiB（UTF-8 字节） |

256 KiB 的上限与 proposal、handler 写入共用，见 [tools.md](./tools.md)。

**响应**

```json
{ "ok": true, "namespace": "schema", "key": "attributes" }
```

**错误**

| 状态码 | `code` | 什么时候                       |
| ------ | ------ | ------------------------------ |
| 400    | —      | 请求体里没有 `value`           |
| 413    | —      | `value` 超过 256 KiB，不会写入 |

其余错误见本节开头的写入规则。

#### `DELETE /api/sessions/:id/plugin-data/:pluginId/:namespace/:key`

删除一条插件数据。

**响应**

```json
{ "ok": true }
```

### Suspend / Resume

runtime 可以中途停下来等玩家提供数据，这叫挂起。本节的端点用来查看挂起项、提交数据让它继续，或者放弃它。

> [!NOTE]
> **过期清理**：恢复请求和 `GET /api/sessions/:id/suspensions` 在处理前，会顺带做一次全局的过期清理。清理有时间间隔限制，失败也不影响本次请求。过期的挂起项按[放弃](#delete-apisessionsidsuspensionssuspensionid)的方式处理，见[挂起与回合计数](#挂起与回合计数)。
>
> 进程在恢复途中退出时，会留下一个“正在恢复”的占用标记。这次清理和服务启动时都会释放它，之后这个挂起项可以再次恢复或放弃。已经发出去的外部调用不会撤销，这一点与恢复失败后重试相同。相关环境变量见 [`env-registry.md`](./env-registry.md)。

#### `POST /api/sessions/:id/suspensions/:suspensionId/resume`

用玩家提交的数据让一个挂起的 runtime 继续运行。

故事只在本次恢复的事务提交后返回，并通过状态订阅发布完整的 `narrative.completed`。失败或再次挂起不会暴露候选；恢复期间沿用安全的 runtime/step/tool 进度，不发送叙事增量。

- **agent runtime**：从保存下来的工具调用记录接着跑。
- **function runtime**：重新调用 handler，本次数据通过 `ctx.resumeData` 和 `ctx.resumedFromSuspensionId` 传入，不会进入模型循环。恢复的 handler 不能调用 `ctx.recursiveCall`；挂起项也不保存子调用结果，因为调用过它的 handler 不能挂起（见[嵌套调用](./plugins.md#嵌套调用ctxrecursivecall)）。
- 会话的 `runtimeModelOverrides` 照常生效：恢复的 runtime 和它调用的子 agent 都按各自的 runtimeId 选模型。
- 时限和最初派发时相同：runtime 清单写了 `timeoutMs` 就用它，没写时用框架的默认时限。
- 恢复的 runtime 可以再次挂起，见下面的[再次挂起](#再次挂起)。

agent 恢复沿用已用步数、纠正计数及其准入上限，不把答案正文当作提交。输出 schema 或必需工作规则已变化、或 continuation 缺少当前契约时，在模型请求前失败，保留原挂起项供放弃。重建活跃的旧 agent continuation 及包含它们的快照/checkpoint；不需要删除已提交故事。

**请求**

```json
{
  "data": {/* shape 必须匹配 suspension.resumeSchema */}
}
```

| 字段   | 类型   | 必填 | 说明                                            |
| ------ | ------ | ---- | ----------------------------------------------- |
| `data` | object | 是   | 玩家提交的数据，必须符合挂起项的 `resumeSchema` |

- 非声明式社区插件缺少运行授权时，先返回 `202 approval-required`，依次请求 `covel:plugin-server-code` 和 `runtime:<runtimeId>`。授权只针对这次恢复的 runtime 和会话里的子 agent 提供方；持有会话锁后还会重查。客户端逐项审批并重试原请求，拒绝审批则保留挂起项。这些代码审批在托管部署还要求运营者凭据；新鲜证明为声明式的包免去代码、runtime 审批和此运营者门槛，但仍检查会话所有权。
- 服务端用 `resumeSchema` 对 `data` 做完整的 JSON Schema 校验（Ajv）：`enum`、嵌套对象、`min` / `max`、`minLength` / `maxLength`、`pattern`、数组 `items`、`oneOf` / `anyOf` 等都会检查。不符合返回 `400 resume_data_invalid`。schema 不是对象或无法编译时，返回 `400 resume_schema_invalid`；不会占用挂起项或运行插件，作者需修正插件产生的 schema，再发起新的挂起请求；玩家可以放弃原挂起项。
- 浏览器客户端可以带 `X-Provider-Keys` 请求头，为这次请求提供模型密钥。桌面版和自部署客户端可以省略，沿用服务端启动时配置的密钥。服务端不会通过这个接口回传密钥。

**响应**

```json
{ "result": <ResumeResult>, "events": [ /* 本次 resume 产生的事件 */ ] }
```

`result.status` 是 `success`；runtime 又一次挂起时是 `suspended`，这时 `result.output.suspensionId` 是新挂起项的 ID。

客户端在恢复成功、再次挂起、放弃或收到 `suspension_outdated` 后重新读取会话记录，以服务端已提交的 `completedPlayerTurns` 更新界面，不自行加一。继续挂起时计数仍可能不变；读取失败不应重试已经成功的恢复请求。

**错误**

| 状态码 | `code`                    | 什么时候                                                                                     |
| ------ | ------------------------- | -------------------------------------------------------------------------------------------- |
| 400    | —                         | 请求体不是合法 JSON 或结构不对                                                               |
| 400    | `resume_data_invalid`     | `data` 没通过 `resumeSchema` 校验                                                            |
| 400    | `resume_schema_invalid`   | `resumeSchema` 不是对象或无法编译；挂起项保持未处理                                          |
| 401    | `operator_token_required` | 托管部署缺少运行社区插件所需的运营者凭据                                                     |
| 429    | `approval_queue_full`     | 待审批队列已满，先处理已有审批                                                               |
| 404    | —                         | 会话或挂起项不存在，或找不到对应的 runtime                                                   |
| 409    | —                         | 挂起项已经处理过（两个请求同时恢复时，后到的一方也是这个结果）                               |
| 409    | `suspension_outdated`     | 挂起项已经过时，服务端把它作废了，见下面的“过时的挂起项”                                     |
| 500    | —                         | runtime 执行失败或提交失败（`error` 说明原因）；未知异常在生产环境是 `Internal server error` |
| 503    | `session_busy`            | 等会话锁超时，固定消息 `Session is busy, please retry`                                       |

失败响应的规则：

- 失败时只返回通用错误信封，不带 runtime 结果。
- runtime 自己执行失败时，`error` 是 `Resume failed: <原因>`，与回合事件流里 `runtime.failed` 给玩家看的文字相同。 自身故障仍计入本会话的[熔断](./protocol.md#插件故障熔断)，但缓冲写入不提交，挂起项保持未解决；插件被暂停后，玩家需先重新启用再重试。
- 提交失败时，`error` 是 `Resume commit failed: <原因>. The suspension remains unresolved and can be retried.`
- 失败后，这次请求对挂起项的占用会被释放（前提是会话没有被删除重建），所以可以重试。内部原因只写进服务端日志。

已准入的恢复失败或提交回滚后，挂起的 runtime 的有效生命周期与框架管理的进度任务都显示失败，挂起项仍可重试。成功重试修正为成功，再次挂起恢复等待，放弃则取消；插件自己报告的失败或取消不会复活。请求在校验、鉴权或占用检查时被拒绝，不改变尚未执行的挂起项。响应丢失后可从持久 trace、任务记录和挂起列表恢复状态，不应仅因网络错误重跑已提交的恢复。详见[生命周期事件](./protocol.md#执行生命周期事件)。

##### 过时的挂起项

挂起时会记下三样东西：这时历史里有几个玩家回合，提出它的插件是哪个版本，以及它保存的写入要改的每条记录当时的内容。恢复前，服务端先检查挂起项是否已经过时。过时的挂起项不会再运行，因为它保存的写入可能盖掉更新的状态。

| `details.reason`   | 什么时候                                                                     |
| ------------------ | ---------------------------------------------------------------------------- |
| `session-moved-on` | 挂起之后历史里的玩家回合数变了（玩家又玩了一回合，或回退过）                 |
| `plugin-updated`   | 提出它的插件换了版本                                                         |
| `data-changed`     | 它要改的某条记录在挂起之后被改过，例如后台作业或手动运行写了同一个插件数据键 |

服务端按[放弃](#delete-apisessionsidsuspensionssuspensionid)的方式作废它，然后返回 `409`，`code` 是 `suspension_outdated`，`error` 是给玩家看的说明。网页端收到后把它从等待列表里移除，并提示玩家这个请求已经过时。

`data-changed` 的规则：

- 比较的记录是：插件数据的一个键、一个角色、角色 schema、一条 lorebook 条目。只比较内容，别的键被写过不影响恢复。维度变更不在这里比较，它们提交时自己核对版本。
- runtime 恢复运行期间，记录也可能被改。提交事务开始时会再比较一次；有变化就什么都不写，同样作废挂起项并返回这个 `409`。

一个 runtime 同时只有一条待恢复的挂起项。它在另一次执行里再次挂起时，旧的那条在保存新挂起项的同一个事务里按放弃的方式作废，不另发事件。网页端收到新的 `turn.suspended` 时，去掉同一个 runtime 的旧挂起项。

待提交的读后计算写入还会保留最初的私有[读取基线](./transactions.md#read-baselines)。已有写目标摘要发现变化时，仍返回上面的 `suspension_outdated`；仅读取基线不匹配时是普通提交 `conflict`。新读取或再次挂起不能刷新旧计算。客户端不发送指纹令牌。

##### 再次挂起

恢复后的 runtime 可以再次挂起：agent 再调用一次 `suspend`，function handler 再返回一次挂起。这次恢复照常提交，返回 `200`，`result.status` 是 `suspended`。

- 旧挂起项标为已处理，新挂起项保存下来，两者在同一个事务里完成，旧的先处理，所以旧的那条不会被当成放弃。之后再恢复旧 ID 返回 `409`。
- 新挂起项接着同一次执行：执行身份、逻辑回合、挂起时历史里的玩家回合数，以及原回合扣下的后台作业都转给它。作业这时不入队。
- 提交之后广播新挂起项的 `turn.suspended`，不发 `turn.resumed`。
- 每一段缓冲的写入都留到最后一次恢复成功时一起提交。
- 挂起链的长度没有上限：每一环都要等玩家回答，每条新挂起项重新计算过期时间。

##### 挂起与回合计数

- 挂起本身不算完成一个玩家回合。
- 挂起时，“从哪里继续”的记录与本次的 proposal、日志和会话时钟在同一个事务里保存。提交成功后才广播 `turn.suspended`。所以提交回滚时，不会留下能恢复却没有来历的挂起项，也不会发出多余的事件。
- 原执行的 `logicalTurnId` 和 `countPolicy` 随挂起项一起保存。恢复成功时，在提交 proposal 的同一个事务里给玩家回合数加一次。
- 同一个逻辑回合有多个并行挂起项时，等最后一个恢复完才计数。重试不会重复计数。
- 恢复后又挂起时，回合仍未完成。整条挂起链在最后一次恢复成功时计数，只计一次。
- 挂起项被放弃、过期或作废时，按回合正常结束的方式收尾：它是这个逻辑回合最后一个还在等待的挂起项时，玩家回合数加一，回合扣下的后台作业（`schedule.detached`）照常入队。这些和删除记录在同一个事务里完成。正在被另一个请求恢复的挂起项也算“还在等待”。
- 挂起的执行上报过的进度作业（`ctx.progress`）停在 `waiting-input`。恢复的运行也在原执行的进度范围里上报，所以整条挂起链的作业一起收尾：最后一次恢复成功提交后，它们以 `succeeded` 结束；挂起项被放弃、过期或作废时，以 `cancelled` 结束。恢复失败时它们显示 `failed`，挂起项仍可重试；恢复后又挂起时才继续等待。

##### 恢复 setup runtime

被恢复的是 setup runtime 时，完成信号的处理与普通 setup 执行相同：

- “已完成”的标记写在恢复的提交事务里。它完成的是最后一个 setup 时，`phase` 也在同一个事务里切换。提交回滚则两者都不写。
- 尝试次数沿用挂起时的那一次，不另算一次。恢复后又挂起也一样：setup 保持待完成，直到最后一次恢复完成它。
- 恢复不做开场接力：由它完成最后一个 setup 时，主循环从玩家的下一个动作开始。

#### `GET /api/sessions/:id/suspensions`

列出这个会话当前所有的挂起项，按 `createdAt` 从早到晚排序。

**响应**

```json
{
  "items": [
    {
      "id": "susp_abc123",
      "sessionId": "world-uuid8",
      "turnId": "turn-...",
      "runtimeId": "core-foo/bar",
      "pluginId": "core-foo",
      "reason": "需要玩家选择路线",
      "resumeSchema": {
        "type": "object",
        "required": ["choice"],
        "properties": { "choice": { "type": "string" } }
      },
      "createdAt": "2026-04-12T00:00:00.000Z"
    }
  ]
}
```

每一项是 `SuspensionSummary`，只包含恢复交互需要的公开信息。续接上下文（`pendingContinuation`）和占用、处理状态是服务端内部数据，不会从这里返回。

#### `DELETE /api/sessions/:id/suspensions/:suspensionId`

放弃一个挂起项，把它删除。用于玩家放弃当前选择，或管理界面清理。挂起项不存在时返回 `404`。

如果在会话锁内读到它已经处理完，只删除历史记录。已提交的写入、任务状态和生命周期终态保持不变，也不会取消再次挂起后仍在等待的新挂起项或其父子任务。

它是所在回合最后一个还在等待的挂起项时，这个回合算完成，回合扣下的后台作业照常入队，见[挂起与回合计数](#挂起与回合计数)。请求可以带 `X-Plugin-User-Settings`，作用与恢复请求相同。

**响应**

```json
{ "ok": true, "suspensionId": "susp_abc123" }
```

### Snapshot / Fork

快照把一个回合结束时的完整会话状态存成一份 `payload`。它是存档、读档和时间线分叉的基础。分叉（fork）从一份快照造出一个新会话，从那个时间点继续玩。

- 快照保存在 `state_snapshots` 表。
- `kind` 有三种：`auto`（自动）、`manual`（手动）、`fork`（分叉时写入子会话）。

> [!NOTE]
> 玩家可通过 [菜单 → 快照与分叉…](../start/data-and-upgrade.md#快照与分叉) 操作。内置 Web 界面使用 `GET /api/sessions/:id/view` 恢复和重连。

#### `POST /api/sessions/:id/snapshots`

把会话当前的状态存成一份 `kind="manual"` 的快照。会话已有分支树时，服务端先将回合之间的修改保存到当前节点，并从该节点取 `branchNodeId` 和 `turnId`。

**快照里有什么**

- 会话的生命周期和运行配置：`status`、`phase`、`completedPlayerTurns`、`setupRuntimes`、`locale`、`activePlugins`、`runtimeModelOverrides`
- `characters`、`pluginData`、`characterSchema`、`lorebookEntries`
- `sessionSummaries`：截至消息游标实际引用到的压缩摘要
- `compactedMessageSummaryIds`：快照时刻“消息 → 摘要”的对应关系
- `suspensions`：还没处理的挂起项
- `messagesCursor`：最后一条 `turn_message.id`

**创建时的保证**

- 读取和保存全程持有这个会话的执行锁，不会拍到一个回合提交到一半的状态。
- 消息上的压缩标签指向不存在的摘要时，拒绝创建快照。否则恢复时会有历史被藏起来。
- PostgreSQL 部署下，锁被执行中的回合占用超过 30 秒时返回 `503 { code: 'session_busy' }`，稍后重试即可。

**快照格式（v3）**

- `runtimeExports`、`sessionSummaries`、`compactedMessageSummaryIds` 和 `displayMessagesBoundary` 必须全部存在。
- 空数组、空映射和值为 `null` 的聊天边界都有明确含义，不等于“缺失”。
- 缺字段的开发期旧快照必须重建。服务端不迁移它，也不用父会话的当前状态去补。
- 存储写入、SQL 读取和浏览器 checkpoint 用同一套 payload 校验。摘要映射必须指向快照里实际存在的摘要，否则拒绝。

**响应**

返回 `201 Created`。正文是 `SnapshotRecord` 的玩家可见视图，过滤规则与下面的[单个快照读取](#get-apisessionsidsnapshotssnapshotid)相同。

```json
{
  "id": "<uuid>",
  "sessionId": "mistport-a1b2c3d4",
  "turnId": "turn-42",
  "kind": "manual",
  "payload": {
    "schemaVersion": 3,
    "turnId": "turn-42",
    "session": {
      "status": "active",
      "phase": "playing",
      "completedPlayerTurns": 42,
      "setupRuntimes": {
        "world-init": {
          "state": "done",
          "resolution": "completed",
          "generation": 1,
          "attempts": 1,
          "pluginVersion": "1.0.0",
          "completedAt": "2026-04-13T00:00:00.000Z"
        }
      },
      "locale": "zh-CN",
      "activePlugins": ["world-init", "narrator"],
      "runtimeModelOverrides": { "narrator": "story" },
      "loreOverride": "The session's captured world lore."
    },
    "characters": [/* ... */],
    "runtimeExports": [/* RuntimeExportRecord[] */],
    "pluginData": [/* ... */],
    "characterSchema": null,
    "sessionSummaries": [/* 当前消息前缀引用的 SessionSummaryRecord[] */],
    "compactedMessageSummaryIds": { "tm_abc": "summary_xyz" },
    "lorebookEntries": [],
    "suspensions": [/* 未解决的 SuspensionRecord[] */],
    "messagesCursor": "tm_abc",
    "displayMessagesBoundary": null
  },
  "createdAt": "2026-04-13T00:00:00.000Z"
}
```

关于 `payload.session.loreOverride`：

- 它保存会话里对世界背景的覆盖文本。空字符串表示玩家明确清空了背景。
- 会话没有覆盖时不带这个字段，继续用世界自己的背景。
- 它随 checkpoint 导出和传输一起保留。
- 快照不复制会话的其他 metadata。owner token、审批范围和会话实例身份由新会话自己生成。

**错误**

| 状态码 | `code`                        | 什么时候                                                              |
| ------ | ----------------------------- | --------------------------------------------------------------------- |
| 404    | `session_not_found`           | 会话不存在                                                            |
| 500    | —                             | 构建快照时的未知错误。生产环境只返回通用 500，不带内部诊断            |
| 500    | `fork_media_reference_failed` | 分叉时写媒体引用失败，正文固定为 `Failed to reference media for fork` |
| 503    | `session_busy`                | 等会话锁超时                                                          |

快照构建和分叉的未知错误都这样处理：底层原因只写进日志。已识别的业务冲突保持各自的 `code` 和状态码。媒体引用失败时，先回滚事务并撤掉已经加上的引用，再返回错误。

#### `GET /api/sessions/:id/snapshots`

分页列出这个会话的快照（`auto` / `manual` / `fork`）。只返回元数据，**不返回 `payload`**：一份 payload 就是整个会话的状态，全部返回会无限变大。需要完整内容时按 id 单独读取（见下一节）。

**请求**

| 参数     | 位置  | 必填 | 说明                                |
| -------- | ----- | ---- | ----------------------------------- |
| `limit`  | query | 否   | 每页条数，默认 50，最大 500         |
| `cursor` | query | 否   | 上一页返回的 `nextCursor`，原样传回 |

- 不带 `cursor`：返回最新的一批。
- 带 `cursor`：返回紧挨着的更早一页。
- 每页内按 `createdAt` 升序排列（最早的在前）。
- 分页约定与 `/messages/page`、trace 分页相同。

**响应**

```json
{
  "items": [
    {
      "id": "<uuid>",
      "sessionId": "mistport-a1b2c3d4",
      "turnId": "turn-42",
      "kind": "manual",
      "parentId": null,
      "completedPlayerTurns": 42,
      "createdAt": "2026-04-13T00:00:00.000Z",
      "payloadSize": 18342
    }
  ],
  "nextCursor": "<opaque-cursor>"
}
```

- `nextCursor` 是一个不透明字符串，代表本页最早一条快照的位置，用来取更早的一页。返回条数少于 `limit`（已经到最早一份）时为 `null`。
- `payloadSize` 由数据库直接算出，列表不会加载 payload 本身。
- `kind="fork"` 的快照，`parentId` 是来源快照的 id；其余 `kind` 为 `null`。

**错误**

| 状态码 | `code`              | 什么时候        |
| ------ | ------------------- | --------------- |
| 400    | `invalid_cursor`    | `cursor` 不合法 |
| 404    | `session_not_found` | 会话不存在      |

#### `GET /api/sessions/:id/snapshots/:snapshotId`

按 id 读取一份快照，含完整 `payload`，直接返回 `SnapshotRecord`。快照不存在或不属于这个会话时返回 `404`（`code: "not_found"`）。

返回的是快照的玩家可见视图，规则与其他读取接口相同：

- `payload.pluginData` 不含隐藏命名空间（`_hidden.*`）和内核记账行，其余行按插件数据 API 的公开形态给出。
- `payload.runtimeExports` 只返回发布时明确公开、且当前未声明 `io.concealed` 的导出修订。卸载或升级插件不会公开过去的隐蔽值。旧快照中没有可见性标记的修订不展示，恢复与分叉仍保留原值。
- `payload.suspensions` 只给出与 `GET /suspensions` 相同的摘要字段，不含续接上下文（提示词）。

存储里的快照保持完整。分叉和恢复直接读存储，不受这层过滤影响。

#### `POST /api/sessions/:id/fork`

从一份快照造出一个新会话。

**请求**

```json
{ "fromSnapshotId": "<snapshot-uuid>" }
```

| 字段             | 类型   | 必填 | 说明                                                   |
| ---------------- | ------ | ---- | ------------------------------------------------------ |
| `fromSnapshotId` | string | 是   | 来源快照，必须属于这个会话                             |
| `saveName`       | string | 否   | 新存档的备注名，去掉首尾空白后最多 80 个 UTF-16 码元。 |

**响应**

返回 `201 Created`。

```json
{
  "sessionId": "mistport-<new-uuid8>",
  "parentSessionId": "mistport-a1b2c3d4",
  "fromSnapshotId": "<parent-snapshot-id>",
  "forkSnapshotId": "<child-fork-snapshot-id>",
  "missingMediaCount": 0
}
```

`missingMediaCount` 是分叉用到、但已经不在媒体存储里的文件数，同一个文件只算一次。界面在这些位置显示“媒体不可用”的占位。

**服务端做了什么**

1. 创建新的 `sessionId`（`{worldId}-{uuid8}`）。
2. 从快照恢复会话设置。
3. 把数据拷贝到新会话。
4. 拷贝消息、压缩摘要和界面聊天记录。
5. 在子会话里写一份 `kind="fork"` 的快照，`parentId` 指向来源快照，用来追溯来历。
6. 广播 `session.forked`（SSE topic 为 `session`）。

各步的细节如下。

**第 2 步：恢复会话设置**

- 从 v3 快照恢复 `locale`、`activePlugins`、`status`、`phase`、`completedPlayerTurns`、`setupRuntimes`、`runtimeModelOverrides`。
- 快照带 `loreOverride` 时，把它恢复到子会话。之后父会话或世界背景再怎么改，都不影响这个已保存的值。子快照也保留它，所以可以连续分叉。
- 快照不带 `loreOverride` 表示使用世界背景。服务端不会拿父会话当前的设置去猜当时的值。
- 快照里的 `status: 'ended'` 会改成 `paused`。`ended` 是终态，没有“取消结束”的接口，而分叉就是为了继续玩。

**第 3 步：拷贝数据**

- 拷贝的内容：角色、插件数据、角色 schema，以及还没处理的挂起项。
- 后台任务和日志这类控制用的命名空间（`_runtime_jobs`、`_runtime_job_control`、`_logs`、`_jobs`）不进子会话，也不进子快照。
- 角色按 `(sessionId, id)` 隔离，拷贝时保留角色 ID，这样插件数据里对角色的引用仍然有效。
- 向量和摄取游标是派生数据，不直接拷贝。提交之后会在后台为子会话重建索引。

**第 4 步：拷贝消息和摘要**

快照关联的分支节点仍存在时，即使父会话已切到别的分支，服务端也会从快照所在分支读取聊天记录和模型历史。

- 从 `turn_messages` 按顺序拷贝消息，直到 `payload.messagesCursor`（含这一条）。游标之后的消息不拷贝。
- 按 `compactedMessageSummaryIds`，拷贝 `payload.sessionSummaries` 里快照时刻实际引用的压缩摘要。子会话的摘要 ID 会重建，消息上的 `compactedAtTurnId` 相应改写。所以父会话之后合并摘要、重新标记历史消息，都不会改变这份旧快照的分叉结果。
- 这些字段是必需的。服务端不会读父会话消息当前的标签去猜历史。
- 游标指向的消息在父会话里已经没有了（被压缩或删除）时，返回 `409 { code: 'cursor_missing' }`。

界面上的聊天记录另外按 `payload.displayMessagesBoundary` 拷贝：

- 保留正文、角色、元数据和显示顺序，重建消息 ID。
- 边界记录的是最新消息的时间戳，以及那一毫秒内已有的全部消息 ID。这样不会混进快照之后同一毫秒的新消息。
- 边界为 `null` 表示没有聊天记录。边界里的消息 ID 找不到时，同样返回 `409 cursor_missing`。
- 子快照写入新的边界，支持继续分叉。

媒体的处理：

- 为拷贝过来的消息里的媒体建立子会话自己的引用。
- 消息、状态和 runtime 导出里用到的、还存在的媒体，都必须已经授权给父会话，否则整个分叉以 `403 media_reference_forbidden` 失败。只知道媒体 ID 不能获得访问权。
- 已经不存在的媒体（例如在媒体库里删掉了）不阻止分叉。子会话照常创建，保留原来的消息和数据，但不得到这个文件的引用。它在子会话里和在父会话里一样显示占位，并计入 `missingMediaCount`。

runtime 导出的处理：

- 快照用必需的 `runtimeExports` 固定了每个“生产者 + 名称”在拍摄时能看到的最新一版导出和它的值。空数组表示没有导出。
- 分叉、连续分叉和 checkpoint 传输都用这份记录，之后同一毫秒内的提交不会混进来。
- 自动快照的时间是全部 proposal 提交完成后实际拍摄的时间。

**错误**

<!-- prettier-ignore -->
| 状态码 | `code` | 什么时候 |
| --- | --- | --- |
| 400 | — | 缺少 `fromSnapshotId` |
| 403 | `media_reference_forbidden` | 用到的媒体没有授权给父会话 |
| 404 | `session_not_found` | 父会话不存在 |
| 404 | `not_found` | 快照不存在，或不属于这个会话 |
| 404 | `world_not_found` | 会话关联的世界已经不存在 |
| 409 | `cursor_missing` | `messagesCursor` 或聊天边界指向的消息已不在父会话里 |
| 409 | `dimension_provider_required` | 快照的维度数据属于某个社区插件，而子会话无法启用它 |
| 409 | `world_deleting` | 会话关联的世界正在删除 |
| 429 | `rate_limit_exceeded` | 超过分叉频率上限，带 `Retry-After` |
| 500 | `fork_media_reference_failed` | 写媒体引用失败 |
| 500 | `fork_failed` | 无法为子会话生成合法的 ID，不创建子会话 |
| 500 | — | 其他内部写入失败 |
| 503 | `session_busy` | PostgreSQL 部署下等会话锁超时 |

其他规则：

- **频率上限**：同一个父会话、同一个客户端地址，每分钟最多 10 次分叉请求。计数发生在校验请求体之前，所有部署层级相同。
- **要么全成，要么全不成**：分叉在父会话的执行锁内读取来源数据，在一个事务里写入。中途任何一步失败都会回滚，不会留下半成品的子会话。
- **世界检查**：提交前检查关联的世界仍然存在而且没在删除。没有关联世界的会话照样可以分叉。

### 回合分支

会话内的回合分支树（`turn_nodes`）提供以下端点，使用统一的会话访问守卫；变更端点在会话锁内重新校验会话所有者、化身和删除状态。切换与删除检查待审批项和后台作业，不持锁等待它们完成。实际运行新回合前仍需等待要求结算的工作，再在会话锁内执行。

#### `GET /api/sessions/:id/branches`

返回会话的分支拓扑摘要（`SessionBranchSummary`）：`activeNodeId`、`branchEpoch` 和按 `(createdAt, id)` 排序的 `nodes[]`（每项包含 `id`、`parentNodeId`、`activeChildId`、`turnId`、`logicalTurn`、`seq`、`checkpointKind`、`createdAt`、`childCount`，以及可选的 `label` 和 `inputSummary`）。

#### `GET /api/sessions/:id/branches/view`

在同一会话锁内返回分支摘要及 `view`。`view.session.branchEpoch` 与摘要的 `branchEpoch` 一致。其他操作占用会话锁时，服务端可返回 `409 session_busy`；稍后重试，不要用两次独立读取拼接视图。

#### `POST /api/sessions/:id/branches/switch`

请求体为 `{ "nodeId": string, "discardUnsettled"?: boolean }`。成功时返回更新后的 `SessionBranchSummary` 和 `view`。切换到另一个节点时，`branchEpoch` 加一。若仍有后台作业或待审批项，返回 `409 branch_unsettled_work`。传入 `discardUnsettled: true` 会取消这些作业并清除待审批项，然后切换。

#### `PATCH /api/sessions/:id/branches/nodes/:nodeId`

请求体：`{ "label": string | null }`（最多 256 字符；传 `null` 清除标签）。更新非根节点的标签并返回该节点的 `TurnNodeSummary`。根节点返回 `400 cannot_rename_root_node`，不存在或不属于当前会话返回 `404 not_found`。

#### `DELETE /api/sessions/:id/branches/nodes/:nodeId`

请求体可省略，也可以传 `{ "cascade"?: boolean, "expectedDeletedNodeIds"?: string[], "discardUnsettled"?: boolean }`。叶节点可直接删除。删除有后代的节点必须同时传 `cascade: true` 和 `expectedDeletedNodeIds`。后者应列出玩家确认时看到的目标及其全部后代，每个 ID 只列一次，顺序不限。缺少确认，或确认后子树成员发生变化，均返回 `409 branch_has_descendants`，`details.descendantCount` 是不含目标本身的后代数；树和作业均不变。`cascade` 只确认删除范围，不替代 `discardUnsettled`。服务端在一个事务里删除子树，返回 `{ ok: true, deletedNodeIds, activeNodeId, branchEpoch, switched, nodes }`。删除非活跃子树时，如果父节点原先指向被删除的子树，会改为指向序号最小的剩余兄弟节点，若没有兄弟节点则清空该指针。

- 根节点返回 `400 cannot_delete_root_node`。
- 不存在或不属于当前会话返回 `404 not_found`。
- 目标子树包含当前 `activeNodeId` 时，依次选择前一个兄弟节点的活跃叶节点、后一个兄弟节点的活跃叶节点或父节点。响应还包含 `view`。未结算工作的处理规则与切换分支相同。

### 角色数据

> [!NOTE]
> 内置 Web UI 主要通过 `GET /api/sessions/:id/view` 拿角色视图。本节的端点是轻量的读取和管理接口。
>
> 插件里写角色请用工具：用 `sync-characters` 的 creates / updates 写入，用 `list-characters` / `get-character` 读取。

#### `GET /api/sessions/:id/characters`

返回会话里的所有角色。角色在游戏过程中被创建和修改。

**请求**

| 参数 | 位置 | 说明    |
| ---- | ---- | ------- |
| `id` | 路径 | 会话 ID |

**响应**

```json
{
  "items": [
    {
      "id": "char-001",
      "sessionId": "mistport-a1b2c3d4",
      "name": "艾尔文",
      "type": "player",
      "description": "一名孤儿出身的流浪剑客",
      "fields": { "class": "战士", "level": 3 },
      "version": 2,
      "createdAt": "2025-01-15T10:00:00.000Z",
      "updatedAt": "2025-01-15T10:10:00.000Z"
    }
  ]
}
```

角色有别名时，每一项还带 `aliases`。

#### `POST /api/sessions/:id/characters`

创建或更新一个角色：`id` 已存在就更新，不存在就创建。

这个管理端点在内部提交一条 `character.upsert` proposal，所以它和插件写角色走同一条提交流程，相关的 hook 照常运行。会话必须是 `active` 状态。

**请求**

| 参数 | 位置 | 说明    |
| ---- | ---- | ------- |
| `id` | 路径 | 会话 ID |

```json
{
  "id": "char-001",
  "name": "艾尔文",
  "type": "player",
  "description": "一名孤儿出身的流浪剑客",
  "fields": { "class": "战士", "level": 3 },
  "version": 2
}
```

| 字段          | 类型   | 必填 | 说明                                             |
| ------------- | ------ | ---- | ------------------------------------------------ |
| `id`          | string | 是   | 角色 ID，最多 160 字符                           |
| `name`        | string | 是   | 角色名称，最多 256 字符                          |
| `aliases`     | array  | 否   | 别名的完整列表（最多 32 个），写入时替换已有别名 |
| `type`        | string | 否   | 角色类型（如 `player`、`npc`），省略时为 `npc`   |
| `description` | string | 否   | 角色描述，最多 65536 字符                        |
| `fields`      | object | 否   | 自定义属性（JSON）                               |
| `version`     | number | 否   | 版本号，省略时为 `1`                             |
| `createdAt`   | string | 否   | 创建时间，省略时为当前时间                       |

关于别名：

- 别名与另一个角色的名字或别名相同时返回 `400`，见[别名与按名字解析](./world-model.md#别名与按名字解析)。
- 角色有别名时，`GET` 的每个角色、会话视图的 `characters[]` 和 `character.upserted` 事件都带 `aliases`。

**响应**

```json
{
  "id": "char-001",
  "sessionId": "mistport-a1b2c3d4",
  "name": "艾尔文",
  "type": "player",
  "description": "一名孤儿出身的流浪剑客",
  "fields": { "class": "战士", "level": 3 },
  "version": 2,
  "createdAt": "2025-01-15T10:00:00.000Z",
  "updatedAt": "2025-01-15T10:10:00.000Z"
}
```

**错误**

| 状态码 | `code`               | 什么时候                                                 |
| ------ | -------------------- | -------------------------------------------------------- |
| 400    | —                    | 请求体不合法，或角色 proposal 被拒绝（`error` 说明原因） |
| 409    | `session_not_active` | 会话不是 `active` 状态                                   |
| 500    | —                    | 意外的存储失败。原因写进日志，响应不带内部细节           |

会话的聚合状态视图也遵守同样的原则：必需的角色或插件数据查询失败时返回 `500`，不会返回一份看起来成功却不完整的视图。

### 事件系统

服务端内部用一条事件总线（EventBus）传递事件。本节有两个端点：一个用 SSE（Server-Sent Events）把事件实时推给客户端，一个从外部往总线里注入事件。

#### `GET /api/events/stream?sessionId=xxx`

订阅一个会话的实时事件流。这是一条 SSE 长连接，可以按 topic 过滤，断线后可以从上次的位置补发。

**请求**

| 参数          | 类型   | 必填 | 说明                                                      |
| ------------- | ------ | ---- | --------------------------------------------------------- |
| `sessionId`   | string | 是   | 会话 ID                                                   |
| `topics`      | string | 否   | 逗号分隔的 topic 过滤（如 `runtime,state`）。省略表示全部 |
| `lastEventId` | string | 否   | 补发这个 ID 之后的事件，用于断线重连                      |

重连也接受标准 `Last-Event-ID` 请求头；同时传入时，`lastEventId` 查询参数优先。游标格式和重置行为见 [订阅流协议](./protocol.md)。

```bash
curl -N "http://localhost:3001/api/events/stream?sessionId=<sessionId>"
```

**响应**

响应头 `X-Covel-Subscription-Id` 是服务端生成的随机诊断标识，对获准的跨源请求可读；同值在 `system.connected.connectionId` 中返回。它没有授权能力，不代替 session token。用它关联两端的[订阅关闭日志](./protocol.md)，不要据此决定是否重连。

连接成功后收到的第一条消息：

```
event: system.connected
data: {"sessionId":"mistport-a1b2c3d4","connectionId":"6d3fc2bd-9d96-4f77-9347-28cc2993f67e","topics":"all","cursor":"...","timestamp":"2025-01-15T10:00:00.000Z"}
```

之后是事件。`event:` 一行就是事件类型（`CovelEventType`）本身，服务端不做任何改写。完整清单见 [protocol.md](./protocol.md)。

```
event: execution.completed
data: {"runtimeCount":4,"resultCount":4,"durationMs":2500}
id: example-epoch:1

event: event.emitted
data: {"topic":"quest.completed","data":{"name":"First steps"}}
id: example-epoch:2
```

使用说明：

- 用 `curl -N`（关闭缓冲）才能看到实时输出。
- 连接一直保持，直到客户端断开。
- 服务端每 30 秒发一次心跳（`system.heartbeat`）。
- 只会收到 `sessionId` 匹配的事件。

**错误**

| 状态码 | `code`                             | 什么时候                                           |
| ------ | ---------------------------------- | -------------------------------------------------- |
| 400    | —                                  | 缺少 `sessionId`（`sessionId required`）           |
| 400    | —                                  | `topics` 里有未知的 topic（`Invalid topics: ...`） |
| 404    | —                                  | 会话不存在                                         |
| 429    | `connection_limit_exceeded`        | 这个会话的并发连接太多                             |
| 429    | `global_connection_limit_exceeded` | 整个服务的事件流连接太多                           |

```json
{
  "error": "sessionId required"
}
```

这个端点还按客户端地址限制请求频率（`RATE_LIMIT_RPM`，默认每分钟 60 次）。

#### `POST /api/events/emit`

从外部往一个会话的事件流里推送一个事件。订阅这个会话的客户端（浏览器、调试页）会收到它，可以用来模拟游戏事件。它不会触发 runtime。

> [!IMPORTANT]
> 这是调试用的端点。`NODE_ENV=production` 时，只有设置了 `ENABLE_DEBUG_PAGE` 才可用，否则返回 `403`。

**请求**

```json
{
  "topic": "combat.start",
  "payload": { "enemyId": "goblin-01", "terrain": "forest" },
  "sessionId": "mistport-a1b2c3d4"
}
```

| 字段        | 类型   | 必填 | 说明                 |
| ----------- | ------ | ---- | -------------------- |
| `topic`     | string | 是   | 事件主题             |
| `payload`   | object | 否   | 事件负载，必须是对象 |
| `sessionId` | string | 是   | 目标会话 ID          |

**响应**

```json
{
  "ok": true,
  "id": "evt-a1b2c3d4"
}
```

**错误**

| 状态码 | `code`               | 什么时候                                                            |
| ------ | -------------------- | ------------------------------------------------------------------- |
| 400    | —                    | 缺少 `topic` 或 `sessionId`，或 `payload` 不是对象                  |
| 403    | —                    | 生产环境没有开启调试（`Event injection is disabled in production`） |
| 404    | `session_not_found`  | 会话不存在                                                          |
| 409    | `session_not_active` | 会话不是 `active` 状态                                              |

### Actions（SSE 桥接）

#### `POST /api/actions`

provider 运行期间，流只报告 runtime/step/tool 进度。每次执行提交后才发布完整的 `narrative.completed`，准备阶段与接力开场也遵守这个边界。拒绝、回滚和取消不发布故事草稿。重连后读取已保存消息，不能把诊断事件当作已提交消息。

玩家的每一个游戏动作都从这里进来：说话、行动、执行命令、回答交互、开局、重试。服务端把动作变成一次回合执行，用 SSE 把结果一段一段地返回。内置前端主要用的就是这个端点。

**请求**

```json
{
  "requestId": "req-001",
  "type": "submit_actions",
  "sessionId": "mistport-a1b2c3d4",
  "payload": {
    "actions": [{ "kind": "say", "text": "我拔出剑，准备迎战" }]
  }
}
```

顶层字段：

| 字段        | 类型   | 必填 | 说明                                |
| ----------- | ------ | ---- | ----------------------------------- |
| `requestId` | string | 是   | 请求关联 ID，会原样出现在每个事件里 |
| `type`      | string | 是   | 动作类型，见下                      |
| `sessionId` | string | 是   | 会话 ID                             |
| `model`     | string | 否   | 这次请求的模型覆盖                  |
| `payload`   | object | 是   | 与 `type` 对应的内容                |
| `expectedBranchEpoch` | number | 否 | 页面显示的路线版本；必须是非负安全整数，过期请求以 `branch_changed` 拒绝 |

校验规则：

- 顶层只接受上表中的字段。每种动作的 `payload` 也拒绝没有声明的字段。
- 支持的 `type` 共五种：`submit_actions`、`start_session`、`retry_turn`、`retry_runtime`、`retry_failed_runtimes`。没列出的 `type` 一律返回 `400`，包括已经删除的 `send_message`、`execute_command` 和 `submit_interaction`。
- 五种请求都必须带与 `type` 对应的 `payload`，即使它是空对象。
- 请求不能带 `locale`。回合一律使用会话创建时确定的内容语言（`session.locale`），带 `locale` 的请求会被拒绝。
- `requestId`、`sessionId` 和 runtime / 回合 ID 必须是长度有限的安全标识符。
- 不合法的请求在创建回合或写入消息之前就返回 `400`。

各 `type` 的 `payload`：

| `payload` 字段     | 适用 `type`             | 必填 | 说明                                                 |
| ------------------ | ----------------------- | ---- | ---------------------------------------------------- |
| `actions`          | `submit_actions`        | 是   | 1–8 个行动，见 [`submit_actions`](#submit_actions)   |
| `inputMessageId`   | `submit_actions`        | 否   | 浏览器先保存的玩家输入的 ID，见[协议](./protocol.md) |
| `branchFromNodeId` | `submit_actions`        | 否   | 从该历史节点提交新一轮行动                           |
| `beforeNodeId` | `submit_actions` | 否 | 被改写的回合；须同时传入其直接父节点 `branchFromNodeId`，从原回合开始前的状态执行 |
| `discardUnsettled` | `submit_actions`        | 否   | 切换到历史节点时取消后台作业并清除待审批项           |
| `loreOverride`     | `start_session`         | 否   | 覆盖世界背景的文本，最多 500000 字符                 |
| —                  | `retry_turn`            | —    | `payload` 为空对象                                   |
| `runtimeId`        | `retry_runtime`         | 是   | 只重跑这一个 runtime                                 |
| `retryFromTurnId`  | `retry_runtime`         | 否   | 指明要修复的是哪个回合里的失败                       |
| `runtimeIds`       | `retry_failed_runtimes` | 是   | 1–20 个不重复的、已启用的 runtime ID                 |
| `retryFromTurnId`  | `retry_failed_runtimes` | 是   | 这些 runtime 失败时所在的、已提交的原回合            |

> [!NOTE]
> 玩家输入只走 `submit_actions`：发言是 `say`，斜杠命令是 `command`，回答交互是带 `interaction` 的行动。插件里要发事件，请用内置的 `emit-event` 工具。

各类型的补充说明：

- **`start_session` 的 `loreOverride`**：服务端把它保存在会话里。setup、开场接力和之后回合的 `world.lore` 都优先用它。空字符串表示明确清空；省略则保留会话里已经保存的值。Web 的开局准备页在创建会话时就传入背景，“开始冒险”不再发送世界草稿。
- **`retry_turn`**：开始一个新的主循环回合，使用当前已提交的上下文。提交成功后玩家回合数加一。它不会恢复或重新生成历史回合。
  - 带 `recoverFromTurnId` 重试一个回答过交互的玩家回合时，服务端从那个回合在 `turn.started` 里记下的行动（`playerInput`）重新运行，回答不会再次提交。
  - 其他情况下回合不带玩家输入。
- **`retry_runtime`**：按手动触发的方式只重跑指定的 runtime，不推进玩家回合数。
  - 带 `retryFromTurnId` 时：这个回合必须是当前故事里已提交的原回合，而且目标 runtime 现在仍然是失败的。回合不存在时直接拒绝，不会改用别的回合。
  - 不带时：按普通的手动调用处理，使用最近一个已提交的玩家回合的结果（如果有）。
- **`retry_failed_runtimes`**：服务端把 `runtimeIds` 排序，在同一次执行里按阶段和依赖顺序重跑。
  - 在会话锁内核对：所选目标必须全部仍然失败。已提交的 `retry_runtime` / `retry_failed_runtimes` 恢复结果算在内；带 `retryFromTurnId` 的插件 RPC 和作业不算。
  - 原回合之后已经有已提交的玩家回合或开场接力回合时，拒绝这个旧回合。

##### 批量恢复的边界

`retry_failed_runtimes` 是一次动作、一次会话锁、一次事务提交。它：

- 不追加玩家输入，不推进玩家回合数，不触发开场接力。
- 只把原回合和相关已提交重试里**成功的、非目标**的结果当作上下文。这些结果不会重复提交，也不会重发事件。
- 在目标之间保持正常的输入校验、依赖顺序和相互独立任务的并行。
- 因为依赖失败而被跳过（skipped）的任务，不会被标成“已修复”。
- 普通目标保持在前台执行；已有呈现作业按下文的受限来源恢复。批量恢复和带明确来源回合的单任务恢复，都不会通过事件订阅、递归调用或后台分发扩大范围。
- 事件触发的目标各自拿回来源回合实际投递给它的那条事件（`ctx.triggerEvent`，激活来源 `event`），依据是目标在原来源回合里那条结果保存的 `trigger`，之后的尝试不改变它；生产者没有成功提交、找不到，或结果没有 `trigger` 时不给事件。规则见[回合管线](../internals/flow.md)。
- 只有来源结果为 `failed` 的目标可以调用写服务；目标在原回合或已提交的恢复里成功过，就不再算失败，之后的失败也不会让它重新可重试，其他位置仍得到 `unavailable`，见[哪里不能调用写服务](./plugin-extensions.md#哪里不能调用写服务)。

带来源回合的单任务重试同样核对来源和最新的失败状态。不带来源的普通手动调用和插件 RPC 调用，保留原有的事件链、递归和分发行为。

呈现选择器的限定恢复由宿主提供已提交的公开来源，不能由请求携带快照。已有付费呈现作业的恢复保留 detached 执行和剩余额度；具体边界见[呈现 runtime](./plugins.md#presentation-runtimes)。

##### 重试的事件与状态

- 重试产生的 trace 和 SSE 事件的 payload 带 `sourceTurnId`（原回合）和 `runtimeIds`（本次范围）。信封里的 `turnId` 是这次新尝试的 ID。
- 原回合的审计记录不会被修改。
- 只有这次尝试**已提交**，才能把成功的任务算作已恢复。已提交的标志是 `turn.completed` / `execution.completed` 带 `committed: true`，或者有已提交的结果。
- 回滚或中断之后，不能只凭一条 `runtime.completed` 就认为已经恢复。
- 刷新接口只能查看状态，不能重新生成。

服务端确认来源回合已提交后，事件的范围信息里还带两个字段：

| 字段                     | 说明                                    |
| ------------------------ | --------------------------------------- |
| `sourceCommitted`        | 固定为 `true`，证明来源回合已提交       |
| `sourceFailedRuntimeIds` | 来源回合里目前仍然失败的全部 runtime ID |

`sourceFailedRuntimeIds` 的规则：

- 它是完整列表：包括已经停用的 runtime，也不受“一次最多选 20 个”的限制。
- 执行中的事件带的是开始前的失败全集。
- 成功提交后的终态事件里，去掉本次成功的任务，保留失败的和因依赖被跳过的。
- 回滚或中断时保持原样。
- 列表为空时也会显式传一个空数组。

客户端的用法：

- 用最新的列表替换旧的。同一次尝试里，已提交的终态优先于执行中的事件。
- 这样即使原回合的日志或较早的任务事件已经被 trace 窗口裁掉，客户端仍然知道来源回合已提交，以及还剩哪些失败。
- 列表里没有某个 ID，只说明它不在失败集合里了。不能据此显示一个并不存在的成功步骤。

##### 社区插件授权

会话里的非声明式社区插件还没有得到授权时，服务端在开始 SSE 和写入回合**之前**返回 HTTP `202` 和一段 JSON：

```json
{ "status": "approval-required", "approvalId": "...", "pending": { ... } }
```

- 客户端通过审批接口给当前会话授权，然后用**同一个 `requestId`** 重发原请求。
- 可能要连续问几次：先是 `covel:plugin-server-code`，再是每个 `runtime:<name>`。
- 普通动作检查的范围：已选插件里参与自动执行的 runtime，以及子 agent 提供方（`schedule.subagentOnly`，任何执行都可能调用它们），都按契约依赖解析后的结果。明确的重试只检查选定的目标和子 agent 提供方。
- 手动 runtime 的普通调用仍然走插件 RPC 的授权：先问目标自己的授权，再问会话里子 agent 提供方的授权。
- 审批被拒绝时不会执行回合。
- `demo` / `commercial` 部署层级还要求运维 token。执行时真正加载代码之前，还会再检查一次授权。
- Web 客户端支持连续审批，并拒绝重复的或属于其他会话的审批响应。

##### `start_session` 的前置条件

会话必须已经有非空的 `activePlugins`，否则返回 `400`（`Session has no active plugins. …`）。

- 插件集合由创建会话时的 `plugins` 数组决定。`start_session` 只负责启用这份已保存的集合。
- 空集合不会变成“启用全部已加载的插件”。那样会把玩家从没选过的社区插件和互相冲突的叙事引擎一起拉进会话，并一直留到会话结束。
- Web 的开局准备页先读 `GET /api/worlds/:id/plugin-plan` 得到服务端算好的默认集合，再把玩家的最终选择传给创建接口。
- `plugin-plan.defaultPluginIds` 是初始包展开与世界独立请求。开局准备页再经解析器处理依赖、授权、冲突与玩家排除，不会锁定已被替换的 core。
- 创建会话的接口不再读世界的插件策略。它处理 core 默认、插件依赖、服务端读取的世界契约与冲突。

##### `submit_actions`

玩家一次提交的是一组**行动**。单人游戏通常只有一个：

```json
{ "kind": "say", "text": "我拔出剑，准备迎战" }
```

每个行动的字段：

| 字段          | 类型   | 必填   | 说明                                                                      |
| ------------- | ------ | ------ | ------------------------------------------------------------------------- |
| `kind`        | string | 是     | 基础类型，或插件类型 `<pluginId>/<name>`，见[行动类型目录](#行动类型目录) |
| `seatId`      | string | 否     | 从哪个座位提交。省略时是主座位（第一个由人控制的玩家座位）                |
| `actorId`     | string | 否     | 以哪个角色的身份。省略时是座位的当前角色；不以角色进行的类型不能带        |
| `text`        | string | 视类型 | 玩家写的内容                                                              |
| `fields`      | object | 否     | 插件类型的结构化字段，或交互的回答                                        |
| `interaction` | object | 否     | 回答哪个交互，见[玩家交互](#玩家交互)                                     |

- 客户端不能发 `source`：服务端一律设为 `player`。
- 一次最多 8 个行动，文字总长不超过 100 000 个字符。交互回答填出的文字也算在内：服务端在锁内填好回答后再查一次总长，超过时以 `invalid_action` 拒绝，什么都不保存。

基础类型：

<!-- prettier-ignore -->
| `kind` | 含义 | 文字 | 以角色进行 |
| --- | --- | --- | --- |
| `say` | 以角色身份说话 | 必须有 | 是 |
| `act` | 以角色身份行动 | 必须有 | 是 |
| `narrate` | 直接写一段旁白 | 必须有 | 否 |
| `direct` | 给叙述者的导演指示 | 必须有 | 否 |
| `advance` | 不带文字，只让故事往前走 | 不能有 | 否 |
| `command` | 斜杠命令，文字以 `/` 开头 | 必须有 | 否 |

哪种身份能提交哪些基础类型见[座位](./world-model.md#座位)。

**校验顺序。** 服务端按下面的顺序检查每个行动。第一个失败就拒绝整次提交，什么都不保存：不写消息、不写交互记录、不开始回合。流开始之前的失败是 JSON 响应；排队等锁期间会话变了，同样的检查在锁内再做一次，失败时是 `error.occurred`，`code` 相同。

<!-- prettier-ignore -->
| 顺序 | 检查 | 状态码 | `code` |
| --- | --- | --- | --- |
| 1 | 请求体符合 schema | 400 | `invalid_action_request` |
| 2 | 座位存在（省略 `seatId` 时会话要有主座位） | 404 | `seat_not_found` |
| 3 | 座位由人控制 | 409 | `seat_not_human` |
| 4 | 这局的目录里有这个类型 | 409 | `unknown_action_kind` |
| 5 | 座位身份能提交这个类型 | 409 | `action_kind_not_allowed` |
| 6 | `actorId` 绑定在这个座位上；不以角色进行的类型不能带 | 409 | `actor_not_bound` |
| 7 | 文字规则；回答交互时类型是交互声明的类型、不带文字；所有回答属于同一个回合 | 400 | `invalid_action` |
| 8 | `fields` 符合插件类型的 schema；基础类型不接受 `fields`（回答交互除外） | 400 | `invalid_action_fields` |

之后，回答交互的行动交给交互提交流程，它的错误码见[玩家交互](#玩家交互)。交互提交补好默认值、转换好数字之后，如果交互声明的是带 schema 的插件类型，存下来的回答还要符合这个 schema（表单不必重复插件类型的限制），否则以 `invalid_action_fields` 拒绝，什么都不保存。这一步在会话锁内进行，失败时是带这个 `code` 的 `error.occurred`。

##### 玩家消息怎么渲染

回合的 `TurnInput.playerMessage` 是内核从行动渲染出的文字，叙述者和读 `ctx.playerMessage` 的插件都读它：

- **单人输入原样保留。** 所有行动来自同一个玩家座位，座位最多绑定一个角色，行动以当前角色（或不以角色）进行，并且都是不带 `fields` 的 `say`、`command`，或以 `say` / `act` 回答的交互时，渲染结果就是各行动的文字，用换行连起来。单人游戏的提示词因此和以前一字不差。
- 以插件类型回答的交互不走这条路：它写成下面带类型名的格式，模型才知道这是哪种行动。
- **其他情况标出角色和类型。** 每个行动写成 `【<角色名>·<类型名>】<文字>`（英文会话是 `[<角色名> · <类型名>] <文字>`）；不以角色进行时是 `【<类型名>】<文字>`。例如第二个角色说话是 `【Scout·说】等等我。`，主持人写旁白是 `【旁白】雨下起来了。`。
- 基础类型的名称在框架提示词文件 [`prompts/server/action-labels.md`](../../prompts/server/action-labels.md) 里，按会话语言选；插件类型用它的 `display.label`。
- 插件类型总会渲染，没有文字也一样：类型名说明玩家做了什么，`fields` 以 JSON 跟在文字后面。例如 `【Hero·让过】`、`【Hero·施法】{"spell":"light"}`。
- 只写角色名，从不写 ID。基础类型和交互回答没有文字时（`advance`、不回显的交互回答）不渲染，所以只有 `advance` 的提交不追加玩家消息。

**保存。** 玩家消息和回合一起提交：

- prompt 历史（`turn_messages`）保存渲染后的文字，所以之后的回合看到谁做了什么。
- 聊天消息的 `content` 保存原文（各行动的文字用换行连起来；没有任何文字时，例如只有一个不带文字的插件类型，保存渲染后的文字），`metadata.actions` 保存解析后的行动（某个行动的 `fields` 超过 4 KB 时省略它）。消息 API 把它作为 `actions` 返回，见[消息历史](#消息历史-1)。

**重试。** 回合失败时，`execution.retry` 给出的是带着解析后行动（填好了 `seatId` 和 `actorId`）的 `submit_actions`；回答过交互的回合给出的是 `retry_turn`（见上）。

##### 开场接力（opening continuation）

玩家提交完开局表单后，不用再手动发一条消息，开场叙事会自动出现。

- **什么时候发生**：一次玩家动作（`submit_actions` / `start_session`）完成了**最后一个** setup runtime。setup 执行单独提交，`phase` 切换到 `playing`。从记下的回答重跑这类回合的 `retry_turn` 也一样（例如服务端在保存最后一个开局回答后停止，之后恢复）。
- **发生什么**：同一个请求在同一条 SSE 流上自动接着跑一个主循环回合。这个回合有全新的 `turnId` 和独立的事务，读取刚刚提交的 setup 状态，让叙事 runtime 写出开场。
- **计数**：接力回合以 `origin: continuation` 执行，不增加 `completedPlayerTurns`。
- **事件**：整条流仍然只发**一个** `execution.completed`，用的是接力回合的数据。
- **不接力的情况**：
  - 动作是 `retry_runtime` / `retry_failed_runtimes`，或者不重跑玩家回答的 `retry_turn`（例如恢复开场接力本身）；
  - 执行被中止（`abortReason`）；
  - 提交失败；
  - setup 还有没完成的项（后面还有开局交互）。
- **接力开始前玩家点了停止**：setup 回合照常保存，开场不再开始。`execution.completed` 带接力回合的 `turnId`、`committed: false` 和 `abortReason: "aborted-by-player"`。这个没开始的接力回合会记下来：执行状态（`GET /api/sessions/:id/execution`）显示 `state: "failed"`、`origin: "continuation"`，`retry` 是 `retry_turn`。用它恢复（带 `recoverFromTurnId`）时，开场照常以接力回合运行，不增加玩家回合数。
- **回合保存之后的收尾**：宣布后台作业、写 `turn.completed` 调试记录这些步骤失败时只记日志。流仍然以 `execution.completed` 结束，开场接力照常进行。

##### 流里的拒绝

SSE 流已经打开之后，动作仍可能在开始前被拒绝。这时流里只有一个 `error.occurred`，带 `message` 和 `code`，什么都没有保存，生产环境也给出原文。会话守卫的拒绝（比如 `session_not_active`、`approval_required`）保留它们在 JSON 接口里的 code。另外几种：

| `code`                       | 含义                                                       |
| ---------------------------- | ---------------------------------------------------------- |
| `input_already_committed`    | 这条输入（`inputMessageId`）已经随一个回合保存过，不要重发 |
| `retry_source_not_found`     | `retryFromTurnId` 指的回合不在这个会话里                   |
| `retry_source_not_committed` | 来源回合没有提交，先恢复原来的动作                         |
| `retry_source_not_original`  | 指的是一次重试，不是原回合                                 |
| `retry_source_stale`         | 来源回合之后故事已经往前走了                               |
| `retry_target_not_active`    | 重试目标在会话里已经停用                                   |
| `retry_target_not_failed`    | 重试目标已经不再是失败状态                                 |
| `recovery_unavailable`       | `recoverFromTurnId` 指的回合已经不能恢复                   |

`retry_*` 和 `recovery_unavailable` 都说明客户端看到的任务状态过时了：先刷新，再决定是否重试。

##### 请求头（可选）

| Header                   | 说明                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `X-Provider-Keys`        | base64(JSON) 的模型服务商密钥。不入库，每次请求都要带                 |
| `X-Model-Relay`          | 共享形态上这个浏览器的中继通道号，见[本地模型中继](#本地模型中继-1)   |
| `X-Plugin-User-Settings` | base64(JSON) 的玩家插件设置 `{ [pluginId]: { [settingKey]: value } }` |

`X-Plugin-User-Settings` 的处理：

- 只发玩家明确改过的值。
- 服务端把它与世界的默认设置（`WorldRecord.metadata.pluginSettings`）合并，玩家的值优先。
- 仍然缺的 key 用插件 manifest 里的默认值补齐。
- 结果进入这次回合，所以玩家在设置里改的插件配置对主回合循环生效。

##### 响应

响应是一条 SSE 事件流。它用**只有 `data:` 的帧**（没有 `event:` 一行），每条 `data:` 是一个 `SseEnvelope` 对象（不是 `ProtocolEvent`）：

```ts
interface SseEnvelope {
  type: string; // 事件子类型，参见下方「SSE 协议」
  requestId: string; // 请求关联 ID（来自请求体）
  traceId: string; // 本回合的 trace ID
  sessionId: string;
  turnId?: string; // 开场接力时同一条流会先后出现两个 turnId（setup 回合 + 接力回合）
  flowId: string; // 等于 traceId
  seq: number; // 该流内自增
  timestamp: string;
  payload: Record<string, unknown>;
}
```

> [!IMPORTANT]
> 客户端要用 `fetch()` + `ReadableStream` 解析这条流（参考 `apps/web/src/services/api/actions.ts` 的 `sendAction`）。不能用 `EventSource.addEventListener('<type>', …)`，因为帧里没有事件名。带事件名的是 `/api/events/stream`。

### AI 生成

#### `POST /api/ai/ping`

用一次最小的请求测试某个模型能不能用，返回实际用到的服务商、模型和延迟。使用插件供应商源时，失败响应只说明错误类别和可用的 HTTP 状态码，不回传上游或插件的错误文本。

**请求**

请求体只能选一种目标：

| 请求体                              | 测试什么                                            |
| ----------------------------------- | --------------------------------------------------- |
| `{ "presetId": "server-preset" }`   | 服务端的一个模型预设                                |
| `{ "modelRef": "local-model-ref" }` | 本地引用，须在 `X-Slot-Config.customPresets` 里声明 |
| `{ "slot": "story" }`               | 某个用途（slot）当前解析出的模型                    |
| `{}`                                | 默认用途                                            |

规则：

- 用途的覆盖放在 `X-Slot-Config.slotBindings` 里，保留 `modelRef` / `presetId` 类型。
- 明确指定的模型不存在时返回 `ok: false`，不会改测别的模型。模型 ID 里的 `slot-` 没有别名含义。
- 没指定目标时测试默认用途。用途没有配置时，允许服务端回退。
- 解析完成后只测选中的那一个模型。即使配置了备用模型，选中的模型失败也返回 `ok: false`，不会拿备用模型的成功来代替。
- 测试用途时保留这个 slot 自己的参数和能力覆盖。slot 名与别的预设 ID 同名时，仍然调用这个用途解析出的模型。
- 模型目录接口不公开其他请求临时注册的模型配置，连接测试也不会从这些配置里暗中挑选目标。

测试方式：

- 文本模型：发一次流式请求，测首字延迟（`ttfbMs`）。
- 评估模型：发一次评估请求，没有 `ttfbMs`。
- embedding 模型：发一次向量请求，没有 `ttfbMs`。
- 每次测试只发一个 HTTP 请求，不做传输层重试。测试的等待上限为 60 秒，连接错误或服务商拒绝时可以提前返回。

**响应**

```json
{
  "ok": true,
  "latencyMs": 250,
  "ttfbMs": 180,
  "text": "Example preset (example-provider/example-model)",
  "testedTarget": {
    "presetId": "server-preset",
    "provider": "example-provider",
    "model": "example-model",
    "resolvedVia": "direct"
  }
}
```

文本模型的 `text` 是本次测试的预设名和服务商／模型标识，不是模型的回复。流式请求在取得首字延迟和足够的响应文本后提前结束。

`resolvedVia` 的取值是 `direct`、`slot`、`tag-fallback` 或 `any`。

失败时除了 `error` 还返回 `errorKind`，取值见[连接测试与失败原因](./slots.md#连接测试与失败原因)：

```json
{
  "ok": false,
  "latencyMs": 12,
  "error": "connect ECONNREFUSED 127.0.0.1:11434",
  "errorKind": "unreachable",
  "testedTarget": { "presetId": "…", "provider": "ollama", "model": "…" }
}
```

**错误**

| 状态码 | `code`                      | 什么时候                                        |
| ------ | --------------------------- | ----------------------------------------------- |
| 400    | `invalid_llm_configuration` | 路由请求头（`X-Slot-Config`）不合法             |
| 400    | —                           | JSON 无效、有未知字段，或同时给了多个互斥的目标 |

请求体或路由校验失败时，不会向模型服务商发请求。

#### `POST /api/ai/models`

读取一个服务商端点提供的模型 ID 列表。设置页在添加服务商或模型时用它来让玩家勾选。

**请求**

```json
{
  "provider": "ollama",
  "baseUrl": "http://localhost:11434/v1",
  "protocol": "openai-chat-v1"
}
```

| 字段       | 类型   | 必填 | 说明                                           |
| ---------- | ------ | ---- | ---------------------------------------------- |
| `provider` | string | 是   | 服务商 ID                                      |
| `baseUrl`  | string | 否   | 端点地址。省略时用内置服务商或已注册服务商的值 |
| `protocol` | string | 否   | 协议。省略时同上                               |
| `source`   | string | 否   | 可选插件供应商源 ID（`<pluginId>/<sourceId>`） |
| `account`  | string | 否   | 可选账号 ID，与 `source` 配合选择特定账号凭据  |

- 密钥取自 `X-Provider-Keys` 请求头；提供 `source` 时从对应 `provider.source@1` 插件在服务端解析短期凭据与授权端点，客户端不提交私钥（同样支持绑定了 `source` 的 `X-Slot-Config.customPresets` 在 `POST /api/ai/ping` 中测试连通性）。
- 目标按这一次请求处理。服务端环境里的密钥只发往该服务商的可信同源地址。
- 未知字段、未知协议返回 `400`。

**响应**

```json
{
  "ok": true,
  "models": ["codex/gpt-6-luna", "qwen3:8b"],
  "baseUrl": "http://localhost:11434/v1",
  "protocol": "openai-chat-v1"
}
```

- 读取失败时状态码仍然是 `200`：`{ "ok": false, "models": [], "error": "…", "errorKind": "auth" }`。
- 评估协议没有模型列表，返回 `errorKind: "config"`。
- 请求 15 秒超时，最多返回 2000 个 ID。

#### `GET /api/ai/protocols`

返回模型可以配置的全部协议。设置页的协议下拉框用它。

内置协议排在前面，后面是已加载的插件用 `covel.registerWires({ text })` 注册的文本协议，它们的 `id` 是 `<pluginId>/<wireId>`。

**响应**

```json
{
  "protocols": [
    { "id": "openai-chat-v1", "label": "OpenAI Chat", "output": "text" },
    { "id": "acme/converse", "label": "Acme Converse", "output": "text" }
  ]
}
```

#### `POST /api/ai/generate-world`

让模型生成一个世界包。模型根据一段概念和可选的创作简报，决定 `id`、`name`、`tags`、`dimensions` 和 `lore`，还可以同时写出主要角色、资料库、世界规则、题材记忆和开局配置。

响应是 SSE：先是进度，最后是生成好的世界。客户端用 `fetch()` + `ReadableStream` 解析 `data: {...}\n\n` 帧。

**请求**

```json
{
  "concept": "一个被永恒暴风雪笼罩的冰封大陆",
  "locale": "zh-CN",
  "model": "story",
  "saveTarget": "server-file",
  "idleTimeoutMs": 300000,
  "brief": {
    "pack": "traditional-story",
    "content": ["characters", "lorebook", "rules", "opening-kit"],
    "contracts": ["memory.blocks@1"],
    "additionalInstructions": "让三个主要角色共同隐瞒一次失败的远征。"
  }
}
```

| 字段            | 类型   | 必填 | 说明                                                                                     |
| --------------- | ------ | ---- | ---------------------------------------------------------------------------------------- |
| `concept`       | string | 是   | 世界概念描述（最多 4000 字符），使用 `concept` 键                                        |
| `locale`        | string | 否   | 语言区域，默认 `zh-CN`                                                                   |
| `model`         | string | 否   | 模型分工（slot）或预设 ID；默认 `story`，按[模型选择规则](./slots.md#实际选择优先级)解析 |
| `saveTarget`    | string | 否   | 保存目标，默认 `server-file`。可选值见下表                                               |
| `brief`         | object | 否   | 结构化的创作简报。省略时只做基础生成                                                     |
| `idleTimeoutMs` | number | 否   | 等模型下一段输出的最长时间（毫秒）。整数，1000–1800000，默认 120000                      |

`idleTimeoutMs` 超出范围返回 `400`。应用自己的设置项从 15 秒起；接口允许低到 1 秒，方便测试超时路径。

`brief` 的字段：

| 字段                     | 类型     | 说明                                                                                                                                                                                                                                                                  |
| ------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pack`                   | string   | 世界为哪个玩法包而做：服务端玩法包目录（`packs/builtin.yaml`）里的 ID，可选值见 [`GET /api/framework/authoring`](#get-apiframeworkauthoring) 的 `packs`。它以 `pack:<id>` 引用写进世界的 `plugins`；玩法包写了 `defaultViewMode` 时，世界也带上它。不写就不指定玩法包 |
| `content`                | string[] | 内核内容：可选 `characters`、`lorebook`、`rules`、`opening-kit`                                                                                                                                                                                                       |
| `contracts`              | string[] | 插件内容，写数据契约 ID                                                                                                                                                                                                                                               |
| `additionalInstructions` | string   | 对世界包的补充要求（最多 2000 字符），如角色关系、禁忌、节奏或要避开的内容                                                                                                                                                                                            |

`pack` 不在目录里返回 `400`。`contracts` 的可选值来自 `GET /api/framework/authoring` 里带 `generate` 的契约，传其他值返回 `400`。准备失败的契约不会出现在可选列表里；生成和修订继续处理其余内容，`done.warnings` 说明略过了哪个插件、namespace 和契约。

`saveTarget` 的取值：

| `saveTarget`   | 保存位置                              | 持久性来源                     | 适用场景                                                       |
| -------------- | ------------------------------------- | ------------------------------ | -------------------------------------------------------------- |
| `server-file`  | 服务端 `COVEL_USER_WORLDS_DIR` 世界包 | 服务端文件系统                 | Electron、本机开发、可信私有服务                               |
| `server-store` | 服务端 `DataStore.upsertWorld()`      | `STORE_BACKEND=sqlite` 或 `pg` | 自部署 Web 服务希望复用服务端数据库，并避免长期保留世界包文件  |
| `return-only`  | SSE 响应体                            | 调用方自行保存                 | 浏览器本地 IndexedDB、预览生成结果、公开服务避免写服务端持久层 |

- `server-file` 的目录依次取 `COVEL_USER_WORLDS_DIR`、`$COVEL_HOME/worlds`、`~/.covel/worlds`，与世界包安装入口一致。`COVEL_WORLDS_DIR` 只用于内置世界包。
- `server-store` 和 `return-only` 用生成器校验后的结构化结果组装记录，不写世界包文件。
- 这两个模式保存的 `WorldRecord.metadata`：
  - 去掉文件路径类的 `worldDataPath` 和 `worldData`；
  - 保留已归一化的 `metadata.dimensions`；
  - 用 `metadata.embeddedCharacters` 和 `metadata.embeddedLorebook` 携带校验过的角色、资料和规则文本。
- 创建会话时，文件世界优先读世界包里的数据源；没有世界包目录时用这份随记录携带的内容。这样保存在数据库或浏览器里的世界不会丢掉补充内容。

**谁可以调用**

- `demo` / `commercial` 部署层级：所有 AI 世界生成请求都要求运维 token。
- `self` 部署且生产环境实际使用 MemoryStore 时：`server-file`（包括省略 `saveTarget` 的默认值）和 `server-store` 在生成和写入之前要求运维 token。`return-only` 仍然公开，因为它不改服务端共享的世界。

##### 生成过程

新世界按**部分**逐个生成，每个部分是一次模型请求，顺序是：

1. 世界清单（`manifest`）
2. `WORLD.md`（`lore`）
3. 简报里要求的每一类补充内容（`characters`、`lorebook`、`rules`）
4. 每个插件数据契约（`contract:<契约 ID>`）

后面的部分会拿到前面已接受、已归一化的部分作为上下文。新定义的 ID 不能在同一命名空间里重复（资料库与规则共用命名空间）；引用已有角色、维度或契约记录时必须复用原 ID。角色契约的 `key` 是对角色的引用。

服务端把文本内容写成一个按约定路径布局的世界包：

- `WORLD.md`
- `data/dimensions.yaml`
- `characters/characters.json`
- `data/lorebook.yaml`
- 每个插件数据契约的文件，放在接收它的插件声明的路径上（如 `data/memory-blocks.json`）

文件都在约定路径上时，世界包不需要额外的数据源描述，详见 [World Data](./world-data.md)。

语言和角色：

- 新世界的 `defaultLocale` 固定为规范化后的请求 `locale`（缺省 `zh-CN`），世界只有这一个语言版本。各种保存目标和文件导出都一样。
- 角色部分按生成出来的清单里的角色 schema 校验整个集合：声明的类型、字段约束、`player` 只能有一个。校验失败按下面的重试和舍弃规则处理。

##### 校验与重试

生成提示词要求三个冒险入口分别以 `1. `、`2. `、`3. ` 开头，与正文校验要求的数字编号一致。每个部分一到达就做确定性的结构校验。没有隐藏段时，不合法的部分最多请求 3 次，已经通过的部分不会重写；含隐藏段的正文未通过结构校验时直接结束，避免整篇重写改变其分区。

`WORLD.md` 里明显混进了生成过程的痕迹（测试、提示词或模型输出等）时，服务端只对受影响的片段请求定向修复，由程序保留隐藏边界。没有隐藏段时，修复后仍不合法才重新请求 lore；已有隐藏段时，修复失败就结束本次生成，不退回整篇重写。源标记不合法也会失败。边界保障及修订限制见 [World Data](./world-data.md)。

- `manifest` 或 `lore` 三次都失败时，整个生成失败。
- 补充内容或契约数据三次都失败时，世界照常创建，只是没有这一部分，`done` 帧的 `warnings` 说明缺了什么；之后可以用 `revise-world` 补上。
- 校验完成前不会写入半成品。

##### 等待时间

模型请求按**无响应时间**限时，不按总时长：

- 模型每输出一段正文或推理，计时重新开始。所以输出慢但一直在输出的模型，可以写完很长的内容。
- 连续 `idleTimeoutMs` 没有任何输出才算超时。
- 不支持流式的适配器一次返回整个回答，这时无响应时间就等于整个请求的时长。
- 单次请求另有 30 分钟的总上限，只用来结束永不停止输出的模型。

无响应超时**不重试**。这个时间是玩家愿意等的上限，重试只会让玩家多等几倍才知道模型没有响应。

- `manifest` 或 `lore` 超时：生成立即失败。
- 补充部分超时：这一部分和它之后的部分都不再请求。世界用已经写好的部分创建，`warnings` 逐条列出缺少的部分。

所以模型不响应时，最多等一个 `idleTimeoutMs` 就有结论。

##### 响应帧

**响应 200:** SSE 帧。

```text
data: {"type":"progress","phase":"generating"}

data: {"type":"progress","phase":"generating","parts":[{"id":"manifest","state":"pending"},{"id":"lore","state":"pending"},{"id":"characters","state":"pending"}]}

data: {"type":"progress","phase":"generating","parts":[{"id":"manifest","state":"done","attempt":1,"chars":1840},{"id":"lore","state":"active","attempt":1,"chars":412},{"id":"characters","state":"pending"}]}

data: {"type":"progress","phase":"validating"}

data: {"type":"progress","phase":"saving"}

data: {"type":"done","world":{"id":"frost-continent","name":"冰封大陆","metadata":{"storage":{"scope":"server","backend":"file","durable":true}}}}
```

`phase: "generating"` 的 `progress` 帧带 `parts`：这次生成的全部部分和各自的进度。每一帧都是完整列表，客户端直接用最新一帧渲染。部分开始、收到新内容（最多每 400 毫秒一帧）、重试和结束时各发一帧。

| `parts[]` 字段 | 类型   | 说明                                                                                             |
| -------------- | ------ | ------------------------------------------------------------------------------------------------ |
| `id`           | string | `manifest`、`lore`、`characters`、`lorebook`、`rules`、`contract:<契约 ID>`；修订时是 `revision` |
| `title`        | string | 插件数据契约的名称；其他部分没有这个字段，由客户端命名                                           |
| `state`        | string | `pending`、`active`、`done` 或 `failed`                                                          |
| `attempt`      | number | 这个部分的第几次请求，从 1 开始                                                                  |
| `chars`        | number | 当前这次请求已经收到的正文字符数                                                                 |

`done` 帧里的 `world.metadata.storage` 标明世界实际保存在哪里：

```json
{
  "scope": "server",
  "backend": "pg",
  "durable": true
}
```

`done` 帧可以带 `warnings`（字符串数组），说明结果与创作简报的差距。这时世界本身是合法的，可以玩：

```text
data: {"type":"done","world":{...},"warnings":["generated 3 lorebook entries; the brief asks for 4","dropped dimension \"discoveries\": schema.properties.visited: Unrecognized key: \"boolean\""]}
```

- 某类内容数量低于目标（角色 3、资料库 4、规则 3、开局资源 2）时接受结果并给出 warning；被请求的内容一条都没有时才判为失败并重试。
- 无法通过校验的维度被单独丢弃并给出 warning，其余维度保留。
- 某个补充部分没能生成时给出 `<部分> could not be generated: <原因>`，世界里没有这一部分；模型停止响应后没有再请求的部分给出 `<部分> was not requested: the model stopped answering`。
- 没有 warning 时不带这个字段。

`done` 帧还带 `usage: { inputTokens, outputTokens, requests }`：

- 它是这次生成里每一次模型回答的 token 之和，包括重新请求的部分、被截断而没有采用的回答和 lore 修复。
- `requests` 是计入的回答数。
- 生成失败时，`error` 帧带同样的字段。
- 模型没有报告用量时不带这个字段。
- 服务端日志同时记录这三个数。`revise-world` 相同。

##### 错误

请求体不合法时，在开始流式响应之前返回 HTTP `400` 和标准错误信封。

**响应 400:** `{ "error": "concept (string) is required" }`、`{ "error": "saveTarget must be \"server-file\", \"server-store\", or \"return-only\"" }` 或 `{ "error": "idleTimeoutMs must be an integer from 1000 to 1800000" }`

生成开始之后的失败（模型、校验或写入）通过 HTTP `200` 的 SSE 帧返回：

```text
data: {"type":"error","message":"..."}
```

- 最后一次请求因为模型在 `idleTimeoutMs` 内没有任何输出而失败时，帧里带 `"code":"model_idle_timeout"`。客户端据此提示用户调大等待时间。
- 内容校验失败、模型没有输出或输出不完整，都会在帧里说明原因。
- 未知的模型请求异常只把详情写进服务端日志，帧里提示检查模型配置或日志。生产环境的其他未知异常返回 `Internal server error`。
- 修订冲突时保留“请重新加载”的提示。发布和恢复同时失败时，错误里保留完整的备份路径，供有权限的操作者恢复。

##### Web 前端如何选择保存目标

Web 前端每次生成前先等 `/api/health` 成功，再根据 `storage.data.frontendMode` 选择保存目标：

| `frontendMode` | `saveTarget`   | 之后                                   |
| -------------- | -------------- | -------------------------------------- |
| `local`        | `return-only`  | 客户端把世界存进用户的浏览器           |
| `remote`       | `server-store` | 服务端通过 `packages/store` 的后端保存 |
| 响应里没有     | `server-file`  | 服务端写世界包文件                     |

- `local` 模式下，客户端通过 `LocalDataService.saveGeneratedWorld()` 在世界锁内确认这个 ID 还没被占用，再保存，并把 `world.metadata.storage` 标为 `{ "scope": "browser", "backend": "indexeddb", "durable": true }`。
- 健康检查失败或还没完成时，不会发起模型调用。失败后保留创作简报，方便重试。等待期间取消，就不再发起生成。
- 浏览器里的生成结果与已有的本地世界同 ID 时（包括生成期间另一个窗口创建的世界），保存失败，原世界保留。要修改已有世界，必须走带请求基线的修订路径。

#### `POST /api/ai/revise-world`

按玩家的一句话修改一个**由生成器创建**的世界，比如“改成三个派系”“加一个对手”。

模型拿到世界当前的完整内容和这条要求，按 `generate-world` 的三段格式返回，但只写它改动的部分。服务端把它写的内容合并到当前世界上：

- 没改的段写 `UNCHANGED`，整段沿用；
- `WORLD_YAML` 里只写改动的字段，`dimensions` 按维度 ID 合并（写 `null` 表示删除这个维度）；
- `WORLD_PACKAGE_YAML` 里只写新增或改动的条目，按 `id` 合并进所在列表（`contractData` 按 `contract` + `key`）；删除角色、资料库或规则条目写 `{ id, remove: true }`；删除契约记录写 `{ contract, key, remove: true }`，也适用于通过 `characterField` 内嵌在角色上的契约；删除最后一条不会要求补回。

所以“加一个角色”不会改动其他角色，也不会丢掉模型没有重复写出的设定条目。合并后的结果与新生成的世界走同一套校验，世界的 `id` 不变。

- 角色校验覆盖合并后的完整集合，包括没改动的角色。整包不合法时会重试，最终仍不合法就返回失败。服务端不会靠丢掉现有角色来让修订成功。
- 新建世界时“只声明一种语言”的规范化，不用于修订。
- 修订提示词提供可用契约的 schema、hint 和 example，包括已有记录所用但不再开放新建生成的契约；不套用新建简报的空数组或数量要求。列出契约不代表必须添加记录，未提及的记录保持不变。
- `WORLD.md` 已有隐藏段时，公开润色与隐藏故事修改仍可用。程序保留边界；变化的公开片段由独立请求从原公开源和作者原话重写，不直接采用读过秘密的整包公开草稿。边界结构或片段校验失败时不保存半成品。保障范围与可见性改动限制见 [World Data](./world-data.md)。

**请求**

```json
{
  "worldId": "frozen-continent",
  "instruction": "加一个与主角争夺同一目标的对手"
}
```

| 字段            | 类型   | 必填 | 说明                                                                                     |
| --------------- | ------ | ---- | ---------------------------------------------------------------------------------------- |
| `worldId`       | string | 是   | 要修改的世界                                                                             |
| `instruction`   | string | 是   | 修改要求（最多 2000 字符）                                                               |
| `world`         | object | 否   | 由浏览器保存的世界，随请求带上它的 `WorldRecord`                                         |
| `model`         | string | 否   | 模型分工（slot）或预设 ID；默认 `story`，按[模型选择规则](./slots.md#实际选择优先级)解析 |
| `idleTimeoutMs` | number | 否   | 等模型下一段输出的最长时间（毫秒），含义和范围与 `generate-world` 相同                   |

关于 `world`：

- 带了 `world` 时，结果始终只返回，不写服务端。服务端即使有同 ID 的镜像或目录记录也不看。
- 其中按语言分开写的文本，按世界的内容语言取值。
- `world` 不合法时返回 `400`，不会改用服务端同 ID 的世界。

**哪些世界可以修改**

只有带生成标记的世界可以修改：`metadata.generated === true`。

- 生成器写出的世界包里有一个 `.covel-generated.json` 文件，世界记录据此带上这个标记。这个文件列出应用写进包里的每个文件和它内容的哈希。
- 手写的或安装的世界包没有它。这类包里可能有立绘、额外的数据源和语言文件，整包重写会丢掉它们。
- 生成的世界包里，有人手工加入了文件，或者改过应用写的文件时，请求返回 `409 world_package_modified`，包保持原样。`details.added` 是加入的文件，`details.changed` 是改过的文件。检查在调用模型之前做一次，替换包之前再做一次。
- 应用自己翻译出来的语言文件会记进这份列表，所以翻译过的世界仍然可以修改。删掉列表里的文件不算改动。`.DS_Store`、`Thumbs.db` 和 `desktop.ini` 不参与比较。
- 标记文件里没有文件列表时（旧版本写出的包），世界不算生成的世界，返回 `409 world_not_revisable`。

**结果写到哪里**

世界在哪里，结果就写回哪里：

| 世界的位置     | 写回方式                                     |
| -------------- | -------------------------------------------- |
| 磁盘上的世界包 | 整包替换                                     |
| `server-store` | 更新世界记录                                 |
| 浏览器         | 只返回结果，由客户端保存，服务端不写任何东西 |

整包替换的保护：

- 新包就位之前，旧包一直保留。
- 发布失败时恢复旧目录。
- 恢复也失败时，旧包保留在 `.covel-replaced-*/package`。错误会报告这个路径，服务端不删除它。

修订对语言版本和会话的影响：

- 修订会移除这个世界已有的其他语言版本，因为译文不再与内容对应。需要的话重新翻译。
- 修订结果的清单只声明世界自己的语言。模型的回答或修订要求（例如“加一个英文版”）在清单里多写的语言版本会被去掉，因为修订不写任何语言文件。
- 已经开始的会话不受影响，它们在创建时已经导入了世界内容。

**响应**

SSE 事件与 `generate-world` 相同（`progress` → `done` / `error`）。`parts` 里只有一个 `revision`；已有隐藏段且公开片段需要改写时，每个变化的公开片段会增加一次独立模型请求。所有片段校验完成后才进入保存阶段。

**并发修改**

- 模型运行期间，服务端不持有世界的操作锁。发布时才在锁内核对原记录和文件包的身份。
- 这段时间里世界被编辑、删除或替换时，这次修订失败。已有的编辑和新包都保留，玩家重新加载后可以再发起修订。
- 浏览器保存 `done` 结果时，也在跨窗口的世界锁内，与请求开始时的完整世界做比较。另一个窗口在这期间编辑、删除或替换了世界时，拒绝本地保存，保留当前记录和玩家的修订要求。重新加载世界后可以重试。

**错误**

| 状态码 | `code`                   | 含义                                                                                  |
| ------ | ------------------------ | ------------------------------------------------------------------------------------- |
| 400    | —                        | 缺少 `worldId` 或 `instruction`，`instruction` 过长，或 `idleTimeoutMs` 超出范围      |
| 404    | `world_not_found`        | 服务端没有这个世界，请求里也没有带 `world`                                            |
| 409    | `world_not_revisable`    | 世界没有生成标记（内置、手写或安装的世界包改文件，不走这个接口）                      |
| 409    | `world_package_modified` | 生成的世界包里有手工加入或改过的文件。`details` 是 `{ added, changed }`，包没有被改动 |
| 409    | `world_deleting`         | 世界正在删除                                                                          |

### Trace 调试

Trace 是服务器为每个回合记下的调试事件：哪个 runtime 开始了、调了哪个模型、哪个工具失败了。调试页 `/debug` 读的就是这三个端点。

三个端点共用这些规则：

- 事件按时间从旧到新排列。
- 响应里的 `nextCursor` 是一个不透明字符串。它不为 `null` 时，说明还有更早的事件；把它原样作为 `?cursor` 再请求，就能读到更早的一段。
- 非法的 `cursor` 返回 `400 { "code": "invalid_cursor" }`。
- `discovery` 是这个会话的插件和 runtime 发现快照，调试页用它显示名称。序列化前重新检查当前文件的执行分类与来源信任，与 `/api/plugins` 使用同一评估结果。

#### `GET /api/traces/:sessionId`

获取会话最近的 trace 事件。

- 一次最多返回 5000 条。一条 trace 事件可能带着整份提示词，所以长会话的全部事件不会一次读出来。
- 会话的事件多于 5000 条时，`nextCursor` 不为 `null`。把它作为 `?cursor` 再请求本端点或 `/turns/page`，可以读到更早的事件。
- `discovery` 只在不带 `cursor` 的请求里返回。
- `count` 是本次返回的条数。

**响应:**

```json
{
  "sessionId": "mistport-a1b2c3d4",
  "count": 42,
  "discovery": {
    /* plugin/runtime discovery snapshot for this session (buildSessionDiscoverySnapshot) */
  },
  "events": [
    {
      "id": "trace-event-001",
      "type": "runtime.started",
      "requestId": "",
      "traceId": "8f1c2d3e-…",
      "sessionId": "mistport-a1b2c3d4",
      "turnId": "turn-001",
      "flowId": "8f1c2d3e-…",
      "seq": 0,
      "timestamp": "2025-01-15T10:00:00.000Z",
      "diagnostic": {
        "displayType": "runtime.started",
        "severity": "info",
        "runtimeId": "narrator",
        "pluginId": "story",
        "stage": "narrative"
      },
      "payload": {
        "runtimeId": "narrator",
        "pluginId": "story",
        "stage": "narrative"
      }
    }
  ],
  "nextCursor": null
}
```

事件的字段：

| 字段         | 说明                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------- |
| `id`         | `trace_events` 表里这一行的 ID。合并分页、选中事件、复制链接都用它。不要假设 `seq` 非零或唯一。                   |
| `eventOrder` | 事件在本次响应里的序号，从 `0` 开始，按记录的时间顺序排。它不是数据库的全局序号：只在一页之内稳定，不能跨页比较。 |
| `flowId`     | 等于这条事件的 `traceId`。                                                                                        |
| `requestId`  | 事件 payload 带 `requestId` 时取它的值，否则是空字符串 `""`。                                                     |
| `timestamp`  | 这条 trace 记录写入的时间。                                                                                       |
| `diagnostic` | 服务器从 payload 里提取的调试摘要，见下。                                                                         |
| `payload`    | 事件的原始内容，不做改动，用于详细检查。                                                                          |

`diagnostic` 的内容：

- 始终包含 `displayType` 和 `severity`。
- 按事件类型提供 `runtimeId`、`pluginId`、`stage`、`operation`、`provider`、`model`、`slot`、`attempt`、`durationMs`、`startedAt`、`error`、`warning`、`tool`、`prompt`。
- 摘要只读取 payload 的顶层字段。
- `severity` 是 `info`、`warning` 或 `error`。同时有错误和慢调用警告时，取 `error`。
- `warning`：成功的调用或任务耗时达到自己类型的阈值时带 `warning: { code: "slow", thresholdMs }`：模型调用（`llm.responded`、`gateway.responded`）20000ms，runtime 与函数（`runtime.completed`、`function.completed`）30000ms，工具与 utils 请求（`tool.completed`、`utils.fetch.responded`）5000ms。
- `error`：失败详情在 `diagnostic.error.{message,code?,details?}`。
- `prompt`：提示词摘要。`contentAvailable` 表示正文是否已记录，`contentPath` 指向正文所在的 `payload.messages`。
- `tool`：工具名、call ID、参数和结果是否存在、它们在原始 payload 里的路径；能推断时还给出 `success` 和 `durationMs`。参数和结果的正文只在原始 `payload` 里。

`llm.calling` 事件另有 `payload.startedAt` / `diagnostic.startedAt`，是模型请求真正开始的时间。模型调用的耗时以 `llm.responded` 的 `durationMs` 为准。

#### `GET /api/traces/:sessionId/turns`

返回按回合分组的 trace 事件。

读取的范围、`?cursor`、`nextCursor` 和 `discovery` 的规则与 `GET /api/traces/:sessionId` 相同，最多 5000 条事件。5000 条的边界可能把一个回合切成两半：继续读更早的事件后，按 `turnId` 把它们合并。

**响应:**

```json
{
  "sessionId": "mistport-a1b2c3d4",
  "discovery": {
    /* plugin/runtime discovery snapshot (same as /api/traces/:sessionId) */
  },
  "turns": [
    {
      "turnId": "turn-001",
      "flowId": "8f1c2d3e-…",
      "traceId": "8f1c2d3e-…",
      "startedAt": "2025-01-15T10:00:00.000Z",
      "completedAt": "2025-01-15T10:00:05.000Z",
      "eventCount": 12,
      "events": [...]
    }
  ],
  "nextCursor": null
}
```

#### `GET /api/traces/:sessionId/turns/page`

只取最近的一小段事件，按回合分组返回。调试时间线用它一页一页地加载：`trace_events` 是增长最快的表，而 `/turns` 一次读取的量是这里单页上限的十倍。

**参数:**

| 参数        | 位置 | 说明                                                       |
| ----------- | ---- | ---------------------------------------------------------- |
| `sessionId` | 路径 | 会话 ID                                                    |
| `limit`     | 查询 | 每页的**事件**数（不是回合数），默认 400，上限 500         |
| `cursor`    | 查询 | 上一页响应的 `nextCursor`；非法值返回 `400 invalid_cursor` |

分页单位是事件，所以一个回合可能被页的边界切开。加载更早的一页后，按 `turnId` 合并边界上的回合。`nextCursor` 指向本页最旧的那条事件。

**响应:**

```json
{
  "sessionId": "mistport-a1b2c3d4",
  "turns": [
    { "turnId": "turn-008", "startedAt": "…", "completedAt": "…", "eventCount": 6, "events": [...] }
  ],
  "nextCursor": "<opaque>",
  "discovery": {
    /* 与 /turns 相同 */
  }
}
```

`nextCursor` 为 `null` 时，表示已经读到 trace 的起点。

### 媒体管理

媒体指 MediaStore 里保存的图片、音频、视频和其他文件。每个文件的 ID 是它内容的 SHA-256。

#### `GET /api/media/:id?token=<signed>`

下载一个媒体文件。`token` 是一个短时有效的签名，用 `GET /api/sessions/:id/media-token?id=<mediaId>` 申请。

#### `POST /api/media/cleanup`

删除没有被引用的媒体。这是破坏性的维护端点。

它先扫描会话数据，收集仍被引用的媒体 ID，再调用 `MediaStore.cleanup()` 清理。扫描范围见[媒体库的引用规则](./media-store.md#media-library)。

每次清理还会释放世界数据导入、上传或 runtime 写入留下的、创建已满 24 小时的临时引用（`media-pin:<uuid>`）。演练只在 `expiredRefs` 里列出它们，真正的清理移除它们。更新的临时引用继续保护它的文件。这个时限是固定的，规则见 [媒体存储](./media-store.md#世界数据导入时的临时引用)。

> [!WARNING]
> 这个端点默认禁用，必须设置 `COVEL_MEDIA_CLEANUP_ENABLED` 才能用。真正删除还要带确认头。

**请求体:**

```json
{
  "dryRun": true,
  "maxBytes": 0,
  "maxAgeMs": 0,
  "keepRecentBytes": 0,
  "scanLimit": 1000
}
```

| 字段              | 类型    | 必填 | 说明                                                                                          |
| ----------------- | ------- | ---- | --------------------------------------------------------------------------------------------- |
| `dryRun`          | boolean | 否   | 默认 `true`，只返回打算删除的清单。`false` 才真正删除，并且要带 `X-Confirm-Cleanup: yes` 头。 |
| `maxBytes`        | 非负数  | 否   | 原样传给 `MediaLifecyclePolicy`。                                                             |
| `maxAgeMs`        | 非负数  | 否   | 同上。                                                                                        |
| `keepRecentBytes` | 非负数  | 否   | 同上。                                                                                        |
| `scanLimit`       | 正整数  | 否   | 单个会话最多扫描多少行，默认 1000。超过就拒绝请求，不会悄悄截断；需要时由运维显式调大。       |

**成功响应（200）:**

```json
{
  "ok": true,
  "policy": {
    "dryRun": true,
    "expireRefs": {
      "sessionIdPrefix": "media-pin:",
      "maxAgeMs": 86400000
    },
    "maxBytes": 0
  },
  "result": {
    "scanned": 12,
    "protected": 7,
    "retained": 7,
    "deleted": 5,
    "totalBytes": 1048576,
    "bytesDeleted": 524288,
    "bytesRetained": 524288,
    "protectedIds": ["..."],
    "deletedIds": ["..."],
    "expiredRefs": [
      {
        "mediaId": "...",
        "sessionId": "media-pin:...",
        "pluginId": null,
        "createdAt": "2026-10-01T08:00:00.000Z"
      }
    ]
  }
}
```

**错误:**

| 状态码 | `code`                    | 什么时候                                                                                                                          |
| ------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 503    | `unavailable`             | `DEPLOYMENT_TIER=commercial`。商业部署里这个端点始终不可用。错误消息是 `cleanup endpoint not available in this deployment tier`。 |
| 401    | `operator_token_required` | `DEPLOYMENT_TIER=demo`，并且没有提供正确的运维 token。                                                                            |
| 403    | `forbidden`               | `COVEL_MEDIA_CLEANUP_ENABLED` 没有设为 `true` 或 `1`。错误消息是 `cleanup endpoint disabled`。                                    |
| 400    | `invalid_request`         | `dryRun: false`，但没有 `X-Confirm-Cleanup: yes` 请求头。                                                                         |
| 400    | `limit_exceeded`          | 某个会话的扫描行数超过 `scanLimit`。错误消息以 `scan limit exceeded for session` 开头。                                           |
| 429    | `operation_in_progress`   | 上一次清理还没结束，又来了一次请求。错误消息是 `Operation already in progress`。                                                  |

**示例:**

```bash
# Dry-run only — 安全
COVEL_MEDIA_CLEANUP_ENABLED=true \
  curl -X POST http://localhost:3001/api/media/cleanup \
       -H "content-type: application/json" \
       -d '{"dryRun": true}'

# 真正删除 — 必须带确认头
COVEL_MEDIA_CLEANUP_ENABLED=true \
  curl -X POST http://localhost:3001/api/media/cleanup \
       -H "content-type: application/json" \
       -H "X-Confirm-Cleanup: yes" \
       -d '{"dryRun": false, "maxBytes": 0}'
```

> [!NOTE]
> `COVEL_MEDIA_CLEANUP_ENABLED` 是服务器进程的环境变量，要在启动服务器时设置。
>
> 会话超过 100 个时，扫描按 50 个一批进行，并在服务器日志里输出进度：`[media-scan] scanned X/Y sessions`。

#### `GET /api/media/library`

列出玩家的媒体库：MediaStore 里保存的图片、音频、视频和其他文件，以及每一项被哪些会话使用。设置里的“已存储的媒体”页面读这个接口。它只读，不删除任何内容。

**可用范围：** 只在一个玩家拥有全部数据的部署里可用，也就是 `DEPLOYMENT_TIER=self` 和桌面端。下面两种部署一律返回 503 `{ "code": "unavailable" }`，带运维 token 也一样：

- `demo` / `commercial`；
- 生产环境的浏览器私有档（MemoryStore）。

原因是这些部署里媒体由多个所有者共享，又没有按所有者划分的索引。

**查询参数：**

| 参数        | 说明                                                                |
| ----------- | ------------------------------------------------------------------- |
| `kind`      | `image` / `audio` / `video` / `other`，按 MIME 类型过滤；省略为全部 |
| `usage`     | `unused`（没有任何会话使用）或 `in-use`（其余全部）；省略为全部     |
| `limit`     | 每页条数，默认 60，上限 200                                         |
| `offset`    | 起始位置，默认 0；按创建时间从新到旧                                |
| `refresh`   | `1` 时重新扫描会话，否则复用 30 秒内的上一次扫描                    |
| `scanLimit` | 单个会话最多扫描多少行，默认 200000                                 |

某个会话的行数超过 `scanLimit` 时，扫描算作不完整（见下面的 `scan`）。读不完的会话不会被当作“没有引用”。

`limit`、`scanLimit` 不是正整数，或 `offset` 不是非负整数时，返回 400 `{ "code": "invalid_request" }`。

**响应（200）：**

```json
{
  "items": [
    {
      "id": "<sha256>",
      "mime": "image/png",
      "kind": "image",
      "size": 482113,
      "createdAt": "2026-10-01T10:00:00.000Z",
      "name": "gate.png",
      "usage": "used",
      "usedBy": ["lantern-barrow-1a2b3c4d"],
      "url": "/api/media/<sha256>?token=<signed>"
    }
  ],
  "total": 132,
  "offset": 0,
  "limit": 60,
  "sessions": [
    {
      "id": "lantern-barrow-1a2b3c4d",
      "worldId": "lantern-barrow",
      "status": "active",
      "completedPlayerTurns": 12,
      "createdAt": "2026-09-30T08:00:00.000Z",
      "updatedAt": "2026-10-01T10:00:00.000Z"
    }
  ],
  "totals": {
    "count": 132,
    "bytes": 91234567,
    "unusedCount": 40,
    "unusedBytes": 30123456,
    "byKind": {
      "image": { "count": 120, "bytes": 0, "unusedCount": 38, "unusedBytes": 0 }
    }
  },
  "scan": { "complete": true, "scannedAt": "2026-10-10T09:00:00.000Z" }
}
```

每一项的 `usage` 有四个值：

| `usage`   | 含义                                                                                         |
| --------- | -------------------------------------------------------------------------------------------- |
| `used`    | 至少一个现存会话在使用，`usedBy` 列出这些会话。                                              |
| `unused`  | 完整扫描后，没有任何使用者。                                                                 |
| `held`    | 没有现存会话使用，但还被别的持有者占着：进行中的世界数据导入，或者会话已经不存在的遗留引用。 |
| `unknown` | 扫描不完整，并且没找到使用者。                                                               |

只有 `unused` 计入 `totals.unusedCount` 和 `totals.unusedBytes`。

其他字段：

- **什么算“被会话使用”**：见[媒体库的引用规则](./media-store.md#media-library)。
- **`scan`**：`complete: false` 时带 `incompleteSessionId`，表示这个会话的行数超过了 `scanLimit`。这时没有任何一项是 `unused`。
- **`totals`**：统计整个媒体库，不受 `kind` / `usage` 过滤影响。
- **`sessions`**：只包含本页条目提到的会话。
- **`url`**：一小时内有效的签名地址，可以直接用于 `<img>` / `<audio>` / `<video>`。服务器没有缩略图，这个地址返回的是原文件。

> [!NOTE]
> 世界包目录里的文件（`worlds/<id>/media`、封面、立绘）不是 MediaStore 的内容，不会出现在这里。

#### `POST /api/media/library/delete`

按玩家的选择删除媒体。可用范围与 `GET /api/media/library` 相同，其他部署返回 503。每次请求都重新扫描会话，不使用列表的缓存。

**请求体（三种之一）：**

```json
{ "ids": ["<sha256>", "<sha256>"] }
```

```json
{ "unused": true }
```

```json
{ "ids": ["<sha256>"], "force": true }
```

| 字段        | 说明                                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `ids`       | 1 到 1000 个 ID。只删除其中当前为 `unused` 的；其余原样保留，并在 `skipped` 里说明原因。                                             |
| `unused`    | `true` 时删除所有当前为 `unused` 的。                                                                                                |
| `force`     | `true` 时只接受恰好一个 ID。不管它是否还在使用都删除，并一起删掉所有会话对它的引用。之后，用到它的会话在原位置显示“媒体不可用”占位。 |
| `scanLimit` | 可选，含义同列表接口。                                                                                                               |

**响应（200）：**

```json
{
  "deletedIds": ["<sha256>"],
  "bytesDeleted": 482113,
  "skipped": [{ "id": "<sha256>", "reason": "in_use" }]
}
```

`skipped[].reason` 的取值：

- `in_use`：有会话在使用，包括扫描之后才被引用的。
- `held`：被不是现存会话的持有者占着。
- `not_found`：找不到这个 ID。

**错误:**

| 状态码 | `code`            | 什么时候                                                        |
| ------ | ----------------- | --------------------------------------------------------------- |
| 503    | `unavailable`     | 这个部署不提供媒体库                                            |
| 400    | `invalid_request` | 请求体不是上面三种之一                                          |
| 409    | `scan_incomplete` | 非 `force` 请求，并且有会话的行数超过上限。这时不删除任何内容。 |

## SSE 协议

SSE 是服务器向客户端持续推送事件的方式。Covel 有两条独立的 SSE 流，它们的帧格式和信封格式都不一样：

| 端点                     | 帧形态                                     | 信封                | 用途             |
| ------------------------ | ------------------------------------------ | ------------------- | ---------------- |
| `POST /api/actions`      | data-only（`data: {...}`，无 `event:` 头） | `SseEnvelope`       | 回合内的主流     |
| `GET /api/events/stream` | 命名事件（`event: <type>\ndata: {...}`）   | `SubscriptionEvent` | 回合外的辅助通道 |

- **`POST /api/actions`**：信封带 `requestId` / `traceId` / `flowId` / `seq`。它承载提交后的完整叙事、runtime 生命周期和不含正文的模型/工具进度；不发送故事草稿。
- **`GET /api/events/stream`**：信封带 `id` / `topic` / `type`，事件由 EventBus 广播。它承载跨会话通知、持久订阅和断线重连后的补发。
- 两条流在 Web 客户端里都用 `fetch()` + `ReadableStream` 读取（`api.ts` 的 `sendAction` 和 `subscription.ts`）。

> [!IMPORTANT]
> `/api/actions` 用的是 data-only 帧，所以**不能**用 `EventSource.addEventListener` 订阅。只有 `/api/events/stream` 是命名事件。

**客户端怎样解析流**

- 支持 LF、CRLF 和 CR 三种换行。
- 只在空行处提交一个完整事件。流结束时，没有结束的帧不会补发。
- 取消，或者事件处理失败时，释放 reader 并取消没结束的响应。
- 已经关闭的订阅，不会因为迟到的响应而恢复连接状态。
- GET 重试的等待同样响应取消。带自定义 abort reason 的取消不会继续重试，也不会弹出网络错误。

**Web 客户端什么时候暂停辅助订阅**

标签页被隐藏，或者本页正持有一条 `/api/actions` 执行流时，Web 客户端暂停 `/api/events/stream`，把浏览器的同源 HTTP 连接让出来。执行流继续运行。

页面可见，并且所有行动流都结束后，客户端这样恢复：

1. 用保存的事件游标重连。
2. 重新读取服务器上的会话状态，补齐暂停期间的插件数据、消息和后台任务。

另外：

- 第一次就在后台打开的页面，也执行这套恢复。
- 暂停或关闭之前发出的请求，响应迟到时不会重建旧连接。
- 恢复消息时，按回合和内容把玩家本地回显换成服务器的记录，避免因为消息 ID 不同而显示两遍。

**浏览器 local 存储模式下收到 404**

辅助订阅收到 404 时，客户端按下面的顺序恢复：

1. 通过 workspace 的同会话队列上传本地 checkpoint，恢复服务器上的镜像。
2. 清空事件游标。
3. 重连。

细节：

- 暂停与恢复会复用还没结束的上传。
- 已经关闭或切换了会话的订阅不会重新连接。还没进入队列临界区的旧上传会被取消。
- remote 模式不触发这套恢复，401 / 403 也不触发。
- 连续的客户端错误仍有重试上限。

### 事件类型枚举（`CovelEventType`）

完整定义在 `packages/shared/src/types/protocol.ts`。所有从服务器发往客户端的事件，都属于同一个联合类型 `CovelEvent`，事件名的类型就是 `CovelEventType`。

一个事件是否转发到 `/api/actions` 流，由 `COVEL_EVENT_META[type].forwardToActionStream` 决定。转发白名单 `FORWARDED_EVENT_TYPES` 完全由这份元数据生成。

完整的分类表见 [protocol.md § 一、事件类型](./protocol.md#一事件类型covelevent)。

<!-- prettier-ignore -->
| 类型 | 分类 | 说明 |
| --- | --- | --- |
| `narrative.completed` | 叙事 | 提交后的完整叙事，携带持久消息 ID、段落和说话人 |
| `interaction.requested` | 交互 | 请求玩家输入（表单/选择/确认） |
| `ui.rendered` | UI | `ui.render` proposal 提交后发出 |
| `ui.part.update` | UI | UI part 状态更新（每个 part 一条） |
| `state.snapshot.created` | 状态 | 自动、手动或 fork 写入快照后发出 |
| `session.forked` | 会话 | `POST /api/sessions/:id/fork` 建好子会话后发出 |
| `execution.started` | 执行生命周期 | 回合开始执行 |
| `runtime.started` | 执行生命周期 | 单个 runtime 开始执行 |
| `runtime.deferred` | 执行生命周期 | staged runtime 已随原回合提交并转入后台；payload 含 `jobId/sourceTurnId` |
| `runtime.completed` | 执行生命周期 | 单个 runtime 执行完成 |
| `runtime.failed` | 执行生命周期 | runtime 执行失败 |
| `execution.completed` | 执行生命周期 | 回合执行完成 |
| `event.emitted` | 会话生命周期 | 事件发射 |
| `asset.progress` | 资产 | 多模态生成进度（`0..100`） |
| `asset.generated` | 资产 | `asset.generate` proposal 提交后发出 |
| `world.dimensions.changed` | 世界 | 作者的维度声明变了（热更新），不重置会话的当前值 |
| `dimensions.changed` | 状态 | 已提交的当前值变了；payload 含提供者、公共 snapshot 子集和可选的 settlement 摘要 |
| `dimensions.settlement.changed` | 状态 | pending 或没有数值变化的回执变更；payload 不含规则和初值 |
| `plugin-data.changed` | 插件数据 | 所有写路径都会发出：数据集工具的写入、DELETE、batch 等 |
| `turn.suspended` | 流程控制 | `finalizeExecution` 成功提交挂起记录后发出 |
| `turn.resumed` | 流程控制 | `POST /api/sessions/:id/suspensions/:suspensionId/resume` 重启 runtime 时发出 |
| `proposal.failed` | 流程控制 | 单条 proposal 提交失败。明确上报，不悄悄丢弃；由提交方直接写入 action stream |
| `job-status.updated` | 流程控制 | 后台 function runtime 通过 `ctx.progress` 汇报进度；只追加，转发到 action stream |
| `plugin.fault.counted` | 插件故障 | 自身故障计数；只进 trace，不转发到 action stream |
| `plugin.fault.latched` | 插件故障 | 插件因反复故障暂停；转发到 action stream，其他执行通过会话事件流通知 |
| `plugin.fault.cleared` | 插件故障 | 正常运行或玩家重新启用清零；投递方式同上 |
| `context.pruned` | 系统 | 提示词预算裁剪，只进 trace（`/debug`）。负载含 `runtimeId`、`pluginId`、`prunedMessageCount`；循环请求还报告 `truncatedToolResultCount`、`truncatedSummaryCount`、`elidedToolResultCount`、`collapsedStepCount`。后两项是本次请求应用的累计账本计数，包含重放；任一计数非零就发事件 |
| `context.compaction.failed` | 系统 | 历史压缩失败和原因；只进 trace（`/debug` 用） |
| `story-context.selected` | 系统 | `story-context@1` 读者收到和被省略的说明：标题、来源、估算 token、省略原因和预算；concealed 提供方只记包的显示名。只进 trace（`/debug`），见[内核输入 `story-context@1`](./plugins.md#story-context) |
| `commit.fanout.failed` | 系统 | 回合已提交，但部分提交后的事件没能发布；只进 trace，订阅流同时收到 `system.reset` |
| `error.occurred` | 系统 | 执行错误 |

### 转发的运行时内部事件（已纳入 `CovelEventType`）

下面这些事件也是 `CovelEvent` 的正式成员。`COVEL_EVENT_META` 标明了每一种是否 `forwardToActionStream`。前端的穷尽检查要求每一种都被处理，或者被明确忽略。

| 事件                                                                   | 来源                              | 转发到 `/api/actions` | 说明                                                                                                                      |
| ---------------------------------------------------------------------- | --------------------------------- | :-------------------: | ------------------------------------------------------------------------------------------------------------------------- |
| `runtime.skipped`                                                      | `actions/turn-execution.ts`       |          否           | runtime 因 cooldown / startTurn / maxTriggerCount 被跳过                                                                  |
| `character.upserted`                                                   | `session-commit-emitter.ts`       |          是           | `character.upsert` proposal 提交后发出                                                                                    |
| `domain-event.previewed`                                               | ToolExecutor                      |          是           | 成功工具调用产生的事件预览，不代表领域提交                                                                                |
| `step.started` / `step.completed`                                      | TurnEmitter                       |          是           | agent 工具循环的步骤 trace                                                                                                |
| `plugin.fault.latched` / `plugin.fault.cleared`                        | 宿主故障熔断                      |          是           | 插件暂停或清零时的固定玩家提示                                                                                            |
| `plugin.fault.counted`                                                 | 宿主故障熔断                      |          否           | 插件自身故障计数，只进 trace                                                                                              |
| `tool.calling` / `tool.completed` / `tool.failed`                      | TurnEmitter                       |          是           | 工具调用 trace（调试时间线用）                                                                                            |
| `llm.calling` / `llm.responded`                                        | TurnEmitter                       |          是           | LLM 调用 trace                                                                                                            |
| `message.completed`                                                    | TurnEmitter                       |          否           | 提交前已接受的计算结果 trace；只进订阅通道与 `trace_events`，不转发到 action stream                                       |
| `block.emitted`                                                        | TurnEmitter                       |          是           | 块发出的 trace                                                                                                            |
| `hook.fired` / `hook.aborted`                                          | TurnEmitter                       |          是           | Hook 行为 trace                                                                                                           |
| `hook.rewrote`                                                         | TurnEmitter                       |          否           | Hook 内容改写的 trace；不转发到 action stream                                                                             |
| `gateway.calling` / `gateway.responded` / `gateway.failed`             | TurnEmitter（`withGatewayTrace`） |          是           | function runtime 和扩展点提供方通过 `ctx.gateway` 调 provider 的 trace（与 `llm.*` 对等）；失败时带服务商已报告的 `usage` |
| `function.executing` / `function.completed`                            | TurnEmitter                       |          否           | function runtime handler 的起止 trace；只走订阅通道和 `trace_events`                                                      |
| `recursive.calling` / `recursive.completed` / `recursive.failed`       | TurnEmitter                       |          否           | 递归 runtime 的 trace；只走订阅通道（topic `trace`）                                                                      |
| `utils.fetch.calling` / `utils.fetch.responded` / `utils.fetch.failed` | `withUtilsTrace`                  |          否           | 插件自带 wire 调 provider HTTP 的 trace（`ctx.utils.fetchWithRetry`）                                                     |

详见 [protocol.md § 转发的运行时内部事件](./protocol.md#转发的运行时内部事件apiactions-转发已纳入-covelevent)。

### 信封格式

信封是包在每个事件外面的那层固定字段。两条流各用一种：

```typescript
// /api/actions data-only 帧每条 data: 的形态
interface SseEnvelope {
  type: string; // 见上方两张事件表（CovelEventType 的成员）
  requestId: string;
  traceId: string;
  sessionId: string;
  turnId: string;
  flowId: string; // = traceId
  seq: number; // 该流内自增
  timestamp: string;
  payload: Record<string, unknown>;
}

// /api/events/stream 命名事件帧的 data 形态
interface SubscriptionEvent {
  id: string; // `${epoch}:${seq}`，重连时作为游标
  topic: SubscriptionTopic;
  type: string;
  sessionId: string;
  timestamp: string;
  payload: Record<string, unknown>;
}
```

`SseEnvelope` 定义在 `packages/shared/src/types/api-contract.ts`，`SubscriptionEvent` 定义在 `packages/shared/src/types/subscription-events.ts`。事件类型和各自的 payload 见 `packages/shared/src/types/protocol.ts`；同一文件里的 `ProtocolEvent`（`id`、`type`、`sessionId`、可选 `turnId` 和 `source: { pluginId, runtimeId }`、`payload`、`timestamp`）是服务器内部事件的形态。

## 存储模式说明

Covel 有三种部署形态，每种形态的存储方式不同：桌面客户端、自部署网页版和官方网页版。现在支持前两种，官方网页版还不支持。商业版现在没有做，本仓库不为它更新。

浏览器里还可以切换存储模式：

- `local`：数据保存在玩家浏览器的 IndexedDB。
- `remote`：通过服务器 API，保存到 `STORE_BACKEND` 指定的后端。

### 桌面客户端

- **服务器存储**: SQLite，文件在本机的 `<data_root>/covel.db`（默认 `~/.covel/data/covel.db`）。普通玩家不需要关心数据库。PostgreSQL 也支持，面向专业开发者。
- **网络**: 只绑定本机回环地址（`127.0.0.1`）。
- **认证**: 没有。令牌被忽略。

### 自部署网页版

- **服务器存储**: 默认是 SQLite，文件位置见[存储后端](#存储后端)。专业开发者或有特殊需求的用户可以换成 PostgreSQL。仓库自带的 Docker 默认配置用 SQLite，也提供 PostgreSQL 配置。
- **前端存储**: 默认是 remote，使用服务器的 SQLite；local 模式使用浏览器 IndexedDB。
- **数据流**:
  - remote 模式：前端通过 API 读写服务器的 store。
  - local 模式：业务记录以带版本的 checkpoint 保存在 Dexie `covel-browser-vault` 里。执行前上传到临时的 MemoryStore，执行后原子地应用 `SessionCommit`。
  - 生成世界等服务器能力，通过 `return-only` 响应把结果交给前端保存。
- **API 密钥**: 用户自己管理，保存在浏览器 localStorage。
- **认证**: 个人实例依赖回环监听和 Host 检查；配置了桌面启动令牌时，配置和文件接口仍校验它。生产环境的 `self` + MemoryStore 属于 browser-private，会话接口需要 owner token，共享世界写入需要运维 token。完整规则见[宿主配置](../internals/security.md#host-profile)。
- **范围**: 它是个人实例，不隔离多个玩家。

```bash
# 启动方式
pnpm dev:server                       # SQLite 后端（默认）
STORE_BACKEND=memory pnpm dev:server  # 临时 Memory 后端（重启即丢失）
```

### 官方网页版（还不支持）

> [!NOTE]
> 官方网页版现在还不支持。下面写的是它的设计，以及代码里已有的部分。仓库根目录的 `render.yaml` 部署的是公开的浏览器私有体验站（`DEPLOYMENT_TIER=self`、`NODE_ENV=production`、`STORE_BACKEND=memory`）：任何访客都可以创建会话、生成世界并测试自己的模型密钥，共享世界、社区插件服务端代码、诊断和服务端设置需要运维令牌（见[在 Render 上部署体验站](../start/deploy-render.md)）；切勿把运维令牌发给访客。与之相对，`DEPLOYMENT_TIER=demo` 是受运维令牌保护的托管演示档位，全局与管理端点（含创建会话与模型探测）都需要运维令牌，会话端点需要 owner token。

- **部署配置**:
  - 公开浏览器私有体验站（`render.yaml`）：`DEPLOYMENT_TIER=self`、`NODE_ENV=production`、`STORE_BACKEND=memory`。
  - 托管演示档位：`DEPLOYMENT_TIER=demo`，搭配 `STORE_BACKEND=memory` 可避免存档写入服务端数据库。
- **存档**: 以玩家浏览器 IndexedDB 里的为准。服务器把会话放在内存里执行回合，不写进数据库；会话删除或服务器重启后，内存里的这份就没有了。
- **API 密钥**: 存在浏览器里，每次请求通过 `X-Provider-Keys` 带来。服务器不把它写进存储；后台作业要用时，它在内存里等作业开始，默认最多等 5 分钟；声明了排队期限（`maxQueueMs`）的作业按那个期限等，作业运行期间也一直持有。
- **认证**: **必需**。
  - `DEPLOYMENT_TIER=demo` 启动时必须设置运维 token（`COVEL_DESKTOP_REST_TOKEN`）和媒体密钥（`COVEL_MEDIA_TOKEN_SECRET`），缺了服务器拒绝启动；会话作用域的端点强制 session owner token，全局端点和管理端点强制运维 token。
  - `render.yaml` 的浏览器私有形态下，访问会话强制 session owner token，共享世界、社区插件服务端代码、诊断、服务端设置与文件等操作强制运维 token（`render.yaml` 自动生成运维 token 与媒体密钥）。
  - 详见上方[鉴权章节](#鉴权session-owner-token)和[宿主配置](../internals/security.md#host-profile)。
- **注意**: 存档不写进服务器的数据库，靠的是存储配置 `STORE_BACKEND=memory`（`render.yaml` 采用此设置）。`demo` 档位本身也接受 `sqlite` 和 `pg`。

### 商业版（未实现）

- 没有账号、租户隔离和配额。这个仓库也不为它更新。
- 代码里保留的 `commercial` 档位（`DEPLOYMENT_TIER=commercial`）只是最严格的安全设置，不是可用的产品形态。

### 存储后端对比

| 能力     | Memory                               | SQLite                                     | PostgreSQL                                            |
| -------- | ------------------------------------ | ------------------------------------------ | ----------------------------------------------------- |
| 持久化   | 否 (重启丢失)                        | 是 (本地文件)                              | 是 (远程数据库)                                       |
| 并发     | 单进程                               | 单进程                                     | 多进程（`pg_advisory_lock` 让同一会话跨进程串行执行） |
| 适用场景 | 测试；浏览器私有模式的服务端临时存储 | 桌面客户端、自部署网页版（默认）           | 专业开发者或有特殊需求的用户                          |
| 配置     | `STORE_BACKEND=memory`               | 默认（`STORE_BACKEND=sqlite`，可显式指定） | `STORE_BACKEND=pg` + `DATABASE_URL`                   |

> [!NOTE]
> **多进程部署的会话锁**
>
> - `STORE_BACKEND=pg` 时，服务器启动日志会输出 `session lock: pg-advisory`。
> - 会话作用域的修改、回合、resume、detached commit 等，在专用的 PG 连接上取 advisory lock，保证同一个 key 在多个 Pod 之间串行执行。
> - 同一个异步分支里嵌套的或成批的 key 共用一条保留连接，避免连接池 `max=1` 或一次处理多个 key 时把连接用光。
> - Memory / SQLite 后端使用进程内的锁，只覆盖单进程。

### 服务生命周期

这一节说明服务器怎样启动和关闭。把 API 嵌进自己宿主的开发者需要它；只调用 HTTP 接口的读者，记住关闭期间新请求返回 `503 / server_shutting_down` 即可。

**启动**

- 服务器启动时，逐项登记 DataStore、MediaStore、PG 锁池、API 服务和文件监听器各自归谁关闭。
- 后面的启动步骤失败时，走与正常退出相同的排空流程。这个流程可以重复执行，并且保留原始的启动错误。
- API 装配失败时，它自己释放已经创建的事件传输和插件注册。从外部注入的存储仍由调用方关闭。
- 启动扫描不阻塞 API 就绪，通过 `ApiBootstrapResult.startupMaintenance` 跟踪。

**关闭的顺序**

1. 同时停止接收新请求、文件监听和两个后台队列。同时通知这些生产者停止，可以让后台任务释放前台请求正在等待的会话锁。
2. 等待它们和启动扫描结束。
3. 排空记忆任务。
4. 调用 `closePluginEntries()`。
5. 关闭事件总线、底层存储和连接池。

每个排空阶段都有时限。已跟踪的工作没结束时，保留它依赖的资源，交给进程最终退出处理。

**什么算“工作完成”**

`ApiBootstrapResult.applicationWork.close()` 跟踪的是业务是否完成。HTTP 连接关闭，或者 Response 已经创建，都不算完成。

- 普通请求：覆盖完整的 middleware 和 handler。
- 也纳入跟踪：action、世界生成、长期订阅的 SSE 回调和它们的读写队列、请求触发的挂起扫描。

**关闭期间各类工作怎样处理**

- 新请求返回 `503 / server_shutting_down`。
- 玩家回合、手动 runtime、resume 和世界生成会收到宿主的取消信号。
- 排队中的 action / resume 在拿到锁之后再检查一次。
- 被取消的提交会回滚；已经成功提交的状态不撤销。
- 长期订阅停止读写，并释放注册。

**几条边界**

- 客户端断开 action SSE 不等于取消回合。刷新后继续使用 execution 恢复协议。
- 宿主的取消不会被当成玩家主动 abort。
- 世界生成收到调用方的取消后，不再重试 provider。迟到的模型输出不算有效结果。
- 普通的 RPC handler，或者插件自己启动的、不配合取消的代码，在同一个进程里无法强制终止。任务跟踪不能代替插件能力限制，也不能代替外部副作用自己的恢复协议。

**嵌入式调用方**

- 同样要遵守上面的顺序。不能只调用 `worker.close()` 就马上关闭存储。
- 外层的 Hono 宿主可以向 `bootstrapApi` 注入自己的 `applicationWork`，并把它的 middleware 放在宿主路由之前。这样 API 与配置、模型等其他路由共用同一个关闭边界。

### 关键环境变量

完整的清单见 [`env-registry.md`](./env-registry.md)。

| 变量                | 说明                                    | 默认值            |
| ------------------- | --------------------------------------- | ----------------- |
| `STORE_BACKEND`     | 存储后端类型                            | `sqlite`          |
| `SQLITE_PATH`       | SQLite 数据库路径（相对服务端工作目录） | `./data/covel.db` |
| `DATABASE_URL`      | PostgreSQL 连接字符串                   | -                 |
| `SERVER_PORT`       | 服务器端口                              | `3001`            |
| `DEPLOYMENT_TIER`   | 部署层级                                | `self`            |
| `CORS_ORIGIN`       | CORS 允许的源                           | -                 |
| `ENABLE_DEBUG_PAGE` | 启用调试页面                            | `false`           |
| `RATE_LIMIT_RPM`    | 速率限制 (请求/分钟)                    | `60`              |

### Opening the effective configuration

`POST /api/config/open-folder` 用系统的文件管理器打开一个配置文件。请求体是 `{ "target": "llm.toml" }`。

目标解析到哪里：

| `target`   | 打开的位置                                                                                          |
| ---------- | --------------------------------------------------------------------------------------------------- |
| `llm.toml` | 配置了 `COVEL_LLM_TOML` 时打开它（相对路径从服务器的工作目录算起）；否则打开 `<covelHome>/llm.toml` |
| `keys.env` | 始终在 `covelHome` 下                                                                               |

文件不存在时：

- 桌面模式下缺少 `llm.toml`：先用内置默认配置创建它，再打开。内置默认配置与当前生效的后备配置有相同的 slot，所以在你编辑之前什么都不会变。响应是 `{ "ok": true, "created": true }`。
- 其他目标不存在，或者非桌面模式下缺少 `llm.toml`：返回 `400`，`code` 为 `open_target_unavailable`。

成功时响应是 `{ "ok": true, "created": <boolean> }`。

> [!NOTE]
> 打开文件不会让运行中的网关重新加载。编辑后调用 `POST /api/llm-config/reload`，模型配置才生效。

### Editing a configuration file as text

这三个端点让应用把配置文件当作文本来读和改。

**`GET /api/config/raw`** 列出服务器允许应用编辑的文件：

- `llm.toml`：服务器实际加载的那个路径，也就是 `GET /api/llm-config` 的 `source.path`。
- `config.toml`：只在桌面模式下。
- `keys.env` 永远不在列表里。

**`GET /api/config/raw/:name`** 返回 `{ name, path, exists, applies, content, digest }`：

- `applies`：`llm.toml` 是 `reload`（保存后立即生效），`config.toml` 是 `restart`（重启后生效）。
- 文件还不存在时，`content` 是一份起始文本，`digest` 是空文件的摘要。

**`PUT /api/config/raw/:name`** 的请求体是 `{ content, baseDigest }`。服务器按这个顺序处理：

1. 用它加载这个文件时用的解析器检查文本。
2. 核对 `baseDigest`：它必须是磁盘上当前文件的摘要。
3. 把原文件复制为 `<name>.bak`，再原子地替换。
4. `llm.toml` 立即生效。

响应是读取时的那组字段，再加上 `backup`（备份文件的路径）和 `reload`（`{ ok, slots, error? }`）。

错误：

| 状态码 | `code`                        | 什么时候                                           |
| ------ | ----------------------------- | -------------------------------------------------- |
| 404    | `config_file_unknown`         | 文件名不在允许的列表里                             |
| 400    | `config_file_request_invalid` | `content` 或 `baseDigest` 不是字符串               |
| 413    | `config_file_too_large`       | 文本超过 256 KiB                                   |
| 400    | `config_file_invalid`         | 文本没通过解析。响应带解析器的消息，什么都不写入。 |
| 409    | `config_file_changed`         | 文件在读取之后被改过                               |

三个端点的门禁与安装端点相同：

- 托管层级（`demo` / `commercial`）要运维 token；
- 桌面壳下要桌面 token；
- 生产环境要 `COVEL_INSTALL_API_ENABLED=1`。

### Installed resource storage and vector configuration

**安装世界（`POST /api/install/world`）**

- 返回之前，已经把装好的包加载进 DataStore。响应是 `201`，带 `restartRequired: false`。
- 世界马上能在 `GET /api/worlds` 里看到。宿主没有递归文件监听也一样。
- 激活失败时，只删除这次新建的包目录，可以重试安装。
- 上传的世界带 `source: "generated-file"`，并绑定到用户世界目录，所以 DELETE 立即可用。
- 世界 ID 已存在时返回 409，不覆盖原有记录。
- 安装插件仍然返回 `restartRequired: true`。

**ZIP 激活前的校验**

- worldData 有 error 级诊断时，在创建记录之前返回 400。这包括：缺少 descriptor 或 source、source 格式错误、source 不符合它自己的 schema。
- warning 级诊断仍然允许。
- 校验的是包里原样的内容：不套用本地覆盖，也不执行社区代码。
- 启动时 seed 的容错规则不变。

**目标目录已存在**

- 两个 ZIP 安装端点遇到已存在的目标目录，都返回 `409 { error: "target already exists: <id>" }`。Windows 上以 `EPERM` 报告的重命名冲突也算。
- `EPERM` 但找不到目标目录时，保留原始错误。
- 发布失败时删除暂存目录，保留现有的安装。

**安装后的重启和刷新**

- 打包后的 Electron 里，`covel:restart-server` 负责两件事：重启 sidecar；健康检查通过后，让原生窗口导航到新端口。
- Web 客户端保持它的重新加载遮罩，不要自己重新加载旧 URL，也不要尝试跨源跳转。
- 开发模式的服务端由外部管理，`covel:restart-server` 返回 `{ ok: false, port, error }`，不会重启服务端或刷新 Vite 页面。在终端重启 `pnpm dev`，再按需刷新页面。
- 卸载插件仍然需要重启，才能卸掉已发现的代码。卸载不会删除插件已保存的会话数据。

**生成的世界文件**

- 生成、修订和翻译的世界文件先写进隐藏的暂存目录。完整副本通过与 ZIP 安装相同的包预检后才发布：清单和世界数据读回不得有错误，且不读取本地覆盖。
- 这项包预检不要求玩家启用接收插件；会话数据的契约检查仍由会话预检负责。
- 已有的包和数据库里的身份都保留。ID 冲突或激活失败通过一条 SSE error 事件报告。
- 激活失败时，只删除这次请求创建的包。

**桌面端的目录导入**

- 同样先校验暂存副本，再发布。
- 清单是链接、复制失败，或者目标在源目录里面，都会被拒绝，不会留下装了一半的包。
- 世界和插件的发现会跳过隐藏的暂存目录。

**安装目录**

- 安装和发现共用 `COVEL_USER_WORLDS_DIR` 和 `COVEL_USER_PLUGINS_DIR`。
- 默认是 `COVEL_HOME`（没有设置时是 `~/.covel`）下的 `worlds/` 和 `plugins/`。
- Docker Compose 把这两个目录保存在 `appdata` 卷里。桌面端的路径仍由桌面壳决定。

**向量配置**

`VECTOR_BACKEND=none` 会关闭：

- 自动的 embedding 模型锁定；
- 语义记忆的写入；
- 向量召回和归档搜索。

关键词记忆仍然可用，已有的 embedding 会保留。记忆子系统之外，显式发起的 provider embedding 请求不受影响。

### 社区插件待授权状态

创建会话时，玩家选择的社区插件 ID 会保留下来。

`GET /api/sessions/:id/plugins` 的条目有一个可选字段 `approvalRequired`：

- 插件已被选择，但当前会话还没有执行授权时，它是 `true`，同时 `active` 仍是 `false`。
- 前端应该明确显示“已暂停”，并调用现有的启用和审批接口重新授权。不要把它当成玩家取消了选择。
- 授权不会在服务器进程重启后保留。

### GET /api/sessions/:id/plugin-diagnostics

返回插件注册情况的只读快照，以及当前会话最近的服务调用。读取它不会激活 entry，也不会执行插件代码。

- 鉴权与其他会话端点相同，响应阶段还会再核对一次会话实例。
- 查询参数 `pluginId` 可选，按精确的包 ID 筛选插件。结果包含它作为调用方或提供方的调用记录。
- 响应带 `Cache-Control: no-store`。

| 状态码 | 什么时候              |
| ------ | --------------------- |
| 404    | `pluginId` 是未知插件 |
| 400    | 查询参数非法          |

**响应**

返回 `PluginDiagnosticsSnapshot`（`@covel/shared`）：

| 字段               | 说明                                                                |
| ------------------ | ------------------------------------------------------------------- |
| `sessionId`        | 所属会话                                                            |
| `capturedAt`       | 快照时间                                                            |
| `plugins[]`        | 每个插件的状态和注册项，见下                                        |
| `calls[]`          | 最近的服务调用，见下                                                |
| `extensionCalls[]` | 按扩展点和提供方汇总的调用数，见下                                  |
| `history`          | `{ "scope": "process", "limit": 100 }`，说明 `calls[]` 的范围，见下 |

**`plugins[]`**

每一项有 `pluginId`、`source`、`active`、`hostState`、`sessionState`、`serverCodeApproved`、`runtimeIds`、`registrations`、`commands`，以及可选的 `autoAdded`、`rejection`、`approvalRequired`、`error`、`registrationError`。状态和依赖结果与会话插件列表用的是同一套只读解析。

- `hostState`：entry 在整个进程里的发布状态。
- `sessionState`：`active | inactive | approval-required | rejected`。
- `serverCodeApproved`：按当前会话的实时授权算出。
- 进程里已加载，不代表这个会话获准运行它。撤销授权也不会销毁其他会话共用的 entry。
- `error`：只给固定的说明文字。
- `registrationError`：`{ code: "plugin_registration_invalid", registration }`。只来自宿主能识别的注册错误类型，不从错误字符串推断，也不带原始异常。

`registrations` 列出实际注册的内容：

| 字段           | 内容                           |
| -------------- | ------------------------------ |
| `tools[]`      | 工具名                         |
| `hooks[]`      | `{ id, event }`                |
| `actions[]`    | RPC action 名                  |
| `services[]`   | `{ name, contract }`           |
| `extensions[]` | `{ point, id, order?, slot? }` |

只有在当前会话里活跃、已获批准、并且宿主状态不是 error 的包，才返回实际注册项。其余的包这里是空的。

`commands[]` 是声明的命令 `{ name, action, registered }`。`registered` 表示这个 action 是否在上面的注册表里。它不代替执行时的权限检查。

**`calls[]`**

每条记录有：

- `callId`，可选的 `parentCallId` / `turnId` / `runtimeId`；
- `callerPluginId`、`providerPluginId`、`name`、`contract`；
- `completedAt`、`durationMs`；
- `outcome`：`success` / `timeout` / `cancelled` / `error`；
- 可选的 `errorCode`，取自一组固定分类。最终输出校验失败和归属校验失败都是 `output-validation`；
- 扩展调用另带 `extension: { point, id, slot? }`，来自注册项。

**`extensionCalls[]`**

按 `point` 和 `providerPluginId` 汇总，含 `total / success / error / timeout / cancelled`。

- 汇总的是本次返回的同一批 `calls`，不是整个生命周期的累计值。
- 缓存命中不增加计数。
- 没有找到可用的提供者时，没有调用记录。
- skip 和 fail-turn 都只把实际的失败记一次。

**`history` 和调用记录的范围**

- 整个进程最多保留 500 条已完成的调用。
- 按当前会话实例筛选后，倒序返回最多 100 条。
- 记录不在进程之间共享，也不持久化。
- 调用方通过准入之前的失败，不写入这个会话的历史。
- 记录里没有输入、输出、原始错误、凭据或私有的会话范围。
- 用同一个 ID 重建的会话，看不到旧会话的历史。
- 请求没有匹配到已注册的描述符时，服务标识显示为 `<unavailable>`，避免把任意请求内容复制进来。
- 可显示的诊断字符串最多 256 个 UTF-16 单元，截断时以 `...[truncated]` 结尾。内部匹配会话时仍用完整的身份。

> [!NOTE]
> 这个窗口用于开发诊断，不是完整的审计日志。

**与持久 trace 的关系**

- 有实际回合 emitter 的扩展调用、压缩和 function service 调用，另外通过 `plugin.service.completed` 写入持久 trace。
- 这条 trace 复用 callId、父调用、traceId 和回合关联。服务器等 trace 写入尝试完成后才返回。
- trace 存储失败不改变调用结果。provider 的耗时不含 trace 的读写时间。
- 没有回合 emitter 的 UI 后台投影只进入进程内的窗口，不会伪造一个回合。

**`/plugins` 命令**

框架的命令目录里有 `/plugins [pluginId]`，用来打开这份诊断：

| 项目   | 值                                                                    |
| ------ | --------------------------------------------------------------------- |
| ID     | `framework:plugins`                                                   |
| action | `slash-plugins`                                                       |
| 参数   | 可选字符串 `pluginId`；不带参数时查看全部安装包                       |
| 执行   | `POST /api/sessions/:id/plugin-rpc`，`kind: "command"`                |
| 返回   | `result.clientAction: { type: "open-plugin-diagnostics", pluginId? }` |

- 普通的 action 请求不能代替这个命令上下文。
- 命令不触发玩家回合，也不调用模型。
- Web 客户端收到后打开 `/debug` 的 `view=plugins`，保留当前的 `sid` 和可选的 `pluginId`。
- 调试页的 `view` 支持 `traces` / `data` / `cost` / `plugins`，缺省是 `traces`。插件筛选只在 `plugins` 视图里生效。

### Session UI projections

**`GET /api/sessions/:id/ui-slots`** 返回 `{ items: UiSlotSnapshot[] }`，是界面各个 slot 当前要显示的值。

可选的查询参数：

| 参数     | 说明                                               |
| -------- | -------------------------------------------------- |
| `prefix` | slot 名的前缀，例如 `stage.`                       |
| `slot`   | 一个确切的、受支持的 slot 名；未知的名字返回 `400` |
| `key`    | 确切的角色 ID，用于 `character.visual@1`           |

每个快照是 `{ slot, key?, value, revision }`：

- `revision` 用来标识这个值。客户端不能把它当成先后顺序的计数器。
- 缓存不存在时，按需从已提交的数据算出来。
- 带 key 的值被移除后，表示为 `value: null`。

**`GET /api/sessions/:id/media/image-flow`** 返回 `{ flow: null | { pluginId, entryRuntimeId, assetRuntimeIds } }`，告诉界面当前由哪个插件的哪些 runtime 负责生成图片。

- `media.image-flow@1` 扩展给每个提供者 500 ms 的时间，失败的提供者被跳过。
- 提供者返回的 runtime ID 必须属于它自己的插件。

**AI 世界生成**

- 写完 manifest 后，如果 ID 已经存在，就给它分配一个可用的后缀。
- 局部校验失败时，修正请求带上一份答案和校验错误。
- 输出被截断，或者模型流缺少完成事件时，立即报告错误。残缺的内容不会被当成完整的包继续重写。
- 最终保存时仍有原子的冲突检查，防止生成期间新出现的同名世界被覆盖。
- 同一服务端的生成、修订和翻译共用一个互斥标记，覆盖整个 SSE 生命周期和清理阶段。忙时新请求立即返回 `429 operation_in_progress`，不调用模型；结束或失败后释放。
- 这个标记不阻止编辑和删除。保存仍须取得世界操作锁并重新核对：生成不能覆盖已有 ID，修订不能覆盖模型等待期间的修改，翻译不能写进已删除或替换的包。

**世界数据的语言覆盖**

- 翻译嵌套的对象列表时，世界数据的语言覆盖遵守每个 source 的 `localeArrayKeys`。
- preflight、导入、同步和翻译端点共用这套按 key 匹配的规则。主列表重新排序，不会把带 key 的翻译配给别的条目。

<a id="auto-advance"></a>

### 自动推进与会话设置

对 agent，只读取通过 `submit-output` 接受、经过提交 Hook 并实际保存的 `yield`。被拒绝的 `continue`、取消、失败提交和子 agent 的输出都不安排下一轮。前端正文逐段显示不启动也不延迟自动推进。

`POST /api/sessions` 和 `PATCH /api/sessions/:id` 接受可选的 `autoAdvanceLimit`。GET、创建与 PATCH 响应都返回生效的数值。

| 字段               | 默认值 | 可接受值                | 生效时机         |
| ------------------ | ------ | ----------------------- | ---------------- |
| `autoAdvanceLimit` | `3`    | 整数 `0`–`10`；`0` 关闭 | 下一次接受的输入 |

负数、小数、超限值、字符串和 `null` 返回 400。值保存在会话 metadata；PATCH 只合并这项设置，保留身份、权限和其他设置。快照、分支与浏览器 checkpoint 保存它，不保存正在推进的次数或剩余额度。

一次 `/actions` 输入可包含根执行和若干自动执行；开场也可以请求推进，setup 本身不能。每个执行独立提交。新的输入只有在通过只读准入校验、鉴权和批准预检后，才撤销旧请求的后续推进资格；正在运行的普通根执行继续，正在等待或执行的自动轮会停止。自动轮遇到未回答的表单、选择、确认、挂起，或会话失效、权限/插件批准不足时交还玩家。重复的已提交 `inputMessageId`、无效或已回答的交互提交会被拒绝，不影响正在推进的请求。输入和回答仍在会话锁内重新校验。

Stop 作用于整个请求，包含两轮之间的等待。未开始的自动轮不产生失败回合；已经提交的故事保留。`GET /api/sessions/:id/execution` 在轮间等待仍返回 `running`，可带[协议中的 `advance`](./protocol.md#auto-advance-events)。刷新只观察，不根据历史 `continue` 重启。全轮重试、runtime 重试和挂起恢复只执行一次，保留系统动作、逻辑回合号和输入身份；它们没有新的自动预算。客户端仍不能提交 `source: system`。

<a id="orchestration-settings"></a>

## 会话编排设置

`GET /api/sessions/:id/orchestration` 返回 `{settings, policies, status}`。settings 是规范化的 `metadata.orchestration`；`turnPolicy?: {pluginId, name}`，`maxActors` 默认 4，`maxSubagentCalls` 默认 16。policies 是 `{pluginId, name, label, status: available|paused|unavailable}[]`；只枚举本会话已授权、启用的已注册服务，不运行服务或导入未批准代码。保存但失效的选择作为 unavailable 保留。总状态为 `selected`、`unique`、`missing`、`ambiguous` 或 `paused`。

`PATCH /api/sessions/:id/orchestration` 只接受这三个设置字段；`turnPolicy: null` 清除选择，省略字段不变。`maxActors` 必须为 0–16 整数，`maxSubagentCalls` 为 0–64 整数。未知字段、无效数字或新选择不属于会话已知提供方时返回 400，完全不修改。只改名额时保留失效选择。选择不激活、不批准插件。

两个路由使用现有 host-profile / session-owner 守卫。PATCH 经 settle 屏障和会话锁，在锁内逐字段合并子树，保留其他 metadata。编辑影响下一次执行。设置随正常存储、snapshot/fork 和 BrowserVault/checkpoint 保存；运行中的累计计数属于 continuation，不属于设置。

```json
{
  "turnPolicy": { "pluginId": "conversation", "name": "ensemble" },
  "maxActors": 2,
  "maxSubagentCalls": 8
}
```

## 创建身份

`POST /api/sessions` 接受可选的 `seatRole: player | host | spectator`，可与 autoAdvanceLimit 一起提交。省略保持原玩家座位；另两种身份从空角色绑定开始。未知值、非字符串和 null 返回 400，不创建会话。仍先经过 session.create 的 host-profile 授权以及世界/内容语言校验。此字段只影响新会话的游戏动作，不授予 owner/operator 权限，不接受任意 seats 数组或 system 来源。主持人和观众通过动作 API 提交时，须带创建响应中返回的座位 ID；省略 seatId 仍只查找人类玩家主座位。普通客户端会自动携带。

会话页面的 `capabilities` 原样保留在 `/api/ui-specs` 的 `view` 中，并沿用当前会话的可运行插件过滤。资源在返回 GET、HEAD 或 304 前核对索引长度和 SHA-256，使用同一次有界读取的已验证缓冲区响应。页面请求由认证宿主调用已有行动、交互、runtime RPC 和停止入口；修改和审批授权在凭据读取后、HTTP 派发前核对当前租约。不新增 iframe HTTP 权限或发现端点。参数、租约、准入与安全结果见[页面请求与安全结果](./ui-panels.md#页面请求与安全结果)。

## 沙箱区域声明与宿主转发

既有 `GET /api/ui-specs` 的 `view` 数组保留可选 `composer`（只有 `false`）和 `capabilities`。没有新增发现或写入端点。授权宿主转发行动、回答和所属手动 runtime；服务端鉴权、审批、提案校验与提交不变。停止与所属面板导航也受单独授权。失效只回退该页面，晚到结果丢弃；见[页面中的输入框](./ui-panels.md#页面中的输入框)。现有 action/command RPC 的只读契约不变。
