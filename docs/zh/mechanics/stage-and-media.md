# 场景、配乐与媒体

本篇介绍视觉舞台（`official.scene`）、随场景匹配的背景音乐（`official.music`）、两阶段媒体资产存储（`official.assets`），以及按需开启的多模态能力（`official.media-models`：朗读、转写与生图）。

## 地点、前景层与角色舞台（`official.scene`）

`official.scene` 管理当前地点、氛围、分时段背景图、透明前景层，以及在场角色的多表情立绘。命令行客户端自动忽略舞台视图；未配置内容的世界保持静默。

```json
{
  "official.scene": {
    "places": [
      {
        "id": "classroom",
        "name": "二年 B 组",
        "aliases": ["教室"],
        "mood": "calm",
        "image": { "image": "class-day.webp" },
        "foreground": { "image": "fg-curtains.webp" },
        "images": [
          { "id": "day", "image": { "image": "class-day.webp" } },
          { "id": "night", "image": { "image": "class-night.webp" }, "foreground": { "image": "fg-night-rain.webp" } }
        ]
      }
    ],
    "cast": [
      {
        "id": "mio",
        "name": "神代澪",
        "aliases": ["澪"],
        "image": { "image": "mio.webp" },
        "expressions": [
          { "id": "thoughtful", "name": "沉思", "image": { "image": "mio-thoughtful.webp" } }
        ]
      }
    ],
    "times": [
      { "id": "night", "match": ["打烊后", "午夜"] }
    ],
    "start": { "place": "classroom", "present": ["mio"], "mood": "calm" }
  }
}
```

- **时段背景匹配**：启用 `official.time` 时，读取其 `part` 并按顺序匹配 `places[].images[]`：精确匹配 → 自定义 `times[]` 规则 → 内置多语言四时段（`morning`/`afternoon`/`evening`/`night`） → `day`/`night` 回退 → 默认 `place.image`。未启用 `official.time` 时使用 `start.timeOfDay` 或 `scene@1/move.timeOfDay`。
- **视图与契约**：向 `place: "scene"` 输出卡片，首张为当前地点背景（含可选透明 `foreground`），其后依次为在场角色立绘。记录员通过 `scene@1/move` 与 `scene@1/cast` 更新舞台；运行时生成插件可通过 `scene@1/setMedia` 替换背景或立绘；`place` 与 `mood` 通过 `values@1` 和 `changes@1` 暴露。
- `official.watch` 按角色和地点的确切 ID 限制出场。角色请假时如果已经在受限地点，会从在场名单中移除。`scene@1/move` 保留名单里其他可出场的角色，`scene@1/cast` 会拒绝受限角色进入，即使用别名也一样。所有相关限制都解除后，角色才能随剧情再次入场。发消息和在其他地点见面不受影响。
- **翻译与校验**：资源包图片一律包在 `{"image":"file.webp"}` 中，由 `node cli/pack.ts check` 校验磁盘存在及跨语言一致。运行时允许 `webp`、`png`、`jpg`、`jpeg` 或 `asset-...`。`places[]` 与 `cast[]` 均支持局内增长（`grows: true`）。

## 随场景与氛围切换的背景音乐（`official.music`）

搭配 `official.scene`（或任何通过 `values@1` 暴露 `scene.place`、`scene.mood`、`part` 的插件）即可自动循环匹配环境音轨。

```json
{
  "official.music": {
    "tracks": [
      { "id": "default", "title": "港口静潮", "asset": "myworld/calm.ogg" },
      { "id": "pier-night", "title": "夜雾栈桥", "place": "pier", "time": "夜晚", "tags": ["fog", "noir"], "asset": "myworld/fog-night.ogg" },
      { "id": "vault-tense", "title": "封存密室", "place": "vault", "mood": "tense", "asset": "myworld/pulse.ogg" }
    ]
  }
}
```

- **匹配权重**：`place`（+4）+ `mood`（+2）+ `time`（+1），大小写不敏感。得分最高者胜出，平局取靠前条目，无匹配则静音。`tracks[]` 支持局内增长（`grows: true`）。
- **切歌接口（`music@1`）**：玩家（顶栏曲目菜单）、记录员与插件均可调用 `music@1/current`、`music@1/play({ track?, tag?, once? })`、`music@1/silence`、`music@1/auto` 以及 `music@1/register`（登记生成的 `asset-...` 音轨）。主音量与总静音始终仅由客户端控制，绝不向模型暴露。
- **音频服务与默认静音**：世界目录下的 `.ogg`、`.mp3`、`.wav`、`.webm` 通过 `/worlds/<id>/<file>` 分发并附加 `X-Content-Type-Options: nosniff`。浏览器默认静音，需点击顶栏声音按钮或前往**设置 → 声音**手动开启。一次性音效（`loop: false`）仅在实时步骤播放，刷新或撤销时不会重播。

