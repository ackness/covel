### Added

- **Bundled worlds now expose an independent story-flow layer.** The new `world-flow` plugin lets a world author describe ordered stages in `data/flows.yaml`, publishes the current stage to the story, shows it in the right panel and emits `world-flow.stage-entered` for other plugins to consume. See [Characters and World](../en/builtin/world.md#story-flow-world-flow).

### Changed

- **The four bundled worlds now use authored stage progression.** Harukaze Academy, Lantern Barrow, Last Train Under Calder and Mistport keep their setting data separate from the orchestration plugin while exposing their main-line focus and world-state gates.
- **Mistport's investigation flow now follows authored case-board leads and the deep-ebb threshold.** Any of the four authored leads (`torn-letter`, `report-74`, `echo-gallery`, `stilltide-survivor`) or advancing deep-ebb stages can move the opening and evidence-securing stages without relying on unauthored lead keys.
