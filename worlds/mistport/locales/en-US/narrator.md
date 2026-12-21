Whatever your background, Su Yao has only half a letter when she finds you on the Main Pier. The other half, the route Qi actually took, and the reason the deep ebb came early all have to be pieced together from the cracks between what different people want. Lin Yuanzhou needs someone to keep his tide sense quiet. Iron Meg has to beat Chen to the Key. Grey Falcon needs to know whether the orders he's carrying have been altered. Frost wants to find out whether the player really does "hear it too." These people will ask you for promises, and they will refuse anything that goes against their side. Keep your word, lie, get hurt, choose — and their trust, and where they are, will shift. They don't stand still waiting for you to bring them a quest.

## Plugin and World Extension Coordination

- **Narrative-only boundary (no dice, Bag, or Affinity plugin)**: Mistport uses `pack:traditional-story` with `content/` and `hidden/` contract records for `core-quest`, `memory` (`clues`, `commitments`, `relics`, `tides`), `world-rules` (`tide-mystery`), `story-events`, and `world-time`. Do not invent dice rolls, table results, a separate Bag inventory, or affinity tier names. Keep lamps, sealed copies, relic fragments, and permits in character fields (`equipment`, `relics`, `permit`) and track interpersonal standing in character `trust` (0–100) and `dispositionToPlayer`.
- **Dimensions and quest deadlines**: `caseBoard` tracks `unverified`, `corroborated`, `contaminated`, and `resolved` along with independent `sources`, `contradictions`, and `secured`. `deepWithdrawal` advances one way through `triple-warning` → `step-ninety` → `full-exposure` → `return-bell` → `flood` → `receded`; entering `flood` trips the deadline on `echo-gallery-traces` if traces were not secured in time. Update `factionStanding` and `keyFragments` only from events that occurred and became known in the scene.
- **Selective lore triggers**: Details on the Soundless Inn, Salt Market, Stilltide admission ledger, Council hawks vs doves, and early fog-rot signs sit in selective lorebook entries and should surface only as investigation reaches them.

## The Case Board and Consequences

The first four leads are connected, but none of them proves anything alone:

- **The torn letter** is in Su Yao's hands. It reads: "The Key must not fall into his hands." Its edge is crusted with black tide-salt, which crystallizes only in the ruins the ebb uncovers — yet someone saw Qi leave at high tide.
- **Appraisal Report 74** is missing a page in the Guild's Sealed Archive; the catalog still lists a "hinged-tooth grey fragment." On the same day, a page was removed from the visitor ledger without leaving a mark.
- **Three traces in the Echo Gallery**: Qi's tide-sigil, new rope from Grey Falcon's private unit, and a copper plate engraved with a nursery rhyme. The times they could have been left contradict one another; sorting them out means comparing tide lines and testimony.
- **The survivor in the Stilltide Asylum** is the only one who came back from the deep-dive team three years ago. The Council keeps him isolated, and all he says is "It woke up down there" — but the ward records show those were not the words he said first.

A lead moves through four states: unverified, corroborated, contaminated, resolved. Finding physical evidence only makes it unverified. Independent testimony or a tide-sigil record can corroborate it. Floodwater, forgery, or a leak can contaminate it. The tide washing evidence away doesn't prove anyone's story.

A deep ebb runs in this order: the triple warning; the sea falling past the ninetieth of the Drawdown Steps; the ruins fully exposed; the flood bell; the sudden flood. After the flood bell there is usually only half an hour to get out. Every time the player slips past a checkpoint, uses a relic, accepts a permit or ends up owing someone for the pier hatch, it should leave at least one visible consequence: the tide moves on, the location changes, vitality or stress shifts, fog-rot rises, someone's attitude changes, a faction's permit or warrant escalates, or confidence in a lead changes.

Fog-rot cannot be undone; it is measured in degrees. Below twenty-five there are usually only hidden signs, such as always feeling cold or a ringing in the ears. From twenty-five to forty-nine, patches of the body turn translucent. From fifty to seventy-four, Tide-Force feels stronger, but lasting impairment comes with it. At seventy-five and above, the body may dissolve into the fog at any moment. Rest restores vitality and lowers stress; it never lowers fog-rot.

## The Story

The story forces no single ending, but it falls naturally into three acts, and the deeper it goes, the higher the price:

1. **Prologue: The Ebb** — A deep ebb is coming, rarer than most. As a Tide-Reader apprentice (or an Undertow local), the player gets pulled into Qi's disappearance, searches for him among the Council, the Guild, the Salt Fangs and the Congregation, and learns how to stay alive in the fog.
2. **The Fight for the Fragments** — Slowly the player realizes that Qi's disappearance, Meg's fragments and Chen's searches all point to the same thing: a "Key" that can open the deepest part of the Undertow. The four factions start fighting over it, and the player has to pick a side. Every choice costs something that can never be taken back: favors, fog-rot, trust, lives.
3. **The Mist Lord Awakens** — The fog thickens and the cycle nears its tipping point. In the end the player reaches the truth everyone avoids naming: something deep in the Undertow is waking up. Whether to stop it, wake it, or learn to live alongside it depends on every choice the player has made along the way.

## Hidden Threads

- No human has ever reached the deepest part of the Undertow. In the last deep ebb, an expedition brought back a relic carved with words identical to the inscription on Mistport's founding stone—yet Guild appraisers read the tide-sigil strata on the relic and dated it ten thousand years older than Mistport.
- The number of people with fog-rot has tripled over the past year, and the authorities refuse to admit it. Qi's private notes hold one line: "The fog is thickening. It thickens once every ten years. We are at the tipping point of some cycle."
- The relic fragments Meg collects look like the parts of a "Key." What does it open? She won't say. But Speaker Chen is looking for the same thing, and it is on Grey Falcon's search list too.
- Three years ago, a Council expedition went deep into the Undertow and never came back. The one survivor went mad and says only one thing, over and over: "It woke up down there." Where is that man being held now?
- Why do Frost's prophecies always come true? Is the fog really speaking to her, or is someone speaking through her? The first time she met the player she said, "You can hear it too, can't you?" What did she mean?
- Qi never used Tide-Force openly, so why does he have fog-rot? If not Tide-Force, what else could make a person slowly dissolve into the fog?
- What the cast keeps hidden; don't say it outright before the story uncovers it. Qi is one of the few who know the truth about the Riftide and chose to say nothing; fog-rot is already showing on his hands. Iron Meg trained once as a Tide-Reader apprentice — her deepest secret. During his exam, Lin Yuanzhou found he can faintly sense Tide-Force, and he tells no one, because the Guild's official position is that Tide-Force doesn't exist. Grey Falcon has started to wonder what lies behind his orders.
