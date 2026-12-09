# dice-check

骰子判定（零 LLM）。"我尝试撬锁"成不成，不再由叙事 LLM 自由心证：每回合预先掷好骰池注入叙事引擎，叙事按规则用骰并发事件回执，玩家在消息里看到可视化的 🎲 判定结果——成败有规则、有随机性、可审计。

## 运行时结构

- `PLUGIN.md`：包级摘要与 server entry，注册玩家侧掷骰 action。
- `rpc/roll.js`：`/roll [notation]`（别名 `/r`）命令处理器；接受 1-100 颗、2-1000 面的 `NdM` 骰式，可加 `kh`/`kl`（取高/取低）和加值（如 `2d20kh1`、`3d6+2`），缺省为 `1d20`；解析和掷骰用 SDK 的 `@covel/plugin-handlers-utils/dice`。
- `runtimes/roller/`：pre-turn function runtime，每回合按世界的判定系统（`check.system@1`，缺省为 1d20 加按量程换算到 0..10 的修正、DC 8/12/16/20）用 `ctx.random` 预掷 3 次判定（系统允许优势/劣势时每次掷两组），输出 `checkContext`（每次判定一行的结果表 + 判定规则 markdown）供叙事引擎注入。表里每个难度一列，直接给出结果或“修正达到多少为成功”，有优势/劣势时每次判定另有两行；叙事查表即可，不做加法。玩家角色的检定属性（分类为 `abilities`、有上限的数值属性，与 tabletop-rules 配点用的相同）由 roller 按系统的换算规则（量程、属性值 ⌊(值 − 10) ÷ 2⌋ 或原值）预换算列在块里，叙事只用表中属性检定、读取修正而不自行估算；生命、信任等 `stats` / `social` 数值不列入。没有可用的有量程能力属性（包括缺少角色数据）时不列表，修正取 0，回执省略可选的 `attribute` 字段；结果不显示属性标签，设置 `COVEL_INSTRUCTION_LOCALE` 也不会改变这一点。不从其他数值推算修正。
- `hooks/verify-check-receipt.js`：`PreToolUse` 守卫，在叙事发出回执时对照骰子。
- `lib/check-rules.js`：读取世界的判定系统（缺省或数据无效时用 SDK 的 `DEFAULT_CHECK_SYSTEM`）以及给叙事和玩家看的文字；掷骰和结算在 SDK 的 `dice` 子路径，roller、守卫、recorder 和 tabletop-rules 共用。
- `lib/attributes.js`：读取世界角色 schema 的属性：roller 用它列出检定属性，recorder 用它显示回执所用属性的名称。
- `runtimes/recorder/`：event function runtime，订阅 `check.resolved`、结算失败代价并发布 `check-settlement@1`。背包等到代价结算后才从正文补记物品变化。
- `schemas/check-resolved.event.json`：判定回执 payload schema（emit-event 按它校验）。payload 是批量形（`{ checks: [...] }`，1-3 项）——`emit-event` 对同 topic 每回合去重，逐次发射会丢第二条，因此整回合的判定合并进一次发射。
- `runtimes/recorder/ui/check-message.json`：消息区判定结果块（🎲 行动 → 骰式 → 成败配色，critical 强调）。
- `runtimes/recorder/ui/checks-panel.json`：右侧「判定记录」面板（倒序），提供 d20 / 2d6 快速按钮；按钮通过 JSON-RENDER `invokeCommand` 复用 `/roll`，不另建 action 旁路。

## 数据与行为

