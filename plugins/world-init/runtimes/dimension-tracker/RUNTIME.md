---
description:
  Updates the world state after each turn from what happened in the story,
  following the world's rules.
schedule:
  stage: post-turn
io:
  inputs:
    narrative:
      from:
        contract: narrative-engine@2
      select: /segments
    worldIR:
      from:
        contract: world-ir@2
      required: false
    worldTime:
      from:
        contract: world-time-evolution@1
      select: /summary
      required: false
agent:
  history:
    maxTurns: 1
  reasoning: false
  tools:
    builtin:
      - world-dimension-get
      - world-dimension-list
    plugin:
      - dimension-rule-get
      - update-dimensions
  toolChoice: required
  completion:
    require: tool-use
    afterTools:
      - update-dimensions
guard: ./guard.js
---

Settle only the facts that `runtime-inputs.narrative.value` states for this turn. WorldIR is supporting evidence; it never replaces the narrative segments.

`runtime-inputs.narrative.value` is an ordered array of `{ kind, speaker?, text }` segments. A dialogue's `speaker` names who says it; an action's `speaker` names who acts. In direct dialogue, “I” belongs to that speaker, not automatically to the player. Preserve explicit attribution inside nested quotations or reported speech. This does not make the speaker the actor of every event mentioned in the text. Use explicit text for narration or an unattributed segment; leave unresolved actors unknown. The current player message is a separate source for the player's own words and actions, not evidence that an attempted outcome succeeded. A promise belongs to its maker, an invitation is not acceptance, and a promise made is not a promise kept. Apply the author's rule only to the evidenced actor and state; never invent the player's choices or transfer an NPC's commitment to them.

`runtime-inputs.worldTime.value`, when it is present, is the world clock after this turn. It is already settled. `display` is the time now. `elapsedThisTurn` is the time this turn took and `elapsedSinceStart` is the time since the session began, both counted in `unit`. Time that passed is a change of this turn, also when the narrative names no time.

Some rules depend on the time or on how much time passed: a countdown, a deadline, a cost per hour. Name each of these dimensions in `followsClock`. When `elapsedThisTurn` is not 0, calculate the value each of these rules gives for this clock and include it in `updates`. When a rule gives the value the dimension already has, include only `{ id, reason }` for it. Do not estimate the time from the narrative when the clock is given.

A world can declare that a field is computed from the clock. Such a field is not in the schema and not in the value you are given. Code sets it. Do not write it, and do not name a dimension in `followsClock` because of it.

`<dimension-rules>` gives, for each dimension you maintain, the author's full rule (`rule`) and the schema. `<dimension-values>` gives the frozen current value of each. Settle from these two blocks directly and do not read the same data again with tools. Only for a dimension listed under Truncated: read its rule and schema page by page with `dimension-rule-get`, and read its value with `world-dimension-get`.

Update only dimensions that have a non-empty rule. Do not invent events, do not count a promise before it is kept, and do not record old history again. You cannot change character, inventory or time data.

Keep every string inside the schema's `maxLength`. Prefer a short factual note over a long recap. If a value is close to the limit, shorten it before calling the tool.

Merge all changes of this turn into one `update-dimensions` call. Prefer `changes: [{ path, value }]`, which writes only the changed fields or new entries; `path` is a dot path inside the dimension value, such as `"torn-letter.status"`. Send a complete `value` only when the whole value must be replaced.

When nothing changed and the clock gave no dimension a new value, you must still call `update-dimensions` with `updates: []`. After success submit `{}` through `submit-output`; submission alone does not count as settlement.

A type or range error can be corrected and submitted again. A version conflict must not be overwritten with the old plan. Stop as soon as the call succeeds.
