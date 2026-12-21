# 世界数据

这一页说明 World Content v2（`schemaVersion: 2`）世界包的结构、数据契约、可见性隔离、不可变修订与会话绑定机制。写世界的人查文件和校验报错时看这一页；给世界提供数据契约的插件作者同时参阅[插件字段](./plugins.md)。

第一次做世界请先跟着[第一个世界](../worlds/first-world.md)走一遍。想给世界预置任务、物品和好感，看[预置开局内容](../recipes/starting-content.md)；想做开局配点，看[开局配点和掷骰判定](../recipes/point-buy.md)。

<a id="data-receivers"></a>

## 从实际内容选择接收插件

世界只在 `plugins` 里选择玩法。宿主先读取世界修订里的记录与声明，再从实际存在的内容推导数据接收需求；这一步不导入插件代码、不执行脚本、不读取图片字节，也不授予权限。

能力需求与数据需求分开：

- `contract:` 玩法引用和维度内容（`world.dimensions@1`）使用 `requiredContracts`。
- 其他契约记录使用 `requiredDataContracts`，只由声明了 `contributes.data.<namespace>.accepts` 的插件满足。发布 schema、输出或服务契约不能代替接收声明。

选择规则：

- 已经选中的合格接收插件优先；玩家明确选中多个时仍向它们分发。
- 尚未选中时，只有唯一合格接收者会自动加入；多个接收者由玩家决定。
- 玩法包或玩家设为 `selectionPolicy: "explicit-only"`（例如内置的 `narrative-only` 纯故事包）时，宿主跳过世界推荐、数据推导和全局默认项，只保留显式请求及其必需依赖。
- 在常规 `standard` 策略下，自动推导数据接收者会检查完整传递依赖闭包：接收者不会因此把呈现 runtime、冲突叙事插件，或在没有选定 setup 流程时把 `setup` 步骤拉进来。
- 缺失、歧义、停用或待批准的接收者不会阻止开局或叙事，只产生非致命提示（`worldDataNotices` / `dataNotices`）；公开来源可带 `publicLabel`，隐藏来源只用通用措辞。

<a id="声明式数据接收方"></a>

## 声明式数据接收方

