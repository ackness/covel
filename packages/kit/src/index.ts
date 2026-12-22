export { checkPackages, formatProblem, type CheckResult } from "./check.js";
export { runCli, type CliResult } from "./cli.js";
export {
  codePackageNotice,
  loadPackageCode,
  type LoadCodeOptions,
  type PackageWithDir,
} from "./load-code.js";
export {
  listConfiguredTextSlots,
  modelFromGateway,
  modelFromSlot,
  resolveLlmConfigPath,
  type TextGateway,
  type TextGatewayInput,
} from "./model.js";
export { runPlay, type PlayIO, type PlayOptions } from "./play.js";
export { readPackageDir } from "./read-dir.js";
export { ephemeralStore, jsonlStore } from "./store.js";
export {
  DEFAULT_MAX_CALLS,
  loadTrialSpec,
  runTrial,
  runTrialScore,
  type TrialOptions,
  type TrialRunResult,
  type TrialSpec,
} from "./trial.js";
export {
  formatScoreReport,
  formatSummaryTable,
  renderTurnsMarkdown,
  scoreTrialDir,
  summarizeTrial,
  type ArmScore,
  type ArmSummary,
  type ScoreReport,
  type TrialSummary,
} from "./trial-score.js";
export type {
  GameMetrics,
  TurnChangeTrace,
  TurnRecord,
  TurnToolTrace,
} from "./trial-traffic.js";
