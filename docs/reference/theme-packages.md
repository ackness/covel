# 主题包

主题包决定 Covel 界面的样子：颜色、字体、圆角，以及导航和面板怎么摆。这一页是主题包的正式契约，列出它的文件格式、每个字段、可以覆盖的变量和可以用的类名。

它面向两类读者：

- 想稳定分发主题包的高级玩家
- 维护 Covel 前端主题系统的开发者

想一步步做出第一个主题，先看[做一个主题](../recipes/themes.md)。

本页会反复用到三个词：

- **token**：主题可以改的一个 CSS 变量，例如 `--color-background`。
- **hook**：框架放在界面元素上的固定类名，例如 `.ui-composer`。主题用它给某一块单独写样式。
- **布局**：结构上的选择，例如导航在顶部还是左侧。

## 1. 主题系统入口

主题系统由这几部分组成：

| 部分                | 位置                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 运行时注册表        | `apps/web/src/theme-system/registry.ts`                                                                                            |
| 运行时样式注入      | `apps/web/src/theme-system/runtime.ts`                                                                                             |
| 导入解析            | `apps/web/src/theme-system/validate.ts`                                                                                            |
| 持久化              | `apps/web/src/theme-system/storage.ts`                                                                                             |
| 内置主题包          | `apps/web/src/themes/builtins/*`                                                                                                   |
| 布局预设（见 §3.1） | `layout.ts`（预设表、校验、发布到 `<html>`）· `use-theme-layout.ts`（组件读取当前布局）· 结构样式 `apps/web/src/styles/layout.css` |
| 外观工作室（见 §9） | token 覆盖 `overrides.ts` · 可编辑 token 清单 `token-schema.ts` · 另存为主题 `theme-export.ts` · 颜色工具 `color.ts`               |

当前主题和布局写在 `<html>` 元素上。切换主题就是改这些属性：

```html
<html
  data-theme="panel"
  data-scheme="dark"
  class="dark"
  data-layout="panel"
  data-nav="rail"
  data-panel-tabs="bar"
  data-backdrop="none"
  data-world-list="cards"
  data-turn-notes="inline"
></html>
```

其中：

- `ui.appearance` 这个设置保存主题包的 ID，并写成 `data-theme`。默认值是 `stage`（舞台）。已经保存的主题选择保持不变。
- 主题包的 `layout` 解析之后，写成 `data-layout` 和各个选项属性（见 §3.1）。没有单独的布局设置项：布局跟着主题包切换。
- `ui.scheme` 保存颜色模式（明 / 暗），并写成 `data-scheme` 和 Tailwind 兼容的 `.dark` 类。
- 主题包的 `schemes` 决定它支持哪些颜色模式。只支持一种模式的主题按支持的模式显示，不回写 `ui.scheme`。主题不存在时显示默认主题，设置页会说明当前回退；已保存的偏好保留到玩家重新选择。

## 2. 支持的导入格式

主题包可以是一个 CSS 文件，也可以是一个 JSON 文件。ID 不能与内置主题相同；校验失败时，界面按当前语言显示原因。

### 2.1 CSS 文件

运行时从 CSS 里找 `data-theme` 选择器，从中读出主题 ID：

```css
html[data-theme="ember"] {
  --color-background: #14171d;
}

html[data-theme="ember"].dark {
  --color-background: #090b10;
}
```

解析规则：

- 至少要出现一个 `html[data-theme="..."]` 选择器。
- 一个 CSS 文件只能声明一个主题 ID。
- 每条顶层规则都必须限定在该主题的 `data-theme` 作用域内。支持 `:is()`、`:where()` 和属性值里的逗号，只有括号和字符串外的逗号才分隔规则。
- 只有这个主题 ID 的选择器带了 `.dark`，运行时才认为它的 `schemes` 是 `["light", "dark"]`。
- 其他的 `.dark` 选择器不影响颜色模式的推断。

### 2.2 JSON 文件

JSON 结构：

```json
{
  "id": "ember",
  "label": {
    "zh-CN": "余烬",
    "en-US": "Ember"
  },
  "schemes": ["light", "dark"],
  "description": {
    "zh-CN": "深色余烬主题",
    "en-US": "A dark ember theme"
  },
  "layout": { "preset": "panel", "nav": "top" },
  "cssText": "html[data-theme=\"ember\"] { --color-background: #14171d; }"
}
```

CSS 文件里没有地方声明 `layout`，所以按 CSS 导入的主题使用 `classic` 布局。需要其他布局时用 JSON 格式。

> [!WARNING]
> **主题 CSS 是不可信内容。** 它与设置页共用一个文档，仍可改变或遮挡界面；只导入你愿意使用的主题。`@import` 被拒绝，页面 CSP 禁止从外部主机加载样式、字体和图片，包括 CSS 的 `url()`、`image-set()` 和 `@font-face`。本源、内嵌图片和本地字体仍可使用。
>
> 导入主题文件或在外观工作室提交背景时，普通 `url(https://…)` 图片先下载成内嵌数据，再保存。只接受 PNG、JPEG、WebP、GIF 和 AVIF，每张最多 5 MiB，15 秒超时。图片主机须允许跨域读取（CORS）；请求不带凭据或 referrer。下载失败则不保存本次修改。远程字体和转义形式的远程 URL 不受支持；已有主题的外链资源须重新导入图片或改成本地资源。备份和原始 JSON 不会自动下载图片，CSP 仍然生效。

## 3. JSON 字段契约

| 字段          | 类型                               | 说明                                           |
| ------------- | ---------------------------------- | ---------------------------------------------- |
| `id`          | `string`                           | 主题 ID，匹配 `/^[a-z0-9][a-z0-9-]{1,47}$/`    |
| `label`       | `string \| Record<string, string>` | 显示名称                                       |
| `schemes`     | `("light" \| "dark")[]`            | 支持的颜色模式；省略时为 `["light", "dark"]`   |
| `description` | `string \| Record<string, string>` | 可选说明                                       |
| `layout`      | `ThemeLayoutSpec`                  | 可选布局声明，见 §3.1；省略时为 `classic`      |
| `group`       | `string`                           | 可选分组 ID，格式同 `id`，见 §3.2              |
| `groupLabel`  | `string \| Record<string, string>` | 可选分组显示名，见 §3.2                        |
| `cssText`     | `string`                           | 主题 CSS 内容，必须只声明与 `id` 相同的主题 ID |

