# 安全边界

这一页说明 Covel 服务端有哪些安全边界，以及每条边界为什么画在那里。它写给要改服务端、部署托管实例，或者想知道“批准一个社区插件意味着什么”的人。

世界数据的静态发现、接收者推导与缺失提示见[接收规则](../reference/world-data.md#data-receivers)。接收声明不满足服务或 runtime 能力依赖。

相关内容在别的页面：

- 每条路由的鉴权约定：[`../reference/api.md`](../reference/api.md#鉴权session-owner-token)
- 环境变量：[`../reference/env-registry.md`](../reference/env-registry.md)
- 桌面端代理设置：[`../reference/desktop-config.md`](../reference/desktop-config.md)
- CI 缓存信任边界：[`CONTRIBUTING.md`](../CONTRIBUTING.md)。发布或显式 commit 可执行任意源码，不能将执行后产生的文件保存到工作流 ref 的缓存。受信任的 Node 摘要校验会拒绝替换文件，但不能授权另一个 ref 写入缓存。
- 远端 Dagger 凭据与可信分支：[`CONTRIBUTING.md`](../CONTRIBUTING.md#dagger-连接验证)。mTLS 验证证书持有者，仓库与分支限制由 GitHub Environment 控制。
- 报告漏洞：[`SECURITY.md`](../../SECURITY.md)

下文多次提到“部署档位”（`DEPLOYMENT_TIER`）。`self` 是默认值，指桌面客户端和自己部署给自己用的实例。`demo` 是给公开网页实例用的档位，为以后的官方网页版准备；官方网页版现在还不支持。`commercial` 是给以后可能有的商业版预留的最严格档位：现在没有账号、租户隔离和配额，这个仓库也不为它更新。`demo` 和 `commercial` 都要求令牌，合称托管档位。

插件文件引用按[声明目录规则](../reference/plugins.md#declaration-paths)解析，并检查解析后的真实路径仍在包内。约定的 `output.schema.json` 也不能通过符号链接逃出包，或从父仓库继承。

游戏 action 流和普通订阅只携带不含正文的步骤/模型/工具/Hook/子调用/gateway 进度。公开 `runtime` topic 只缓存步骤与工具活动的安全副本，不把 trace 内容带入回放；步骤 note 只含固定拒绝类别和计数。concealed 步骤用布尔值 `submissionAccepted` 保留成功提交的处置，不保留工具列表。故事只有提交后才成为消息。提交前，非 concealed 故事 runtime 的 `submit-output` 参数可以作为草稿，只发到发起这次 action 的流；草稿只取输出里的故事正文（`segments` 的正文、`kind`、`speaker`，或 `narrativeOutput`），其他字段、其他工具的参数和审查细节都不进入。草稿是没有经过审查的模型文字：`ReviewAgentOutput`、`PreStateCommit` 等 Hook 仍决定提交什么，被拒绝或回滚的草稿会撤回，但玩家可能已经看到它。只想看审查后文字的玩家选“回合保存后”，作者写 `io.output.live: off`；审核或改写故事的 Hook 声明 `holdsDrafts` 时，会话里的故事等它看过后才显示，被打回或改写前的文字不会显示（见[压住故事草稿](../reference/hooks.md#holds-drafts)）。完整诊断 trace 与显式 trace 订阅仍遵守原有访问、concealed 和委托隐私规则。见[协议](../reference/protocol.md#草稿事件)。

订阅关闭诊断只记录随机连接标识、固定原因与错误类别、阶段、状态码、计数和时长。异常的 `name`、message、stack、cause 及请求 URL、令牌、事件/模型正文都不直接进入这组日志。`X-Covel-Subscription-Id` 只关联控制台记录，不能授权；响应头暴露不改变 CORS origin 或 owner 校验。见[订阅协议](../reference/protocol.md)。

## 声明式执行边界

[声明式分类](../reference/plugin-installation.md#声明式插件)需要完整、有界、不跟随链接的文件清单，以及与加载定义一致的内容摘要。扫描前后签名不一致、当前 registry 替换或文件读取失败，都不能沿用旧的正面证明。授权读取当前发布的 registry；执行快照只冻结运行材料，不冻结权限。旧代码快照的 runtime、工具和服务不能借用新声明式版本的免审批资格；缓存的代码 runtime 和每次实际模块导入仍要求真实代码与 runtime 授权。

静态提示段和 UI 不需要导入插件代码。浏览器例外严格复用已校验的资源路径、类型、大小限制；服务器引用覆盖该例外。新增代码时旧的静态激活不会变成授权，未批准的重载移除旧注册并发布待批准元数据。声明式状态不进入持久化 runtime 清单，也不写入 approval gate。

待批准重载获准后，首次激活使用已发布的模块代次，不能复用以前代次的缓存代码；实际导入和发布仍重新检查授权。见[开发时单插件热重载](../reference/plugin-extensions.md#开发时单插件热重载)。

声明式 runtime 只写自己的数据集和经过验证的角色记录；其他插件数据由其写服务在自己的身份下修改。最终工具名在 hook/override 改写后仍受 `authorizedToolNames` 约束。服务、子 agent、恢复与重试保留更窄的上下文限制。免代码审批不免模型工具审批，也不免沙箱 `bridge: session` 的当前内容授权；页面写能力仍需另外同意。

整批刷新会有界重试扫描期间被其他包激活重新发布的条目，不能把短暂失效的旧缓存当成当前列表状态。

段落模板中的 `CharacterAvatar` 只显示宿主已投影的说话人公开头像；`characterId` 必须匹配，组件不查任意会话或角色槽位。宿主本地放大与关闭不授予插件操作、数据读取或写入能力，也不增加审批。模板仍不接收设置、隐藏 namespace、concealed 输出、私人角色说明、续写或推理内容。退场画面只保存在渲染器内，不进入 snapshot、桥接或模型上下文。见[段落模板](../reference/ui-panels.md#段落模板)。

故事的操作失败提示只投影经校验的正安全整数 `count`；实时回执另带目标持久消息 ID。不投影操作请求、结果、摘要、错误、私密意图、角色笔记、提供方或子调用明细。concealed 和私有委托继续允许不含内容的失败状态与汇总次数，不扩大其内容可见性。公开消息投影不返回任意 metadata；导入内容只作数据渲染，不作为 HTML 或操作重放指令。完整 checkpoint 仍遵守更广的可信所有者恢复契约，这不表示其中没有宿主私有数据。见[消息 API](../reference/api.md#get-apisessionsidmessages)。

`submit-output` 是每次 agent 运行的私有控制工具，不在全局注册表里。自动授权只增加该工具，不扩大业务白名单；函数调用被拒绝。提交参数保留模型来源，不能通过工具结果通道冒充可信 effects。

接受值由内核独立持有，schema、必需工作和审查全部通过后才设定。`PostToolUse` 不能替换它或把失败变成功，`PostRuntime` 不能把未提交的 agent 恢复为成功。输出审查只收到 JSON 复制后的公开自有工具结果，不收到符号属性里的提交元数据和私有子调用值。混合提交先拒绝整批，再执行任何业务工作。concealed trace 隐藏参数、候选值和审查文字，保留不含内容的拒绝类别与次数。

## Host profile

服务端在启动时只做一次判断：把部署档位、实际用的存储和几个开关合成一份宿主配置（host profile，`apps/server/src/host-profile.ts`），放进每个请求。路由的权限检查、媒体路由、服务端设置、请求自带的模型设置和 trace 保留期都问它，不再各自读环境变量。`@covel/ai-provider` 在启动时拿到属于它的那部分（`configureProviderHostPolicy`）。桌面客户端启动服务端时固定传 `DEPLOYMENT_TIER=self`。

宿主配置有三种形态：

- **personal**：`self` 档位，数据存在服务端。桌面客户端、自己部署给自己用的网页版、`pnpm dev` 都是它。路由不要令牌，只有桌面壳设了启动令牌时，配置和文件接口要它。网络边界是回环监听加上 Host 检查。
- **browser-private**：`self` 档位、`NODE_ENV=production`、实际存储是 MemoryStore。玩家数据存在各自的浏览器里，服务端只有临时副本。谁都可以创建会话、生成世界，用自己的密钥列出和测试模型；会话要 owner token；其余超出单个玩家自己的操作都要 operator token。玩家电脑或局域网上的模型经[本地模型中继](#local-model-relay)由浏览器访问。公开体验站用这个形态，部署步骤见[在 Render 上部署体验站](../start/deploy-render.md)，玩家看到的说明见[在公开体验站上玩](../start/hosted-trial.md)。
- **hosted**：`demo` / `commercial`，见 [Hosted auth](#hosted-auth)。

每条路由说明自己要做哪些“动作”，宿主配置决定每种形态怎样回答。表里的 operator 指 operator token（`COVEL_DESKTOP_REST_TOKEN`），可以放在 `Authorization: Bearer`、`X-Session-Token` 或 `?session_token=` 里；“operator（Bearer）”只认 `Authorization: Bearer`。“桌面令牌”指设置了 `COVEL_DESKTOP_REST_TOKEN` 时要带上它，没设置时开放。

<!-- prettier-ignore -->
| 动作 | 包括 | personal | browser-private | hosted |
| --- | --- | --- | --- | --- |
| `session.access` | 读写一个会话 | 开放 | owner token | owner token |
| `session.create` | 创建会话，从快照分叉出新会话 | 开放 | 开放 | operator |
| `session.list` | 列出所有会话 | 开放 | 空列表（`ENABLE_DEBUG_PAGE` 时开放） | operator，否则空列表 |
| `world.write` | 写共享的世界目录 | 开放 | operator | operator |
| `world.generate` | 用服务端的模型生成、修改、翻译世界 | 开放 | 开放 | operator |
| `plugin.community` | 批准、启用、运行社区插件的服务端代码 | 开放 | operator | operator |
| `server.diagnostics` | 自定义模型端点、配置路径、加载错误、哪些密钥已配置 | 开放 | operator，否则省略这些字段 | operator，否则省略这些字段 |
| `model.probe` | 列出供应商的模型、测试一个模型 | 开放 | 开放 | operator |
| `model-db.refresh` | 下载新的模型数据库 | 开放 | operator | operator |
| `server.settings` | 写服务端设置 | 桌面令牌 | 拒绝 | 拒绝 |
| `host.config` | 桌面壳的设置、密钥、代理、数据目录、更新检查 | 桌面令牌 | operator（Bearer） | operator（Bearer） |
| `host.files` | 安装、卸载、重载包，读写原始配置文件 | 桌面令牌；生产环境没有令牌时要 `COVEL_INSTALL_API_ENABLED=1` | 同左 | operator（Bearer） |
| `media.cleanup` | 删除没有会话引用的媒体 | 开放 | operator | `demo`：operator；`commercial`：拒绝 |
| `media.library` | 跨会话的媒体库 | 开放 | 拒绝（503） | 拒绝（503） |

browser-private 一列只对访客开放他们用自己的密钥和存档做的事：创建会话、生成世界、列出和测试模型（设置页靠它添加服务商、测试密钥）。其余全局操作和托管档位一样归运营者，原因各不相同：

- `plugin.community`：社区包的服务端代码没有沙箱，跑在每个访客的密钥都会经过的进程里（见 [Community plugin code](#community-plugin-code)）。
- `server.diagnostics`：配置路径和自定义模型端点属于运营者。公开模型列表只在内置配置实际使用服务商的官方公开地址时显示该地址。
- `server.settings`、`host.config`：服务端设置和宿主配置由运营者用环境变量决定。
- `media.cleanup`：服务端只看得到此刻有镜像的会话，清理会删掉其他浏览器里的存档仍在引用的媒体。

除了这些动作，宿主配置还决定：

- **网络**：只有 personal 形态做 Host 检查（`network.checkHost`）。browser-private 和托管档位靠令牌：访客本来就能直接访问它们，DNS 重绑定的网页拿不到访客拿不到的东西。
- **请求自带的模型设置**：`self` 上可以改模型的全部能力，托管档位只能收窄（`credentials.capabilityOverrides`）。
- **供应商请求**：personal 形态上用户配置的模型地址可以解析到局域网（见 [Self-tier exemption](#self-tier-exemption-core-provider-path-only)），不属于任何会话的请求也能选用社区插件的 wire；browser-private 和托管档位都不行（`credentials.provider`），因为访客彼此是陌生人，云网络里的私有地址可能通向真实的内部服务。
- **保留期**：只有 personal 形态上玩家存的服务端设置（比如 trace 保留多久）算数；browser-private 和托管档位上它们归运营者。

服务端在这些情况下拒绝启动，错误信息写明是哪个变量：

- `DEPLOYMENT_TIER` 不是 `self`、`demo`、`commercial` 之一（大小写和首尾空格不计）。
- 托管档位没有 `COVEL_MEDIA_TOKEN_SECRET` 或 `COVEL_DESKTOP_REST_TOKEN`；`commercial` 没有列出 `CORS_ORIGIN`。
- 托管档位或 browser-private 形态设了 `COVEL_ALLOWED_HOSTS`：Host 检查只在 personal 形态上运行，这个值不起作用。
- `commercial` 设了 `COVEL_MEDIA_CLEANUP_ENABLED`：这个档位上清理接口始终关闭。
- `COVEL_DISABLED_CAPABILITIES` 包含未知的能力键。

### 能力天花板（L1）

除了按路由检查的动作表，宿主配置还会解析一份全局能力天花板（`@covel/shared/permissions` 中的 `CAPABILITY_KEYS`），并通过 `/api/health` 的 `deployment.capabilities` 向客户端公开：

- **personal**：除生产环境未开启安装开关时的 `host.installPackages` 外，其余能力默认处于 `enabled`。自部署运维人员可通过 `COVEL_DISABLED_CAPABILITIES` 在启动时把任意能力向下收紧为 `disabled`（例如在 `personal` 上关闭 `plugin.communityCode`、`network.localModels` 或 `plugin.providerSource`）。
- **browser-private / hosted**：在公开与共享部署形态下，高风险的实例级与本地网络能力在 L1 硬关闭为 `disabled`，包括 `compute.sandboxWorker`、`plugin.instanceScope`、`plugin.providerSource`、`channel.bridge`、`plugin.globalAutoEnable`、`secrets.own`、`net.authProxy`、`net.loopbackCallback`、`network.localModels`、`app.scheduler` 与 `exec.localBridge`；`plugin.communityCode` 与 `net.httpDeclared` 为 `operator-only`（可由环境变量继续收紧为 `disabled`，但任何配置都不能把已被关闭的能力重新打开）。

`apps/server/tests/bootstrap/route-access.test.ts` 列出服务端的每一条 API 路由和它要的动作。新加的路由在写进这张表之前，测试不会通过。测试还用一份把所有动作都关上的宿主配置去请求每条路由，自己读环境变量做判断的路由会被发现；除了 `host-profile.ts`，服务端和核心包里的代码都不能读这几个部署变量。

校验端点 `POST /api/install/validate/plugin` 和 `POST /api/install/validate/world` 复用 `host.files`，不导入或执行包内代码。目录请求先解析真实路径，必须位于对应的允许根目录中，并拒绝符号链接包根。上传复用安装的 ZIP 路径和大小检查，临时文件在请求结束时清理。报告中的包内路径变为相对路径，临时目录、用户目录及其他主机路径被隐藏；CLI 的原始错误文本不进入 HTTP 响应。传入实时插件目录时，世界校验不修改进程的全局数据约定。

### 实例策略与持久化授权

在 L1 宿主能力天花板之下，服务端通过统一的 L1 → L2 → L3 → L4 决策链管理实例策略与按插件持久化授权：

- **L2 实例策略（`permissions.policy`）**：由 `@covel/shared/permissions` 的默认目录策略、`permissions.policy` 服务端设置以及 `COVEL_PERMISSIONS_POLICY` 环境变量合并而成，生效优先级为 `env > stored > default`。Schema 禁止把 `allowAutoPolicy` 为 `false` 的高风险能力设为默认 `allow`，也禁止修改标记为 `reserved: true` 的预留能力（如 `exec.localBridge` 始终保持 `deny`）；L2 只能保持默认或在 L1 允许范围内向下收紧为 `deny`，无法重新打开 L1 关闭的能力；写入仅在 personal 形态开放。
- **L3 持久化插件授权（`plugin_grants`）**：社区插件按 `pluginId` 在数据库 `plugin_grants` 表中存储每项能力的 `allow` / `deny` 决策，并与写入时的 `version`、`contentDigest` 以及声明能力快照 `grantedCapabilities` 绑定：
  - 若包文件发生修改（`stale-digest`）、升级后声明了超出授权快照的新能力（`capability-escalated`）或包清单/摘要不可读（`unreadable`），所有先前的 `allow` 决策自动失效，不再免审批放行。
  - 显式记录的 `deny` 决策保持**粘性**：即使包摘要变化或发生能力升级，已有 `deny` 仍持续阻止该能力，并优先覆盖全局 `trust.sources` 的隐式放行，直到管理员显式更新或清除该插件的授权记录。
  - 写入或清除 L3 授权（包含新增 `deny`、撤销既有 `allow` 或删除记录）时，会同步清除 `RpcApprovalGate` 中该插件已缓存的 L4 会话授权并失效对应的 `provider.source@1` 缓存。授权变更返回后，较早发起的数据库读取不能把权限缓存恢复成旧决定。
- **统一执行面覆盖**：
  - **门控前检查（`RpcApprovalGate`）**：评估需要权限的插件操作时先运行统一策略检查（`evaluateRpcApproval`）：先检查 L1 天花板（`ceiling`）、L2 实例策略（`policy`）与 L3 显式拒绝（`grant`），任一层拒绝即返回 `403`（`capability_disabled`、`capability_denied_by_policy`、`capability_denied_by_grant`）；若均未拒绝，再对服务端代码与 runtime 动作检查有效 L3 持久放行（`persistent-grant`）或可信来源策略（`trusted-source`）；仍未决议时才进入 L4 会话级 / 一次性审批队列（`202 approval-required`）。在共享形态下，`plugin.communityCode: "operator-only"` 同时约束会话插件列表、世界数据投影与编排查询，非运维调用方不会获得社区代码授权。
  - **声明式插件与运行时能力**：`plugin.declarative` 的 L1–L3 策略统一应用于启用、动作预检、插件 RPC、事件派发、浏览器检查点导入、后台任务重试与会话分叉；`net.httpDeclared` 在入口 `covel.http`、function runtime 与 presentation runtime 的全部声明出站请求中实时生效；`plugin.globalAutoEnable` 门控新建会话时声明 `globalSessionDefault: "optional"` 的辅助插件自动加入；`session.bridgeWrite` 门控非框架插件 RPC 与 `plugin-data` 写入；`runtime.highRiskTools` 门控非只读且非幂等的模型工具调用。

[玩家归档](../reference/api.md#get-apisessionsidarchive)比数据库视图和恢复 checkpoint 更窄。它从持久化展示消息里提取已知结构和明确列出的展示字段，不带任意插件 KV、动态 UI spec、角色私有字段、trace 内容和签名媒体 URL。服务端在读取前验证所有者与会话代次，并在发回结果前再次核对代次。BrowserVault 一起读取本地存档和世界。两端都不运行插件；展示过的故事和回答仍可能包含私人信息。

## Outbound requests (SSRF guard)

服务端替玩家向模型供应商发请求。SSRF 防护要保证这些请求不会被引到内网或本机上的服务。

`validateBaseUrl()`（`packages/ai-provider/src/adapters/http.ts`，字符串检查在 `adapters/http/url-safety.ts`）**默认放行**：任何公网 `https` 主机都可以访问，没有主机白名单的环境变量。第三方插件作者要访问自定义的供应商主机，不需要任何配置。

它拦截：

- RFC1918 和链路本地地址（`10.x`、`172.16-31.x`、`192.168.x`、`169.254.x`、`fc00::`、`fe80::`）；
- 云平台的元数据主机名（`metadata.google.internal`、`metadata.internal`）；
- 远程主机上不是 `https` 的 URL，以及不是 `http(s)` 的协议。

URL 里直接写 IP 时（IP 字面量）：

- 在选择传输方式之前，它就按与 DNS 结果相同的完整公网地址规则检查。
- 这条规则还拦截运营商级 NAT、基准测试、文档示例、未指定和组播地址段，也适用于嵌在 IPv6 里的 IPv4。
- 字面量连接不会触发套接字的 DNS 查询，所以不能只靠 DNS 那一层来拦。
- 在 `self` 档位，下面列出的回环地址仍然保留本机服务的例外。

IPv6 地址落在 `2000::/3` 里，并不足以说明它在公网可达。防护还会拒绝：

- IETF 保留和基准测试用的协议地址空间；
- 两个文档示例段 `2001:db8::/32` 和 `3fff::/20`；
- Teredo 和 6to4 过渡前缀。

IETF 分配的、确实全球可达的特定地址段仍然放行。这些特殊用途的分类依据 [IANA IPv6 registry](https://www.iana.org/assignments/iana-ipv6-special-registry/)。

在 personal 形态（桌面端和自部署，`self` 档位的默认形态），回环地址（`localhost`、`127.0.0.1`、`::1`）可以访问，也不要求 `https`。这样 Ollama 这类本机服务才能用：服务端就是玩家自己的机器。

browser-private 形态和托管档位（`demo` / `commercial`）没有回环例外。原因是：

- 在那里，玩家可以在请求级预设（`X-Slot-Config`）里填一个模型 `baseUrl`；
- 而服务端的回环地址上跑着它自己的内部服务。

所以字符串检查和连接时的 DNS 检查都会拒绝这三个名字，对所有调用方都一样：核心供应商请求（包括运营者在 `llm.toml` 里配的端点）和插件的 `fetchWithRetry`。托管运营者要访问同一台机器上的模型，得给它一个公网 `https` 名字。

### DNS pinning

只做字符串检查，会在“检查”和“连接”之间留下一个 DNS 重绑定的空隙：检查时域名指向公网地址，连接时却被改成了内网地址。

直连模式下，下面两类请求都通过一个“钉住地址”的分发器（`adapters/http/dns-safety.ts`）解析 DNS：

- 核心供应商请求（`postJson` / `getJson` / `postFormData`）；
- 插件的 `fetchWithRetry` 辅助函数（`packages/ai-provider/src/plugin-utils.ts`；handler 里是 `ctx.utils.fetchWithRetry`，entry 模块里是 `covel.http.fetchWithRetry`）。

分发器的规则：

- 每一条 A/AAAA 结果都必须是公网可路由的地址。
- 回环主机名必须解析到回环地址（只在 `self` 档位；托管档位直接拒绝）。
- 套接字钉在通过检查的那个地址上，之后不再重新解析。

没有环境变量能关掉这个分发器。测试运行会替换全局 `fetch` 来冒充供应商；只有当这次运行自己的启动代码（`vitest.base.ts`）在 `globalThis` 上设了标记（`outbound-network.ts` 里的 `OUTBOUND_TEST_FETCH_HOOK`），传输层才把请求交给那个替身。用 `NODE_ENV=test` 启动的服务端没有这个标记，仍然走钉住地址的传输。

### Redirects

框架自己发的请求都不跟随重定向：核心供应商请求、模型数据库下载、版本检查、从 GitHub 安装插件。它们都走 `outboundFetch`（`packages/ai-provider/src/outbound-network.ts`），它总是让 Undici 用 `redirect: "manual"`。

- 调用方传 `redirect: "manual"`，就拿到原样的 3xx 响应，由它自己检查每一跳。
- 其他情况（不传、`error`、`follow`）遇到 3xx 直接失败，不发第二个请求。

原因是没有任何检查会看 `Location`：字符串检查只看第一个 URL；IP 字面量不经过钉住地址的 DNS 查询；代理模式下由代理解析下一跳。跟随一个 `302 Location: http://169.254.169.254/` 就会打到云平台的元数据服务。

插件的 `fetchWithRetry` 也一样不跟随；`ctx.media.ingestUrl` 自己跟随，并对每一跳重新做字符串检查。桌面壳对 sidecar 的回环 HTTP 请求显式使用 `redirect: "error"`，拒绝跟随重定向到其他目标。

### Response size ceiling

回答供应商请求的端点可能是玩家自己填的，所以服务端不会对方发多少就缓冲多少。

- 框架从核心供应商请求读到的每个响应体，都边读边计数。计数超过上限就取消读取（`adapters/http/response.ts`，数值在 `adapters/http/constants.ts`）。
- `Content-Length` 超过上限时，在第一次读取之前就失败。

这些上限是安全限制，不是配额，也没有对应的设置项：

- JSON 或文本响应体：256 MiB。包括模型回答、错误响应体、模型列表、带 base64 图片的图片回答、模型数据库下载。
- 二进制媒体响应体（合成的音频）：50 MiB，也就是媒体入库时单个资源的默认上限。
- 流式回答里的单个 server-sent event（空行之前的文本）：256 MiB。流的总长度没有上限，由请求的时间预算来结束它。

响应体超过上限时，这次调用以供应商错误失败，不会对同一个端点重试。配置了备用模型的话仍然会去试，和遇到任何读不出来的回答一样。

这个上限不覆盖插件自己读取的响应：

- `fetchWithRetry` 把 `Response` 直接交给插件代码；
- 插件自己实现的 wire 自己发请求；
- `ctx.media.ingestUrl` 按它的 `maxBytes` 计数。

### 运行时和 HTTP 客户端更新

原生解码器和 TLS 的安全修复来自运行时，不能用上述响应大小限制代替。源码和 Docker 使用至少 Node 26.13.1；供应商请求和桌面壳的 sidecar 请求使用独立的 npm Undici 8.13.1。请求头 `Accept-Encoding: identity` 不能阻止客户端解码服务端返回的 Brotli 响应。

安全更新可以跳过普通依赖的七天等待，但 `minimumReleaseAgeExclude` 只列出经过核对的具体版本。Undici 的传递依赖按各自大版本更新，不强制所有使用方迁到同一大版本。

桌面版锁定 Electron 45.4.1，后端始终以 RunAsNode 启动安装包自身的可执行文件。插件和数据库仍在独立的 sidecar 子进程中执行，通过私有 IPC 管理启动和关闭；窗口关闭 Node 集成。安装包不再携带额外的 Node 运行时，玩家也不需要安装 Node。

Electron 45 已包含 eMudhra 被攻陷中间证书的公钥封锁补丁。它链接 Chromium 的 Brotli；所用 [Brotli 提交 `cfa184a`](https://github.com/google/brotli/commit/cfa184a997ac19454d5a3ae97f6d600aac2445a6) 包含[解码器修复 `0ed4268`](https://github.com/google/brotli/commit/0ed4268a4401abcb4472096340477cf4af7d1a2b)。Electron 45.4.1 内嵌 Node 24.22.3；之后的 Node 24 安全版本不会自动进入安装包，要随 Electron 升级重新核对。

核心 HTTP 路径使用 npm Undici 8.13.1、URL 规范化和 `dns.lookup`，减少对旧版 Node 网络实现中受影响路径的使用；这些措施不能替代原生 TLS/DNS 修复。插件直接调用原生网络 API，以及绕过核心 HTTP 路径的特殊 PostgreSQL 直连配置，仍有残余风险。新增网络路径或升级 Electron 时须重新核对其实际依赖和修复；源码和 Docker 继续使用 Node 26.13.1。

每次受管理的启动、重启和恢复都会检查目标与实际 Electron/Node 版本、平台与架构以及 RunAsNode fuse。主进程和 preload 摘要与目标资源绑定，发布校验读取实际 ASAR 入口及两个 bundle；不匹配或混用资源都会失败，不受环境变量覆盖，也不回退到宿主 Node。子进程环境移除 `NODE_OPTIONS`、`NODE_PATH` 和外来 Electron 模式控制，保留合法 CA、代理和密钥配置。操作步骤见[后端运行时](./desktop-packaging.md#后端运行时)。

### Desktop proxy modes

桌面端的 `system` / `http` / `socks` 代理模式，只让框架自己的核心供应商请求和模型数据库请求走 Undici `ProxyAgent`（`packages/ai-provider/src/outbound-network.ts`）。对这些受信任的目标，由代理一侧解析 DNS，代替本地的地址钉住。

插件的 `fetchWithRetry` 永远走严格、直连、钉住地址的路径。这样第三方代码不能借代理的远程 DNS 绕过插件的网络边界。

### Self-tier exemption (core provider path only)

在 personal 形态（桌面端和自部署，本来就只监听回环地址），直连的核心供应商路径，也就是用户自己配置的 LLM `baseUrl`，接受解析器对主机名给出的任何结果；套接字仍然钉在那个结果上。

这样做是因为单用户机器上有两种常见情况，“只许公网地址”的规则会把它们挡掉：

- TUN 代理（Clash、mihomo、sing-box、Surge）把所有域名映射到私有或基准测试地址段，再按 SNI 路由；
- 局域网里的端点，比如 `192.168.x.x` 上的 Ollama。

这个豁免故意开得很窄。它不适用于：

- 插件的 `fetchWithRetry` 路径：第三方代码不能探测本地网络，桌面安装也不行；
- IP 字面量 URL：字符串检查仍然拦截私有地址字面量；
- browser-private 形态和托管档位（`demo` / `commercial`）：云网络里的私有地址可能通向真实的内部服务。

## Provider keys

模型供应商的密钥有两个来源，走两条路：

- 请求带来的密钥通过 `X-Provider-Keys` 请求头到达，服务端从不保存。它们只在这个请求的异步上下文里（`apps/server/src/request-llm-context.ts`），没有全局的密钥表；不写进磁盘、数据库、检查点或日志，请求日志只记方法、路径和状态码。
- 一个例外是交给后台任务的凭据。回合排队了要在响应之后运行的后台任务时，这个请求的模型服务（包括它的密钥）登记在进程内存里（`apps/server/src/routes/api/plugin-rpc/runtime-job-credentials.ts`）。登记按任务 ID、会话和会话化身绑定，其他请求不能覆盖；worker 开始执行这个任务、会话被删除或者到期（默认 5 分钟）时丢弃。没有交接凭据时，任务只能用服务端自己配置的模型运行；服务端没有能用的模型，任务就留在队列里等待。
- 服务端环境变量里的密钥和平台密钥，以 `envApiKeys` 的形式单独交给网关。

供应商注册表（`packages/ai-provider/src/provider-registry.ts`）只在一种情况下附上环境密钥：解析出的目标 `baseUrl` 的源（origin）与受信任的配置（`llm.toml` 或已注册的供应商默认值）一致。

请求里的自定义连接按 `requestScoped` 规则解析，只信任对应 provider／protocol 的默认来源。服务端某个 preset 覆盖的地址不会因此变成自定义连接的可信来源。模型就绪查询复用实际注册表解析，只公开可用性布尔值，不返回地址、密钥、headers 或内部异常；见[模型查询](../reference/api.md#模型数据库model-db)。

Web 客户端只发送它的请求用得到的供应商的密钥：

- 每个模型角色解析到的供应商（保存的绑定；没有绑定时是服务端自己为该角色配的供应商）；
- 请求里直接点名的供应商，比如探测模型列表时。

没有任何角色用到的供应商，它的密钥不会离开浏览器。服务端是别人的时候，这一点很重要。由插件 `provider.source@1` 托管凭据的供应商同样不会写入 `X-Provider-Keys`。在客户端读到服务端的角色和预设之前，它会发送所有已保存的密钥。（`apps/web/src/services/api/model-settings.ts` 里的 `buildProviderKeysHeader`。）

这条规则防的是这种情况：请求级的自定义预设（`X-Slot-Config` 覆盖）把某个供应商改指向另一个源，如果不设防，它就会收到运营者的密钥。现在这样的预设拿不到环境密钥，也拿不到受信任的默认请求头，必须自带密钥。

内置供应商（`@covel/shared` 里的 `BUILTIN_PROVIDER_CONNECTIONS`）属于已注册的供应商默认值：以其中某个供应商命名的环境密钥，只会附到该供应商的官方源上，不会附到别处。模型列表请求（`POST /api/ai/models`）把目标当作请求级目标来解析，所以同一条规则在那里也成立。

插件不能自己指定模型的地址。它只写想用的用途名（`agent.model` / `function.model`），用哪个服务商、模型、地址和协议，由玩家或运营者的配置决定。插件目录里的 `llm.toml` 不会被读取。所以不论内置还是社区插件、有没有服务端代码，插件的清单和配置文件都没办法让玩家的密钥发到它自己选的地址。

回环地址（`localhost`、`127.0.0.1`、`::1`）上的模型不需要密钥就算就绪：Ollama 这类本机服务不用密钥。这只改变就绪检查；配了密钥仍然会发送，托管档位上出站防护仍然会拒绝这个请求。

插件可以注册自己的文本 wire（`covel.registerWires({ text })`）。wire 是一段替某种协议收发模型请求的插件代码。

- 哪个槽位的 `protocol` 写了这个 wire 的名字，wire 就会收到那个槽位解析出的端点和密钥，以及该槽位每次调用的提示词和回答。
- 没有点名它的槽位，什么都不会给它。
- wire 是插件的服务端代码，所以它能不能运行，由 [Community plugin code](#community-plugin-code) 的规则决定。

一个请求什么时候可以选用某个 wire：

- 请求属于某个会话：只有该会话启用了提供这个 wire 的插件才行（启用集合已经反映了玩家对社区插件的批准）。
- 请求不属于任何会话（连接测试、模型列表、世界生成）：可以选内置插件的 wire。在 personal 形态，唯一的玩家批准了所有已加载的插件，所以也可以选社区插件的 wire；browser-private 形态和托管档位不可以。

请求级预设、`llm.toml` 槽位和运行时自己的槽位偏好都遵守这条规则。不满足时，调用以配置错误失败，错误信息会指出需要启用哪个插件。

密钥在磁盘上怎样存放：

- 桌面端存在 `<covelHome>/keys.env`，是明文的 `KEY=VALUE` 行，文件权限 `0600`，每次写入都会重新设置（在 Windows 上不起作用）。
- Web 端存在 `localStorage`（`covel:keys`）。
- 两处都不加密。渲染进程需要明文才能拼出 `X-Provider-Keys`，所以即使落盘加密，`covel:keys:load` 这条 IPC 通道（只接受受信任的发送方）也还是原样；而在未签名的构建上，Electron `safeStorage` 只会多出一个 macOS 钥匙串弹窗。

文件权限和浏览器的同源策略能挡住其他系统用户和其他网站。它们挡不住以该用户身份运行的代码，其中就包括已批准的社区插件（见 [Community plugin code](#community-plugin-code)）。

历史快照中的 runtime 导出按发布时和读取时两个条件过滤；卸载插件不会取消已经生效的隐藏。详见[快照 API](../reference/api.md)。

## SecretVault 与实例凭据

面向实例级与 OAuth/多账号供应商源的能力受到更细粒度的宿主凭据边界保护，且在 `browser-private` 与托管形态通过 [L1 天花板](#能力天花板l1) 硬关闭（`plugin.instanceScope`、`plugin.providerSource`、`secrets.own`、`net.loopbackCallback`、`net.authProxy`、`app.scheduler`、`channel.bridge`、`compute.sandboxWorker`、`exec.localBridge`）：

- **`SecretVault` 包私有凭据**：仅声明 `permissions.secrets: true` 且取得 L1–L3 `secrets.own` 授权的插件可以通过 `covel.secrets` 读写宿主加密存储的包私有凭据（`apps/server/src/trust/secret-vault.ts`）。配置 `COVEL_CREDENTIALS_KEY` 时采用每文件随机盐的 `scrypt` 派生密钥与 AES-256-GCM（校验 12 字节 IV 与 16 字节标签），并严格拒绝读取未加密的 `encrypted: false` 文件以防降级攻击。凭据按 `pluginId` 严格隔离，摘要或权限变更不放宽跨包读取，卸载插件时同步清除，值也绝不发送给浏览器或记录到日志与 trace。卸载会等待已进入的密钥操作结束。在 `withLock` 回调中仍可访问同一个 key；若在卸载期间申请另一个 key，调用以 `plugin_removing` 失败，不会卡住卸载。
- **临时回环回调（`net.loopbackCallback`）**：配置流的 `browser` 步骤需声明 `permissions.loopbackCallback` 并获授权。把 `ctx.startLoopbackCallback()` 返回的 `session.state` 放进授权 URL 的 `state` 参数。回环监听与手工粘贴都检查该值，并在推进流程前重新检查权限。监听器在接收有效回调、取消或超时后关闭。
- **受限认证代理（`net.authProxy`）**：声明 `permissions.authProxy: true` 且通过 `net.authProxy` 门控后，实例插件的登录/刷新请求方可使用配置好的出站代理通道；当代理模式回退到直连（`direct`）时仍强制使用严格非私有地址 DNS 钉住路径。
- **`provider.source@1` 来源锁定与零泄露**：供应商源解析返回的 `baseUrl` 在宿主端校验是否命中该插件 `permissions.http` 的声明允许源，自定义请求头严格按 RFC 9110 过滤逐跳与危险头并限制总大小；权限或授权变更会立即失效缓存；解析得到的短期 Bearer token 与自定义请求头仅用于当次服务端模型调用，从不写入 `X-Provider-Keys`、Web 响应、错误详情或执行 trace。

## Local model relay

共享形态（browser-private 和托管档位）的服务端访问不到玩家的电脑和局域网，所以玩家电脑或局域网上的模型地址由玩家的浏览器转发，叫作本地模型中继。宿主配置的 `credentials.modelRelay` 决定是否提供；personal 形态不提供，它自己就能访问本机和局域网。玩家看到的说明见[在公开体验站上玩](../start/hosted-trial.md#用自己电脑或局域网里的模型)。

**流程。**

1. 玩家添加了本机或局域网的模型地址，并且服务端在 `/api/health` 报告 `deployment.modelRelay` 时，浏览器用一个页面内随机生成的通道号打开 `GET /api/model-relay/stream`（SSE），并在模型请求里用 `X-Model-Relay` 带上同一个通道号。
2. 服务端为这个请求的 `GatewayOptions` 附上该通道的中继（`apps/server/src/middleware/per-request-llm.ts`）。运行时的 agent 适配器和 function 网关均保留它，覆盖开局、内部模型流及插件调用，再由网关复制进每个服务商配置。交给后台任务的凭据也带着它（见 [Provider keys](#provider-keys)）。
3. 只有同时满足四个条件，`postJson` / `getJson` 才改走中继：宿主是共享形态；配置里带着中继；服务商登记表把这个配置标为 `relayable`，也就是地址来自玩家这次请求，并且没有附带服务端自己的密钥或请求头（服务端环境变量里的密钥、`llm.toml` 里的密钥和请求头）；`baseUrl` 是本机或局域网地址（`isLocalNetworkBaseUrl`，`packages/shared/src/utils/local-network.ts`：回环地址、私有地址段、`100.64.0.0/10`、IPv6 本地地址，以及 `.local`、`.lan`、`.internal`、`.home.arpa`、`.localhost` 结尾的名字）。其余请求照旧经过 SSRF 检查和钉住的连接。走中继的请求，服务端自己不连接这个地址。上传文件的 `postFormData` 不走中继。
4. 服务端通过流把请求（URL、方法、请求头、JSON 正文）交给浏览器。浏览器分几次 POST 回状态和响应头、正文分块、结束或失败（`/api/model-relay/requests/:id/*`），服务端把它们拼成一个流式的 `Response`（`apps/server/src/model-relay/registry.ts`）。

**谁能用一个通道。**

- 通道号是唯一的凭据：32 字节随机数，只在页面内存里，只放在请求头里，不进 URL、日志、trace 或检查点。服务端的中继对象只在闭包里引用它，序列化配置时不会带出来。
- 一个请求只能把模型调用交给它自己点名的通道；回答只被接受给该通道发出的请求号。
- 这几条路由在宿主配置里是公开的（不检查 operator 或 owner token），由通道号保护。跨站写入照常被 Origin 检查拒绝。

**浏览器愿意做什么**（`apps/web/src/services/model-relay.ts`）。

- 只请求玩家在这个浏览器里添加的服务商地址：协议、主机和端口相同，路径在该地址的路径之下，并且仍然是本机或局域网地址。路径里带编码的分隔符（`%2F`、`%5C`、`%2E`）的请求拒绝。`http://[::1]` 拒绝，因为页面策略只能写出 `127.0.0.1` 和 `localhost`。
- 只用 GET 和 POST，`credentials: "omit"`、`redirect: "error"`、`referrerPolicy: "no-referrer"`，并去掉 cookie、host、origin、referer 等请求头。
- 局域网里的普通 http 地址一律拒绝：浏览器的混合内容规则不允许 HTTPS 页面访问它们，页面 CSP 也只放开了本机的 http。
- 不满足条件的请求只回答失败，不会发出。
- 在允许的范围内，服务端可以对这个地址发任何 GET 或 POST，等同于拿到 API 密钥的服务端能调用那家服务商的任何接口。所以玩家应当把地址写到具体的 API 路径（例如 `http://localhost:11434/v1`），让模型服务的管理接口留在范围之外。

**上限。** 每个通道最多 16 个进行中的请求；请求正文 16 MiB，回答 64 MiB（网络路径的上限更高，见 [Response size ceiling](#response-size-ceiling)）；每个分块还受 1 MiB 请求体上限约束；回答头最多等 15 分钟，正文分块空闲超时 60 秒；响应流按字节背压缓冲（单请求上限 4 MiB、进程总计上限 64 MiB）；模型调用最多等 10 秒让通道连上。打开通道和事件流一样按 IP 限流（`RATE_LIMIT_RPM`），每个客户端 IP 最多 4 个并发通道、每个进程最多 512 个通道，超出时 `503 model_relay_busy`。一个通道只有一条流：同一个通道号再连一次，旧的流被关闭，正在进行的请求失败。服务端拒绝格式不对的状态行和响应头（`400 model_relay_invalid_answer`），浏览器的失败说明在进入日志前被压成一行。

**多实例。** 通道只在打开它的那个进程里。多实例部署时，模型请求必须到达持有该通道的实例，否则得到“浏览器没有连接”的错误。

**不进中继的东西。**

- 服务端自己配置的模型地址和密钥：没有 `relayable` 标记的配置照旧走 SSRF 检查，所以共享形态上它们像以前一样连不上本机地址，也不会出现在玩家浏览器收到的请求里。
- 插件的 wire：交给插件代码的服务商配置去掉了中继（`apps/server/src/routes/api/bootstrap/plugin-wires.ts`），插件代码碰不到玩家的浏览器。
- 按地址缓存的结论：同一个本机地址在每个玩家那里是不同的机器，所以中继请求不使用 embedding 维度缓存和“加密推理被拒绝”的缓存。

**桌面窗口和 personal 形态。** 中继在这里完全关闭：路由回答 `404`，不发 `X-Model-Relay`，页面策略不加本机的 http，本机和局域网的模型照旧由服务端直接访问。

## 桌面窗口

桌面窗口启用 `contextIsolation` 和 `sandbox`，关闭 `nodeIntegration`，不启用子 frame 的 Node 集成。Electron 45 的沙箱 preload 不提供 Node 模块 shim 或 `Buffer`；桥接代码只使用 Electron 提供的沙箱 API。`preload.ts` 通过 `contextBridge` 暴露 `window.covelIpc`：应用元信息、只允许白名单通道的 `invoke` 和 `on`；订阅回调拿不到 Electron 事件对象。

敏感 IPC（包括明文密钥、REST token 和设置读写）要求发送方是其 `webContents.mainFrame`，`frame.origin` 非不透明（拒绝 `"null"`）且与主窗口已提交的回环 HTTP 源一致，同时排除 `/plugin-assets/` 与 `/plugin-frame.html` 等插件托管路径。同源子 frame 也被拒绝。恢复通道（重试启动、打开日志、配置或数据目录）同样要求主 frame，但也接受主进程生成的当前启动页。启动页不能读取密钥或 REST token。

`windows.ts` 阻止主 frame 导航或重定向到其他源，以及同回环源上的 `/plugin-assets/` 和 `/plugin-frame.html`；主进程主动加载启动页或应用地址不受此事件守卫限制。`session.defaultSession` 默认拒绝浏览器权限请求与检查，仅对受信任主应用文档放行 `clipboard-sanitized-write`。`window.open` 不创建新窗口：HTTPS 和回环 HTTP 链接交给系统浏览器（同样排除插件托管路径），其他 HTTP 链接先确认，其他协议拒绝。这些限制不能防住受信任主页面内的恶意脚本，也不能隔离已批准的插件服务端代码。

发送方校验和启动错误投递的回归测试在 `apps/desktop/scripts/restart-server.test.mjs`；源、插件路径、权限与启动页 URL 匹配测试在 `apps/desktop/src/trusted-origin.selfcheck.ts`。

## Community plugin code

服务端代码、runtime 和事件使用的内部审批键不能注册或请求为普通 RPC action。声明、entry 注册与请求校验共同执行[保留前缀规则](../reference/plugins.md#contributes-字段)，可信来源不能绕过逐操作审批。

插件的服务端 JavaScript（`entry`、handler、guard、hook、wire）运行在服务端进程里，拥有服务端的全部权限。没有进程沙箱、VM 沙箱或模块沙箱。社区包需要玩家同意，或满足实例的[可信来源策略](../reference/plugin-installation.md#可信来源)，才可执行代码；策略只减少 server-code 与 runtime 提示，不提供沙箱，也不能防住 GitHub 账号失窃，发布签名元数据仍未实现：

- 写服务（`access: write`）让提供者的代码在别的插件的回合里改它自己的数据。能力快照把它记成 `<契约> (write)`，可信来源的包新增写服务或把服务改成写服务都会重新提示（见[能力快照](../reference/plugin-installation.md#能力快照)）。写入以提供者的身份经过 PreStateCommit、数据集规则和提交，写服务拿不到模型和 HTTP 能力。提供者的原始暂存值只留在内核的提交计划里；`ctx.recursiveCall` 返回的每个结果（包括展平的后代结果）都去掉 `operationWrites`，调用方只能通过服务声明的输出获知这些值。
- v1 接受的边界是：插件目录必须由可信的本地文件系统写入者控制。能写入该目录的人可以替换包文件，并伪造 `.covel-install.json` 中的来源、摘要和能力快照。完整性验证不能防御本地文件系统写入。
- 清单读取共用纯 YAML 解析入口（基于 `yaml` v2 `core` schema），加载、安装、校验和本地化工具在解析前拒绝 `---js` 等引擎指令，并限制别名展开次数、多文档流与未解析自定义标签；本地化清单合并仅接受受允许的自然语言文本覆盖，不覆写结构化子树。
- 批准之前，`community` 包只是数据。安装、预览、列表和校验只解析它的文件，一个都不 import。两阶段批准（先 `covel:plugin-server-code`，再授予具体操作，见 [Hosted auth](#hosted-auth)）把守着第一次 import。
- 批准之后，这些代码能做服务端进程能做的一切：读写服务端系统用户的文件（`keys.env`、`llm.toml`、SQLite 文件），读 `process.env`，打开套接字，启动进程。
- `permissions.http` 是插件 API 上的白名单，每个包（内置或社区）的每条框架请求通道都按它检查（`packages/runtime/src/function-runtime/http-permissions.ts`）：
  - runtime 的 `ctx.utils.fetchWithRetry`、`ctx.media.ingestUrl` 以及建立在它们之上的媒体绑定，按该 runtime 的声明检查。
  - `entry` 模块的 `covel.http`（工具、钩子、RPC、表单校验器、服务、扩展、wire 都用它），按整个包的声明检查：根 `PLUGIN.md` 的 `permissions.http` 加上每个 runtime 的（`apps/server/src/routes/api/bootstrap/entry-http.ts`）。
  - 服务和扩展的处理函数收到的 `context.utils` 换成提供方自己包的检查，不借用调用方的。
  - wire 正在服务某个用途时，还可以访问该用途配置的端点。这个地址由玩家设置，不由插件声明。
  - 这项检查不看来源：白名单是能力声明，不是信任等级，内置包没有声明的源同样访问不了。SSRF 检查对所有包都照常进行。
- 这份白名单能阻止一个包通过这套 API 访问它没有声明的源。它阻止不了直接调用全局 `fetch` 或 `node:https` 的代码。
- 插件注册的媒体 wire 和文本 wire 一样带着提供它的插件：会话里只有启用了该插件才能选用；不属于任何会话的请求，只能选用内置插件的 wire，`self` 形态下也能选用社区插件的。
- `framework` 是保留的 ID，没有包能用它。请求里写 `pluginId: "framework"` 只会执行框架默认动作，路由的信任判断和实际执行的处理函数是同一个。
- 绑定会话的存储视图、按插件查找工具、proposal 管线，都是插件 API 的权限边界，也有同样的局限。
- action / command RPC 的 scoped store 只读，不是写入口。世界数据导入按注册包捕获的数据集声明检查写入，不从已加载 runtime 推断策略，零 runtime 的包也适用。审批与信任不放宽 schema、操作种类或大小限制。管理 plugin-data PUT / DELETE 保留运维覆盖和已有授权限制；这不构成对获准服务端 JavaScript 的沙箱。
- 读服务的 `ctx.pluginData` 绑定会话和提供方插件，过滤 `_hidden.*`，每次返回独立副本；`world` 复制调用方视图，`getOwnSettings()` 只读提供方设置。服务拿不到写入方法或 proposal 通道，见[服务上下文](../reference/plugin-extensions.md#服务能拿到什么不能拿到什么)。

`ctx.gateway.resolveSlot()` 是同一类边界。

- 不管问的是哪个槽位名，它都返回该槽位或预设的 `apiKey` 和鉴权请求头。实现自己 wire（`registerWires`）的插件需要这些来调用它的供应商。
- 插件清单只通过 `type: slot` 的设置项提到槽位，设置的值是玩家运行时的选择，所以没有一份静态名单可以拿来限制。
- 一个包就算不能从 `resolveSlot` 读到密钥，也能从它自己 wire 的 `config` 里读到，或者从它所在的进程里读到。
- 所以只在这一个方法上做按槽位的检查，看起来像隔离，其实不是，因此没有这样的检查。
- 替另一个插件发起的服务调用，从不携带密钥材料（`packages/runtime/src/plugin-services.ts` 里的 `lendGateway`）。

> [!IMPORTANT]
> 只有当你愿意把自己的供应商密钥交给某个社区包的作者时，才批准这个包。

因此，批准一个社区包，就等于把运行服务端的那个系统账号托付给它的作者。安装对话框和授权对话框都会说明：这些代码在没有进程沙箱的情况下运行。

有两个更省事的办法考虑过，但没有采用。原因相同：它们看起来像隔离，其实不是。

- 扫描包里的 JavaScript，找 `node:` 导入、`process.env` 或 `eval`。把名字拆成两个字符串再拼起来就能绕过，而“扫描通过”会被人当成审计过。
- 用 `worker_threads` 加一个过滤 `import` 说明符的模块加载器。这什么都隔离不了：worker 拥有进程的文件和网络访问，还能不经 `import`，通过 `process.getBuiltinModule` 拿到内置模块。

真正的隔离需要一个权限受限的独立操作系统进程，或者一个 isolate，再加上一套通过消息跨越边界的插件 API。在把社区包分发给无法判断作者是否可信的玩家之前，要先做这项改动。

## Hosted auth

`demo` 和 `commercial` 档位强制两种令牌：

- 每个会话一个 **owner token**。它在创建会话时生成，只以哈希形式存在 `SessionRecord.metadata` 里，只返回一次。所有会话级路由都要它。
- 一个 **operator token**（`COVEL_DESKTOP_REST_TOKEN`）。它同时是万能钥匙，能通过任何 owner 检查。全局和管理类路由要它：创建、分叉和列出会话，写世界、AI 和模型路由、启用社区服务端代码。分叉会造出一个新会话，所以和创建会话问的是同一个问题：只有 owner token 不能分叉。

托管档位缺少 operator token 或媒体密钥时，服务端拒绝启动；`commercial` 还要求明确列出 CORS 源（见 [Host profile](#host-profile)）。桌面版和个人自部署的 `self`（personal 形态）不检查会话 owner token；browser-private 形态仍检查。

personal 形态信任本机上的其他进程。回环监听、Host 和 Origin 检查限制局域网和网页的访问，但分不出本机上的其他程序；这些程序能像桌面窗口一样调用不需要令牌的 `/api/*` 接口。设了 `COVEL_DESKTOP_REST_TOKEN` 时，写服务端设置、访问桌面配置和密钥、安装或重载包、读写原始配置文件等接口仍要求启动令牌，放在 `Authorization: Bearer` 里。具体范围由 [Host profile](#host-profile) 的 `server.settings`、`host.config` 和 `host.files` 规则决定。

社区服务端代码（`entry`、handler、hook、wire、运行时 JavaScript）的 import 由两阶段批准把守：先授予 `covel:plugin-server-code`，再授予具体操作。

设置了启动令牌时，桌面敏感配置接口的读取和写入都受其保护，包括只返回供应商名称的 `GET /api/config/keys`。browser-private 形态和托管档位的公开模型目录仅在生效的内置配置使用服务商官方远程端点时显示地址。详情见[个人配置 API](../reference/api.md#personal-configuration-api)。

### Server settings

有少数玩家设置要由服务端执行（比如 trace 保留多久）。所以服务端把它们存在自己的数据库里，浏览器通过 `PUT /api/config/server-settings` 写入。

这是第二扇门，比只限桌面端的那几个接口更窄。`/api/config/settings`、`/api/config/keys`、`/api/config/proxy` 和 `/api/config/data-root` 仍然要 `COVEL_DESKTOP_REST=1` 才开放：普通的自托管 Web 部署不能写文件、密钥、代理或路径。

- **谁能写。** 只有 personal 形态，也就是唯一的玩家拥有服务端的形态；桌面壳设了 bearer token 时，还需要带上它。在 browser-private 形态和 `demo` / `commercial` 上，写入在检查令牌之前就被拒绝，operator token 也不例外：那里的值归运营者，来自环境变量。在 personal 形态上，环境变量同样优先于存储的值。
- **能写什么。** 只能写 `SERVER_SETTINGS`（`packages/shared/src/env/server-settings.ts`）里列出的 key，值必须被它的 schema 接受。这份名单是封闭的，值有 schema 约束。`trust.sources` 是 GitHub 所有者或仓库名称列表，由 `COVEL_TRUSTED_SOURCES` 覆盖；不接受任意 URL、路径或凭据。出现未知 key 时，整个请求被拒绝。
- **能读什么。** `GET /api/config/server-settings` 在所有档位上都公开，只返回这些 key 的生效值。不要添加生效值必须保密的设置。
- **谁够得着。** 写入的来源检查（`origin_not_allowed`）和其他 `PUT` 一样适用。别人能访问到的 `self` 服务端，会让他们改这些设置，就像让他们使用其他所有路由一样。`self` 服务端只应该暴露给它的主人。

## Translations from outside a package

`$COVEL_HOME/translations`（`COVEL_USER_TRANSLATIONS_DIR`）存放不是随插件一起来的插件翻译：用户自己拷进去的翻译包，以及在这台机器上做的机器翻译。加载器把它们当数据读：

- 只读标签和 `messages`。提示词正文（`*.zh.md`）只从插件包里读，所以翻译改不了指令。
- 标签段只保留标签字段（`displayName`、`description`、`label`、`title`、`summary`、`about`、`placeholder`），其余内容丢弃。插件自己的 locale 文件也是这样处理的。
- 同一段文本两边都翻译了时，以作者的翻译为准。
- 不跟随符号链接，只读普通文件。

有一种情况下，这些文本仍然会被模型读到：`messages` 条目翻译的是插件代码写进状态或上下文的文本。这让翻译包和世界包的设定文本属于同一类输入。也正因为如此，这个目录是一个由运营者控制的本地路径，没有安装接口。

## Package credits and author links

插件、世界或合集可以写明作者、许可证和主页，作者还可以加一段简短的话和最多六个带标签的链接（`author`、`license`、`homepage`；字段见 [`docs/reference/plugins.md`](../reference/plugins.md#作者信息)）。这是做包的人写的文字，会显示给还没开始玩的玩家。对它的限制：

- **只用于显示。** 宿主不根据这些字段做任何决定。提示词模板读取的世界视图里不包含它们，所以作者的话不会到达模型。
- **纯文本。** 那段话和标签按文本渲染：没有 Markdown，没有 HTML，没有图片。所以包不能让客户端在显示它的卡片时去请求远程资源。
- **只允许 `https` 链接。** 清单 schema 拒绝其他协议（`http:`、`javascript:`、`file:`），也拒绝带用户名或密码的地址，因为那可以用来隐藏真正的主机。
- **由玩家打开链接，先看到警告。** 点击后会显示完整地址和它的主机，并说明这个链接来自包的作者，Covel 没有检查过这个网站。玩家确认之后，链接才在系统浏览器里打开。主机名用 ASCII 显示，所以用其他文字仿冒的名字会显示成 `xn--…`。
- **只在游玩之前出现。** 作者信息出现在世界卡片、世界页面、开局准备界面和已安装的包列表里。游玩界面不显示。安装预览只显示作者名字，不显示链接。

## Page policy and external images

构建出的主页面带有一个 `Content-Security-Policy` meta 标签（`apps/web/src/lib/page-csp.ts`，由 Vite 构建注入；开发服务器只为 Vite 放宽脚本和连接来源，保留相同的 CSS 资源限制）：

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' blob: data: https:; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'
```

每一项的含义：

- **脚本**只能是应用自己的文件：没有内联脚本，没有内联事件处理器，没有 `eval`，没有远程脚本。构建出的页面只有一个外部模块脚本，没有任何内联内容（Zod 被配置成不去探测 `eval`，见 `apps/web/src/lib/zod-config.ts`）。
- **框架**（frame）只限本源。插件界面通过下面的 frame 宿主或多文件页面加载；主题对比度检查另用一个无脚本的临时 frame。
- `connect-src` 允许本源、`blob:`、`data:` 和 `https:`。应用 JavaScript 用 HTTPS 下载玩家导入的图片；CSS 的图片和字体请求不使用这条规则。共享形态的服务端在送出页面时，再加上本机的 `http://127.0.0.1:*` 和 `http://localhost:*`，留给[本地模型中继](#local-model-relay)（`withLocalModelRelayConnect`，`packages/shared/src/utils/page-policy.ts`）。构建出的页面、personal 形态和桌面窗口都没有这两项，也从不放开整个 `http:`。
- 没有浏览器插件（`object-src 'none'`）。
- `base-uri` 和 `form-action` 固定为本源。
- `style-src` 保留了 `'unsafe-inline'`：React 的 `style` 属性、主题系统注入的规则和导入的主题 CSS 都需要它。去掉它是另外一步工作。
- 样式和字体不能请求外部主机；图片限本源、`data:` 和 `blob:`。`default-src` 也限本源，覆盖未单列的资源类型。

主题 CSS 是不可信内容。主题和设置页共用一个文档，CSP 不阻止主题改变或遮挡界面。已保存的 API 密钥和运维令牌不回填输入框；新输入的草稿只写入 DOM 的 `value` 属性值（JavaScript property），不写入 CSS 属性选择器能读取的 HTML attribute。显示按钮只显示新草稿，替换保存后清空；清除按钮删除已保存的值。主题背景的下载及格式限制见[主题包](../reference/theme-packages.md)。

`tests/e2e/page-policy.spec.ts` 会加载构建后应用的主要界面和一个带插件面板的会话，只要出现 `securitypolicyviolation` 事件就失败。

### Plugin HTML

下面的两层 frame 结构用于单文件 HTML。多文件视图使用下文的直接 URL 加载。

插件的 `webview` HTML 在浏览器沙箱运行，它绝不能碰到应用所在的源：`localStorage` 里的设置和供应商密钥、cookie，以及带着玩家会话令牌的 API。它运行在应用页面往下的第二层 frame 里。

1. **frame 宿主**是 `/plugin-frame.html`，Web 构建里的一个静态文件（`apps/web/public/plugin-frame.html`），对所有插件和会话都是同一个。

   - 应用用 `sandbox="allow-scripts"`（没有 `allow-same-origin`）把它嵌进来，所以它是一个不透明源（opaque origin）。
   - 它按 URL 加载，不用 `srcdoc` 或 `blob:`。原因是：`srcdoc`、`blob:` 或 `data:` 的 frame 会继承创建它的页面的策略，那样应用页面就不得不允许内联脚本；而按 URL 加载的文档只受它自己响应里的策略约束。

   它的策略写在文件的 `<meta>` 里：

   ```
   default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; frame-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'
   ```

   Covel 服务端还会用响应头发送同一份策略，并加上 `sandbox allow-scripts; frame-ancestors 'self'`（`apps/server/src/middleware/plugin-frame-headers.ts`）。这样即使有人直接打开它的地址，这个文档也是不透明源，其他网站也不能把它嵌进去。不发这些响应头的静态托管，仍然有 `<meta>` 策略和 frame 的 `sandbox` 属性。

2. **插件文档**是 frame 宿主创建的一个 `srcdoc` frame，同样带 `sandbox="allow-scripts"`。它继承 frame 宿主的策略：

   - 内联脚本和样式可以运行；
   - 不能从网络加载任何东西；
   - frame 宿主上的 `frame-src 'none'` 阻止插件文档把自己导航到网络地址（文档自己的策略拦不住它自己的导航，父文档的 `frame-src` 可以）。

插件的 HTML 不经过 URL 传递。应用本来就持有它（`GET /api/ui-specs`，按那条路由的会话鉴权），再把它连同桥接端口一起发给 frame 宿主。所以：

- `/plugin-frame.html` 不接受插件名、会话名或文件名，没法用它去读别的插件或别的会话的文件。
- 这个文件是构建的一部分。桌面端（由它的回环 sidecar 提供页面）、browser-private 配置和离线使用都不需要别的东西，自托管的人也不用配置第二个源。
- 一个单独的真实源（另一个端口或子域名）不会比这里的不透明源多提供任何隔离，却要让每个自托管的人多配一个监听端口、DNS 名字或代理规则。

**桥接**（`apps/web/src/components/session/plugin-bridge.ts`）。应用和插件文档之间只有一条消息通道：

- 应用不监听任何 window `message` 事件。
- 对每个 frame 元素，它创建一个 `MessageChannel`，把一端转交给那个 frame 的 `contentWindow`。frame 宿主把它传给插件文档一次；之后在任一层 frame 里加载的文档都拿不到端口。
- 端口上收到的内容是不可信输入，用 Zod 解析。一个请求要指明宿主为该面板提供的某个操作（已绑定到所属插件），外加一个普通的参数对象。其他内容要么丢弃，要么用一段固定的失败文本回答。
- handler 的错误从不传过去，所以服务端错误或其中夹带的凭据都留在应用里。
- 桥接传递的是：插件自己的数据、语言、锁定状态、面板上下文和主题。
- 它不传会话令牌，也不传供应商密钥。插件 HTML 除了通过宿主提供的操作，没有办法调用 API。

应用自带字体（`@fontsource-variable/*`，SIL OFL 1.1），启动时不向任何字体主机发请求。

**Markdown 图片。** 故事文本和世界文档由同一个组件渲染（`apps/web/src/components/ui/markdown.tsx`）。

- 应用自己提供的图片（同源、媒体库、`data:` 和 `blob:`）立即加载。
- 其他源上的图片不会被请求。玩家看到一个写着主机名的占位，带两个选项：“加载此图片”和“在此世界中始终加载 {host} 的图片”。第二个选择按世界保存在 `media.allowedImageHosts` 设置里。
- 这样做有两个目的：模型不能把对话里的文字塞进图片 URL 带出去；玩家没见过的主机也得不到玩家的地址。
- 允许后的外部图片由 JavaScript 下载成内嵌数据，再显示；不把外部 URL 交给 `<img>`。只接受 HTTPS 和支持 CORS 的位图，限制与主题图片相同；失败时显示占位。不发送凭据或 referrer。
- 插件 webview 和 json-render 面板不是 Markdown，各有各的规则。

### Plugin pages loaded by URL

多文件视图从 `/plugin-assets/<pluginId>/<digest>/<entry>` 直接加载进一层 `sandbox="allow-scripts"` iframe，没有 `srcdoc` 或外层宿主。[页面契约](../reference/ui-panels.md#多文件页面)定义 CSP、文件类型和大小限制。

`/plugin-assets` 及其子路径只提供已发布资源。未匹配资源路由的请求统一返回 `404 { "error": "File not found" }`，带 `Cache-Control: no-store` 和 `X-Content-Type-Options: nosniff`；即使编码的点路径段规范化后移除了插件 ID 或摘要，也不会进入公共静态文件或应用首页的回退路由。

<!-- prettier-ignore -->
| 威胁 | 边界 |
| --- | --- |
| 读取应用存储、cookie 或 preload API | 不透明源，没有 `allow-same-origin`；不向 frame 提供 Electron IPC 或供应商凭据 |
| 网络、子框架、表单、base 修改和内联代码 | 响应 CSP 阻止连接、框架、表单、base、object、内联脚本和 eval；可加载同源经典脚本、样式和图片；自定义字体使用内嵌 data: URI，相对字体 URL 因不透明源和无 CORS 允许头而加载失败 |
| 读取包文件或逃出根目录 | 索引时 realpath 边界检查，lstat 排除链接和 junction；路由只读清单文件，再检查 O_NOFOLLOW、普通文件、索引大小、SHA-256 和真实路径 |
| 直接打开 SVG 执行脚本 | 非入口响应使用 `Content-Security-Policy: sandbox` |
| 不透明文档访问 API | 所有 `/api` 方法在 CORS 前拒绝 `Origin: null`，代码为 `foreign_request_refused` |
| 不带 Origin 的 API 自导航 | `/api` 拒绝 `Sec-Fetch-Dest: iframe`、`frame`、`embed`、`object`；不使用 Sec-Fetch-Site 推断 |
| 导航和端口复用 | 主页面的 `frame-src 'self'` 阻止其他源；同源自导航仍可发生，但拿不到第二个桥接端口，且 `/api` 有独立检查 |
| 内容变化和会话读取 | URL 摘要覆盖全部发布文件；授权仍经 SettingsStore 绑定插件 ID、能力和完整 spec 哈希 |
| 页面缺失、过期或加载失败 | 8 秒 ready 握手、不带凭据的 HEAD 探测和重试覆盖层；宿主返回按钮始终可用 |

`script-src 'self'` 有意采用浏览器看到的源，不采用绝对路径来源：服务端无法从 Vite 或反向代理背后推断这个源。页面可以加载其他同源公开静态文件，包括其他插件的资源和应用脚本，但不能读取应用存储、调用 API 或建立连接。作者不能把密钥或服务端代码放进发布根目录。公开资源不需要 cookie、令牌、第二个源或媒体令牌特例。资源路由不发 CORP，以便不透明源页面加载自己的经典子资源。只有已校验的公开页面 JavaScript（包括桥）发送 `Access-Control-Allow-Origin: *`，不允许凭据；宿主在入口外部脚本上设置匿名 CORS，使浏览器不再静默丢弃 Promise 拒绝事件。其他资源、缺失文件和 API 不获得这项许可。字体响应仍不发 CORS 允许头，所以自定义字体必须以内嵌 `data:` URI 加载。入口 HTML 每次重用都重新验证，ETag 包含宿主桥摘要；宿主升级可刷新注入的桥脚本地址。桥接代码与单文件视图共享，由宿主注入；脚本自身不授予写权限。

## Other server guards

**桌面菜单导入。** 桌面菜单里的导入会打开共用的包安装器，使用与 Web 导入相同的服务端校验、压缩包限制和信任流程。过去那些把目录或 ZIP 直接拷进资源目录的原生 IPC 通道已经不再开放。

**Hook 出错时。**

- 没有返回值的 hook 表示继续。
- 改写类 hook 失败时，之前成功的改写保留。
- 守卫类 hook 的异常和超时按“拒绝”处理（fail-closed）。如果把所有 hook 故障都当成“继续”，就会绕过批准和提交守卫。
- 失败绝不放过 Hook 判的那件事，所以插件没法靠弄崩别的插件的守卫（比如写一个守卫没料到的值）让写入或 runtime 通过。`PreRuntime` 跳过 runtime，`PreStateCommit` 拒绝 proposal，`PreToolUse` 拒绝调用，`ReviewAgentOutput` 让被审查的 runtime 失败；回合因此丢掉什么，由提交单元的规则决定。
- 例外只有一种：没有故事 runtime 的插件的 `TurnStart` handler，而这次执行里排上了故事，也排上了这个插件的 runtime。它失败时，这个插件退出这次执行：它的 runtime 和子代理不运行，回合其余部分照常进行。它对整个回合的否决在这一回合不起作用，所以自己出错时必须结束整个回合的插件，要自己捕获错误并返回 `abort`。超时捕获不了，要当硬闸门用的 Hook 应当保持快速。只有 Hook 的插件、框架或故事插件的 Hook、没有故事的执行，一律 fail-closed。规则见 [Hook](../reference/hooks.md#auxiliary-hook-failures)。
- 改写的 trace 只记录改了哪些 key 的摘要，不记录改写前后的完整提示词。

**会话写入。** 会话变更、玩家操作、恢复挂起、操作 RPC 和作业取消／重试，共用 `routes/api/session/locked-mutation.ts` 里的存活会话守卫。

- 它们在持有会话锁的时候、写入之前，重新检查：会话是否存在、owner 授权、不可变的会话代次（incarnation）、删除标记，以及调用方允许的状态。
- 如果一个操作的 SSE 响应已经打开，进入被拒时会通过 `error.occurred` 报告，机器可读的错误码与 JSON 守卫相同。
- 脱离主流程的后台运行时作业保留它们各自的准入锁和提交锁。

取消／重试在原始会话锁内重新校验，不经过等待后台任务完成的 settle 屏障；取消不能等待自己要取消的任务。

**订阅内容。** SSE 连接只接收通过 owner 验证时那一代会话的事件，通过验证后才占用补发状态。生产者在异步工作之前捕获代次；删除控制事件不受 topic 过滤，跨来源乱序也不能把另一代内容交给旧连接。具体握手与重连规则见[协议](../reference/protocol.md)。

**进度归属。** `ctx.progress.report` 会移除插件提供的 `data._covel`，再写入内核捕获的调用身份和收尾来源。恢复和放弃据此选择自己的任务，不能把同 runtime 的独立调用一并收尾。这不构成对已批准服务端 JavaScript 的沙箱。详见[进度协议](../reference/protocol.md#作业进度事件job-status实验性)。

**插件数据管理。** 插件的默认启用状态不是数据所有权边界。管理工具和脚本遵守统一的[插件数据写入规则](../reference/api.md#插件数据plugin-data)，`kind: core` 不提供额外保护。

**读取执行状态。** `GET /api/sessions/:id/execution` 把通过 owner 授权的那个会话代次，绑定到已有的响应侧读取屏障上。

- 如果查询进行中，这个会话消失了，或者用同一个公开 ID 重建了，响应会被换成 `409 session_incarnation_changed`。新会话的重试输入不会返回给旧请求。
- 这个检查不等待长时间运行的会话操作释放它的锁。

<!-- prettier-ignore -->
| Guard | Behavior | Code |
| --- | --- | --- |
| Bind address | 默认监听 `127.0.0.1`；设置 `COVEL_BIND_HOST` 才改为 `0.0.0.0` | `apps/server/src/app.ts` |
| Host name | 在 personal 形态（`self` 档位的默认形态：桌面端、自部署、`pnpm dev`），请求头 `Host` 里的主机名必须是 `localhost`、`127.0.0.1`、`[::1]`，或列在 `COVEL_ALLOWED_HOSTS` 里，否则所有方法都在进入任何路由和静态文件之前以 `403 host_not_allowed` 拒绝。回环监听只限制谁能连上，不限制浏览器用什么名字连上：DNS 重绑定让攻击者自己的域名指向 `127.0.0.1`，浏览器就把本机服务当成那个网页的同源，CORS 和写入来源检查都会放行，但请求的 `Host` 仍是攻击者的域名。端口不比较。不带 `Host` 的请求不是浏览器发的，放行。browser-private 形态和 `demo` / `commercial` 使用各自的鉴权规则，不做这个检查。自部署的网页版要从别的机器打开时，把它的域名或地址写进 `COVEL_ALLOWED_HOSTS` | `apps/server/src/middleware/host-guard.ts` |
| Signed media URLs | `MediaRef` 的 URL 用 `COVEL_MEDIA_TOKEN_SECRET` 签名。桌面壳必须提供这个密钥，否则图片加载不出来；Web 端使用每次启动生成的密钥 | `apps/server/src/middleware/media-token.ts` |
| Media library | `GET /api/media/library` 和 `POST /api/media/library/delete` 不需要指明会话，就能列出和删除所有已存资源；列表还会签发作用域为 `media-library:` 的签名 URL，可以读取任何资源。它们只存在于一个玩家拥有整个存储的地方（`self`、桌面端）。在 `demo`、`commercial` 和 browser-private 配置上，它们回答 `503`，这个作用域也被拒绝，带不带 operator token 都一样，因为存储没有按所有者划分的媒体索引 | `apps/server/src/routes/api/media-library.ts` |
| Session IDs | `{worldId}-{uuid8}`，来自 `crypto.randomUUID()`，难以枚举 | session routes |
| World IDs | 白名单 `/^[a-z0-9_-]{1,64}$/i` | world routes |
| World reads | `GET /api/worlds` 和 `GET /api/worlds/:id` 在所有档位上都不需要身份：能访问到服务端的人就能读每一条世界记录，包括已存储（生成的）世界里内嵌的角色、设定集、契约数据，以及作者标记为隐藏的内容。写入有把守，读取没有。托管部署如果不能把这些内容给每个访客看，就必须把服务端放在自己的访问控制后面 | `apps/server/src/routes/api/worlds/crud.ts` |
| World gallery | `GET /api/worlds/:id/gallery*` 不需要会话就提供世界包里的图片，能列出世界的人都能访问。请求给出文件地址的两个部分；只有当图库列表本身包含这个文件时才会应答：一张位图（PNG、JPEG、WebP，绝不是 SVG），由包的 `media/gallery.json` 列出且不晚于开场；没有那个文件时，则是直接位于某个公开的 `kind: media` 来源里的文件。路径在包内解析，拒绝符号链接；`enabled: false` 或 `visibility: hidden` 的来源不提供。它提供的唯一一个音频文件是 `world.yaml` 里 `themeMusic` 指定的 `.mp3` / `.wav`，遵守同样的路径规则 | `apps/server/src/world-data/gallery.ts` |
| Write origin | CORS 只能阻止页面读取响应；“简单”的跨站请求（表单提交、`text/plain` 的 `fetch`）仍然会执行处理函数。带 `Origin` 的 `POST` / `PUT` / `PATCH` / `DELETE`，除非这个源在 CORS 白名单上，或者它的完整协议加主机与请求自身来源一致，否则在进入任何路由之前就以 `403 origin_not_allowed` 拒绝。只有来自 `TRUSTED_PROXY_IPS` 的请求才信任 `X-Forwarded-Host`；落在明文 `http:` 服务端的请求若带 `X-Forwarded-Proto: https` 或 `Forwarded: proto=https`，会把同一 `Host` 的预期协议提升为 `https:`（绝不降级 `https:` 到 `http:`），使 Render 等动态代理 IP 的 TLS 终结部署可正常同源写入，同时继续拦截跨站请求与 `http://` 降级。不带 `Origin` 的请求是非浏览器客户端，放行。这不是身份验证；DNS 重绑定由上面的 Host name 检查挡住。另在 CORS 前，`/api` 和 `/api/*` 的所有方法拒绝去空格、不区分大小写的 `Origin: null`，以及嵌入目标（`iframe`、`frame`、`embed`、`object`），返回 `403 foreign_request_refused`，不带 CORS 允许头。不检查 Sec-Fetch-Site，也不限制插件资源和 frame 路由。 | `apps/server/src/middleware/origin-guard.ts`、`apps/server/src/middleware/foreign-request-guard.ts` |
| Rate limiting | `rateLimiter()` 和 `singleFlight()`；`RATE_LIMIT_RPM` 只设置 `GET /api/events/stream` 的额度（每个 IP 每分钟，默认 60）；其余路由的额度写死在各路由里，例如媒体上传 10、`POST /api/actions` 30、读取会话状态 120（每分钟）。每个客户端地址对每条具体路径有一份额度，对每个路由模板（`/api/sessions/:id/state`）还有第二份，是前者的八倍。这样每个会话有自己的额度，而轮换路径参数会停在较大的那一份上。计数表最多保存 10,000 条，先淘汰时间窗最早的 | `apps/server/src/middleware/rate-limit.ts` |
| Raw config files | `GET` / `PUT /api/config/raw*` 以文本形式读写 `llm.toml`（桌面模式下还有 `config.toml`）。它们共用安装守卫：托管档位要 operator token，桌面壳下要桌面令牌，生产环境要 `COVEL_INSTALL_API_ENABLED=1`。文件名是一份固定名单，从不取自请求里的路径；`keys.env` 不在名单上。文本只有被服务端自己的解析器接受之后才会写入。`llm.toml` 的解析和校验错误只给行号、列号和键名，不含 `${VAR}` 替换后的值，所以拒绝信息、日志和设置页都不会带出密钥 | `apps/server/src/routes/raw-config-api.ts` |
| Error sanitization | 生产环境下 `app.onError` 返回 `"Internal server error"`；堆栈和路径只进 `console.error`。开发环境返回 `err.message` | `routes/api/bootstrap/api-routes.ts`, `app.ts` |

**失败响应里的错误信息。** 恢复挂起失败，以及快照和分支的意外失败，在完成必要的清理之后，都经过标准的错误分类器（`apps/server/src/api-error.ts`、`routes/api/resume.ts`、`routes/api/snapshots.ts`）。

- 恢复失败的响应不返回运行时结果。它只说明是运行时自己失败了，还是提交失败了，文本与一个回合通过 `runtime.failed` 报告给玩家的相同。其他任何异常在生产环境下都是一个笼统的 500。
- 已知的“分支时媒体引用失败”保留它的错误码，配一段固定的安全消息。
- 已经打开的世界翻译流（`routes/api/worlds/translate.ts`）使用同样清理过的错误内容，不改变它的 HTTP 状态。翻译被拒的原因会报告（没有译文、回复不是 JSON、占位符被改动）；意外的存储或供应商错误不会报告。
- 原因都记在服务端日志里。
- 这些改动并不表示所有 trace、游戏内容或日志输出面都做了清理。

`contributes.ui.view` 的 `bridge: session` 另可读取经过校验、裁剪和去除隐藏键的会话投影。挂载前必须逐项取得玩家同意，绑定插件 ID 与 spec + HTML 的内容哈希，所有来源一视同仁；世界默认视图不能绕过。授权通过本设备 SettingsStore 保存，视图栏菜单可撤销。这个读取授权不隐含写入授权；范围与限制见[插件视图](../reference/ui-panels.md#插件视图)。

## 导入第三方内容：只做数据转换

固定角色令牌只做文字替换：卡内世界书使用所属角色，独立世界书只在同次请求恰好包含一张角色卡时使用该卡清理后的名字；没有卡或多张卡时删除并报告。替换文本不再展开宏，结果仍经过清理和长度限制。这不提供 SillyTavern 扩展或宏执行兼容性。

SillyTavern 内容导入使用有上限的 PNG 块遍历（读数据前先检查剩余长度）、有上限并经 Zod 校验的 JSON、固定输出路径、文本清理和固定宏替换。PNG 封面会移除文本及其他元数据。不执行扩展、脚本、卡片正则或可执行宏，不能映射的字段和转换损失都会报告。预览不写入；导入由 `host.files` 与 `world.write` 保护，复用 ZIP 世界的校验及世界锁内的激活流程。清理不代表提示词可信：资料和叙事备注仍进入模型上下文，信任程度与其他第三方世界包相同。见[导入指南](../worlds/import-sillytavern.md)。

## 角色视角与私有委托

亲历历史和按名字调用是受约束的上下文能力，不是对已批准服务端代码的安全隔离。角色只能通过此 helper 读取当前 world 中角色的已提交在场故事；工具与服务原有的批准和读取权限不变。调用方仍负责简报和 instruction 的内容。子 agent 继承调用准入时已有授权的服务端世界读快照，不继承父方 KV、历史或对话，不增加浏览器能力或服务端代码豁免；这不是席位可见性过滤。子 agent 的角色读取基线在同一成功边界归入调用方，失败或取消时丢弃；基线仍只属于宿主私有证据。世界来源与记录器始终留在宿主内存中，见 [World Model](../reference/world-model.md)。

宿主在父方回复/工具 trace 前识别 `delegate-batch` 每项目标的私密来源，包括其他字段无效但目标已知的项。一项私密就隐去持久 trace、工具记录、后续对话副本、原生续调、思考及压缩摘要中的整个容器。最终授权拒绝的调用在记录时也沿用这份投影。获授权的实时父方保留已接受结果，兄弟简报不会继承。私密 batch 的结果只供本次获授权的父方使用，不自动成为父方输出；父 agent 仍须单独提交自己的结果。识别依据是宿主解析的提供方，不是插件标记或任意 JSON 字段名。

委托隐私使用内核记录的提供方和调用 ID，过滤实时流、持久 trace、父方工具记录及后续请求的 trace 副本；不信任插件自报的隐藏标志，也不按字段名全局删数据。实际父模型仍能使用 intent。设置接口继续使用 host-profile、会话 owner、settle 和锁；选服务不授予执行权。详见[协议](../reference/protocol.md#委托的私有投影)。

## 游戏内主持人身份

声明式实时视图只有宿主提供的当前会话渲染入口，不序列化 session store、设置、密钥或回调到插件状态或 postMessage。宿主渲染消息/块时屏蔽上下文，嵌套插件消息不能递归读取故事或再挂载输入框；快照和调试面板也不授予入口。webview 不接收该上下文，其独立同意与能力规则不变。主持人控制台不读取隐藏事件的内容、条件或数量；游戏身份不增加隐藏数据或管理权限。

开局准备页的主持人选项只改变新座位允许的游戏动作。它不授予 owner/operator 身份，不绕过 session.create 的 host-profile 检查，也不允许请求伪造 system 来源。演员的亲历历史与提示词是视角辅助，不是对已批准服务端代码的安全沙箱。

## 呈现投影与内核记账

呈现上下文使用独立构造路径，只复制公开 `segments` / `cues`、精简角色身份和明确允许的自有数据。concealed / 失败 / 非故事结果、隐藏 namespace、原始 digest 和服务入口不进入它。`_presentation_budget` 属于 `__kernel:presentation` 的控制面，只保存来源与计数；插件、RPC、数据工具和可移植视图不可见，snapshot / fork / 浏览器 checkpoint 排除它。额度保留到会话删除；restore / reset 改变代次，旧作业不能接到新会话。函数 JS 本身仍非沙箱，原有代码批准不变。见[呈现 runtime](../reference/plugins.md#presentation-runtimes)。

会话页面只收到完整已提交消息和原有的安全执行状态，不接收候选输出、工具参数、审核反馈或私有 trace 订阅。宿主在沉浸式视图之外保留进度、停止和失败重试控件。

普通 session 页面只接收版本 4 的公开 DTO（含玩家设置允许的未审核故事草稿），不继承右侧面板的 KV、context、jobs 或 action/command/event 处理器。所有修改通过认证宿主进入普通玩家行动/交互或所属插件的手动 runtime 提案通道；opaque iframe 仍不能请求 `/api`、读取存储、密钥或 Electron IPC。会话/内容/授权/页面尝试变化会使租约失效，等待中的审批不能重试旧调用。回复只含安全状态；失败和成功都不发送嵌套执行输出。资源路由在 HEAD/304 判断前也核对实际内容哈希，避免旧摘要执行同长度新内容。沙箱不防护恶意操作系统所有者；旧不可变缓存仍是旧的已同意内容。页面使用租约和有界生命周期，失效只恢复阅读视图。详见[会话页面契约](../reference/ui-panels.md#读取会话前的授权)。

读取基线指纹和目标身份只留在宿主提交证据及私有 continuation 中。公开 runtime 副本去掉缓冲和操作写入；Hook、响应、trace、模型和沙箱投影不暴露条件。采集基线不增加隐藏数据或呈现上下文的访问能力。见[事务](../reference/transactions.md#read-baselines)。

agent continuation 的业务工具证据保留执行器原始结果，用于恢复完成条件和 effects。它受现有私有 checkpoint 访问策略保护，不加入公开运行结果；公开工具记录和 Hook 改写不能伪造已执行的成功工作。

## 插件主题的样式边界

插件主题使用 shared 的 `css-tree` AST 编译器，严格限制目标、属性和值，拒绝解析恢复、转义、at-rule 和表外声明；不是应用级导入主题的作用域检查。编译后的 scope 与 part 只匹配宿主指定的正文/装饰元素，不能放在含宿主控件的祖先上。URL 只从本包当前摘要的位图清单生成，公共 DTO 再校验确切 owner/digest/path；CSP 的本源图片许可不能代替此检查。磁盘和 ZIP 使用相同字节校验，主题资源无脚本例外、无 bridge、无能力授权；内置来源也不放宽策略。位图服务同时拒绝链接父目录和内容哈希不匹配。完整规则见[主题契约](../reference/theme-packages.md#插件提供的受限主题)。应用级导入 CSS 的既有限制与风险保持不变。

会话主题来源由设备 SettingsStore 的主题助手持有。每次会话/插件快照刷新先撤下有效来源；客户端用共享策略重验 DTO 和 CSS，再绑定到当前挂载独有的 scope，避免旧会话节点复用样式。只安装一个有效来源，使用 `textContent` 写入 style；没有原始 CSS link 或 HTML 拼接。位图在生效前通过无凭据、无 referrer、拒绝重定向的本包静态 HEAD 检查，失效时整包回退。主题选择不读取游戏 KV、隐藏数据或 trace，也不调用运行时/行动端点。

继承和绘制同样受限：正文只标记 Markdown 文字叶节点，舞台标记正文段落而不含继续按钮；装饰平面在正文内容框内裁剪、低于内容且 `pointer-events: none`。宿主恢复栏在内容与 iframe 之外，即使隐藏沉浸模式工具栏也保留。设置、审批、输入、停止、窗口和页面栏不是配色节点的后代。json-render 不转发任意 DOM 属性，不能伪造保留标记。已有 iframe 仅接收安全配色快照，不授予额外读写；同意与撤销机制不变。真实浏览器命中测试、CSP/图片加载和图形 Electron 验证仍是发布检查，jsdom 不证明这些平台行为。

## 沙箱区域的宿主控制

修改和审批授权在异步凭据读取后、HTTP 派发前核对页面租约。读取期间撤权或导航不会发出旧请求；已经派发的工作仍可结算，回复不会交给过期页面。应用脚本资源错误通过捕获监听发送固定 page-error，不含资源地址或错误细节；只恢复受影响区域。

页面的 iframe 保持 `sandbox="allow-scripts"`、无 referrer 和原 CSP，不增加网络、表单、全屏、弹窗、顶层导航、同源或 IPC 权限。认证宿主代为发出获准请求；不向 opaque API 请求发放来源或令牌例外。失效时关闭端口与流订阅，过期 ready/审批/RPC 不能复活页面。探测仅计可见时间，不保证整个渲染进程冻结时恢复。宿主头部在页面之外，窄屏仍可点击或键盘激活文本/舞台切换和停止。标记 `data-covel-host-controls` 及后代须排除于主题选择器。精确生命周期见[页面失效与恢复](../reference/ui-panels.md#页面失效与恢复)。
