# 包边界：谁需要知道哪个库

这一页说明 `packages/` 下每个库负责什么、谁在用它。要给框架加一个跨包依赖，或者拿不准一段代码该放进哪个包，先读这一页。写插件的人只需要看第一张表的第一行。

Covel 是模块化单体：一个仓库、一起发布，内部分成若干包。`packages/` 里的包大多只是工作区内部的边界，不单独发布。判断一个库为什么存在，看两点：它负责什么，谁在调用它。

> [!IMPORTANT]
> 唯一面向独立插件作者打包的库是 `@covel/plugin-handlers-utils`。它产出 `dist` 和类型声明文件，工作区内部也从这份 `dist` 读取它。
>
> 所以构建产物比源码旧的时候（例如拉取了新提交却没有重新 `pnpm install`），导入新名字的插件会加载失败。
>
> - 开发服务端每次启动进程时会检查并重新构建（`scripts/ensure-plugin-sdk.mjs`）。
> - Turbo 会先完成 SDK 构建，再运行它自己的 lint 和测试。SDK 测试经 `shared` 读取自己的 `dist` 声明，所以只有依赖包的 `^build` 顺序还不够。
> - 单独运行某个包的测试之前，仍然要手动执行 `pnpm --filter @covel/plugin-handlers-utils build`。

