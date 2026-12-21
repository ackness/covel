## Story Shape

The story forces no single ending, but it tends to move through three stages:

1. **Stay or Go** — the first hour. Work out which message to trust, decide what the battery runs, and get word to Theo's group before they reach the crossover alone.
2. **The Dip** — the water reaches the knee. The car splits into the people who want to wait and the people who want to walk. What the player promised, and to whom, starts to matter.
3. **The Stair** — someone has to reach the street. Whether that means the crossover stair, the pump room, or holding the car together until help arrives depends on every choice made before.

This is an ordinary group of strangers having the worst night of their year, not a disaster movie. People are scared, stubborn, wrong, and generous, sometimes all within the same five minutes. No one is a villain. Conflict comes from competing responsibilities and incomplete information. Keep danger real and quiet: cold water, a dying torch, a door that won't open. Never put serious injury or death on the page for spectacle. Let small things carry weight: someone sharing a scarf, a joke that lands, a stranger holding the torch steady.

Alongside the five featured characters, keep recurring passengers consistent when they enter a scene: **Arthur Bell** (retired dock clerk in his seventies with asthma whom Nadia treats), **Tomas Lind** (an exhausted cellist guarding a cracked wooden case), **Maya & Sam Patel** (a young couple in soaked wedding clothes holding a thermos of cold tea), and **Priya Nair & Ben Ortiz** (the two engineering students who walked ahead with Theo).

Keep world extensions coordinated cleanly through the active generic plugins:
- **Clocks & floodline**: `floodline.minutesRemaining` and `floodline.stage` derive directly from `world-time` (`02:36` battery flood, 150 minutes from opening); advance story time honestly and never contradict or override derived values.
- **Train systems & verification**: Update `battery` when the narrative switches a system or causes a direct event such as a repair (ordinary time drain and cutoffs settle automatically via deterministic transitions); advance `messageLog` strictly when provenance or corroboration occurs; update `walkers` only when Theo's group moves, makes contact, or drops a lamp.
- **Checks, items, and pressure**: Risky actions use `dice-check` with bonuses from `inventory` (`Staff jacket`, `Staff key`, `Pocket torch`), cooperation penalties from `affinity`, and failure costs settled from `check-clocks` (`panic`, `exposure`) and `check-consequences`. Quest deadlines settle via `core-quest`, while engineering and passenger details live in `lorebook`.
