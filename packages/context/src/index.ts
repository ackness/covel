// ── Types ────────────────────────────────────────────────────────
export type {
  LLMMessage,
  AssembledContext,
  MessageHistoryRecord,
  ContextBuildParams,
  SessionMeta,
  CharacterSummary,
  SummaryRecord,
  FrameworkCompletion,
  FrameworkCompletionContract,
} from "./types.js";

// ── Context Builder ─────────────────────────────────────────────
export {
  interpolateTemplate,
  buildContext,
  resolveFrameworkCompletion,
} from "./context-builder.js";

export {
  selectPromptSegments,
  type PromptGovernanceOptions,
  type PromptGovernanceResult,
} from "./extension-segments.js";

// ── Story context (`story-context@1`) ───────────────────────────
export {
  KERNEL_INPUT_PLUGIN_ID,
  selectStoryContext,
  storyContextBudget,
} from "./story-context.js";
export type {
  StoryContextCandidate,
  StoryContextSelection,
  StoryContextTraceRow,
} from "./story-context.js";

// ── Token Budget ────────────────────────────────────────────────
export {
  DEFAULT_PROTECT_LAST_USER_TURNS,
  applyBudget,
  estimateTokens,
  estimateMessageTokens,
  flattenMessageContent,
  isCompactedHistoryEnvelope,
  resolveBudgetOptions,
} from "./budget.js";
export type {
  TokenEstimator,
  BudgetOptions,
  BudgetResult,
  ResolvedBudgetOptions,
} from "./budget.js";

// ── Prompt Loader ────────────────────────────────────────────────
export {
  loadPrompt,
  createPromptLoader,
  interpolate,
} from "./prompts-loader.js";
export type { PromptLoader } from "./prompts-loader.js";

// ── Player actions ───────────────────────────────────────────────
export { actionsContent, renderActions } from "./render-actions.js";
export type {
  RenderActionCharacter,
  RenderActionsOptions,
} from "./render-actions.js";

// ── Compactor ────────────────────────────────────────────
export { maybeCompact } from "./history-budget.js";
export type {
  CompactorDeps,
  CompactorOptions,
  CompactorResult,
  CompactorRunner,
} from "./history-budget.js";

// ── Session Context Snapshot (Sprint 1) ──────────────────────────
export type {
  ContributionKind,
  ContextContribution,
  SessionContextSnapshot,
  WorldContextView,
  LorebookEntryView,
} from "./types.js";

export { WORLD_LORE_TOKEN_BUDGET, fitWorldLore } from "./world-lore.js";
export type { FittedWorldLore } from "./world-lore.js";

// ── Session Context Snapshot Loader (Sprint 1) ───────────────────
export {
  buildSessionContextSnapshot,
  currentCharacterField,
} from "./session-context.js";
export type { BuildSessionContextSnapshotOpts } from "./session-context.js";

// ── Branch Reply History Projection ─────────────────────────────

// ── Narrow store interface (layering boundary) ──────────────────
export type {
  SessionContextStore,
  SessionContextReadStore,
} from "./session-context-store.js";

export {
  conditionFingerprint,
  isShorthandJudgeTextMap,
  outcomeConditionFingerprint,
} from "@covel/plugin-handlers-utils/conditions";
export {
  boundNarratorLore,
  readBoundWorld,
  publicBoundWorld,
  type BoundWorldReader,
} from "./bound-world.js";