- 骰池通过 roller 的 `dice` runtime output 在同回合绑定给 recorder（`inputs.dicePool`），同时把审计轨写入 `plugin_data[dice-check][rolls]`（key = turnId，`{ dice: [n1, n2, n3] }`）；后者到 turn finalizer 才提交，供事后审计与重试兜底。
- 玩家从输入框执行 `/roll` 或点击快速掷骰按钮，都会归一化为同一个 `dice-check:roll` 命令并由 RPC 返回结果；命令生命周期写入统一 `command.*` trace，但不写入 `rolls` namespace，避免与回合预掷审计轨混用。
- 判定回执写入 `plugin_data[dice-check][checks]`（key = `<turnId>-<序号>`，含展示字段）。面板按回合号显示“第 N 回合”，不显示内部 turnId；回执的 `attribute` 必须按 id 或名称对上本回合的一项修正，结果显示会话语言里的名称。没有修正列表时，回执省略属性。
- 本回合判定数组写入 `plugin_data[dice-check][message]`（key = turnId，值带 `__turnId`，消息层 block 数据源）。
- 回执只含叙事自己决定的内容：`action`、`modifier`、`difficulty`，以及它写出的 `outcome`；使用属性时另填 `attribute`，读了优势/劣势行时另填 `edge`。骰子不在回执里：第一项用本回合第一次判定的骰子，第二项用第二次，叙事无法挑骰。目标值、合计与真实结果由世界的判定系统计算；`outcome` 与骰子给出的结果不一致的项不落库（它的骰子仍算已用），有效项照常落库，缺少预掷审计轨时整体 fail-closed。
- 叙事在写正文之前发出回执。本插件的 `PreToolUse` 守卫（`hooks/verify-check-receipt.js`）在发出当场对照骰子：结果不符就退回，并在退回消息里给出每次判定的正确结果，叙事据此重发，再按真实结果写正文。守卫用的是 roller 留在进程内的骰子副本（`lib/turn-pool.js`）；副本不在时守卫放行，仍由 recorder 在回合末校验。
- `ReviewAgentOutput` 审阅钩子检查的回执和 recorder 结算的是同一条。一个叙事 runtime 既在工具结果里返回 `check.resolved`、又发出同主题事件时，内核把工具结果里的事件排在前面，每个渠道只取第一条；`PostToolUse` 钩子按同样的顺序记下这个 runtime 的回执，审阅钩子据此判断正文缺了哪项代价。
- 若同一执行的可选 `tabletop-check@1` 输入已有本回合表单回执，表单检定由 tabletop-rules 独占，recorder 整批跳过模型发出的 `check.resolved`，不再把独立掷出的表单骰当作本插件的骰池。下一无表单回执的普通回合仍照常校验和记账。

## 集成

本插件通过 `action-check@1` 契约向叙事引擎提供 `checkContext`：本回合骰池，加上完整的判定规则与回执要求。契约只承诺这一个字段；输出里的 `dice` 是 recorder 同回合读取的包内私有字段。

叙事引擎（narrator / chat-mode-narrator）接入只需两步，自身不写任何骰子规则：

1. 在 `io.inputs` 按契约绑定 `checkContext`（`required: false`，所以根清单不用声明这个契约）：

   ```yaml
   check-results:
     from:
       contract: action-check@1
     select: /checkContext
     required: false
   ```

2. 正文只约定「该输入存在时严格按其中的规则判定并提交它要求的回执，不存在时按一般叙事处理」，并声明 `emit-event` 工具与 `advertiseEvents: true`，让 `check.resolved` 的事件目录出现在 prompt 里。

有 `tabletopCheck.value` 表单回执时，`checkContext` 自带的规则会让出本回合，叙事只叙述该已结算结果。

### 替换判定系统

规则文本全部由提供者生成，所以换一套判定系统（d100、2d6 分档、成功数骰池等）不需要改叙事引擎：另写一个插件提供 `action-check@1`，在 `checkContext` 里给出自己的资源、规则和回执要求，并声明自己的回执事件与 UI。`check.resolved` 事件与「判定记录」面板属于本插件，不是契约的一部分。

## 开发

修改掷骰规则、回执 schema、展示字段或 UI spec 后，运行本包测试。

无效的自动回执会报告为失败的 runtime 任务，并留在执行时间线里；无法核验的判定不会落库。批量回执里既有有效项又有无效项时，消息会说明部分判定被拒，只展示核验过的结果。手动 `/roll` 的结果与自动判定分开。
