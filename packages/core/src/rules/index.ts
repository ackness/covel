export {
  describeEffect,
  describeRule,
  describeRuleItems,
  findDuplicateGiveOverlaps,
  flatText,
  formatDuplicateGiveHints,
  formatRuleListing,
  formatRuleSentenceBlock,
  pickPlainLanguage,
  type DescribeContext,
  type DuplicateGiveOverlap,
  type PlainLanguage,
} from "./describe.js";
export {
  confirmRules,
  inspectRuleLock,
  mergeRuleLock,
  stripLockConfirmations,
  type ConfirmFailure,
  type ConfirmRulesResult,
  type MergeRuleLockResult,
  type RuleFindings,
  type RuleLockInspection,
} from "./lock.js";
export {
  translateRules,
  type TranslateRulesOptions,
  type TranslateRulesResult,
} from "./translate.js";
