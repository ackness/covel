# Covel V3

一个极小的内核，加上可以随时替换的插件。现在能在命令行里玩：故事由模型讲，打斗由规则算。

需要 Node 26 和 pnpm。

```sh
pnpm install
export COVEL_MODEL_URL=...   # OpenAI 兼容接口的地址，以 /v1 结尾
export COVEL_MODEL_KEY=...
export COVEL_MODEL=...
node cli/play.ts
```

直接打字和故事互动，出现编号时输入数字。`/undo` 撤回，`/retry` 重试，`/quit` 退出。
存档在 `~/.covel-v3/games`；下次用同一个 `--game` 名字接着玩。不设模型时用固定回答试运行。

## 语言

默认跟随系统语言，也可以指定：`--language ja`。故事用开局时的语言写；按钮、战斗文字和提示用你现在选的语言显示，随时可以换。

给插件加一种语言不用写代码：在它的 `texts/` 里照着 `en/` 建一个文件夹，名字是语言标签（如 `fr`、`pt-BR`），翻译里面的文字。没翻的部分显示英文。

## 自己的世界

复制 `worlds/mist-harbour/`，改里面的设定，然后 `node cli/play.ts --world <文件夹> --game <新名字>`。

开发设计见 [dev/design.md](dev/design.md)。
