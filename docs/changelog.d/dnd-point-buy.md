### Added

- **Point buy can price higher values more.** A form budget field takes a `costs` table, where `costs[i]` is the total cost of the value `base + i`, and Ability Checks reads the same `costs` from `data/tabletop-rules.json`. The creation form lists the price of each value and its steppers charge by the table, so D&D point buy (27 points, 8 to 15, a 15 costs 9) works. A table has at most 1000 entries, and rules whose budget no allocation spends exactly are refused. See [point buy and dice checks](../en/recipes/point-buy.md).

### Changed

- **Lantern Barrow plays by D&D ability scores.** Characters buy six scores from 8 to 15 with 27 points, checks roll a d20 plus the ability modifier against DC 10, 15, 20 or 25, with advantage and disadvantage, and carried gear gives +2. Start a new session to get the new character form; sessions started earlier keep their old scores.