### 3.1 布局预设（`layout`）

token 和 hook 只能改外观。下面这些是结构，由主题包的 `layout` 声明：

- 导航放在哪；
- 右侧面板的页签长什么样；
- 会话怎样使用世界的美术；
- 世界列表怎么排；
- 每回合的结果放在哪。

写法是先选一个预设，再按需要覆盖单个选项：

```ts
interface ThemeLayoutSpec {
  preset?: "classic" | "book" | "stage" | "panel"; // 省略为 classic
  nav?: "top" | "rail";
  panelTabs?: "rail" | "bar";
  backdrop?: "ambient" | "scene" | "banner" | "none";
  worldList?: "covers" | "cards" | "list" | "showcase";
  turnNotes?: "fold" | "inline" | "margin";
}
```

每个选项的取值：

| 选项        | 取值       | 效果                                                                                |
| ----------- | ---------- | ----------------------------------------------------------------------------------- |
| `nav`       | `top`      | 顶部导航条                                                                          |
|             | `rail`     | 桌面宽度下改为左侧图标导航栏；窄屏仍用顶部导航条和菜单弹层                          |
| `panelTabs` | `rail`     | 右侧面板用纵向图标条切换                                                            |
|             | `bar`      | 右侧面板顶部用带文字的横向页签；放不下时可横向滚动，末尾多一个列出全部页签的按钮    |
| `backdrop`  | `ambient`  | 会话顶部一层很淡的世界图                                                            |
|             | `scene`    | 当前场景图铺满会话区（`stage.backdrop@1` 槽位，缺失时回退世界头图），正文收进右侧栏 |
|             | `banner`   | 世界图作为章节横幅放在第一条消息上方，随历史一起滚动                                |
|             | `none`     | 不显示世界图                                                                        |
| `worldList` | `covers`   | 整卡封面的世界卡片（两列）                                                          |
|             | `cards`    | 上图下文的卡片（三列），顶部有“继续上次的冒险”和搜索框；封面悬停轮播场景图          |
|             | `list`     | 一行一个世界的阅读列表                                                              |
|             | `showcase` | 选中世界的封面和场景图轮播铺满全屏，立绘排在简介下方，其他世界排成缩略图条          |
| `turnNotes` | `fold`     | 每回合的只读结果（检定、状态变化、新发现）折叠在正文下方                            |
|             | `inline`   | 最新一回合的结果默认展开，更早的仍然折叠                                            |
|             | `margin`   | 结果放在正文旁的页边栏；会话区不够宽时退回正文下方                                  |

每个预设对应的选项：

| 预设      | `nav`  | `panelTabs` | `backdrop` | `worldList` | `turnNotes` |
| --------- | ------ | ----------- | ---------- | ----------- | ----------- |
| `classic` | `top`  | `rail`      | `ambient`  | `covers`    | `fold`      |
| `book`    | `top`  | `rail`      | `banner`   | `list`      | `margin`    |
| `stage`   | `top`  | `rail`      | `scene`    | `showcase`  | `inline`    |
| `panel`   | `rail` | `rail`      | `none`     | `cards`     | `inline`    |

规则：

- **取值是固定的。** 只能用上表列出的值，对象里不允许出现不认识的键。JSON 导入时 `layout` 不合法，整个主题包被拒绝。已经存下来的主题包里不合法的 `layout` 会被丢弃，回到 `classic`。
- **结构样式认选项，不认主题。** 框架的结构样式按**选项**属性匹配（例如 `html[data-backdrop="scene"]`），不按主题 ID，也不按预设名。所以只覆盖了一个选项的自定义主题包，同样得到对应的结构。
- **给开发者。** 组件通过 `useThemeLayout()` 读取当前布局。新增一个结构选项，需要同时改三处：`layout.ts` 的枚举和预设表、使用它的组件、本节的表格。
- **另存为主题包**会带上来源主题的 `layout`。

### 3.2 风格与配色分组（`group`）

设置里的“风格方案”按 `group` 把主题包归成卡片。`group` 相同的主题包是同一个风格，每个成员是这个风格下的一种配色。没有声明 `group` 的主题包自成一个风格，分组 ID 就是它自己的 `id`。

- **每个成员仍是完整的主题包**，可以单独选中。`ui.appearance` 存的始终是主题包 ID，没有单独的“配色”设置项。
- **卡片的名字**按这个顺序取：
  1. 第一个声明了 `groupLabel` 的成员；
  2. 都没有声明时，`id` 和分组 ID 相同的那个成员的 `label`；
  3. 再没有，第一个成员的 `label`。

  内置主题排在前面，所以导入的主题包改不掉内置分组的名字。

- **配色的名字**是成员自己的 `label`。`id` 和分组 ID 相同的成员显示为“默认”。
- **卡片的缩略图、说明和布局**取当前选中的成员；都没选中时取第一个成员。框架不要求同组成员的布局一致，但同组混用不同的布局会让玩家困惑。
- **另存为主题包**会把新主题包归入来源主题的分组，作为这个风格下的一种新配色。
- **给某个风格加配色**：导入一个 `group` 指向这个风格的主题包即可，例如 `"group": "panel"`。

## 4. 内置主题包结构

内置主题目录结构：

```text
apps/web/src/themes/builtins/
  panel/
    manifest.json
    theme.css
  book/
    manifest.json
    theme.css
  stage/
    manifest.json
    theme.css
  nocturne/
    manifest.json
    theme.css
  modern/
    manifest.json
    theme.css
  paper/
    manifest.json
    theme.css
  abyss/
    manifest.json
    theme.css
  aurora/
    manifest.json
    theme.css
```

