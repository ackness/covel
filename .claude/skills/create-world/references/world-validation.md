# 世界包验证指引

世界包没有可执行代码,验证主要是 **schema 校验** + **跨字段引用一致性** + **lore 完整度**。按需做。

| 层 | 检查什么 | 怎么跑 | 必做? |
|---|---|---|---|
| **静态校验** | `world.yaml`（`schemaVersion: 2`，Zod strict）、`WORLD.md` / `narrator.md`、插件 ID 与契约、`content/` 与 `hidden/` 每条记录（按接收插件的契约 schema 与可见域）、`assets/manifest.yaml`、同域 `conditionRef`、维度转移环检测、`locales/<locale>/` 覆盖白名单 | `pnpm validate:world worlds/<id>` | ✓ 必须 |
| **其他跨项引用** | `history[].era`、`socialStructure.classes[].rank` 等自定义维度跨字段一致性 | 按需用脚本检查 | 视自定义维度结构而定 |
| **内容完整度** | WORLD.md 是否引用了 yaml 里的关键 region/faction/事件 | 人工肉眼或 grep | 准备发布时建议 |

---

## 静态检查 — 静态校验(必做)

在仓库根目录执行:

```bash
pnpm validate:world worlds/<id>
```

它和 `pnpm release:preflight` 用的是同一个校验器，并且复用发布不可变修订（v2）时的完整校验管线；它验证当前代码、文件与扫描到的插件契约，创建会话时若选择了不同的插件或文件已变更，仍会重新校验。可以一次传多个目录；仓库外的世界（`~/.covel/worlds/<id>/`）直接传绝对路径。

检查内容:

- `world.yaml` 按 v2 生产 schema（`schemaVersion: 2`）校验，不接受内联维度或已废弃的 `worldData` 字段；维度记录写在 `content/dimensions.yaml`（`world.dimensions@1`）。
- 世界的每个语言版本（`defaultLocale` 以及 `locales/<locale>/` 目录）都能解析到有效的清单覆盖与 lore；`locales/<locale>/` 中的覆盖只能修改接收插件或维度 schema 声明的可翻译路径（不可修改逻辑枚举或结构）。
- `plugins` 与 `pluginSettings` 里的插件 ID 在已扫描的插件目录中存在；拼写接近已知 ID 时直接判为 error 并给出 "Did you mean"。`plugins` 只接受 pack/plugin/contract 前缀；未知玩法包给出带下标的提示，不自动换包。
- `pluginSettings` 的 key 是该插件声明过的设置项。
- `contract:` 引用校验能力提供者；数据接收目标只看 `contributes.data.*.accepts`、声明的 `visibility`（`public`/`hidden`）与 `readMode`（`seed`/`readonly`）。见 `docs/reference/world-data.md#data-receivers`。缺少接收插件时作者可修复，玩家仍能开局。
- `content/` 与 `hidden/` 的每条记录按接收插件公开的 schema 逐条校验，检查 `(contract, key)` 唯一性、`value.id === key`、`conditionRef` 双向同域约束、维度 `transitions` 无环约束，以及 `assets/manifest.yaml` 中的资源路径与 `assetId` 引用。
- 若 `content/dimensions.yaml` 中声明了 `factions.initialValue[].relations[].targetId`，`pnpm validate:world` 会自动校验每个 `targetId` 都指向已声明的势力 `id`（缺失时报告 `dimension-reference` 错误）。

选项:

- `--plugins <dir>`:额外扫描一个插件目录(社区插件)。仓库的 `plugins/` 总会扫描。
- `--strict`:没有任何已扫描插件提供的插件 ID / 契约按 error 处理。不加时是 warning,因为提供者可能是没被扫描到的社区插件。

失败输出形如:

```
✗ worlds/<id>/world.yaml
  error   world.yaml · plugins[1]
          plugin "dice-chek" is not in the scanned plugin directories
          Did you mean "dice-check"?
  error   content/memory.yaml
          record memory.blocks@1/default failed schema validation: data/blocks must be array
```

