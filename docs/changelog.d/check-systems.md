### Added

- **Worlds choose their check system.** A world's `data/check-system.yaml` (`check.system@1`) sets how Dice Check and Ability Checks roll and read checks: dice plus a rating against a target (such as D&D-style `1d20` with ability-score modifiers, or `2d6` plus a stat), a roll under a target (`1d100` against a skill), or a pool that counts successes (`d10`, 8 or more). A system can add advantage and disadvantage, partial successes and its own criticals. Each difficulty's target must be at least as hard as the one before, and a fractional attribute value rounds down to a whole rating. Without the file checks work as before. See [world data · check system](../reference/world-data.md#check-system) and [RPG mechanics](../en/builtin/rpg.md#another-set-of-check-rules).
- **Plugins share one dice library.** The SDK subpath `@covel/plugin-handlers-utils/dice` parses and rolls dice notation (`2d20kh1`, `3d6+2`) and resolves checks by a check system, with `ctx.random.int` as its only random source. See [dice and check systems](../reference/extension-points.md#dice-helpers).
- **`/roll` keeps the highest or lowest dice and adds a bonus**, for example `/roll 2d20kh1` or `/roll 3d6+2`.

### Breaking

- **Check records and receipts have new fields.** A Dice Check record stores `dice`, `target` and `score` instead of `roll`, `dc` and `total`, and a `check.resolved` item may carry `edge` and the outcome `partial-success`. An Ability Checks receipt stores the difficulty name, `dice`, `target` and `total` instead of a DC number and `die`, and its form submits `easy`, `normal`, `hard` or `extreme`. A check form opened before the upgrade must be opened again; older log entries keep their text.
