# 沙箱插件开发

只要模型能可靠判断何时变动，优先用 `official.sheet`。当规则必须**精确、确定性执行**时再编写插件——实测一局 45 回合的对局里，依赖模型调用的“时间流逝”工具只触发了 4 次，只过去了一天半；而一个 25 行的插件能保证每回合准时推进一天。

## 插件包结构

将 [`templates/plugin/`](../../templates/plugin/) 复制到 `~/.covel/packs/watch/`（世界与插件可共处同一目录）：

```sh
cp -R templates/plugin ~/.covel/packs/watch
```

| 文件 | 职责 |
| --- | --- |
| [`world.json`](../../templates/plugin/world.json) | 同时启用 `ann.clock`、`official.narrator` 与 `official.plot`（`day >= 2` 完成目标）。 |
| [`plugin.json`](../../templates/plugin/plugin.json) | 声明 `id`（`ann.clock`）、调用的契约 `uses`（`["changes@1"]`）、多语言 `title` 与 `summary`。社区目录另支持可选 `version`、`covel`、`license`、`tags`。 |
| [`index.ts`](../../templates/plugin/index.ts) | 在插件状态中维护 `day`，实现 `values@1`、`review@1` 与 `view@1`，并通知 `changes@1` 监听者。 |
| `texts/en/texts.json`、`texts/zh/texts.json` | ICU MessageFormat 多语言文案，保持相同的占位符（`{day}`）。 |

## 核心写法

外部插件**只允许**导入 `#kernel`、`#contracts/*`、`zod` 和同目录相对模块。下面是 [`templates/plugin/index.ts`](../../templates/plugin/index.ts) 的完整代码：

```ts
import { z } from "zod";
import { definePlugin, every, view } from "#kernel";
import { changes } from "#contracts/changes";
import { review } from "#contracts/review";
import { values } from "#contracts/values";

export default definePlugin({
  id: "ann.clock",
  state: { day: z.int().default(1) },
  uses: { listeners: every(changes) },
})
  .provide(values, {
    values: async (_, ctx) => ({ day: await ctx.state.get("day") }),
  })
  .provide(review, {
    async review({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      const before = await ctx.state.get("day");
      const now = before + 1;
      await ctx.state.set("day", now);
      for (const listener of ctx.use.listeners) await listener.changed({ id: "day", before, now });
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const text = { key: "today", values: { day: await ctx.state.get("day") } };
      return [{ place: "panel" as const, block: { type: "text" as const, text } }];
    },
  });
```

核心设计准则：

- **每个异步调用都必须 `await`**，只写入自身状态。不要在模块全局变量里存可变游戏状态——每次沙箱调用都会从干净的 VM 快照启动。
- 如果自定义叙述者是对局的 `main`，可在开始生成时调用 `await ctx.emit("narration", "generating_story")`，在结算前调用 `await ctx.emit("narration", "settling")`。这两个信号不含正文，单独发送也不会新增存档步骤。
- 只读的 `ctx.actor` 表示最初发起调用的玩家，嵌套调用和交接后仍保留该值。玩家调用默认使用 `"local"`，内核自主执行的步骤可能没有这个值。`ctx.caller` 仍表示直接调用方。
- 写入失败后，如果下一次写入的操作者、请求 ID、方法和输入都与上次相同，或继续上次失败的交接，`ctx.step.retry` 会是 `true`。这个标记仅在当前打开的对局中有效，取消时清除，也不会写入存档。
- 实现 `model@1/text` 时，只有提示词超过上下文容量且模型还没有任何输出，才应使用 `throw fail("unavailable", CONTEXT_LIMIT)`。`CONTEXT_LIMIT` 从 `#contracts/model` 导入。这样叙述者就能补做推迟的摘要并重试，避免重复输出。
- **`review@1` 与 `after@1`**：相互独立的并行观察者实现 `review@1`；需要在记录员之后修改状态或通知 `changes@1` 以避免冲突时，实现顺序执行的 `after@1`（如 `official.time` 与 `official.plot` 规划器）。
- **事实与多语言**：给叙述者用 `facts@1/tell`，给记录员规则用 `facts@1/check`。模型文案用 `ctx.t(key, values)`，玩家界面返回 `{ key, values }`，让同局两名玩家也能用各自语言阅读。
- **短 ID**：面向模型的 ID 一律用 `ctx.id("quest")` 生成（形如 `quest-k3f9`），不要用 UUID。
- **配置与局内追加**：用 `settings: z.strictObject(...)` 声明配置。玩家可改字段标 `.meta({ player: true })`，可扩展列表标 `.meta({ grows: true })`。
- **完整声明 `uses`**：所有调用的契约（包含通过 `every(...)` 收集的）都要在 `plugin.json` 的 `uses` 中列一次。

## 视图、媒体卡片与 `type: "form"` 表单块

`view@1/show(null)` 返回 `{ place, block }` 列表，支持 **5 个区域**（`status`、`panel`、`focus`、`ideas`、`scene`）和 **5 种内容块**（`text`、`card`、`choices`、`form`、`sound`）。视图和嵌套的读取调用都可以根据只读的 `ctx.viewer`（默认值为 `"local"`）为不同玩家展示不同内容。共享日志和存档不会因此自动过滤。