每条诊断给出文件、位置、问题和可行的修法。按提示改完重跑，直到没有 error。

媒体资源（封面、立绘、场景、音乐）统一放进 `assets/` 并在 `assets/manifest.yaml` 编目，相关记录只通过 `assetId` 引用；`pnpm validate:world` 会校验每个 `assetId` 与磁盘文件一致。

---

## 引用检查 — 跨字段引用一致性(按需)

`factions.initialValue[].relations[].targetId` 的引用一致性现已由 `pnpm validate:world` 自动校验（会检查所有 `targetId` 是否指向 `content/dimensions.yaml` 中已声明的势力 `id`）。

对于其他自定义维度内部的跨条目约束（例如 `history[].era` 是否存在、`socialStructure.classes[].rank` 是否单调等），维度校验仍只检查声明的 schema，作者需自行编写内容一致性脚本核对，避免悬空引用或逻辑矛盾进入叙事上下文。

---

## 内容检查 — Lore 完整度(可选)

`WORLD.md` 提供叙事设定；`world.yaml` 提供世界元数据，维度和其他数据按当前启用插件的公开契约导入。两者**应该**互相覆盖以下"关键名词":

- `geography.initialValue.regions[].name`
- `factions.initialValue[].name`(至少 major)
- `powerSystem.initialValue.tiers[].name`
- 至少 1 条 major `history[]`
- `startingConditions.openingScenario` 提到的 NPC、地点、物品

简单 grep 即可:

```bash
node --input-type=module -e "
import { parse } from 'yaml';
import { readFileSync } from 'fs';
import { existsSync } from 'fs';
const ext = 'worlds/<id>/content/dimensions.yaml';
const rows = existsSync(ext) ? parse(readFileSync(ext,'utf-8')) : [];
const dims = Object.fromEntries((Array.isArray(rows) ? rows : []).map((r) => [r.key, r.value]));
const lore = readFileSync('worlds/<id>/WORLD.md','utf-8');
const i18n = (v) => typeof v === 'string' ? v : (v?.['zh-CN'] ?? Object.values(v ?? {})[0] ?? '');
const names = [
  ...(dims.geography?.initialValue?.regions ?? []).map(r => i18n(r.name)),
  ...(dims.factions?.initialValue ?? []).filter(f => f.influence === 'major').map(f => i18n(f.name)),
];
const missing = names.filter(n => n && !lore.includes(n));
if (missing.length){
  console.warn('WORLD.md 缺少这些关键名词的描述:', missing);
} else {
  console.log('lore coverage OK');
}
"
```

只是 warning, 不强制 exit 1 —— 世界作者可以选择性地在 lore 里聚焦某些区域,不必把 yaml 里所有名词都写进去。

---

## 游戏检查 — 真实游戏验证(发布前可选)

把世界包放进 `worlds/`，启动 `pnpm dev`（默认使用本地 SQLite，无需配置 PostgreSQL），在 UI 选这个世界跑 1-2 个 turn，看：

1. `world-init/schema-gen` 能否正确识别(或填充)世界维度
2. `narrator` 第一回合输出是否贴合 `openingScenario`
3. `/debug` 页面 → Prompt Viewer 检查 `world.lore` 段是否完整
4. 是否有 依赖契约未满足的解析诊断

不需要写测试代码,纯人工验证。

---

## 决策树

```
写完 world.yaml + WORLD.md
└─ pnpm validate:world(必做，含 v2 契约、可见域、资产编目与维度引用校验)
   └─ 准备发布?
      ├─ 是 → lore 覆盖度 grep + 真实游戏跑一回合
      └─ 否(本地测试用) → 跳过内容和游戏检查
```

角色导入还需确认角色类型和字段符合 `characterSchema`。会话可以有多个 `type: player` 的角色，绑定和当前扮演角色由座位决定，见 `docs/reference/world-model.md` 的“座位”；不要以插件私有 namespace 代替角色领域。
