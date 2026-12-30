---
name: live-playtest
description: Run a real-model, interactive CLI playtest as a genuine player through cli/play.ts (not static canned scripts) to reproduce user-reported narrative/memory/plugin issues, test long-horizon stability across compactions, audit CLI UX, and separate framework bugs from model variance. Use when reproducing real-play bugs, validating prompt or plugin fixes, stress-testing long sessions, or evaluating CLI ergonomics.
---

# Live Interactive CLI Playtest

Play Covel end-to-end through [`cli/play.ts`](../../../cli/play.ts) with a live model, reacting turn-by-turn to real CLI output as a normal player. Use this workflow instead of static scripted runs (`scripts/playtest.ts`) whenever you need to reproduce subtle gameplay/memory failures, verify long-horizon stability, or inspect real CLI ergonomics.

## Guardrails

- **Explicit live-model authorization**: only invoke live/paid models when the user asks for real-model testing. Never silently substitute `--demo` when a live playtest was requested.
- **Keep everything temporary outside the repository**: place custom test worlds, temporary `--games <temp.db>`, `--debug <trace.jsonl>`, bridge scripts, and transcripts in `$TMPDIR` or `<workspace>/work/<run-id>/`. Never touch `~/.covel/games.db`, never commit temp files, and never echo, log, or write API keys or private local paths into tracked files.
- **React turn by turn—no blind input scripts**: read every turn's actual CLI output (narration, time shifts, panel updates, watches, relations, lore, journal, choices) before writing the next player turn. Follow the emerging story naturally instead of forcing pre-baked strings that ignore what NPCs actually said.
- **Zero-spoiler scenarios**: when reproducing unprompted memory, attribution, or relationship-evolution cases, never plant the desired conclusion or reminder inside `world.md`, openings, or probe prompts.

## Workflow

1. **Prepare an isolated playtest environment.**
   - Pick a bundled world (`mistport`, `lantern-barrow`, `last-train`, `haruka-academy`) or create a minimal neutral world pack in `<temp-dir>/<world>/` and validate it with:
     ```sh
     node cli/pack.ts check <temp-dir>/<world>
     ```
   - Point `<temp-dir>/models.json` at the target provider/model using an environment variable name for `"key"` (never hardcode secrets).
   - Keep `official.narrator.compactAt` at default (`null`, auto context-budget based with a `96000`-character fallback) for normal runs, or set an explicit lower number (for example `4000`) when intentionally stress-testing repeated compactions and episode growth. Record the exact commit SHA, world, model ref, language, plugins, and `compactAt`.
   - When extending an earlier checkpoint (e.g., continuing from turn 20 to 120+), copy `<checkpoint>.db` (plus any `-wal` and `-shm` sidecars) to a fresh `<temp-dir>/longrun.db` before reopening `--game <id>` so the baseline save remains intact.
   - *Done when*: the world passes `pack.ts check`, the DB path and debug log live outside the repo, and the baseline parameters are recorded.

2. **Run a persistent interactive `cli/play.ts` session.**
   - Launch `cli/play.ts` with `--world`, `--games`, `--models`, `--debug`, `--language`, and `--game` behind a persistent stdio/socket bridge (use a generous per-turn timeout such as `240s`–`300s` so compaction turns or slow reasoning calls never desync buffered stdout).
   - Record both the verbatim CLI transcript and per-turn elapsed time, and inspect stderr/exit status on close.
   - Play like an attentive human player: mix free-form prose responses and numbered choice picks, advance naturally through scenes and multi-month arcs, handle unexpected detours honestly, and avoid artificially reminding NPCs of earlier events.
   - *Done when*: the target turn arc completes without bridge desync, with every turn composed in response to the prior turn's real CLI output.