- `panel`（面板）、`book`（书卷）、`stage`（舞台）是三套带同名布局预设的“风格方案”。它们各自声明一个同名的布局预设，是写带布局的主题包时的参考实现。
- `paper` / `modern` / `abyss` / `aurora` 使用 `classic` 布局，并声明 `"group": "classic"`。在设置里，它们合成一个“经典”风格的四种配色。
- `aurora` 是效果的参考实现：玻璃拟态、流光、消息入场动画，以及 §6.6 的状态驱动特效。想写一个“花哨”的主题，直接照它写。
- `nocturne`（夜幕）是第四套风格。它以 `stage` 预设为基础，但改了大部分布局选项：左侧图标导航栏（`"nav": "rail"`）、带文字的横向面板页签（`"panelTabs": "bar"`）、世界卡片列表（`"worldList": "cards"`），场景图作为故事上方的章节横幅（`"backdrop": "banner"`），而不是铺满背景。它是动效信号的参考实现：回合阶段进度条、提交瞬间的脉冲、数值涨跌闪光，以及切到舞台视图时的斜切转场（§6.5、§6.6）。它的组件样式建立在 `stage` 之上：注册内置主题时，`builtins.ts` 的 `inheritThemeCss` 把 `stage` 的规则改成 `nocturne` 作用域放在前面，`nocturne/theme.css` 只写不同的部分，所以修正 `stage` 的样式会同时作用于夜幕。导入的主题包没有这种继承，需要写全自己的 CSS。

`aurora` 的流光是这样做的：用 `transform` 旋转一个静态的渐变图层。图层的尺寸按视口对角线加上模糊的留白来定，所以旋转时横屏竖屏都盖得住。它不逐帧修改渐变的角度，这样滚动时浏览器不必反复重新绘制。

`manifest.json` 结构：

```json
{
  "id": "paper",
  "source": "builtin",
  "schemes": ["light", "dark"],
  "group": "classic"
}
```

带布局的内置主题在 manifest 里多一个 `layout` 字段，例如 `"layout": { "preset": "book" }`。

## 5. 共享 token 契约

导入和另存为主题时，界面检查各个声明模式的正文、次要文字与背景，以及按钮文字与按钮底色。正文和按钮建议至少 4.5:1，次要文字至少 3:1。低于建议值只提示，不拒绝启用；缺失或无法解析的颜色显示“无法测量”。这只是纯色 token 检查，不代表图片、透明叠层和视觉效果都已通过可读性验证。

内置主题的这些固定色对有回归测试；名称、说明和分组名来自 Web catalog 的 `appearance.builtinThemes.<id>`，随界面语言变化。

主题包最核心的工作是覆盖语义 token。下面按类别列出全部 token。

### 5.1 颜色 token

- `--color-background`
- `--color-foreground`
- `--color-card`
- `--color-card-foreground`
- `--color-popover`
- `--color-popover-foreground`
- `--color-primary`
- `--color-primary-foreground`
- `--color-secondary`
- `--color-secondary-foreground`
- `--color-muted`
- `--color-muted-foreground`
- `--color-accent`
- `--color-accent-foreground`
- `--color-destructive`
- `--color-destructive-foreground`
- `--color-border`
- `--color-input`
- `--color-ring`

### 5.2 表面 token

- `--surface-page`
- `--surface-story`：`backdrop: "scene"` 时故事栏的底色；未声明时使用布局样式中的回退色。
- `--surface-session`：游戏中央面板的底色。没有设置时用 `--surface-page`。可以用半透明色，让底层的主题流光透出来。
- `--surface-rail`
- `--surface-inset`
- `--surface-elevated`
- `--surface-dialog`
- `--surface-player`
- `--surface-empty`
- `--border-subtle`

主题只使用上面的 token。自定义主题中的 `--surface-app`、`--surface-panel`、`--surface-panel-strong` 分别改为 `--surface-page`、`--surface-rail`、`--surface-elevated`。明暗切换由 SettingsStore 订阅调用 `applyColorScheme`，不再另设主题 provider 或 `covel:scheme` 存储键。

### 5.3 规则与强调 token

- `--rule-color`
- `--rule-strong-color`
- `--rule-style`
- `--rule-thickness`
- `--rule-strong-thickness`
- `--accent-primary`
- `--accent-secondary`
- `--accent-warning`
- `--accent-danger`
- `--accent-success`

### 5.4 圆角、布局与氛围 token

- `--radius-card`
- `--radius-control`
- `--radius-dialog`
- `--radius-chip`
- `--panel-header-height`
- `--panel-section-padding-x`
- `--panel-section-padding-y`
- `--composer-max-width`
- `--session-column-max-width`
- `--ambience-image`
- `--ambience-blend`
- `--ambience-opacity`
- `--noise-image`
- `--noise-opacity`

### 5.5 字体与排版 token

先说可以用哪些字体：

- **中文字体用系统自带的**，例如 `"PingFang SC"`、`"Microsoft YaHei"`、`"Songti SC"`。应用不从字体服务加载中文网络字体：它们体积大，加载过程中会让整页文字反复重排，字体服务连不上时还会拖慢首屏。
- **随应用打包的拉丁字体**：`"Inter"`、`"Fraunces"`、`"Newsreader"`、`"Geist"` 和 `"Geist Mono"`。主题包可以直接在字体栈里写这些名字。
- **随应用打包的一款中文标题字体**：`"ZCOOL XiaoWei"`（站酷小薇）。主题包可以直接在字体栈里写这个名字，但不要给它设粗体，因为它只有 400 一个字重。
- **主题包不能 `@import`。** 所以字体栈里其余的中文字体都应该是系统字体，并以通用族名（`sans-serif` / `serif`）结尾。

打包字体的细节：

