# 主题包与安全模式

主题包位于 `themes/<id>/`（或 `~/.covel/packs/`），只包含 JSON、CSS、字体与图片，绝不包含脚本。由于主题样式表在 Tailwind `@layer utilities` 之后以**非分层（unlayered）**方式加载，任意主题都可以干净地重塑布局、排版与界面表面，全程**无需使用 `!important`**。

## 内置主题包

内置六套明暗双色（`dark` 与 `light`）主题包，元数据均已本地化至 `en`、`zh`、`ja` 与 `ru`：

| 主题 ID | 名称 | 绑定世界 | 声明式 `settings` |
| --- | --- | --- | --- |
| `default` | 工作室（Studio） | *（安全模式 / 回退主题）* | `accent`（`violet`/`ocean`/`emerald`/`amber`）、`density`（`comfortable`/`compact`/`spacious`）、`stageFraming`（`card`/`cinematic`/`minimal`）、`homeLayout`（`cinema`/`editorial`/`workbench`） |
| `gallery` | 画廊（Gallery） | *（全局与公开体验默认主题）* | `tone`（`monochrome`/`coastal`/`limestone`/`iron`/`slate`）、`glassBlur`（`0..32px`）、`sceneryBackdrop`（布尔） |
| `ink-mist` | 水墨云雾（Ink & Mist） | `mistport` | `proseIndent`（布尔）、`inkTone`（`teal`/`slate`/`sepia`）、`marginalia`（布尔） |
| `lantern-chronicle` | 提灯纪事（Lantern Chronicle） | `lantern-barrow` | `chronicleRules`（布尔）、`lanternGlow`（`0..35%`）、`parchmentTone`（`ember`/`oak`/`moss`） |
| `midnight-dossier` | 午夜档案（Midnight Dossier） | `last-train` | `signalAccent`（`amber`/`cyan`/`crimson`）、`gridTexture`（布尔）、`cornerStyle`（`sharp`/`crisp`/`soft`） |
| `breeze-stage` | 海风舞台（Breeze Stage） | `haruka-academy` | `glassBlur`（`0..32px`）、`sceneryDim`（`10..75%`）、`dialogueFrame`（`glass`/`cinema`/`ribbon`） |

每个世界主题都配有独立的首页层级、阅读排版、选项形态、舞台画框与克制的环境动效（`ink-mist` 编辑双栏配 `mist-drift`、`lantern-chronicle` 双线跑团纪事配 `lantern-flicker`、`midnight-dossier` 调度工作台配 `signal-pulse`、`breeze-stage` 影院磨砂舞台配 `breeze-shimmer`）。

## 包结构与声明式 `settings`

每个主题目录包含 `theme.json`、`theme.css` 与可选的图片/字体文件（通过 `/themes/<id>/<file>` 分发）：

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

- **`modes`**：可选 `"dark"` / `"light"` 数组（默认 `["dark"]`，首项为默认模式）。
- **`settings`**：最多 **32** 个声明式控件（键名 `/^[a-z][a-zA-Z0-9-]{0,31}$/`，拒绝原型保留键，目标唯一）。每项需要本地化 `label`、可选 `description`，以及在 `<html>` 上的**唯一一个**目标：`cssVar`（`/^--theme-[a-z0-9-]{1,40}$/`）或 `attr`（`/^data-theme-[a-z0-9-]{1,40}$/`）。
- **控件类型**：`boolean`（`"true"`/`"false"`）、`number`（有限 `min`/`max`/`default`，可选对齐原点 `0` 的 `step` 与单位 `""|"px"|"rem"|"em"|"%"`）、`enum`（`1..32` 个唯一标识符及可选 `optionLabels`）、`color`（`#rgb`、`#rrggbb`、数值型 `rgb()`/`hsl()`）。
- 全局设置与对局设置会通过 `SchemaForm` 自动渲染 `settings`，支持实时预览与按作用域重置，无需任何定制前端代码。

## 世界绑定、作用域覆盖与自定义主题

在 `world.json` 中绑定主题：

```json
{
  "theme": "lantern-chronicle",
  "style": "style.css",
  "themeSettings": { "chronicleRules": true, "lanternGlow": 22, "parchmentTone": "ember" },
  "themePresets": { "gallery": { "tone": "limestone" } }
}
```

- **覆盖优先级**（从宽到窄）：
  1. 主题与明暗模式：全局 → 当前世界 → 当前存档。切换明暗会自动更新当前生效的覆盖作用域；在**外观**中可随时重置回继承。
  2. 声明式 `themeSettings`：`theme.json` 默认值 → `world.json` `themePresets[<当前主题>]` 与 `themeSettings`（当前主题激活时）→ 全局 → 当前世界 → 当前存档。
