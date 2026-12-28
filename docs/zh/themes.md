# 主题包与安全模式

Covel 在 `themes/<id>/`（以及 `~/.covel/packs/` 中的外部资源包）内置纯数据的结构化主题包。主题仅包含 JSON、CSS、字体与图片，绝不包含脚本。由于主题样式表在应用自身的 Tailwind `@layer utilities` 之后以**非分层（unlayered）**方式加载，任意主题都可以干净地重塑界面表面、卡片、控件与版式，全程**无需使用 `!important`**。

## 内置主题包

应用内置五套手工调校的明暗双色（`dark` 与 `light`）结构化主题包，元数据均已本地化至 `en`、`zh`、`ja` 与 `ru`：

| 主题 ID | 名称 | 绑定世界 | 声明式 `settings` |
| --- | --- | --- | --- |
| `default` | 工作室（Studio） | *（默认 / 回退主题）* | `accent`（`violet`/`ocean`/`emerald`/`amber`）、`density`（`comfortable`/`compact`/`spacious`）、`stageFraming`（`card`/`cinematic`/`minimal`）、`homeLayout`（`cinema`/`editorial`/`workbench`） |
| `ink-mist` | 水墨云雾（Ink & Mist） | `mistport` | `proseIndent`（布尔）、`inkTone`（`teal`/`slate`/`sepia`）、`marginalia`（布尔） |
| `lantern-chronicle` | 提灯纪事（Lantern Chronicle） | `lantern-barrow` | `chronicleRules`（布尔）、`lanternGlow`（`0..35%`）、`parchmentTone`（`ember`/`oak`/`moss`） |
| `midnight-dossier` | 午夜档案（Midnight Dossier） | `last-train` | `signalAccent`（`amber`/`cyan`/`crimson`）、`gridTexture`（布尔）、`cornerStyle`（`sharp`/`crisp`/`soft`） |
| `breeze-stage` | 海风舞台（Breeze Stage） | `haruka-academy` | `glassBlur`（`0..32px`）、`sceneryDim`（`10..75%`）、`dialogueFrame`（`glass`/`cinema`/`ribbon`） |

每个世界主题都配有独立的首页层级、阅读排版、选项形态、舞台画框与克制的环境动效（`ink-mist` 为双栏编辑版式配 `mist-drift`；`lantern-chronicle` 为双线跑团纪事配 `lantern-flicker`；`midnight-dossier` 为调度工作台与时间线轨道配 `signal-pulse`；`breeze-stage` 为影院磨砂视觉小说舞台配 `breeze-shimmer`）。

## 包结构与声明式 `settings`

每个主题目录包含 `theme.json`、`theme.css` 以及可选的本地图片/字体文件（通过 `/themes/<id>/<file>` 提供服务）：

```json
{
  "title": { "en": "Lantern Chronicle", "zh": "提灯纪事", "ja": "灯火年代記", "ru": "Хроника фонаря" },
  "modes": ["dark", "light"],
  "settings": {
    "lanternGlow": {
      "type": "number",
      "label": { "en": "Lantern glow warmth", "zh": "灯火晕染强度" },
      "min": 0, "max": 35, "step": 1, "unit": "%", "default": 18,
      "cssVar": "--theme-glow"
    },
    "chronicleRules": {
      "type": "boolean",
      "label": { "en": "Double-rule chronicle borders", "zh": "双线纪事装饰框" },
      "default": true,
      "attr": "data-theme-rules"
    }
  }
}
```

- **`modes`**：可选数组，取值 `"dark"` / `"light"`（默认 `["dark"]`，首项为默认模式）。
- **`settings`**：可选映射，最多声明 **32** 个控件（键名满足 `/^[a-z][a-zA-Z0-9-]{0,31}$/`，拒绝原型保留键，且目标唯一）。每项需要本地化的 `label`、可选 `description`，以及在 `<html>` 上的**唯一一个** DOM 目标：
  - `cssVar`：`/^--theme-[a-z0-9-]{1,40}$/`
  - `attr`：`/^data-theme-[a-z0-9-]{1,40}$/`