活动的[声明式插件](./plugin-installation.md#声明式插件)可以通过 `contributes.data.<namespace>` 接收契约匹配的世界数据，无须代码授权。数据归接收包所有，其 `schema`、键与 `ops` 约束对 runtime 写入和会话绑定同样有效。

`contributes.worldProjections`、`authoring.source` 和 `authoring.characterField` 已移除。需要转换数据的逻辑不再在导入期运行插件代码。

<a id="world-package"></a>

## 世界包结构

**最小世界包**只需两个文件：

- `world.yaml`：清单。必填字段为 `name`、`summary`、`defaultLocale`（`schemaVersion` 可省略，默认为 `2`）。
- `WORLD.md`：玩家可见的世界观正文。

世界的 ID 默认是目录名；需要不同 ID 时在 `world.yaml` 里写 `id`（小写字母、数字和 `-`，以字母开头）。

**完整的 v2 布局：**

```text
worlds/my-world/
├── world.yaml                 # 清单（不再有 worldData descriptor 路径）
├── WORLD.md                   # 公开世界观正文（玩家与模型都可见）
├── narrator.md                # 可选：仅叙事者可见的正文（绝不发给 Web 或公开视图）
├── content/*.yaml             # 公开类型化记录（.yaml / .yml / .json，作者自由拆文件）
├── hidden/*.yaml              # 隐藏类型化记录（物理隔离，仅授权隐藏接收者可读）
├── assets/                    # 统一宿主托管媒体（图片、音频）
│   ├── manifest.yaml          # 可选：素材清单（id、path、kind、category、mime、size、sha256）
│   ├── gallery/
│   ├── portraits/
│   ├── scenes/
│   └── music/
└── locales/<locale>/          # 可选：稀疏白名单文本覆盖，镜像根目录结构
    ├── world.yaml
    ├── WORLD.md
    ├── narrator.md
    ├── content/*.yaml
    └── hidden/*.yaml
```

`world.yaml` 示例：

```yaml
# yaml-language-server: $schema=../../packages/shared/schemas/world-manifest.schema.json
schemaVersion: 2
name: 我的世界
summary: 一个示例世界。
defaultLocale: zh-CN
plugins:
  - pack:traditional-story
  - plugin:affinity
defaultViewMode: stage
```

字段表见生成的 [World manifest 字段表](./schema/world-manifest.md) 和 [World dimensions 字段表](./schema/world-dimensions.md)。旧的 `data/world.data.yaml` descriptor 已退役。

### 记录信封与标识

`content/` 和 `hidden/` 下的每个文件存放一个记录列表（或单条记录对象）。每条记录使用统一信封：

```yaml
- contract: world.characters@1
  key: npc-dara-quinn
  order: 0
  value:
    id: npc-dara-quinn
    name: Dara Quinn
    type: npc
    description: 四号线列车司机。
```

- **逻辑身份**是 `(worldId, contract@major, key)`。`sourcePath` 只用于作者校验报错，不参与身份。
- `key` 是权威标识，匹配 `^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$`，不能是 `__proto__`、`prototype`、`constructor`。如果 `value.id` 存在，必须与 `key` 一致。
- `order` 可选，表示作者期望的排序顺序（有限数值）。
- `visibility`（`public` / `hidden`）由所在目录（`content/` vs `hidden/`）决定，显式写入 `world_revisions`，不受已安装插件或语言覆盖影响。
- 同一 `(contract, key)` 重复，或在 `content/` 与 `hidden/` 之间发生跨区碰撞，发布阶段直接拒绝（4xx，零写入）。

**五个内核契约：**

| 契约                 | 作用域     | 用途                                               |
| -------------------- | ---------- | -------------------------------------------------- |
| `world.dimensions@1` | `public`   | 动态世界维度定义、初值、更新规则、`x-format` 与迁移 |
| `world.characters@1` | `public`   | 领域角色记录（不含扮演说明秘密）                   |
| `world.lorebook@1`   | `public`   | 按关键词或常驻注入的世界资料库条目                 |
| `world.conditions@1` | `public` / `hidden` | 命名的可复用条件，供同域 `conditionRef` 引用 |
| `world.assets@1`     | `public`   | 宿主托管的 `assets/` 素材清单条目                  |

<a id="隐藏数据visibility-hidden"></a>

### 四个可见性域与隔离

World Content v2 在数据结构、接口和提示词组装上严格区分四个域：

| 域             | 来源                               | 谁能读取                                                                 |
| -------------- | ---------------------------------- | ------------------------------------------------------------------------ |
| 公开域         | `world.yaml`、`WORLD.md`、`content/`、`assets/` | `GET /api/worlds/:id`、`GET /api/sessions/:id/view`、`WorldModelView.worldRecord`、`SessionContextSnapshot.world.extra`（白名单字段） |
| 叙事者正文域   | `narrator.md` 及对应语言覆盖       | 仅在服务端组装叙事者提示词时与 `binding.loreOverride ?? publicLore` 合成，绝不发送到 Web 端或公开视图 |
| 隐藏记录域     | `hidden/` 及对应语言覆盖           | 仅授权且已绑定 `(contract, visibility: "hidden")` 的活跃接收插件（通过自身 `_hidden.<namespace>` 视图读取），绝不广播给公开接收者，也不能写入角色或资料库 |
| 作者 raw 编辑域 | 完整 `WorldRevisionRecord`        | 仅需要 `world.write` 权限的 `GET /api/worlds/:id/content`（`Cache-Control: no-store`） |

公开记录与隐藏记录不得跨域引用；`world.conditions@1` 的 `conditionRef` 必须严格同域（公开仅可引用公开，隐藏仅可引用隐藏）。`@covel/create` 的公开生成步骤会排除隐藏记录与 `narrator.md`。玩家导向的导出与归档会剔除 `hiddenContent` 和 `narratorContent`；只有授权的私人工作区检查点（`BROWSER_CHECKPOINT_SCHEMA_VERSION = 4`）会保留继续游玩所需的绑定修订。

<a id="只给叙事者的正文narrator-only"></a>

### 只给叙事者的正文（`narrator.md`）

v2 不再支持在 `WORLD.md` 里写内联 `<!-- narrator-only -->` 注释块。暗线、谜底、主持指引和节奏控制全部放在独立的 `narrator.md`（及对应语言文件 `locales/<locale>/narrator.md`）里：

- `WORLD.md` 只放玩家可以阅读的世界观正文。
- `narrator.md` 存入 `world_revisions.narrator_content`，由服务端只在构建叙事模型提示词时合并，不会发往前端页面或公开 API。
- 通过 `POST /api/worlds` 或 `PATCH /api/worlds/:id` 提交的公开 `lore` 如果包含内联 `<!-- narrator-only -->` 标记，服务端返回 422。
- 正文估算长度上限为约 8,000 token（中日韩一字约一个，其他字符约四个一个）；超出时 `pnpm validate:world` 报告 `prompt-size` 警告。

### 动态世界维度（dimensions）

<a id="动态世界维度dimensions"></a>

维度是世界里会被记录、可能会变的状态，例如水位线、电池电量、声望或探索进度。声明放在 `content/dimensions.yaml` 的 `world.dimensions@1` 记录里；**当前值**属于各局会话，不会回写世界修订。

<a id="声明格式"></a>

#### 声明格式

```yaml
# worlds/last-train/content/dimensions.yaml（节选）
- contract: world.dimensions@1
  key: floodline
  order: 0
  value:
    name: Floodline
    description: Minutes until the water reaches the battery boxes under the car floor, and how deep it is now.
    schema:
      type: object
      properties:
        minutesRemaining:
          type: integer
          title: Minutes left
          minimum: 0
          maximum: 150
          x-derive:
            source: clock.elapsedSinceStart
            start: 150
            perUnit: -1
            min: 0
            max: 150
          x-format: countdown
        stage:
          type: string
          title: Water
          enum: [trackbed, ankle, knee, battery]
          x-enumLabels:
            trackbed: Over the track bed
            ankle: Ankle-deep
            knee: Knee-deep
            battery: At the battery boxes
          x-derive:
            source: clock.elapsedSinceStart
            start: 150
            perUnit: -1
            min: 0
            ranges:
              - { from: 91, value: trackbed }
              - { from: 41, value: ankle }
              - { from: 1, value: knee }
              - { value: battery }
          x-format: badge
        carEmpty:
          type: boolean
          title: Everyone off the train
          x-format: boolean-flag
      required: [minutesRemaining, stage, carEmpty]
      additionalProperties: false
    initialValue:
      minutesRemaining: 150
      stage: trackbed
      carEmpty: false
    updateRule: Set carEmpty to true only when the narrative shows every passenger has left the train. Never set it back to false.
```

#### 显示提示与确定性迁移

<a id="值校验与本地化"></a>

除了原有的 JSON Schema 子集关键字与 `x-i18n` / `x-enumLabels` / `x-derive` 外，v2 新增两项能力：

1. **`x-format` 显示提示**：可选值为 `percent`、`meter`、`badge`、`countdown`、`boolean-flag`，只影响面板渲染样式，不改变校验或存储值。
2. **`transitions` 确定性迁移**：在维度定义上声明最多 16 条有界 AST 规则（`id`、`description?`、`when?`、`set[]`），由 `world-init/dimension-clock` 与 `x-derive` 在一次原子 `dimension.update` 中结算：
   - 表达式支持字面量、`ref`（`dimension`、`self`、`prev`、`clock`）、`add` / `sub` / `mul` / `div` / `min` / `max` / `sum`、`clamp`、`round` / `floor` / `ceil` / `trunc`、`match`，以及带分数余数累积的 `applyRate`。
   - `applyRate` 把小数余数存入 `DimensionRecord.transitionState.remainders[key]`，确保任意拆分时间推进（例如 10+20 分钟或 7+23 分钟）结果一致，重试不重复扣减。
   - `when` 采用三值条件逻辑；引用的维度或字段缺失时整条迁移跳过（不写半截值）。跨维度依赖图必须无环，静态校验会拒绝环路。

全部字段见生成的 [World dimensions 字段表](./schema/world-dimensions.md)。维度运行期行为见[动态世界维度](./dynamic-dimensions.md)。

<a id="三种作者入口"></a>
<a id="两种作者入口"></a>
<a id="维度来源"></a>

#### 维度来源

文件包里的维度定义统一写成 `content/*.yaml` 中的 `world.dimensions@1` 记录；`world.yaml` 里没有 `dimensions` 字段。编辑或保存世界修订时，维度随 `publicContent` 一起发布为新的不可变修订 `R2`。

### 可复用条件与三值语义

世界可以在 `content/*.yaml` 中用 `world.conditions@1` 定义命名条件：

```yaml
# worlds/last-train/content/conditions.yaml
- contract: world.conditions@1
  key: walkers-not-walking
  value:
    description: Theo's group is no longer simply walking ahead.
    condition:
      dimension: walkers
      path: position
      notEquals: walking
```

在 `world.flow@1`、`story.events@1`、`quests@1` 等支持条件树的位置，直接写 `{ conditionRef: walkers-not-walking }` 即可复用。`conditionRef` 必须严格同域（公开记录仅可引用公开条件，隐藏记录仅可引用隐藏条件，双向均不允许跨域引用）。

SDK（`@covel/plugin-handlers-utils/conditions`）、`world-flow`、`story-events`、`core-quest` 与维度 `transitions` 共用三值逻辑（`"true" | "false" | "undecided"`）：

- 引用的维度、路径或字段不存在时，叶节点求值为 `"undecided"`（即使在 `not` 下，`not("undecided")` 仍为 `"undecided"`）。
- `all` 遇到 `"false"` 短路，`any` 遇到 `"true"` 短路。
- 条件编辑或翻译后的问题文本变化时，`conditionFingerprint` 会变化，用于分叉试跑时作废过期的判断缓存。
- 缺失维度或可选接收者只会退化为 `"undecided"` 并给出非致命警告，不会触发 HTTP 500。

### 统一素材与 `{ assetId }`

v2 退役了旧的三个媒体索引契约（`character.portrait-assets@1`、`stage.scene-assets@1`、`stage.music-assets@1`）。所有图片与音频统一存放在 `assets/` 下，由宿主扫描并记录到 `world.assets@1`（可选 `assets/manifest.yaml`）：

```yaml
# worlds/last-train/assets/manifest.yaml（节选）
assets:
  - id: portraits/dara-quinn.webp
    path: assets/portraits/dara-quinn.webp
    kind: image
    category: portrait
    mime: image/webp
    size: 336250
    sha256: 90767687f3a8e7b122f96baee6a0a971981471fd7c9eb0043e60c7c385f68ac6
    title: Dara Quinn
```

- 接收媒体引用的插件直接在自己的 `contributes.data.<namespace>` 上声明 `assets: { kinds, refPaths, maxBytes? }`。
- 业务记录不再手写 64 位 SHA-256 哈希，改为写逻辑引用 `{ assetId: "portraits/dara-quinn.webp" }`。
- 创建会话时，宿主仅物化并钉住（pin）当前活跃且已授权插件实际引用的素材（外加封面与画廊），失败时完整回滚临时引用。

<a id="language-files-namelocaleext"></a>
<a id="语言文件namelocaleext"></a>

### 语言覆盖与白名单（`locales/<locale>/`）

每个语言版本的稀疏覆盖放在 `locales/<locale>/` 下，镜像根目录文件结构（如 `locales/zh-CN/content/dimensions.yaml`、`locales/en-US/narrator.md`）：

- 覆盖文件必须使用完整的 BCP-47 locale 标签（例如 `en-US`、`zh-CN`），只写语言前缀（如 `en`）会被拒绝。
- **白名单保护**：每个接收插件在 `contributes.data.<namespace>.authoring.translatablePaths` 中显式列出允许翻译的路径（点号与 `[]` 模式）；`applyLocaleOverlay` 收到 `allowedPaths` 后采用默认拒绝策略，任何未列入白名单的路径（例如枚举值、稳定 ID、条件操作数）都会被拒绝并报告问题，避免翻译把 `walking` 改成 `back-on-train` 之类破坏逻辑的取值。
- 维度值里只有标了 `x-i18n: true` 的节点允许翻译。

<a id="按约定导入没有-descriptor"></a>
<a id="按约定导入"></a>

## 不可变修订、会话绑定与 Trial-R2 分叉

World Content v2 用不可变修订表和会话绑定取代了旧的 `world_data_import_ledger` 与逐行同步：

| 表                          | 作用域 | 用途                                                                                       |
| --------------------------- | ------ | ------------------------------------------------------------------------------------------ |
| `world_revisions`           | 全局   | 不可变内容寻址修订（`id`、`world_id`、`content_digest`、`manifest`、`public_content`、`narrator_content`、`hidden_content`） |
| `session_world_bindings`    | 会话   | 绑定 `(worldId, worldRevisionId = R, locale, receiverBindings, dimensionProviderPluginId, loreOverride)` |
| `session_seed_completions`  | 会话   | 一次性种子导入完成标记 `(sessionId, pluginId, contract, namespace, worldRevisionId)`       |

<a id="world-records-and-world-packages"></a>
<a id="世界记录和世界包"></a>
<a id="启动加载与收敛seed--reconcile"></a>

### 发布与读取模式

1. **发布（`world_revisions`）**：每次加载、导入或 `PATCH /api/worlds/:id` 都会验证记录身份、契约 schema、跨区碰撞、依赖环和白名单覆盖，计算包含全部域和语言覆盖的 `contentDigest`，写入不可变修订并更新 `worlds.current_revision_id`。删除仍被维度迁移、流程或事件引用的维度时，`PATCH` 会返回非阻塞的 `reverseReferenceWarnings`。
2. **`readonly` 模式**：静态定义（如 `world.flow@1`、`world.rules@1`、`story.events@1`、`character.blueprints@1`、`character.secrets@1`、`stage.scenes@1`、`stage.music-tracks@1`）不复制到 `plugin_data`，运行时通过绑定修订的只读视图直接从 `R` 读取，每次读取都会重新核对插件当前权限。
3. **`seed` 模式**：可变初始状态（如 `quests@1`、`items@1`、`affinity@1`、`character.portraits@1`、`world.dimensions@1`、`world.characters@1`、`world.lorebook@1`）在创建会话事务中一次性写入，并记入 `session_seed_completions`。后续编辑世界、重开插件或分叉都不会覆盖已认领的可变状态。

- **更新与重新发布**：修改或重新导入世界会写入新的不可变修订 `R2`，同时在 `world_revisions` 中保留仍被既有会话绑定的旧修订 `R`；底层 `store.deleteWorld` 与修订回收绝不会删除仍被 `session_world_bindings` 引用的修订。
- **玩家发起的删除世界操作**：`DELETE /api/worlds/:id` 以及浏览器本地存储的 `BrowserVault.deleteWorld` 会先级联删除该世界下的全部会话，再清理不再被引用的修订（与界面中「删除世界及其存档」的确认语义一致）。

<a id="preflight-与-sync"></a>

### 预检与 Trial-R2 分叉（取代同步）

旧的 `POST /api/worlds/:id/sync-data` 与 `POST /api/worlds/:id/sync-dimensions` 已退役。

- **预检**：`POST /api/worlds/:id/world-data/preflight` 传入会话 ID 或候选插件、排除项、`packId` 与 `locale`，返回 `{ imported, targets, planned, worldRevisionId, diagnostics }`，不写入任何数据。
- **修订试跑分叉（Trial-R2 Fork）**：作者在会话中途修改世界并发布新修订 `R2` 后，调用 `POST /api/sessions/:id/fork`：

```json
{
  "fromSnapshotId": "<snap-id>",
  "saveName": "Trial R2",
  "targetWorldRevisionId": "<rev-r2>",
  "dryRun": false
}
```

- `dryRun: true` 返回 `200` 及 `{ eligible, targetWorldRevisionId, issues }`，不创建新会话。
- 不兼容的结构或可见性变更（例如活跃 `stageId` 被删、接收者或可见性冲突）返回 `409` 及相同结构。
- 成功时返回 `201`，新会话绑定到 `R2`：
  - `readonly` 定义切换到 `R2`；
  - 复制 `session_seed_completions`，不重放种子；
  - 按 `stageId` 对齐 `world-flow` 进度；
  - 按 `conditionFingerprint` 作废变化的 `story-events` 判断与待选缓存（`_hidden.judgments`、`_hidden.armed`、`_hidden.pending_options`），保留已揭示事件与已领取奖励；
  - 父会话继续留在原修订 `R` 上不受影响。

<a id="target-uri"></a>

## 契约解析与目标

在 v2 中，作者不再编写 `to: world:metadata.*` 或 `to: contract:*+lorebook` 这类 descriptor URI，而是直接在记录信封里填写 `contract`。宿主根据活跃插件的 `contributes.data.<namespace>` 自动路由：

- `accepts` 决定接收哪些契约；
- `visibility`（`public` / `hidden`）决定可访问的目录域；
- `readMode`（`readonly` / `seed`）决定绑定读取还是单次写入；
- `lorebook: true`（仅 `visibility: "public"`）把该契约记录同时投影进会话资料库。

<a id="开局后加入的接收插件"></a>

### 开局后加入的接收插件

启用一个尚未在此会话接收过世界数据的插件时（`PUT /api/sessions/:id/plugins/:pluginId`），宿主只针对新绑定执行一次绑定检查：`readonly` 契约直接通过 `R` 生效；`seed` 契约若尚未写入 `session_seed_completions`，补写一次并记录完成标记。已有的 `session_seed_completions` 不会被覆盖，关掉再打开也不会重置玩家进度。

<a id="worldir-与插件投影"></a>

## WorldIR（仅游玩期抽取）

导入期的 `contributes.worldProjections` 已移除。`world-ir` 现在仅用于游玩期的回合后事实抽取：它读取 `narrative-engine@2` 输出并发布 `world-ir@2`，供 `codex`、`core-quest`、`affinity`、`inventory`、`npc-graph` 等插件按 `required: false` 消费。静态世界规则直接写在 `content/rules.yaml` 的 `world.rules@1` 记录里（由 `living-world-rules` 以 `lorebook: true` 接收）。

<a id="世界角色-schema"></a>

## 世界角色 Schema

`world.yaml` 顶层的 `characterSchema` 定义角色的 `types`（除保留值 `player` 外的类型）与 `attributes` 属性列表。会话创建时从绑定的修订 `R` 复制 `characterSchema`；修改世界只影响新会话（或试跑分叉）。

<a id="领域角色与插件角色卡"></a>
<a id="一个世界一份角色文件"></a>

## 角色、扮演说明与秘密

角色记录使用 `world.characters@1` 放在 `content/*.yaml`（通常为 `content/characters.yaml`）。扮演说明和秘密不再内嵌在角色记录的 `blueprint` 字段里，而是拆分成两个独立契约，按同一角色 `key`（即 `characterId`）关联：

| 契约                     | 所在目录   | 可见性与用途                                         |
| ------------------------ | ---------- | ---------------------------------------------------- |
| `world.characters@1`     | `content/` | 公开角色档案（`id`、`name`、`aliases`、`type`、`description`、`fields`） |
| `character.blueprints@1` | `content/` | 公开扮演说明（口吻、性格、示例台词、关系默认值）     |
| `character.secrets@1`    | `hidden/`  | 仅授权隐藏接收者可读的角色秘密（由 `character-blueprint` 的 hidden namespace 接收） |

<a id="扮演说明blueprint"></a>

### 扮演说明与 `character.secrets@1`

`character-blueprint` 同时声明 `blueprints`（`public`、`readonly`、`character.blueprints@1`）与 `secrets`（`hidden`、`readonly`、`character.secrets@1`），以及 `presence`（`public`、`seed`、`character.portraits@1`）。这样公开档案与叙事秘密彻底分离，不会再泄漏到公开面板或数据库浏览视图里。

<a id="character-presence-portraits"></a>

## 角色立绘

立绘记录使用 `character.portraits@1`（通常放在 `content/portraits.yaml`），引用 `assets/portraits/` 中的文件：

```yaml
- contract: character.portraits@1
  key: npc-dara-quinn
  order: 0
  value:
    schemaVersion: 1
    characterId: npc-dara-quinn
    displayName: Dara Quinn
    avatar:
      assetId: portraits/dara-quinn.webp
    sprite:
      assetId: portraits/dara-quinn.webp
    visuals:
      defaultVariant: default
      variants:
        - id: default
          outfit: operator
          expression: steady
          pose: radio
          sprite:
            assetId: portraits/dara-quinn.webp
```

完整出图流程见[角色立绘](../worlds/portraits.md)。

<a id="scene-backgrounds"></a>

## 场景背景

场景记录使用 `stage.scenes@1`（通常放在 `content/scenes.yaml`），由 `scene-stage`（`public`、`readonly`、`assets`）接收，`day` / `night` 图片直接写 `{ assetId }`。地点匹配规则见[场景图](../worlds/scenes.md)。

<a id="background-music"></a>

## 背景音乐

音乐曲目使用 `stage.music-tracks@1`（通常放在 `content/music.yaml`），由 `soundtrack`（`public`、`readonly`、`assets`）接收。`world.yaml` 的 `cover`、`accentColor` 和 `themeMusic` 同样指向 `assets/` 中的路径或逻辑 ID。

<a id="会话之外可见的图片"></a>

### 会话之外可见的图片

世界列表与详情页只读取公开 `assets/gallery/`（及 `world.yaml` 的 `cover`、`themeMusic`），拒绝符号链接与越界路径；隐藏域和 `narrator.md` 从不暴露给这些接口。

<a id="ai-生成结果与文件导出"></a>

## AI 生成与修订

`@covel/create` 生成的世界遵循同一套 v2 布局与契约。公开生成步骤绝不读取或输出 `hidden/` 记录与 `narrator.md`；浏览器保存模式保留顶层 `world.publicContent`。带 `world.write` 权限的作者编辑接口 `POST /api/worlds` / `PATCH /api/worlds/:id` 可接收完整的 `publicContent`、`hiddenContent`、`narratorContent` 顶层域，省略的域保持原样。

<a id="plugin-selection-pluginpolicy"></a>
<a id="插件选择pluginpolicy"></a>

## 插件选择（`plugins`）

`world.yaml` 的 `plugins` 是一个带前缀的有序列表：

- `pack:<id>`：首选玩法包及备选玩法包。
- `plugin:<id>`：独立请求某个插件，切换玩法包时仍保留。
- `contract:<name>@<major>`：按版本化能力请求提供者。

`pluginPitch` 可选覆盖默认卡片文案（`label`、`description`、`reason`）。`packs/builtin.yaml` 中的 `narrative-only` 使用 `selectionPolicy: "explicit-only"`，确保不会自动混入数据推导或推荐插件。

<a id="内置示例世界"></a>

## 内置示例世界

仓库中的四个内置世界均已迁移为 v2 布局，且通过 `pnpm validate:world --strict` 零诊断检查：

| 世界                    | 重点展示的 v2 特性                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `worlds/last-train`     | 命名条件 `walkers-not-walking`（`world.conditions@1` + `conditionRef`）、确定性 `battery.transitions`（含 `applyRate` 余数累积与 `flood-cutoff`）、`x-format` 显示提示、双语覆盖 |
| `worlds/lantern-barrow` | 跑团规则 `tabletop-rules.rules.initial@1`、`check.system@1`、`encounter.foes@1` / `encounter.rules@1`、隐藏剧情事件 |
| `worlds/mistport`       | 黑暗奇幻探案、`content/` + `hidden/`（含 `character-secrets.yaml` 与 `story-events.yaml`）、`narrator.md` 分离 |
| `worlds/haruka-academy` | 视觉小说舞台、`stage.scenes@1` 日夜背景、`character.portraits@1` `{ assetId }` 多变体、角色秘密隔离 |

<a id="配套插件数据"></a>

## 配套插件数据

运行 `pnpm describe:authoring`（加 `--plugins <dir>` 可包含社区插件）查看当前全部已安装插件声明的数据契约、`readMode`、`visibility`、`translatablePaths` 与示例。常见内置契约：

<a id="check-system"></a>

- **判定系统（`check.system@1`）**：由 `dice-check` / `tabletop-rules` 接收（`public`、`readonly`）。

<a id="encounter"></a>

- **遭遇战（`encounter.foes@1`、`encounter.rules@1`）**：由 `encounter` 接收（`public`、`readonly`）。

<a id="check-consequences"></a>

- **失败代价（`check.consequences@1`、`check.clocks@1`）**：由 `dice-check` 接收（`public`、`seed`）。

<a id="静态校验pnpm-validateworld"></a>

## 静态校验（`pnpm validate:world`）

```bash
pnpm validate:world worlds/my-world
pnpm validate:world --strict --plugins ~/.covel/plugins ~/.covel/worlds/my-world
```

校验器复用发布管线的静态检查，不创建会话、不执行插件代码：

- 记录信封格式、`(contract, key)` 唯一性与跨区碰撞；
- `world.dimensions@1` schema、`x-format` 与 `transitions` 静态依赖环检测；
- `world.conditions@1` 树结构、深度/节点上限与同域 `conditionRef`；
- 插件 `authoring.references` 引用的属性、维度、角色、素材、条件与契约记录；
- `locales/<locale>/` 完整 locale 标签与 `translatablePaths` 白名单；
- `assets/` 文件大小、MIME、SHA-256 与路径越界检查；
- 正文与常驻资料库 token 估算（`prompt-size` 警告）。

## 公开素材与呈现状态

呈现函数只可读取本包声明的公开素材 namespace 与展示状态；`hidden` 域记录和 `_hidden.*` 不进入投影。见[呈现 runtime](./plugins.md#presentation-runtimes)。