- **排版保留与回退**：切换主题时会清除原主题配色覆盖，保留排版覆盖（`font`、`fontSize`、`lineHeight`、`spacing`）。主题 ID 缺失时自动回退至 `default` 并提示一次。
- **自定义主题**：在**设置 → 外观**中以纯 JSON（`covelTheme: 1`）保存、导出和导入，严格拒绝脚本、`@import`、外部 `url()` 与 `data:` URI。

## CSS 令牌与 `data-slot` 契约

所有可见 UI 原语与功能容器都带有语义 `data-slot="..."` 属性并使用 CSS 令牌；插件块标注 `data-plugin="<id>"`（需保持未知插件可见并保留计量条内的原生 `<progress>`）。环境 `@keyframes` 动画只能修改 `transform`/`opacity`，且必须在 `@media (prefers-reduced-motion: reduce)` 下关闭。

- **表面与边框令牌**：`--ground`、`--page-bg`、`--surface`、`--raised`、`--dialog-bg`、`--rail-bg`、`--header-bg`、`--input-bg`、`--hover-bg`、`--line`、`--line-strong`、`--scrim`、`--home-scrim`、`--thumb-scrim`、`--focus-ring`、`--shadow-sm`、`--shadow-md`、`--shadow-lg`、`--card-shadow`。
- **文字与语义色令牌**：`--text`、`--muted`、`--accent`、`--accent-2`、`--accent-bg`、`--on-accent`、`--em-color`、`--fill`、`--track`、`--good`、`--warn`、`--danger`、`--said-bg`、`--said-line`。
- **排版、布局与动效**：`--sans`、`--serif`、`--display`、`--mono`、`--font-ui`、`--font-story`、`--font-mono`、`--story-font`、`--story-size`、`--story-leading`、`--story-gap`、`--story-width`、`--measure`、`--panel-width`、`--gutter`、`--radius-sm`、`--radius`、`--radius-lg`、`--dur-fast`、`--dur-base`、`--dur-slow`、`--dur-overlay`、`--ease-out`。
- **舞台令牌（`--stage-*`）**：`--stage-radius`、`--stage-border`、`--stage-scrim`、`--stage-hud-bg`、`--stage-hud-border`、`--stage-hud-text`、`--stage-hud-blur`、`--stage-box-bg`、`--stage-box-border`、`--stage-box-blur`、`--stage-box-text`、`--stage-box-radius`、`--stage-box-shadow`、`--stage-speaker-bg`、`--stage-speaker-text`。
- **文档状态属性**：`html[data-mode="dark"|"light"]`、`html[data-theme="<id>"]`、`html[data-theme-home-layout="cinema"|"editorial"|"workbench"]`、`html[data-state="working"|"choice"|"failed"|"idle"]`、`html[data-width="narrow"|"normal"|"wide"]`、`html[data-safe-mode="1"]`、`html[data-theme-*]`、`[data-trend="up"|"down"]`、`[data-plugin="<id>"]`。