其余的库主要由应用和框架在工作区内组合使用。`pnpm test:docs:packages` 按包合并读取文档的测试文件，包括 SDK README 的 peer 版本和导出子路径同步检查，以及声明式示例的公共准入与信任验证，每个包只启动一次测试运行器；具体范围见[命令](./commands.md#documentation-only-changes)。

`@covel/store/player-archive` 导出浏览器可用的玩家归档 schema 和投影。服务端与 BrowserVault 共用它，不会把数据库驱动打进浏览器，也不会把完整 checkpoint 放进下载文件。

## 三条使用路径

| 使用者                           | 应接触的入口                                                                                                                           | 不需要接触的实现                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 插件作者                         | `@covel/plugin-handlers-utils` 的公开 SDK 类型与辅助函数；运行时注入的 `PluginAPI`、`toolkit` 和受限的 `FunctionStoreView`             | `runtime`、`store`、`tools`、`shared` 的内部入口。`tools` 依赖 SDK 并实现宿主侧工具注册与执行，作者经注入的 `toolkit.tool` 定义工具。 |
| 应用宿主（server、desktop、web） | 按职责组合 `plugin-loader`、`runtime`、`store`、`memory`、`approval`、`events`、`context` 等；选择实际后端并提供资源、会话锁及提交策略 | 插件作者的业务逻辑。执行返回值本身不负责持久化，宿主必须提交执行计划。                                                                |
| 框架内部与开发工具               | `shared` 领域契约及各包的内部模块；`plugin-test-utils` 用于插件单元测试，`test-runtime` 用于隔离运行 runtime cases                     | 不应把测试运行器视作完整 HTTP 服务。它与 server 共用默认工具及静态工具审批策略，但 store、LLM、事件目录等资源由测试环境提供。         |

插件作者的 SDK 和宿主的实现是分开的：

- `plugin-handlers-utils` 不依赖任何私有的工作区包。
- `shared` 保存框架各层共用的 DTO 和 schema。
- `tools` 实现 SDK 所描述的工具协议。
- `plugin-loader` 依赖 SDK 和 `zod`。导入插件的 entry、handler 或 guard 之前，它先登记插件目录（`provideHostModules`）；这个目录里的模块 `import` 这两个包时，解析到宿主的那份。内置插件和安装的插件走同一条路，插件不用自带这两个包。

详见[插件契约](../reference/plugins.md)和[工具](../reference/tools.md)。

Web 的 `build:e2e` 是独立的 Turbo 内容缓存任务，输出到 `dist/web-e2e`，供浏览器测试的生产预览复用；不替代正式 Web 或桌面构建。源码、Vite 配置、根环境文件和 `VITE_*` 参与输入计算，预览端口只影响启动时代理。

## 每个包的实际责任

| 包                      | 谁需要知道它                                                 | 保留这个边界的理由                                                                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-handlers-utils` | 插件作者、实现作者协议的宿主代码                             | 唯一可独立打包的作者 SDK；拥有 `PluginAPI`、handler/context、proposal、显式工具结果和辅助函数契约。                                                                                                                                                                         |
| `shared`                | 框架包与应用                                                 | Covel 领域记录、事件、schema 和跨层协议的共同类型所有者；不是插件作者的第二套 SDK。                                                                                                                                                                                         |
| `plugin-loader`         | server 与开发测试工具                                        | 从 Node 文件系统发现、校验和加载插件包，保持插件目录及 manifest 协议的单一实现。                                                                                                                                                                                            |
| `runtime`               | server 与 `test-runtime`                                     | 调度、执行、挂起/恢复、效果提交及生命周期组成一个 Covel 内核；宿主通过其执行和提交 API 连接持久化。                                                                                                                                                                         |
| `tools`                 | server、runtime、`test-runtime`                              | 宿主侧工具定义校验、注册、执行和内置工具装配；依赖作者 SDK 的工具结果契约。默认内置集由 `createDefaultToolRegistry` 构造。                                                                                                                                                  |
| `approval`              | server、runtime、`test-runtime`                              | 两种不同授权机制共享一个小包：`createDefaultToolApprovalPipeline` 是工具来源的静态 allow/deny 策略；`createRpcApprovalGate` 是会话范围内交互式 Plugin RPC 授权状态。前者不持久化玩家批准，后者由宿主负责 HTTP 决策流程。                                                    |
| `context`               | runtime、server 压缩/生成流程                                | prompt、历史、插件注入数据和 token budget 的组装。常用入口只有异步 `await buildContext(params)`，按输入自行决定是否读取 store；独立 prompt 目录用 `createPromptLoader(root)` 注入。                                                                                         |
| `events`                | server 订阅层、runtime、插件注册流程                         | Covel 事件总线、重放、可选持久化和 transport 接口；内部 RingBuffer 不属于消费方 API。                                                                                                                                                                                       |
| `store`                 | server、runtime、memory、浏览器同步                          | 领域持久化契约与 Memory/SQLite/PostgreSQL 后端（`/indexeddb` 只提供浏览器侧的媒体缓存）。根入口承载契约、工厂和跨后端操作；具体后端工厂从 `/memory`、`/sqlite`、`/postgres`、`/indexeddb` 导入，浏览器同步和向量能力也有专用子入口。                                        |
| `memory`                | server 装配，runtime 通过注入接口使用                        | recall、archival、BM25/向量检索及增量索引；不配置 embedding 模型时全部走 BM25，排序实现来自 `plugin-handlers-utils` 的 `rankTexts`，插件用的是同一份。每个 `createMemorySystem` 实例拥有自己的后台任务集合、`pendingTaskCount()` 与 `drain()`；宿主停止生产者后排空该实例。 |
| `ai-provider`           | server 的模型配置、runtime gateway、`test-runtime` live 模式 | 模型选择、provider 协议及媒体 wire 的集中适配；具体 provider 不进入插件作者 API。                                                                                                                                                                                           |
| `create`                | server 世界生成路由                                          | 可注入 LLM 的世界内容生成与验证，显式 `writeWorldPackage` 导出文件；数据库消费者直接使用生成结果。                                                                                                                                                                          |
| `settings`              | web 设置面板与持久化 adapter                                 | 设置项注册、校验、订阅和持久化抽象；宿主提供实际 IPC/HTTP transport。                                                                                                                                                                                                       |
| `plugin-test-utils`     | 插件单元与集成测试                                           | 受限上下文、mock，以及复用真实执行和事务提交的工具集成测试入口；不启动完整 HTTP server。                                                                                                                                                                                    |
| `test-runtime`          | 插件开发者运行 runtime cases                                 | 使用隔离 store 与 mock/live gateway 调用真实 runtime 的开发 CLI；复用默认工具集和静态审批策略，但不覆盖 HTTP 路由、生产事件目录或部署锁。                                                                                                                                   |

`approval`、`context`、`events`、`create`、`settings` 这些小包，各自有明确的使用者和独立的责任。

- 不要因为一个包体量小或只在开发时用，就把它并进 `runtime`。
- 也不要为了“看起来通用”而增加只做转发的包。

**依赖方向。** `plugin-handlers-utils` 是依赖图的根，不依赖任何工作区包。`shared` 紧挨在它上面。`@covel/server` 组合所有功能包。精确的依赖边写在各包的 `package.json` 里，`pnpm check:boundaries` 检查公开入口和依赖方向。 SQLite 向量扩展 `sqlite-vec` 由 `store` 直接声明，根包不重复提供。

`shared` 的窄入口 `@covel/shared/plugin-page` 使用直接依赖 `parse5` 准备 URL 页面：按 HTML 解析结果注入桥并设置脚本的匿名 CORS，保留其余原始文本。文件读取与响应头仍由 server 的资源路由负责；Web 和桌面壳无需加载这个解析器。

常规依赖更新只采用发布满七天的正式版；等待期、精确安全版本例外、`blockExoticSubdeps: true`，以及跨工作区共享依赖的 `catalog:` 单一来源都由 [`pnpm-workspace.yaml`](../../pnpm-workspace.yaml) 管理（工作区清单和带工具模板以 `"catalog:"` 引用，由 `scripts/tests/workspace-conventions.test.mjs` 强制校验）。其余版本声明以各包的 `package.json` 和 `mise.toml` 为准，解析结果以 `pnpm-lock.yaml` 为准。升级时同步工作区与工具模板，保留 overrides 的消费方范围，并用[现有检查](./commands.md)验证兼容性。

开发依赖 Fallow 的安全更新同时覆盖分析器、类型分析包和各平台二进制包。它在分析仓库配置时必须把文件读取和路径探测限制在项目根目录内；精确版本的等待期例外不放宽其他依赖的更新规则。

工作区使用 TypeScript 稳定版 7.0.2。Zod、作者 SDK 的 peer dependency 和带工具模板的最低版本统一为 4.6.7；它修复了 TypeScript 7.1 对递归 JSON 类型的循环推断报错。JSON 的校验、可选字段和只读语义不变。Nightly 和 tsrs 的兼容性验证不替代稳定版类型检查门禁。

### shared 总入口已冻结

`@covel/shared` 的根入口（`packages/shared/src/index.ts`）不再增加导出，只会缩小。新模块、新类型和新 schema 一律放进按领域命名的子入口，在 `packages/shared/package.json` 的 `exports` 里登记；老名字继续走根入口，不为迁移而批量改导入，某个包因别的原因大改时再顺手迁移。

子入口的名字沿用根入口原有的分段：`protocol`（SSE 事件、API 传输 DTO）、`manifest`（插件与 runtime 清单 schema、调度 IR）、`world`（世界 schema、世界数据目标）、`llm`（槽位、模型绑定、provider 协议、请求追踪）、`env`、`theme`，以及已有的 `plugin-runtime` 等。子入口在第一个包外使用者出现时才创建，因为 `pnpm check:boundaries` 要求每个导出入口至少有一个包外消费方。同一个模块不要既经 `export *` 进根入口、又进子入口。

冻结由 `scripts/check-package-boundaries.mjs` 执行（`pnpm check` 和 `pnpm check:boundaries` 都包含它）：脚本按语法读出根入口的全部导出名，展开 `export *` 指向的相对模块，与提交在仓库里的清单 `packages/shared/root-exports.baseline.txt` 比较。

- 根入口多出名字，包括往已被 `export *` 转出的模块里加名字，检查失败，并提示改用子入口。
- 根入口少了名字，检查同样失败，直到运行 `node scripts/shared-barrel-baseline.mjs --update` 把清单缩小；该命令在出现新增名字时拒绝写入。
- 把导出移到子入口或重命名，也按“少一个、多一个”处理：先把新名字放进子入口，再从根入口删掉旧名字并更新清单。

## 宿主组合的关键边界

宿主指把这些包装配起来运行的应用：server、desktop、web。

### 两个独立的站点

- 官网 `apps/site` 是独立的静态站点。它不依赖任何工作区包，也不进入 Web 或桌面的构建。
  玩法和世界创作示例使用独立的 HTML 组件，参考应用布局，但不引入会话状态或运行时。文案、图片路径和语言列表可分别编辑；示例跟随官网语言和亮暗主题。轮播展示视觉小说、跑团冒险、长篇叙事和生存沙盒四种体验；它们是插件与世界设定的示范组合，不是互斥的引擎模式。多语言作为所有玩法共享的特性单独展示。每个场景按世界实际插件组合分三步演示，并联动高亮对应插件；自定义世界面板归属世界维度，示例结果不执行真实插件。首页以插件系统和世界包为核心，分别介绍应用内生成与工作区 Agent Skills，并附轻量的社区目录入口。插件体验区提供浏览器内的掷骰、任务、关系与图鉴交互，不执行插件或保存会话。吸顶快捷导航通向各章节；下载文件与安装说明集中在一个下载区，系统识别只标注推荐平台。官网测试会读取内置组合、世界的 `plugins` 选择与实际数据，以及插件和 runtime 声明；这些文件也纳入 Turbo 测试缓存输入。维护入口见 [官网 README](../../apps/site/README.md)。
- 文档站 `apps/docs` 同样独立。它用 VitePress 把 `docs/` 的页面构建成静态站点，发布在官网的 `docs/` 路径下。两个站点由独立的 Turbo 任务并行构建，分别缓存；文档内容和 `SITE_BASE` 等实际输入参与缓存计算，最后才组装发布目录。
- 演示片 `apps/showcase` 也是独立的发布目标，不进入任何构建产物。它用代码绘制一部按帧确定渲染的演示动画，产出 README 动图与功能示意图（中英文各一套）以及官网视频的源片；维护命令见 [showcase README](../../apps/showcase/README.md)。
- 文档图表使用 Mermaid 12，需要支持 ES2024 的浏览器（Safari 17.4+）。Mermaid 只属于文档站，不进入 Web 或桌面应用。
- 应用自己的 `/` 直接跳到世界列表。

### 桌面壳

桌面壳直接依赖 Zod 来校验本地保存的窗口状态。窗口的位置和大小属于 Electron 宿主，不作为共享的领域 schema 暴露。

主进程通过 `@covel/shared/locale`、`@covel/shared/provider-keys` 和 `@covel/shared/system-proxy-ipc` 读取共享辅助函数。这些公开入口不经过 shared 总入口，不把主题 CSS 校验及其解析器带进主进程；主题校验仍由 shared 拥有并供服务端使用。

桌面壳访问 sidecar 的 HTTP 客户端直接依赖 npm Undici，不使用 Electron 内置的 `fetch`。`ai-provider` 的出站传输也显式依赖 npm Undici；升级 Node 或 Electron 不会替换这两处依赖。主进程的 ESM 构建保留原生 `require` 桥接，让打包进去的 Undici 能加载 Node 内置模块。

这些桌面壳依赖在 `apps/desktop/package.json` 中列为开发依赖，因为它们已进入 main/preload bundle；安装包不再另带一份桌面 `node_modules`。服务端拥有独立、完整的运行依赖，包含加载社区 TypeScript 插件需要的 `tsx` / esbuild 和公开 SDK。裁剪边界见[桌面打包](./desktop-packaging.md#staging-目录的规则)。

桌面后端始终使用安装包自身的 Electron 可执行文件，以 RunAsNode 在独立子进程中运行；没有独立 Node 下载器、额外运行时或模式选择配置。玩家不需要安装 Node，启动、就绪、系统代理和关闭仍走原有子进程 IPC。构建与启动校验以及平台验收要求见[桌面打包](./desktop-packaging.md#后端运行时)，内嵌 Node 的安全边界见[安全](./security.md#运行时和-http-客户端更新)。`@electron/asar` 只作为桌面的开发依赖，用来校验产物内的主进程文件，不进入玩家运行时。

### 部署形态只在宿主里决定

server 启动时把部署档位、实际存储和令牌合成一份宿主配置（`apps/server/src/host-profile.ts`，规则见[安全边界](./security.md#host-profile)），之后只问它。核心包不读这些部署变量：

- `ai-provider` 的局域网豁免和“不属于会话的请求能否用社区插件的 wire”，由宿主在启动时通过 `configureProviderHostPolicy` 传入；没有宿主传入时（工具、测试）按单用户的 `self` 处理。
- `shared` 只保留这些变量的登记和解析。服务端设置是否采用玩家存的值，由宿主传 `playerWritable` 决定。
- 桌面壳启动 server 时固定传 `DEPLOYMENT_TIER=self`。

### 执行之后必须提交

一次执行先通过 `executeTurn(...)` 或 `resumeSuspendedRuntime(...)` 得到 `{ result, commit }`：

| 字段     | 是什么                   | 说明                                                                                       |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------ |
| `result` | 可以传给客户端的业务结果 | 已经去掉各层 runtime result 的 `pendingProposals`。`RuntimeResult.output` 里也只有业务数据 |
| `commit` | 只交给宿主的提交计划     | 包含顶层和递归的结果、journal、suspensions、hook scope、schema、setup 和时钟信息           |

缓冲的写入保留在 `commit.results[].pendingProposals` 里，不藏在 output 上。宿主在会话锁内提交这份计划，不需要自己拼装这些内部数据：

```ts
const execution = await executeTurn(input, manifests, deps);
const { result } = execution;
await commitExecution({
  execution,
  store: deps.store,
  completion: {
    kind: "turn",
    turnId: result.turnId,
    durationMs: result.durationMs,
  },
  // A host with a job queue passes its own; see the protocol page.
  enqueueReleasedJobsInTx: refuseReleasedJobs,
});
```

- 恢复执行同样把整个 `execution` 交给 `commitExecution`，完成策略选 `kind: "resume"`。
- 拿到执行之后决定不提交（例如提交前发现会话已暂停），就调用 `abandonExecution({ execution, store })`。否则这次执行的 `turn_results` 行一直停在 `pending`，看起来像崩溃。
- 提交事务，以及提交之后的通知、快照、记忆调度，分别遵守[事务契约](../reference/transactions.md)。

> [!WARNING]
> 工具调用成功，不代表 proposal 已经保存。只有提交成功才算保存。

### server 和测试运行器共用的部分

server 与 `test-runtime` 都使用 `createDefaultToolRegistry({ store, eventDirectory })` 和 `createDefaultToolApprovalPipeline()`，所以默认工具的名称和来源策略一致。差别在资源：

| 宿主           | 注入什么                                                 |
| -------------- | -------------------------------------------------------- |
| server         | 实际的事件 schema、角色能力、持久化资源和交互式 RPC 审批 |
| `test-runtime` | 隔离的资源和 mock gateway                                |

工具返回 `{ kind: "covel.tool-result", content, pendingProposals, emittedEvents? }` 时，宿主先分离并验证其中的效果，再把正文交给模型。不产生效果的纯工具可以直接返回正文。详见[工具契约](../reference/tools.md)。

### memory 与 create

- memory 统一的 `search` 入口负责复用 query embedding 和跨来源排名。tools 只负责把结果转换成展示的形式。
- `createWorld` 返回经过验证的、可移植的内容。`writeWorldPackage` 负责可选的文件导出。数据库和“仅返回”模式直接使用生成的结果。
- memory 的后台队列属于 `MemorySystem` 实例，不是进程全局的队列。
- 向量增量索引的游标和内容哈希保存在专门的 `vector_index_progress` 表。它是可以重建的派生索引状态，不占用插件数据的命名空间。
- memory 使用 store 的窄能力接口。server 选择 embedding、跨进程锁、恢复任务，以及关闭时的 drain 策略。

详见[事务](../reference/transactions.md)和[世界数据](../reference/world-data.md)。

### context 的 prompt loader

prompt loader 也按实例划分：

- 共享的模板用默认的 `loadPrompt`。
- 另一个模板目录通过 `createPromptLoader(root)` 注入，查找顺序和 `loadPrompt` 相同。插件不用它：插件的模板用 SDK 里的同名加载器，只读 English 和简体中文两份。
- 包的公开入口不导出进程级的 `setPromptsRoot`。
- `buildContext` 通过同一条异步路径组装提示词，按输入声明读取插件数据。

详见 [prompt 结构](../reference/prompt-structure.md)。

### 作者 SDK 里放了什么

独立的插件 SDK 拥有这些实现，宿主包只是重新导出同一份：

- locale 解析、token 估算、维度的校验与实例化。`@covel/shared` 重新导出这些定义。
- 维度提供者从 `@covel/plugin-handlers-utils/dimensions` 导入。插件不到 shared 包里去取这些操作。
- 条件规则从 `@covel/plugin-handlers-utils/conditions` 导入路径读取、比较和运算符识别，数据来源与组合规则由插件提供。内置与安装的社区插件都使用宿主提供的子入口，见[条件辅助函数](../reference/extension-points.md#condition-helpers)。
- 骰式和判定系统从 `@covel/plugin-handlers-utils/dice` 导入。`dice-check` 和 `tabletop-rules` 共用它，不再各自复制规则，见[骰子与判定系统](../reference/extension-points.md#dice-helpers)。
- UI 工具工厂和角色字段校验也在 SDK 里。
- 按 locale 读取文件的功能单独放在只能在 Node 里用的 `/prompts` 入口，根入口保持可以在浏览器里使用。
- 宿主包重新导出的内容包括工具校验的错误类。`shared` 还重新导出 SDK 的 `ToolError`、固定错误码、`ToolModelView` 和 `ReviewAgentOutputPayload`；runtime 从 `shared` 导入错误、模型视图和输出审核类型，从 `tools` 读取工具辅助函数的类型，不直接导入 SDK。

## 开发阶段的兼容范围

Covel 还在早期开发，只针对当前的契约。改一个契约时，生产者和消费方一起改，不保留旧入口的别名，也不做双写。现在的规则是：

- 作者使用可打包的 SDK。
- 具体的 store 后端从它的子入口导入。
- 调用 context 必须写 `await buildContext`。
- 宿主必须保留并提交执行计划。
- 工具的效果必须通过显式结果和 `pendingProposals` 传递。
- 测试 fixture 和插件代码按同样的规则更新。

> [!WARNING]
> 这些库目前没有跨版本的持久化迁移承诺。store schema 或向量进度表变化时，受影响的开发数据需要重新创建。不要把“旧数据还能读”或“旧入口还能用”当作保证。

`pnpm check:boundaries` 检查生产源码的公开入口、依赖声明和包的方向。它还要求 `packages/*` 的每个导出入口有包外的源码使用者（包括测试、脚手架和脚本），或者在检查脚本中写明保留理由。需要新的跨包依赖时，连同这一页的责任划分一起评审。它还检查测试和配置用相对路径引用其他工作区文件时，Turbo 的 `lint` / `test` 缓存是否覆盖这些文件（见[命令](./commands.md)）。

测试同样只经包入口使用别的工作区。一个包要给别的工作区的测试提供 fixture 或辅助函数时，在 `package.json` 的 `exports` 里加 `./testing` 子入口，指向 `src/testing.ts`，由它重新导出这些辅助函数，并注明只供测试使用。例如 `@covel/store/testing` 提供跨后端契约测试用的记录构造函数，`@covel/ai-provider/testing` 提供在测试之间重置出站代理状态的函数。导入它的测试包把这个包列为依赖（测试专用时列为开发依赖）。`./testing` 入口同样要有包外的使用者，生产源码不能导入它。只能被测试用到的内部实现不要放进 `./testing`。

`pnpm check:boundaries` 也扫描测试、fixture、配置和脚本：它们不能用相对路径导入或 `vi.mock()` 另一个 `apps/*`、`packages/*` 工作区的文件。内置插件不在此列，因为插件没有包入口，测试按路径加载插件模块。剩下的例外写在检查脚本的允许列表里，每条注明理由，例如 mock 包内部的出站传输模块，或者 `runtime` 测试导入会造成依赖环的 `test-runtime`。不再出现的条目会让检查失败，所以列表只会缩小。

独立运行 `pnpm check:boundaries` 时也会测试它的解析器；完整的 `pnpm check` 直接运行边界扫描，再由 `check:scripts` 运行解析器测试，避免重复执行。

`test-runtime` 主要提供 CLI。它唯一的导入入口 `@covel/test-runtime/runtime-loading` 让插件测试按 CLI 的方式加载 runtime；`runtime` 自己的测试不能依赖它，否则会形成依赖环。用 `pnpm test:runtime` 运行 runtime cases；`pnpm plugin:extract <dir>` 在作者本机执行入口工厂，记录注册并同步声明，纯文本改写由 `plugin-loader` 负责。

网页端从 SettingsStore 读取主题和明暗偏好，经主题解析后，通过 appearance 辅助函数应用实际显示值。回退显示不改写已保存的偏好。

## 可选群像提供方

`plugins/character-agent` 提供可重复使用的角色演员，`plugins/turn-policy` 提供一个可选策略读服务；它们与对话叙事通过公开 SDK 契约组合，不是框架依赖或专用宿主路径。

## 主题编译的依赖方向

`shared` 拥有纯主题 schema、CSS 策略和 `css-tree` 直接依赖，不读取文件或依赖 Web；布局 ID 也是低层共享枚举。`plugin-loader` 负责文件/ZIP 适配、位图校验与内容身份；server 缓存并发布安全 DTO 与资源；web 负责外观应用。规则见[主题契约](../reference/theme-packages.md#插件提供的受限主题)。

## 真实模型提交统计

模型验收复用 API 驱动脚本和本地 trace/turn 产物。`scripts/submission-report.mjs` 只读取这些文件，输出固定分类和数值，不属于 runtime 或 provider 请求路径。步骤、提交接受和持久化结果分别统计，见[真实模型验收](../ship/real-model.md#submission-acceptance)。
