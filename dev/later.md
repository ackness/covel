# 以后再说

每条一行。先想清楚怎样用三个概念表达，再动手。

## 以后做
- 多人同玩一局（日志已记录说话人）
- 登录和多人服务器的管理界面（接口已带空间）
- 导入 SillyTavern 角色卡和世界书
- 一局进行到一半改变故事语言（看的语言随时能换；改故事语言会让缓存失效）
- 安装社区语言包（内核已能接收，还缺安装和合并多个来源的办法）
- 沙箱、压缩插件（各自的条件见 design 第 9 节）
- 生图、视频等慢任务：做完时那一局可能已撤回或换了分支，要先定好结果归哪一步
- 自动续写、NPC 主动发消息（由程序级插件定时提交命令）
- 离线多设备同步
- 边玩边换存储
- SQLite、IndexedDB 存储
- 一局导出成一个文件；清理撤回的分支
- 存档和插件状态的升级转换工具（首次公开发布前后）
- 用其他语言写插件：作为独立进程，按同样的消息格式收发；合约测试也要能对它运行

## 要实测
- 模型偶尔只写“战斗开始”而不调用工具：试玩中出现过 1 次，同一请求重放 26 次都正常；固定试玩会统计
- 各家和中转站的缓存命中率
- Vercel AI SDK 对决策、语音等能力的支持；不够的另写接入插件
- QuickJS 的速度

## 不做
- 阶段、依赖图、通用 hook、改写别人的调用、通用后台任务
- 代码扫描、信誉评分、多级权限
- 团队、计费、实时协作编辑
- 统一的多平台机器人库

## 参考
- [Pi](https://github.com/earendil-works/pi)：JSONL 树形记录，给模型和给程序的内容分开
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：接口、提供者、使用者分开；模型看过的都有记录
- Minecraft：内容包和代码分开，按层覆盖；VS Code：先读清单再加载代码
- Anthropic 工程博客：[Managed Agents](https://www.anthropic.com/research/managed-agents)（接口稳定，实现随时换）、[长任务 harness](https://www.anthropic.com/research/harness-design-long-running-apps)（每个部件都是会过时的假设）、[Agent 记忆](https://www.anthropic.com/research/components-of-agent-memory)、[隔离](https://www.anthropic.com/research/how-we-contain-claude)
- 旧设计草稿和评审：`../../wt/core-next/devs/docs/core-next/kernel/`（本机文件）
