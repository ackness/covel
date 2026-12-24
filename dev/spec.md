# Covel V3 接口规范

代码写出来后，类型以代码为准，这里只留说明。

还没有：`events`/`on`、`emit`、`cache`、`files`、`signal`、沙箱、server。

## 1. 合约

```ts
export const combat = defineContract("combat@1", {
  methods: {
    attack: { input: ..., output: ..., effect: "write", callers: ["plugin", "player"] },
    odds:   { input: ..., output: ..., effect: "read" },   // 默认只有插件能调用
  },
  events: { ended: ... },
});
```

- `callers`：`plugin`、`player`、`model`。给模型的自动成为工具；给玩家的由 `view@1` 或故事里的选项块列出来，客户端画成按钮或编号。
- `scope`：默认玩法插件可用；`storage@1`、`auth@1` 这类标为 `host`，玩法插件看不到。
- 每个合约自动导出一份 JSON Schema，这是对外的标准；TypeScript 类型只是方便写法。标准里不出现语言专有的东西（函数、类、日期对象）。
- 命名：合约 `combat@1`，方法和事件 `combat@1/attack`。只有自己用的合约也这样写。
- **首次公开发布前，所有合约都是 `@1`**：要改就直接改，并在同一次改动里改完所有使用者，不出现 `@2`。每个合约附一套测试，提供者都要通过。

内核用到的合约只有这些：

| 合约 | 谁实现 | 内容 |
| --- | --- | --- |
| `kernel@1` | 内核 | 开局、回到某一步、复制一局、停止、开关插件、选提供者、改设置、直接编辑、读画面 |
| `main@1` | 叙事、战斗、游戏 | `respond`：回应玩家；`takeOver`：接过接力棒，只有内核能调用 |
| `view@1` | 任何插件 | 状态 → 常驻内容，只读 |
| `debug@1` | 调试插件 | `record`：每次调用结束后收到一条记录 |
| `storage@1` | 存储插件 | 带期望版本的追加、读取、素材、列出、删除、加锁 |

## 2. 插件

```ts
export default definePlugin({
  id: "official.combat",
  uses: { bag: inventory, skills: list(combatSkill), model: optional(model) },
  on: [[story.events.told, handler]],
  state: { hp: ..., foe: ..., talk: appendOnly() },   // 只有自己能写；可标 secret
  settings: { ... },                                   // 自动生成表单
})
  .provide(combat, { ... })
  .provide(view, { ... });
```

- 所有方法和监听都是 `(input, ctx) => Promise<Output>`，输入输出是 JSON，失败用 `fail(code, message, { retryable })`。
- `ctx`：`state`、`use`、`emit`、`show`、`cache`（可重建的数据）、`files`、`t`、`settings`、`random`、`signal`。
- **直接用**：打开。**扩展**：使用它的合约，或提供它收集的合约。**修改**：复制一份、换 id，仍提供同一合约。
- **文字**放在 `texts/<语言标签>/`，代码里不写给人看的句子：`.json` 放短句，`.md` 放一段长文（键是文件名，适合提示词）。英文必须齐全，其他语言可以有缺，依次退回：`zh-TW` → `zh-Hant` → `zh` → `en`。格式是 ICU MessageFormat，复数和数字按各语言自己的规则。
- 给玩家的文字写成 `{ key, values }`，不要先翻好；直接写字符串只用于故事正文和名字。不拼接半句话。给模型的文字用 `ctx.t(key, values)`。
- 工具说明的译文用方法名作键：`combat@1/start`，参数是 `combat@1/start.enemy`；英文写在合约里。
- 世界可以用同路径文件覆盖插件的文字、提示词和图片，不能覆盖代码。
- 打包时自动生成清单 `plugin.json`，安装和预览只读清单，不运行代码。所有清单汇成插件索引。

## 3. 消息

只有三种：**call** 请做这件事，**event** 发生了这件事，**change** 状态变了。

```ts
type Message = {
  v: 1; id: string; kind: "call" | "event" | "change";
  name: string; game?: string; step?: number;
  from: { type: "player" | "plugin" | "model" | "kernel"; id: string };
  cause?: string;                               // 由哪条消息引起，追踪靠它
  audience: "public" | "internal" | "author";
  time: string; data: Json;
};
type Result = { ok: true; value: Json }
            | { ok: false; error: { code: string; message: string; retryable: boolean } };

type Step = {
  v: 1; seq: number; parent: number | null;     // seq 永远递增；parent 是接在哪一步后面
  time: string;
  call: { name: string; input: Json; from: { type: "player" | "kernel"; id: string }; request?: string };
  result: Json;
  changes: { plugin: string; key: string; op: "set" | "append"; value: Json }[];
  shows: { plugin: string; block: Block }[];
};
```

- `ctx.show(block)` 把内容写进故事并存档；`ctx.preview(text)` 只是边写边看，不存档。
- 客户端给每次请求一个编号；同一编号重发时不再执行，直接返回第一次的结果，重启后也一样。
- 错误码：invalid_input、not_found、not_allowed、conflict、expired、cancelled、timeout、unavailable、internal。
- 插件之间的 call 只进调试记录；模型看过的内容必须都能从日志找到。
- 不认识的内容：标了可忽略就跳过，否则拒绝打开并说明缺什么。

## 4. 客户端

只有两件事，地址带空间 `/v1/spaces/:space`：

- **调用**：`POST /call`，内容是合约方法、参数、`requestId`；按钮另带 `baseVersion`，过期就拒绝并给最新画面。说话人由 server 核实。
- **接收**：`GET /games/:id/events?after=版本`：预览片段、完成的一步、失败。接不上或中间撤回过，就给完整画面。webhook 推送同样的内容并签名。

内容块：文字、图片、音频、选项、表单、卡片、列表、进度条、自带页面。不认识的块显示附带文字。

| 用途 | 网页 | 聊天平台 |
| --- | --- | --- |
| 故事流 | 正文区 | 普通消息 |
| panel | 侧边面板 | 菜单里查看 |
| status | 状态条 | 附在消息末尾 |
| stage | 背景和立绘 | 图片或不显示 |
| focus | 接管主区域 | 当前消息和按钮 |

- 没有按钮的平台列编号，带菜单版本（如 8-1），防止回复旧菜单打错目标。
- 自带页面只用于特殊玩法：隔离的 iframe，不能联网，能力和客户端相同（调用、接收），但限于自己的合约；必须附文字说明。

## 5. 沙箱

边界上只有合约调用和结果。内核逐个检查是否声明过、现在能不能改、参数对不对。
暂定限制：连续计算 1 秒、内存 64 MB、单次传输 1 MB。内存随时可丢，要保留的写进 state。
上网用 `fetch@1`，只能访问清单里的域名，不能访问内网。
