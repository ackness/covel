# 插件契约参考

这一页列出插件包能写的全部声明：根 `PLUGIN.md` 的字段、runtime 的字段、输入输出的规则，以及随 Covel 内置的插件清单。写插件、改插件或审查插件时来这里查。第一次写插件请先读[第一个插件](../plugins/first-plugin.md)和[插件要点](../plugins/essentials.md)。

世界数据的静态发现、接收者推导与缺失提示见[接收规则](./world-data.md#data-receivers)。接收声明不满足服务或 runtime 能力依赖。

一个插件包做三件事：

- 在根 `PLUGIN.md` 里说明自己是谁、提供和需要哪些契约、贡献了什么（工具、数据、界面等）。
- 用零个或多个 runtime 执行工作。runtime 是一次可被调度的执行单元，要么由模型驱动（`agent`），要么是一段 JavaScript（`function`）。
- 存储、事务、调度、工具执行和扩展点由框架提供，玩法含义由插件提供。

内置插件的源码在 [plugins/](../../plugins/)，可选插件在[官方社区仓库](https://github.com/covel-ai/covel-plugins)。

> [!IMPORTANT]
> Covel 只支持本页描述的格式。平铺的旧清单、放在子目录里的 `PLUGIN.md`、角色镜像和旧 checkpoint 开发数据都读不了，需要重新生成；没有迁移读取，也没有双写。

<a id="declaration-paths"></a>

## 声明文件与资源路径

根 `PLUGIN.md` 的文件引用相对包根目录；`RUNTIME.md` 的 handler、guard、私有输入／输出 schema 相对该清单所在目录。内联 runtime 相对根目录。`../../` 仅可在解析后仍位于包内时使用；真实路径与符号链接检查继续生效，约定的 `output.schema.json` 同样受限，不会从父仓库继承。

包 UI 和事件只在根清单声明。契约 URI 是标识符，不是文件路径。`authoring.source.path` 相对消费它的世界包；descriptor 使用世界或 override 的独立根；`webview.entry` 相对声明的 webview root。JS import 和 JSON Schema `$ref` 使用各自的文档相对规则。署名和许可证仍由每个独立分发的包明确提供，没有父目录默认值。

## 声明式包的字段边界

不需要服务器函数的功能，先用[声明式插件](./plugin-installation.md#声明式插件)：agent 提示词、自己的数据集与生成工具、设置/数据接收、静态提示段、界面和服务导入可以组合使用。输出契约只描述 agent 的结果；`contributes.services`、可执行扩展和注册项属于服务器代码。没有可填写的 `executionMode` 字段。

声明式 runtime 只写自己的数据集和经 `sync-characters` 校验的角色记录；其他插件的数据只能通过其写服务修改。框架按中央工具能力表和最终工具白名单执行限制，作者校验报告未支持的工具。子 agent、恢复和重试的更窄规则仍生效。分发目录中未被有效浏览器资源清单接纳的可执行文件会恢复代码审批，包括测试和构建文件；静态校验只读文件并报告分类原因。

## 包与运行时文件

```text
example/
├── README.md
├── PLUGIN.md
├── PLUGIN.zh.md
├── locales/
│   └── zh.yaml
├── server/index.js
├── schemas/
├── ui/
└── runtimes/
    └── extract/
        ├── RUNTIME.md
        ├── RUNTIME.zh.md
        └── handler.js
```

布局规则：

- 根 `PLUGIN.md` 必须有。插件 ID 就是包目录名；写了 `id` 时，它必须和目录同名。`framework` 留给框架自己，不能用作 ID。
- `package.json` 可以没有。没有时，包里的 `.js` 文件按 ES module 加载。有的话必须写 `"type": "module"`；宿主不读它的 `version`、`author`、`license` 和 `homepage`，这些只写在 `PLUGIN.md` 里。
- 只有一个 runtime 时，写在根文件的 `runtime` 里，根文件的正文就是它的提示词。
- 有多个 runtime 时，每个放在 `runtimes/<id>/RUNTIME.md`，逻辑 ID 是 `<pluginId>/<id>`，各自文件的正文是各自的提示词。
- 两种布局不能混用。子 runtime 不能声明包级贡献。
- 只有 entry、UI 或扩展的包可以一个 runtime 都没有。

`runtimes/` 的每个实际子目录都必须有大小写准确的 `RUNTIME.md`；共享代码放在插件根目录的 `lib/`。缺少清单时，加载器报告路径并继续加载包内其他 runtime；静态校验和安装拒绝该布局。runtime 子目录的符号链接不参与发现或本地化扫描。

所有 `PLUGIN.md`、`RUNTIME.md` 和它们的语言变体，开头必须是用单独一行 `---` 包起来的普通 YAML。`---javascript`、`---js` 这类会执行代码的写法在解析前就被拒绝，所以安装、手动放入目录和重载都不能借元数据运行代码。

字段的完整清单由 Zod schema 生成，不手工维护：

- [plugin-manifest.schema.json](../../packages/shared/schemas/plugin-manifest.schema.json) · [字段表](./schema/plugin-manifest.md)
- [runtime-manifest.schema.json](../../packages/shared/schemas/runtime-manifest.schema.json) · [字段表](./schema/runtime-manifest.md)

本页的表格只概括每组字段的用途。哪些字段合法、类型、是否必填和取值，以生成的字段表为准。

写代码校验清单时，从 `@covel/shared` 导入两个入口：`pluginManifestSchema` 校验包清单，`runtimeAuthoringManifestSchema` 校验作者写的 runtime。更细的 schema（输入输出配置、命令参数、投影项、绑定引用等）是内部实现，不从包入口单独导出。

加载器怎样处理这些文件：

- 作者写的格式会被编译成内部的执行结构 `RuntimeManifest`。内部结构的字段不是作者格式，不能抄到 `PLUGIN.md` 的根层。
- 加载结果分成两部分：包定义 `ParsedPluginMd` 和执行定义 `ParsedRuntimeMd`。
- `loadPluginDefinition()` 返回必有的 `packageManifest` 和一个 `manifests` 数组。数组为空，就没有可调度的 runtime。
- `parsePluginMd()` 只解析包。根文件里的内联 runtime 由 `compileInlineRuntime()` 显式编译。
- 包的 entry、UI、事件、命令和扩展只从根定义注册一次，不会复制到每个 runtime。runtime 保留自己的执行身份和版本，并继承执行需要的用户设置和数据 schema。

## 根 PLUGIN.md

```yaml
---
displayName: Example
description: Records useful facts after each story turn.
requires: [narrative-engine@2]
contributes:
  tools: [save-facts]
  data:
    facts:
      schema: ./schemas/facts.schema.json
runtime:
  schedule:
    stage: post-turn
  io:
    inputs:
      narrative:
        from: { contract: narrative-engine@2 }
        select: /narrativeOutput
    output: { contract: example.facts@1 }
  agent:
    completion: { afterTools: [save-facts] }
---
Extract facts supported by runtime-inputs.narrative.value, then call save-facts. Read its result and call submit-output with the final output object.
```

这个包的 ID 是目录名 `example`，入口是 `server/index.js`（它注册 `save-facts`），runtime 没有 `function` 块所以是 agent，包提供 `example.facts@1`，因为 runtime 输出它。这些都不用写，见[默认值](#默认值)。

<!-- prettier-ignore -->
| 根字段 | 含义 |
| --- | --- |
| `id` | 插件 ID；不写时是包目录名，写了必须和目录名相同 |
| `apiVersion` | 可选的平台契约代次整数（如 `2`，完整字段与默认值见 [PLUGIN Schema](./schema/plugin-manifest.md)） |
| `scope` | 激活作用域：`session`（默认，每局会话）、`instance`（宿主实例级）或 `both` |
| `activationEvents` | 延迟激活事件列表，仅用于 `instance` / `both` 包（如 `onStartup`、`onFlow:*`、`onAppAction:*` 等） |
| `globalSessionDefault` | 新建会话时的默认启用倾向；`scope: instance` 不能设为 `optional` |
| `permissions` | 包级与入口代码权限声明（`secrets`、`http`、`loopbackCallback`、`authProxy`、`scheduler`、`sandboxWorker`、`appEvents`） |
| `kind` | `core`（默认加入每一局）或 `plugin`（不写时的值，选了才启用） |
| `version`, `displayName`, `description`, `tags` | 元数据；标签用于准备页的分组和筛选，不决定运行时调度。`ui:*` 和 `cost:*` 标签由 Covel 推出，作者只写其余的标签，如 `mode:*`，见[推出的标签](#推出的标签) |
| `author`, `license` | 作者信息，只用于展示；见[作者信息](#作者信息) |
| `provides` | 没有 runtime 输出的契约（例如由服务提供），或要标成 `{contract, default: true}` 的契约。每个 runtime 的 `io.output.contract`（包括自动调度的故事 runtime 推出的 `narrative-engine@2`）自动加入，不用写 |
| `requires` | 必需契约，解析器补入提供者。runtime 引用了却没写进 `requires` 的契约是可选的 |
| `conflicts` | 与提供这些契约的其他插件互斥。每局只有一个提供者的[框架契约](#framework-contracts)自带互斥，写了也被忽略 |
| `contracts` | `{contractId: {schema: ./path.json}}` 契约 schema 声明；被 `contributes.data` 的 namespace 接收的契约和[框架契约](#framework-contracts)不用写 |
| `entry` | 包根相对的注册模块路径；不写时，存在 `server/index.js` 就用它 |
| `contributes` | 包级贡献，见 [contributes 字段](#contributes-字段) |
| `runtime` | 可选的单 runtime 声明 |

`covel`、`homepage` 这类不常用的根字段见[高级字段](#高级字段)。

契约是一个带版本的名字，形如 `narrative-engine@2`。插件之间靠它互相找到对方，而不是靠插件 ID。几条规则：

- 本包提供的契约是 `provides` 加上每个 runtime 的 `io.output.contract`。自动调度的 `io.visibility: story` runtime 不写也提供 `narrative-engine@2`，见[故事输出](#故事输出)。
- 同一个包里，两个 runtime 不能写出同一个输出契约（`ambiguous output contract`）。一个包只有一个自动调度的故事 runtime：有多个时，runtime ID 排在最前的那个提供 `narrative-engine@2`，其余的被禁用，包的其他部分照常加载；`pnpm validate:plugin` 报告被禁用的 runtime，安装拒绝这个包。
- 不同的包可以提供同一个契约。消费者用 `cardinality: one`（默认）或 `all` 说明要一个还是全部。
- 只允许一个提供者的扩展点、每局只有一个提供者的框架契约，以及显式写出的 `conflicts`，另外做互斥检查。
- `conflicts` 只能写插件契约。写内核扩展点或 UI 槽位会得到 `invalid-conflict`，并指出 `conflicts` 字段的位置。内核扩展点怎样组合由它的 mode 决定。

准备页按插件是否调用模型分组，即推出的 `cost:*` 标签；没有这个标签的插件按第一个标签分组（作者写的标签排在推出的标签前面），一个标签也没有的放入“无标签”。推出的标签显示成文字（如“调用模型”“可手动使用”），作者写的标签照原样显示。每个插件只出现一次，后续标签仍可用于筛选。`kind: core` 的徽章显示“默认启用”，不表示锁定；会话列表的“内置”只表示来源。

### contributes 字段

`contributes` 是安全制品，不是文档：能力快照、免提示授权和声明式准入都在不执行代码时读取它，所以清单仍是唯一来源，不会在安装或加载时从入口生成。入口代码改动后，作者用 `pnpm plugin:extract <插件目录>` 把清单同步到注册；内置插件由 `pnpm check:manifests` 强制，加载时的双向核对（报错附这条命令）兜底。

<!-- prettier-ignore -->
| `contributes` 字段 | 对应注册或资源 |
| --- | --- |
| `tools` | `registerTool` 的工具名 |
| `actions` | `registerRpc` 的非空 action 名；`covel:`、`runtime:`、`event:` 前缀保留给框架审批，声明、注册和 action 请求均拒绝这些前缀。 |
| `appActions` | `registerAppAction` 注册的实例级动作名；要求 `scope` 为 `instance` 或 `both` |
| `flows` | `registerConfigFlow` 注册的多步骤配置/登录向导 ID；要求 `scope` 为 `instance` 或 `both` |
| `appEvents` | `onAppEvent` 订阅的只读应用生命周期事件名；要求 `scope` 为 `instance` 或 `both` |
| `schedules` | `registerScheduledTask` 注册的受限周期后台任务；要求 `scope` 为 `instance` 或 `both` 且 `permissions.scheduler: true` |
| `providerSources` | `registerProviderSources` 注册的模型供应商凭据与连接源；要求 `scope` 为 `instance` 或 `both`，见[模型用途](./slots.md) |
| `commands` | 玩家命令元数据；`action` 必须列入 `actions` |
| `services` | `registerService` 的契约 ID。给模型用的服务写成 `{contract, modelFacing: true}`，见[给模型用的服务](./plugin-extensions.md#给模型用的服务)；改提供者自己数据的服务写成 `{contract, access: write}`（默认 `read`），见[写服务](./plugin-extensions.md#写服务) |
| `extensions` | `provideExtension` 提供的扩展，写成 `<point>/<id>`，例如 `prompt.segment@1/notes`。要写 `order`、`slot` 这些选项时写成 `{point, id, …}` |
| `hooks` | 监听的 hook 事件，写事件名，例如 `PreToolUse`。要写 `enforce` 时写成 `{event, enforce}`，见 [Hooks](./hooks.md) |
| `forms` | `registerFormValidator` 的表单 ID |
| `events` | 插件事件契约 |
| `settings` | 玩家配置项，运行时通过 `ctx.userSettings` 读取 |
| `data` | 本插件数据 namespace 的 schema、version、accepts、search |
| `datasets` | 本插件拥有的带类型数据集：名字即 namespace，写 schema、key、ops，以及可选的 `tools`、`description`，见[数据集](#数据集contributesdatasets) |
| `actionKinds` | 玩家能提交的行动类型：名字、可用身份、文字规则、`fields` 的 schema、显示名称，见[行动类型](#行动类型contributesactionkinds) |
| `ui` | 包根相对的 UI spec 路径：`right/message/view/segment`，以及实例级（`settingsSection/appPage/topbarStatus`）和会话微槽（`composerAction/messageAction/messageBelow/window`），见[界面扩展](./ui-panels.md) |
| `ui.view` | 包根相对的完整故事栏视图 spec 路径；声明与授权见[插件视图](./ui-panels.md#插件视图) |
| `ui.segment` | 包根相对的段落模板 spec 路径：按段落类型或说话人匹配，只用于显示已提交的故事段落，见[段落模板](./ui-panels.md#段落模板) |
| `worldProjections` | 世界数据投影声明 |
| `prompt` | 静态提示词段 |

entry 里的注册和清单里的声明双向核对：注册了却没声明，或者声明了却没实现，加载都会失败。包级贡献只属于根文件，不会合并子 runtime 的字段。`wires` 和其他不常用的写法见[高级字段](#高级字段)。

作者可以用 `pnpm plugin:extract <dir>` 从入口生成六组注册声明，用 `--check` 在 CI 检查漂移。它会执行作者自己的代码；安装、审批和静态校验仍只读声明，加载时仍双向核对。改写范围和命令用法见[带本地代码的插件](../plugins/local-code.md#4-写入口文件)。

内置插件也只读当前数据契约。骰子回执必须带 `checks` 数组，`pluginData.get()` 直接返回保存的值。经过 `select: /narrativeOutput` 投影的叙事输入是字符串。世界规则是带 `schemaVersion`、`id`、`content` 的扁平记录，不接受 `{ rule, ... }` 包装。NPC 关系的每个事实只能有一个开放版本；遇到重复开放版本会拒绝写入，不自动修复。立绘替换只匹配完整角色 ID 或当前的 `npc-<blueprintId>` 投影，不匹配任意会话前缀。

### 契约版本策略

契约 ID 中的 `@N` 是版本标识（如 `narrative-engine@2`）。内核只承载当前版本（current-only）：不做版本协商，不同时支持多个版本，也不提供跨版本的兼容读取或双写迁移。

- 破坏性变更使用新的契约 ID（例如 `@2`）。提供者和消费者在同一个变更里一起升级，旧版本随即失效。
- 旧会话的快照和排队中的作业需要重建。
- 变更记录在 CHANGELOG 和相关 PR 的迁移说明里。

外部插件的作者应跟踪框架的 [CHANGELOG](../CHANGELOG.md)，契约变更后同步升级，并更新自己声明的契约版本。

## Runtime 分组字段

| 字段          | 主要配置                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------ |
| `schedule`    | `stage`, `every`, `trigger`, `needs`, `after`, `detached`, `background`                    |
| `io`          | `inputs`, `selfData`, `payloadSchema`, `output`, `storyContext`, `visibility`, `concealed` |
| `agent`       | `model`, `toolChoice`, `reasoning`, `history`, `tools`, `completion`, `loop`               |
| `function`    | 有这个块的 runtime 是 function，没有的是 agent；`handler`、`model`、`timeoutMs`、`tools`   |
| `guard`       | runtime 相对的 guard 模块                                                                  |
| `effects`     | 读写资源与 `parallelSafe`                                                                  |
| `permissions` | 执行权限声明                                                                               |

根 `PLUGIN.md` 也可以写 `permissions.http`。它管 `entry` 模块的代码：每个包（内置或社区）的 `covel.http`（工具、钩子、RPC、服务、扩展、wire 里都用它）只能访问根文件和各 runtime 的 `permissions.http` 里列出的源和方法。wire 还能访问它正在服务的那个用途的端点。没有声明的请求在发出之前就失败：`http permission denied: …`。

```yaml
permissions:
  http:
    - origin: https://api.example.com
      methods: [POST]
```

### 默认值

和默认值一样的字段不用写。写了的话，`pnpm validate:plugin` 给出一条警告（`is the default value; remove it`），包仍然通过校验。

<!-- prettier-ignore -->
| 字段 | 不写时 |
| --- | --- |
| `schedule.trigger.type` | `auto` |
| `schedule.every` | `1`：每个回合都运行 |
| `schedule.detached` | `false`：回合等它结束 |
| `schedule.detached.settle` | `false`：玩家的下一次行动不等它 |
| `schedule.background` | `false`：调用方等它完成 |
| `io.visibility` | `system` |
| `cardinality`（`needs`、`after`、`io.inputs.*.from`） | `one` |
| `io.inputs.*.required` | `true` |
| `io.inputs.*.scope` | `turn` |
| `io.selfData[].format`、`maxEntries` | `summary`、`50` |
| `io.storyContext.select` | 整个输出 |
| `io.storyContext.priority`、`order` | `normal`、`0` |
| `agent.model` | `io.visibility: story` 的 runtime 用 `story`，其他用 `plugin` |
| `agent.reasoning` | `true`：沿用模型自己的思考设置 |
| `agent.loop.timeoutMs`、`callTimeoutMs`、`maxRetries` | `io.visibility: story` 的 runtime：240000、120000、1；其他：120000、60000、3 |
| `agent.loop.profile` | `io.visibility: story` 的 runtime 用 `story`，其他用 `system` |
| `io.output.live` | `io.visibility: story` 的 agent 用 `units`，其他 runtime 没有草稿 |
| `agent.loop.steering`、`fallback`、`finalizer.*`、`corrections.*` | 所选 profile 的值，见[循环 profile](#循环-profileagentloopprofile) |
| `contributes.data.*.version` | `1` |
| `contributes.hooks[].enforce` | `normal` |
| `contributes.hooks[].holdsDrafts` | `false` |
| `contributes.extensions[].order` | `0` |
| `contributes.prompt[].role` | `system` |

有更短写法的声明，`pnpm validate:plugin` 也给出警告（`it means the same`），包仍然通过校验：

- 只写了 `event` 的 hook，写成事件名：`- PreToolUse`。
- 只写了 `point` 和 `id` 的扩展，写成 `<point>/<id>`。

下面这些字段不写时由 Covel 推出。写了和推出的值一样时，`pnpm validate:plugin` 同样给出警告（`is the default value; remove it` 或 `is worked out from …; remove it`）。

<!-- prettier-ignore -->
| 字段 | 不写时 |
| --- | --- |
| `id` | 包目录名 |
| `kind` | `plugin` |
| `entry` | 包里有 `server/index.js` 时用它，否则没有入口 |
| runtime 的类型 | 有 `function` 块是 function runtime，否则是 agent |
| `function.handler` | 清单旁边的 `./handler.js` |
| `provides` | 每个 runtime 的 `io.output.contract` |
| 故事 runtime 的 `io.output.contract` | 自动调度时是 `narrative-engine@2`；手动、事件和子 agent 故事 runtime 没有输出契约 |
| agent 的 `io.output.schema` | 输出契约是框架契约时用它的 schema；没有 schema 的故事 agent 用故事 schema，见[提交 schema](#default-output-schema) |
| `tags` 里的 `ui:*`、`cost:*` | 由包的内容推出，见[推出的标签](#推出的标签) |
| `contributes.data.*.authoring.source.key` | `id`；媒体目录是 `filename` |
| `contributes.data.*.authoring.source` 的格式 | 由 `path` 推出：`.yaml`/`.yml`、`.json`，或没有扩展名的媒体目录 |

#### 推出的标签

作者写的标签排在前面，后面依次加上推出的标签。作者写的 `ui:*`、`cost:*` 标签被忽略。

<!-- prettier-ignore -->
| 标签 | 什么时候加上 |
| --- | --- |
| `cost:llm` | 有 agent runtime，或有写了 `function.model` 的 function runtime |
| `cost:function` | 有不调用模型的 function runtime；或者一个 runtime 都没有，但有入口或 `contributes.worldProjections` |
| `ui:right-panel` | `contributes.ui.right` 有面板 |
| `ui:message-block` | `contributes.ui.message` 有消息块 |
| `ui:manual-action` | 有 `manual` 触发的 runtime，或者有 `contributes.actions` / `contributes.commands` |

`io.visibility` 只有两个值：`story` 给提供故事正文的叙事 runtime，`system` 给其他所有 runtime。

### 两种 runtime

- **Function runtime** 是写了 `function` 块的 runtime。它的 handler 是 `function.handler` 指向的模块，不写时是清单旁边的 `./handler.js`；这个模块必须默认导出一个函数。不能同时配置 `agent`。没写 `function.handler`、旁边也没有 `handler.js` 时，这个 runtime 不能运行：加载器去掉它并说明原因，`pnpm validate:plugin` 和安装把它报为错误。
- **Agent runtime** 是没有 `function` 块的 runtime。文件正文就是它的提示词。
- `function.model` 说明 handler 里的 `ctx.gateway` 调用使用哪个模型 slot（如 `memory`）。后台（detached）任务在领取前用它判断凭证是否就绪。不声明时按系统默认 preset 判断，可能漏掉请求级的 slot 绑定，任务就会一直排队，直到 `maxQueueMs` 超时。
- `agent.model` 不写时，`io.visibility: story` 的 agent 用 `story`，其他 agent 用 `plugin`。
- `agent.model` 和 `function.model` 只写用途（slot）的名字。插件不能指定服务商、模型、地址或协议：这些由玩家的模型设置决定（见[实际选择优先级](./slots.md#实际选择优先级)）。插件目录里的 `llm.toml` 不会被读取。

### Agent 能用哪些工具

- 包里只有一个内联 runtime（runtime ID 等于插件 ID）时，没有写 `agent.tools.plugin` 的 agent 自动获得 `contributes.tools` 的全部工具。写 `plugin: []` 表示一个也不给。
- 给这样的包新增一个只想让界面动作使用的工具时，要同时给 agent 写明白名单，否则模型也能调用它。
- 多 runtime 的包里，每个 runtime 都要自己声明工具。
- `agent.tools.services` 把别的插件给模型用的服务导入成工具，写契约 ID，或者 `{contract, as}` 另起名字。读服务的导入只读，写服务的导入暂存写入（能挂起的 agent 拿不到）；没有提供方时不出现，runtime 照常运行。命名、参数和失败的回答见[导入的服务工具](./tools.md#导入的服务工具)。函数 runtime 不能写它，直接用 `ctx.services`。
- `agent.tools.datasets` 列出本包 `contributes.datasets` 里的数据集，框架为它们生成 `<数据集>-get`、`-list`、`-upsert`、`-update` 工具。写数据集名得到它提供的全部工具，写 `{ dataset, tools }` 只取其中几个。没写的 runtime 一个也没有，单 runtime 包的内联 runtime 也一样。见[数据集工具](./tools.md#数据集工具)。函数 runtime 不能写它，直接用 `ctx.pluginData`。

### Agent 的 guard

Agent 的 guard 在调用模型之前执行。

- 返回 `{ skip: false }`：照常运行。
- 返回 `{ skip: true, ...fields }`：不调用模型，结果记为 `skipped`。`skip` 之外的字段就是本 runtime 的输出。声明了 `io.output.contract` 时，这份输出按契约校验，并照常绑定给消费者；`skip` 标记本身不进入校验和绑定。

需要在本轮放弃工作时，返回契约允许的最小输出。例如 `story-events/plot` 关闭时返回空计划 `{ skip: true, events: [] }`。

guard 拿到的 `ctx` 和函数 handler 的一样，内置插件和社区插件也一样：

- 有 `ctx.inputs`（本次执行的输入绑定）、`ctx.world`、`ctx.store`、`ctx.pluginData`、`ctx.recursiveCall` 和其他帮手。
- 读插件数据和函数 handler 一样，包含本次执行里同插件上游 runtime 的写入（见[执行内的插件数据可见性](#执行内的插件数据可见性)）。
- 写入用 `ctx.pluginData`，或者用 `withPendingProposals` 把 proposal 挂在跳过的结果上。这些写入只在 guard 跳过时提交；不跳过就丢弃，由模型这次运行决定写什么。
- guard 返回或超时之后，`ctx.signal` 被中止，这些能力全部失效。

### 隐藏内容的 runtime（`io.concealed`）

`io.concealed: true` 用于处理隐藏内容的 runtime，例如在剧情中策划隐藏剧情的 agent。

- 框架在写入 trace 和推送实时流之前，去掉它的提示词、模型回复、工具参数、工具结果和输出，只保留 runtime 名、工具名、状态、耗时和用量。
- `/turns` 和手动 RPC 返回的执行结果也会清空它的输出和工具内容。`/turns` 里它调用[写服务](./plugin-extensions.md#写服务)留下的操作记录去掉 `request` 和 `result`，`summary` 换成固定文字，只留契约和提交结果；它作为子 agent 发起、记在可见调用方结果上的操作也一样。
- runtime 失败时，发给玩家的失败原因（回合流、trace、返回的结果）换成一句固定的通用提示，真实原因只写入服务端控制台日志。
- 持久化的执行记录保留完整内容，供重试使用。
- 它输出里的文字（`narrativeOutput` 或 `content`）不写入对话日志，所以不会进入其他 runtime 的提示词历史、消息接口和“重建提示词”接口。它主动展示给玩家的内容（交互表单、UI 块）照常写入。
- 不能和 `io.visibility: story` 同时声明：story runtime 的文字就是玩家读到的正文。这样的清单在加载时被拒绝。
- 隐藏 runtime 通过 `io.output` 契约、`effects` 或 [`io.storyContext`](#story-context) 把结果交给其他 runtime，由作者决定谁能读到。

### 依赖和引用的范围

`schedule.needs`、`schedule.after` 和 `io.inputs.*.from.runtime` 里写的 runtime ID 只能属于本包：写完整的 `<pluginId>/<runtimeId>`，单 runtime 的包写包 ID。不带前缀的字符串依赖会被拒绝，诊断会建议补全为 `<pluginId>/<runtimeId>`；只有其他包的完整 runtime ID 才建议改用契约。

**跨包 runtime 引用边界**：

- 包内引用（`needs`、`after`、`inputs`）是合理的实现排序和数据流，可以写具体的 runtime ID。
- 跨包依赖必须通过契约（`from.contract`）。这样提供者可以被替换，消费者不用改。
- 加载器严格检查跨包的 runtime 引用，发现就拒绝加载。
- 只写 `after` 不会自动激活提供者。

runtime 的 `schedule.needs[].contract` 和 `io.inputs.*.from.contract` 引用的契约不用另外声明：

- 写进根 `requires` 的契约，解析器会激活一个提供者。
- 没写进 `requires` 的契约是可选的：会话里有提供者时照常绑定；没有时按门控处理，必需的输入或 `needs` 缺了提供者，这个 runtime 不运行。包内其他 runtime 提供的契约就是这样用的。
- `schedule.after` 只排序，`from.kernel` 是内核输入。这两者都不会让别的包被激活。

**故事 runtime 不能硬依赖其他插件。** 只要有一个玩家能玩的叙事插件，故事就应当能进行，所以 `io.visibility: story` 的 runtime：

- 绑定契约的输入（`io.inputs.*.from.contract`，`turn` 和 `committed` 范围都算）必须写 `required: false`，不写时默认是 `true`，会被拒绝。
- `schedule.needs` 不能写契约，要改成可选输入，或者用 `schedule.after` 只排序。
- 所在包的根 `requires` 不能列插件契约：缺提供者时解析器会关掉整个包。把它删掉，让 runtime 按可选输入读取。

内核扩展契约不受此限。提供者缺失时，这些输入就没有值，runtime 要能在没有它们时照常写出正文。

### 阶段和调度顺序

阶段按 `setup → pre-turn → narrative → post-turn → audit` 推进。一个阶段全部结束后才进入下一个阶段。

- 同一阶段里的先后由依赖边决定。`needs` 是成功门控：上游成功，下游才运行。`after` 只表达先后。
- 更晚阶段的输出不能用来解锁更早的阶段。

同一回合的事件链也按同样的方式排序。每一层里实际匹配到的同步 event runtime，按 `needs`、`after` 和 `io.inputs` 建成一张依赖图：

- 同一层内互不依赖的 runtime 各自执行；一层结束后合并结果，再检查下游的成功门控和输入。
- 出现环时，环上的 runtime 和被它挡住的下游记为 `skipped: dependency-cycle`，其他分支继续执行。
- 依赖声明不会触发没有匹配到事件的提供者。
- 后台的 event follower 是独立作业，不参与这张同步的依赖图。

更早的阶段或事件层里已经成功的提供者，也可以满足 `needs` 对“单个提供者”契约的要求。这样当前这一批里的另一个候选提供者不会造成假的循环。它不撤销 `after`、“全部提供者”的要求和输入绑定带来的排序边。

### setup runtime 的注意事项

setup agent 也必须通过 `submit-output` 提交完成字段。接受不等于 setup 已完成：只有成功提交的结果才能更新 setup 状态。挂起、拒绝或回滚不会提前完成；setup 和开场仍不增加玩家回合数。

开场角色模板须包含每个收集字段的占位符。模板和默认值错误属于可修正的 `invalid-input`，见[角色工具](./tools.md#开场角色表单)。

包级的 `requires` 保证契约的提供者被激活，但不要求提供者每次执行都重新产出。

- 要在后续执行里处理表单的 setup runtime，应该用 `after` 排在一次性的 setup 提供者之后，并读取已提交的状态。
- 不要用默认 turn scope 的契约 `needs`：提供者完成 setup 后不再运行，消费者会被成功门控跳过。
- `after` 不证明初始化成功。消费者的 guard 必须自己检查需要的领域状态。例如新建主角前先确认 `ctx.world.characterSchema` 已存在；不存在就明确失败，不生成表单，也不写入角色。

setup runtime 的完成状态按根 `PLUGIN.md` 的 `version` 记录。发布新版本（`version` 变了）之后，已有会话会在下一次玩家动作时重跑它：

- 还在 setup 阶段的会话，在 setup 阶段里重跑。
- 已经进入主循环的会话，经 late-setup 通道在 pre-turn 之前补跑，并重新计算重试预算。

所以 setup runtime 的 guard 必须对已完成的工作返回 `{ skip: true }`（例如主角已存在、schema 已写入）。否则升级会让玩家重新看到欢迎信息或表单。不声明 `version` 的插件按 `0.0.0` 处理，永远不会因升级重跑。有 `entry` 或 setup runtime 的包没写 `version` 时，`pnpm validate:plugin` 给出警告。

### 触发方式

触发类型有 `auto`（默认）、`manual` 和 `event`。

- `auto` runtime 必须声明 stage，每个回合在这个阶段运行。不用写 `schedule.trigger`。
- `schedule.every: N` 让 `auto` runtime 只在逻辑回合是 N 的倍数时运行。例如 `every: 3` 在第 3、6、9 回合运行。
- `schedule.trigger` 还可以写 `startTurn`（从第几回合开始）、`cooldownTurns`（两次运行至少隔几个回合）和 `maxTriggerCount`（一局最多几次）。只写这些时，`type` 也不用写。
- `manual` 和 `event` 按请求或事件单独触发，不声明 stage，也不能写 `every`。setup runtime 不能写 `every`、`startTurn` 和 `cooldownTurns`。
- `schedule.subagentOnly: true` 让 agent runtime 只作为[子 agent](#子-agent) 运行：调度器从不选中它，手动 RPC、批量重跑和 `ctx.recursiveCall` 都不能运行它。它隐含 `trigger: manual`，`type` 不用写，写别的类型会被拒绝。它不能是函数 runtime，不能是 `io.visibility: story`，也不能写 `stage`、`needs`、`after`、`background`、`io.output.recordAs` 和 `guard`：这些只对被调度的 runtime 有意义。
- `schedule.background: true` 让手动或事件 runtime 在后台执行：调用方立刻拿到一个任务编号，不等它完成。这样的 runtime 没有同一次执行的上游，所以不能读 `scope: turn` 的输入；改用 `scope: committed` 或内核输入。
- `schedule.detached: true` 让回合先结束，这个 runtime 之后作为持久的后台作业运行。只能用在 `post-turn` 和 `audit` 阶段，`io.visibility: story` 的 runtime 不能用。
- `schedule.detached` 写成对象时设置作业的选项，同时表示 detached：`settle: true` 让玩家的下一次行动先等它完成，最多等 `maxSettleWaitMs`（不超过 120000）；`maxQueueMs`（不超过 1800000）和 `maxExecutionMs` 限制作业排队和运行的时间。
- 具体限制由清单校验和运行时准入检查执行。

### 历史窗口（`agent.history`）

`agent.history: {maxTurns}` 把 agent 提示词里的历史限定为最近 N 个回合。

- 按 `turnId` 计数，`0` 表示不带历史。
- 同时去掉压缩摘要，不参与本轮的压缩屏障。
- 省略时沿用会话共享的历史视图。
- 当前回合不计入 N：当前玩家输入和本次执行已经产出的故事正文始终发送（见 [Prompt 结构](./prompt-structure.md#本回合正文)）。

只读本轮输入的提取类 runtime 应该声明它，免得提示词随会话越来越长。

<a id="超时重试和完成条件agentloop"></a>

### 超时和重试（`agent.loop`）

Agent 的超时和重试都在 `agent.loop` 里。不写时按 `io.visibility` 取默认值：`story` runtime 是 `timeoutMs` 240 秒、`callTimeoutMs` 120 秒、`maxRetries` 1；其他 runtime 是 120 秒、60 秒、3。步数等不常用的限制见[高级字段](#高级字段)。

流式调用按“多久没有输出”限时：一直在输出的模型不会被截断，输出所用的时间也不计入 `timeoutMs`。等第一次输出和两次输出之间的时限见[流式调用的等待时限](#流式调用的等待时限)。

**回复被截断（`finishReason: length`）。** 回复在模型的输出上限处被截断时，被截断的工具调用和 JSON 不能用。

- 这次调用以一次新的尝试重试一遍，附一句“只写任务需要的内容”的提示。打转或重复输出的模型重来一次通常就能写完。
- 再次被截断才判为失败，错误信息提示调大输出上限。额度真的太小时，第二次也写不完。
- 所有 profile 都拒绝不完整的供应商响应；只有完整的 `submit-output` 调用才能进入接受流程。

**服务商没说清为什么停（`finishReason: other`）。** 判为失败，不保留正文作为成功，也不重试。详见 [slots.md](./slots.md#结束原因诊断与拒绝)。

**流式调用在已有输出之后中断**（连接断开，或静默超过 `idleTimeoutMs`）。

- 所有 runtime 都完整丢弃失败尝试，按 `maxRetries` 重试，不执行部分调用。已经输出的时间不计入 `timeoutMs`，之后的静默计入。见[provider 流式响应](./slots.md#provider-流式响应)。

**非流式调用**没有进度信号，由 `callTimeoutMs` 限制单次调用的总时长。

**`maxRetries`**（`story` runtime 默认 1，其他默认 3，最大 5）是一次模型调用拿不到回复时的重试次数。

- 会重试：调用超时、网络错误、限流、5xx、服务商报告的生成错误、上面说的输出中途中断，以及一次截断。
- 不重试：4xx 和输出 schema 不符。
- 被工具拒绝的调用不占这个次数。模型读到错误后在下一步重新调用，受步数限制。
- 重试之间没有等待。重试和首次调用共用 `timeoutMs`，也共用一次逻辑调用的请求预算（默认 120 秒、8 个 HTTP 请求，见 [slots.md](./slots.md#http-retry-cleanup)）。

预算决定了重试实际能用上几次：

- 非流式调用的 `callTimeoutMs` 为 60 秒、`timeoutMs` 为 120 秒时，卡住不返回的调用只够再试一次。流式调用按上面的首次输出等待规则重试。
- 每次都用满传输层重试的 5xx 也只够两轮。
- 很快返回、只占一个 HTTP 请求的失败（连接在应答中途断开、生成错误）才用得上更多次数。

<a id="完成条件agentfinishwithagentcompletion"></a>
<a id="agent-output-submission"></a>

### 完成条件（`agent.completion`）

每个 agent 都用宿主生成的 `submit-output` 提交最终结果。故事和系统 agent 使用同一个工具；回复正文不是输出通道。提交成功只结束计算，写入仍要通过 proposal 校验和提交。

未声明输出来源时，工具参数来自实际加载的输出 schema：显式文件、`contract:` 引用和约定文件 `output.schema.json` 优先。schema 必须描述对象，不能用标量或数组，也不会被包装或改写。schema 只出现在工具定义里，agent 完成不请求 JSON 内容响应格式。

若最终输出就是某个业务工具的结果，可声明 `io.output.from: { tool: save-facts }`。该工具必须在本 runtime 的自有／builtin 业务工具白名单内，不能是宿主控制工具或可选导入服务；函数 runtime 不能使用。必须实际加载输出 schema 或契约，约定的 `output.schema.json` 也可用。模型在工具成功后单独用 `{}` 调用 `submit-output`。生成的参数 schema 仍声明空对象；此模式下宿主忽略全部调用参数，包括 `parameters`／`arguments` 包装、多余字段和畸形 JSON 文本，参数不能替代规范结果。宿主取本次循环中该工具最近一次成功调用的公共正文（不是 `summary` / `data` / `staged` 模型视图），按输出 schema 和既有契约门控校验，再照常运行 `ReviewAgentOutput`。没有成功调用时返回 `required-work`，消耗 `toolUse` 预算。挂起保留输出来源与执行器结果，快照和浏览器 checkpoint 同样保存这份合同，恢复后不用重跑成功工作。工具效果仍只通过原来的 proposal 提交。

<a id="story-drafts"></a>

故事 agent 写 `submit-output` 时，玩家在提交前就能看到草稿。`io.output.live` 选择草稿的粒度：

- `units`（默认）：每写完一段显示一段。故事输出有 `segments` 时一个段落是一段，否则整段 `narrativeOutput` 是一段。
- `text`：还显示正在写的那一段。
- `off`：没有草稿，故事在提交后出现。

草稿里的段落与接受后的故事相同：没有文字的段落元素不显示，也不挡住后面的段落。

草稿只是显示：宿主不校验它，它不进 trace、不存库，也不改变输出。重试、换服务商或提交被拒绝时，已经显示的草稿先撤回；回滚或失败时玩家只看到撤回。玩家的“生成中显示故事”只能比作者更保守。只有 `io.visibility: story` 且输出由模型写出的 agent 能写 `units` 或 `text`：函数 runtime、`system` runtime 和 `io.output.from` 这样写会被拒绝。`io.concealed` 的 runtime 没有草稿。审核或改写故事的 Hook 可以声明 `holdsDrafts`，让会话里的故事等它看过后再显示，见[压住故事草稿](./hooks.md#holds-drafts)。事件见[草稿事件](./protocol.md#草稿事件)。

实际模型必须支持工具；strict 与非 strict 提交都经过相同的宿主验证，schema 的可选属性和开放对象不变。目标能力、同标签后备和 strict profile 见[工具提交能力](./slots.md#tool-submission-capabilities)。提交步骤优先指定 `submit-output`，思考能力不允许时退为 `required` 或 `auto`；不会为此关闭玩家选择的思考。

<a id="default-output-schema"></a>

没有输出 schema 时，宿主提供默认对象：

- 故事 agent：[故事输出](#故事输出)的 schema，即 `narrative-engine@2` 的 schema：必需的 `segments`，可选 `cues` 和 `yield`。只写 `narrativeOutput` 的提交会被要求改成段落。
- 系统 agent：开放对象，可选 `narrativeOutput: string`、`completion: done | pending`、`preGameDone: boolean`，允许其他业务字段。`{}` 表示没有业务输出。需要给下游提供类型化输出时应声明 schema。

**完成字段。** 首次可见的 `submit-output` 工具说明和默认 system schema 已说明这组规则。先遵守实际 schema 的必填与取值限制；允许省略时，非 setup 运行省略 `preGameDone`，无需完成信号时也省略 `completion`。`preGameDone: false` 表示 setup 仍在等待，不表示“当前不是 setup”。等待用 `completion: "pending"`，完成用 `"done"`。两个字段同时提供时，只允许 `false + "pending"` 或 `true + "done"`；矛盾仍在宿主提交门被拒绝，不能靠提交成功提前完成或落库。

`submit-output` 自动可用，不写进工具白名单、注册声明或 `defer`。函数仍返回 handler 结果，不能调用这个工具。提交的数据不能借 `pluginData`、UI 或事件形状产生写入。

`agent.completion` 只声明提交前必须完成的业务工作：

```yaml
agent:
  tools:
    plugin: [save-facts]
  completion:
    afterTools: [save-facts]
```

- 非空 `afterTools` 隐含 `require: tool-use`，要求列表中至少一个已授权的本插件或 builtin 业务工具成功。该调用不结束 runtime；模型读完工具结果后再调用 `submit-output`。
- `require: tool-use` 不带列表时，任意已授权的业务工具成功即可。失败调用、提交、工具搜索、挂起和委托控制不算业务工作。
- 无变化时也要按业务工具说明提交空结果，再提交最终输出；不要为重新提交输出而重复已经成功的写入。
- 导入服务不能列为必需工作，因为它的提供者可能缺席。必需失败仍须由同名工具后续成功解决。
- `finishWith`、`completion.require: explicit` 和 `runtime-done` 已移除。旧的 `finishWith: save-facts` 改为上面的 `completion`，并在提示词里要求读取工具结果后提交输出。

业务工具仍负责覆盖条件等领域校验。仅有合法 JSON 不证明任务完整。输出提交规则见[工具](./tools.md#submit-output)。

内置叙事器与群像叙事器保持 `narrative-engine@2` 的 `segments/cues/yield` 形状，通过最终提交交付。`createNarrativeReview` 注册到 `ReviewAgentOutput`，直接检查已校验的段落，只返回 correction；不会改写回复或添加 effects。工具的准备说明不会进入故事。

建议、事实抽取、隐藏剧情规划、时间推进和世界初始化先成功完成必需的业务工具，再提交工具的规范结果。它们声明业务工具为输出来源，由宿主校验和审核规范结果；只纠正最终提交，不重复成功的写入。好感、图鉴和人物关系无变化时可直接提交 `{}`；角色追踪仍先同步空批次，维度追踪仍先结算 `updates: []`。世界初始化的规范结果必须包含 `preGameDone: true`，角色表单准备提交 `preGameDone: false`，等待玩家完成表单。

### 工具选择和思考（`agent.toolChoice`、`agent.reasoning`）

- `agent.toolChoice: required` 要求模型每一步都调用一个工具，调用哪个由模型选。`{name: <工具>}` 要求调用这一个工具。不写时由模型自己决定。
- `agent.reasoning: false` 关闭这个 runtime 的思考，适合只填工具参数的提取类 runtime。不写时沿用模型自己的思考设置；玩家显式设置的思考档位仍然优先。
- 模型处于思考模式时，服务商不接受强制的工具选择，这时仍由模型自选。

### Function 的工具和超时

- Function 的工具白名单在 `function.tools`，它控制 `ctx.tools.call` 能调用什么。
- Function 的超时在 `function.timeoutMs`。不要把外部服务的执行时限写到 agent 配置里。
- Function 通过 `ctx.gateway` 发出的文本调用（`generateText`、`generateObject`、`evaluate`）不是流式的，没有进度信号。模型接了请求却一直不答复时，宿主在 `function.timeoutMs` 剩余时间的一半处（至少 60 秒）放弃这次调用并重发一次，第二次用剩下的时间。
- 剩余时间不够放第二次（不超过 60 秒）时只发一次，由 `function.timeoutMs` 结束。
- 被服务商拒绝的请求仍由网关的传输层重试和后备模型处理，不在这里重发。
- 单次调用确实需要更久的 handler 应该调大 `function.timeoutMs`。
- 宿主在每次逻辑调用开始时按剩余时间建立请求预算，HTTP 重试、备用模型和停滞重发共用 8 次传输额度。该预算不再额外受网关默认 120 秒限制，也不能延长 runtime 的截止时间。

### 输入和输出

```yaml
io:
  inputs:
    narrative:
      from: { contract: narrative-engine@2 }
      select: /narrativeOutput
      accepts: ./schemas/narrative.schema.json
    previous:
      from: { runtime: example/extract }
      scope: committed
      recordAs: latest-facts
      required: false
    digest:
      from: { kernel: turn-digest@1 }
  selfData:
    - namespace: facts
      as: <known-facts>
  output:
    contract: example.facts@1
    schema: ./schemas/output.schema.json
    recordAs: latest-facts
```

#### `io.selfData`

`io.selfData` 把指定 namespace 中有界的一页自有数据放进 agent 提示词。`maxEntries` 决定窗口，`format` 决定显示方式，`fields` 决定每条值里给模型看哪些顶层字段、按什么顺序（不写则全部）。只给界面用的派生字段（进度条数值、颜色）应排除在外；`summary` 会截断每条，要紧的字段放前面。值不是对象时整条显示。`fields` 只改变提示词，读取基线和工具读到的仍是完整值。若 runtime 同时持有该 namespace 的写工具，注入的键也计入读取基线：模型请求期间同一个键变化后，依赖旧值的替换以 `conflict` 拒绝。无需为了启用保护再调用一次读取工具。没有对应写工具时不记录注入基线；窗口外的键仍需显式读取。完整值、缺失和提交隔离的规则见[读取基线前提条件](./transactions.md#read-baselines)。

#### 输入怎样读取

- 普通输入读同一次执行里已完成的上游结果。`select` 是结果值上的 JSON Pointer。
- 要读更早的执行留下的结果，用 `scope: committed` 加 `recordAs`。
- 内核输入（`from: { kernel: turn-digest@1 }`、`from: { kernel: operations@1 }` 或 `from: { kernel: story-context@1 }`）只写 `from`。它总有值，也不按 schema 检查，所以写 `scope`、`select`、`required`、`accepts` 或 `recordAs` 会被拒绝。
- schema 可以是本地路径，也可以写 `contract:<contractId>`。跨提供者的契约 schema 在加载时解析。
- 在提示词里，一个输入位于 `runtime-inputs.<binding>.value`。不要依赖旧的注入标签。
- 叙事之后运行的 agent 如果绑定的是本回合的故事正文，这个 `value` 是一句指向对话里那条正文消息的话，正文本身不重复（见 [Prompt 结构](./prompt-structure.md#本回合正文)）。
- 输入绑定的名字只匹配显式声明的 schema 和 slot。`constructor`、`toString` 这样的名字不会读到 JavaScript 的继承属性。

#### 静态检查

CLI 和安装器的静态校验对 `scope: turn` 和 `scope: committed` 的输入都检查：

- 本地的 `accepts` 文件必须存在，而且是有效的 JSON。
- 直接引用的 producer runtime 必须在同一个插件包里。
- `scope: committed` 不允许写 `select`（空字符串也不行），错误定位到 `io.inputs.<binding>.select`。普通的 turn 输入仍然支持 JSON Pointer。
- 可选的外部契约不会因此要求提供者已安装。

#### `select` 和可选输入

- `select` 遵循 RFC 6901。数组索引写 `0` 或没有前导零的十进制整数；`/01`、`/+1` 不匹配数组元素。
- `required: false` 的输入，在静态 schema 不兼容或实际值没有通过校验时，这个槽位被省略。消费者照常运行，并解析其他输入。
- 静态的 pattern 证明只处理完整的、带锚点的字面前缀（如 `^audio/`）。含分组、量词或分支的正则交给实际值校验，不会截取表面的前缀来拒绝有效输入。

#### 发布输出契约

发布 runtime 的输出契约时，在根 `contracts.<contractId>.schema` 声明完整输出的公共 schema。

- 同一个契约 ID 的所有提供者必须发布一致的 schema。
- 公共 schema 同时覆盖模型输出和 guard 跳过输出。例如 `world-init` 的 `world-data-provider@1` 允许作者提供少于 15 项的属性结构；生成至少 15 项的要求留在 `initialize-world` 的工具参数中。
- `initialize-world` 的模型视图只显示摘要；代码和契约校验仍读取完整工具内容，见[工具输出](./tools.md#initialize-world)。
- `world-data-provider@1` 要求 `success`、`attributeCount`、`dimensionCount` 和 `worldSchema`。同一份 schema 也校验尚未拆分的工具和 guard 结果，因此允许可选的 `preGameDone: true`。它是完成信号；agent 完成时把它移到 `RuntimeResult.completion`，公共业务输出不要求保留它。
- 替代插件靠它自己 runtime 的 `io.output.contract` 提供契约（`provides` 自动包含它）。其他已安装插件的产出不能替它满足声明。
- 被消费的契约缺少 schema，或者提供者只有声明而没有产出，都会产生加载诊断。

<a id="framework-contracts"></a>

#### 框架持有的契约

有几个契约的 schema 由框架持有：`narrative-engine@2`（故事输出，内核自己读取）和 `character-actor@1`（[角色委托](#character-orchestration)）。包照常提供或读取它们，但不在根 `contracts` 里声明 schema：加载器直接用框架的 schema。写了一份相同的 schema，`pnpm validate:plugin` 警告可以删掉；写了不同的 schema，安装和加载都会拒绝这个包（`framework-owned and cannot be shadowed`）。提供框架契约的 runtime 不写 `io.output.schema` 时，框架 schema 就是它的输出 schema，所以 `recordAs` 也不用另写 schema。function 故事 runtime 例外：内核在 handler 返回之后才把返回值（包括只有 `narrativeOutput` 的返回值）整理成故事形状，所以它没有默认输出 schema，用 `recordAs` 时仍要写 `io.output.schema`。

`narrative-engine@2` 每局只有一个提供者包。解析器像对待只允许一个提供者的扩展点那样互斥两个提供者（`single-provider-conflict`）：两个非默认提供者之间，请求或确认顺序靠前的那个保留。玩家明确选中的替代者照常换掉默认叙事器，但要等冲突和依赖选择稳定之后；替代者在选择中失去所需提供者时，解析器会重新考虑默认提供者，再确认最终组合。提供者不用写 `conflicts: [narrative-engine@2]`；写在任何包里都被忽略，`pnpm validate:plugin` 警告可以删掉。`character-actor@1` 可以有多个提供者。

#### 契约在哪里被校验

- 内核在 runtime 最终输出的边界校验已发布的契约。失败的结果不能提交领域 effects，也不能写入 `recordAs`。
- 同一轮的输入在应用 `select` 之前，再校验一次完整输出。
- `scope: committed` 的输入读取冻结的完整 export 之后，同样校验公共契约，即使没有显式写 `accepts`。
- 消费者的 `accepts` 可以再加限制，但不能关闭公共契约的校验。
- `cardinality: one` 的 `accepts` 校验单个业务值。`all` 校验按 runtime ID 排序的业务值数组，包括数组长度和唯一性约束；公共契约仍然分别校验每个提供者。
- `required: false` 的输入如果把 `accepts` 指向 `contract:<id>`，而没有任何已安装的包发布这个契约，runtime 照常加载，因为发布它的插件本身是可选的。这时无法校验的值不会注入，诊断为 `accepts-contract-unresolved`。必填输入遇到同样的情况，仍然加载失败。

契约发生变化时，应该重建受影响的开发期会话数据和历史 exports。

#### 结果的三个部分

内部的 `RuntimeResult` 把三样东西分开保存：

| 部分         | 是什么              | 谁读它                         |
| ------------ | ------------------- | ------------------------------ |
| `output`     | 业务输出            | 下游输入、契约校验、`recordAs` |
| `effects`    | 显式的副作用        | 提交、事件后继、待处理的交互   |
| `completion` | `done` 或 `pending` | setup 是否完成的判断           |

`outputKind: story` 的输出按下面的[故事输出](#故事输出)规整后发布为叙事。

#### 故事输出

故事的形状由内核负责，对所有 `outputKind: story` 的 runtime（agent、function 和 guard 提前给出的故事）都一样。当前契约是 `narrative-engine@2`，它的 schema 由框架持有（见[框架持有的契约](#framework-contracts)）：

- 自动调度的故事 runtime 提供 `narrative-engine@2`，不用写 `io.output.contract` 或 `io.output.schema`。写了 `narrative-engine@2` 时，`pnpm validate:plugin` 警告可以删掉；写了别的契约，这个 runtime 被禁用。
- 手动、事件和子 agent 故事 runtime 被启动时照样写故事，但不提供契约，不和主讲述者争这一局的故事，也不能写 `io.output.contract`（写了这个 runtime 被禁用）。
- 没有 schema 的故事 agent 也按这个形状提交，见[没有输出 schema 时](#default-output-schema)。

| 字段       | 类型                                  | 含义                                                                     |
| ---------- | ------------------------------------- | ------------------------------------------------------------------------ |
| `segments` | 段落数组，最多 60 段                  | 故事正文，按顺序排列                                                     |
| `cues`     | `{ scene?, present?, mood? }`，可省略 | 场景名（≤200 字符）、在场人物的名字（≤32 个）、氛围（≤80 字符）          |
| `yield`    | `user` 或 `continue`，默认 `user`     | `user` 把控制权交还玩家；`continue` 请求宿主在提交后继续推进，见下方规则 |

每个段落是 `{ kind, speaker?, text }`：

- `kind` 是 `narration`（旁白）、`dialogue`（对白）或 `action`（动作）。
- `speaker` 是说话或行动的人物名字（≤80 字符），写名字，不写 ID。旁白不写。
- `text` 是这一段的正文（≤4000 字符）。段落里的空行折成单个换行，所以一段就是玩家看到的一个段落。

**对白与旁白。** 署名 `dialogue` 的正文写该人物说的话，内部引用也属于对白，例如 `我只有一个请求：『别把这件事写进报道。』`。引语前的叙述、动作应另放 `narration` / `action` 段。SDK 的 `createNarrativeReview` 对混合文本作保守的句法检查：开头引号外的后缀、由人称主语和明确说话动词组成的冒号前缀（可带副词或宾语，如 `我低声问你：『走吗？』` / `I whisper softly: "Let’s go."`），以及逗号引出的末尾引语仍检查旁白人称。冒号或“疑问／My reply”这样的名词本身不证明旁白。这不是完整的语言语义分析；含糊句式应拆段。五种视角规则和所有段落的内部指令标签检查不变。

内核从 `segments` 推出 `narrativeOutput`：各段 `text` 用空行连接。只需要正文的插件可用 `select: /narrativeOutput` 拿到字符串；提取说话、动作或状态归属的插件应选择 `select: /segments`，连同 `kind`、`speaker` 和 `text` 阅读，不能把引语中的第一人称自动归给玩家。公共契约在 `select` 之前校验完整输出，不需要复制段落 schema。原玩家消息未必包含在提取器的输入中，不能从缺失内容推测承诺；请求、尝试和承诺不等于行动成功。对话日志、下一回合的历史、`turn-digest@1` 和记忆仍读连接后的正文，不会看到 JSON。

**确定性规整。** 已接受的故事对象在提交前进行以下整理。函数与 guard 保留原有宽松规整；agent 必须先通过 schema 和故事不变量，不能靠规整绕过检查：

- 已接受对象中的 `narrativeOutput` 按段落成为 `narration`；函数仍可直接返回纯文本。
- 函数与 guard 的未知 `kind` 按 `narration` 处理，没写 `speaker` 的对白保留但不署名；agent 提交中的这两类错误必须先修正。
- `narration` 段的 `speaker` 被去掉。
- 超过 4000 字符的 `text` 在换行处拆成几段；超过 60 段时先合并相邻的同类、同说话人段落，仍然超出才丢掉末尾的段落。
- 末尾“你会怎么做？”一类替玩家列选项的段落被去掉。
- 没有任何正文的故事以“没有正文”失败，PostRuntime hook 把故事清空也一样。

**提交校验。** story agent 的参数先通过实际输出 schema，再检查非空正文、段落种类和对白说话人。错误在工具结果中返回，下一普通步骤可修正。预算耗尽就失败，不把无效参数或普通回复规整成成功故事。已接受的值和函数输出仍使用确定性故事规整。

**说话人解析。** 提交时，内核按名字把 `speaker` 和 `cues.present` 解析成本会话的角色：只认完整的角色 ID、名字或别名，不做部分匹配。

- 解析成功的段落带上 `speakerId`，`speaker` 换成角色的当前名字。
- 匹配不到角色、或同时匹配到多个角色的名字原样保留，并列在 `narrative.completed` 事件的 `unresolvedSpeakers` 里（见[协议](./protocol.md)）。
- 故事消息的元数据记下 `segments`、`cues`、`yield`，以及在场记录 `presentCharacterIds`：解析成功的说话人和 `cues.present` 里的角色。在场记录现在只保存，留给以后的按角色历史使用。
- `/messages` 和 `/view` 的故事消息带 `segments`（见 [API](./api.md)）。角色 ID 不进入模型看到的文字。

**显示时机。** 接受后的完整故事在提交后通过 `narrative.completed` 发布，携带解析后的说话人和段落。provider 文本和工具参数留在内部，不创建草稿消息。等待期间仍显示进度。见[协议](./protocol.md#叙事事件)。

#### Function 的输出

Function 的输出契约以 handler 返回的 `value` 为准。它可以是标量、数组、对象或 `null`。

- 运行时用 `canonicalValue` 保存原始的业务值。对象投影为 `output`；标量、数组和 `null` 投影为 `{ value }`；没有值时投影为空对象。
- 业务值里叫 `events`、`pluginData`、`interactions` 或 `preGameDone` 的字段不会发起副作用，也不会完成 setup。这些意图必须通过 `HandlerResult.effects` 和 `HandlerResult.completion` 表达。
- `effects.interactions` 和 `effects.notifications` 必须是数组，其中的条目以及 `effects.ui[].parts` 必须是对象。function 返回了不是数组的通道或不是对象的条目时，以 `output-schema-invalid` 失败。其他途径带进来的同类内容，在提交时作为该 runtime 被拒绝的写入处理（见[事务参考](./transactions.md)）。
- `effects.statePatches` 已移除；成功结果里的这个字段会被明确拒绝。失败或跳过的 handler 结果会剥离领域 effects，并保留原始错误或跳过原因。插件自己的状态请用 `effects.pluginData` 写入插件数据。
- 同一轮的输入、公共契约校验和 `recordAs` 发布，读的都是同一个业务值。
- 没有提供 `value` 时不发布 export。不要靠猜 `output.value` 来拆箱。
- 普通输入的 `select` 作用在这个业务值上。committed 输入读完整的 export，不支持 `select`。

#### Agent 的输出

Agent 的副作用只来自工具：模型能写什么，以 `agent.tools` 白名单为准。

- 执行边界把工具结果里的副作用（工具返回的 proposal、`emit-event` 发出的事件、表单和 UI 块）归入 `effects`，把最终输出里的 `preGameDone: true` 或 `completion` 转成完成信号；两者矛盾时提交被拒绝，不会算作完成。
- 模型在最终 JSON 里写的 `statePatches`、`pluginData`、`notifications`、`assetGenerations`、`interactions`、`ui` 和带 `topic` 的 `events` 不起作用，和 function 业务值里的同名字段一样。这些字段在拆分时被去掉，服务端日志记一条带 runtime 名和字段名的警告。
- 不带 `topic` 的 `events`（例如 WorldIR 的业务事件）保留在 `output.events`。
- 结束工具自己的返回值作为输出时，其中的副作用字段照常生效，因为它出自白名单里的工具。
- Agent 的公共契约值是拆分之后的业务 `output`。普通执行和 resume 用同一条边界。

#### Hook 改写结果和 schema 检查

- `PostRuntime` 如果改变 function 的 `output`，应该同时明确提供匹配的 `canonicalValue`。新值会重新接受私有和公共 schema 的校验。
- 只改写 `output` 会撤销业务值，停止 export 和下游的值绑定。有公共输出契约时，还会因为缺少契约值而失败。
- `PostRuntime` 不能新增或改写 `pendingProposals`、`effects` 或 `completion`；这些通道始终来自 runtime 原结果。要拦截或改写一条提案，用 [`PreStateCommit`](./hooks.md#prestatecommit)。
- 失败 runtime 的副作用不提交，它的事件不触发后继 runtime。
- 普通执行和 resume 在同一个 `submit-output` 边界检查 agent 的提交，story 和 system 都按这个顺序：
  1. 候选通过实际输出 schema：有私有 `io.output.schema` 就用它，否则用公共契约的 schema，都没有时用宿主默认 schema。
  2. Story agent 再检查[故事输出](#故事输出)的不变量：非空正文、段落种类和对白说话人。
  3. 拆分出业务值：去掉 `preGameDone`、`completion` 这类协议字段和模型写的副作用字段。`preGameDone: false` 配 `completion: "done"`、`true` 配 `"pending"` 互相矛盾，提交被拒绝。
  4. 声明了 `io.output.contract` 且契约带 schema 时，用它校验业务值，不要求业务值包含协议字段。
  5. 必需的工具工作完成后，才交给 `ReviewAgentOutput` 审核。
- 以上任何一步不通过，都作为 `submit-output` 的工具结果返回，下一步可以在纠错预算内修正；公共契约不符的候选不会进入审核。预算耗尽才失败，暂停期间积累的写入不提交。最终提交边界仍会复验 schema 和公共契约。

> [!NOTE]
> 内部结果结构变化之后，受影响的开发期执行结果、exports、后台作业和快照需要重建。旧的平铺副作用结果读不了。

#### handler 上下文里的回合信息

| 字段                          | 含义                                                                                                                                                                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.playerMessage`           | 玩家这一回合的输入：内核从 `ctx.playerActions` 渲染出的文字。单人玩家的普通输入是原文；多个角色、主持人或插件类型会标出角色名和类型名，见 [API · 玩家消息怎么渲染](./api.md#玩家消息怎么渲染)                                                                                    |
| `ctx.playerActions`           | 这一回合玩家解析后的行动，按提交顺序，每个是 `{ seatId, kind, actorId?, text?, fields?, interaction?, source }`。开场、手动运行、事件、后台作业和 `ctx.recursiveCall` 的嵌套运行是空数组                                                                                         |
| `ctx.logicalTurn`             | 调度器的逻辑回合：已提交的主循环玩家回合数加一。函数 handler 和插件工具的上下文里都有。setup、开场续写和第一条玩家消息同为第 1 回合，`startTurn` / `every` 也按它计数                                                                                                            |
| 工具上下文的 `turnNumber`     | 会话里已记录的玩家消息数，包括 setup 的表单提交                                                                                                                                                                                                                                  |
| `ctx.session.lastPlayerInput` | 源执行开始时最近的一条 `PlayerInputSubmission \| null`，包含 `id/sessionId/turnId/formId/values/createdAt`                                                                                                                                                                       |
| `ctx.execution.origin`        | 这次执行因何而起：`player`、`continuation`、`manual`、`background`、`recursive` 或 `resume`                                                                                                                                                                                      |
| `ctx.execution.sourceTurnId`  | 重试一个已提交的回合时，是那个回合的 ID。用它做键，重试时复用上次的掷骰和揭示，不重新抽                                                                                                                                                                                          |
| `ctx.recursionDepth`          | 顶层执行是 `0`，`ctx.recursiveCall` 每嵌套一层加一                                                                                                                                                                                                                               |
| `ctx.world.seats`             | 会话的[座位](./world-model.md#座位)，只读。SDK 的 `actingCharacterOf(ctx.playerActions, ctx.world.characters, seats)` 优先读取行动的角色，否则取主座位的当前角色；`seatCharacterIds` 给出一个座位绑定的角色。guard、工具（`context.world`）和扩展提供者（`ctx.world`）读到同一份 |

`ctx.session.lastPlayerInput` 可能来自更早的回合。有这条记录不等于本回合提交了表单。

#### 嵌套调用（`ctx.recursiveCall`）

`ctx.recursiveCall({ playerMessage, manualTrigger: { runtimeId, payload } })` 在当前执行里发起嵌套运行，副作用随父执行一起提交。它只读取这些字段；会话、语言、设置和模型沿用父执行，其他字段被忽略。

子调用的写入跟着父 handler 走：

- 父 handler 成功时，子调用的写入和父写入一起提交，排在父结果之前。
- 父 handler 失败时（抛错、超时、返回 `failed` 或 `skipped`），子调用的写入一起丢弃。PostRuntime Hook 改写了父结果的状态（例如把失败改成成功）时也丢弃，和父 handler 自己的写入一样。多层嵌套逐层适用：任何一层父 handler 失败，它下面所有层的写入都丢弃。
- 父 handler 调用过 `ctx.recursiveCall` 并拿到子结果后不能挂起：它返回 `suspended` 时，这次运行判为失败，错误说明不能在嵌套调用之后挂起，子调用和父 handler 的写入都不提交。恢复时也不能调用 `ctx.recursiveCall`，所以需要等玩家输入的 runtime 不要发起嵌套调用。
- 嵌套执行里的 runtime（function 或 agent）不能挂起：它挂起时，这次运行判为失败，什么都不保存，父 handler 按普通的失败子结果处理。
- 子调用用 `ctx.progress` 上报的进度作业，和父调用在同一个进度范围里，随父执行的提交一起收尾，同一个 runtime 的多次调用（例如父调用多次触发同一个子调用）共用这个范围；作业在完整身份键（`pluginId`、`runtimeId` 等）内按 `jobId` 和序号去重，所以父子或兄弟 runtime 的作业不会互相冲突；同一个 runtime 的多次调用共用一个身份键，要用不同的 `jobId`。子调用保留自己的执行身份，只是在根执行的进度范围里上报。父 handler 成功时，它们按各自的结果结束；父 handler 失败时，以 `cancelled` 结束。详见[作业收尾协议](./protocol.md#作业进度事件job-status实验性)。
- agent 的 guard 里发起的子调用，只在 guard 返回 `{ skip: true }`、结果仍是跳过时提交；guard 放行、agent 照常运行时丢弃。

挂起的辅助读者仍受源执行的读取依赖检查：它读过的生产者被丢弃时，挂起项和其中缓冲的写入一起丢弃，即使读者没有暂存写入。详见[事务](./transactions.md)。

提交时，顶层 runtime 和它下面所有层的嵌套调用是一个整体，要么全部提交，要么全部丢弃：

- 有故事的执行里，非故事 runtime 的这个整体在一个 savepoint 里提交。其中任何一条写入被拒，整体一起丢弃，故事照常保存。依赖这个顶层 runtime 的下游按[提交规则](./transactions.md#回合级单事务)跟着丢弃。
- 整体里有故事或 setup runtime 的运行时，不论它在顶层还是嵌套在里面，整体按故事的规则提交：其中任何写入被拒，整次执行回滚。

`ctx.recursiveCall` 返回的是嵌套结果的副本。每个结果（包括展平的后代结果）都不含内核持有的 `operationWrites`，不会把写服务提供者的私有暂存值交给调用方。改动返回值不会影响提交的内容和归属。

`manualTrigger.runtimeId` 只能点名调用者自己包里的 runtime：内联 runtime 用包 ID，多 runtime 包用 `<pluginId>/<runtimeId>`。点名别的包会在嵌套执行开始前报错，错误写明目标 runtime 和调用者的包 ID。内置插件和社区插件遵守同一条规则。

跨包请求与响应用[服务](./plugin-extensions.md#公共函数注册与调用)，触发其他包的后续工作用[事件](./plugin-extensions.md#事件怎么触发下游)。

`manualTrigger.runtimeId` 点名一个 `schedule.subagentOnly` runtime 时报错，改用 `ctx.agents.run`。

#### 子 agent

agent 调用方也可声明 [`delegate-batch`](./tools.md#delegate-batch)，并发处理独立请求。它共用原有根执行名额、深度和并发池，子 agent 能力边界相同。函数仍使用 `ctx.agents.run`。

在 `agent.tools.builtin` 声明委托工具不会强制它出现：没有可用目标时工具省略，有目标时 schema 只列出可达项。提示词必须允许工具或目标缺席时独立完成，具体解析规则见[委托工具](./tools.md#子-agentdelegate)。

子 agent 是调用方在自己这次执行里运行的另一个 agent runtime。它有自己的对话记录和预算，**只交回输出**：不产生自己的 proposal、不发事件，也不形成顶层 runtime 结果，所以不会成为提交单位。允许改数据时，它可以通过写服务暂存操作，随委托它的 run 提交；子 agent 失败时这些操作撤回。函数 runtime 用 `ctx.agents.run`，agent runtime 用内置工具 [`delegate`](./tools.md#子-agentdelegate)。

```ts
const result = await ctx.agents?.run({
  target: { contract: "gate-actor@1" }, // or { runtimeId: "my-plugin/guard" }
  brief: "A stranger asks to pass the gate.",
  data: { stranger: "Mara" },
  budget: { maxSteps: 4, timeoutMs: 20000 },
});
// { ok: true, output, stopReason, usage? } or { ok: false, error: { code, message }, stopReason? }
```

<!-- prettier-ignore -->
| 字段 | 含义 |
| --- | --- |
| `target` | `{ contract }`：输出契约是它的那个激活的 `subagentOnly` 提供方，可以是别的包。`{ runtimeId }`：调用方自己包里激活的 `subagentOnly` runtime |
| `brief` | 任务说明，是子 agent 唯一的用户消息。1 到 20 000 个字符 |
| `data` | 可选的 JSON 对象，序列化后接在简报后面，最多 32 KB |
| `budget` | 可选的 `maxSteps` 和 `timeoutMs`。只能比提供方自己的上限更紧；时限也不超过调用方剩下的时间 |

提供方的写法：一个 agent runtime，`io.output.contract` 写它提供的契约，再写 `schedule.subagentOnly: true`（规则见[触发方式](#触发方式)）。它的提示词照常写在 RUNTIME.md 正文里。

运行时的规则：

- **独立的对话**：子 agent 的提示词是提供方自己的正文，加上框架的完成说明，再加简报。看不到调用方的对话；通用子 agent 没有会话历史，角色契约由框架加入亲历历史（见[角色委托](#character-orchestration)）。
- **只读工具**：提供方 `agent.tools` 里没有 `readOnly` 注解的工具（插件工具、数据集的 `-upsert` / `-update` 这类写入工具）、`suspend` 和 `delegate` 都被拿掉。声明了却没注册的插件工具仍按原规则让这次运行失败。数据集工具只保留 `-get` / `-list`。导入的服务工具保留，写服务的导入也保留：子 agent 以自己的身份调用，暂存的操作挂在委托它的 run 上，子 agent 失败时撤回。
- **提交工具**：只读筛选之后，宿主按提供方实际输出 schema 生成 `submit-output`，不授予领域写权限。子 agent 只能交回通过 schema、必需工作和 `ReviewAgentOutput` 的结果；委托结果不会代替父 agent 自己的提交。子 agent 不可挂起。
- **循环 profile**：没写 `agent.loop.profile` 时用 `actor`，不流式显示，也不读玩家插话。
- **模型**：用提供方自己声明的模型分工（slot）。会话的 `runtimeModelOverrides` 按提供方的 runtimeId 生效，挂起后恢复的运行里也一样；调用方的覆盖和请求里的故事模型覆盖都不生效。
- **上限**：一次执行最多同时运行 8 个子 agent，嵌套执行也算在内；子 agent 不能再调用子 agent（深度上限 1）。另有会话设置的累计角色与调用上限，见[执行名额](#character-orchestration)。超过上限的调用立刻得到 `unavailable`，不排队。
- **取消**：调用方被取消、超时或运行结束，子 agent 跟着停下，结果是 `cancelled`。handler 没有等待的子 agent，runtime 收尾前会等它结束。
- **只交回输出**：输出按提供方的 `io.output.schema` 和契约 schema 检查，没通过算 `internal`。Hook 中的 `PreRuntime`、`PostRuntime` 和 `PostContextAssembly` 不为子 agent 触发；循环里的 `PreLLMCall`、`PostLLMResponse`、`PreStep`、`PreToolUse`、`PostToolUse` 和 `ReviewAgentOutput` 照常触发，`ctx.runtimeId` 是子 agent 的。
- **trace**：子 agent 的每个事件都带 `subagentCallId`、`parentCallId` 和 `parentRuntimeId`，另有 `subagent.started` / `completed` / `failed`（见[协议](./protocol.md#子-agent-事件)）。`io.concealed` 的提供方和顶层运行一样隐去内容。
- **熔断**：子 agent 自身的失败计在提供方；只有提供方自己的时限最紧（相同时提供方优先）才算它的超时，模型错误和取消不计。父执行失败或回滚仍计故障，清零则必须真正提交；setup runtime 发起的调用既不计数也不清零。暂停的提供方返回 `unavailable`，仍参与歧义检查。详见[协议 · 故障熔断](./protocol.md#插件故障熔断)。

失败不会抛异常（只有 handler 结束后再调用才抛），而是返回错误码：

这些错误码是[工具错误码](./tools.md#统一返回格式与错误码)的子集。

<!-- prettier-ignore -->
| `error.code` | 含义 |
| --- | --- |
| `invalid-input` | 请求不合法：缺字段、简报太长、`data` 不是 JSON 或太大 |
| `not-found` | 没有符合 `target` 的激活提供方 |
| `ambiguous` | 有不止一个激活的提供方提供这个契约 |
| `unavailable` | 达到深度上限或这次执行的并发上限，或提供方在本会话已因故障暂停 |
| `timeout` | 子 agent 用完了自己的时限 |
| `cancelled` | 调用方或玩家取消了 |
| `internal` | 其他失败：输出不合格、模型出错、工具打转等。错误文字是固定的，原因只记在服务端日志里 |

`ctx.agents` 只在函数 runtime 里有；agent 的 guard 里没有。

#### 会话视图（`store.getSession()`）

`ctx.store.getSession()`（工具里是 `context.store.getSession()`，action 里是 `context.store.getSession()`）返回当前会话的只读视图 `PluginSessionView`，不是会话记录本身：

| 字段                   | 含义                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `phase`                | `setup` 或 `playing`                                                                                                                                                                             |
| `completedPlayerTurns` | 已提交的主循环玩家回合数；setup 和开场不算                                                                                                                                                       |
| `locale`               | 这一局的内容语言                                                                                                                                                                                 |
| `setupRuntimes`        | 每个 setup runtime 的进度，键是 runtime ID：`{ state: "pending", lastError? }`、`{ state: "done", resolution: "completed" \| "waived", warning? }` 或 `{ state: "blocked", reason, lastError? }` |

会话已不存在时，`getSession()` 抛错，当前执行不能继续。缺少插件或可选能力的正常降级不改变这个边界。

#### 随机数（`ctx.random`）

`ctx.random` 是宿主提供的随机源。函数 handler、agent guard、插件工具和 RPC action 的上下文里一定有它，类型上也是必有的字段。

- 骰子和其他游戏内的随机取数用 `ctx.random.int(min, max)`。它返回 `min <= n < max` 的整数，和 `node:crypto` 的 `randomInt` 相同。
- SDK 的 `validateRandomIntRange(min, max)` 是宿主和 `makeRandom` 共用的检查：两端必须是安全整数，`min < max`，区间宽度严格小于 `2 ** 48`，否则抛 `RangeError`。无论是否设置种子，参数规则和错误信息都相同。
- 不要直接用 `node:crypto` 或 `Math.random`。
- 平时它就是 `randomInt`。测试服务端设置 `COVEL_RANDOM_SEED` 后，同一个 runtime（或同一个 RPC action）取的第 n 个数每次运行都相同，脚本会话因此可以重复（见[环境变量](./env-registry.md#runtime-contract)和[录制与回放](../ship/real-model.md#录制与回放)）。
- `shortId` / `shortIdBatch` 的第四个参数必须传它，ID 的随机部分也随之可以重复。SDK 里没有别的随机来源可以退回。

#### 模型看不到的簿记字段

**记录里的簿记字段不给模型。** 会话 ID，行、回合、结果的 UUID，还有写入时间，对模型没有用：它们占 token，抄回来容易抄错；时间戳在行每次重写时都会改变提示词；同一个会话跑两遍，它们也各不相同。

内核把记录写进提示词时会去掉它们：

- `io.selfData` 的每一行是 `- <key> | <值的 JSON>`（`summary` 格式截断到 200 字符）。不带行的 `updatedAt`，值里和 key 相同的 `id` 也不重复。
- 下面这些内容在交给模型之前经过同一个投影：`<runtime-inputs>` / `<runtime-exports>` 的值、`<runtime-activation>` 的载荷、`{{ world.schema }}`、`{{ characters.npcs }}` 的 fields、SDK `characterSheetSegments()` 的玩家表和 NPC fields，以及统一工具结果的 `data` 字段。

属性名和取值都符合才会被去掉：

| 属性名                       | 取值                        | 结果 |
| ---------------------------- | --------------------------- | ---- |
| `id`，或以 `Id` / `Ids` 结尾 | UUID，或全是 UUID 的数组    | 去掉 |
| `timestamp`，或以 `At` 结尾  | ISO 时间                    | 去掉 |
| `sessionId`                  | 任意                        | 去掉 |
| `id`                         | `"npc-lin-yao"` 这类可读 ID | 保留 |
| `date`                       | `"1943-06-01T08:00:00Z"`    | 保留 |

同一个值里，记录的 `id` 是 UUID、另一处又指向这个 UUID（例如 World IR 关系的 `from` / `to`、事件的 `participantIds`），这个 UUID 是引用而不是簿记，在每一处都保留，模型才能对上实体和指向它的引用。只在投影的这一个值里找引用：`io.selfData` 逐行投影，别的行指向它不算。

记录在自身属性、数组或没有独立 `id` 的嵌套对象里重复自己的 UUID，不算另一条记录的引用。有自己 `id` 的子对象是独立记录，包括使用语义短 ID 的子对象；它指向父记录的 UUID 时算引用。

> [!WARNING]
> 这个判断只看名字和取值的形状，分不出剧情里的时间。故事内的时刻如果存成 `diedAt: "1943-06-01T08:00:00Z"`（名字以 `At` 结尾或叫 `timestamp`，取值是 ISO 时间），模型同样看不到它，运行时也没有任何报错。要给模型看的剧情时间请换一个名字（`date`、`diedOn`），或者不写成 ISO 时间（`"1943 年 6 月 1 日清晨"`）。世界包里的数据和插件自己存的数据都适用。世界包里的这类字段，`pnpm validate:world` 会给出 `model-hidden-field` 提醒；插件运行时自己存的数据不在检查范围内。

代码读到的记录不变：`ctx.inputs`、`ctx.activation`、`ctx.pluginData`、`ctx.tools.call` 的返回值都是完整的。

- 插件自己拼提示词（例如直接调用 `ctx.gateway`）时，用 `@covel/plugin-handlers-utils` 导出的 `modelFacingJson(value)` 做同样的事。
- 工具要把一个不透明的句柄交给模型时，用 `withModelView(content, { summary })` 写在模型视图的摘要里。

#### 内核输入 `turn-digest@1`

内核输入 `turn-digest@1` 冻结源回合的事实。前台 runtime 和后台作业读到同一个值，SDK 里的类型是 `PluginTurnDigest`：

| 字段                | 含义                                                   |
| ------------------- | ------------------------------------------------------ |
| `turnId`            | 源回合的 ID                                            |
| `playerMessage`     | 玩家这一回合的输入（行动渲染出的文字）                 |
| `actions`           | 玩家这一回合解析后的行动；没有玩家输入时是空数组       |
| `lastPlayerInput`   | 和 `ctx.session.lastPlayerInput` 同一份快照，或 `null` |
| `narrativeText`     | 这一回合成功的 story runtime 写的正文，用空行连接      |
| `toolCallSummaries` | 成功、可见的工具调用，每次一行简短摘要                 |
| `runtimeResults`    | 已结束的 runtime：`{ runtimeId, status }`              |
| `locale`            | 这一局的内容语言（有时才有）                           |

- `runtimeResults` 是已经观察到的终态 `{runtimeId, status}`，`status` 为 `success/failed/skipped/suspended`。还没结束的 runtime 不会被预测为成功。
- 后台（detached）worker 读的是源执行的快照，不重新查询最新的表单或回合状态。
- 这个输入契约更新之后，旧作业和快照需要重建，不做兼容读取。

#### 内核输入 `operations@1`

`io.inputs.operations: { from: { kernel: operations@1 } }` 读取本次执行里已完成、可提交的上游 runtime 暂存的操作。函数通过 `ctx.inputs.operations.value` 读取，agent 在 `runtime-inputs` 块中读取；工具拿不到这个输入。

值总是存在，形状为 `{ operations: [{ contract, summary, request?, result?, truncated? }] }`，没有操作时数组为空。内核按调用顺序复制并深度冻结它，不带操作 ID、插件 ID、runtime ID 或 run ID。`request`、`result` 是操作记录已有的模型视图，各自独立限长；其中任一视图超过大小限制而省略时带 `truncated: true`，另一份视图仍可保留。消费者应按服务契约读取保留的明细，不能仅凭这个标记认定整个操作缺失。

它不增加调度依赖，但增加提交依赖：读者依赖它读到的每个本次执行的暂存操作，内核在值之外记下这些操作的 ID。操作在提交时没有落库，辅助读者一起丢弃；story 或 setup 读者照常提交并记 `read-dependency.kept`（见[事务 · 回合级单事务](./transactions.md#回合级单事务)）。读者自己的写入被拒绝，不影响它读到的操作。绑定时只收集已结束、可提交的结果，包括嵌套结果；本次执行只保留 `staged` 操作，排除 `discarded` 操作。较早启动的同阶段兄弟 runtime 看不到尚未完成的操作；`post-turn` runtime 能读到 narrative 阶段全部已完成的操作。需要稳定的先后顺序时，声明 `schedule.after` 或使用后续阶段。

重试或恢复失败 runtime 时，来源回合及已提交重试的种子结果只提供 `committed` 操作。它们排在本次执行的暂存操作之前，用于识别已处理的变化；写入不重放，也不建立新的提交依赖。种子中失败、丢弃或仍暂存的操作不出现在输入里。

`detached` runtime 不能声明这个输入，静态校验和加载都会报出字段位置。它的来源快照没有操作记录；只有 `turn-digest@1` 可以读取该快照。内核输入只写 `from`，不带其他绑定选项。

<a id="story-context"></a>

#### 内核输入 `story-context@1`

`story-context@1` 把本回合算出的说明交给故事，例如这回合的检定结果、刚触发的隐藏事件、此刻的世界时间。提供说明的 runtime 不用知道谁是叙事，叙事也不用逐个绑定提供方的契约：

- 提供方是 `pre-turn` 阶段的 runtime，用 `io.storyContext` 声明把自己输出里的哪个值交出去。
- 读者写一行输入，读到本回合全部说明。排序、去重和 token 预算都由内核处理。

```yaml
# 提供方：runtimes/clock/RUNTIME.md
schedule:
  stage: pre-turn
io:
  output:
    contract: world-clock@1 # 不变，其他消费方照常读
  storyContext:
    select: /storyContext # 指向本 runtime 已校验的输出
    priority: high
function: {}
```

```yaml
# 读者：叙事 runtime
io:
  inputs:
    context:
      from: { kernel: story-context@1 }
  visibility: story
```

**提供方（`io.storyContext`）**

| 字段       | 含义                                                                           |
| ---------- | ------------------------------------------------------------------------------ |
| `select`   | RFC 6901 JSON Pointer，指向本 runtime 已校验的输出。不写时取整个输出           |
| `priority` | `high`、`normal` 或 `low`，默认 `normal`。决定排序，也决定预算不够时谁先被省略 |
| `order`    | 同一档里的先后，升序，默认 `0`                                                 |

`select` 取到的值有三种：

- `null`、空字符串或缺失：本回合没有要说的，不出说明。
- 字符串：说明的正文。
- `{ title?, content }`：带标题的正文。不写 `title` 或写成空白时，标题是包的 `displayName`，按会话内容语言解析；包没有 `displayName` 时用包 ID。

正文最多 6,000 字符，标题最多 80 字符，两端空白忽略。超限或形状不对时，这条说明记为 `invalid` 并省略；提供方本身不失败，它的输出照常校验、发布和提交。SDK 导出 `storyContextContributionSchema`，可在提供方的测试里校验自己的值。

静态检查（`pnpm validate:plugin`、安装和加载共用，错误带字段位置）：

- 需要 `schedule.stage: pre-turn`。
- 不能用于 `schedule.detached`、`schedule.background`、`schedule.subagentOnly`、`io.visibility: story` 和 `presentation` runtime。
- `select` 必须是 RFC 6901 JSON Pointer；空字符串就是默认的整个输出，`pnpm validate:plugin` 会提示删掉。
- agent 需要 `io.output.schema`、同目录的 `output.schema.json` 或输出契约，说明从已校验的输出里取。`pnpm validate:plugin`、安装和加载这个 runtime 时检查，因为只有它们看得到文件。function 从 handler 返回的 `value` 里取。

`io.concealed` 的提供方可以使用。说明正文照常交给读者，和绑定契约输入时一样。读者自己不是 concealed 时，它的 `llm.calling` trace 带完整提示词，其中就有说明正文；这和读者绑定 concealed runtime 的契约输入时相同。`story-context.selected` 里，这个提供方的条目只记包的显示名，不记正文，也不记它写的标题（标题可能由模型写出）。

**读者**

- `narrative`、`post-turn` 或 `audit` 阶段里非 detached 的 runtime 可以读，不限于故事 runtime。其他阶段、`detached` 和没有阶段的 runtime 声明它，静态检查报错。
- 值总是存在，形状是 `{ items, omitted }`，SDK 里的类型是 `StoryContextValue`：

| 字段      | 内容                                                                                    |
| --------- | --------------------------------------------------------------------------------------- |
| `items`   | 纳入的说明，按排名：`{ title, content, priority, source: { pluginId, runtimeId } }`     |
| `omitted` | 省略的说明：`{ title, source, reason }`，`reason` 是 `budget`、`invalid` 或 `duplicate` |

- function 用 `ctx.inputs.<name>.value` 读。
- agent 在回合上下文的 `<story-context>` 块里读：先是内核写的一段说明（按指令语言，来自 `prompts/server/story-context.md` 和 `.zh.md`），然后每条一个 `<note title="…">…</note>`。这个输入不出现在 `<runtime-inputs>` 里，内容不发两遍；块里不带插件 ID 和 runtime ID。没有说明时没有这个块。见 [Prompt 结构](./prompt-structure.md#回合上下文)。
- `PostContextAssembly` 能在 `inputSlots` 里读到这个槽，但不能替换它。

**内核怎样构造这个值**

1. 候选：本次执行里已结束、状态为 `success` 的 runtime 结果，加上重试种子，规则和 `operations@1` 相同。只看声明了 `io.storyContext` 的 `pre-turn` runtime。同一个 runtime 本次又运行了，取本次的结果。
2. 按 `select` 取值，按上面的形状校验。不合格的记 `invalid`。
3. 排序：`priority`（`high` > `normal` > `low`）→ `order` 升序 → 包 ID → runtime ID，后两项按 code unit 比较。排序和来源无关，内置插件没有特权。
4. 去重：正文完全相同的只留排名最前的一条，其余记 `duplicate`。
5. 预算：整块最多 `min(3000, 故事模型输入窗口的 10%)` 个估算 token。输入窗口是所选用途的上下文窗口减去为回复保留的部分；不知道时按 3000。按排名装入，放不下的一条整条省略、记 `budget`（不截断，截断会改变规则的意思），后面更小的说明继续装。第一版不给读者调整预算的开关。

故事 agent 读者使用自己实际选中的用途，包括请求的 `modelOverride` 和会话的 `runtimeModelOverrides`，优先级见[用途选择规则](./slots.md#实际选择优先级)。多个故事读者分别计算。故事 function 读者按自己的默认文本用途计算，不读取 agent 覆盖，也不预判 handler 每次调用的 `presetId`。

其他读者仍按 `story` 用途计算，即使没有故事 runtime。预算在输入绑定时确定，不随之后的 `PreLLMCall` 改写或服务商备用切换重算。

**调度和提交**

- 不增加调度边。提供方只在 `pre-turn`，读者在更晚的阶段，阶段屏障保证提供方先结束。提供方失败或跳过，只是少一条说明，读者照常运行。这个输入永远不是必需的。
- 增加提交依赖：读者依赖它纳入的每条本次执行的说明的提供方。提供方在提交时被丢弃，辅助读者一起丢弃；story 或 setup 读者照常提交并记 `read-dependency.kept`（见[事务 · 回合级单事务](./transactions.md#回合级单事务)）。重试种子已经提交，不增加依赖。
- 读者挂起时，这个值和其他输入一起冻结进挂起记录，恢复时用同一份。
- 读者的 trace 记一条 `story-context.selected`：纳入和省略的说明各自的标题、来源、估算 token 数和省略原因，以及预算。来自 `io.concealed` 提供方的条目只记包的显示名（和省略原因）。读者本身是 concealed 时，整条按 concealed 规则清空内容。见[协议](./protocol.md)。

## 高级字段

下面这些字段内置插件都没有用到，写第一个插件时也用不上。它们留给有特殊需要的社区插件。每个字段的类型和取值见[清单字段表](./schema/plugin-manifest.md)和 [runtime 字段表](./schema/runtime-manifest.md)。

<!-- prettier-ignore -->
| 字段 | 用途 |
| --- | --- |
| `covel` | 适配的宿主版本范围，如 `">=0.0.45"`；范围之外的宿主不安装也不加载该包 |
| `homepage`、`author.about`、`author.links` | 包的页面、写给玩家的一段话、带标签的链接，见[作者信息](#作者信息) |
| `contributes.wires` | `registerWires` 注册的服务商 wire ID |
| `contributes.events[].advertise` | `false` 时写故事的模型看不到这个事件，它只给界面和代码用 |
| `contributes.prompt[].position: {depth: N}` | 按消息深度把静态段插进历史，见 [Prompt 结构](./prompt-structure.md) |
| `contributes.commands[].context` | 命令调用 action 时带上的宿主信息：`session`、`active-runtimes`、`models` |
| `contributes.commands[].arguments[].variadic`、`choices` | `variadic: true` 把剩下的词都收进最后一个参数；`choices` 列出参数可选的值 |
| `contributes.settings[].type` 的 `text`、`textarea`、`integer`、`slider`、`slot` | 单行文字、多行文字、整数、滑块、模型分工选择 |
| `agent.loop.maxSteps` | 工具调用最多几步。只调用一个工具就结束的 runtime 可以写 1 或 2 |
| `agent.loop.firstTokenTimeoutMs`、`idleTimeoutMs` | 流式调用的等待时限，见[流式调用的等待时限](#流式调用的等待时限) |
| `agent.loop.loopDetection` | 模型连续重复同一个调用多少次算打转。默认 3，`0` 关闭检测 |
| `agent.loop.maxRecursionDepth` | `ctx.recursiveCall()` 最多嵌套几层。默认 10 |
| `agent.loop.profile`、`steering`、`fallback`、`finalizer`、`corrections` | 循环的行为，见[循环 profile](#循环-profileagentloopprofile) |

### 流式调用的等待时限

- `firstTokenTimeoutMs`：第一次输出之前最多等多久。
- `idleTimeoutMs`：之后两次输出之间最多静默多久，默认 120 秒。
- 一直在输出的模型不会被截断，输出所用的时间也不计入 `timeoutMs`。

首次输出等多久：

- 写了 `firstTokenTimeoutMs`：每次尝试都按这个值等待。
- 没有写：一次尝试最多等 120 秒，并且要给 `maxRetries` 还允许的重试留出时间。最后一次尝试可以用完 `timeoutMs` 剩下的全部时间。之前的尝试等待“剩余时间 ÷ 剩余尝试次数”；这个值不足 60 秒时等 60 秒，但不超过剩余时间的一半。

| `timeoutMs` | `maxRetries` | 各次尝试最多等待  |
| ----------- | ------------ | ----------------- |
| 120 秒      | 3            | 60、30、15、15 秒 |
| 240 秒      | 1            | 120、120 秒       |

所以服务商接了请求却一直不出字时，重试来得及发出。首个输出本来就慢的模型（不流出推理过程的推理模型）应该显式设置 `firstTokenTimeoutMs`，并把 `timeoutMs` 设得足够大。

### 循环 profile（`agent.loop.profile`）

循环 profile 决定插话、工具循环回退、收尾和纠正预算。不写 `profile` 时，story runtime 用 `story`，其他用 `system`；子 agent 默认用 `actor`。三个 profile 都必须通过 `submit-output` 完成，截断或拒绝的供应商响应不能成功。删除 `agent.loop.stream` 和 `agent.loop.truncation`。内部流式传输和工具参数心跳仍用于请求时限，`steering` 独立保留。

<!-- prettier-ignore -->
| 字段 | 作用 |
| --- | --- |
| `profile` | `story`、`actor` 或 `system`，其他字段在它的基础上覆盖 |
| `steering` | 并入玩家插话；接受前收到的新插话会使当前提交作废，下一普通步骤重新提交 |
| `fallback` | `submit-output`：重复业务调用后只提供提交工具；`fail`：以 `loop-detected` 失败 |
| `finalizer.maxSteps` | 步数耗尽或上下文超限时，满足条件后最多再请求一次提交；默认 `true` |
| `finalizer.deadlineReserveMs` | 剩余时间不足预留时，改为一次提交请求；默认 `0`，最多使用时限的一半 |
| `corrections.outputRepair` | 缺少提交、混合批次、JSON/schema/故事格式失败；整数 0–3，`story` 和 `actor` 默认 3，`system` 默认 1 |
| `corrections.review` | `PostLLMResponse` 与 `ReviewAgentOutput` 共用；整数 0–5，默认 2 |
| `corrections.toolUse` | 缺少必需业务工作；整数 0–3，默认 1 |
| `corrections.loopPerturbation` | 进入重复工具回退前的扰动；整数 0–3，默认 1 |

<!-- prettier-ignore -->
| 字段 | `story` | `actor` | `system` |
| --- | --- | --- | --- |
| `steering` | `true` | `false` | `false` |
| `fallback` | `submit-output` | `submit-output` | `fail` |
| `finalizer.maxSteps` | `true` | `true` | `true` |
| `finalizer.deadlineReserveMs` | `0` | `0` | `0` |
| `corrections` | `{ toolUse: 1, review: 2, loopPerturbation: 1, outputRepair: 3 }` | `{ toolUse: 1, review: 2, loopPerturbation: 1, outputRepair: 3 }` | `{ toolUse: 1, review: 2, loopPerturbation: 1, outputRepair: 1 }` |

`profile: story` 和 `steering: true` 要求 story visibility。预留必须是非负整数且小于 runtime 时限。

**纠正预算与输出修复。** 先处理真实响应的 `PostLLMResponse` 拒绝；没有拒绝时，依次检查批次、JSON/schema/故事格式、必需工作和输出审查。每次只归入一种纠正预算。四个计数互相独立，仅在安排下一次尝试时消耗；纠正使用普通步数和同一截止时间，不增加网络重试，也不重复已成功的业务写入。同类预算用尽就失败，不能借用其他预算。有效 JSON 回复正文也不算提交。函数和 gateway 的结构化输出 API 不受影响。

挂起和再次挂起保留这些计数、已用普通步数及准入上限；恢复不是新循环。保存的输出 schema、必需工作规则或插件版本与当前加载结果不一致时，恢复失败，须重建该 agent continuation 及包含它的 checkpoint。成功的业务工作无需重跑，但恢复后仍须提交新候选；没有保存的已接受答案。等待玩家不消耗下一段运行的时限。

**时限前的收尾（`deadlineReserveMs`）。** 必需工作已完成且至少还有 3 秒时，可在步数上限、时限预留或上下文超限处安排一次只提供 `submit-output` 的收尾请求；上下文超限还要求已有完整工具步骤。它经过同一校验和审查，`PreLLMCall` 不能恢复业务工具。成功时保留原结束原因并设 `stop.finalizer: true`。收尾不触发 `PreStep`，拒绝后不再发修复请求。真正的超时、取消和模型错误保持自身原因；收尾也装不下时保留原超限原因。细节见[结束原因](./protocol.md#stop-reasons)。

### 作者信息

插件、世界（`world.yaml`）和合集（`covel-collection.yaml`）用同一组可选字段说明“谁做的、去哪找”。它们只用于展示：宿主不据此做任何判断，其中的文字不进入提示词。

```yaml
version: 1.2.0
author:
  name: Jane Doe
  url: https://example.com
  about: I write small mystery worlds. A new one comes out every month.
  links:
    - label: Community
      url: https://example.com/community
    - label: Support my work
      url: https://example.com/support
license: CC-BY-4.0
homepage: https://example.com/tidefall
```

| 字段           | 说明                                                                      |
| -------------- | ------------------------------------------------------------------------- |
| `author.name`  | 作者或团队名，最多 80 字符。在任何语言下都按原样显示，不翻译              |
| `author.url`   | 作者自己的页面                                                            |
| `author.about` | 作者写给玩家的一段话：自我介绍、其他作品、支持方式。纯文本，最多 500 字符 |
| `author.links` | 带标签的链接，最多 6 条；`label` 最多 40 字符                             |
| `license`      | 许可证：SPDX 标识或简短名称，最多 64 字符                                 |
| `homepage`     | 包自己的页面，例如仓库或文档                                              |

- **链接只接受 `https`**，不能带用户名和密码。`http:`、`javascript:`、`file:` 等地址在清单校验时被拒绝。这些链接是作者提供的第三方地址，宿主没有审核。玩家点开任何一个之前，界面先显示完整地址和域名并说明这一点，确认后才在浏览器中打开。域名以 ASCII 形式显示，用其他文字写成的仿冒域名会显示为 `xn--…`。
- **展示位置**：世界列表（作者 · 版本）、世界详情、开局准备页的世界卡片和插件行、设置里的已安装插件。安装预览只显示作者名，不显示链接。进入游玩后的界面不显示这些内容。
- **翻译**：插件在 `locales/<locale>.yaml` 的 `PLUGIN.md` 一节翻译 `author.about` 和 `author.links` 的 `label`（链接按顺序对应）。世界在 `world.<locale>.yaml` 里翻译同样两处。作者名和许可证不翻译，`pnpm i18n` 不把它们算作待翻译文本。
- **版本号**：列表显示清单里的 `version`。版本只写在 `PLUGIN.md` 里：宿主、安装预览和更新检查都读它，`package.json` 里的 `version` 不被读取。`version` 变化会让已有会话重跑该插件的 setup runtime，所以 setup 的 guard 或 handler 必须对已完成的工作返回跳过。

## World Model 与数据边界

角色 schema、角色和世界记录属于内核的 World Model。插件只读它，写入要走 proposal。

- `ctx.world.characterSchema`、`ctx.world.characters` 和 `ctx.world.worldRecord` 是只读视图。读到的对象是冻结的（`Object.freeze`，嵌套对象也是），修改它会抛 `TypeError`。要排序或改动，先自己复制（`[...ctx.world.characters]`、`structuredClone`）。
- 在本次执行缓冲新的写入之前，重复读取返回的是同一份对象。循环里逐个查角色不会每次复制整份列表。
- 这些领域里合法的上游 proposals，以及本 runtime 已经缓冲的 proposals，对后续的读取可见。
- 写入通过 proposals，在提交时统一校验。
- `ctx.world.dimensions` 以提供者发布的冻结快照为底本，并叠加该视图可见的合法维度 proposal。公共读取与执行内预览的区别见下面的[动态维度](#动态维度)。
- `ctx.world.seats` 是会话的座位，同样冻结。proposal 不改它，玩家用[切换接口](./api.md#会话座位)换当前角色，下一回合生效。

实际读取 `characters` / `characterSchema` 会记录上游生产者，工具和服务共享该调用的读取记录器。辅助读者在生产者被丢弃时一起丢弃，story/setup 保留并记 trace。可见范围、保守粒度和种子排除见 [World Model](./world-model.md)。子 agent 捕获调用准入时的世界快照，成功子 agent 的属性读取归调用方；失败子 agent 的读取丢弃。插件 KV 和递归执行不继承父方上游。

**按名字找角色。** 角色除 `name` 外可以有 `aliases`（同一个人的其他叫法）。

- 把模型写的名字对应到角色时，用 SDK 的 `resolveCharacter(ctx.world.characters, name)`，不要自己比较字符串。它按 ID、名字、别名依次匹配；名字有歧义或不存在时，分别返回 `ambiguous` / `missing`（带最相近的角色）。
- 插件按名字保存自己的记录（好感、关系节点、图鉴条目）时，先解析出角色，用它的 `name` 作键。这样同一个人的两种叫法不会变成两条记录。
- `characterNameKey` 给出比较用的归一形式，`mergeCharacterAliases` 合并别名列表。
- 要从一段文字里找出提到了哪些角色（选角、检索），用 `mentionedCharacterIds(text, characters)`。以空格分词的文字要求词边界（`Rin` 不在 `spring` 里）；被另一个角色更长的名字盖住的命中不算（`会长` 不在 `副会长` 里）。

规则见[别名与按名字解析](./world-model.md#别名与按名字解析)。

**角色类型和 schema。**

- 角色类型是 schema 里声明的开放字符串。`player` 是保留的类型，一个会话可以有多个。要找玩家正在扮演的角色，用 `currentCharacterOf`（见[座位](./world-model.md#座位)），不要用 `find(type === "player")`。
- 角色字段遵守 CharacterSchema 的 attributes。
- 修改 schema 的 proposal 是 `character.schema.set`，payload 直接包含 `types` 和 `attributes`，版本由内核递增。

**插件自己的数据。**

- 插件自有的持久数据经绑定的 `ctx.store.getPluginData(namespace, key)` 和 `listPluginData(namespace)` 访问。读到的值包含本次执行里还没提交的写入，规则见下面的[执行内的插件数据可见性](#执行内的插件数据可见性)。
- 插件不能指定任意的 sessionId 或 pluginId 去读其他插件的私有数据。
- 要跨插件公开数据，用契约、服务或扩展，不要扫描对方的 namespace。

**Lorebook。** Lorebook 条目的身份由 owner 和 id 两部分组成，owner 是 world、plugin 或 player。HTTP 的玩家编辑路径只管理 owner 为 player 的条目。不要用字符 ID、插件 ID 或任意 namespace 来模拟角色表和 Lorebook 的归属。

### 执行内的插件数据可见性

一次执行里的写入要到执行结束才提交。在那之前，插件读自己的数据时，读到的是"已提交的值 + 本次执行里会提交的写入"：

- 自己这个 runtime 已经缓冲的写入。
- 同一个插件里已经完成的上游 runtime 的写入：成功的结果，或者跳过了 agent、但留下了写入的 guard。它们按提交顺序叠加：先上游，再自己；嵌套调用的子结果排在父结果前面；一个结果里先叠 `effects.pluginData`，再叠缓冲的写入。`plugin.data.update` 的操作也按这个顺序计算，和提交时得到的值一样。

`ctx.pluginData.get/list`、`ctx.store.getPluginData/listPluginData`、工具里的 `context.store`（agent 工具和 `ctx.tools.call`）以及数据集工具都这样读。`ctx.pluginData.update` 的提前检查也按这个视图算。

下面这些写入看不到：

- 其他插件的写入。插件只能读自己的数据。
- 同一层的兄弟 runtime。可见的写入在 runtime 开始时取定，同一层并行运行的 runtime 互相看不到。
- 失败的结果，以及让 agent 照常运行的 guard 的写入（它们本来就不提交）。
- 手动重试带来的上一轮结果和后台作业带来的上游结果。它们的写入已经由原来那次执行提交或丢弃，再算一遍会让 `inc` 之类的操作重复生效。
- 嵌套执行里看不到父执行的上游。`ctx.recursiveCall` 开启的执行只看自己这次嵌套执行里的上游。

上游的写入只用来读，不会进入读者自己的缓冲区，所以不会被提交两次。

> [!IMPORTANT]
> 这改变了以前的读取合同：以前每个 runtime 只看到已提交的值和自己的缓冲。现在，同插件里排在后面的 runtime 能读到前面 runtime 本次的写入，不必再靠输入绑定或事件转交。

**读取依赖。** 读到上游写入的 runtime 依赖那次写入。提交时，上游的写入如果被丢弃（例如提交拒绝了它的 proposal），读过它的辅助 runtime 也一起丢弃，错误写成 `read data of <上游 runtime> that did not commit`。丢弃会继续传给它的硬依赖和读过它的写入的 runtime。故事和 setup runtime 不会因此丢弃：它们照常提交，trace 里记一条 `read-dependency.kept`。依赖按读取记录：

- `get` 只依赖还影响返回值的上游写入。runtime 自己先整体写了这个键（`set` 或删除）再读，就不依赖上游。
- `list` 依赖所有写过这个 namespace 的上游 runtime；不带 namespace 的列表依赖所有写过插件数据的上游。

提交规则见[回合级单事务](./transactions.md#回合级单事务)。

**读后计算的替换。** 显式读取同一个键后，后续替换自动受保护，包括带派生值的 `inc` + `merge` 列表。持有对应写工具的 agent 收到 `io.selfData` 注入时也一样。盲写和纯相对操作保持原有语义。放行 agent 的 guard 不把自己的读取作用域交给 agent。见[读取基线前提条件](./transactions.md#read-baselines)。

### 动态维度

`world.dimensions@1` 发布 `{id: {name, description?, schema, value, version}}`。

- 插件读当前值用 `ctx.world.dimensions.<id>.value`。
- 不要从 `worldRecord.dimensions` / `metadata.dimensions` 取当前值，那里是作者的定义和初值。
- 不要扫描另一个插件的 `_dimensions`。

内置的 `world-init` 有四个和维度有关的 runtime。`dimension-clock` 排在时间结算和 `dimension-tracker` 之后。

| Runtime             | 阶段               | 职责                                                                                                                                                                                                                    |
| ------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dimension-context` | pre-turn function  | 不调用模型，读取已提交值并发布 `world.dimensions@1`                                                                                                                                                                     |
| `dimension-tracker` | post-turn agent    | 必须绑定本轮叙事，按作者规则维护；WorldIR 为可选辅证，本轮结算后的世界时钟（`world-time-evolution@1`）为可选输入；`completion: { afterTools: [update-dimensions] }`，无变化也以 `update-dimensions({updates: []})` 结算 |
| `dimension-clock`   | post-turn function | 不调用模型，按本轮结算后的世界时钟（`world-time-evolution@1`，可选输入）计算 schema 里带 `x-derive` 的字段，值有变化时提交 `dimension.update`                                                                           |
| `edit-dimensions`   | manual function    | 玩家改值、确认人工处理或明确跳过                                                                                                                                                                                        |

维度工具把不符合 schema 的值报告为可修正的输入错误，见 [update-dimensions](./tools.md#update-dimensions)。
**读取。**

- `world.dimensions@1` 和 `session.world-context@1` 提供执行开始时冻结的公共快照。
- 函数 handler 和 guard 的 `ctx.world` 在这个底本上叠加已完成上游及自己的合法领域 proposal，供后续计算读取，例如让时钟推导看到本轮维度维护的结果。这是执行内的预览，不是已提交值，也不替换公共快照。
- 内置工具 `world-dimension-get` / `world-dimension-list` 始终读冻结的快照，不叠加调用者自己的写入，也不回退到初值。
- 模板里用 `{{ world.dimensions.<id>.value }}` 取值。默认的提示词段是预算内的投影，不是全量记录。

**写入。**

- 用领域 proposal `dimension.initialize` / `dimension.update`。只有受信的属主可以写。更新带 `expectedVersion`，整批做版本比对（CAS）。
- 普通的 `plugin.data`、batch、delete 写入不能碰 `_dimensions` / `_dimension-settlements`；action RPC 的 store 只读，本来就没有写入方法。
- 维护工具的来源和读取版本集由框架获取，模型只提交新值。
- 没有变化也要调用 `update-dimensions({updates: []})`。不能因为 runtime 成功就推断已经结算。

**结算失败之后。**

- 自动维护失败或没有运行时，保留一张 `pending-settlement` 回执，下一次叙事之前必须解决。
- 下一个玩家动作开始前，宿主先自动重试一次。仍然失败才阻止并提示玩家。
- 恢复用的元数据由 `session.world-context@1` 提供，并经宿主验证。editor 是 manual runtime RPC；重试直接调用 tracker 并带上 `retryFromTurnId`。
- 普通的手改不会自动解决源回合的义务。已经终结的回执不会重复补算。

完整状态和接口见 [World Model](./world-model.md#回合时序与结算回执)和 [API](./api.md#维度编辑与待结算恢复)。

> [!IMPORTANT]
> **BREAKING CHANGE**：旧的九类 raw dimension 格式和旧副本读取已经移除。世界作者使用[统一 definition](./world-data.md#动态世界维度dimensions)；开发期的世界、会话和快照需要重建。维度不提供隐藏剧情的触发层，也不改变角色、背包、好感或时间由谁负责。

### 世界数据导入

```yaml
contributes:
  data:
    facts:
      schema: ./schemas/facts.schema.json
      accepts: [example.facts@1]
```

namespace 接收某个契约，就说明了这个契约的记录长什么样。所以它的 `schema` 就是该契约的公共 schema，不需要在根 `contracts` 里再写一遍。只有两种情况要写 `contracts.<id>`：

- 契约不是数据契约（例如 runtime 的输出契约）。
- 两个 namespace 用不同的 schema 接收同一个契约。这时必须说明哪一份是公共的。

接收世界数据的 namespace 还可以声明 `authoring`（`title`、`summary`、`hint`、`example`、`source` 或 `characterField`、`references`、`generate`）。它告诉世界作者怎样提供这份内容，以及应用内的生成器能不能生成它。

请求期读取示例或准备可生成契约的 schema 失败时，只略过该契约并报告插件、namespace 和原因，不会停用整个插件或阻止其他内容生成。`pnpm describe:authoring --check` 仍把损坏的示例报给作者。

- 只有列出了 `accepts` 的 namespace 才能声明它。
- `source` 是世界包里放这份内容的约定路径（`kind`、`path`、`key`）。世界作者把文件放在这里就能导入，不用写 descriptor。`path` 的最后一段可以写成 `*.<扩展名>`（例如 `data/rules/*.yaml`）：目录里每个这样的文件都是一个 source，按文件名顺序导入。规则见[按约定导入](./world-data.md#按约定导入)。
- `characterField` 代替 `source`：这份内容写在世界角色文件的每条角色记录里，字段名就是它的值（例如 `blueprint`）。内核按角色的 `id` 把它交给接收的插件。见[一个世界一份角色文件](./world-data.md#一个世界一份角色文件)。
- `pnpm describe:authoring` 汇总所有已扫描插件的声明；加 `--check` 会按 namespace 的 schema 校验每份 `example`。
- 字段见 [Plugin manifest 字段表](./schema/plugin-manifest.md)。

记录里有些值写的是世界里别的东西的名字：角色属性的 `id`，或者维度的 ID。用 `references` 把它们声明出来，`pnpm validate:world` 就会在开局之前检查这些值：

```yaml
authoring:
  references:
    - path: attributes[].id
      to: character-attribute
      type: number
      within: [base, max]
```

- `path`：值在每条记录里的位置。字段名用 `.` 连接，字段是列表时在后面加 `[]`。字段名前面写 `**.`，表示在下面任意深度找这个字段。
- `to`：值指向什么。`character-attribute` 是世界 `characterSchema` 顶层属性的 `id`；`world-dimension` 是世界声明的一个维度的 ID。
- `type`（可选，只用于 `character-attribute`）：被指向的属性必须是这个类型。
- `within`（可选）：和这个值同级、必须落在它所指的东西之内的字段。对 `character-attribute`，是必须落在该属性 `min` 和 `max` 之内的数字字段；对 `world-dimension`，是指向维度值内部某个位置的路径（`a.b`，或者一个键的列表），这个位置必须是维度的 `schema` 允许的。
- `values`（可选，只用于 `world-dimension`）：从维度 ID 所在对象读取候选值的路径，语法同 `path`。例如 `equals` 检查整个值，`in[]` 逐项检查列表。声明它时，`within` 最多只能有一个字段：按该字段指向的 schema 检查候选值；字段缺省或路径为空时检查整个维度。检查包括类型、枚举和 schema 的其他约束。缺少候选字段、无法确定路径的 schema 或不支持的 schema 不报候选值错误。

内置的 story-events 这样声明事件条件里的维度。条件可以用 `all` / `any` / `not` 嵌套任意多层，所以路径里用了 `**`：

```yaml
references:
  - path: when.**.dimension
    to: world-dimension
    within: [path]
    values: [equals, notEquals, "in[]"]
```

`pnpm validate:world` 和会话导入、预检、同步都使用这份声明。框架只读取声明的字段，不识别条件运算符名称。数值比较的阈值不一定是维度可取的值，所以不要把 `gte` 等阈值声明成 `values`。

不符合的值报为 `attribute-reference` 或 `dimension-reference` 错误。世界没有写 `characterSchema` 时不检查属性，没有声明任何维度时不检查维度，因为它们要到开局时才生成。只声明插件运行时确实找不到或会拒绝的东西，否则合法的世界会被误报。

世界数据的 source 写 `to: contract:example.facts@1`（省略 `schema` 时就是目标契约的 schema）。框架找到已激活、并声明接受这个契约的 namespace，验证 schema 后把数据分发过去。框架里不识别具体的插件 ID。`contracts` 和接收 namespace 的 schema 必须一致。完整结构见 [World Data](./world-data.md)。

世界数据的 source 可以在 `key` 之外声明 `localeArrayKeys`（例如 `[label]`）。它是附加的身份字段：在 source 的 `key` 和 `id` 之后，用来把嵌套的对象列表和只写了译文的语言文件对上。语言文件里要保留每一个用来匹配的键。见 [World Data](./world-data.md#语言文件namelocaleext)。

### 可检索的数据

```yaml
contributes:
  data:
    facts:
      schema: ./schemas/facts.schema.json
      search:
        text: text
```

namespace 声明 `search` 之后，它的记录进入框架的记忆检索（[`memory-search`](./tools.md) 的 archival 范围）。

- 结果的 `source` 是 `archival:plugin_data`，并带 `pluginId`、`namespace` 和记录的 key。
- `search.text` 是记录值里存放待检索文字的字段名。这个字段不是非空字符串的记录不参与检索。
- 只有插件在当前会话启用时才读取。没有声明的 namespace，框架不读。
- 配置了 embedding 模型时，这些记录和 lorebook、角色记录一起写入向量索引，插件不需要另做处理。

**在插件自己的代码里排序。** 检索由框架完成，插件只决定记什么。要在自己的代码里给一批文字排序（例如在 `prompt.segment@1` 里挑出和玩家输入有关的记录），用 SDK 的 `rankTexts(query, texts, { limit, minCoverage })`。它和框架检索是同一份 BM25 实现，不调用模型。

- `coverage`（0 到 1）表示文本回答了查询的多少，可以用来丢掉只沾到常见词的结果。
- `matched` 是文本含有的查询词个数。除以 `searchTerms(query).length`，就是查询有多大比例落在这条文本上。一句长查询只和文本共有一个日常用词时，这个比例很小。
- `searchTerms` 和 `searchExcerpt` 是配套的切词和摘录函数。

**隐藏数据。** 世界包把 source 声明为 `visibility: hidden` 时，同一份数据导入到接收插件的 `_hidden.<namespace>`（例如 `_hidden.facts`）。

- 插件 runtime 通过 `ctx.pluginData.list("_hidden.facts")` 读取。
- 扩展点、模型工具、`io.selfData` 和公共 API 都读不到它。
- 揭示应该通过本回合的 runtime 输出完成，详见 [World Data · 隐藏数据](./world-data.md#隐藏数据visibility-hidden)。
- 插件自己的代码（function runtime 的 `ctx.pluginData.set` / `ctx.pluginData.update`、插件本地工具产生的 `plugin.data` / `plugin.data.update` 提案）也可以写入自己的 `_hidden.<namespace>`，用于在剧情中追加隐藏内容。写入总是归属提案来源的插件，碰不到其他插件的隐藏数据。
- REST 接口不能写任何 `_` 开头的命名空间；数据集名以字母开头，数据集工具也到不了这些命名空间。

## 提示词与记忆扩展

- **静态段**放在 `contributes.prompt`。每项包含 `id/content/position`，可选 `role`、`when` 条件谓词、`priority` 和 token 预算；宿主的四阶段提示词治理引擎按声明预算与受保护块边界编译装配，宿主自动注册静态段，不需要再声明扩展。`static-prompt` 是保留的注册 ID。
- **动态内容**用扩展点：动态提示词用 `prompt.segment@1`（支持 `when` 条件谓词，受保护的框架提示词块不可被插件抑制），世界上下文用 `session.world-context@1`，历史变换用 `prompt.history-transform@1`，长篇故事记忆用 `history.compact@2`。详见[插件扩展点](./plugin-extensions.md)与[核心扩展点](./extension-points.md)。这些扩展使用同一次执行的快照，不在每次调用时重读清单。
- **记忆块**属于 memory 插件。插件先保留四个默认块，再依次读取活跃的 `memory.block-definitions@1` 服务和经 `memory.blocks@1` 数据契约导入的世界定义，按 `label` 去重追加。相同 `label` 保留先出现的整项，不覆盖其字段；世界定义不能替换默认块。框架不聚合 `memoryBlocks` 或 `summaryFocus` 字段，也没有单独的 working_memory 表。

## 会话插件选择

每个会话启用哪些插件，由 `resolveSessionPlugins` 计算。它读四样东西：玩家明确要的（`requested`）、明确不要的（`excluded`）、授权状态，以及各插件根清单里的契约声明。结果是 `active/autoAdded/rejected`。

- 显式排除优先。被排除的 core 插件也不会被恢复。
- 有明确的提供者被激活时，默认提供者退出。
- 必需的契约会自动补入提供者。缺失、歧义、冲突和授权不足都会返回原因。
- 一个事件 topic 在一个会话里只有一个声明者。两个活动插件的 `contributes.events` 含同一个 topic 时，后被接受的那个以 `event-topic-conflict` 被拒绝，原因里写出 topic 和两个插件的 ID（显式请求先于自动依赖，其余按请求顺序）。topic 是会话内全局的名字，发出者和订阅者往往属于别的插件，所以它只能对应一份 payload schema。两个插件可以同时安装，只是不能进同一个会话。给自己的 topic 加上和插件相关的前缀可以避免撞名。
- 失去必需提供者的插件，以及没人再需要的自动依赖，会被移除。这类拒绝的 `code` 是 `missing-provider` 或 `ambiguous-provider`，`contract` 写出等的是哪个契约。
- 被依赖的插件缺了，依赖它的插件自动停用，不挡开局。创建会话和启用、停用插件时，玩家要的（`requested`）和 `kind: core` 的插件里因此停用的那些，仍写进 `activePlugins`：它们暂时不运行，列在 `unavailable` 里，依赖回来后自动恢复。只有玩家要的插件因冲突等别的原因被拒，创建才返回 `400 plugin_rejected`，正文写出插件 ID 和原因。
- 开局准备页在开局前列出会因此停用的插件、它缺的契约和能提供它的已安装插件，并给出“打开”按钮。游戏界面对 `unavailable` 做同样的提示。
- 开启的插件里没有叙事 runtime（`io.visibility: story`）时，回合不会产生故事。开局准备页和游戏界面都会说明这一点，列出可以打开的叙事插件；一个都没有安装时，提示去“设置 → 插件 → 安装与管理”安装。
- `requested` 和计算出的 `active` 分开保存。自动依赖不会变成玩家的显式选择。
- 世界的 `contract:` 引用 作为 `requiredContracts` 传入。世界和插件一样是依赖方：唯一的提供者自动加入，而且不会被当作没人需要的依赖移除。无法满足的需求在 `unmet` 里返回，原因是 `missing-provider`、`ambiguous-provider`、`approval-required` 或 `excluded`。四种都不阻止创建会话：会话少了这部分照常开始，开局准备页和创建会话的响应（`unmetRequirements`）告诉玩家缺了什么。前两种是安装问题，后两种是玩家的选择。

**世界和玩法包怎样给出初始请求。**

- 世界在 `plugins` 中列出 `pack:`、`plugin:` 和 `contract:` 引用，见[插件选择](./world-data.md#插件选择pluginpolicy)。只有初始包展开到默认请求，独立插件请求同时保留。
- 内置玩法包（`packs/builtin.yaml`）还可以写 `defaultViewMode`（`stage`、`parsed` 或 `plugin:<pluginId>:<viewId>`；桥接视图先请求玩家授权）。AI 创建世界时选了这个玩法包，生成的世界就带上这个 `defaultViewMode`。框架不按玩法包的 ID 做判断：AI 创建世界的选项就是这份目录里的全部玩法包，见 [`GET /api/framework/authoring`](./api.md#get-apiframeworkauthoring) 的 `packs`。
- 推荐项不自动启用，也不会覆盖玩家的显式排除。
- `GET /api/worlds/:id/plugin-plan` 的 `defaultPluginIds` 是初始的显式请求。开局准备页和创建端再用同一个解析器计算活动集合。
- 这个接口返回的各 `requested` 和 `defaultPluginIds` 只含已安装的插件。世界或玩法包请求了但没有安装的插件列在 `diagnostics` 的 `missing-plugin` 项里，保留 `pluginId`、字段 `path` 和可选 `packId`；未知玩法包使用 `unknown-pack` 项并保留引用位置。开局准备页显示提示，缺失的插件 ID 不进入创建请求。

**在开局准备页切换玩法包。**

- 切换玩法包不会改变视图模式。玩法包的 `defaultViewMode` 只在 AI 生成世界时写进世界。
- 切换会替换上一个包贡献的请求，包括世界初始选中的包。
- 仅由初始包请求的插件归该包所有，切换后只有新包也请求它才保留。世界通过 `plugin:` 独立请求的同一个插件仍然保留；包请求和独立请求各自记录来源。
- 世界的独立插件引用和玩家手动添加的请求保留。显式排除继续优先。
- 手动修改会清除包卡片的高亮，但旧包的来源仍然记着，下一次切换不会把旧包累加进来。手动重新启用的包内插件作为手选保留。
- 世界的契约引用仍由解析器独立校验。不能把独立插件引用当作不可取消的必需项。
- 玩法包可以带 `excluded`：选中这个包时关掉其中的插件，`kind: core` 的也一样，玩家可以再打开。切换到下一个包时只撤销上一个包加的排除，玩家自己的排除保留。世界初始选中的包，它的排除从一开始就生效。没有安装的插件不出现在 `excluded` 里。
- “回到最小集合”按钮只留叙事插件（已选的；一个都没选时用 core 里的），以及它们和世界的契约引用拉进来的插件。不会额外要求 `world.dimensions@1` 的提供者；其余的 core 插件和世界独立请求的插件都被排除，玩法包的高亮清除。

**存档固定玩家确认的那一组。**

- 创建会话、启用或停用插件时，解析结果写进会话的 `activePlugins`。这就是玩家确认的集合。
- 插件列表、斜杠命令和执行器都用同一个函数 `resolveConfirmedSessionPlugins` 读它：从 `activePlugins` 出发，用当前安装的版本检查，不补入任何插件。后来新装的插件，`kind: core` 的也一样，不会自己加进旧存档。
- 没有安装、加载失败、当前版本缺少必需的提供者，或者和前面的成员冲突的插件，暂时不运行。原因列在 `GET /api/sessions/:id/plugins` 的 `unavailable` 里，游戏界面给出提示。其他插件照常运行。`activePlugins` 不被改写，插件恢复后它也跟着恢复。
- 不运行就是处处等于停用：不加载它的 runtime，不触发它的钩子，不接受它的服务调用、动作和表单校验，不显示它的面板，记忆检索也不读它的数据。直接调用它的动作返回 `404 plugin_not_active`，错误信息写明原因。
- 授权不影响这个集合。社区插件的代码在获准前不运行，由信任门禁按会话单独检查。
- 想按当前安装的插件重新计算，启用或停用一个插件即可。这两个操作按 `requested` 和 `excluded` 重新解析，再写回 `activePlugins`。

**发现和授权。** 插件发现接口返回的数据区分 `kind`、宿主的 `hostState` 和会话的 `sessionState`，运行时提供 `outputContract`。没有授权的社区插件可以留在请求列表里，但获准前它的代码不运行。许可绑定会话身份和审批范围。

## 本地化与验证

### 静态检查查什么

目录级的 `pnpm validate:plugin <dir>` 和 ZIP 安装共用同一套静态文件和 runtime 检查：

- 引用的 entry、handler、guard、JSON Schema 和 UI 文件必须在包里。
- 每份 JSON UI spec 声明 `view` 或 `webview` 中的一个；`view` 里的组件名必须在[组件目录](./ui-components.md)里；`repeat.statePath` 和 `$item` 的写法必须合法（见 [UI 面板](./ui-panels.md#json-render-绑定速查)）。报错给出 spec 文件和节点的路径。
- `EntryList.props.exitTransition` 只接受字面量 `none` / `fade`；其他列表数据仍可绑定状态。省略时关闭，稳定键与显示上限见[界面组件](./ui-components.md#data)。舞台提供方可声明[同一退场策略](./ui-panels.md#stagecast1)，不写入演员持久状态。
- 内置工具名和插件工具声明、包内的 runtime 引用，以及根契约依赖必须一致。
- `contributes.actionKinds` 的 `name` 不能是基础行动类型、不能重复；`schema` 文件必须在包里并且是 JSON 对象。
- `contributes.datasets` 的 schema 文件必须在包里并且是合法 JSON；`key` 必须是 schema 顶层 `properties` 里的必填属性（schema 顶层没有 `properties` 时跳过）；同名出现在 `contributes.data` 时两边必须用同一份 schema。
- `agent.tools.datasets` 引用的数据集必须在 `contributes.datasets` 里声明，选的工具必须是数据集提供的，同一个数据集不能列两次；生成的工具名不能超过 64 个字符，也不能和框架工具、runtime 声明的工具、`contributes.tools` 或导入服务的工具重名（见[数据集工具](./tools.md#名字与选择)）。
- 跨字段的规则（例如 `schedule.detached` 只能用在 `post-turn` 或 `audit`，故事 runtime 的契约输入必须写 `required: false`）报错时给出文件路径和你写的字段路径，例如 `runtimes/note/RUNTIME.md: schedule.stage: …`。

加载、`pnpm validate:plugin` 和安装用同一份清单规则（`@covel/shared` 的 schema），UI spec 也一样：校验通过的面板，游戏里不会因为格式被去掉。

有的错误只让一个 runtime 永远不能运行，而不影响包的其余部分：

- `auto` runtime 没有写 `schedule.stage`。框架不猜默认的 stage。
- 后台执行的手动或事件 runtime 读同一次执行的输入（见[触发方式](#触发方式)）。

手动放进插件目录的包遇到这类错误时，加载器只去掉这个 runtime，在服务端日志里写明文件、字段和原因，包的其他 runtime、工具和面板照常加载；它的输出契约也不再算这个包提供。`pnpm validate:plugin` 和安装把它报为错误。

开局准备、会话内的插件列表和设置里的已安装插件列表，会逐项显示不可运行的任务和被忽略的字段。提醒不需要展开高级设置就能看到；点「查看原因」可读到清单文件、字段和原因。文件路径相对于插件目录，不显示服务器的安装路径。修正清单并重新加载插件后，提醒随之更新。接口字段见 [`GET /api/plugins`](./api.md#get-apiplugins)。

清单里写了宿主不认识的字段（例如已经删掉的旧字段，或给新版宿主写的字段）时，加载器去掉这个字段，在服务端日志里写明文件和字段，包照常加载，安装也照常进行。`pnpm validate:plugin` 把它报为错误：删掉它，或改成本页写的字段名。

只有整个字段会被去掉：`PLUGIN.md` 顶层的字段、`contributes` 下的一项（包括 `contributes.ui` 下不支持的位置）、内联 `runtime` 或 `RUNTIME.md` 顶层的字段。下面两种情况仍然让加载失败：

- 已知字段里面的未知键，例如 `permissions.fs`、`io.conceal`、`schedule.priority`。宿主不运行一个只看懂一半的声明。
- 像是限制或标识包的字段写错了，例如 `permision`、`gaurd`、`covle`。这些字段是根上的 `id`、`kind`、`version`、`covel`、`provides`、`requires`、`conflicts`、`permissions`、`entry`、`runtime`，以及 runtime 的 `guard`、`permissions`、`effects`、`schedule`、`io`、`function`。报错会说它像哪个字段。

目录级检查还会在插件根目录有 `llm.toml` 时给出提醒：这个文件不会被读取，不影响通过。

这些检查不执行插件代码，不能代替启动时的注册一致性检查。

### 历史窗口里的摘要

`agent.history.includeSummaries: true` 让有限的 `maxTurns` 窗口继续读取持久摘要；默认不带摘要。带窗口的 runtime 不触发共享长篇故事记忆。内置的 guide 使用最近两个回合加摘要；其余内置记账 agent 的窗口是 0 或 1 个回合，取法见 [Prompt 结构](./prompt-structure.md#记账-runtime-的布局)。

### 提示词正文的语言

- 主文件 `PLUGIN.md` / `RUNTIME.md` 的正文，以及 `contributes.prompt` 的固定段，必须是 English。
- 只有简体中文有变体：根文件用 `PLUGIN.zh.md`，子 runtime 用 `RUNTIME.zh.md`。里面只写正文和固定段的 `content`，frontmatter 可以为空。
- 结构字段由主文件决定。变体不能改变契约、工具、stage、超时、提示词段的 ID 或位置。
- 简体中文会话读中文变体。其余语言（包括繁体中文）读主文件。其他语言的变体文件不会被读取。
- `COVEL_INSTRUCTION_LOCALE=en|zh` 可以为所有会话固定指令语言，不改变会话内容语言。指令里要求写入状态或事件的玩家可见文字仍按内容语言生成。没有值时优先按 schema 省略可选字段；例如骰子判定没有可用能力属性时，回执省略 `attribute`，不会填入随指令语言变化的「无」标签。

### 玩家看到的文字

- 玩家可见的标签（`displayName`、`description`、`label`、`title`、`summary`、`about`、`placeholder`）在主清单里写 English。
- 译文放在插件根目录的 `locales/<locale>.yaml`，按清单文件分节，只写译文，可以是任意语言。加载器把它们编译成 locale map。
- 标签文件只能翻译这些字段。写到契约字段或提示词内容上的条目会被忽略，`pnpm validate:plugin` 报为错误。主清单里的内联 locale map 同样报错。
- 同一个文件的 `messages` 一节翻译 UI spec 和代码里的文字（English 原文 → 译文）。界面文字的规则见 [UI 面板](./ui-panels.md#插件-ui-文本规范)，代码用 `translate(ctx, …)` / `labelText(ctx, …)` 读取。
- 格式见 [i18n](./i18n.md#2-本地化插件)。

### 内置插件的额外要求

- 内置插件里模型会读的提示词（agent 正文和固定段）必须有中文变体。function runtime 的正文是说明文档，只写 English。社区插件只需要 English。
- 两种语言必须提到同一组工具、注入块和 `runtime-inputs.<name>`。`pnpm check:prompts` 检查这一点，并用 `plugins/prompt-variants.lock.json` 发现“英文改了、中文没跟”的情况。两边都更新后运行 `pnpm prompts:lock`。
- 提示词拆句与译文核对见[提示词写法](../plugins/prompt-style.md)。文风提醒不阻止插件通过检查。
- 完整规则见 [i18n](./i18n.md#内置语言与扩展边界)。

静态提示词和 runtime 正文的各语言版本，都在加载定义（definition / generation）时捕获。执行时按有效的 locale 从这份快照里选正文，不重新读取正在热更新的文件。语言选择不能改变主清单的权限或执行合同。

### 命令

以内置的 `world-init` 为例：

```sh
pnpm validate:plugin plugins/world-init
pnpm validate:plugin plugins/world-init/runtimes/dimension-tracker/RUNTIME.md
pnpm check:prompts
pnpm --filter @covel/plugin-world-init test
pnpm lint
```

第一条命令的输出：

```text
✓ Static package validation: /Users/you/covel/plugins/world-init
  languages: text en, zh; instructions en, zh
```

- `validate:plugin` 只做静态的作者校验，不执行 entry。
- 内置插件的真实注册、声明对齐和发布验收由 `apps/server/tests/bootstrap/builtin-plugin-entries.test.ts` 检查，随全量 `pnpm test` 运行。这项验收不执行社区插件的 entry。
- 新增行为应该测试正常输出、无效输入和数据归属。涉及执行失败时，还要验证 proposals 不会部分提交。
- 社区插件的服务端代码在玩家授权之后才加载。清单里的声明不是授权本身。

## 内置插件一览

下面是 [plugins/](../../plugins/) 里随 Covel 内置的全部插件。`kind: core` 表示这个插件默认加入每一局游戏，玩家可以明确排除；`kind: plugin` 要选了才启用。“runtime”一列里，“内联”表示只有根文件里的一个 runtime，“无”表示只有 entry、扩展或界面。

<!-- prettier-ignore -->
| ID | 名称 | `kind` | 提供的契约 | runtime | 做什么 |
| --- | --- | --- | --- | --- | --- |
| [affinity](../../plugins/affinity/README.md) | 好感度 | `plugin` | 无 | 内联 | 追踪玩家和 NPC 之间的数值好感度，右栏显示分数、档位和变化；通过 `prompt.segment@1` 只读投影当前分数，通过读服务 `affinity.tier@1` 给其他插件查档位 |
| [branch-reply](../../plugins/branch-reply/README.md) | 备选回复 | `plugin` | `branch-reply@1` | 内联 | 提供多条可切换的回复 |
| [char-creator](../../plugins/char-creator/README.md) | 角色创建 | `core` | `character-creation@1`（默认提供者） | `player-init`、`character-tracker` | 创建主角并逐项回填表单答案，记录故事中的角色变化 |
| [character-agent](../../plugins/character-agent/README.md) | 角色扮演 | `plugin` | `character-actor@1` | 内联（只供委托） | 让一个角色按自己的性格和经历说话，只能由其他 runtime 委托运行 |
| [character-blueprint](../../plugins/character-blueprint/README.md) | 角色资料 | `plugin` | `character-blueprint@1`、`character-presence@1` | `presence` | 保存世界预设的人物资料，以及头像、立绘和声音 |
| [chat-mode-narrator](../../plugins/chat-mode-narrator/README.md) | 聊天式讲述 | `plugin` | `narrative-engine@2` | `plan` / `narrate` | 让故事更像角色对话；舞台在场输入同时供规划和叙事使用 |
| [codex](../../plugins/codex/README.md) | 图鉴 | `plugin` | 无 | 内联 | 整理新发现的地点、人物、物品和传闻 |
| [core-quest](../../plugins/core-quest/README.md) | 任务日志 | `plugin` | `world-ir.vocabulary@1` | `log`、`vocabulary`、`deadline` | 从叙事中登记和推进任务；期限（维度、世界时间或 NPC 好感档位）过了的任务判为失败，并通过 `story-context@1` 告诉故事 |
| [dice-check](../../plugins/dice-check/README.md) | 骰子判定 | `plugin` | `action-check@1`、`check-settlement@1` | `roller`、`recorder` | 为有失败风险的行动做骰子判定；失败的判定按世界数据付出代价（丢物品或推进时钟）；随身物品加修正，关系差的 NPC 和满了的时钟让检定更难 |
| [dm-console](../../plugins/dm-console/README.md) | 主持人面板 | `plugin` | 无 | 无 | 在一个页面里展示在场角色、等你处理的事项、故事和输入框；只有界面，不调用模型 |
| [encounter](../../plugins/encounter/README.md) | 遭遇战 | `plugin` | `combat-settlement@1` | `tactician`、`recorder` | 战斗由骰子按简化的 D&D 5e SRD 规则决定：预掷每轮的攻击，通过 `story-context@1` 告诉故事，按 `combat.round` 回执结算先攻、伤害、状态、敌人生死和主角生命，以及休息和治疗物品 |
| [guide](../../plugins/guide/README.md) | 行动建议 | `plugin` | `scene-prompts@1` | 内联 | 每轮故事后回顾前情，给出可直接采用的行动短句 |
| [history-compaction](../../plugins/history-compaction/README.md) | 长篇故事记忆 | `core` | `history.compact@2`（默认提供者） | 无 | 把较早的对话整理成分段摘要 |
| [inventory](../../plugins/inventory/README.md) | 背包 | `plugin` | `world-ir.vocabulary@1` | `ledger`、`reconcile`、`vocabulary`、`item-op` | 记录物品得失和装备变化；物品可带 `effects.check`、`effects.damage`、`effects.armor` 和 `effects.heal`，通过 `inventory.bag@2` 报给判定和战斗插件 |
| [living-world-rules](../../plugins/living-world-rules/README.md) | 世界规则 | `plugin` | `living-world-rules@1`、`world-info@1` | 无 | 展示世界包里长期生效的规则，并让叙事遵守 |
| [memory](../../plugins/memory/README.md) | 故事记忆 | `core` | 无 | `extract` | 记住剧情、场景、人物关系和主角状态 |
| [narrator](../../plugins/narrator/README.md) | 叙事 | `core` | `narrative-engine@2`（默认提供者） | 内联 | 根据玩家的行动推进故事 |
| [npc-graph](../../plugins/npc-graph/README.md) | 人物关系 | `plugin` | `npc-graph@1`、`graph-rag@1` | `extractor`、`rag-retriever` | 记录人物之间的关系 |
| [pregame](../../plugins/pregame/README.md) | 开局准备 | `core` | `session.opening@1` | 内联 | 开局时读取世界资料，准备第一段冒险 |
| [scene-stage](../../plugins/scene-stage/README.md) | 舞台画面 | `plugin` | `stage-direction@1`、`scene-stage@1`、`scene-cast@1` | `seed`、`direction`、`resolver`、`cast`、`story-cues` | 可选读取故事的场景与在场角色提示，随故事提交舞台变化，允许角色属性缺省；事件仍可覆盖场景、昼夜和演员演出；对白模板使用说话人头像、本地预览与可选分段显示 |
| [soundtrack](../../plugins/soundtrack/README.md) | 配乐 | `plugin` | 无 | `scene`、`cue`、`story-cues` | 可选读取故事的场景与情绪提示，播放世界自带的音乐；场景不依赖舞台画面，事件仍可覆盖 |
| [story-events](../../plugins/story-events/README.md) | 隐藏剧情 | `plugin` | `story-event-cue@1`、`story-event.plan@1` | `intake`、`evaluate`、`plot` | 条件满足前隐藏世界包声明的剧情，满足时交给叙事演出 |
| [tabletop-rules](../../plugins/tabletop-rules/README.md) | 属性判定 | `plugin` | `tabletop-check@1` | `creation`、`check` | 开局配点，并用程序结算属性检定 |
| [turn-policy](../../plugins/turn-policy/README.md) | 轮流发言 | `plugin` | `turn-policy@1` | 无 | 决定每个回合由哪些角色发言：提到谁是谁、固定顺序、随机、手选或 AI 导演；是只读服务 |
| [world-init](../../plugins/world-init/README.md) | 世界状态 | `core` | `world-data-provider@1`、`world.dimensions@1` | `schema-gen`、`dimension-context`、`dimension-tracker`、`dimension-clock`、`edit-dimensions` | 初始化角色属性和世界状态，并持续维护 |
| [world-flow](../../plugins/world-flow/README.md) | 世界流程 | `plugin` | `world-flow@1`、`world.flow@1` | `context`、`advance` | 读取世界包写好的有序阶段，把当前主线提供给故事，并在阶段进入时发出通用事件 |
| [world-ir](../../plugins/world-ir/README.md) | 故事整理 | `plugin` | `world-ir@2` | 内联 | 从本轮故事里提取人物、关系、事件和线索，供其他插件复用 |
| [world-time](../../plugins/world-time/README.md) | 世界时间 | `core` | `world-time-evolution@1`、`world-time-context@1` | `context`、`advance` | 维护日期、时段和时间流向，按本轮故事结算时间变化 |

每个插件的细节以它自己的 `PLUGIN.md` 和 README 为准。

## 代表性实现

想看某种写法的真实例子，从这里找：

<!-- prettier-ignore -->
| 需求 | 内置示例 |
| --- | --- |
| 叙事提供者与用户设置 | [narrator](../../plugins/narrator/PLUGIN.md) |
| 本地工具和 UI 消息 | [guide](../../plugins/guide/PLUGIN.md) |
| 数据集与操作式写入 | [inventory](../../plugins/inventory/PLUGIN.md)、[affinity](../../plugins/affinity/PLUGIN.md) |
| World Model 初始化 | [world-init](../../plugins/world-init/PLUGIN.md) |
| 角色创建与跟踪 | [char-creator](../../plugins/char-creator/PLUGIN.md) |
| 函数运行时与公开输出 | [world-time](../../plugins/world-time/PLUGIN.md) |
| 历史变换扩展 | [branch-reply](../../plugins/branch-reply/PLUGIN.md) |
| 状态摘要槽位 | [core-quest](../../plugins/core-quest/PLUGIN.md) |
| 记忆定义与提取 | [memory](../../plugins/memory/PLUGIN.md) |
| 长篇故事记忆扩展 | [history-compaction](../../plugins/history-compaction/PLUGIN.md) |
| 舞台与媒体记录 | [scene-stage](../../plugins/scene-stage/PLUGIN.md) |
| 背景音乐调度 | [soundtrack](../../plugins/soundtrack/PLUGIN.md) |
| 世界数据进入叙事提示 | [character-blueprint](../../plugins/character-blueprint/PLUGIN.md) |
| 隐藏世界数据与策划 | [story-events](../../plugins/story-events/PLUGIN.md) |

### 数据集（`contributes.datasets`）

数据集是插件声明的一类带类型的插件数据：这个包拥有的一个 namespace，加上其中每条记录必须满足的 JSON Schema。

```yaml
contributes:
  datasets:
    journal:
      schema: ./schemas/journal.json # required: a package-relative .json path
      key: id # optional: the top-level record field that is the key
      ops: [upsertItem, delete] # optional: allowed operations, default all
      tools: [get, list, update] # optional: generated agent tools, derived from ops
      description: What the agent keeps here. # optional: added to the tool descriptions
```

- **名字就是 namespace。** `journal` 数据集对应插件数据的 `journal` 空间。名字用字母开头，只含字母、数字、`_`、`-`，最长 64 个字符；以 `_` 开头的空间留给内核，不能声明。
- `schema` 必须是包内的 `.json` 文件，不能含 `..` 或前导 `/`。
- `key`：记录的哪个顶层字段（字符串值）充当它的键。不写就不推导键，由调用方决定。
- `ops`：这个数据集允许的操作种类，取自 `set`、`merge`、`inc`、`append`、`insert`、`remove`、`upsertItem`、`delete`。不写等于全部；写了就不能为空，也不能重复。
- `tools`：这个数据集给 agent 生成哪些工具，取自 `get`、`list`、`upsert`、`update`。不写时从 `ops` 推出：总有 `get` 和 `list`；`ops` 含 `set` 时加 `upsert`；`ops` 含 `set` 以外的操作时加 `update`。写了就不能为空、不能重复；写 `upsert` 而 `ops` 没有 `set`，或写 `update` 而 `ops` 只有 `set`，都是 `contributes.datasets.<name>.tools` 上的错误。只有在 `agent.tools.datasets` 里引用它的 runtime 才拿到这些工具，见[数据集工具](./tools.md#数据集工具)。
- `description`：1–500 个字符，附在生成的工具描述后面，告诉模型这里存什么。
- 不写的字段按默认处理，编译后的声明总会带齐 `namespace`、`schema`、`ops`、`tools`（`key`、`description` 仅在写了时存在）。编译结果复制到包里每个 runtime 的 `datasets`。
- **与 `contributes.data` 的关系。** 同一个名字同时出现在 `data` 和 `datasets` 里时，两边的 `schema` 必须指向同一个文件：一个 namespace 只有一份 schema。`data` 仍管世界包导入，数据集管 namespace 里的记录。
- 没有声明数据集的 namespace，行为和以前一样。

加载、`pnpm validate:plugin` 和安装都会读取并解析每个数据集的 schema 文件（缺文件、JSON 不合法、路径越出包根会报错），并检查 `key`——当 schema 顶层有 `properties` 时，`key` 必须是其中的属性，并且列在顶层 `required` 里。顶层没有 `properties`（只写 `$ref`、`allOf` 等）的 schema 跳过这项检查。

提交时，插件写入自己声明的数据集 namespace 的每一条 proposal 都按声明校验：

- **操作种类。** `plugin.data.update` 里每个操作的种类都必须在 `ops` 里。整值写入（`ctx.pluginData.set`、`plugin.data`、`plugin.data.batch` 的每一项）算作 `set`，删除（`plugin.data.delete`）算作 `delete`。所以 `ops` 里没有 `set` 的数据集，不能用 `set` 整个覆盖。
- **记录 schema。** 写入后的值（对 `plugin.data.update` 是应用操作之后的结果）必须满足 `schema`。
- 违反任何一条，这条 proposal 以 `code: "dataset-violation"` 被拒，按提交单元规则处理。宿主没有拿到 schema 文档时，写入一律被拒，不会放过。
- `key` 在提交时不检查。数据集工具按[数据集键规则](./tools.md#键的规则与查找) `datasetKey(...)`（SDK 导出）规范化键，查找时先找原样的键，再找规范化的键。插件代码写同一个数据集时，用 `datasetKey(...)` 生成键，才能落在工具找得到的行上。
- plugin action / command RPC 的 `context.store` 只读，不再提供 `setPluginData`；世界数据导入和同步使用同一套数据集规则。整条记录的预置、替换和投影输出都算 `set`；同步真正移除托管记录时需要 `delete`，替换过程中的内部删除不另需 `delete`。`force` 不绕过这些规则。
- 策略来自注册包的声明和捕获的 schema，不依赖 runtime 是否存在，也不因信任或审批而放宽。schema 缺失、无法编译或使用 `$async` 时拒绝写入；记录错误最多报告 3 条。
- 按实际存储的命名空间查策略：`_hidden.notes` 不继承 `notes` 的数据集规则。RPC 和导入保留原样的 key，不重写键，也不检查它与记录字段相等。
- 管理 API 的 `PUT` / `DELETE` 保留为运维覆盖，不检查数据集 schema 或 `ops`；已有的授权、启用状态、保留命名空间和大小限制仍适用。

详见[事务 · 操作式写入](./transactions.md#操作式写入plugindataupdate)。

### 行动类型（`contributes.actionKinds`）

玩家每次提交的是一组行动（见 [API · submit_actions](./api.md#submit_actions)）。内核有六个基础类型：`say`、`act`、`narrate`、`direct`、`advance`、`command`。插件可以再声明自己的类型，不用写服务端代码：

```yaml
contributes:
  actionKinds:
    - name: whisper
      roles: [player] # optional: which seat roles may use it, default [player]
      text: required # optional: required / optional (default) / none
      actor: true # optional: whether it is taken as a character, default true
      schema: ./schemas/whisper.json # optional: the JSON Schema fields must match
      display:
        label: whispers
        icon: ear
        placeholder: Whisper to someone
```

- **线上的类型名是 `<pluginId>/<name>`。** 上例在 `whisper-pack` 里就是 `whisper-pack/whisper`。两个插件可以用同一个 `name`，不会冲突。`name` 用小写 kebab-case，不能是基础类型的名字，在包里不能重复。
- `roles` 不能为空。身份和基础类型的对应见[座位](./world-model.md#座位)。
- `schema` 是包内的 JSON 文件，加载、`pnpm validate:plugin` 和安装都会读取它；缺文件、不是 JSON 对象、路径越出包根都会报错。没有 `schema` 的类型不接受 `fields`。
- `display.label` 是输入框里的名称，也是渲染给模型看的类型名，按会话语言选。输入框直接显示 `display`：`label` 是模式名，`icon` 是图标，`placeholder` 是输入框的占位符；不需要另外声明输入框模式，见[输入框模式](./ui-panels.md#输入框模式)。`fields` 以 JSON 跟在文字后面；没有文字的行动只写类型名和 `fields`，照样进入玩家消息和聊天记录。例如 `【阿雅·耳语】在这边。{"target":"守卫"}`、`【阿雅·让过】`。
- 表单、选项和确认框可以用 `actionKind` 声明玩家的回答算哪种行动（基础类型或 `<pluginId>/<name>`），默认选项是 `say`，表单和确认框是 `act`。回答按这个类型校验座位身份，见 [API · 玩家交互](./api.md#玩家交互-1)。
- 输入框只能显示 `schema` 的一个子集：根是 `type: object`，`properties` 是平的 `string`（可带 `enum`）、`number`、`integer` 或 `boolean`，`required` 只列出已有的属性。超出这个子集的 schema 不显示这种模式（交互仍可提交这种类型），`pnpm validate:plugin` 警告“fields schema of `<name>` cannot be shown in the composer”。服务端校验不受影响。
- 只有这局可运行的插件声明的类型可用。服务端按目录校验每个行动，见 [`GET /api/sessions/:id/action-kinds`](./api.md#行动类型目录)。
- 函数 runtime 从 `ctx.playerActions` 读到行动，`fields` 原样保留，见[handler 上下文里的回合信息](#handler-上下文里的回合信息)。

### 保留的数据命名空间

所有以 `_` 开头的 namespace 都保留给内核。

- 通用 REST 接口和内置模型数据工具不能写入或删除任何 `_` 命名空间。插件 proposal 也受此限制，唯一例外是所属插件代码写自己的 `_hidden.*`；没见过的 `_` 名字和旧的 `_memory` 仍受保护。
- `_hidden.<namespace>` 存放 `visibility: hidden` 的世界数据，以及插件在剧情中追加的隐藏内容。只有所属插件的 runtime 能读，也只有所属插件自己的代码能写。
- 插件日志通过受限的 logger API 产生。业务数据使用 `blocks`、`definitions` 这样的普通名字。
- `__kernel:<subsystem>` 是另一种 owner 分区，插件绑定的读取接口访问不到它。

完整清单和读取权限见[存储架构](../internals/storage.md#plugin-data-ownership-and-reserved-names)。

<a id="character-orchestration"></a>

## 角色委托与执行名额

一个角色提供方的 `RUNTIME.md` 可以只写：

```yaml
---
schedule:
  subagentOnly: true
io:
  output:
    contract: character-actor@1
---
Play the selected character using the supplied profile and witnessed history.
```

省略 `function` 表示 agent；`subagentOnly` 推导 manual 触发，默认 system 可见性。省略输出 schema 时，加载器使用框架 schema；显式 `schema: contract:character-actor@1` 也可以。文件 schema 可以收窄输出，但不能绕过规范校验。包不能发布不同的同名契约 schema。

```ts
const reply = await ctx.agents.run({
  target: { contract: "character-actor@1" },
  characterId: selected.id,
  brief: "Respond to the visitor at the gate.",
  instruction: "Keep the reply short.",
});
```

`characterId` 只供代码路由，`instruction` 是可选的补充简报。按同包 `runtimeId` 找到角色提供方也执行相同校验。角色请求拒绝 `data`，其他契约拒绝这两个角色专用字段。角色必须存在于调用方当前的 `ctx.world`；错误请求不消耗调用名额。

子模型只收到所选角色的 name/aliases/description/fields、[亲历故事](./world-model.md#witnessed-history)、调用方简报和 instruction，另有提供方提示词和框架完成契约。组装后的简报最多 40,000 字符，先减少最旧历史，必要时省略过大的档案字段；原始简报超限直接拒绝。会话内容语言与提供方自己的模型覆盖不变。已声明的读取工具和写服务仍保留，可能提供额外知识；这不是服务端代码沙箱。

角色输出走普通校验和修复流程。修复后仍不合法时返回 `internal` / `stopReason: invalid-output`，丢弃子调用暂存操作。成功结果只回到编排方，不产生独立故事提交单元。编排方按策略顺序组合成功片段、补上 speaker 名字；`intent` 仅供本次编排使用，不自动进入故事或记忆。缺策略、缺角色、角色失败或名额不足时，插件应继续返回有效的叙述兜底。玩家停止仍取消整个执行。

<!-- prettier-ignore -->
| 名额 | 默认 | 范围 |
| --- | --- | --- |
| `maxActors` | 4 | 整数 0–16；一个根执行准入的不同角色 ID |
| `maxSubagentCalls` | 16 | 整数 0–64；所有准入的子 agent 调用 |
| 并发 / 深度 | 8 / 1 | 固定；超限立即 `unavailable`，不排队 |

零关闭对应能力。准入前先解析提供方、校验请求和查角色，再同步占名额；失败或取消不退还已准入次数，同一角色再次调用不多占角色名额。递归调用共用根预算。挂起保存 `{scopeId, limits, calls, actorIds, historySnapshot?}` 及私有调用来源；恢复和再次挂起沿用，兄弟挂起项共享最新值。失败恢复释放 claim 后仍保留已消耗次数。分叉保留次数但隔离根标识；新提交、新的独立重试和续行执行各自新建预算。计数不写成会话偏好，也不从 trace 推算。

函数、guard 的 `ctx.historyFor(characterId, {limit?})` 和插件工具的同名能力返回 `CharacterHistory`；会话绑定、取消和撤销规则与相邻读取 API 一致。设置在会话插件面板或[编排 API](./api.md#orchestration-settings)修改，下次执行生效。

开发数据：丢弃在预算快照机制之前已经委托过子 agent 的未解决挂起项，以及包含它们的快照/checkpoint。普通会话和故事无需重建；不做旧计数推算或双格式兼容。

## 故事请求自动推进

agent 的 `yield: continue` 必须来自已接受且已提交的输出。拒绝、取消、提交失败和子 agent 输出不能启动下一轮；显示正文的本地动画不参与执行决定。

宿主只读取代表这一局的已提交故事：自动调度的故事 runtime（`narrative-engine@2` 的提供者）写了故事时就是它的，同一次执行里手动或事件触发的故事不取代它；它没有写故事时，才看其余已提交的顶层 `io.visibility: story` 故事。恰好一条这样的故事在提交 Hook 处理后仍为 `yield: continue`，才会请求下一轮。没有故事、多个故事或省略 `yield` 都会交还玩家；子 agent 和递归调用的输出不决定推进。附带操作失败不会撤销已保存的故事，也不会单独阻止推进。

下一轮照常经过调度、工具、proposal 校验和提交，内联 post-turn 每轮运行。`ctx.playerActions` 是一个无文本的 `advance`，来源为 `system`；输入 digest 同样保留它。需要的故事导入仍可声明为可选，没有提供方时继续运行。玩家可停止推进；上限和阻止条件见[会话推进设置](./api.md#auto-advance)。

## 可选规划器与故事导出

内置聊天式讲述示范同包组合：`plan` 是 pre-turn 函数，选取安全名字并调用策略一次；`narrate` 是唯一 story agent，读取可选的同包 plan 输入并拥有所有角色委托。故事以 `recordAs: latest-story` 导出完整公开输出，规划器通过同包 `scope: committed` 输入读取上一份，不对本次 narrative 阶段建立反向依赖。策略与角色均可替换或缺失，不放进故事的 requires 或契约 needs。角色声明使用上文的框架规范 schema，不在包内复制一份。

<a id="presentation-runtimes"></a>

## 呈现 runtime

`presentation` 是 function runtime 的受限执行策略，用于按公开故事选择背景、在场角色或配乐。它要求 `schedule.stage: post-turn`、有效的 `io.visibility: system` 和 staged auto 激活。agent、guard、sub-agent、manual、event、background、concealed、挂起和 `recordAs` 都不能使用它。无效声明只停用对应 runtime；校验和安装仍会报告字段路径。

<!-- presentation-file:gallery-display/PLUGIN.md -->

```yaml
---
id: gallery-display
description: Selects art from public story cues.
contributes:
  data:
    art: { schema: ./art.schema.json }
runtime:
  schedule: { stage: post-turn }
  presentation: {}
  io:
    inputs:
      story:
        from: { contract: narrative-engine@2 }
        required: false
  function: {}
  effects:
    reads: [plugin-data:self:art, plugin-data:self:display]
    writes: [plugin-data:self:display]
---
```

示例包里的 `art.schema.json` 定义自己的素材格式；`handler.js` 与内联清单同目录。完整 handler 和后台生成例子见[进阶指南](../plugins/advanced.md#呈现选择器)。不要为了可选的故事输入在包里 `requires: [narrative-engine@2]`。

### 输入与写入

只可绑定 `required: false`、本回合、无 `select` / 格式变换的 `narrative-engine@2` 输入。故事和[自动推进](#故事请求自动推进)读取的是同一条：自动调度的故事 runtime 成功时用它的故事；它没有成功时，本次执行恰好一条成功的顶层公开故事才算，没有或有多条时输入缺席。递归调用写的故事不算，挂起回合释放呈现作业或重试失败的选择器时也一样。同一 runtime 的每次调用分别保留身份，嵌套调用不会挤掉它的顶层故事。只复制通过校验的 `segments` 和 `cues`，不复制业务附加字段、concealed / 非故事 / 失败结果、工具、意图、推理、续接、操作或摘要。

零预算函数在故事提交前读取公开候选；候选故事未提交时，其呈现写入也不会保留。detached 呈现读取 `PreStateCommit` 改写之后实际保存的故事，以及该次提交接受的本插件数据。作业只保存这一份版本化快照，不附带原始上游结果、玩家消息、行动或表单。快照总计最多 256 KiB，每个 namespace 最多 50 行，角色身份最多 100 个；超限整份拒绝，内联读取也一样。

失败的零预算选择器可通过限定 runtime 的重试恢复。宿主核对已提交的原始回合、失败记录和来源诊断，再从实际保存的公开故事与当前自有素材、展示状态构造有界快照；不会把历史原始结果作为呈现输入。来源记录缺失或故事已推进时拒绝恢复，普通手动调用仍不可用。

`ctx.presentation` 提供只读 `characters: {id, name, aliases?}[]`、可选 `viewpointCharacterId` 和 `note(reason)`。身份仅取故事里名字的精确匹配，保留歧义；没有角色描述、私有字段或座位列表。ID 只用于索引展示状态，发给模型的内容仍使用名字。`ctx.world`、历史、exports、services、tools、递归和 agents 不可用；玩家消息、行动和激活 payload 不提供额外内容。普通上下文不会先构造再遮住。能力在结束、取消或超时后失效。

`effects` 必须明确列出自己的非保留 namespace。可读取本包 `contributes.data` 声明且来源非 hidden 的公开素材，或同时列在 writes 中的展示状态；不能使用 `plugin-data:self:*`、`_`、其他插件数据、历史或内核输入。`pluginData.get/list` 及 store 别名执行同一范围检查，不能省略 namespace。

只有声明的本插件 `plugin.data`、update、batch、delete 可以提交。数据集 schema、操作权限、大小、前置条件和媒体引用检查继续生效，Hook 改写后再检查。任一非法 proposal 会丢弃整个呈现单元；旁边的故事和独立辅助单元按原有规则提交。没有故事的执行仍整体成败。不允许故事、角色、维度、lorebook、交互、UI、事件、completion、`asset.generate`、跨插件写服务或嵌套执行。

### 调用预算与后台生成

`presentation: {budget: {calls, generations}}` 的两个整数默认都是 0。`calls` 范围 0–16，统计获准的 gateway 派发；`generations` 范围 0–4，另外统计图片、音乐、语音的输出份数。请求 `n` 张图片必须一次获得 `n` 份额度。文本和对象生成也消耗 calls；缓存命中和可用性探测不消耗。evaluation、转录和任意 HTTP 不开放。

任一正数要求 `schedule.detached: true`，不能 `settle: true`。失去安全叶节点资格、版本变化、快照不可用时只跳过呈现，绝不退回前台生成。故事与下一条玩家输入都不等待生成。普通 pre-turn cast 选择与显式事件覆盖不属于这个策略。

呈现队列已满时仅跳过该次生成，并记录 `no-op / unavailable`；故事与独立辅助写入仍提交，尚未派发的调用不扣额度。

额度按会话代次、真实来源 turn ID 和 runtime 共享。开场、首条玩家消息、每个自动回合各有自己的来源，即使 logicalTurn 相同。来源重试、新作业 ID、关机重排、取消、提供方失败和提交失败都不会补回额度。当前配置只能缩小捕获的上限。内核在外部调用前用持久 CAS 扣除；没有账本时不能付费调用。停滞包装器重新派发会再扣一次；单次逻辑请求内部的 transport attempts 仍由独立 `LLMRequestBudget` 限制，额度不保证精确账单。

`assets:*` / `media:*` 仅开放受限媒体 helper。`ctx.media` 只可读取快照中允许的自有素材 / 展示状态可达的引用，以及本次 helper 生成的引用；仅属于本会话仍不足以读取。没有 `put` / `ingestUrl` 权限。helper 的内部 writer 继续处理 MIME、HTTP / DNS 校验、批次 pin、claim 和补偿。失败或过时结果没有新展示绑定；已发生的外部费用、字节和既有生成缓存不能回滚。提交事务按源快照的写入基线检查目标，较新的显式覆盖或来源结果优先。

### 无产出与信任

调用 `ctx.presentation.note(reason)` 记录固定代码：`no-story`、`no-scene-change`、`asset-missing`、`budget-exhausted`、`unavailable`、`superseded`、`no-output`、`failed`。不能传自由文本。没有展示写入且没有 note 时推导 `no-output`；业务返回值本身不算可见产出。预算拒绝是正常 no-op，可以捕获后继续使用已有素材；未捕获则丢弃未完成写入，不归为插件故障。自身异常、无效输出和超时保持原有故障归属。

每次结算通过 [`presentation.completed`](./protocol.md#presentation-completed) 留下状态、来源关联和额度计数。它不增加每回合玩家通知。呈现 function 仍是已批准的非沙箱服务端 JS；这个 API 策略不替代[代码审批](./plugin-installation.md)，也不限制代码直接使用 Node 的权限。

## 仅提供会话视图的包

包可以只有 `contributes.ui.view`，不声明 `entry` 或 runtime。这样的声明式包不调用模型，也不因提供视图而增加权限。内置 `dm-console` 就是这种包；社区包可组合相同的 [SessionMessages / SessionComposer](./ui-components.md#实时会话视图组件)。图鉴和人物关系也可同时声明右侧面板与独立页面，两者读取同一份自有已提交数据。普通声明式加载诊断只移除无效 spec，不影响其他面板和运行时。示例见[插件界面](../plugins/ui.md#声明式会话控制台)。

## 静态主题声明

`contributes.ui.theme: [./ui/reading-theme.json]` 声明受限静态主题。它可单独存在于无 runtime、无 entry 的包中，不是 view/webview。CLI、应用内校验、ZIP 安装和发现共用同一编译器；坏主题只在发现响应中被移除并返回 `slot: "theme"` 诊断。字段、安全边界与资源限制见[插件主题契约](./theme-packages.md#插件提供的受限主题)。玩家从会话工具栏的“会话主题”明确选择；完整工作流程见[主题契约](./theme-packages.md#在会话中选择)。

### 会话中的可选主题

舞台画面通过公共 `contributes.ui.theme` 声明“舞台阅读”，不自动启用或切换视图。无 entry/runtime 的社区 [Reading theme probe](../../tests/third-party/theme-pack-probe/README.md) 通过同一清单、静态验证、资源路由和会话选择路径工作。玩家操作、严格语法与限制统一见[插件主题](./theme-packages.md#插件提供的受限主题)。

## 页面中的输入框

插件页面使用 `contributes.ui.view` 的 spec 路径。宿主输入框默认显示在页面下方；页面用可选的 `composer: false` 或嵌入 `SessionComposer` 来隐藏它。不增加 placement、runtime 触发类型或提案种类。所属手动 runtime 的调用仍经审批、提案和提交。声明、授权、组合与失效规则见[页面中的输入框](./ui-panels.md#页面中的输入框)。

## 实例级作用域与生态扩展

设 `apiVersion: 2` 且 `scope: instance` 或 `scope: both` 的插件，可以在不开启具体会话的情况下响应实例级事件、暴露全局配置向导或为模型层提供凭据源。这类包可用 `activationEvents` 按需延迟激活，并在入口函数里使用受宿主 [权限治理](./plugin-installation.md#权限与四层策略) 约束的原语：

- **秘密与实例状态**：`covel.secrets` 读取或写入经宿主加密托管的包私有凭据；`covel.instanceData` 持久化非敏感的实例级 JSON 状态；`covel.sandbox` 执行受限的工作线程任务。
- **动作、配置流与生命周期**：`registerAppAction` 注册全局设置动作；`registerConfigFlow` 定义表单、OAuth 回调、设备码、粘贴导入或确认步骤组成的多步骤向导；`onAppEvent` 与 `registerScheduledTask` 处理只读应用事件及有界的周期后台任务；`registerProviderSources` 注册模型连接与凭据解析源（`provider.source@1`）。

外部生态扩展——例如 MCP 工具桥接、备份与导入导出工具、聊天渠道桥接（`channel.bridge@1`）以及 OAuth/订阅式模型来源——都直接组合上述通用契约接入宿主，而无需修改框架内核代码或引入插件特例。
