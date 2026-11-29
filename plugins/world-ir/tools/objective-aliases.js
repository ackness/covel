import { isObjectiveAlias } from "@covel/plugin-handlers-utils";

// Rejection only: these pure text comparisons share the objective merge rules
// used by core-quest/lib/upsert-quests.js. They NEVER infer progress or rewrite
// an objective. Reject any potential supplied-objective alias (including
// ambiguous matches) so the model must use its exact vocabulary text. Unrelated
// unlisted objectives retain the normal WorldIR/consumer contract.
export function isSuppliedObjectiveAlias(text, objectives) {
  return isObjectiveAlias(text, objectives);
}
