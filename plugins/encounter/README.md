# encounter

遭遇战（零 LLM）。战斗由骰子按 D&D 风格决定，不由叙事模型自由发挥：攻击掷 d20 加攻击加值，对比护甲等级（AC）；天然 20 必中且暴击（伤害骰掷两遍），天然 1 必失。敌人生命归零倒下，降到士气线以下逃跑；主角生命归零倒地，战斗结束。

## 运行时结构

- `runtimes/tactician/`：pre-turn function runtime。读取世界的敌人（`encounter.foes@1`）、战斗规则（`encounter.rules@1`）、进行中的战斗、行动角色的属性，以及 `inventory.bag@2` 里已装备的武器（`effects.damage`）和护甲（`effects.armor`）。没有战斗时，通过 `story-context@1` 告诉故事可以和哪些敌人开打；战斗中用 `ctx.random` 掷好这一轮的骰子（主角两颗 d20 供优势/劣势、伤害骰和暴击骰，每个站着的敌人一颗 d20 和伤害骰），把每种可能的攻击结果和敌人的攻击都列给故事。私有输出 `plan` 给本包的 recorder，进程内另留一份给守卫。
- `hooks/verify-round.js`：`PreToolUse` 守卫。故事发出 `combat.round` 时对照计划，回执不合法或 `hit` 与骰子不符就退回并给出正确结果。
- `runtimes/recorder/`：event function runtime，订阅 `combat.round`。先结算主角的攻击，再让还站着的敌人依次攻击主角（`end: parley` 时不攻击）。写入 `plugin_data[encounter][current]`（右侧「遭遇战」面板）、`plugin_data[message]`（本回合消息里的战斗块），并以 `character.upsert` 补丁写主角的生命值（带 tactician 读到的版本）。回执与计划不符时什么都不写。
- `lib/rules.js`：纯函数规则：属性调整值、攻击、伤害、掷一轮的骰子、结算回执。tactician、守卫和 recorder 共用。

## 回执

```json
{ "start": ["barrow-hound", "barrow-hound"] }
{ "attack": { "target": "barrow-hound-1", "attribute": "might", "edge": "advantage", "hit": true }, "end": "fled" }
```

没有战斗时只写 `start`（同类多个就重复 id，键和名字会编号），从下一回合起交手。战斗中每回合发一次；主角不攻击时省略 `attack`。伤害和生命值不写在回执里，由系统结算。

## 世界数据

- `data/foes.yaml`：敌人列表，每项 `id`、`name`、`description`、`hp`、`armorClass`、`attack`、`damage`（如 `1d6+2` 或整数）、可选 `morale`。
- `data/encounter.yaml`：可选的战斗规则（`id: rules`），`attackAttributes`、`armorAttribute`、`armorClass`（默认 10）、`proficiency`（默认 2）、`hp`（默认 `hp`）、`rating`（`score` 或 `value`）、`unarmed`（默认 1）、`downed`。

第一版每次只打一场战斗，没有先攻顺序、休息和法术。