- 拉丁字体：SIL OFL 1.1，来自 `@fontsource-variable/*` 包，字体声明在 `apps/web/src/styles/fonts.css`。只打包了拉丁子集和内置主题用到的样式（Fraunces、Newsreader 含 400 斜体；字重是可变轴）。首屏不向任何字体服务发请求，离线和桌面端的表现一致。
- 这些字体用 `font-display: block`。本地文件几毫秒就能就绪，所以不会出现先用后备字体、再换字体的整页重排。
- `"ZCOOL XiaoWei"`：OFL 1.1，文件来自 `@fontsource/zcool-xiaowei` 依赖，按 unicode-range 切成约 90 个分片，声明在 `apps/web/src/styles/fonts-zcool-xiaowei.css`（由 `apps/web/scripts/zcool-xiaowei-faces.mjs` 生成）。只有当某个主题用到这个字体族时才会读取，而且只下载页面上实际出现的字符所在的分片。`stage` 用它做标题。

token 列表：

- `--font-sans`
- `--font-display`
- `--font-serif`
- `--font-mono`
- `--type-display`
- `--type-body`
- `--type-mono`
- `--type-meta`
- `--eyebrow-font-family`
- `--eyebrow-font-size`
- `--eyebrow-font-weight`
- `--eyebrow-letter-spacing`
- `--eyebrow-text-transform`
- `--title-font-family`
- `--title-font-style`
- `--title-font-weight`
- `--title-letter-spacing`
- `--title-text-transform`
- `--story-color`（叙事正文的颜色，默认跟随 `--color-foreground`；外观设置按明暗模式分别保存）
- `--story-font-family`
- `--story-font-size`
- `--story-line-height`
- `--story-font-weight`
- `--story-letter-spacing`
- `--story-max-width`
- `--meta-font-family`
- `--meta-font-size`
- `--meta-letter-spacing`
- `--meta-text-transform`

这些 token 作用在哪：

- 普通 Markdown 的正文、标题、强调和引用用主题的文字色；链接和行内代码用主题的主色。
- 叙事区域的正文、标题、强调和引用用 `--story-color`。
- 叙事 Markdown 的字号、行高、字重、字距和栏宽由 `--story-*` 控制。
- 样式在 `apps/web/src/styles/narrative.css`。它用不分层的规则来覆盖 Typography 在 `utilities` 层里的默认值。

### 5.6 阴影 token

- `--shadow-card`
- `--shadow-dialog`
- `--shadow-pop`

## 6. 共享语义 hook 契约

下面是框架放在界面元素上的类名。主题可以用它们给某一块单独写样式。

### 6.1 结构层

| hook                                                        | 是什么                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `.ui-app-header`                                            | 顶部导航条                                                                                                          |
| `.ui-nav-rail`                                              | `nav: "rail"` 时的左侧导航栏                                                                                        |
| `.ui-nav-item`                                              | 导航项。两种导航共用，当前项带 `aria-current="page"`                                                                |
| `.ui-session-header`                                        | 会话顶部工具条，里面的类名见下                                                                                      |
| `.ui-session-thumb`                                         | 工具条里世界名前面的世界缩略图。默认隐藏，主题用 `display: block` 打开并给出尺寸                                    |
| `.ui-panel-status`                                          | `panelTabs: "bar"` 时，右侧面板页签下方的玩家状态条，里面的类名见下                                                 |
| `.ui-panel-tabbar` / `.ui-panel-tab` / `.ui-panel-tab-icon` | `panelTabs: "bar"` 时右侧面板的页签条、页签和页签图标。当前页签带 `data-state="active"`                             |
| `.ui-panel-tab-menu`                                        | 页签放不下时，页签条末尾出现的按钮。点开是全部页签的网格                                                            |
| `.ui-scroll-fade`                                           | 放不下而横向滚动的条（页签条、世界缩略图条）。被截断的一侧渐隐，由 `data-fade-start` / `data-fade-end` 标出是哪一侧 |

没有额外说明的 hook：

- `.ui-panel-header`
- `.ui-panel-section`
- `.ui-panel-footer`
- `.ui-rule`
- `.ui-outline-rail`

`.ui-session-header` 里面：

- `.ui-session-title`：标题。`backdrop: "scene"` 且有场景名时是场景名，否则是世界名。
- `.ui-view-switch`：“阅读 / 舞台”切换，有插件页面时末尾多一个 ▾ 按钮。选中项带 `data-state="on"`。
- `.ui-session-action`：返回、设置、更多、面板开关这些按钮。
- `.ui-menu-item`：“更多”菜单里的条目。

`.ui-panel-status` 里面：

- `.ui-panel-status-name`：玩家名。
- `.ui-panel-status-title`：状态条的标题（“手记”）。默认隐藏，主题用 `display: block` 打开。

### 6.2 排版层

- `.ui-title`
- `.ui-entry-title`
- `.ui-eyebrow`
- `.ui-narrative`
- `.ui-empty-title`
- `.ui-empty-copy`

### 6.3 组件表面

- `.ui-card-surface`
- `.ui-dialog-shell`
- `.ui-input-shell`
- `.ui-chip`
- `.ui-chip-name`
- `.ui-chip-dot`

### 6.4 会话体验