## 生成与上传的媒体资产（`official.assets`）

内置宿主插件 `official.assets`（`assets@1`）统一管理生成插画、语音片段与玩家上传头像。世界包无需在 `world.json` 中列出它；外部插件如需调用，请在授权后声明 `uses: ["assets@1"]`。

- **两阶段异步流程**：步骤内同步调用 `assets@1/reserve`（`{ kind: "image" | "audio", label?, tags?, gameId? }`）立刻拿到不透明 ID `asset-<id>` 并放进卡片或 `sound` 块；字节就绪后再调用 `assets@1/put`（base64）或 `assets@1/fail`。由于步骤里早已固定 ID，晚到结果不会错位，撤销、分支与派生新存档都能正确关联（派生会自动克隆被引用的文件）。
- **严格校验与响应头**：按文件**魔数**校验类型——PNG/JPEG/WebP 上限 **5 MB**，MP3/WAV/OGG/WebM 上限 **15 MB**——通过 `/assets/<id>` 分发并强制携带 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'`。
- **管理与上传**：`assets@1/info`、`assets@1/list` 与仅玩家可调的 `assets@1/delete` 提供元数据与体积统计。网页玩家可在**对局设置**中上传角色头像并作为可撤销步骤加入 `official.scene` 阵容。

## 按需多模态媒体（`official.media-models`）

语音朗读（`speech@1`）、语音输入（`transcribe@1`）与场景配图（`image@1`）均为**严格按需开启**——除非你配置了对应模型并主动触发，否则回合中绝不会自动发起调用。

在**设置 → 模型**中分别指定提供方（不回退到 `"default"`；留空即关闭）：

| 能力 | 契约 | 支持的提供方类型 | 限制与行为 |
| --- | --- | --- | --- |
| 语音朗读 | `speech@1/speak` | `openai`、`openai-compatible`、`vercel` | 支持 `emotion`、`instructions`、`speed`、`language`；舞台行内标签如 `[whisper]`/`[tense]` 会在字幕中剥离并转为语气指令。开启舞台朗读时自动预取下一句并将背景音压低至 25%。 |
| 语音输入 | `transcribe@1/transcribe` | `openai`、`openai-compatible`、`vercel` | 按魔数校验 `wav`/`mp3`/`ogg`/`webm`/`m4a`，上限 **10 MB**。自动脱敏报错与结果中的凭据。仅私有模式在输入框显示麦克风按钮。 |
| 场景配图 | `image@1/generate` | `openai`、`openai-compatible`、`google`、`vercel` | 仅允许 PNG/JPEG/WebP（上限 **5 MB**，拒绝 SVG/HTML）。支持 `tags[]` 与 `async: true` 两阶段 `pending` → `ready` 占位替换，不污染步骤历史。 |

> 网页端按钮（`/speech`、`/transcribe`、`/image`）直接调用服务端配置的媒体提供方，不会向存档步骤树追加多余记录。

## 媒体路径格式速查

| 使用位置 | 允许格式 | 说明 |
| --- | --- | --- |
| `world.json` `cover` / `cast[].image` | `cover.webp`（`.webp`、`.png`、`.jpg`） | 与 `world.json` 同级的纯文件名 |
| `official.lore` / `official.scene` 配置 | `{ "image": "file.webp" }` | 由 `cli/pack.ts check` 校验跨语言一致性 |
| 运行时 `scene@1/setMedia` | `"<world>/<file>.(webp\|png\|jpg\|jpeg)"` 或 `"asset-..."` | 受 `SAFE_IMAGE` 正则校验 |
| `official.music.tracks[].asset` | `"<world>/<file>.(ogg\|mp3\|wav\|webm)"` 或 `"asset-..."` | 拒绝外链与路径穿越 |
| `card.media`（`kind: "web"`） | `http://` 或 `https://` URL | 内核直接拒绝 `javascript:` 与 `data:` |