3. **Weave in behavioral probes and real CLI command checks.**
   - **Memory & attribution probes (unprompted)**:
     - *Shared routine / tacit habit*: set up a new situation where an older shared habit is relevant without naming it; check whether the NPC draws on it naturally.
     - *Attribution fidelity*: create an interaction where an NPC offers help and the player politely handles it themselves; later probe whether summaries, watches, relations, or dialogue invert who offered vs. who chose or freeze it into a fixed-trait label.
     - *Behavioral revision*: have the player change habits over several turns and check whether NPC expectations update accordingly.
     - *Unrelated scene control*: play an ordinary unrelated moment and confirm the narrator does not awkwardly force-recite old memories.
   - **Long-horizon checks (multi-compaction / 50–100+ turns)**:
     - Periodically inspect `/status`, `/search`, `/search <keyword>`, `/expand`, and `/time` as episodes accumulate (4 → 10 → 20+ episodes) to verify episode growth, summary readability, calendar rollover, watch accumulation/clearance, and turn latency.
     - Explicitly look for slow-burn failure modes that only surface past 40–100 turns: standing house rules/SOPs misfiled into `watch` (crossing `BATCH_SIZE = 16` and doubling per-turn watch-review calls), cross-turn compound `endWhen` deadlocks, `watch` vs. `journal` drift on time-skip turns, `absentFrom` return-turn conflicts (confirm `watch@1/verifyAbsence` runs on scene cast changes before rejecting a returning character), and summary meta-words (such as `"the player"` / `"玩家"` / `"主角"`) leaking back into second-person narration.
   - **CLI lifecycle & ergonomics**:
     - Test `/help`, an unknown `/command`, bare `/set` and `/set <plugin> <key> <val>`, `/fork`, `/undo` (if appropriate on a fork), `/quit` (confirm clean exit code `0` even with an open stdin pipe), reopening `--game <id>` (history truncation and card folding), and `--save` / `--restore` (including missing-pack diagnostics).
   - *Done when*: every planned behavioral probe and CLI command has real observed output in the transcript.

4. **Run paired live-model safety controls when touching judgment or prompt rules.**
   - Whenever testing changes to `watch`, `bookkeeper`, `agent`, `relations`, or `compact_rules`, run a short isolated live-model harness (`createKernel` + `storageMemory` + `loadPlugins()` + real `models(config)`) covering:
     - *Anti-hijack negatives*: player unilaterally claims a bound/poisoned condition is gone while the narrator denies or keeps describing symptoms → watch must stay active.
     - *Conditional & partial-completion negatives*: hypothetical "if you finish X, it's over" or confirming only 1 of 2 `endWhen` clauses → watch must stay active.
     - *Explicit confirmation positives*: narrator confirms the condition resolved → watch must clear.
     - *Attribution-inversion update rejection*: bookkeeper stages an update that reverses initiator/causality via `kernel@1/useTool` (`watch@1/publish`) → watch update judge must reject it and keep the original record.
   - *Done when*: safety controls pass alongside the narrative playthrough, proving fixes did not weaken anti-hijack boundaries.

5. **Analyze `--debug <trace.jsonl>` and separate root causes.**
   - Group `model@1/text` entries by `input.purpose` (`narrate`, `suggest`, `compact`, `judge`) and walk `parent` links to split `judge` into `official.bookkeeper` vs. `official.watch` auto-review.
   - Tabulate concrete metrics (split by quarter on 50–100+ turn runs, and compare apples-to-apples before vs. after any fix):
     - `narrate`: call count, median/p95/max latency, input tokens, cached tokens & hit rate, expected vs. unexpected cache prefix breaks, and meta-word leakage (`"player"` / `"玩家"` / `"主角"`).
     - `compact`: episode count, input vs. output character compression ratio, latency, output tokens, and causal fidelity of episode text.
     - `bookkeeper` vs. `watch` review: call counts (flagging batch splits when active watches > 16), total/median/max latency, output tokens, `kernel@1/useTool` error counts and exact failure messages (e.g., `scene@1/cast` dynamic-NPC or `absentFrom` / `watch@1/verifyAbsence` errors).
     - Partial-failure notices (`review@1` / `after@1` returning `{ ok: false }`): separate harmless `official.guide` (`suggest`) timeouts from genuine `official.bookkeeper` write failures.
     - State hygiene: `watch` created vs. cleared vs. permanent-SOP bloat vs. stale zombies, `journal` vs. `watch` duplication or contradiction, `lore` false positives, and `relations` cross-list ID errors or staleness.
   - **Diagnose before editing**: for every observed failure, check the exact request payload in `trace.jsonl` to distinguish:
     1. *Evidence absent* (dropped during compaction, filtered out of `facts@1/check`, or outside visibility scope) vs. *evidence present but misapplied by the model*.
     2. *Reproducible framework/prompt defect* vs. *single-run model variance*.
     3. *CLI UX / lifecycle defect* (output spam, ordering, hangs, truncation, unclear errors).
   - *Done when*: every finding is backed by exact turn numbers, trace metrics, and verified root cause.

6. **Report cleanly and feed back into lean tests.**
   - Deliver: setup parameters, narrative & probe outcomes (with verbatim evidence), CLI UX observations, `--debug` metric table (before vs. after when verifying fixes), safety-control results, and minimal prioritized recommendations (preferring existing-plugin/prompt calibration over new subsystems; fold deterministic regressions into L1 unit tests under `tests/`).
   - Never commit, push, or post external replies without explicit user confirmation.
