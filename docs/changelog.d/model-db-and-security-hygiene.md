### Changed

- **Refreshed the bundled LiteLLM model database snapshot.** Updated `packages/ai-provider/data/model-db.json` to upstream revision `314a6595` (2026-12-14, 7,501 models) with updated reasoning-capability characterizations.

### Fixed

- **Session music toggle exposes `aria-checked` state.** Restored accessible checked semantics on the music switch in the session controls.

### Security

- **Documentation site builds move to Vite 6.4.6 and add weekly lockfile auditing.** Overrides `vitepress>vite` to `6.4.6` to address critical advisory `GHSA-p4f5-76q4-ffq7`, pins `blockExoticSubdeps: true` in `pnpm-workspace.yaml`, and adds `pnpm check:audit` (`--audit-level=high`) alongside a weekly read-only dependency audit workflow. See [individual checks](../en/internals/commands.md#individual-checks).