| hook                                                                                                                                | 是什么                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `.ui-session-backdrop`                                                                                                              | 中央面板顶部的世界装饰图和渐隐层。可以加一层静态遮罩，让它融进半透明的底色                             |
| `.ui-session-scene-scrim`                                                                                                           | `backdrop: "scene"` 时盖在场景图上的暗化层                                                             |
| `.ui-scene-hud`                                                                                                                     | `backdrop: "scene"` 时叠在场景图左下角的在场角色和玩家状态，里面的类名见下                             |
| `.ui-chapter-banner`                                                                                                                | `backdrop: "banner"` 时第一条消息上方的章节横幅；`.ui-chapter-banner-scrim` 是图上的暗化层             |
| `.ui-status-meters`                                                                                                                 | 玩家状态量表。面板状态条和场景 HUD 共用；量表本身沿用 `.ui-meter-track` / `.ui-meter-fill`             |
| `.ui-status-items` / `.ui-status-item`                                                                                              | 玩家随身物品的列表和单个物品标签。同样两处共用                                                         |
| `.ui-panel-dialog`                                                                                                                  | 插件面板“放大”后的大对话框                                                                             |
| `.ui-summary`                                                                                                                       | 状态摘要的“标签—内容”列表：没有范围的数值属性，以及插件提供的 `session.summary@1` 条目。里面的类名见下 |
| `.ui-turn-updates`                                                                                                                  | 每回合只读结果的折叠块（`<details>`，展开时带 `[open]`）。`turnNotes: "margin"` 时它就是页边批注       |
| `.ui-choice-list` / `.ui-choice`                                                                                                    | 给玩家选的选项（插件用 `ChoiceList` / `Choice` 组件声明），里面的类名见下                              |
| `.ui-story-surface`                                                                                                                 | 消息流、待发送区和输入框的共同容器。`backdrop: "scene"` 时它就是右侧的故事栏，底色取 `--surface-story` |
| `.ui-message-row`                                                                                                                   | 带 `data-role="user" \| "assistant"`                                                                   |
| `.ui-message-role`                                                                                                                  | 消息上方的角色标签（“玩家” / “助手”）。主题可以隐藏它，或改成行内标记                                  |
| `.ui-composer`                                                                                                                      | 输入区外层                                                                                             |
| `.ui-form`、`.ui-form-header`、`.ui-form-submit`                                                                                    | 插件请玩家填写的内嵌表单（如角色创建）的外框、标题条和提交按钮；字段和步进按钮带 `.ui-input-shell`     |
| `.ui-world-heading`、`.ui-world-enter`、`.ui-world-tag`、`.ui-world-tile`、`.ui-world-row`、`.ui-world-showcase`、`.ui-world-thumb` | 世界选择页各种排法的标题、主按钮（进入或继续）、标签和条目                                             |
| `.ui-world-continue`、`.ui-world-search`                                                                                            | `worldList: "cards"` 时列表上方的“继续上次的冒险”横幅和搜索框                                          |

没有额外说明的 hook：

- `.ui-session-column`
- `.ui-player-message-row`
- `.ui-message-player`
- `.ui-message-assistant`
- `.ui-composer-frame`
- `.ui-composer-input`
- `.ui-composer-submit`

`.ui-scene-hud` 里面：

- `.ui-scene-card`：每一块半透明的底板。
- `.ui-scene-cast[data-focused="true"]`：当前焦点角色。
- `.ui-scene-speaking`：“正在说话”标记。

`.ui-summary` 里面：

- `.ui-summary-label`：标签。
- `.ui-summary-value`：内容，带 `data-tone="info" | "success" | "warning" | "danger"`。

`.ui-choice` 是一个按钮，选中时带 `data-selected="true"`。它里面依次是：

- `.ui-choice-index`：序号，默认隐藏。内容是 CSS 计数器 `ui-choice`，主题可以把它改成汉字数字或键帽。
- `.ui-choice-content`：含 `.ui-choice-title` 和 `.ui-choice-body`。
- `.ui-choice-eyebrow`：标签。它的 `data-tone` 写在 `.ui-choice` 上。

选项下方带次要动作时，外面多一层 `.ui-choice-row`，动作在 `.ui-choice-actions` 里。舞台视图决策面板里的选项另外带 `.ui-stage-choice-item`（入场动画和焦点环）。

### 6.5 细节效果

- `.ui-meter-track`：数值变化后约 1.6 秒内带 `data-trend="up" | "down"`，主题可以按方向闪一下。首次显示不算变化。
- `.ui-meter-fill`
- `.ui-pulse-dot`
- `.ui-cursor`

### 6.6 状态属性（状态驱动特效）

除了类名，框架还把当前回合的状态写在 `<html>` 上。这样纯 CSS 就能对游戏里正在发生的事做出反应：

| 属性              | 取值                                               | 含义                                        |
| ----------------- | -------------------------------------------------- | ------------------------------------------- |
| `data-turn`       | `idle` / `executing` / `waiting` / `error`         | 回合活动状态                                |
| `data-turn-stage` | `pre-turn` / `narrative` / `post-turn` / `audit`   | 回合正在跑的阶段；没有回合在跑时不出现      |
| `data-turn-ended` | `ok` / `error`                                     | 上一个回合怎样结束；下一个回合开始时移除    |
| `data-session`    | `active` / `paused` / `ended`                      | 会话生命周期                                |
| `data-view`       | `parsed` / `detailed` / `raw` / `stage` / `plugin` | 游戏页当前的主视图；插件页面统一为 `plugin` |
| `data-theme`      | 主题 ID                                            | 当前主题（作用域用）                        |
| `data-scheme`     | `light` / `dark`                                   | 当前明暗模式                                |
| `data-layout`     | 布局预设名                                         | 当前主题的布局预设                          |

布局的各个选项另有 `data-nav`、`data-panel-tabs`、`data-backdrop`、`data-world-list`、`data-turn-notes`，取值见 §3.1。

`waiting` 优先于 `executing`：回合还开着，但内核在等玩家操作（表单、选择）。这才是值得高亮的状态。

```css
/* AI 正在生成时，输入框呼吸 */
html[data-theme="my-theme"][data-turn="executing"] .ui-composer-input {
  animation: my-breathe 2.4s ease-in-out infinite;
}
```

`data-turn-ended` 在回合进行时不存在，回合结束时才出现，所以挂在它上面的一次性动画每回合正好播放一次：

```css
/* 回合提交的那一刻，输入框亮一圈 */
html[data-theme="my-theme"][data-turn-ended="ok"] .ui-composer-input {
  animation: my-commit 1s ease-out 1;
}
```

<a id="view-transitions"></a>

**视图切换转场。** 主题在自己的作用域里写 `--view-transition: on`，玩家在“阅读 / 舞台”等视图之间切换时，框架就通过浏览器的 View Transitions 完成切换。主题用 `::view-transition-old(root)` 和 `::view-transition-new(root)` 写动画，用 `data-view` 判断切到了哪个视图。没有写这个变量的主题照旧瞬间切换；浏览器不支持或玩家开启了“减少动态效果”时也瞬间切换。

