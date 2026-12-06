import { runInNewContext } from "node:vm";

// Workflow conditions in this repository use boolean operators, equality,
// fromJSON, contains and status helper functions whose semantics match JS for
// typed fixture inputs. Bracket access preserves GitHub's hyphenated IDs.
export function evalWorkflowCondition(condition, context) {
  if (condition === undefined) return context.success?.() ?? true;
  const expression = condition
    .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replace(/\.([a-zA-Z_][\w-]*)/g, "['$1']");
  const implicitSuccess =
    /\b(success|failure|cancelled|always)\(/.test(expression) ||
    (context.success?.() ?? true);
  return (
    implicitSuccess &&
    runInNewContext(
      expression,
      {
        fromJSON: (text) => JSON.parse(text),
        contains: (collection, item) =>
          Array.isArray(collection)
            ? collection.includes(item)
            : String(collection)
                .toLowerCase()
                .includes(String(item).toLowerCase()),
        ...context,
      },
      { timeout: 100 },
    )
  );
}