- **支持的类型**：
  - `boolean`：`default`（`true`/`false`，写入为 `"true"`/`"false"`）。
  - `number`：有限数值 `min`、`max`、`default`（`min <= default <= max`），可选正数 `step`（以 `0` 为原点对齐，未对齐的默认值或覆盖项会被忽略/拒绝），可选 `unit`（`""`、`"px"`、`"rem"`、`"em"`、`"%"`）。
  - `enum`：`options`（1–32 个唯一标识符 `/^[a-z0-9-]{1,32}$/`）、`default` 与可选本地化 `optionLabels`。
  - `color`：安全 CSS 颜色（`#rgb`、`#rrggbb`、数值型 `rgb()`/`hsl()`；拒绝 URL 与任意 CSS 语法）。
- 全局设置与对局设置界面会通过紧凑的 `SchemaForm` 自动渲染主题 `settings`，提供实时 DOM 预览与按作用域重置，无需为任何主题编写专属前端代码。

## 世界绑定、作用域覆盖与回退

- **世界绑定（`world.json`）**：世界包可声明 `"theme": "<id>"`、可选 `"style": "style.css"`（仅文件名，在主题激活时追加加载），以及可选 `"themeSettings": { ... }`（最多 32 项，按绑定主题声明的 `settings` 校验）：

```json
{
  "theme": "lantern-chronicle",
  "style": "style.css",
  "themeSettings": { "chronicleRules": true, "lanternGlow": 22, "parchmentTone": "ember" }
}
```

- **作用域覆盖（全局 / 当前世界 / 当前存档）**：玩家可以在全局、单个世界或单个存档层级分别覆盖主题、明暗模式、排版/配色参数（`font`、`fontSize`、`lineHeight`、`spacing`、`ground`、`surface`、`text`、`accent`）以及声明式 `themeSettings`。优先级从宽到窄依次为：
  1. 主题与明暗模式：全局 → 当前世界 → 当前存档（选择自定义主题时同时携带基座与模式）。当世界或存档作用域覆盖了 `mode` 时，在**通用**设置或顶栏切换明暗会自动更新当前生效作用域；在**外观**中可随时将作用域重置回继承。
  2. 声明式 `themeSettings`：`theme.json` 默认值 → `world.json` 的 `themeSettings`（绑定主题生效时）→ 全局 → 当前世界 → 当前存档（子作用域仅保存被覆盖的键，父级调整仍可级联生效）。
- **排版保留与缺失回退**：切换主题时会清除原主题的颜色覆盖，但保留玩家的排版覆盖（`font`、`fontSize`、`lineHeight`、`spacing`）。若主题 ID 缺失或已被删除，应用会自动回退到 `default` 并给出一次性提示。
- **自定义主题**：玩家可以在**设置 → 外观**中以纯 JSON（`covelTheme: 1`）保存、导出和导入自定义主题。导入过程严格校验令牌，拒绝脚本、`@import`、外部 `url()` 与 `data:` URI。

## CSS 令牌与全站 `data-slot` 契约

每个可见 UI 原语与功能容器都带有语义化 `data-slot="..."` 属性，使用语义 CSS 令牌（禁止硬编码色值或阻塞覆盖的内联样式），插件输出内容统一标注 `data-plugin="<id>"`。

- **核心设计令牌**：
  - 表面与边框：`--ground`、`--page-bg`、`--surface`、`--raised`、`--dialog-bg`、`--rail-bg`、`--header-bg`、`--input-bg`、`--hover-bg`、`--line`、`--line-strong`、`--scrim`、`--home-scrim`、`--thumb-scrim`、`--focus-ring`、`--shadow-sm`、`--shadow-md`、`--shadow-lg`、`--card-shadow`。
  - 文字与语义强调色：`--text`、`--muted`、`--accent`、`--accent-2`、`--accent-bg`、`--on-accent`、`--em-color`、`--fill`、`--track`、`--good`、`--warn`、`--danger`、`--said-bg`、`--said-line`。
  - 排版、布局与动效：`--sans`、`--serif`、`--display`、`--mono`、`--font-ui`、`--font-story`、`--font-mono`、`--story-font`、`--story-size`、`--story-leading`、`--story-gap`、`--story-width`、`--measure`、`--panel-width`、`--gutter`、`--radius-sm`、`--radius`、`--radius-lg`、`--dur-fast`、`--dur-base`、`--dur-slow`、`--dur-overlay`、`--ease-out`。