```css
html[data-theme="my-theme"] {
  --view-transition: on;
}

/* 切到舞台时，新画面从左上斜切进来 */
html[data-theme="my-theme"][data-view="stage"]::view-transition-new(root) {
  animation: my-wipe 700ms cubic-bezier(0.7, 0, 0.2, 1) both;
}
```

动画请同时写 `@media (prefers-reduced-motion: reduce)` 下的关闭规则。

> [!NOTE]
> 这些属性由框架自己发布，只覆盖内核知道的状态。插件专属的状态（场景、情绪、战斗）目前不能用来驱动主题：框架不会写死插件 ID，这需要一条按能力声明的通道，现在还没有开放。

## 7. 运行时行为

导入主题时，运行时按这个顺序做：

1. 读取文件内容
2. 解析主题 ID 和 CSS
3. 验证导入格式
4. 保存到本地设置
5. 注入 `<style data-theme-style="theme-id">`
6. 重新注册到 `ui.appearance`
7. 根据 `schemes` 解析显示模式，不回写设置
8. 在设置面板和主题库中显示

## 8. 持久化行为

自定义主题保存在 `ui.customThemes` 这个设置项里。每条记录包含：

- `id`
- `label`
- `cssText`
- `schemes`
- `description`
- `layout`
- `group`
- `groupLabel`
- `importedAt`
- `fileName`

运行时把这些记录恢复成 `ThemeDefinition`，和内置主题一起排序、注册。

## 9. 外观工作室（token 覆盖 / 另存为主题）

玩家不写 CSS 也能改外观。“设置 → 常用 → 外观”为每个可调的 token 提供一个控件。哪些 token 可以改、用什么控件、有哪些预设值，由 `token-schema.ts` 的 `TOKEN_GROUPS` 定义，其中包括字体栈 `FONT_STACKS` 和氛围底纹 `AMBIENCE_PRESETS`。

**覆盖值存在哪。**

- 存在设置项 `ui.appearanceTokens` 里，形状是 `{ shared, light, dark }`。
- **颜色按明暗模式分开存；尺寸、字体、圆角在两种模式之间共用。**
- 单个值最长 2048 个字符。这是为了防止有人粘贴 data-URL 撑爆 localStorage 的配额，连累其他设置。

**覆盖是全局的，不按主题分开存。** `ui.appearanceTokens` 只有 `shared` / `light` / `dark` 三个桶。换主题之后，同一批覆盖继续叠在新主题上。想回到主题原来的样子，需要明确清除覆盖（`clearOverrides`，或逐项 `clearTokenOverride`）。

**覆盖怎样生效。**

- `applyTokenOverrides()` 把 `{...shared, ...当前 scheme}` 作为**内联 style 写到 `<html>` 上**，所以它优先于主题包的普通声明。
- 源主题里带 `!important` 的声明仍然能压过覆盖。因此可调的 token 应该避免使用 `!important`。
- 上一轮写入、这一轮已经移除的属性会被明确清掉，不留残余。
- 不合法的 CSS 值由浏览器（CSSOM）直接丢弃，结果就是回到主题自己的值。
- 写入之前经过 `isAdjustableToken` 过滤：只有 `TOKEN_GROUPS` 声明过的 token 能被覆盖。任意的 CSS 变量不能通过这条通道注入。

**控件怎样知道“没覆盖时是什么”。** `readTokenDefaults()` 临时撤下覆盖，读出主题的原值，再在同一个同步块里恢复。所以控件能显示原值，浏览器也不会画出中间的状态。

**另存为主题。** `theme-export.ts` 的 `buildThemeCss()` 接收当前的主题定义，把源 CSS 的作用域改绑到新的 ID 上，再在末尾追加一份完整的 token 快照。

- 伪元素、渐变、媒体查询、回合状态和 `@layer` 的顺序全部保留。源 CSS 里 `!important` 的优先级不变。
- `theme-css-derive.ts` 只替换选择器和动画标识符，不经过 CSSOM 重新序列化。所以当前浏览器还不支持的规则不会被丢掉。
- 动画定义、`animation` / `animation-name`，以及引用它们的自定义属性，一起改用新主题自己的动画名。
- 再次另存时，只替换末尾那份生成的快照，不会越存越多地累积源规则或动画名前缀。
- 源 CSS 和最终产物都要通过导入校验。产物不依赖原主题的 ID：可以按 §8 导出，删掉原主题后重新导入。
- `slugifyThemeId()` / `ensureThemeId()` 从名称生成主题 ID，并避开内置 ID。最终 ID 与已有自定义主题相同时，先确认覆盖；取消后保留名称、选择和覆盖值。确认期间该主题发生变化时，保存失败并提示重新检查。

**保存失败时。** 外观微调和重置都等待真实的持久化结果：

- 保存失败时显示错误，撤销这一次失败的草稿和预览，恢复已保存的值。在它之后才发起的编辑不会被旧的失败回调撤销。
- 提交正常返回、但实际被忽略时（例如长度输入是空的），也按实际保存的值重新画预览。旧的提交完成时，不覆盖后来的编辑。
- 覆盖订阅引起的回滚重绘，同样保留还在等待提交的新预览。
- 关闭面板或切换明暗模式时，仍然会提交原模式下还没保存的编辑。但迟到的回调不会重绘新的面板或新的模式。

主题库里的“应用”、导入和另存为主题，都等 `ui.appearance` 持久化完成：

- 失败时不会继续清覆盖、清名称，也不会报告“完全成功”。
- 已经保存的自定义主题记录可以保留。主题记录、选择和覆盖这三步之间，没有跨步骤的自动回滚。

## 10. 兼容性建议

想让主题包长期稳定可用，推荐这样做：

- 优先覆盖 token
- 局部视觉差异使用 `.ui-*` hook
- 亮色与暗色都提供完整的前景色和边界色
- 叙事主题显式覆盖 `--story-*` token
- 工具主题显式覆盖 `--surface-*`、`--radius-*`、`--title-*` token

