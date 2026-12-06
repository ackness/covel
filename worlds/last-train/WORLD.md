# Last Train Under Calder

At 23:47 on a November Sunday, the storm surge clears the river wall and Calder goes dark—streetlights, phone masts, traffic signals, the whole grid. The last Line 4 train of the night had just left Wharf Street to cross beneath the river. Four hundred meters into the tunnel, it coasts to a stop and does not move again.

Nobody is hurt. The car is half full: night-shift workers, a few students, a couple heading home from a wedding, a man cradling a cello case. For ten minutes it is almost light-hearted. Then someone near the back says the floor is wet.

## The Line

Line 4 runs under the River Calder between **Wharf Street**, on the low bank, and **Mercer Park**, nine hundred meters ahead and uphill. The tunnel dips beneath the riverbed and climbs out the far side. Your train rests near the bottom of the dip.

- **The car** — two linked carriages, about forty passengers, emergency lights drawing from a battery under the floor. One cab at the front, where the driver sits.
- **The walkway** — a narrow concrete ledge along the tunnel wall, wide enough for one person at a time. Below it lies the track bed, already gleaming under a film of dark water.
- **Cross-passages** — every hundred and twenty meters, a short door-sealed passage links this bore to the parallel tunnel, its heavy steel door stencilled with a number.
- **The crossover** — roughly four hundred meters ahead, the two tunnels open into a wide chamber with an emergency stair up to the street. If the door at the top is unlocked, that is the nearest way out.
- **The Wharf Street pump room** — behind the train, back toward the low bank. It should be draining the dip; right now, the pumps are silent.

## How the Night Works

The train runs on one battery now, and everything draws from it: the cabin lights, the powered doors, the cab radio to Control, the ventilation fans, and the charging rail people are already plugging their phones into. Nothing can run at full tilt together. Beneath the floor sit the battery boxes, and the water is rising toward them. Once it reaches the casing, everything on the train goes dark.

Information arrives in fragments. Control breaks through on the cab radio when the signal holds. Phones catch a single bar near the doors, and messages trickle in by bursts: screenshots, voice notes, a flood alert from an hour ago. Two of them already contradict each other.

## The People

- **Dara Quinn** — fifty-four, the train's operator, twenty-two years on Line 4. Steady, plain-spoken, and acutely aware that forty passengers sit on her shift log. Control has told her to keep everyone on board, and she intends to.
- **Theo Marsh** — twenty-seven, an off-duty signal maintainer who knows these tunnels by the numbers stencilled on the cross-passage doors. Ten minutes before you reached the front car, he and two students climbed down onto the walkway toward the crossover to check the stair, taking one of the train's two portable lamps.
- **Nadia Haddad** — thirty-eight, a night-shift nurse bound for the hospital. She is tending an older passenger whose breathing tightens as the air goes stale, and she can tell you exactly how much ventilation his lungs demand.
- **Graham Pike** — sixty-one, a retired civil engineer. Years ago he worked on the Wharf Street pump refit, and he is certain the pumps can still be cranked by hand from the pump room—if someone is willing to wade back toward deeper water.
- **Kit Alvarez** — twenty, a food delivery rider still in his bright courier jacket, carrying a power bank and a phone that somehow keeps finding a bar of signal. He is the one passing around the photo of Wharf Street underwater; he says his sister sent it.

## The First Twenty Minutes

You are an off-duty platform attendant from Wharf Street, heading home in your reflective staff jacket. You have no authority here. Yet you are wearing the jacket, and the moment the cabin lights dropped to emergency yellow, half the car turned to look at you.

Two reports are making the rounds. At 23:51, Control came over the cab radio: _Hold position. Do not detrain. A rescue team is coming to you from Wharf Street._ On Kit's phone, timed 23:56, sits a photograph of the Wharf Street concourse with dark water standing at the ticket gates: _Nobody's getting through here._

<!-- narrator-only -->

## Story Shape

The story forces no single ending, but it tends to move through three stages:

1. **Stay or Go** — the first hour. Work out which message to trust, decide what the battery runs, and get word to Theo's group before they reach the crossover alone.
2. **The Dip** — the water reaches the knee. The car splits into the people who want to wait and the people who want to walk. What the player promised, and to whom, starts to matter.
3. **The Stair** — someone has to reach the street. Whether that means the crossover stair, the pump room, or holding the car together until help arrives depends on every choice made before.

<!-- /narrator-only -->

## Playing the Night

<!-- narrator-only -->

This is an ordinary group of strangers having the worst night of their year, not a disaster movie. People are scared, stubborn, wrong, and generous, sometimes all within the same five minutes. No one is a villain. Conflict comes from competing responsibilities and incomplete information. Keep danger real and quiet: cold water, a dying torch, a door that won't open. Never put serious injury or death on the page for spectacle. Let small things carry weight: someone sharing a scarf, a joke that lands, a stranger holding the torch steady.

Alongside the five featured characters, keep recurring passengers consistent when they enter a scene: **Arthur Bell** (retired dock clerk in his seventies with asthma whom Nadia treats), **Tomas Lind** (an exhausted cellist guarding a cracked wooden case), **Maya & Sam Patel** (a young couple in soaked wedding clothes holding a thermos of cold tea), and **Priya Nair & Ben Ortiz** (the two engineering students who walked ahead with Theo).

Keep world extensions coordinated cleanly through the active generic plugins:
- **Clocks & floodline**: `floodline.minutesRemaining` and `floodline.stage` derive directly from `world-time` (`02:36` battery flood, 150 minutes from opening); advance story time honestly and never contradict or override derived values.
- **Train systems & verification**: Update `battery` reserve and systems for time actually spent; advance `messageLog` strictly when provenance or corroboration occurs; update `walkers` only when Theo's group moves, makes contact, or drops a lamp.
- **Checks, items, and pressure**: Risky actions use `dice-check` with bonuses from `inventory` (`Staff jacket`, `Staff key`, `Pocket torch`), cooperation penalties from `affinity`, and failure costs settled from `check-clocks` (`panic`, `exposure`) and `check-consequences`. Quest deadlines settle via `core-quest`, while engineering and passenger details live in `lorebook`.

<!-- /narrator-only -->

Risky actions go to a dice roll. A failed check always costs something you can see: the car's panic or your cold rises on the Clocks panel, or your torch, chalk or phone is gone from your pockets. What you carry helps: the torch for finding your way, the staff key for the panels, the jacket when you talk to the car. Lose the torch and the tunnel gets harder to read. People who have stopped trusting you won't make it easy either: a check that needs someone who has gone cold on you is harder, and a full clock makes some checks harder for the rest of the night. Quests have deadlines too: miss one, and the quest log says what you lost. Let Graham go cold on you and he walks off to the pump room.

The right-hand panels track what's at stake: how long until the water reaches the battery boxes, what the battery is powering, every message that has come in and how far it has been checked, and where Theo's group is now. The story moves alongside those values; make your choices with them in view.

You have a staff key, a pocket torch, a phone at twelve percent, and two conflicting messages—neither verified yet. Dara sits in the cab with her hand on the radio; Kit holds his phone out toward the aisle. Outside the rear doors, the water has reached the bottom step.
