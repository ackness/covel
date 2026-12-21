# 前端面板架构

这一页讲会话界面里“插件的东西显示在哪、怎么显示”：右侧面板、聊天消息里的插件卡片、舞台模式，以及顶部的状态显示。写插件界面的人、维护前端的人需要它。

基本做法只有一条：插件用一份 JSON 描述界面（下文叫 **UI spec**），框架负责发现它、把数据接上去并画出来。插件不写 React 代码。

- 每个组件叫什么、有哪些属性，见[组件目录](./ui-components.md)。
- 怎样动手写一个面板，见[插件界面](../plugins/ui.md)。

> [!NOTE]
> 文中的 DashScope / OpenAI 生图和 MiMo TTS 来自[官方社区插件仓库](https://github.com/covel-ai/covel-plugins)。安装并在会话中授权后，它们的工具和界面才会出现。

## 无服务器代码的界面

JSON 面板、模板、视图和输入模式可随[声明式包](./plugin-installation.md#声明式插件)发布。有效 webview 资源清单内的经典 `.js` 只在浏览器沙箱中运行；不授予服务器代码权限。`bridge: session` 仍要求对当前 spec、HTML 和多文件资源摘要的独立读取授权，拒绝或撤销后普通游戏界面仍可用。改脚本需要对新内容重新授权。宿主的返回/默认界面控件留在 iframe 外；现有 CSP、消息来源和逐 action 限制不变；页面写入另需逐能力授权，独立主视图/输入框替换遵循相同内容授权。

开局准备页和会话插件行在启用前显示 agent 的模型使用及实际触发时机；纯界面包没有模型提示。该提示不授予任何沙箱能力。

## 架构总览

```
┌─────────────────────────────────────────────────────────────────┐
│  Header: Session ID | Phase | Execution Status                  │
├──────────────────────────┬──────────────────┬───────────────────┤
│  Center: Message Area    │                  │  Right: Plugin    │
│  ────────────────────    │                  │  Panels           │
│                          │                  │  ──────────       │
│  - Turn messages         │                  │  vertical bar     │
│  - Plugin message surface│                  │  ┌──┐             │
│  - Prose / Form / Alert  │                  │  │  │ World       │
│  - Guide / Codex         │                  │  │  │ Character   │
│                          │                  │  │  │ World Data  │
│                          │                  │  │..│ (more)      │
│                          │                  │  └──┘             │
│  Player Input            │                  │  Panel Content    │
│  [输入你的行动...]  [→]  │                  │  (json-render)    │
└──────────────────────────┴──────────────────┴───────────────────┘
```

图里的导航位置和右侧的纵向图标条是 `classic` 布局的样子。主题包可以用 `layout` 改变这些结构：左侧图标导航、文字页签、场景图铺满会话区等，见[主题包 §3.1](./theme-packages.md#31-布局预设layout)。

布局只改变摆放位置。面板怎样被发现、分组、排序，数据怎样流动，都不随布局变化：插件声明一次 `ui.right` / `ui.message`，在每种布局下都按同一份 spec 渲染。

## 会话工具条、玩家状态与场景 HUD

会话顶部的工具条和状态显示读取 World Model 与公开的内核 UI 槽位，不直接读取插件私有 namespace。插件通过槽位提供数据，因此不同世界和插件组合可以共用这套界面；某项没有数据时，对应部分不显示。

| 显示内容             | 数据来源                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 世界名、回合数       | `WorldRecord.name`、`SessionRecord.completedPlayerTurns`                                                                                                                         |
| 当前场景名           | `stage.backdrop@1` 槽位的 `name`                                                                                                                                                 |
| 玩家状态量表         | 会话 World Model：主座位当前扮演的角色记录（见[座位](./world-model.md#座位)），加角色 schema 里 `category: "stats"`、`type: "number"` 且同时声明 `min` / `max` 的属性；最多 4 项 |
| 随身物品             | 同一条玩家角色记录里，角色 schema 中 `category: "equipment"`、`type: "array"` 的属性的字符串项，按 schema 顺序合并                                                               |
| 在场角色（场景 HUD） | `stage.cast@1` 的未退场演员（最多 3 位）与按角色 ID 取的 `character.visual@1` 头像；没有图时只显示名字                                                                           |
| “正在说话”标记       | 最新故事里最后一个有说话人的段落；有 `speakerId` 时按角色 ID 匹配在场演员，否则按 `displayName` 匹配；只使用已提交段落及其解析后的说话人                                         |
| 章节横幅             | `backdrop: "banner"` 的布局里，世界头图、世界名和前三个标签，放在第一条消息上方                                                                                                  |
| 状态摘要             | `session.summary@1` 槽位：任何插件都可以提供的几行“一眼就该看到”的内容（当前目标、时间、行囊），见下方 [Session summary](#session-summary)                                       |

这些内容放在哪：

- `panelTabs: "bar"` 的布局里，玩家名、状态量表和随身物品固定在右侧面板页签的下方。
- `backdrop: "scene"` 的布局里，它们和在场角色一起叠在场景图的左下角，这块叫场景 HUD。
- 场景 HUD 需要会话区够宽（约 66rem）。不够宽时它让位给故事栏，状态改由右侧面板显示。两处不会同时出现。
- `backdrop: "scene"` 且有场景名时，工具条把场景名作为大标题，世界名和回合数缩成它上方的一行。

世界作者和插件作者怎样让内容出现在这里：

- 想让一个数值显示成量表：在角色 schema 里把它声明为带范围的 `stats` 属性。没有声明范围的 `stats` 数值显示成一行数字，最多 4 项。
- 想让物品出现在随身物品里：把它声明为 `equipment` 类的字符串数组。
- 以上两种都不需要写插件界面。
- 插件自己的数据（任务、行囊、时间）不进角色记录。它们通过 `session.summary@1` 槽位出现在同一个位置。

工具条右侧依次是“阅读 / 舞台”切换（有插件页面时末尾多一个 ▾，列出页面）、“菜单”和“侧栏”开关。“等你回答 N”是工具条左侧的状态标记。

“菜单”分三段：

- **本局**：“本局设置…”（存档、本局插件和折叠的“高级”，以抽屉打开，取代原来的左栏）、“重新开局”（先确认，再回到这个世界的开始页面，存档不删除）和“导出存档”。
- **偏好**：背景音乐开关和音量（标明对所有游戏生效，只在世界有音乐时出现）、“本局主题”（只在有插件提供主题时出现，含“恢复默认外观”）和“设置…”。
- **开发者**：只在“开发者模式”打开时出现，含详情视图、原始视图、调试追踪和数据库。关闭开发者模式时，停在详情或原始视图的会话回到阅读视图。

顶栏只有“世界”“游戏”“设置”和铃铛。“游戏”只在有进行中的游戏时出现；“调试”只在开发者模式下出现。深色模式和界面语言在设置里。

## 通知中心

应用要告诉玩家的事只走一个通道，按性质分三种外观。故事区和标题栏之间不放通栏，背景图从标题栏下一直铺到输入框。

| 外观               | 何时用                                                                             | 位置                           | 何时消失                                                                         |
| ------------------ | ---------------------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| 提示（toast）      | 一次性结果：已导出、保存失败、网络错误                                             | 右上角，在顶栏和会话标题栏下方 | 3 秒（错误 6 秒）后淡出；悬停或键盘聚焦时暂停；同时最多 3 条，更早的进入铃铛历史 |
| 卡片（card）       | 需要玩家处理的事：插件待授权、开局准备失败、回合中断、世界数据有问题、主题没能加载 | 同一处，叠在提示上方           | 不会自动消失；问题解决后自动撤下。点 × 只是收起，卡片仍在铃铛里，可以随时恢复    |
| 状态标记（status） | 正在进行的状态：自动推进 2/5                                                       | 会话标题栏里的小标记           | 状态结束后消失；点标记执行它的操作（例如停止推进）                               |

- **铃铛。** 顶栏或左侧导航栏底部的铃铛显示未解决的卡片数，收起的也算。弹出层朝空间较多的一侧展开，保持在窗口内，内容过长时可以在里面滚动。弹出层先列出未解决的卡片，点一张就恢复并聚焦它。收起后内容又变了的卡片，铃铛上的数字会加一圈高亮。下面是最近 50 条历史（每个“本局”或“全部”范围各 50 条）：提示、已解决的卡片，以及只进历史的后台失败，带时间和可复制的详情。
- **只进铃铛的后台失败。** 上下文压缩失败、提交后的分发失败、Hook 中止、子调用的写入被丢弃、网关和 fetch 失败、命令失败这些事件不弹出提示，只在铃铛历史里留一行说明，原始内容作为可复制的详情。打开设置里的“开发者视图”后，它们也会弹出提示。
- **不在这里的提示。** 属于某个回合的提示留在故事里：回合内的错误框、执行时间线、“本回合有 N 个操作没有生效”页脚（它不再同时弹出提示）、输入框下面的一行反馈。设置对话框里自带的提示留在对话框内，因为对话框会挡住对话框外的提示。确认对话框和整个应用不可用的遮罩不属于通知中心。
- **宿主控件。** 通知区带 `data-covel-host-controls`，插件主题不能改它的样式。通知排在顶栏、会话标题栏、插件页面顶栏和展开的页面权限菜单下方。桌面端右侧面板展开时，通知显示在面板左侧，页签可直接点击。手机宽度下通知区左右各留 16px，铺满宽度。
- **层级。** 卡片画在应用内部，排在会话标题栏的菜单、弹出层和对话框下面，打开菜单时不会被卡片挡住。提示只停留几秒，又常常是对话框里操作的结果，所以挂在页面最外层，排在所有内容之上。
- **面板操作失败。** `invokeRuntime`、`invokePluginAction`、`invokeCommand` 和 `emitEvent` 的错误由调用界面显示一次，包括 HTTP 500/503 和网络失败。RPC 的 HTTP 层不再另弹一条通用错误；业务失败仍通过原有结果提示显示。
- **谁在发。** 会话里的各种提示由对应的功能自己注册：只要条件成立就登记，条件结束就撤下。`emitToast(kind, message, detail?)` 仍可用，等同于登记一条一次性提示。

## 跨页面导航

别的页面可以带一个参数跳进会话，并要求打开某个面板：

```text
/session?sid=<sessionId>&panel=plugins|images
```

- 这个请求只用一次。会话恢复、`GameView` 挂载完成后，页面处理请求并把 `panel` 参数从地址里去掉。
- 在手机上，请求不会被抽屉吞掉：页面等抽屉和异步加载的 UI spec 都准备好，再选中目标面板。
- 图像面板（右侧面板标签，也可用 `?panel=images` 链接打开）只打开顶层声明 `navTarget: "images"` 的右侧 spec，图标不决定导航归属。多个面板声明时，按 `groupOrder` 和加载顺序选择第一个。没有声明的面板仍可手动打开；社区图像插件要在画廊 spec 上添加此字段。加载成功后仍找不到请求的目标（包括指定插件面板），清除请求并提示“当前会话没有这个面板。”；后续 spec 重载不会重放旧请求。加载失败时保留请求，等玩家重试加载。
- 会话 ID 变了，会话视图整个重建。这样草稿和面板选择不会和上一个会话混在一起。
- 调试页按地址里的 `sid` 切换数据。从调试页返回会话时，也以当前查看的 ID 为准。

## 右侧面板（Plugin-Driven）

右侧面板是插件展示状态的主要位置。先说几条玩家能直接看到的行为：

- 页签、spec 和交互状态由会话视图保存。手机上关掉抽屉再打开，状态还在。
- 加载失败时显示错误和重试入口，之前成功读到的面板保留。
- 历史回合里的只读插件卡片只在展开时才挂载。
- 执行状态会显示一个 runtime 被跳过的原因。订阅断线后可以手动重试。一次普通的 action 流结束后恢复后台订阅，不算网络重连。
- 执行步骤的本地显示缓存把 250ms 内的更新合并成一次，最多保留最近 500 行，离开会话时保存还没写入的内容。真正的恢复仍以服务端的执行记录为准。
- 选中项、字体、菜单或容器尺寸变化后，页签条保持当前页签可见。横向文字页签居中显示；纵向图标条只滚动到刚好露出选中项。

### 设计原则

- **插件的状态面板由 `ui.right` 声明。** 它们和框架自带的“世界”文档入口一起显示。原始的“数据库”页签只在打开开发者模式后出现，见下文。Lorebook 只有 HTTP API，见[世界文档](#世界文档框架自持-tab)一节末尾的说明。
- **框架不认识具体插件。** 它通过 `/api/ui-specs` 发现面板。
- **用 json-render 渲染。** 插件提供 JSON spec，框架提供一套固定的组件（catalog）。
- **数据来自 pluginData。** 插件数据变了，服务端发 `plugin-data.changed` SSE 事件，面板随之更新。

### 面板发现流程

```
session 建立 → GET /api/ui-specs?sessionId=<id>
  → server 按会话激活集（session plugin scope）过滤
  → { right: [...], message: [...], view: [...], diagnostics: [...] }
  → 按 right[] 动态生成 Tab（icon + label）
  → 每个 Tab 对应一个 json-render Renderer
  → pluginData[pluginId][namespace] 注入为 state
```

> [!NOTE]
> 不带 `sessionId` 的请求返回注册表快照里的全部插件，用于启动和调试。`right-panel.tsx` 在切换会话时清空状态，并用新的 sessionId 重新拉取，所以不会留下上一个会话的页签。

切换会话时还会发生这些事：

- 所选分组、子面板和它们的本地界面状态一起重置。
- 插件数据的加载带着目标 sessionId，旧会话的响应写不进当前会话。
- 所选的插件分组被移除后，回到“世界”文档。
- 纵向导航可以独立滚动，窄屏的弹层也能容纳很长的面板列表。

**数据库页签属于开发者模式。** 它按表原样列出每一行公开的插件数据，其中包括只写给叙述者看的内容，例如角色卡里的秘密。所以它默认不在游玩界面出现。

- 玩家在设置的“通用”底部的“高级”里打开“开发者模式”（`ui.developerView`，默认关闭）后，右侧面板多出“数据库”页签，并显示存储信息、原始编号、插件步骤数和“等你回答”对话框里的原始数据框。
- 关闭后页签和内容一起移除，`open-database` 导航请求回到“世界”文档。
- `/debug` 页始终提供完整视图。

数据库面板的手动刷新、失败重试和由状态事件触发的自动刷新共用一套请求生命周期。会话或刷新版本变了以后，旧请求返回的数据和错误都被忽略，也不能改动当前请求的加载状态。

### 当前注册的面板

第二列是面板 ID，也就是 UI spec 里的 `id`。内置插件的每个右侧面板都必须列在这张表里（有测试检查）。

<!-- prettier-ignore -->
| 插件/runtime | 面板 ID | 图标 | group | 数据 namespace | 描述 |
| --- | --- | --- | --- | --- | --- |
| affinity | affinity | heart | affinity | affinity | 好感度面板（玩家↔NPC score 双向条 + tier 徽标 + 最近变化原因） |
| char-creator | character | users | character | session.characters | 角色列表（类型由当前角色 schema 定义） |
| character-blueprint | character-presence | image | character-art | presence | 角色立绘画廊（`PortraitGallery`，只读展示 + 玩家可上传替换头像，`alwaysRender`） |
| codex | codex | book-open | codex | entries | 知识图鉴 |
| core-quest | core-quest | scroll-text | core-quest | quests | 任务日志（进行中含 objectives 勾选清单 / 已完成 / 已失败 分组） |
| dice-check | dice-check-panel | dices | （无） | checks | 判定记录（倒序回执列表：骰式 / 成败配色 / critical 强调 / 失败付出的代价，`alwaysRender`） |
| dice-check | dice-check-clocks | skull | （无） | clock-progress | 时钟（世界定义的失败时钟：进度条 + `已填/总格` 徽标，填满后显示后果） |
| encounter | encounter-panel | swords | （无） | encounter | 遭遇战（当前或上一场战斗：轮次、你的生命条和状态、每个敌人的生命条和状态，结束后标出结果） |
| inventory | inventory | backpack | inventory | items | 行囊（已装备分组 + 背包列表，数量徽标 + tags pill，`alwaysRender`） |
| dashscope-image-gen · openai-image-gen | `<plugin>-gallery` | image | image-studio | images | 剧情插图画廊（`MediaGallery`，`alwaysRender`）；两个图像插件各一套，组 ID 都是 `image-studio`；它们都提供单提供者扩展点 `media.image-flow@1`，同一会话只能启用其中一个 |
| dashscope-image-gen · openai-image-gen | `<plugin>-jobs` | loader | image-studio | \_jobs | 生成任务视图（`JobList`，`alwaysRender`） |
| dashscope-image-gen · openai-image-gen | `<plugin>-trigger` | wand | image-studio | （无） | “生成图片”manual 触发入口按钮（`expectsBackgroundFollower`，`alwaysRender`） |
| mimo-tts | mimo-tts-audio-tab | headphones | tts-studio | tracks | 旁白语音 playlist（`AudioPlayer`，`alwaysRender`） |
| living-world-rules | living-world-rules | book-marked | world-data | rules | 世界规则（长期设定 / 禁忌，只读；随 world-data 导入播种，作为 `world-data` 组的子 Tab） |
| memory | memory | brain | （无） | blocks | 记忆块。记忆插件在回合之后的后台任务里更新自己的记忆块，面板把它们展示出来 |
| npc-graph | npc-graph | network | npc-graph | nodes + edges | NPC 关系图（force-directed 可视化） |
| scene-stage | scene-stage | image | scene-stage | stage | 当前场景舞台（只读）：场景名 + 昼夜徽标 + `sourceLabel` 状态文案（未命中注册表时显示“无背景”） |
| scene-stage | scene-cast | users-round | scene-stage | active-cast | 当前场景在场角色（只读，仅 name + role；内部选择信号留在 plugin_data，`alwaysRender`） |
| tabletop-rules | tabletop-rules | dices | （无） | checks | 属性检定入口按钮（调用 `tabletop-rules/check` 打开检定表单，`alwaysRender`） |
| world-flow | world-flow | route | world-data | progress | 当前故事流程阶段、简报与目标 |
| world-init | world-overview | map | world-data | session.dimensions | 任意维度当前值、版本（游玩中只读）及待结算恢复（`alwaysRender`） |
| world-init | world-schema | sliders-horizontal | world-data | session.characterSchema | 角色属性 schema |
| world-time | world-time | calendar-days | （无） | clock | 当前世界时间（`/current/display` + 变化原因） |
| world-time | time-definition | calendar-days | （无） | definitions | 时间规则（当前日历定义，只读；无定义时说明默认日历） |

几个分组的说明：

- **`world-data` 组**（组名“世界资料”）汇集三份 spec：`world-init` 的 `world-overview` 和 `world-schema`，以及 `living-world-rules` 的 `living-world-rules`。它们合成一个外层页签，里面用横向子页签在总览、属性、世界规则之间切换。总览里的 `WorldDimensions` 直接读会话公开的当前值，不从 `entries` 或世界初值拼装；维度也不再同时写一份 constant lorebook。
- **`character` 组**是 `char-creator` 的角色列表，读会话 World Model 的 `session.characters`，是当前存档的活状态。世界的角色从角色文件导入 World Model，插件给角色的数据（例如 `character-blueprint` 的扮演说明）按角色 ID 存在插件自己的 namespace 里。角色的创建和导入都经 World Model 写入，不靠插件之间互相镜像角色。
- **`npc-graph`** 的面板用 `dataSource.bindings` 把自己的 `nodes` 和 `edges` 两个 namespace 接进面板状态，再作为属性传给 `GraphCanvas` 画出关系图（`react-force-graph-2d`，按需加载）。
- **`memory`** 包注册了 `prompt.segment@1`、`memory.block-definitions@1` 服务和右侧面板。`runtimes/extract/RUNTIME.md` 读取冻结的 `turn-digest@1`，作为 `settle: true` 的后台任务更新本插件的 `blocks` namespace。面板直接读这些块。它的提示词片段是回合级的，位于历史之后的回合上下文里。在禁用了这个插件的会话里，提取不运行，下一回合不等它的任务，记忆也不注入。

### 动态维度总览与修正

`WorldDimensions` 组件显示世界维度的当前值。它由通用的 `SessionDimensionsPanel` 接入会话快照里的 `dimensions`、`dimensionSettlements`，以及受信的 provider / recovery 元数据。它不按维度 ID 走不同的分支。

每个公开的维度项是 `{name,description?,schema,value,version}`。面板显示名称、稳定 ID 和值的版本，不显示初值和维护规则。

- **显示。** 标量直接显示。object 按字段展示。数组，或用动态名字作键的 object，可以按 schema 的 properties 显示成行和列，列标题用 `title` 或字段名。
- **只读与编辑。** 游玩界面里的维度面板是只读的，只有待结算恢复卡可以操作。字段编辑（`allowValueEditing`）只在调试页的会话数据视图里开启。开启后，基础 schema 支持字段编辑，以及数组、命名记录的增删；复杂的嵌套值有一个明确的 JSON 编辑入口。
- **校验。** 客户端和提交边界共用 `validateDimensionValue`。缺值、可空值、范围错误都不靠强行转换类型来修。`x-i18n` 节点按 locale 展示，普通 JSON 不去猜翻译。
- **保存。** 保存时带上开始编辑时的 `expectedVersion`，通过 host 指定的 `editorRuntimeId` 发 runtime RPC，不绕过保留 namespace 直接写。发生冲突时刷新当前值并显示错误，玩家检查后重新提交，不会悄悄覆盖。
- **待结算卡（pending）。** 卡片显示来源的逻辑回合和失败原因，提供三个操作：重试、明确人工处理、明确跳过。重试直接调用 `trackerRuntimeId`，并带回执 `sourceTurnId`。后两者由 editor 针对 `source.resultId` 写入终态。普通的保存值不会解除 pending。
- **禁用时机。** 回合执行中或请求处理中，编辑按钮禁用。操作之后重新取会话视图，检查已提交的值和回执，不把 runtime 返回的 `submitted` 当成已经落库。
- **没有恢复入口时。** 没有受信的恢复入口，面板只读，不退回到作者写的初值。

两个编辑器不要混淆：

- 世界作者的编辑器编辑的是完整、开放的 definition map。它允许任意合法的 ID，九类题材结构只是可选的模板。
- 调试页编辑的是会话的当前值，不能新建 definition，也不能改 schema。

原始声明格式、开发数据的重建要求和恢复调用见 [World Data](./world-data.md#动态世界维度dimensions) 和 [API](./api.md#维度编辑与待结算恢复)。隐藏事件的触发和载荷目前没有编辑器（#97）。

### 世界文档（框架自持 Tab）

“世界”页签由框架自己提供。它和插件的页签并列，但不受 `/api/ui-specs` 影响。

- **数据源**：当前世界记录的 `lore` 与 `metadata` 中的语言版本，由 `localizedWorldText` 按会话内容语言选择；不跟随游玩中切换的界面语言。内容由世界加载与导入流程写入 store。文件选择和语言回退见[会话语言](./i18n.md#会话语言在创建时锁定)。
- **交互**：按 Markdown 渲染（`@/components/ui/markdown`，`react-markdown` + `remark-gfm`）。`lore` 为空时显示 `description`，再为空则显示“暂无世界文档”（`worldDocumentEmpty`）。
- **只给叙事者的正文**：`<!-- narrator-only -->` 和 `<!-- /narrator-only -->` 之间的内容不显示（`playerVisibleLore`，在 `@covel/shared`）。整篇都被标记时，按 `lore` 为空处理。开局准备页的“世界文档”和世界详情页用的是同一个函数。写法见 [World Data](./world-data.md#只给叙事者的正文narrator-only)。
- **实现**：`apps/web/src/components/session/world-document-panel.tsx`。它在 `right-panel.tsx` 里作为 `world` 页签挂载，`game-view.tsx` 传入当前世界摘要和会话语言；面板再按世界 ID 读取完整记录。
- **隔离规则**：这个页签的代码属于框架，只依赖 `WorldRecord` 的公开字段，不认识任何插件 ID。

> [!IMPORTANT]
> 隐藏 `narrator-only` 的内容是为了不剧透，不是保密。`WorldRecord.lore` 里仍然是整篇正文。

> [!NOTE]
> Lorebook 仍由 HTTP API 提供（`GET/PATCH/DELETE /api/sessions/:id/lorebook[/:entryId]`），目前没有内置界面使用它。需要展示时，插件可以用一份 `ui.right` 的 JSON spec 自己实现。

### 声明方式

插件在 `PLUGIN.md` 的 `contributes.ui.right` 里列出 JSON 文件的路径：

```yaml
# PLUGIN.md
contributes:
  ui:
    right:
      - ./ui/my-panel.json
```

本页说的 `ui.right`、`ui.message`、`ui.view`、`ui.segment` 都是指 `contributes.ui` 下的键。这四个位置使用面板/模板 schema；另外的 `ui.theme` 使用[独立主题 schema](./theme-packages.md#插件提供的受限主题)；舞台决策区通过右侧面板的 `surfaces` 选择，故事段落的模板见[段落模板](#段落模板)。清单里的其他位置（包括已删除的 `left`）在加载时被忽略并记入日志，`pnpm validate:plugin` 则报未知字段错误。

### JSON Spec 格式

`description` 是可选的可翻译说明。`bridge: "session"` 仅供 `ui.view` 的 `webview` 使用，读取范围与授权见[插件视图](#插件视图)。

```json
{
  "specVersion": 1,
  "id": "world-entries",
  "group": "world-data",
  "groupLabel": "World Data",
  "label": "Entries",
  "icon": "book-marked",
  "dataSource": { "namespace": "entries" },
  "emptyState": {
    "message": "World entries not yet generated, waiting for initialization…"
  },
  "view": {
    "component": "Accordion",
    "repeat": { "statePath": "/entries", "key": "key" },
    "children": [
      {
        "component": "Section",
        "props": { "title": { "$item": "key" }, "icon": "chevron-right" },
        "children": [
          {
            "component": "JsonView",
            "props": { "value": { "$item": "value" } }
          }
        ]
      }
    ]
  }
}
```

关键字段：

| 字段                   | 说明                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `specVersion`          | UI spec 的版本。可以省略，省略时按 v1 处理。写得比服务端支持的版本高会被拒绝，见 [Spec 校验与版本](#spec-校验与版本)                                                      |
| `id`                   | 面板的唯一标识                                                                                                                                                            |
| `group`                | `group` 相同的面板合并成一个外层页签                                                                                                                                      |
| `groupLabel`           | 合并后外层页签的名字。可选，省略时用第一份 spec 的 `label`                                                                                                                |
| `label`                | 面板自己的名字，显示在子页签上                                                                                                                                            |
| `shortLabel`           | 页签条上用的短名字。可选，见 [activity-bar 短标签](#activity-bar-短标签)                                                                                                  |
| `icon`                 | 图标名（Lucide，kebab-case）。只能用框架允许的那些，完整列表见[组件目录 / Display](./ui-components.md#display)                                                            |
| `dataSource.source`    | 通用只读会话来源：`session.characters`（以角色 ID 为键）或 `session.characterSchema`（schema 本身，属性列表在 `/attributes`）。指定后优先于 `namespace`；缺失时为空对象。 |
| `dataSource.namespace` | 面板读哪份数据：`pluginData[pluginId][namespace]`。`_jobs` 是特殊值，见下                                                                                                 |
| `dataSource.bindings`  | 可选。再接入最多 8 个自己的 namespace，见下                                                                                                                               |
| `emptyState.message`   | 数据为空时显示的提示，见[空状态渲染](#空状态渲染)                                                                                                                         |
| `view`                 | 界面本身：一棵用 catalog 组件搭成的树。Web 界面只执行这种声明式的 spec；`.tsx`、`.js` 等不是 JSON 的界面声明不受支持，API 会给出诊断并把这一项去掉                        |

会话来源随完整快照和已提交的角色/schema 事件更新，不要求插件镜像数据。角色、角色 schema 和维度等 World Model 字段独立保留在顶层。维度快照不合规时，面板显示局部提示；开场画面仍显示世界名和标签。

**`_jobs`：后台任务的虚拟数据源。** 把 `dataSource.namespace` 写成 `_jobs`，面板拿到的是这个插件的后台手动任务和事件任务（由 `_runtime_jobs` 映射而来）。它以 jobId 为键，值里有：

- `status`：`pending` / `done` / `failed`
- `runtimeId`、`turnId`、`startedAt`、`completedAt`、`durationMs`
- `message`、`error`、`reason`、`runtimeResults`、`deferredJobs`

`message` 只出现在以 `expectsBackgroundFollower` 排队的 prompt 生成任务上。进行中是“正在生成图像 Prompt”，排进后续任务后是“图像任务已入队”，按玩家的语言显示。

**`dataSource.bindings`：多接几份自己的数据。** 例如：

```json
{ "nodes": "characters", "edges": "relations" }
```

- 面板在 `/sources/nodes`、`/sources/edges` 下拿到这两个 namespace 在当前会话里的数据，用 `$state` 引用。
- 名称和 namespace 都必须是写死的字符串，不能指向别的插件。
- 切换会话时这些值随数据源一起刷新。不存在的 namespace 是空对象。
- 主 `namespace` 仍然决定普通的面板数据，以及面板算不算“空”。

### Spec 校验与版本

UI spec 是**不可信的插件输入**。它的规则只有一份：`@covel/shared` 的 `pluginUiSpecIssues`（`packages/shared/src/schemas/ui-spec.ts`）。`pnpm validate:plugin`、ZIP 安装和 `/api/ui-specs` 加载面板时都用它，所以校验通过的 spec 在游戏里不会因为格式被去掉。

- **版本。** `specVersion` 可以省略，按 v1 处理。写得比宿主支持的版本高（当前 `CURRENT_UI_SPEC_VERSION = 1`）会被拒绝。这样旧宿主遇到新插件包时会明确报错，而不是画出一个坏面板。
- **`webview`。** 单文件 `entry` 指向包里的一份 `.html`，不超过 512 KiB；视图也可用[多文件页面](#多文件页面)；`height` 是 80 到 800 之间的整数。`surfaces` 只能是 `panel` 和 `stage`。未声明 `bridge: "session"` 的 `webview` 不能绑定 `dataSource.source`（`session.characters`、`session.characterSchema`），其桥接 RPC 返回也会被裁剪为有界的公开结果（剥离内部追踪字段与隐藏键）。
- **数据归属。** `pluginId`、`sourcePlugin`、`sourcePluginId` 只能写本插件的 ID；`dataSource.bindings` 只能是写死的本插件 namespace，最多 8 个。
- **`view` 或 `webview`，二选一。** 每份 spec 必须声明 `view`（对象）或 `webview`（HTML 文档）。两个都写或都不写，校验失败。
- **`view` 递归校验。** 检查的内容有 `component` / `type`、`children`、命名的 `slots`、`repeat`，以及 `on` / `watch` 的 action 绑定结构。组件名必须在共享的 `PLUGIN_UI_COMPONENT_NAMES` 里；不认识的组件在服务端就产生带路径的诊断。`props` 和 directive 表达式不做限制，由组件和 json-render 在运行时解析，这样插件可以扩展数据的形状。
- **不是 JSON 的声明。** `contributes.ui` 只接受 `.json` 文件。`pnpm validate:plugin` 和安装拒绝别的文件；加载时这一项给出诊断，同一个插件的其他合法 JSON spec 照常显示。浏览器不会执行插件的组件文件。
- **需要自定义组件时。** 声明 `webview.entry` 并提供一份独立的 HTML；或者组合 catalog 组件，绑定框架的 action。浏览器不会直接导入插件的 `.tsx` / `.js` 模块；多文件页面可以加载发布根目录中的经典 `.js` 脚本。
- **一份坏 spec 不拖累整个响应。** 校验失败的 spec 从它所在的位置去掉，响应顶层的 `diagnostics[]` 给出具体诊断：

  ```ts
  { pluginId, runtimeId, slot, specIndex, specId?, issues: [{ path, message, code }] }
  ```

  它指明哪个插件、哪个字段、什么问题，而不是一句笼统的 “Invalid panel spec”。

- **前端怎样用这些诊断。** `right-panel.tsx` 在开发模式下把诊断打到控制台。`plugin-panel.tsx` 的本地兜底消息也带上 spec 名和具体原因：缺 `view`、`view` 不是对象、转换失败。

UI 声明来自启动时的注册表快照。静态资源按需加载，并按快照缓存。GET 请求只做读取和按会话激活集过滤，不扫描插件目录，也不把 UI 定义写进 `plugin_data`（详见 [api.md](./api.md#get-apiui-specs)）。

读取静态资源时，会检查符号链接解析之后的真实路径：指向插件根目录以内的链接可以，指向根目录以外的文件或目录会被拒绝。某份 spec 读不出来或不合规则时，只去掉这一份，并在 `diagnostics[]` 和服务端日志里说明；同一个插件的其他面板照常显示。

### activity-bar 短标签

页签上显示什么名字，取决于布局的 `panelTabs`。

**`panelTabs: "bar"`（横向文字页签）**

- 页签显示 `shortLabel`。没有声明时显示完整的 `groupLabel` / `label`，不截断。
- 放不下全部页签时，页签条可以横向滚动，鼠标滚轮也能滚动它。被截断的一侧渐隐，选中的页签保持在中间。
- 页签条末尾多一个“全部面板”按钮。点开是全部页签的网格，显示完整名称。

**`panelTabs: "rail"`（右侧纵向图标条，activity-bar）**

每个页签只放得下很窄的文字。没有声明 `shortLabel` 时，框架对 `groupLabel`（或 `label`）做机械截断：

- 中文有 2 个以上汉字 → 取**前两个汉字**（“核心记忆” → “核心”）
- 多个英文词 → 取每个词的首字母并大写，最多 3 个（“Core Memory” → “CM”）
- 其他情况 → 取前 4 个字符

截断出来的名字认不出来、或者和别的页签撞名时，在 spec 顶层声明 `shortLabel`：

```json
{
  "label": "Core Memory",
  "shortLabel": "Memory"
}
```

```yaml
# locales/zh.yaml
messages:
  Core Memory: 核心记忆
  Memory: 记忆
```

合并规则和 `groupLabel` 一样：同一个 `group` 里，第一个声明的生效。建议同组的每份 spec 都写上同一个 `shortLabel`，这样结果不依赖加载顺序。

**界面文字归谁。** 插件的组名、短标签、面板标签、按钮和表单字段都写在 `plugins/<id>/ui/*.json` 里（English），译文写在 `plugins/<id>/locales/<locale>.yaml`。框架自己的 i18n 字典只放框架的导航、系统按钮和通用状态文字。几个插件共用一个 `group` 时，每个插件的 spec 都应该写上一致的 `groupLabel`；页签上的短标签由同组第一个 `shortLabel` 决定。

实现位置：`apps/web/src/lib/plugin-panel-tabs.ts` 的 `compactTabLabel()` 和 `aggregateSpecsIntoGroups()`。

### 空状态渲染

面板对应的 namespace 没有数据时（`Object.keys(data).length === 0`），`PluginPanel` 不渲染 `view`，而是显示一行居中的斜体提示。

**显示哪句话**：先用 spec 声明的 `emptyState.message`；没有声明时用自动生成的“`<面板名>` 暂无数据，等待游戏推进……”。

**怎么写**：spec 里写 English，译文写在 `locales/<locale>.yaml`，见下方[插件 UI 文本规范](#插件-ui-文本规范)。

```json
"emptyState": {
  "message": "No characters yet…"
}
```

**约定**：凡是依赖 namespace 数据来渲染的右侧面板，spec **必须**声明 `emptyState.message`，并且用符合这个面板业务的提示，不用通用文字。内置面板里的例子（中文译文）：

| 面板 spec              | 空状态提示                                         |
| ---------------------- | -------------------------------------------------- |
| `character-panel.json` | 尚未创建角色，完成角色创建流程后将在此显示……       |
| `codex-panel.json`     | 图鉴暂无词条，继续推进故事后会自动出现……           |
| `memory-panel.json`    | 记忆块尚未初始化，等待首轮游戏结束后自动填充……     |
| `npc-graph-panel.json` | 尚未发现角色或势力关系，继续推进故事后会自动出现…… |
| `world-schema.json`    | 角色属性定义尚未生成，等待世界初始化……             |

**`alwaysRender: true` 是例外。** 有些面板不靠 namespace 数据渲染。例如 `world-overview.json` 的 `WorldDimensions` 直接读会话上下文；`MediaGallery` 和 `JobList` 可以自己处理空列表。这类 spec 在顶层明确声明 `"alwaysRender": true`，框架只读取这个字段，不按组件名自动开启。它们**可以不写 `emptyState.message`**，因为 `PluginPanel` 不会走到空状态这一步。组件属性见 [UI 组件](./ui-components.md#structured-list-props-and-actions)。

**实现位置**：`apps/web/src/components/session/plugin-panel.tsx` 的 `PluginPanel` 组件（`isEmpty` 判断和 `alwaysRender` 短路）。

### 插件 UI 文本规范

UI spec 里只写一种语言：English。其他语言的文字写在插件根目录的 `locales/<locale>.yaml` 的 `messages` 一节。左边是 spec 里的 English 原文，右边是译文：

```json
// ui/codex-panel.json
{
  "label": "Codex",
  "shortLabel": "Codex",
  "emptyState": { "message": "No codex entries yet." },
  "view": {
    "component": "Text",
    "props": { "content": "{{count}} entries collected" }
  }
}
```

```yaml
# locales/zh.yaml
messages:
  Codex: 知识图鉴
  shortLabel|Codex: 图鉴
  No codex entries yet.: 图鉴暂无词条。
  "{{count}} entries collected": 共 {{count}} 条记录
```

规则：

- **哪些属性算文字。** 名为 `label`、`title`、`content`、`message`、`text`、`description`、`placeholder`、`footer`、`tooltip`、`hint`、`help`、`summary`、`subtitle` 的属性；以及名字以 `Label`、`Title`、`Message`、`Text`、`Placeholder`、`Description`、`Hint`、`Tooltip` 结尾的属性（`shortLabel`、`groupLabel`、`searchPlaceholder`、`emptyMessage`……）。
- **译文只作用于这些属性。** 所以翻译文件改不了组件名、action 和数据路径。`on`、`watch`（action 的参数）和 `dataSource` 里的内容是数据，不翻译。
- **数据值的显示标签。** `$map.labels` 的值和字符串 `fallback` 也是文字，规则见[值标签映射](./ui-components.md#值标签映射)。行模板里的文字照常翻译。
- **同一句 English 需要两种译法时**，在 key 前加属性名和 `|`：`shortLabel|Codex` 只用于 `shortLabel`，其他位置用 `Codex`。
- **没有译文的文字显示 English。** 译文里的占位符（`{{count}}`）必须和原文一致。
- **English 原文改了，旧译文就不再匹配。** 界面回到 English，`pnpm validate:plugin` 把这条译文报为错误。不需要另外记录“译文是否过期”。
- **spec 里不写内联的 `{ "zh": …, "en": … }`，也不能出现中文。** `pnpm validate:plugin` 和 `pnpm check:i18n` 会拒绝。
- **内置插件的每一条界面文字都必须有中文译文**（`pnpm check:i18n` 检查）。和 English 相同的文字照原样重复一遍即可；没有字母的文字（符号、数字）不需要。

**前端拿到的是什么。** 加载器把译文编译成 `I18nText`（`string | Record<LocaleTag, string>`）交给前端。所以 `GET /api/ui-specs` 返回的仍然是 `{ "en": "Codex", "zh": "知识图鉴" }` 这样的值。统一的解析规则和回退顺序见 [Internationalization](./i18n.md)。组件不得自己判断 locale。

**框架端的解析器。** `resolveI18n(value, locale?)` 和 `useI18nResolver()` 由 `apps/web/src/lib/catalog/helpers.tsx` 导出，渲染器直接从这个模块导入。所有内置的 ComponentRenderer 都调用了这个 hook 来订阅语言变化，所以切换语言时 json-render 的子树自动重新渲染。

**验证。** `pnpm check:i18n` 跑两套扫描：`check-no-chinese-literal`（应用代码）和 `check-plugin-i18n`。后者检查两类内容：

- 插件 JSON、清单和 handler 里玩家能看到的标签。
- 发给模型的文本：插件和模板里，工具和参数的说明必须是英文。

框架源码里出现中文的文件和行数，记录在脚本的 `FRAMEWORK_CHINESE_LINES` 表里。新增或改动都要明确更新这张表。

### json-render 绑定速查

| 需求                   | 写法                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| 读状态                 | `{ "$state": "/path" }`                                                                   |
| 读写状态               | `{ "$bindState": "/path" }`                                                               |
| 迭代状态数组           | `repeat: { "statePath": "/path", "key": "id" }`（元素顶层字段，**非 props**）             |
| 在 repeat 内迭代子数组 | `repeat: { "statePath": { "$item": "items" }, "key": "id" }`                              |
| 读当前 item 字段       | `{ "$item": "field" }`（字段名不带前导斜杠）                                              |
| 读写当前 item 字段     | `{ "$bindItem": "field" }`                                                                |
| 当前 index             | `{ "$index": true }`                                                                      |
| 命名插槽               | `"slots": { "header": [{ "component": "Text" }], "content": [{ "component": "Stack" }] }` |
| 数值/文本动态处理      | `{ "$math": "add", "a": 1, "b": 2 }`、`{ "$concat": ["HP ", { "$state": "/hp" }] }`       |

> [!NOTE]
> `repeat.statePath` 接受一个以 `/` 开头的绝对状态路径字符串，或者在嵌套的 repeat 里接受 `{ "$item": "field" }`。它不是 `{ "$state": ... }`。item 的字段名不能带前导斜杠：`$item: "key"` 正确，`$item: "/key"` 错误，`$bindItem` 相同。`pnpm validate:plugin` 和 ZIP 安装会检查这些写法，报错给出 spec 文件和节点的路径。

**外部数据更新时，面板状态怎样同步。** 面板比较前后两次外部数据快照，只同步有差异的部分：

- 被删除的字段，以及数组变短后失效的派生索引，会被清空。空对象保留。
- `/_invoking` 和 `/sources` 整体替换，所以调用结束后按钮恢复可用。
- 外部值没变的字段，保留玩家用 `$bindState` 做的本地编辑。没有被外部数据占用的草稿字段也保留。切换面板后复用缓存时，同样遵守这条规则。
- 状态路径用 JSON Pointer 转义：字段名里的 `~` 写成 `~0`，`/` 写成 `~1`。

**数组怎样判断变没变。** 数组（包括自动生成的 `/entries`）按外部内容判断：

- 内容相同的新数组，保留已有的本地编辑。内容或顺序真的变了，整体替换。
- 递归比较最多检查 32 层。在这个范围内确认不了相同的深层子树，按“变了”处理，这样遍历的开销有上限。
- 对象里用数字作名字的字段仍按对象的键处理，不会被悄悄当成数组索引。

**按钮状态与交互锁。**

- 按钮的选中态和“调用中”状态，随 action 的动态参数读到的最新状态更新。
- 面板交互被锁定时，JSON 渲染区域不能用鼠标或键盘操作。action handler 也会检查锁定状态，避免已经保留下来的回调绕过界面锁。
- 锁是这样实现的：在祖先容器上设置 `inert` 和 `aria-disabled`，同时保留 action handler 里的检查。锁定期间，浏览器跳过里面控件的键盘焦点，并禁止用户输入。
- catalog 的 Input / Textarea / Select 用唯一的 ID 关联本地化的标签。Switch 用原生的、不会提交表单的按钮，支持 Tab、Space 和 Enter。
- 控件的可访问性不会绕过面板锁。spec 里也没有新增通用的 disabled 字段。

### 标准 directives

directive 是写在 spec 里的小计算，例如“把这两个值拼起来”。框架持有的所有 json-render Provider 共用同一组 directive：右侧插件面板、插件消息面和绑定到回合的消息块。

directive 可以写在组件 props 的任何动态值位置，也可以写在 `on.<event>.params` 里。所以按钮和输入框触发的 action 拿到的解析结果，和显示出来的内容一致。

| Directive    | 用途                                      |
| ------------ | ----------------------------------------- |
| `$format`    | number / date / currency / percent 格式化 |
| `$math`      | 加减乘除、取模、min/max、取整和绝对值     |
| `$concat`    | 拼接多个动态值                            |
| `$count`     | 获取字符串或数组长度                      |
| `$truncate`  | 截断文本                                  |
| `$pluralize` | 按数量选择 zero / one / other 文案        |
| `$join`      | 连接数组元素                              |

`$t` 暂不开放。插件的自然语言写在文本属性里，由 `locales/<locale>.yaml` 翻译，这样不会和现有的 i18next 资源形成两套翻译来源。directive 参数里的字符串（例如 `$concat` 的片段）不在翻译范围内；需要翻译的文字应该放在文本属性里。

```json
{
  "component": "Button",
  "props": {
    "label": { "$concat": ["Items: ", { "$count": { "$state": "/entries" } }] }
  },
  "on": {
    "click": {
      "action": "invokeCommand",
      "params": {
        "command": "bag",
        "args": {
          "pageSize": { "$math": "max", "a": 1, "b": { "$state": "/pageSize" } }
        }
      }
    }
  }
}
```

### 开发调试

开发构建只在当前激活的右侧插件面板上挂载 json-render Devtools。

- 按 `Cmd/Ctrl+Shift+J` 打开 Spec、State、Actions、Stream 和 Pick 调试面板。
- 切换右侧的子面板后，检查的目标跟着切换。
- 消息流里的插件消息面不挂 Devtools，避免多个实例抢同一个快捷键。
- Devtools 在开发环境里动态加载，不进入生产构建。

### 自动 `entries` 数组

插件数据 `pluginData[pluginId][namespace]` 是 `{ key: value }` 这样的结构。框架从它派生出一个 `/entries` 数组，格式是 `[{ key, value }, ...]`，给 `repeat` 迭代用。

原来的键仍然可以用 `$state: "/someKey"` 直接读。两种方式可以同时用。

### 多面板与分组（跨插件共享）

**`group` 是一个全局字符串，可以跨插件共用。** 几个插件，或者同一个插件的几份 spec，只要 `group` 的值相同，就合并到同一个外层页签里，各自的 spec 用横向子页签切换。

```
┌──────┬──────────────────────────────┐
│ [W]  │ 世界资料                     │  ← 外层 Tab（group="world-data"）
│ [C]  │ [总览] [属性] [世界规则] ... │  ← 子 Tab（多份 spec / 多个插件）
│ [B]  │ ┌──────────────────────────┐ │
└──────┤ │ (当前子 Tab 的面板内容)  │ │
       └──────────────────────────────┘
```

**两种典型用法**：

- 一个插件的多个面板：`world-init` 的 `world-overview` 和 `world-schema` 都声明 `group: "world-data"`。
- 跨插件组合：`world-init` 提供总览和属性，`living-world-rules` 提供世界规则，它们都声明 `group: "world-data"`，自动汇集到同一个外层页签。

**合并规则**：

| 字段                                                | 行为                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 相同 `group`                                        | 合并为一个外层 Tab（横向子 Tab 切换）                                                                   |
| 不同 `group` 或省略                                 | 独立外层 Tab（兜底 key 为 `${pluginId}::${specId}`）                                                    |
| `groupLabel` / `shortLabel` / `icon` / `groupOrder` | 冲突时"**首个声明者赢**"，按 `/api/ui-specs` 返回顺序（插件加载顺序）                                   |
| `groupOrder`                                        | 外层 Tab 在 activity bar 中的排序（数字小的排前，默认 500）                                             |
| `navTarget`                                         | 可选，仅支持 `"images"`。由每份 spec 单独声明，指定“图像”导航的目标；省略时不参与此导航，仍可手动选择。 |

**命名约定**：跨插件的 group 名字和 CSS 类名是一个道理，作者自己加命名空间前缀来避免冲突，例如 `core.character`、`myorg.combat`。框架不会自动加前缀。

多个插件共用一个组时，提供者切换按钮显示插件的本地化 `displayName`；没有名字时显示插件 ID。所有组名都遵循这条规则，面板的 `label` / `shortLabel` 不改变提供者名字。

**实现位置**：`apps/web/src/lib/plugin-panel-tabs.ts` 的 `aggregateSpecsIntoGroups()`。它是纯函数，可以单独测试（见 Playwright smoke test）。

### 排序

- 外层页签按 `groupOrder` 排序。排序是稳定的：`groupOrder` 相同的保持加载顺序。
- 子页签按各 spec 加入的顺序显示。
- 子面板的选择和渲染状态用 `(pluginId, spec.id)` 来标识。重新排序后，选中的还是同一个面板。
- 所选的面板被移除后，回到这一组的第一项。
- 不同插件可以用相同的 `spec.id`，它们不会共用本地界面状态。

## 消息区（Message Area）

### 两条渲染链路

消息区里有两条并行的链路。它们用的是同一套 json-render catalog。

1. **Turn message 链路**：`chat-messages.tsx` 读取 `turn_messages` 和 SSE 事件，经 `messageToSpec()` 转成 json-render spec，由 `MessageBlockRenderer` 渲染。具体的 block 和基础组件拆在 `apps/web/src/components/session/chat-messages/` 下。
2. **Plugin message 链路**：同一个文件在 `block.type === "plugin_message"` 的分支里，通过 `/api/ui-specs?sessionId=` 发现 `ui.message`，再用 `PluginPanel` 和 `plugin_data` 渲染插件消息面。

| 链路           | 当前承载内容                                                                                                                                | 实现位置                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Turn message   | 叙事文本、玩家输入、`interaction.requested` 表单/选择、通知                                                                                 | `apps/web/src/components/session/chat-messages.tsx`, `apps/web/src/components/session/chat-messages/` |
| Plugin message | guide 建议卡、codex 本轮摘要、dice-check 判定结果块、core-quest 任务变更块、affinity 好感 toast、inventory 得失 toast、其他插件自定义消息面 | `apps/web/src/components/session/chat-messages.tsx`（`plugin_message` 分支）                          |

**每回合的更新默认折叠。** 在解析视图（`parsed`）下，每回合的只读插件卡片合并成一条默认折叠的“本回合更新 · N 项”，摘要里预览前三张卡片的标题。这样叙事占据主要版面。

- 会被折叠的：`ui.render`、`ui-spec`，以及 level 为 info / success 的通知，例如图鉴发现、成就和状态变更。
- 不折叠的：表单、选项、确认、图片，以及警告和错误通知。
- 插件消息面（`plugin_message`）在当前回合保持展开。出现更新的玩家消息后，折叠标题显示提供者的本地化名称和“展开查看”；提供者没有名称时显示“插件内容”。判定、任务变更和建议都遵循同一规则。
- 玩家可以在“设置 → 常用 → 偏好 → 阅读”里打开“默认展开本回合更新”（`ui.expandTurnUpdates`），改成默认展开。
- `detailed` / `raw` 视图不折叠。
- 主题包的 `layout.turnNotes` 决定这条更新放在哪：`fold` 是上面说的默认行为；`inline` 让最新一回合默认展开；`margin` 在会话区够宽时把它放到正文旁的页边栏。

实现见 `apps/web/src/components/session/chat-messages/turn-updates.tsx`。

**选项只有一种画法。** 给玩家选的东西最终都渲染成 `.ui-choice`：

- 插件 spec 里的 `ChoiceList` / `Choice`；
- 内核的选择题消息块（`choice` block，由框架转成 `ChoiceList`）；
- `CandidateList` 的回复变体（点一下就采用这个版本，“草稿 / 发送”是它下方的次要动作）；
- 舞台视图的决策面板。

所以选项在每套风格方案里长得一样。新插件只要走这几条路之一，就自动跟随。

**用数字键选。** 当前回合里的选项可以用数字键选：按 1–9 相当于点击屏幕上第 n 个选项。

- 同一回合里有多组选项时，编号是连续的，先出现的在前。画出来的序号和按键一致。
- 被禁用的选项保留编号，但不响应。
- 以下情况不响应：焦点在输入框里、按着修饰键、有对话框或菜单打开、回合还在执行。
- 舞台视图的决策面板同样支持。

实现见 `apps/web/src/hooks/use-choice-hotkeys.ts`。编号是 CSS 计数器（`apps/web/src/styles/ui-components.css` 的 `.ui-choice` 一节）。

### 消息 Block 声明

插件用 `ui.message` 声明消息区里一个块怎样渲染：

```yaml
contributes:
  ui:
    message:
      - ./ui/guide-block.json
```

> [!IMPORTANT]
> **消息块要先有数据才会出现。** `ui.message` 的块只有在它声明的 `message` namespace 里写入了数据之后才渲染。所以，一个只能靠块里的按钮来触发写入的插件永远启动不了：首屏没有数据，块不出现，按钮也就点不到。`branch-reply` 早期就因此完全不显示。
>
> 让块第一次出现的那次写入，必须来自一条**不是手动**的路径：`auto` runtime（读到叙事引擎的输出后写入第一份数据）、上游 runtime 的 `plugin.data` 提案，或者 world-data 导入。`branch-reply` 是 `auto` runtime（默认的触发方式，`stage: post-turn`，在叙事引擎之后）写入 candidate[0]，详见 [plugins.md § 代表性实现](./plugins.md#代表性实现)。

**回合绑定（`__turnId`）。** 消息块挂在哪一回合，由 `message` namespace 里的 `__turnId` 决定。有两种写法：

| 写法       | 怎么写                                                          | 结果                                                | 例子                    |
| ---------- | --------------------------------------------------------------- | --------------------------------------------------- | ----------------------- |
| 命名空间级 | 在 namespace 顶层写 `__turnId`                                  | 整个 namespace 是一个块，每回合覆盖，只留最近一回合 | core-quest 的 `changes` |
| 记录级     | 每回合写一条记录，键是回合 ID，值里带 `__turnId`（或 `turnId`） | 每回合一个块，历史可以回看                          | dice-check 的 `checks`  |

渲染时，以 `__` 开头的键不进入块的 `state`。

恢复重试时，内核（`packages/runtime/src/commit/plugin-message-turn.ts`）会把指向本次执行的 `__turnId` 改写成被恢复的源回合。这样卡片归属于被恢复的那段内容。

### 表单提交流程

表单必须带有回合 ID，并通过交互提交处理器发送。缺少任一项时，界面提示重新打开会话后重试，保留填写内容；不会把字段 JSON 当作玩家发言，也不会标成已提交。

回合运行时出现的表单暂时禁用，执行结束后原地恢复交互，填写内容不因执行状态变化而重置。

```
玩家填写表单 → 点击提交按钮
  → submitInteraction():
    1. POST /api/actions (`submit_actions`，回答交互的行动)：服务端在
       一次操作里保存回答、填充 narrativeTemplate 并开始后续回合
    2. SSE `interaction.submitted`：表单标成已提交；交互没有声明
       `submitBehavior.echoFilledNarrative: false` 时回显自然语言
    3. 同一条流上的后续回合由对应插件读取 `player.lastFormValues` 完成业务写入
```

### 行动引导交互

```
guide 分析叙事 → `generate-guide` 写入 `plugin_data[message]`
  → `ui.message` 渲染情境回顾、当前决策与 3–4 条短句（舞台模式同时经 `stage.choices@1` 显示）
  → 玩家点击建议后进入待发送区
  → InputBar 统一发送待发送草稿与手写输入
```

### 段落模板

插件可以用 `ui.segment` 给已提交故事的段落换一种画法，例如给某个角色的对白加名牌和头像。模板只负责显示：它是一份 json-render view，不带操作，不读插件数据，也不开沙箱页面。

```yaml
# PLUGIN.md
contributes:
  ui:
    segment:
      - ./ui/dialogue-nameplate.json
```

```json
{
  "id": "dialogue-nameplate",
  "match": { "kind": "dialogue" },
  "view": {
    "component": "Stack",
    "children": [
      {
        "component": "Badge",
        "props": { "label": { "$state": "/segment/speaker" } }
      },
      {
        "component": "Text",
        "props": { "content": { "$state": "/segment/text" } }
      }
    ]
  }
}
```

- **`match`（必填）。** `kind` 写段落类型（`narration` / `dialogue` / `action`），`speaker` 写角色 ID 或段落里写的名字；两者可以只写一个，也可以都写，都写时都要符合。每项可以是单个值或 1–16 项的列表，名字 1–80 个字符。旁白没有说话人，`speaker` 规则不会匹配旁白。
- **说话人怎样比较。** 先和段落的 `speakerId` 比，再和去掉首尾空白的 `speaker` 名字比。世界角色有稳定的 ID，按 ID 写能对准某个世界的角色；不知道 ID 的插件可以按名字写。
- **选哪个模板。** 每个段落在所有匹配的模板里选最具体的：`kind + speaker` 优先于只写 `speaker`，只写 `speaker` 优先于只写 `kind`；同一级里按 ID 匹配的优先于按名字匹配的。还相同时，按 `/api/ui-specs?sessionId=` 返回的插件顺序，再按声明顺序。只有在会话里可运行的插件提供模板，与 `ui.message` 的筛选相同。
- **模板读到的状态。** `/segment` 是已提交的段落 `{ kind, text, speaker?, speakerId? }`；`/index` 是段落位置（从 0 开始）；`/character` 是 `speakerId` 指向会话角色时的 `{ id, name, type }`；`/visual` 是这个角色已有的 `character.visual@1` 槽位值。没有插件数据、设置和别的 ID。
- **显示策略。** 模板可在顶层添加 `reveal: { mode: "segments", intervalMs?: number }`，使用[通用 Reveal 策略](./ui-components.md#完整内容的分段显示)。先按原有规则为每段选择模板，再按故事顺序取第一个显式声明 `reveal` 的匹配模板，决定整条消息的策略；显式 `instant` 同样生效。没有显式策略时立即显示。宿主提供持久消息与内容版本标识，只有新提交的实时消息可以逐段显示。舞台对完整已提交段落使用同一策略，仍由宿主渲染。
- **哪里用。** 只在聊天视图的 `parsed` 和 `detailed` 模式、只对带 `segments` 的已提交故事使用。有段落命中模板，或有非旁白段落写了说话人时，整条故事按段落依次显示：命中的段落用模板，其余段落用默认画法。默认画法在正文上方显示非旁白段落的说话人名字和头像。头像使用当前会话投影的角色头像，缺少头像时显示人物图标。模板渲染失败时也退回默认画法。一个段落都没命中、也没有写说话人的非旁白段落时，消息按普通正文显示。舞台对话框和 `raw` 视图不用模板（`raw` 的 JSON 里能看到 `segments`）。
- **宿主的操作失败提示。** 故事的持久提示在段落模板外绘制，解析和详细聊天都显示，插件缺失或模板替换正文也不会隐藏它。舞台在故事显示期间和选择、输入可用时仍显示提示，历史使用普通聊天页脚；提示不会挡住输入或重启正文显示。插件主题的隔离规则见[主题包](./theme-packages.md#在会话中选择)。原始模式只显示经过校验的结构化计数。文字按当前界面语言解析，故事正文和会话内容语言不变；没有关闭、重试或详情控件。完整自定义沙箱视图仍在宿主聊天外，不因此增加 bridge 字段或能力。字段见[消息 API](./api.md#get-apisessionsidmessages)。
- **能用哪些组件。** 可用的显示组件为：`Reveal`、`Stack`、`Row`、`Grid`、`Separator`、`Text`、`Badge`、`Icon`、`TagList`、`Source`、`Image`、`CharacterAvatar`、`Media`、`AudioPlayer`、`Card`、`CardList`、`EntryCard`、`StatBar`、`Progress`、`Accordion`、`Section`、`JsonView`、`EntryList`、`Prose`、`PlayerMessage`、`Alert`。会发消息、调用运行时、接收输入或读取会话数据的组件（如 `CandidateList`、`Button`、`Choice`、表单与输入组件、`SceneCastList`、`CharacterFieldsView`、各类画廊）都不能用。媒体总在当前会话里解析，`sessionId` prop 不生效。
- **模板头像。** `CharacterAvatar` 的 `characterId` 必须等于已解析的 `/character/id`，通常绑定 `{ "$state": "/character/id" }`；相同的字面 ID 也合法。它只使用该说话人已投影的 `/visual/avatar`，不查槽位、会话、插件数据或服务。未解析的说话人、缺少 ID 或头像时不显示头像，正文仍可读。其他角色 ID 不会显示头像；`sessionId`、`ref`、`visual` 等 props 不能改换来源。缩略图和放大预览都使用宿主明确提供的当前会话。宿主的本地点击放大与关闭属于显示交互；插件 `on` / `watch`、RPC、输入、上传和发送消息仍不允许。切换会话、说话人或头像会关闭旧预览。
- **出错怎么办。** 某个模板渲染失败时，只有这一段退回默认正文。模板写错时（缺少或空的 `match`、写了 `webview`、`dataSource`、`surfaces`、`group*`、`shortLabel`、`navTarget`、`alwaysRender`、`bridge`，view 里有 `on` / `watch`，或用了上面列表以外的组件），`pnpm validate:plugin` 和安装报错；加载时这一项给出带声明路径的诊断，同一个插件的其他模板照常使用。
- `ui.segment` 不派生能力（与 `ui.view` 相同）：模板不运行代码，也不读数据。

### 输入框模式

输入框不是只发一句“说”。它按这局的**行动类型目录**（[`GET /api/sessions/:id/action-kinds`](./api.md#行动类型目录)）显示输入框模式，提交的就是所选类型的行动。

- **模式从目录来，不需要单独声明。** 一个模式就是输入框所属座位现在能提交的一种行动类型，`command` 除外：斜杠命令仍然走 `/` 输入，在任何模式下都能用。输入框所属的座位是主座位（第一个由人控制的玩家座位），没有主座位时是第一个由人控制的座位；只有它不是主座位时，请求才带 `seatId`。
- **顺序。** `say` 排第一，然后是其他允许的基础类型，最后是插件类型，插件类型按目录顺序。只剩一种模式时不显示模式选择。目录读完之前只有 `say`。目录跟着启用的插件走：插件启用或停用、重连恢复、重新读取插件列表时都会重新读取；某次读取失败，就丢掉旧目录，回到只有 `say`，不会继续显示已经不可用的类型，也不弹错误提示。所选模式只保存在当前页面里，目录变化后所选类型已不在时回到第一个，目录之后恢复也不会自动回到原来的类型和字段。
- **名称。** 基础类型用界面语言的 `session.actionKind.<类型>`；插件类型用 `contributes.actionKinds[].display.label`，图标用 `display.icon`（不认识的图标名不显示图标），输入框占位符用 `display.placeholder`。
- **文字规则。** `text: required` 的类型在没有文字时不能发送；`optional` 的类型在有字段时可以只发字段；`none` 的类型（例如 `advance`）没有文字输入，由一个以类型名为标签的按钮发送。
- **字段。** 声明了 `schema` 的类型在输入框下方显示字段，字段用和表单相同的输入组件。`fields` 只支持一个子集：根是 `type: object`，`properties` 是平的，每项是 `string`（有 `enum` 时是下拉；`maxLength` 超过 200 时是多行输入）、`number` / `integer`（`minimum` / `maximum` 作为范围）或 `boolean`（复选框）。`title` 是标签（缺省用属性名），`description` 是占位符，`required` 决定哪些字段必填。数字按数字、布尔按布尔提交；复选框没碰过时显示未勾选，也按 `false` 校验和提交，所以必填的布尔字段不需要先勾选再取消。必填字段为空时提示“请填写必填项”，不发送。服务端仍然完整校验 `fields`。**超出这个子集的 schema 不显示这种模式**，它仍可以通过交互提交，`pnpm validate:plugin` 会警告。
- **排队的选择。** `say` 模式下，排队的选择和输入的文字合成一条 `say`，请求和以前完全一样。其他模式下是两个行动：先把排队的选择作为 `say`，再是所选类型的行动。所选类型需要文字而没有文字时什么都不发送（发送按钮停用），排队的选择保留，不会被改成一条 `say` 发出。
- **执行中。** 插话只能带文字，所以只有 `say` 能在回合执行中插话。其他模式的发送按钮在回合结束前停用，并提示“本回合结束后可用”。斜杠命令在任何模式下都能用，执行中发送按钮对完整的斜杠命令仍然可用。
- **回合停止在开始之前。** 输入的文字、所选模式和字段值一起回到输入框。回到输入框的是玩家当时输入的内容，不是气泡里显示的合并文字或字段摘要：排队的选择仍然和输入的文字分开，在下次发送时作为先发的 `say`，所以再发一次得到的行动和第一次完全相同。如果已经切换模式、编辑字段或写了另一条结构化行动，两份草稿会分开保留。点“切换草稿”可以查看和继续编辑另一份。
- **当前角色。** 输入框所属的座位绑定两个或更多角色，并且所选模式以角色身份进行（`actor: true`）时，输入框上方显示当前角色选择。切换调用 `PATCH /api/sessions/:id/seats/:seatId`，成功后座位更新，状态面板和场景 HUD 随之变化，下一回合起行动者是新选的角色；失败时提示服务端的原因，保留原来的选择。回合执行中选择停用，因为这个请求要等会话锁。切换还没完成时发送的内容会等切换完成再发出，气泡和服务端用的是同一个角色。浏览器私有模式下这个请求在会话工作区里执行，否则下一次 checkpoint 上传会把切换覆盖掉。请求不带 `actorId`，行动者始终是座位的当前角色。
- **舞台自由输入。** 舞台模式的自由输入和输入框共用同一套模式、字段和角色选择，经同一条路径提交。决策面板的选项按钮仍然发送 `say`。
- **玩家消息的署名。** 玩家消息的署名默认是“玩家”。消息记录了行动时，署名换成“角色名 · 类型名”，多个行动用逗号连接；一个座位只绑定一个角色、消息只是普通的 `say` 或斜杠命令时仍然是“玩家”。没有记录行动的旧消息也是“玩家”。

## 舞台模式（Stage View）

舞台模式是视觉小说式的画面：场景背景、角色立绘和完整已提交故事的阅读区。

它是第四种呈现方式，`viewMode: "stage"`，和 `parsed` / `detailed` / `raw` 并列，在头部的 `GameViewHeader` 里切换。进入舞台后，消息区的三件东西（`ChatMessages`、`PendingDraftsBar`、`MessageComposer`）整个换成全屏舞台，`GameViewHeader` 保留。

- **渲染条件**：`viewMode === "stage" && (session.phase === "playing" || hasSubmittedForm(...))`。角色创建表单仍在原来的消息流里完成。提交后立刻进入舞台，第一段叙事到达之前显示“生成中”的状态。
- **初值**：世界包 `world.yaml` 顶层写 `defaultViewMode: stage`（进入 `WorldRecord.metadata.defaultViewMode`），会话**第一次挂载**时就进舞台。玩家在头部切换之后，以玩家的选择为准；这个选择不保存。初值也可为 `parsed` 或 `plugin:<pluginId>:<viewId>`；桥接视图先请求授权，见下节。见 [world-data.md](./world-data.md#world-package)。

### 层级与数据源

舞台有五层，都是绝对定位，`z-index` 分档。DOM 顺序是 Backdrop → Sprites → Hud → Dialog → Choices，全部放在一个 `relative` 的有界容器里。

舞台读的是服务端的 `ui.slot@1` 投影。各个提供者从自己的数据、领域事件和 World Model 构造通用的槽位值；前端不按插件 namespace 自己拼舞台。

| 层           | 数据源                                                 | 前端用途                                           |
| ------------ | ------------------------------------------------------ | -------------------------------------------------- |
| **Backdrop** | `stage.backdrop@1`                                     | 展示背景、场景名称和状态；缺图时使用世界视觉回退   |
| **Sprites**  | `stage.cast@1` 与按角色 ID 索引的 `character.visual@1` | 站位、高亮、立绘与无图时的占位                     |
| **Hud**      | `stage.backdrop@1`                                     | 展示名称、变体和来源状态                           |
| **Dialog**   | 最新 story 正文与它的 `segments`                       | 完整段落显示、阅读导航和逐段署名                   |
| **Choices**  | `stage.choices@1` 与待提交 interaction choice block    | 情境回顾、决策问题、选项（`.ui-choice`）与自由输入 |

**阅读与决策面板。**

- 阅读区保留完整已提交故事。没有匹配模板显式启用时，正文立即显示；可选的逐段呈现使用通用 [Reveal](./ui-components.md#完整内容的分段显示)。原有逐字打字和最后一次点击的门槛已经移除。
- 执行允许后立即显示选项与输入框。阅读位置、“显示全部”和自动播放都不延迟行动。执行中保留上一条已提交故事、进度与停止控件。
- “上一段”“下一段”“重新阅读”只移动阅读区的位置，不改变焦点。自动播放移动阅读位置，不推进服务端回合。Markdown 块始终完整，包括带空行的代码块；名牌来自已提交段落的说话人。
- 恢复历史、重载和切换视图时完整正文立即显示。回应区保留场景、上下文、决策、建议、自由输入和插件扩展。
- 可选回顾与回合选项沿用原有槽位规则：不从故事猜测回顾，当前回合未知或选项过期时不显示回合选项；已提交重试解析到源回合。

**槽位的预览与缓存。**

- 当前执行过程中，舞台槽位可以接收预览事件。提交之后由服务端重新计算并缓存。会话恢复时重新读取已提交的槽位。
- `watch` 只监听提供者自己的 namespace。预览在失败或取消时丢弃。私有的插件数据不会直接交给舞台。
- 服务端的槽位缓存按最近使用的顺序，最多保留 256 个会话。正在处理请求、排队投影或分发事件的会话不会被淘汰。并发期间允许暂时超过上限，工作结束后回收闲置的条目。
- 一次读取在释放会话状态之前拿到结果。所以缓存淘汰不会让一次已经成功的投影返回空结果。

**立绘高亮。** `stage.cast@1` 里每位演员有一个可选的 `active` 标记。只要有一位演员明确写了它，就按各自的布尔值显示。全部省略时，默认高亮第一位没有退场的演员。

**对白名牌。**

- 名牌来自已提交故事消息的 `segments`（见 [`narrative-engine@2` 的故事输出](./plugins.md#故事输出)）：每个段落就是一段，名牌是这一段的 `speaker`。内核在提交时把能解析的说话人换成角色的当前名字。没有插件需要为名牌提供数据。
- 名牌来自已提交 `narrative.completed` 的解析后 `segments`。客户端自己不解析名字。
- 以下情况不显示人物名牌：旁白、没有说话人的段落、没有 `segments` 的旧消息或纯文本故事。演员的焦点不参与署名。

**尺寸与立绘。**

- 决策面板在窄屏最多占舞台下方的 60%，宽屏是 65%，始终在舞台范围内。
- 回顾默认折叠，点“当前信息”展开。回顾、问题和选项共用一个可以滚动的内容区；自由输入固定可见。
- 立绘底部渐隐。窄屏把站位抬高，让脸露在决策面板上方；宽屏保持原来的站位高度。
- 有角色图时不再叠一个名字徽标；缺图时保留姓名占位。

### 背景回退链（`resolveBackdrop`）

输入就是 `stage.backdrop@1` 的槽位值，符合 `stageBackdropSchema`。`label` 只用于显示状态文字，不影响回退。

| 档         | 触发                     | 表现                                                          |
| ---------- | ------------------------ | ------------------------------------------------------------- |
| `scene`    | 槽位 `ref` 是 `MediaRef` | 渲染场景图（换图 600ms crossfade）                            |
| `hero`     | 槽位缺失，或无有效 `ref` | 世界头图（`worldVisual().image`，即 `world.yaml` 的 `cover`） |
| `gradient` | 理论兜底                 | 世界 accent 渐变（选择器当前不返回）                          |

### 履历抽屉与表单模态

- **履历抽屉**：Hud 上的履历按钮打开一个 Radix `Dialog`。里面是用 `flex h-[80vh] flex-col` 包住的完整 `<ChatMessages viewMode="parsed">`，所以在舞台下仍然可以回看、滚动全部解析后的消息。
- **表单模态**：舞台的对话框只接选项和自由文本。所以消息里出现还没提交的 **form 类** interaction block 时（`extractPendingFormMessages`），舞台弹出一个 `Dialog`，用 `MessageBlockRenderer` 让玩家填写。提交后自动关闭。

实现位置：`apps/web/src/components/session/stage/`（`StageView.tsx` 负责组装，另有 `Stage{Backdrop,Sprites,Hud,Dialog,Choices}.tsx`、`stage-selectors.ts` 和通用的 `lib/reveal/` 渲染器）。

## 插件视图

插件视图占据完整的故事栏。玩家从顶部“插件页面”菜单选择当前会话已启用插件提供的页面，菜单项显示页面名，插件名作为次要文字；页面上方的宿主栏显示视图名和插件名。会话头部的“阅读”和“舞台”切换在页面打开时都不处于选中状态，点击其中任何一个即离开页面；宿主不再单独绘制“返回默认视图”按钮或控制条，插件无法隐藏头部。

在根 `PLUGIN.md` 中声明 spec 文件：

```yaml
contributes:
  ui:
    view: [./ui/story-view.json]
```

```json
{
  "id": "story",
  "label": "Story reader",
  "description": "Read the current story",
  "webview": { "entry": "./story-view.html" },
  "bridge": "session"
}
```

源文件使用英文，翻译放在 `locales/<locale>.yaml` 的 `messages` 中。示例见 [session-view-probe](../../tests/third-party/session-view-probe/README.md)。

- `id` 和 `label` 必填。`id` 匹配 `^[a-z][a-z0-9-]{0,63}$`，同一插件内唯一；重复时保留第一份，后面的写进诊断。
- `view` 与 `webview` 二选一。可选 `icon`、`description`、`dataSource`、`emptyState`、`alwaysRender`。没有数据源的声明式页面可用 `alwaysRender: true`。
- 不允许 `surfaces`、`group`、`groupLabel`、`groupOrder`、`shortLabel`、`navTarget`；这些字段只负责面板和舞台路由。
- 模式名为 `plugin:<pluginId>:<viewId>`，例如 `plugin:session-view-probe:story`。世界和玩法包的 `defaultViewMode` 接受这个格式，也接受 `parsed` 和 `stage`；`detailed` 和 `raw` 只供作者手动选择。
- 首次加载视图列表时先显示宿主默认界面。同一会话重新发现视图期间，包括界面语言或其他插件变化、请求暂时失败时，保留已加载且仍获授权的页面、菜单和本地显示状态。插件停用、成功发现后确认视图缺失、撤权或渲染失败才清除对应选择并回退。不同会话不复用旧视图列表。宿主默认值只有两种：世界默认值恰为 `stage` 时用舞台，否则用 `parsed`。插件视图永远不作为回退目标。
- 视图选择只存在当前挂载中，不按会话保存。插件页面不进入沉浸舞台模式。所有页面都是同一种页面，宿主输入框默认显示在页面下方；页面用 `composer: false` 或嵌入 `SessionComposer` 才会隐藏，见下文。

### 实时会话组件

普通声明式 `ui.view` 可以用 `SessionMessages` 和 `SessionComposer` 组合宿主的公开故事、待处理交互和当前身份的输入框，`SessionSnapshotsButton` 提供与会话菜单相同的“快照与分叉”入口，社区包与内置包使用同一接口。精确属性、数量和位置限制见[实时会话视图组件](./ui-components.md#实时会话视图组件)。

`SessionSnapshotsButton` 只是打开宿主对话框的按钮：它没有参数，声明 `on` 或 `watch` 是校验错误，挂载或数据变化也不会触发它。快照的选择、命名、确认和会话/运维令牌校验都留在对话框中，插件不能通过它静默创建快照或分叉，也拿不到快照内容。存档副本的边界见[实时会话视图组件](./ui-components.md#实时会话视图组件)。

宿主只提供当前会话的渲染入口，不把消息、设置、凭据或行动回调放入 `/data`、`/sources`、JSON 状态或浏览器消息。故事区域使用公开解析视图中的完整已提交故事，不显示执行详情或推理。待处理区域先按完整历史和已提交集合判断，只有尚未回答、未被后续玩家消息取代的表单、选择和确认；建议不算必须作答的交互。交互仍显示真实的校验/拒绝反馈。

两个公开消息区域保留当前回合的消息行标记，同一区域内当前回合的选择列表连续编号，并支持数字键选择；过期选择不占用当前编号。点击或数字键选中必答选项时，通过原有交互提交入口发送当前回合、交互和选项，不转成普通发言或仅在本地标成已提交。建议仍可进入待发送区。执行详情、推理和素材管理仍不挂载。

输入框复用会话唯一的控制器：切换页面保留文字、模式、字段、排队选择和停止后恢复的输入；忙碌拒绝不清除草稿。目录未加载、身份不可用、会话结束、开局受阻或有必须作答的交互时不能发送替代的“说”。导演指示和无文字推进仍走现有玩家行动校验，只有正常提交才持久化。打开页面不改变身份、叙事视角或回合策略。页面嵌入 `SessionComposer` 时宿主不会在页面下方再显示一份输入框；离开页面后恢复原有草稿与模式。

宿主头部、阅读/舞台切换、停止、开局和恢复入口留在插件布局外。错误只影响视图，故事执行仍由宿主管理。消息和块内会屏蔽实时上下文，避免消息模板递归挂载故事或输入框；快照和调试面板也没有这些能力。webview 不接收此上下文，其授权、内容哈希和桥接能力保持独立。

<a id="沙箱主视图与输入框"></a>

### 页面中的输入框

宿主输入框默认显示在每个插件页面下方，页面不用声明任何字段。页面想自己处理输入时，有两种方式隐藏宿主输入框，任何时候都不会同时出现两个输入框：

- 在 `contributes.ui.view` 的 spec 中写 `"composer": false`。只有 `false` 有意义，默认省略；其他值，或把它写在 `ui.right` 等其他 placement，得到 `composer` 字段诊断，其他功能照常加载。
- 声明式页面嵌入 `SessionComposer`（见[实时会话组件](#实时会话组件)）。这种情况不需要字段，宿主自动不再重复显示。

```json
{
  "id": "input",
  "label": "Adventure input",
  "composer": false,
  "bridge": "session",
  "capabilities": ["submitAction", "submitInteraction", "invokeRuntime"],
  "webview": { "root": "./ui/app", "entry": "index.html" }
}
```

宿主输入框隐藏、回合又在执行时，头部的忙碌标记旁出现“停止”，因此无论页面如何设计，玩家都能在页面之外停止当前回合。页面选择只在本次挂载和当前会话访问中有效；设备上的内容授权会保留。加载和等待授权时，默认界面仍可用。

页面保留最小可用高度，宿主输入框不占用这部分空间。手机上恢复提示等内容堆叠时，会话中栏可纵向滚动，页面、输入框和宿主控件仍可到达。页面权限菜单可单独或全部撤销，菜单横向保持在视口边界内。宿主栏的 `data-covel-host-controls` 标记及其后代属于宿主，主题选择器必须排除它们。iframe 的固定定位、高 z-index 或焦点不能跨越裁剪边界。

页面无法挂载或渲染失败时，宿主回到阅读视图并弹出一条说明页面名称的提示；玩家再次从“插件页面”菜单选择该页面即可重试。

### 多文件页面

页面就是插件视图，没有 `contributes.ui.pages`。只有 `contributes.ui.view` 可以声明 `webview.root`；右侧面板和消息块仍用单文件 HTML。页面占据故事栏，宿主输入框的显示规则见上文。

作者在 spec 中声明：

```json
{
  "id": "console",
  "label": "Console",
  "webview": { "root": "./ui/console/", "entry": "pages/index.html" },
  "bridge": "session"
}
```

`root` 相对插件包根目录，和 spec JSON 所在目录无关。`entry` 相对 `root`，必须以 `.html` 结尾。两者不能是绝对路径或含 `..` 段；`root` 不能是 `.`、`./` 或包根目录。没有 `root` 时，`entry` 仍相对 spec 文件。

作者形状和 API 输出不同：单文件返回 `webview: { html, height? }`；多文件返回 `webview: { url, height? }`。`url` 为 `/plugin-assets/<pluginId>/<digest>/<entry>`，每段分别编码。多文件直接进入 `sandbox="allow-scripts"` 的 iframe，不用 `srcdoc` 或外层 frame 宿主。

<!-- prettier-ignore -->
| 发布规则 | 限制 |
| --- | --- |
| HTML | 只发布声明的入口；其他 `.html` 不发布。静态规划不限内联 HTML 的 512 KiB，入口响应上限为 2 MiB，超出返回 404 |
| 经典脚本、样式、数据 | `.js`、`.css`、`.json`、`.txt` |
| 图片和字体文件 | `.png`、`.jpg`、`.jpeg`、`.gif`、`.webp`、`.avif`、`.svg`、`.woff2`、`.woff`；字体文件可发布，但页面不能通过 URL 加载它们，见下文 |
| 其他类型 | `.mjs`、`.wasm`、`.map`、无扩展名文件等不发布；扩展名按小写比较 |
| 隐藏和链接 | 不发布任一级以 `.` 开头的名称、`node_modules`、符号链接、Windows junction 或特殊文件；不跟随链接 |
| 保留名称 | 任一级的 `__covel__` 都是错误，留给宿主桥接脚本 |
| 根目录检查 | 根目录直接含 `PLUGIN.md`、`RUNTIME.md` 或 `.covel-install.json` 时拒绝；根目录不能是包根目录 |
| 数量和大小 | 最多 512 个已发布文件，合计 32 MiB，单文件 8 MiB；边界值有效 |

根目录里所有符合规则的文件都可被公开下载，不能放密钥、服务端代码或私人数据。清单之外的文件一律 404。详情见 [资源 API](./api.md#get-plugin-assetspluginiddigest)。

入口响应的 CSP：

<!-- prettier-ignore -->
| 指令 | 值 |
| --- | --- |
| `default-src` | `'none'` |
| `script-src` | `'self'` |
| `style-src` | `'self' 'unsafe-inline'` |
| `img-src` | `'self' data: blob:` |
| `font-src` | `'self' data:` |
| `connect-src` / `frame-src` / `form-action` / `base-uri` / `object-src` | `'none'` |
| `sandbox` | `allow-scripts` |
| `frame-ancestors` | `'self'` |

使用经典外部脚本 `<script src="app.js"></script>`，不使用模块脚本、内联脚本、事件属性或 `eval`。内联样式允许；网络请求不允许。自定义字体要以内嵌 `data:font/woff2;base64,...`（或 WOFF）写入 CSS 的 `@font-face`。字体 URL 请求使用 CORS，而沙箱文档是不透明源，连相对 `.woff` / `.woff2` URL 也跨源；字体资源响应不发送 CORS 允许头，所以这些 URL 无法加载。`font-src 'self' data:` 保持不变，发布字体文件不代表可以用 URL 加载。`'self'` 按浏览器看到的源工作，兼容 Vite 和反向代理，不限制到某个路径前缀；文件边界由路由的发布清单检查。主页面的 `frame-src 'self'` 限制 iframe 导航，`/api` 另有不透明源和嵌入目标拒绝规则，见[安全边界](../internals/security.md#plugin-pages-loaded-by-url)。

宿主在入口 `<head>` 后注入经典桥接脚本 `__covel__/bridge-<hash8>.js`。没有 `<head>` 时依次放在 `<html>`、doctype 后，或文档开头；嵌套入口自动添加 `../`。作者不用复制桥接代码。宿主按 HTML 解析结果为入口中的外部脚本及桥设置 `crossorigin="anonymous"`；已校验的公开 JavaScript 资源响应带 `Access-Control-Allow-Origin: *`，不允许凭据。否则，不透明源中的经典脚本会被浏览器静默处理，点击回调中的 Promise 拒绝可能不产生 `unhandledrejection`。运行时创建的外部脚本也应设置 `crossOrigin = "anonymous"`。其他资源、缺失文件和 API 不获得这项 CORS 许可。视图采用下述统一生命周期。不回退的普通 URL 面板仍使用原来的失败覆盖层：宿主以无凭据 HEAD 区分过期摘要（404）和其他错误，迟到的 ready 可清除该覆盖层，重试重新获取声明并重建 iframe。

摘要是按相对路径排序的 `[relativePath, size, sha256(content)]` JSON 行的 SHA-256 前 32 位小写十六进制。注册表首次投影时计算，重新注册插件时重算；生产文件应只在重启时改变，不保留旧文件副本。重新注册后旧摘要 URL 返回 404，新 URL 可加载。每次读取通过同一个有界 O_NOFOLLOW 句柄核对长度和 SHA-256，再使用该缓冲区响应；同长度改动也会在 GET、HEAD 或 304 之前返回 no-store 404。入口 HTML 使用 `Cache-Control: no-cache`，每次重用都须重新验证；其 ETag 包含桥接脚本摘要。因此插件文件和 URL 未变时，宿主升级也会返回引用新版桥的 HTML。其余资源（包括带哈希文件名的桥接脚本）仍使用一年不可变缓存。

`bridge: "session"` 的逐能力授权不变。整份 spec 的授权哈希包含 URL，而 URL 的摘要覆盖所有发布文件；任一文件变化都会使旧授权失效。没有桥接授权就不挂载读取会话的页面。页面写能力见下文；不保存每会话的视图选择。开发模式未获服务端代码批准的插件可能要重启才能重算摘要。

### 读取会话前的授权

只有 `contributes.ui.view` 中的 `webview` 可以声明 `bridge: "session"`，可选 `capabilities` 列出额外能力。列表最多 5 项，不得重复；未知能力、其他 placement、json-render 视图或缺少 `bridge: "session"` 都产生字段诊断，只移除对应功能。`session` 由 bridge 推导，不写进列表。复数 `surfaces` 仍只表示面板/舞台路由，与页面无关。

玩家同意全部请求能力并成功保存之前，不挂载页面、不发送投影，也不允许调用。世界默认视图同样先显示授权提示，下面保留 `parsed` / `stage`。对话框列出插件、页面和每项能力的含义。保存期间仍可在对话框内选择“不用了”回到阅读视图，或停止当前执行。内置来源、可信来源、声明式分类和服务端代码批准都不能替代页面授权。

<!-- prettier-ignore -->
| 能力 | 含义 |
| --- | --- |
| `session` | 读取公开故事与输入信息，自动请求 |
| `submitAction` | 提交玩家行动 |
| `submitInteraction` | 回答当前待处理交互 |
| `invokeRuntime` | 运行所属插件的手动 runtime |
| `abortExecution` | 停止当前会话的执行 |
| `openPanel` | 打开所属插件已声明的面板 |

内容更换或切换会话时，宿主关闭旧 iframe 的连接。新内容的哈希尚未完成或尚未授权时不挂载页面；已授权的相同内容在另一个会话也会建立新的 iframe，旧页面不会收到新会话的状态或流文本。

记录通过 SettingsStore 保存在本设备，键为 `ui.pluginViewConsent.<pluginId>.<hash>.<capability>`；读取键的 `.session` 后缀保留。`hash` 是整份已解析 spec 的规范 JSON 的 SHA-256，包含能力列表、内联 HTML 或覆盖所有资源的摘要 URL。内容改变后重新询问；旧读取授权不授予额外能力。所有写入完成持久化后才生效，保存期间的乐观通知不算同意。视图栏的“视图权限”可单独撤销能力或撤销全部；撤销立即停止投影和调用并返回默认视图，即使保存失败也不会继续授权。其他窗口的设置刷新也能撤销访问。

<a id="sessionprojection版本-1"></a>

<a id="sessionprojection版本-2"></a>

<a id="sessionprojection版本-3"></a>

### SessionProjection（版本 4）

页面读取 `window.covel` 暴露的状态对象的 `session` 字段，或通过 `window.covel.subscribe` 订阅投影。顶层只提供 `session`、`locale` 和宿主 `theme`；不再提供普通面板的 `data`、`sources`、`jobs`、`context` 或自己的 KV。

其他客户端提交回合后，宿主也会刷新消息和回合数，并推送更新后的投影；页面无需重新加载。

<!-- prettier-ignore -->
| 字段 | 内容 |
| --- | --- |
| `version` | 固定为 `4`；拒绝更早的版本 |
| `phase` / `turn` / `executing` | `setup` 或 `playing`、已提交玩家回合数、执行状态 |
| `messages[]` | `{seq, role, text, lines?, truncated?}`，仅公开 story 和无 block 的玩家消息 |
| `drafts[]` | `{state, text, lines?, truncated?}`，还没提交的故事草稿；`state` 为 `writing`、`revising`（作废重写，`text` 为空）或 `accepted`（只差提交）。按玩家的“生成中显示故事”设置给出，选“回合保存后”时为空数组 |
| `pending[]` | `{seq, interaction, handle?}`，公开交互和当前 frame 的不透明回答句柄 |
| `input.seats[]` | 人类座位的 `{id, role, characterIds, currentCharacterId?, allowed}`；只有公开关联标识，不含用户或账户身份 |
| `input.kinds[]` | 当前座位可用行动的 `{kind, label, text, actor, fields?}`；字段只含公开 JSON Schema 显示词汇，不发送可执行验证器 |
| `characters[]` | `id`、`name`、`type`，可选 `aliases`、`description`；不包含任意 `fields` 或私人知识 |
| `slots[]` | `{slot, key?, value}`，经过内核槽位 schema 校验；媒体只保留 `{id,mime,size}` 的不透明引用 |

`lines[]` 是故事的显示行 `{kind, text, speaker?, speakerId?}`，和宿主舞台逐句读的行相同：`kind` 为 `narration`、`dialogue` 或 `action`，`speakerId` 是解析出的说话角色 `id`，可与 `characters[]` 对照。只有故事带分段、且各行用空行连接后正好等于 `text` 时才给出；其他故事由页面自己按空行分段。

`interaction` 的类型为 `form`、`choice`、`confirmation` 或 `unavailable`。表单公开标题、提交标签和字段的名称、类型、标签、占位符、必填、默认值、数值限制与选项。选项公开 `choices[].{id,label,description?}`；确认公开提示和确认/取消标签。内部 block/turn/interaction 引用、`meta`、动作映射和服务端验证器均留在宿主。句柄只在当前页面尝试和当前交互有效；回答、替换、淘汰或离开后失效。自定义 JSON UI 和不支持/过大的交互只显示 `unavailable`，没有句柄，宿主提供打开默认交互界面的按钮。可选建议仍由宿主管理。

`seq` 在当前会话桥实例中按持久消息 ID 首次观测分配，不复用。补载历史可能得到较大的序号，页面按数组顺序显示，不能按序号排序。投影不读取插件数据、结果、操作记录、推理、步骤、原生供应商续接或压缩摘要。上游 concealed 私有来源仍由正常执行投影控制，不能靠删除某个键把任意文本变成公开内容。投影校验失败时不发送 session 状态，不回退到原始对象。

<!-- prettier-ignore -->
| 内容 | 上限与处理 |
| --- | --- |
| 消息 | 最近 200 条，文本和显示行合计 256 KiB；单条 32 KiB，截断带 `truncated: true` |
| 角色 | 最多 100 个，每个序列化后 8 KiB；超过时跳过 |
| 待答交互 | 最多 8 个，每个 16 KiB；超过时改为 `unavailable` 且没有句柄 |
| 草稿 | 最多 4 份，每份 32 KiB，截断带 `truncated: true` |
| 显示行 | 每条消息或草稿序列化后 64 KiB；超过或正文被截断时省略，消息的显示行计入 256 KiB 合计 |

KiB 按 UTF-8 计算。桥接只发送完整的状态快照，没有追加通道：`messages` 只含已提交消息，草稿每次更新都随新快照整体替换。版本 4 新增 `drafts`，宿主与页面必须同步升级。草稿和聊天里的草稿相同，是未经审核的故事正文（见[故事草稿](./plugins.md#story-drafts)），不含回合、runtime 或插件身份；故事提交后它从 `drafts` 移除，正文出现在 `messages`。行动受理后立即显示执行状态。沉浸式插件视图外仍保留上一条故事、进度、停止和失败重试控件。安全的拒绝码显示“正在修改回复”；工具参数和审核反馈不会进入页面投影。

### 页面失效与恢复

内联 HTML 与 URL 视图从 frame 挂载开始等待 ready，期限为 8 秒，不依赖 load 事件。共享脚本通过原端口发送固定 page-error 信号处理未捕获异常、未处理的 Promise 拒绝和应用脚本资源加载失败；不发送错误文本、堆栈或 URL。脚本资源错误即使不冒泡也会被捕获；图片加载失败不触发页面回退。正常 pagehide / 卸载不报告页面错误；导航由宿主的 load 与心跳检测处理。load 失败、已连接元素再次导航、React 渲染失败和无效的必需公开投影同样使尝试失效。

ready 后，宿主仅在页面可见时每 5 秒发送递增 ping，脚本在同一端口回复对应 pong。连续三个探测未回复后回退。隐藏标签页不累计失联时间；回来后重置探测并给予 8 秒宽限。它测量页面事件循环，不限制模型/RPC 耗时，也不能恢复整个浏览器渲染进程冻结。

失效先关闭端口和计时器，再回到阅读视图。宿主弹出带页面名称的提示，权限仍可在页面菜单撤销；迟到的 ready、HEAD 或 RPC 结果不能复活旧尝试。重试由玩家再次选择该页面完成：宿主重新核对当前内容授权后创建新 frame。普通行动或 runtime 被拒不是页面故障；不要自动重放修改请求。已获服务端接纳的工作可以正常结算，旧页面不再收到回复。

### 页面请求与安全结果

仍使用一个 MessagePort 和 `window.covel.invoke(method, params)`。参数 schema 严格拒绝未声明字段；页面不能指定 actor、source、会话/回合引用、插件身份、HTTP 路径、令牌、proposal 或模型/供应商覆盖。

<!-- prettier-ignore -->
| 方法 | 参数与行为 |
| --- | --- |
| `submitAction` | `{kind,text?,fields?,seatId?}`；走普通输入准入、座位切换等待、workspace 和 SSE。服务端推导 actor 与 `source: player`。斜杠文本仍作为玩家行动；不走输入框的 command RPC 快捷方式。普通执行忙碌时拒绝，自动推进时走已有的中断并提交；必答交互或 setup 门禁时不可用 |
| `submitInteraction` | `{handle,values}`；宿主解析当前句柄和内部引用，调用正常交互提交，在同一流保存回答并开始后续回合。字段拒绝保留可编辑状态；重复或过期句柄不可提交，不使用本地 `submitBlock` 代替持久化 |
| `invokeRuntime` | `{runtimeId,payload?}`；仅限当前启用、所属插件的手动 runtime，不允许 subagent-only。使用正常 RPC 审批、workspace、提案校验、hook 和提交，不开放 action/command/event RPC |
| `abortExecution` | `{}`；停止当前租约会话的执行，执行中仍可调用；不撤销已提交回合。宿主 Stop 不依赖此授权 |
| `openPanel` | `{panelId}`；仅打开当前声明的所属插件面板，不授予额外数据或写入权限 |

成功结果只有 `{status,code?,issues?}`。`status` 为 `accepted`、`committed`、`rejected` 或 `unavailable`。`accepted` 表示正常通道已接纳，后台作业也是接纳；不表示存档已经改变。同步 runtime 的正常响应确认提交且目标成功时才返回 `committed`。`code` 为固定枚举 `invalid-request`、`permission-denied`、`busy`、`stale`、`already-answered`、`field-invalid`、`runtime-refused`、`failed`；字段问题为 `{field?,code:"invalid"}`，最多 32 项。不返回原始 RPC、输出/effects、提案、作业 ID、审批内容、路径或错误文本。当前接口不提供 `setUiState`；页面可用内存保留自己的草稿，离开页面后销毁。

每条连接最多 8 个进行中的调用，序列化请求最多 128 KiB。已见请求 ID 不可重复执行；连接最多记住 4096 个 ID，用完后拒绝新请求直到显式重建 frame，不淘汰旧 ID。关闭时拒绝可送达的页面 promise，丢弃迟到回复；页面超时不自动重发修改。这不是跨重载的 exactly-once 保证。

会话导航、插件停用、内容替换、撤权、返回或卸载都会使当前租约失效。宿主在异步等待后及审批重试前再次核对归属。修改请求和审批授权在读取凭据后、发送 HTTP 前再次检查租约，读取期间撤权或离开便不再发送；过期审批仍可拒绝以清理请求。正常输入也会在等待座位切换、自动推进停止和 workspace 后核对调用方；已经发出的操作可以正常结算，但不回复已关闭的页面。

没有媒体字节/blob 通道。视图采用上述失效恢复规则；普通非会话面板保持独立的数据和动作契约。

## 组件 Catalog

组件目录在单独的一页：[ui-components.md](./ui-components.md)。目前有 50 个组件，以 `apps/web/src/lib/catalog.tsx` 导出的 `covelRegistry` 为准。

## 数据流

### 右侧面板数据流

```
插件 local tool / builtin tool / function handler 提出 plugin_data 写入
  → proposal 校验与执行提交
  → store 写入
  → eventBus 发射 plugin-data.changed
  → SSE 推送到前端
  → pluginData store 更新
  → json-render Renderer 自动重渲染
```

### 消息区数据流

```
Turn 执行 → 各 Runtime 按 stage 屏障 + stage 内 DAG 运行
  → SSE 事件流:
    narrative.completed → 完整叙事消息
    interaction.requested → 交互 block（表单/选择）
    execution.started/completed → 执行步骤状态
    plugin-data.changed → 插件数据更新
  → chat-messages 渲染 turn messages
  → 同组件 `plugin_message` 分支渲染 `ui.message`
```

## 扩展指南（第三方插件）

下面三件事都不需要改框架代码。

添加一个右侧面板：

1. 在 `PLUGIN.md` 的 `contributes.ui.right` 里加上 `./ui/my-panel.json`。
2. 创建 `ui/my-panel.json`，用 catalog 里的组件写 json-render spec。
3. 在 local tool、builtin tool 或 function handler 里写入 `plugin_data`。
4. 框架自动发现面板，生成页签；之后插件数据一变，面板跟着更新。

添加一个插件消息面：

1. 在 `PLUGIN.md` 的 `contributes.ui.message` 里加上 `./ui/my-block.json`。
2. 创建 `ui/my-block.json`。
3. 在 runtime 或 tool 里写入 `plugin_data[pluginId][message]`。
4. `chat-messages.tsx` 的 `plugin_message` 分支自动发现 spec 并渲染。

添加一个绑定到回合的交互块：

1. 函数返回 `effects.interactions`，或工具返回待提交的 `interaction.request` proposal。agent 通过 `create-form`、`create-choices` 等工具提出交互。
2. 内核校验并提交交互；仅在业务 `output` 中写一个同名字段不会生效。
3. `chat-messages.tsx` 经 `messageToSpec()` 渲染表单、选择或确认界面。

### Gameplay completion and reading order

**阅读顺序。**

- 同一回合里，故事消息排在插件消息面之前。即使完整消息送达或恢复数据时插件消息面先到，也是这样。
- 消息顺序按回合归属来定，不按客户端的时间戳。

**失败要看得见。**

- 任务小标签收起之后，执行失败仍然可见，并带着受影响的 runtime 和它原有的重试操作。
- 只完成了一部分的回合，不能显示成干净地完成了。

**发送。**

- 输入框可以只提交排队的选择，不必再打字。
- 主发送按钮和选择栏都会把排队的动作和已输入的文字合在一起发送。
- 交互 RPC 被拒绝时，表单保持可编辑。它绝不会退回去把表单字段当成一条没有校验过的故事消息发出去。

**其他。**

- 面板尺寸变化的回调使用传入的尺寸，不在面板注册变化期间去主动查询约束。
- 明暗两种模式下的正文排版都使用当前主题的 token。

## 插件自带组件与舞台挂载

catalog 里的组件不够用时，插件可以带一份自己的 HTML。JSON spec 里用 `webview` 代替 `view`，两者只能写一个：

```json
{ "webview": { "entry": "./widget.html", "height": 280 } }
```

- **组件能做什么。** 它通过消息桥拿到当前的风格方案（`theme` 和 `--covel-*` CSS 变量），并且可以调用 `emitEvent`、`draftMessage` 等动作。
- **放大。** 右侧面板里的每个插件面板都可以“放大”到一个大对话框里显示。
- **显示在舞台上。** `ui.right` 的 spec 可以声明 `surfaces: ["panel", "stage"]`。不写时只显示在右侧面板。
- **玩家确认与加载失败。** 舞台插件面板的 `sendMessage` 只把文字填进输入框，由玩家编辑后发送。舞台复用会话已加载的面板定义；加载失败时显示提示和“重试”，不阻止玩家继续输入。
- **隔离方式。** 单文件 HTML 放在两层 opaque-origin 的 sandbox iframe 里；视图也可选择[多文件页面](#多文件页面)：
  - 外层是 Web 构建里的静态文档 `/plugin-frame.html`。它按 URL 加载，所以带自己的 CSP，不继承主页面的策略（主页面不允许内联脚本）。它的 CSP 禁止插件文档自己导航到网络地址，端口只转交一次。
  - 内层是插件的 HTML。它保留内联脚本和 `window.covel` 数据 / 动作桥。组件代码和业务状态的结构归插件自己。

两层的策略和桥接的校验见 [security.md](../internals/security.md#plugin-html)。完整协议、资源限制和示例见[插件扩展契约](./plugin-extensions.md#自定义组件与挂载)。

## Kernel UI slots

内核 UI 槽位是界面上几个固定的位置，例如舞台背景、在场角色、状态摘要。插件不直接画这些位置，而是提供一份数据，由框架来画。

**怎样提供。** 插件在 `contributes.extensions` 里为 `ui.slot@1` 声明提供者，并在服务端 `entry` 里注册处理函数。`slot` 选择要填的槽位：

- `stage.backdrop@1`
- `stage.cast@1`
- `stage.choices@1`
- `character.visual@1`
- `session.summary@1`
- `stage.music@1`

**多个提供者怎样合在一起。**

- 提供者先按声明的顺序，再按插件 ID / 提供者 ID 的顺序依次运行。
- 处理函数收到 `{ slot, previous, events }`，还能用自己范围内的 `ctx.pluginData` 和内核的 `ctx.world` 视图。
- 宿主用槽位的模型校验每个提供者的输出。
- 失败的提供者被跳过。它不能替换掉前面那个有效的值。

**什么时候重新计算。**

- `watch` 列出提供者自己的 namespace。这些 namespace 有提交时，投影失效并重新计算，带 50 ms 的防抖。
- `preview` 列出经过校验的领域事件主题。提供者可以在提交之前，先根据这些事件给出预览。
- 预览是临时的，只属于当前回合。回合完成、失败或取消时丢弃。它永远不会替换已提交的缓存。
- 终止事件之后才到的结果会被丢弃。

**角色图像。**

- 角色图像的提供者返回 `{ characters: CharacterVisualModel[] }`，其中包括角色创建之前就导入的美术。
- 提供者负责把 ID 规范化。宿主为每个 `characterId` 发出一份带键的 `character.visual@1` 快照。
- 前端按完全相同的键来取，不去猜插件 namespace 或 ID 的后缀。
- 舞台、头像、立绘画廊和在场角色列表都读这些槽位。

### 舞台槽位值

以下是四个舞台槽位的返回值，定义在 `packages/shared/src/extension-points/ui-slot.ts`。每个提供者返回自己声明的 `slot` 对应的对象，不把四个对象打包在一起。没有改动时返回 `previous`，清空槽位时返回 `null`。

四个槽位对象，以及下列演员、`visual` 和选项对象，只接受列出的字段。输出不合法时跳过该提供者，保留前一个有效值，不会因此拒绝整个会话。`I18nText` 是字符串或 locale 到字符串的映射；`MediaRef` 是[媒体库](./media-store.md)返回的引用，不是路径或裸 URL。

#### `stage.backdrop@1`

所有字段都可省略，`{}` 也是合法值。

| 字段      | 类型                 | 必填 | 含义                                                                    |
| --------- | -------------------- | ---- | ----------------------------------------------------------------------- |
| `sceneId` | string               | 否   | 场景标识                                                                |
| `name`    | string               | 否   | HUD 显示的场景名                                                        |
| `ref`     | MediaRef             | 否   | 当前背景图；缺省时使用[背景回退链](#背景回退链resolvebackdrop)          |
| `variant` | `"day"` 或 `"night"` | 否   | 昼夜标记。HUD 只有 `night` 显示月亮，其余情况显示太阳；不能写其他枚举值 |
| `label`   | I18nText             | 否   | HUD 的补充状态文字，不影响背景回退                                      |
| `preload` | MediaRef[]           | 否   | 提前加载的图片列表；schema 没有条数上限，客户端跳过非 `image/*` 引用    |

#### `stage.cast@1`

值是 `{ actors, retainWhenEmpty, exitTransition? }`，前两项必须写。

内置场景舞台在实际换地点时，先清空已有的方向演员记录，再应用本轮新指令；预览与提交使用相同场景身份和顺序。已有方向状态而没有新登场指令时，返回空演员与 `retainWhenEmpty: false`，防止旧场景立绘残留。没有方向状态时继续使用原来的 cast 提供者。

<!-- prettier-ignore -->
| 字段              | 类型                       | 必填 | 含义                                                                                              |
| ----------------- | -------------------------- | ---- | ------------------------------------------------------------------------------------------------- |
| `actors`          | 下表对象的数组，最多 64 项 | 是   | 当前舞台上的演员，空数组合法                                                                      |
| `retainWhenEmpty` | boolean                    | 是   | `actors` 为空时，`true` 保留上一组立绘并取消高亮；`false` 在退场结束后清空立绘。schema 没有默认值 |
| `exitTransition` | `"none"` / `"fade"` | 否 | 从前后名单推断离场的策略；省略或 `"none"` 立即切换，`"fade"` 由宿主短暂淡出 |

演员从权威名单移除时，槽位立即更新。名单的 `exitTransition` 省略或为 `"none"` 时立即移除画面；只有 `"fade"` 才让客户端保留此前实际显示的图片、名字、变体 framing 和旧位置，播放一次 300ms 淡出；旧登场 `transition` 不作为退场指令。已加载的图片在退场结束前持续显示，不会因开始退场而重新加载或闪成占位图。最多四名当前演员与四张退场图片同时显示；退场图片不占当前演员名额，也不参与新布局，位于当前演员下方、取消高亮、对辅助技术隐藏且不可交互。快速替换超过上限时先移除最早的退场图片。

名单策略只控制推断的离场，不影响已送达的显式退场；关闭策略只清理推断的退场。内置场景舞台的 cast 和 direction 提供方都显式返回 `exitTransition: "fade"`，不需要存储迁移；其他提供方省略该字段时从原有自动淡出改为立即切换。它与只读 [EntryList](./ui-components.md#data) 共用宿主的键控生命周期；不会开放自定义 CSS、时长、脚本或回调。

已送达的 `exiting: true` 使用指定的 `transition`，省略时才用 `fade`。fade 为 300ms、左右滑出为 320ms、dissolve 为 360ms；`none` 与减少动态效果设置立即移除。提交后名单不再包含该角色时，正在进行的显式退场继续到结束，不重播或改为淡出。匹配的外层动画完成时清理，漏掉动画事件也会在 500ms 内清理；重新登场会取消旧退场。未送达的指令不能从名单差异中还原。

保留要求角色键唯一且非空；空白或重复键在该次更新立即切换，不猜身份。重排不触发退场，重复快照不延长清理期限。

只有仍存在的有效槽位给出 `actors: []` 与 `retainWhenEmpty: true` 时，才保留上一组当前演员并取消高亮；显式退场不会变成这组保留演员。`false` 的空名单按名单策略退场一次或立即切换，之后保持空白。槽位缺失或无效、投影恢复时清空、会话切换或组件卸载会立即丢弃所有本地记忆；重新挂载只显示当前名单。退场图片不进入 snapshot、UI slot、会话桥或模型上下文，也不延迟回合或提交写入。

每位演员：

| 字段          | 类型                                                                          | 必填 | 含义                                         |
| ------------- | ----------------------------------------------------------------------------- | ---- | -------------------------------------------- |
| `characterId` | 非空 string                                                                   | 是   | 角色 ID，用同一个 ID 查 `character.visual@1` |
| `displayName` | 非空 string                                                                   | 是   | 显示名                                       |
| `type`        | string                                                                        | 否   | 角色类型                                     |
| `description` | string                                                                        | 否   | 角色说明                                     |
| `active`      | boolean                                                                       | 否   | 是否高亮；全部省略时高亮第一位未退场演员     |
| `exiting`     | boolean                                                                       | 否   | 是否处于退场状态                             |
| `visual`      | `{ variantId?: string, outfit?: string, expression?: string, pose?: string }` | 否   | 请求的立绘变体；四个字段都可省略             |
| `position`    | `left` / `center-left` / `center` / `center-right` / `right`                  | 否   | 请求的站位                                   |
| `transition`  | `none` / `fade` / `slide-left` / `slide-right` / `dissolve`                   | 否   | 立绘过渡方式；省略时客户端用 `fade`          |

<a id="stagedialogue1"></a>

逐段署名随故事消息的 `segments` 保存，不再使用 `stage.dialogue@1` 槽位。写法见[故事输出](./plugins.md#故事输出)。

#### `stage.choices@1`

| 字段       | 类型                       | 必填 | 含义                                                  |
| ---------- | -------------------------- | ---- | ----------------------------------------------------- |
| `turnId`   | string                     | 否   | 有值时选项只用于匹配的 story 回合；省略时不按回合限制 |
| `scene`    | I18nText                   | 否   | 决策面板的场景文字                                    |
| `recap`    | I18nText                   | 否   | “当前信息”回顾；省略或为空时不显示                    |
| `decision` | I18nText                   | 否   | 当前要决定的问题                                      |
| `choices`  | 下表对象的数组，最多 64 项 | 是   | 选项，空数组合法                                      |

每个选项：

| 字段    | 类型        | 必填 | 含义                                                       |
| ------- | ----------- | ---- | ---------------------------------------------------------- |
| `id`    | 非空 string | 是   | 选项标识                                                   |
| `text`  | string      | 是   | 显示并用于玩家消息的文字；客户端去掉首尾空白，跳过空白选项 |
| `label` | I18nText    | 否   | 补充说明，不替换 `text`                                    |

回合匹配、决策问题的缺省行为与自由输入见[舞台模式](#舞台模式stage-view)。

### Stage music

`stage.music@1` 保存的是“会话背后现在应该放什么音乐”：

```ts
{ trackId?, title?, ref?, loop?, volume?, fadeMs? }
```

它是状态，不是命令。

- 客户端播放 `ref`（一个 `audio/*` 媒体引用）。
- `trackId` 变了，就用交叉淡化换曲。
- 值里没有 `ref` 时保持安静。
- 所以刷新页面、恢复会话或分叉之后，听到的是同一段音乐。提供者再次给出同一首曲子时，也不会从头重放。

细节：

- `loop` 默认是 true。`volume`（0–1）是作者给这首曲子定的音量；玩家自己的音量和静音开关在它之上再起作用。
- 没有话要说的提供者返回 `previous`。这样几个插件可以按声明顺序共用这个槽位：一个播放世界自带的曲目，另一个在世界没有曲目的地方补一首生成的。
- 播放由客户端负责。页面上有别的声音在播（例如一句旁白）时，它把音乐压低；页面隐藏时暂停；浏览器不允许自动出声时，等到第一次点击或按键再开始。
- 玩家的开关在会话头部和“设置 → 常用 → 偏好”里（`audio.musicEnabled`、`audio.musicVolume`）。

内置的 `soundtrack` 插件用世界自带的曲目提供这个槽位。它记录情绪（`music.cue`）和场景（`scene.set`），在槽位被投影时选出曲目。见 [world-data.md](./world-data.md#background-music)。

### Session summary

`session.summary@1` 放的是插件希望玩家“一眼就看到”的东西：当前目标、时间、身上带着什么。

客户端把它显示在当前布局放状态的地方：带文字的面板页签下方，或者场景 HUD 上。所以插件只声明一次，不需要知道布局是什么。

**值的形状。** `{ entries: SessionSummaryEntry[] }`，最多 16 条。每条有 `id`、`label`（`I18nText`）和一个 `kind`：

| `kind`  | 字段                                  | 画成什么                                        |
| ------- | ------------------------------------- | ----------------------------------------------- |
| `text`  | `value` (`I18nText`), `tone?`         | 标签和一行文字                                  |
| `meter` | `value`, `max`, `min?` (0), `tone?`   | 标签、量表和 `value / max`                      |
| `list`  | `items` (`I18nText[]`, ≤24), `total?` | 标签和一排小标签；`total` 更大时在末尾显示 `+N` |

`tone` 是 `info`、`success`、`warning` 或 `danger`。

**写法上的规则。**

- 提供者是一条链：每个提供者返回前面已有的条目，再加上自己的。`@covel/plugin-handlers-utils` 的 `appendSummaryEntries(previous, entries)` 做的就是这件事。
- 条目 ID 加上插件自己的名字作前缀，例如 `inventory.items`。后面出现的同 `id` 条目会替换前面的。
- 保持简短：每个插件一到三条。细节留给插件自己的面板。

```yaml
contributes:
  extensions:
    - point: ui.slot@1
      id: summary
      slot: session.summary@1
      order: 20 # lower runs first and shows first
      watch:
        - quests # own namespaces whose commits refresh the summary
```

```js
import { appendSummaryEntries, labelText } from "@covel/plugin-handlers-utils";

export default function (covel) {
  covel.provideExtension("ui.slot@1", "summary", {
    async handler({ previous }, ctx) {
      const quests = await ctx.pluginData.list("quests");
      return appendSummaryEntries(previous, [
        {
          id: "quest.current",
          kind: "text",
          // English here; `locales/<locale>.yaml` translates it under `messages`.
          label: labelText(ctx, "Objective"),
          value: quests[0]?.value?.name ?? "",
        },
      ]);
    },
  });
}
```

内置的 `world-time`（当前时间）、`core-quest`（下一个未完成的目标和进度）和 `inventory`（随身物品）都是这样提供条目的。

**数据归属的几条规则。**

- 面板的数据绑定和 action 的 `pluginId` 字段只能指向面板所属的插件。加载器拒绝指向别的插件、或者动态算出来的目标。
- 插件之间要共享数据，用内核槽位或 World Model。
- 一个组件在自己的 namespace 还没有记录时就要读内核数据，可以用 `dataSource.source` 绑定会话来源。若组件自行读会话上下文，必须设置 `alwaysRender: true`。
- 历史消息里的面板按保存下来的 `stateOverride` 渲染。它不订阅实时的 namespace、任务或整个会话上下文。折叠起来的历史卡片不挂载。
- 实时的插件 namespace 在前端只有一个权威来源：外部的 plugin-data store。会话 reducer 只保留构建历史消息卡片快照所需的 `message` namespace，以及派生出来的持久任务执行步骤。无关 namespace 的更新不会替换会话上下文的值。

### 挂起恢复面板

agent runtime 调用 `suspend` 之后，会话工具条左侧出现状态标记“等你回答 N”。点它打开“等你回答”对话框（`suspensions-panel.tsx`）。

每张卡片以 `reason` 为标题，并按 `resumeSchema` 选择作答的控件（`suspension-input.ts`）：

| `resumeSchema`                         | 控件                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------ |
| `boolean`                              | 是 / 否按钮                                                              |
| `enum`，或 `oneOf` 里的 `const`        | 选项按钮                                                                 |
| `string`                               | 文本框                                                                   |
| `suspend.fields` 编译的对象 schema     | 按属性的 `title` 显示控件标签，答案以字段名为键                          |
| 维度值编辑器能覆盖的对象 / 数字 schema | 表单（复用 `DimensionValueEditor`）                                      |
| 没有 schema，或没有控件能覆盖          | 开发者模式下“高级”折叠区里的原始 JSON 文本框；否则只显示一行说明，可放弃 |

### 加载更早消息与执行状态

- 向上滚动加载更早的一页失败时，消息区顶部显示翻译后的失败提示和“重试”按钮。成功后提示消失。
- 执行时间线遇到客户端不认识的 runtime 状态时，显示中性的“未知状态”标签，并在控制台记录一次。它不会被画成“已完成”。

## 手选演员与编排位置

回合策略声明“选择演员”行动，通过普通与舞台输入框的通用行动目录呈现。fields 是严格的平面对象，只有必需的 actors 多行字符串，不使用数组字段。只允许玩家和主持人；旁观者保留推进。框架不识别任何内置行动 wire ID。“加载的插件”中的编排面板集中管理策略提供方与三种名额，策略算法的字段由提供方自己的设置界面显示。单一提供方自动解析、多提供方选择及清除失效选择的界面规则见[会话里的编排设置](../builtin/features.md#会话里的编排设置)。

## 呈现数据与位置降级

界面槽位消费已提交的呈现自有状态。没有公开故事、素材、额度或生成失败时，故事与输入框继续工作；只少对应展示。呈现不能直接返回 UI proposal，也不增加组件或提供方选择控件。见[呈现 runtime](./plugins.md#presentation-runtimes)。

## 独立的主题位置

`contributes.ui.theme` 使用独立的严格主题 schema，不执行 view/webview，不读取会话或申请 bridge。位图根没有 HTML 入口，和页面资源清单分开；坏主题仅报告该项，合法面板和主题继续发现。玩家在“会话主题”明确选择后才挂载；正文文字和独立装饰平面可用受限配色，宿主栏、设置、审批、输入和恢复控件始终在这些节点之外。插件视图与主题分别选择；选择主题不改变内容授权或写入协议。已有沙箱快照只接收该会话的安全配色/身份及宿主字体、圆角，不接收 CSS、资源列表或设置条目。详见[插件主题](./theme-packages.md#插件提供的受限主题)。

## 实例级 UI 槽位与会话微槽

除了会话右侧面板与全宽视图之外，Platform v2 在 `contributes.ui` 增加两类严格 JSON-Render 挂载位置：

- **实例级槽位**（仅限 `scope: instance` 或 `scope: both` 的包）：`settingsSection`（按 `sectionGroup` 嵌入设置页各分组，只读/公开实例数据与按钮动作，禁用 webview 与密钥绑定）、`appPage`（设置页独立应用页面）和 `topbarStatus`（顶栏状态徽标）。
- **会话微槽与弹窗**：`composerAction`（输入框工具条动作）、`messageAction`（消息操作条）、`messageBelow`（消息下方附注区）以及 `window`（按命名声明的弹层视图），通过声明式 `action`、`command`、`openFlow` 或 `openWindow` 与宿主动作衔接。

## 声明式配置流（Config Flows）

需要外部账号授权、设备码轮询或导入配置的插件（如 `provider.source@1` 供应商源、外部服务同步等）在 `contributes.flows` 声明 Flow ID 并通过 `covel.registerConfigFlow` 注册步骤机。支持的步骤类型（`CONFIG_FLOW_STEP_KINDS`）为 `form`、`browser`（结合本地回环回调 `loopbackCallback`）、`device`、`import`、`confirm`、`done` 与 `error`。设置面板等宿主位置通过前端事件入口 `openPluginConfigFlow` 唤起通用向导对话框，并在流程结束后触发实例状态与供应商摘要刷新；密钥仍只保存在宿主端[秘钥库](./glossary.md#secret-vault)，不传给浏览器。

`composerAction` 可以用 `openFlow` 指向同包的配置流，并用 `params` 提供初始值。关闭尚未启动完成的向导时，宿主收到启动响应后会取消该次运行。