<a id="10-参考示例"></a>

## 11. 参考示例

内置主题可以当作实际的参考：

- `apps/web/src/themes/builtins/modern/theme.css`
- `apps/web/src/themes/builtins/paper/theme.css`
- `apps/web/src/themes/builtins/abyss/theme.css`

## 插件提供的受限主题

`contributes.ui.theme` 发布静态主题 JSON，与本页前面的应用级导入主题不同。支持作者校验、编译、资源发布和按会话选择。此声明不启用插件，不授予服务器代码、会话读取或桥接能力，也不增加故事依赖。

```yaml
contributes:
  ui:
    theme: [./ui/reading-theme.json]
```

```json
{
  "specVersion": 1,
  "id": "reading",
  "label": "Reading room",
  "description": "Quiet colors for the story and stage text.",
  "tokens": {
    "light": { "--story-color": "#302818", "--surface-story": "#fff5dd" },
    "dark": { "--story-color": "#f5ead2", "--surface-story": "#24201a" }
  },
  "layout": { "preset": "book" },
  "css": "./ui/reading-theme.css",
  "assets": { "root": "./ui/reading-assets" }
}
```

所有对象严格拒绝未知字段。`specVersion` 省略为当前版本 1，未来版本拒绝。`id` 匹配 `^[a-z][a-z0-9-]{0,63}$`，身份由宿主绑定为 `(pluginId, id)`。`label` 必填，每个语言值最多 80 字符；可选 `description` 最多 240 字符，均只作为文本显示。作者在文件中写英文，译文放 `locales/<locale>.yaml` 的 `messages`，加载器编译为 `I18nText`，按统一规则解析，见 [i18n](./i18n.md)。

`tokens`、`layout`、`css` 至少提供一项；只有 `assets` 不算主题。各模式的 token 是非空部分映射，缺少的模式或颜色继承基础外观。`layout` 只接受 `{ preset: "classic" | "book" | "stage" | "panel" }`，不接受单项覆盖。消费方只能采用预设的 `panelTabs`、`backdrop`、`turnNotes`，保留玩家的 `nav`、`worldList`；省略时保留全部基础布局。不得修改全局 scheme 或 `ui.appearance`，不得替换 SettingsStore 或增加 ThemeProvider。

### 在会话中选择

启用提供主题的插件后，打开会话工具栏的“菜单”，在“本局主题”里选择带所属插件名称的主题，再点“应用”。即使只有一个主题，也不会自动选择。场景舞台提供可选的“舞台阅读”；社区例子见 [Reading theme probe](../../tests/third-party/theme-pack-probe/README.md)。

每个设备、每个会话最多启用一个插件主题，默认关闭。工具栏显示当前生效的主题；内容变化、所属插件不可用、读取或位图检查失败时，主题不生效，并显示原因，游戏继续。旧选择可以保留，但更新后的内容需要明确重新选择。恢复同一份可用内容时，原选择可恢复。

“恢复默认外观”在“菜单”的“本局主题”里，也出现在主题加载失败的提示卡片上，文字视图、舞台和插件页面都能使用；沉浸舞台隐藏了标题栏，先退出沉浸。它只关闭插件外观，不切换视图，不撤销页面权限，也不修改基础主题或玩家微调。新选择等设置保存成功后生效；保存失败保留草稿和上次确认的安全外观。关闭立即生效；关闭保存失败时，本次访问保持关闭并提示重启后可能恢复旧选择。可再次明确选择以重试。

保存期间重试主题列表或切换界面语言，仍会等待这次保存的结果。成功后按当前可用内容显示；失败仍提示错误，关闭失败的重启提示也会保留。

外观依次采用基础内置/导入主题、所选插件的受限配色/CSS、当前明暗模式下的玩家颜色和正文排版微调。全局 `ui.appearance`、`ui.scheme`、主题库及覆盖桶都不改写。布局只覆盖 `panelTabs`、`backdrop`、`turnNotes`，保留基础 `nav`、`worldList`；关闭或离开会话立即按最新基础外观重新解析。

正文只给宿主 Markdown 的文字叶节点标记；图片授权、来源、生图和重试按钮不在标记节点内。舞台只标记正文段落，继续按钮是兄弟节点。装饰平面位于正文内容框内，裁剪绘制且不接收点击。插件 json-render 组件，包括 `Prose` 和段落模板，不能自行指定主题标记；iframe 是独立文档。设置、审批、输入框、停止、导航和恢复栏都不继承插件配色。