- **舞台令牌（`--stage-*`）**：`--stage-radius`、`--stage-border`、`--stage-scrim`、`--stage-hud-bg`、`--stage-hud-border`、`--stage-hud-text`、`--stage-hud-blur`、`--stage-box-bg`、`--stage-box-border`、`--stage-box-blur`、`--stage-box-text`、`--stage-box-radius`、`--stage-box-shadow`、`--stage-speaker-bg`、`--stage-speaker-text`。
- **首页布局与环境动效**：`web-ui/src/index.css` 在 `@layer components` 中通过 `html[data-theme-home-layout="cinema"|"editorial"|"workbench"]` 定义了三套基础首页布局（对应 `default` 的 `homeLayout`，默认 `cinema`）。由于主题样式表非分层加载，主题包无需 `!important` 即可定制首页网格（`home-view`、`home-backdrop`、`home-status`、`home-hero`、`home-hero-media`、`home-hero-body`、`home-worlds`、`home-saves`）。主题中的环境 `@keyframes` 动画只能动画化 `transform` 与 `opacity`，且必须在 `@media (prefers-reduced-motion: reduce)` 下关闭。
- **文档与状态属性**：`html[data-mode="dark"|"light"]`、`html[data-theme="<id>"]`、`html[data-state="working"|"choice"|"failed"|"idle"]`、`html[data-width="narrow"|"normal"|"wide"]`、`html[data-safe-mode="1"]`、`html[data-theme-*]`、`[data-trend="up"|"down"]`，以及 `[data-plugin="<id>"]`（需保持未知插件可见并保留计量条内的原生 `<progress>`）。

