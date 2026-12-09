import { resolveI18nText, translate } from "@covel/plugin-handlers-utils";

function label(value, locale) {
  return resolveI18nText(value, locale) ?? "Attribute";
}

/**
 * Resolve the point-buy rules. World-authored configuration wins and is
 * validated strictly (authoring errors must fail loudly); without it the
 * rules are derived from the world schema's bounded integer `abilities`
 * attributes. Returns null when neither source yields an allocatable
 * attribute so callers can skip allocation silently.
 */
export function creationRules(schema, configured, locale) {
  if (configured) {
    const error = validateRules(configured);
    if (error) throw new Error(error);
    if (schema?.attributes) {
      for (const attribute of configured.attributes) {
        const declared = schema.attributes.find(
          (field) => field.id === attribute.id,
        );
        if (
          !declared ||
          declared.type !== "number" ||
          (typeof declared.min === "number" && attribute.base < declared.min) ||
          (typeof declared.max === "number" && attribute.max > declared.max)
        ) {
          throw new Error(
            `Point-buy attribute ${attribute.id} does not match the world schema`,
          );
        }
      }
    }
    return configured;
  }
  // Only abilities opt into this default rule; health and other resources do not.
  const attributes = (schema?.attributes ?? [])
    .filter(
      (attribute) =>
        attribute.type === "number" &&
        attribute.category === "abilities" &&
        Number.isInteger(attribute.min) &&
        Number.isInteger(attribute.max) &&
        Number.isInteger(attribute.defaultValue) &&
        attribute.defaultValue >= attribute.min &&
        attribute.defaultValue < attribute.max,
    )
    .map((attribute) => ({
      id: attribute.id,
      label: label(attribute.name, locale),
      base: attribute.defaultValue,
      max: attribute.max,
    }));
  if (!attributes.length) return null;
  const rules = {
    budget: Math.min(
      4,
      attributes.reduce(
        (sum, attribute) => sum + attribute.max - attribute.base,
        0,
      ),
    ),
    attributes,
  };
  const error = validateRules(rules);
  if (error) throw new Error(error);
  return rules;
}

function validateRules(rules) {
  if (
    !rules ||
    !Number.isSafeInteger(rules.budget) ||
    rules.budget < 0 ||
    rules.budget > 10000 ||
    !Array.isArray(rules.attributes) ||
    !rules.attributes.length ||
    rules.attributes.length > 30
  )
    return "Invalid point-buy rules";
  const ids = new Set();
  for (const attribute of rules.attributes) {
    if (
      !attribute ||
      !/^[A-Za-z][A-Za-z0-9_]*$/.test(attribute.id) ||
      [
        "name",
        "characterName",
        "background",
        "constructor",
        "prototype",
        "__proto__",
      ].includes(attribute.id) ||
      ids.has(attribute.id) ||
      typeof attribute.label !== "string" ||
      !Number.isSafeInteger(attribute.base) ||
      !Number.isSafeInteger(attribute.max) ||
      attribute.base > attribute.max ||
      attribute.max - attribute.base > 10000
    )
      return "Invalid allocatable attribute";
    ids.add(attribute.id);
  }
  if (rules.costs !== undefined) {
    const longest = Math.max(
      ...rules.attributes.map((attribute) => attribute.max - attribute.base),
    );
    if (
      !Array.isArray(rules.costs) ||
      rules.costs.length <= longest ||
      rules.costs.length > MAX_COSTS ||
      rules.costs[0] !== 0 ||
      rules.costs.some(
        (cost, index) =>
          !Number.isSafeInteger(cost) ||
          cost > 10000 ||
          (index > 0 && cost < rules.costs[index - 1]),
      )
    )
      return "Invalid point cost table";
  }
  if (
    rules.budget >
    rules.attributes.reduce(
      (sum, attribute) => sum + pointCost(rules, attribute, attribute.max),
      0,
    )
  )
    return "Point budget exceeds attribute capacity";
  if (rules.costs && !budgetReachable(rules))
    return "No allocation spends the point budget exactly";
}

// The form takes at most this many costs per field.
const MAX_COSTS = 1000;

/**
 * Whether some allocation spends exactly the budget under the cost table.
 * Bit n of `reach` says n points can be spent by the attributes so far; each
 * attribute shifts it by every cost it can take.
 */
function budgetReachable(rules) {
  const mask = (1n << BigInt(rules.budget + 1)) - 1n;
  let reach = 1n;
  for (const attribute of rules.attributes) {
    const costs = new Set(
      rules.costs.slice(0, attribute.max - attribute.base + 1),
    );
    let next = 0n;
    for (const cost of costs)
      if (cost <= rules.budget) next |= (reach << BigInt(cost)) & mask;
    reach = next;
  }
  return ((reach >> BigInt(rules.budget)) & 1n) === 1n;
}

/**
 * Points an attribute at `value` uses: one per point above its base, or the
 * world's cost table (the total cost of base + i), as in D&D point buy.
 */
export function pointCost(rules, attribute, value) {
  const steps = value - attribute.base;
  return rules.costs ? rules.costs[steps] : steps;
}

/**
 * Validate an allocation-only submission: every attribute must be an integer
 * within its range and the budget must be spent exactly. The character name
 * belongs to the character-creation form, not to point allocation.
 *
 * The player reads the returned text: a string for the form as a whole, or
 * `{ field, message }` for a value that belongs under its attribute. `ctx` (the form validator's third
 * argument, or a runtime context) gives it in the session's language.
 */
export function validateAllocation(values, rules, ctx) {
  const invalid = validateRules(rules);
  if (invalid) return invalid;
  let spent = 0;
  for (const attribute of rules.attributes) {
    const value = values[attribute.id];
    if (
      !Number.isSafeInteger(value) ||
      value < attribute.base ||
      value > attribute.max
    )
      // Placed under the attribute's own field (field names are attribute IDs).
      return {
        field: attribute.id,
        message: translate(
          ctx,
          "{label}: enter a whole number from {min} to {max}",
          { label: attribute.label, min: attribute.base, max: attribute.max },
        ),
      };
    spent += pointCost(rules, attribute, value);
  }
  if (spent !== rules.budget)
    return translate(
      ctx,
      "Spend exactly {budget} points. You have spent {spent}.",
      { budget: rules.budget, spent },
    );
}
