# Covel V3

一个极小的内核，加上可以随时替换的插件。现在能在命令行里玩：故事由模型讲，打斗由规则算。

需要 Node 26 和 pnpm。

```sh
pnpm install
export COVEL_MODEL_URL=...   # OpenAI 兼容接口的地址，以 /v1 结尾
export COVEL_MODEL_KEY=...
export COVEL_MODEL=...
node cli/play.ts --world 我的世界.txt
```

直接打字和故事互动，出现编号时输入数字。`/undo` 撤回，`/retry` 重试，`/quit` 退出。
存档在 `~/.covel-v3/games`；下次用同一个 `--game` 名字接着玩。不设模型时用固定回答试运行。

开发设计见 [dev/design.md](dev/design.md)。