- **`choices.layout`** 可以指定网格（`{ kind: "grid", columns: 3 }`，2 至 4 列）、可横向滚动的手牌（`{ kind: "hand" }`）或地图（`{ kind: "spatial", nodes, edges? }`）。地图包含 1 至 40 个节点，每个节点都要提供百分比坐标 `x`、`y` 和可本地化的 `label`，还可用 `current` 标记当前位置，用 `option` 指向从 0 开始的选项索引。`edges` 最多 80 条，每条用两个不同的节点索引表示。未绑定节点的选项仍显示在地图下方。
- 把所有操作按快捷键顺序放在 `options` 中。网格和手牌可以额外显示可本地化的 `description` 和 `image`（如 `world/cover.webp` 或已保存的资源 ID）。即使去掉布局、描述和图片，玩家也应能根据 `label` 用普通按钮完成所有操作。

- **`card.media`**：除 `card.image` 外，卡片还支持 `media: { kind: "image" | "audio" | "video" | "web", src, alt?, title? }`。`kind: "web"` 强制要求 `http(s):` URL（拒绝 `javascript:` / `data:`）；派生存档时会自动克隆并重写非网页资产 ID。网页端通过 `<MediaView />` 通用渲染。
- **`type: "form"`**：无需任何插件专属前端代码即可渲染一次性交互表单（购点分配、数值调整、批量交易、筛选等）：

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

- **字段（`1..40` 个）**：支持 `number`（整数 `value`/`min`/`max`，可选 `step`、`base`、`display: "score" | "value" | "range"`、`note`）、`select`（最多 `100` 项）与 `text`（可选 `placeholder`）。`nest` 将值嵌套到 `input[nest]`；`inline: true` 渲染紧凑工具条表单。
- **安全不变量**：`form` 与 `choices` **只允许**出现在 `view@1` 中（步骤历史 `shows`、`ctx.show` 与 `kernel.restore` 一律拒绝），不能指向 `kernel@1/*`，字段 `name` 唯一且拒绝原型保留键（`__proto__`、`constructor`、`prototype`）。

## QuickJS 沙箱限制与授权

外部插件运行在受限子进程的 QuickJS（WASM）沙箱中，没有 Node API、文件系统或网络访问能力。

- **显式授权**：`covel pack trust <id>` 将 `uses` 与覆盖所有模块和 `texts/` 文件（`.json`/`.md`）的 SHA-256 摘要写入 `trusted.json`。任意修改都会使授权失效，需重新确认。
- **`kernel@1` 边界**：外部插件**仅允许**调用 `kernel@1/handoff`（传自身 ID 接管或省略交还控制权）。连续交接 5 次会自动中止该回合。
- **敏感契约**：`model@1`、`agent@1` 与 `watch@1` 在权限页标记为可能产生费用；`facts@1` 与 `values@1` 可能接触剧情秘密。
- **硬性运行上限**（见 `dev/spec.md` §5）：代码与文案总计 ≤ **1 MB**；单次无中断 CPU **1 秒** / 总计 CPU **10 秒** / 含等待总时长 **10 分钟**；快照线性内存 **16 MB** / VM **64 MB**；单条消息 **1 MB**；JSON 深度 ≤ **24**；单次调用最多 **256** 次请求（并发 **32**）；最多 **16** 个并发 VM；单条译文 ≤ **20,000** 字符。避开 `then`、`toJSON`、`constructor` 等保留方法名与递归 Schema。

## 类型检查、校验与 CLI 调试

使用独立安装的 `covel`（或在源码目录执行 `export PATH="$PWD/bin:$PATH"`）直接授权、校验并试玩：

```sh
covel pack list
covel pack trust ann.clock
covel pack check ~/.covel/packs/watch
covel play --demo --new --world watch --language zh
```

外部插件只要在自定义契约里声明 `callers: ["player"]`，就会自动通过内核的 `game.methods()` 被 CLI 发现和调用，无需修改 CLI 代码：

```sh
covel new --world watch --game smoke --demo --json
covel inspect --game smoke --json          # 自动列出你插件的 player 契约方法与 Schema
covel call <contract@1/method> '<json>' --game smoke --demo --json
```

输入一次行动后应看到 `第 2 天` 与已完成目标，再顺手测一下 `/inspect`、`/call`、`/undo` 和 `/quit`。注意 `check` 只跑开场和一轮演示回合，后续状态转换仍需自行玩通。

Node 会直接剥离类型执行。如需单独做 TypeScript 类型检查，在插件目录保存下面的 `tsconfig.json`（替换 `/path/to/covel` 为仓库绝对路径），然后运行 `pnpm exec tsc -p ~/.covel/packs/watch`：

```json
{
  "compilerOptions": {
    "target": "es2024", "module": "preserve", "strict": true, "skipLibCheck": true,
    "allowImportingTsExtensions": true, "noEmit": true, "erasableSyntaxOnly": true,
    "paths": {
      "#kernel": ["/path/to/covel/kernel/index.ts"],
      "#contracts/*": ["/path/to/covel/contracts/*.ts"],
      "zod": ["/path/to/covel/node_modules/zod"]
    }
  },
  "include": ["index.ts"]
}
```

| 报错信息 | 排查方向 |
| --- | --- |
| `not trusted` 或 `not trusted (code changed)` | 审阅代码、文案与 `uses`，按提示重新执行 `trust`。 |
| `Several plugins provide value day` | 每个暴露数值 ID 只保留一个所有者。 |
| `has no text "today"` | 确认 `texts/en/texts.json` 中存在对应键且占位符一致。 |
| `conflict` | 避免同一步内并发修改同一状态键，改为串行 `await` 或放到 `after@1`。 |

可复用或替换的全部官方插件与契约清单见[插件与可见性矩阵](reference/plugins.md)。