故事的操作失败页脚是宿主安全提示，不是可应用插件主题的正文。聊天、舞台和历史中的页脚都位于主题标记之外，以 `data-covel-host-controls` 标记宿主归属，不继承插件调色板，也不匹配插件 CSS。即使插件主题把正文与底色设为同色，页脚仍保留宿主外观。提示的显示规则见 [UI 面板](./ui-panels.md#段落模板)。

选择以 `{ pluginId, themeId, contentHash }` 保存到设备 SettingsStore 的 `ui.sessionTheme.<sessionId>`，不保存 CSS、URL、素材或授权。会话、分支、快照不携带它；新会话/分支 ID 默认关闭。仅明确导出/导入设备设置时，它作为普通设置条目传递。校验、只读与冲突规则见 [SettingsStore](./settings-store.md)。

### 插件调色板

只接受不透明 `#rgb` / `#rrggbb`，统一展开为小写六位颜色。允许的变量只有：

```text
--color-background       --surface-page
--surface-story          --surface-elevated
--color-foreground       --story-color
--color-muted-foreground --color-border
--rule-color             --accent-primary
--color-primary-foreground
--accent-success         --accent-warning          --accent-danger
```

不得使用完整外观工作室 token 列表、透明色、`var()`、表达式或 CSS 字符串。消费方只在宿主标出的正文和装饰表面设置调色板；不得放在 `<html>` 或包含宿主控件的祖先元素上。外观顺序为基础外观、所选插件外观、适用的玩家 token 覆盖。导航、设置、审批、执行控制和返回默认界面控件必须保持独立，不得被选择、继承影响或覆盖。

### 插件 CSS 语言

只接受 `.story`、`.dialogue`、`.surface`，逗号列表中每一项都必须是其中一个完整选择器。宿主把它们编译为同一元素上的两个属性，例如 `[data-covel-theme-scope="<contentHash>"][data-covel-theme-part="story"]`，不拼接作者选择器。客户端通过同一 AST 策略重新校验，并绑定到当前宿主挂载的独立 scope；旧会话节点不能匹配新挂载。重复的合法目标会合并，避免扩大生成样式。任何组合器、额外 class、类型、ID、属性、通配符、伪类、伪元素、选择器函数或嵌套均拒绝。

<!-- prettier-ignore -->
| 目标 | 属性 | 唯一允许的值 |
| --- | --- | --- |
| 三者 | `background-color`、`border-color` | 单个 `var(--允许的调色板变量)`，无回退或嵌套 |
| story / dialogue | `color` | 同上；surface 不接受文字颜色 |
| 三者 | `border-style` | `none` / `solid` / `dashed` / `dotted` |
| 三者 | `border-width` / `border-radius` | 单个有限 `0..4px` / `0..24px` |
| story / dialogue | `font-family` | `serif` / `sans-serif` / `monospace` |
| story / dialogue | `font-weight` / `font-style` | 整数 `400..700` / `normal` 或 `italic` |
| story / dialogue | `font-size` / `line-height` / `letter-spacing` | 有限 `0.875..1.5rem` / 无单位 `1.2..2.4` / `0..0.08em` |
| surface | `background-image` | `none` 或单个经过资源校验的 `url()` |
| surface | `background-repeat` / `background-size` | `repeat` 或 `no-repeat` / `auto`、`cover` 或 `contain` |

完整样式表由 `css-tree` 解析成 AST；拒绝解析恢复、Raw / 未知节点、全部 at-rule（包括 media、supports、import、font-face、keyframes、property、layer、scope）、转义、`!important`、私有属性、厂商别名及表外所有属性和值。注释忽略，CSS 不区分大小写的标识符先规范化；class 与 token 名仍区分大小写。禁止定位、尺寸、边距、隐藏、透明度、交互、内容、动画、滤镜、变换、混合、计数器、字体来源和任意网络请求。只从通过校验的节点生成样式，不返回或挂载源 CSS；一条违规会移除整个主题，合法的其他主题、面板和游戏继续可用。显式空 CSS 或 CSS 文件缺失同样拒绝。

### 位图资源与限制

描述文件、CSS 文件和 `assets.root` 均相对包根目录。CSS 中的 URL 相对素材根目录，而非 CSS 所在目录；例如 `url(paper.png)` 编译为 `/plugin-assets/<pluginId>/<digest>/paper.png`。只允许列表中本包、本摘要的 PNG、JPEG、WebP、GIF、AVIF，扩展名、MIME 和文件签名必须一致。拒绝绝对地址、协议相对地址、所有 scheme、查询、片段、用户信息、反斜线、NUL、父路径、隐藏/保留目录、编码分隔符或穿越、外包和旧摘要地址。百分号编码只解码一次再校验；不下载或代理图片。

<!-- prettier-ignore -->
| 内容 | 上限 |
| --- | --- |
| 每个包的主题声明 | 8 |
| 描述 JSON，包括编译后的完整译文 | 32 KiB UTF-8 |
| 作者 CSS | 64 KiB UTF-8 |
| CSS 规则 / 每条声明 / 总声明 | 128 / 32 / 2,048 |
| 每个作者声明值 | 256 字符 |
| 每个主题素材根的位图数 / 总大小 / 单文件 | 32 / 8 MiB / 2 MiB |

超限即拒绝，不截断。所有文件读取有界；目录、文件及父路径不得含链接或 junction，禁止发布包根目录、隐藏目录、`node_modules` 或保留的 `__covel__`。主题素材根没有 HTML 入口，不注入 bridge，也不发布 HTML、JS、SVG 或字体。即使与页面目录重叠，两种用途的清单和摘要仍独立；普通页面保留原有资源/CSP 规则。资源公开、静态，不属于会话媒体或 KV。服务时检查当前列表、路径、大小与确切字节哈希；同大小替换也拒绝，重新注册后新摘要生效，旧地址统一 404。

### 已解析主题与内容身份

`GET /api/ui-specs` 必有 `theme: [{ pluginId, specs: ResolvedPluginTheme[] }]`，没有主题时为 `[]`。每项只含宿主绑定的 `pluginId`、本地 `id`、编译后的 `label` / `description`、可选 `tokens` / `layout`、`contentHash`、可选已编译的 `cssText` 和 `assets: { digest, files: [{ path, mime, size }] }`。不包含源 CSS、磁盘根目录、数据行、设置、密钥或能力。`resolvedPluginThemeSchema` 再次校验生成的选择器以及 URL 与确切 owner、digest、列表路径的对应关系。

`contentHash` 是小写完整 SHA-256（64 位），不同于资源的 32 位摘要。规范化载荷覆盖策略版本、包身份、语义字段、全部语言映射、源 CSS 字节和位图内容摘要；键顺序不影响身份，切换 UI 语言也不影响，修改译文则影响。先计算哈希，再代入 scope，避免循环。每次响应复制已解析主题；registry 按快照缓存，重新注册时失效，GET 不导入 entry、不扫描包、不读写插件数据。无 runtime、无 entry 的 JSON/CSS/位图包仍为声明式社区插件；主题根中的可执行文件不获得浏览器代码例外，实际 entry 保持原有代码授权要求。

诊断的 `slot` 为 `theme`，含声明位置、可用的本地 ID 和字段/规则路径；CSS 问题可附包内 `file`，不含宿主路径或原始 CSS。重复 ID 保留首个合法主题，其余诊断；不同包可用同一本地 ID。CLI、应用内包校验、ZIP 安装与运行时发现使用同一 schema、资源规划和编译器。作者检查可报告包无效，运行时只隐藏出错的主题。