| 区域 | `data-slot` 钩子（与 `web-ui/src/` 同步校验） |
| --- | --- |
| **外框、导航与命令面板** | `shell`, `backdrop`, `desktop-rail`, `mobile-nav`, `topbar`, `sound-toggle`, `docs-link`, `github-link`, `command-palette`, `command-palette-group`, `command-palette-item`, `command-palette-empty`, `not-found-view`, `not-found-path`, `not-found-home` |
| **首页、世界与引导** | `home`, `home-view`, `home-backdrop`, `home-status`, `home-hero`, `home-hero-media`, `home-hero-body`, `home-cast`, `home-cast-item`, `home-gallery-controls`, `home-worlds`, `world-selector`, `world-card`, `world-card-media`, `world-card-label`, `world-problem`, `getting-ready`, `getting-ready-panel`, `ready-radiogroup`, `home-saves`, `saves-list`, `save-row`, `fork-lineage`, `model-guide`, `model-config-error`, `no-model-banner`, `start-error`, `restore-error`, `onboarding-trigger`, `onboarding-wizard`, `onboarding-step-lang`, `onboarding-step-model`, `onboarding-step-theme` |
| **对局、正文、Markdown 与媒体** | `game-layout`, `reading-column`, `reading-scene`, `scene-foreground`, `status-summary`, `story-feed`, `prose-block`, `said-block`, `reasoning-disclosure`, `turn-actions`, `alt-replies-btn`, `fork-step-btn`, `fork-save-item`, `history-trigger`, `history-dialog`, `focus-area`, `ideas-bar`, `choice-list`, `choice-btn`, `choice-grid`, `choice-hand`, `choice-map`, `choice-node`, `editing-banner`, `draft-undo-bar`, `composer-dock`, `composer`, `composer-input`, `composer-send`, `md-table`, `md-code-block`, `md-link`, `md-blocked-link`, `media-view`, `media-image`, `media-audio`, `media-video`, `media-web`, `media-lightbox`, `lightbox-trigger`, `lightbox-image`, `lightbox-zoom-in`, `lightbox-zoom-out`, `lightbox-zoom-level`, `lightbox-reset` |
| **插件表单（`FormBlock`）** | `form-block`, `point-buy`, `point-buy-row`, `budget-badge`, `score-modifier`, `form-field`, `form-unsolvable`, `form-reset`, `form-auto-fill`, `form-clear`, `form-submit` |
| **视觉小说舞台** | `stage`, `stage-viewport`, `stage-backdrop`, `stage-cast`, `stage-actor`, `stage-sprite`, `stage-portrait`, `stage-dialogue`, `stage-nameplate`, `stage-speaker`, `stage-topbar`, `stage-controls`, `stage-immersive-toggle` |
| **侧栏与浮动面板** | `side-panel`, `side-resize-handle`, `side-tabs`, `tab-unread`, `side-card`, `card-row`, `panel-pop-out`, `floating-panel`, `floating-panel-header`, `floating-panel-drag`, `floating-panel-body`, `floating-panel-reset`, `floating-panel-dock`, `floating-panel-resize`, `floating-placeholder`, `relations-graph`, `relations-zoom-controls`, `graph-zoom-in`, `graph-zoom-out`, `graph-zoom-level`, `graph-fit`, `relations-expand`, `relations-dialog`, `relations-loading`, `relations-error`, `studio-theme-preview`, `studio-world-workbench`, `studio-visual-panel`, `studio-world-preview`, `studio-file-editor`, `studio-book-drawer` |
| **世界创作与编辑器** | `world-author`, `author-error`, `world-editor`, `world-editor-dialog`, `editor-language`, `editor-status` |
| **全局设置与对局设置** | `appearance-tab`, `appearance-scope`, `appearance-mode`, `appearance-preview`, `theme-settings-section`, `game-theme-settings`, `provider-plugins`, `provider-presets`, `test-decision-btn`, `import-category-picker`, `dev-trace-toggle`, `dev-trace-detail`, `schema-form` |
| **更新日志** | `release-notes`, `release-nav`, `release-body` |
| **组件库与浮层** | `number-stepper`, `number-stepper-input`, `number-stepper-hint`, `segmented-control`, `segmented-control-item`, `action-bar`, `action-bar-start`, `action-bar-dirty`, `action-bar-end`, `secret-input`, `search-field`, `keycap`, `setting-row`, `panel-section`, `surface-card`, `meter-bar`, `empty-state`, `confirm-dialog`, `confirm-overlay`, `dialog-content`, `sheet-content`, `toast`, `toast-viewport`, `error-overlay` |
| **底层 UI 原语（Radix / shadcn）** | `alert`, `alert-title`, `badge`, `button`, `collapsible`, `collapsible-trigger`, `collapsible-content`, `dialog`, `dialog-overlay`, `dialog-header`, `dialog-footer`, `dialog-title`, `dialog-description`, `dialog-close`, `dropdown-menu`, `dropdown-menu-trigger`, `dropdown-menu-content`, `dropdown-menu-item`, `dropdown-menu-separator`, `input`, `label`, `progress`, `scroll-area`, `select`, `select-trigger`, `select-value`, `select-content`, `select-group`, `select-label`, `select-item`, `separator`, `sheet`, `sheet-overlay`, `sheet-header`, `sheet-title`, `sheet-description`, `sheet-close`, `slider`, `slider-track`, `slider-range`, `slider-thumb`, `switch`, `switch-thumb`, `tabs`, `tabs-list`, `tabs-trigger`, `tabs-content`, `textarea` |
| **安全模式与自救** | `safe-mode-banner`, `theme-trial-banner`, `public-notice`, `public-notice-commit`, `public-notice-dismiss`, `settings-trigger` |

## 四层零代码安全模式与自救

外部或自定义主题绝不会把玩家锁死在坏掉的界面里：

1. **URL 安全模式（`?safe=1` 或 `?safe=true`）**：启动时移除外部/自定义 `<link data-theme>` 样式表并清除覆盖项（`html[data-safe-mode="1"]`），弹出 `[data-slot="safe-mode-banner"]`。
2. **键盘紧急逃生**：在可编辑输入框之外，**2 秒内连按 5 次 `Escape`** 立即进入安全模式。
3. **15 秒确认或自动回滚试用**：切换外部主题（`!builtin`）或保存自定义主题时弹出带 15 秒倒计时的 `[data-slot="theme-trial-banner"]`；归零自动回滚。内置主题直接生效。
4. **300ms DOM 可见性哨兵**：应用外部或自定义主题 300ms 后检测 `<main>` 与 `[data-slot="settings-trigger"]`。若被隐藏（`display: none`、`visibility: hidden`、`opacity < 0.05`）、坍缩（`< 8×8px`）或推出视口，立刻回滚为 `default` 并进入安全模式。
