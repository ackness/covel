# encounter

遭遇战（零 LLM）。战斗由骰子按 D&D 风格决定，不由叙事模型自由发挥：攻击掷 d20 加攻击加值，对比护甲等级（AC）；天然 20 必中且暴击（伤害骰掷两遍），天然 1 必失。开战时双方掷先攻，比主角快的敌人每轮先出手。敌人命中时可以要主角过豁免，失败就中毒、恐惧（主角攻击带劣势，直到战斗结束）或倒地（敌人攻击有优势，直到主角下次行动时爬起来）。敌人生命归零倒下，降到士气线以下逃跑；主角生命归零倒地，战斗结束。战斗之外，短休花生命骰回血，长休回满生命、恢复至多一半生命骰（至少 1 颗），治疗物品随时可用（在战斗中占掉这一轮的行动）。

## 运行时结构

- `runtimes/tactician/`：pre-turn function runtime。读取世界的敌人（`encounter.foes@1`）、战斗规则（`encounter.rules@1`）、进行中的战斗、剩下的生命骰、行动角色的属性，以及 `inventory.bag@2` 里已装备的武器（`effects.damage`）、护甲（`effects.armor`）和带着的治疗物品（`effects.heal`）。用 `ctx.random` 预掷骰子：没有战斗时掷先攻、短休的生命骰和治疗骰，通过 `story-context@1` 告诉故事可以和哪些敌人开打、休息和治疗物品能恢复多少；战斗中掷这一轮（主角两颗 d20 供优势/劣势、伤害骰和暴击骰，每个站着的敌人两颗 d20、伤害骰和一颗豁免骰，以及治疗骰），按先攻顺序把每种可能的结果列给故事。私有输出 `plan` 给本包的 recorder，进程内另留一份给守卫。
- `hooks/verify-round.js`：`PreToolUse` 守卫。故事发出 `combat.round` 时对照计划，回执不合法或 `hit` 与骰子不符就退回并给出正确结果。
- `hooks/round-result.js`：`PostToolUse`。回执记录后，在工具结果里附上这一轮的实际结算（谁倒下、谁逃跑、后面哪些敌人还出手、最终生命），故事照着写。
- `hooks/require-round.js`：`ReviewAgentOutput`。正在战斗而故事没发 `combat.round` 时退回一次要求补发；第二次仍没有就接受，这一轮不结算，下回合重新给出。
- `runtimes/recorder/`：event function runtime，订阅 `combat.round`。按先攻顺序结算一轮：先攻高的敌人、主角的行动（攻击或经 `inventory.change@1` 扣掉的治疗物品；`operations@1` 显示本回合已经扣过同名物品时不再扣）、其余敌人（`end: parley` 时不再攻击）。不在战斗中时结算休息或治疗。写入 `plugin_data[encounter][current]`（右侧「遭遇战」面板）、`plugin_data[vigor][<角色 id>]`（剩下的生命骰）、`plugin_data[message]`（本回合消息里的块），并以 `character.upsert` 补丁写主角的生命值（带 tactician 读到的版本）。回执与计划不符，或治疗物品扣不掉时，什么都不写。输出契约 `combat-settlement@1`，背包记账排在它之后。
- `lib/rules.js`：纯函数规则：属性调整值、先攻、攻击、伤害、豁免与状态、休息、治疗、掷骰、结算回执。tactician、守卫和 recorder 共用。

## 回执

```json
{ "start": ["barrow-hound", "barrow-hound"] }
{ "rest": "short" }
{ "use": "治疗药水" }
{ "attack": { "target": "barrow-hound-1", "attribute": "might", "edge": "advantage", "hit": true }, "end": "fled" }
```

没有战斗时 `start`、`rest`、`use` 三选一：`start` 里同类多个就重复 id（键和名字会编号），从下一回合起交手；生命为 0 时不能开战。战斗中每回合发一次，`attack` 和 `use` 最多一个；主角不行动时都省略，在行动前就被打倒时也不能写。伤害、状态和生命值不写在回执里，由系统结算。

## 世界数据

- `data/foes.yaml`：敌人列表，每项 `id`、`name`、`description`、`hp`、`armorClass`、`attack`、`damage`（如 `1d6+2` 或整数），可选 `morale`、`initiative`、`onHit`（`{ condition, save, dc }`）。
- `data/encounter.yaml`：可选的战斗规则（`id: rules`），`attackAttributes`、`armorAttribute`、`initiativeAttribute`（默认同 `armorAttribute`）、`restAttribute`、`hitDie`（默认 `1d8`）、`hitDice`（默认 2）、`armorClass`（默认 10）、`proficiency`（默认 2）、`hp`（默认 `hp`）、`maxHpAttribute`（每个角色自己的生命上限，默认用 `hp` 属性的 `max`）、`rating`（`score` 或 `value`）、`unarmed`（默认 1）、`downed`。

每次只打一场战斗，没有同伴、法术和距离。
