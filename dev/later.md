# Later

One line each. Work out how to express it with the three concepts before starting.

## To do later
- Several players in one game (the log already records who spoke)
- Login and administration of servers with several users (addresses already contain the space)
- Importing SillyTavern character cards and lorebooks
- Slow work such as images and video: by the time it is done the game may have been undone or branched, so first decide which step gets the result
- Changing the language of a story halfway (the reading language can change at any time; changing the story language loses the cache)
- Installing community language packs (the kernel can already take them; installing and merging several sources is missing)
- Continuing automatically, characters who speak up by themselves (a host plugin calls on a timer)
- Offline sync between devices
- Switching storage while playing
- SQLite and IndexedDB storage
- Exporting a game as one file; cleaning up abandoned branches
- Converting saves and plugin state between versions (around the first public release)
- Plugins in other languages: a separate process that speaks the same message format; the contract tests must also run against it

## To measure
- Cache hit rates of the different providers and relays
- Some models describe a fight instead of calling the tool. In one replayed scene swe-2-1 called it 27 of 48 times, swe-2-flash 39 of 48, deepseek-v4.1-flash 48 of 48. Stronger wording did not help (45 of 96, against 20 of 32 without it); keeping the model's own reasoning did. So do not tune the prompt further: step 3 should ask a separate question after the story, "did a fight break out?"
- Keeping reasoning multiplies the input when a model reasons a lot (267k instead of 83k tokens in one playtest, over 90% of it from the cache)
- How well the Vercel AI SDK supports decisions, speech and the like; write own provider plugins where it does not
- The speed of QuickJS

## Not going to do
- Stages, dependency graphs, general hooks, rewriting other plugins' calls, general background jobs
- Code scanning, reputation scores, many levels of rights
- Teams, billing, live collaborative editing
- One bot library for all platforms

## References
- [Pi](https://github.com/earendil-works/pi): a tree of JSONL records; content for the model and for the program kept apart
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): interface, provider and user kept apart; everything the model saw is recorded
- Minecraft: content packs separate from code, layered on top of each other; VS Code: read the manifest before loading code
- Anthropic engineering: [Managed Agents](https://www.anthropic.com/research/managed-agents) (stable interfaces, replaceable implementations), [long-running harnesses](https://www.anthropic.com/research/harness-design-long-running-apps) (every part is an assumption that will expire), [agent memory](https://www.anthropic.com/research/components-of-agent-memory), [containment](https://www.anthropic.com/research/how-we-contain-claude)
- Older drafts and reviews: `../../wt/core-next/devs/docs/core-next/kernel/` (local files)