| 区域 | `data-slot` 钩子（与 `web-ui/src/` 同步校验） |
| --- | --- |
| **外框、导航与命令面板** | `shell`, `backdrop`, `desktop-rail`, `mobile-nav`, `topbar`, `sound-toggle`, `docs-link`, `github-link`, `command-palette`, `command-palette-group`, `command-palette-item`, `command-palette-empty`, `not-found-view`, `not-found-path`, `not-found-home` |
| **首页、世界与引导** | `home`, `home-view`, `home-backdrop`, `home-status`, `home-hero`, `home-hero-media`, `home-hero-body`, `home-cast`, `home-cast-item`, `home-worlds`, `world-selector`, `world-card`, `world-card-media`, `world-card-label`, `world-problem`, `getting-ready`, `ready-radiogroup`, `home-saves`, `saves-list`, `save-row`, `fork-lineage`, `model-guide`, `model-config-error`, `no-model-banner`, `start-error`, `restore-error`, `onboarding-trigger`, `onboarding-wizard`, `onboarding-step-lang`, `onboarding-step-model`, `onboarding-step-theme` |
| **对局、正文、Markdown 与媒体** | `game-layout`, `reading-column`, `reading-scene`, `scene-foreground`, `status-summary`, `story-feed`, `prose-block`, `said-block`, `reasoning-disclosure`, `turn-actions`, `alt-replies-btn`, `fork-step-btn`, `fork-save-item`, `history-trigger`, `history-dialog`, `focus-area`, `ideas-bar`, `choice-list`, `choice-btn`, `editing-banner`, `draft-undo-bar`, `composer-dock`, `composer`, `composer-input`, `composer-send`, `md-table`, `md-code-block`, `md-link`, `md-blocked-link`, `media-view`, `media-image`, `media-audio`, `media-video`, `media-web`, `media-lightbox`, `lightbox-trigger`, `lightbox-image`, `lightbox-zoom-in`, `lightbox-zoom-out`, `lightbox-zoom-level`, `lightbox-reset` |
| **插件表单（`FormBlock`）** | `form-block`, `point-buy`, `point-buy-row`, `budget-badge`, `score-modifier`, `form-field`, `form-unsolvable`, `form-reset`, `form-auto-fill`, `form-clear`, `form-submit` |
| **视觉小说舞台** | `stage`, `stage-viewport`, `stage-backdrop`, `stage-cast`, `stage-actor`, `stage-sprite`, `stage-portrait`, `stage-dialogue`, `stage-nameplate`, `stage-speaker`, `stage-topbar`, `stage-controls`, `stage-immersive-toggle` |
| **侧栏与浮动面板** | `side-panel`, `side-resize-handle`, `side-tabs`, `tab-unread`, `side-card`, `card-row`, `panel-pop-out`, `floating-panel`, `floating-panel-header`, `floating-panel-drag`, `floating-panel-body`, `floating-panel-reset`, `floating-panel-dock`, `floating-panel-resize`, `floating-placeholder`, `relations-graph`, `relations-zoom-controls`, `graph-zoom-in`, `graph-zoom-out`, `graph-zoom-level`, `graph-fit`, `relations-expand`, `relations-dialog`, `relations-loading`, `relations-error`, `studio-theme-preview` |
| **世界创作与编辑器** | `world-author`, `author-error`, `world-editor`, `world-editor-dialog`, `editor-language`, `editor-status` |
| **全局设置与对局设置** | `appearance-tab`, `appearance-scope`, `appearance-mode`, `appearance-preview`, `theme-settings-section`, `game-theme-settings`, `provider-presets`, `test-decision-btn`, `import-category-picker`, `dev-trace-toggle`, `dev-trace-detail`, `schema-form` |
| **更新日志** | `release-notes`, `release-nav`, `release-body` |
| **组件库与浮层** | `number-stepper`, `number-stepper-input`, `number-stepper-hint`, `segmented-control`, `segmented-control-item`, `action-bar`, `action-bar-start`, `action-bar-dirty`, `action-bar-end`, `secret-input`, `search-field`, `keycap`, `setting-row`, `panel-section`, `surface-card`, `meter-bar`, `empty-state`, `confirm-dialog`, `confirm-overlay`, `dialog-content`, `sheet-content`, `toast`, `toast-viewport`, `error-overlay` |
| **底层 UI 原语（Radix / shadcn）** | `alert`, `alert-title`, `badge`, `button`, `collapsible`, `collapsible-trigger`, `collapsible-content`, `dialog`, `dialog-overlay`, `dialog-header`, `dialog-footer`, `dialog-title`, `dialog-description`, `dialog-close`, `dropdown-menu`, `dropdown-menu-trigger`, `dropdown-menu-content`, `dropdown-menu-item`, `dropdown-menu-separator`, `input`, `label`, `progress`, `scroll-area`, `select`, `select-trigger`, `select-value`, `select-content`, `select-item`, `separator`, `sheet`, `sheet-overlay`, `sheet-header`, `sheet-title`, `sheet-description`, `sheet-close`, `slider`, `slider-track`, `slider-range`, `slider-thumb`, `switch`, `switch-thumb`, `tabs`, `tabs-list`, `tabs-trigger`, `tabs-content`, `textarea` |
| **安全模式与自救** | `safe-mode-banner`, `theme-trial-banner`, `public-notice`, `public-notice-commit`, `public-notice-dismiss`, `settings-trigger` |

## 四层零代码主题安全模式与自救

任何外部或自定义主题都无法把玩家锁死在不可用的界面里：

1. **URL 安全模式（`?safe=1` 或 `?safe=true`）**：启动时移除外部/自定义主题和世界的 `<link data-theme>` 标签并清除覆盖项（`html[data-safe-mode="1"]`），顶部显示 `[data-slot="safe-mode-banner"]`，可直接一键重置为 `default`、打开设置或退出安全模式。
2. **键盘紧急逃生**：在文本输入框或可编辑区域之外，**2 秒内连按 5 次 `Escape`** 会立即触发安全模式，卸载外部/自定义主题样式表与覆盖项，并弹出自救横幅。
3. **15 秒确认或自动回滚试用**：切换到任意外部主题包（`!builtin`）或保存自定义主题时，会出现带 15 秒倒计时的 `[data-slot="theme-trial-banner"]` 供点击**保留**或**恢复**；倒计时归零自动回滚到上一个安全主题。内置主题直接生效，不弹倒计时。
4. **300ms DOM 可见性哨兵**：应用外部或自定义主题 300ms 后，客户端自动检测 `<main>` 与 `[data-slot="settings-trigger"]`。若任一元素被隐藏（`display: none`、`visibility: hidden`、`opacity < 0.05`）、坍缩（小于 `8×8px`）或被推离视口，应用会立即卸载该主题、回滚至 `default`、进入安全模式并给出恢复提示。
