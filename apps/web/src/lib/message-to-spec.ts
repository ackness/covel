/**
 * Convert game messages to json-render specs.
 *
 * All message rendering goes through json-render — narrative text, forms,
 * notifications, player messages. This module converts each StreamMessage
 * to a nested spec tree, which chat-messages.tsx then flattens via
 * `nestedToFlat` and hands to `@json-render/react` Renderer.
 */

import i18n from "@/i18n";
import type { StreamMessage } from "@/stores/session-store.js";
import type { FormIssue } from "@/stores/session-store/types.js";

type NestedSpec = Record<string, unknown>;

const tr = (key: string, vars?: Record<string, unknown>): string =>
  vars ? i18n.t(key, vars) : i18n.t(key);

/**
 * Convert a StreamMessage to a disabled spec (post-submission state).
 * All interactive elements are disabled, submit button shows "已提交" so
 * the historical block is clearly frozen. Submitted form values (when
 * available) are baked back into the spec so the player can see what they
 * entered.
 */
export function messageToSpecDisabled(
  msg: StreamMessage,
  submittedValues?: Record<string, unknown>,
): NestedSpec | null {
  if (!msg.block) return messageToSpec(msg);

  const block = msg.block;
  const data = (block.data ?? block) as Record<string, unknown>;
  const type = block.type as string;
  const innerType = data.type as string | undefined;

  // Form → disabled version
  if (
    innerType === "form" ||
    type === "interactive_form" ||
    (data.fields && Array.isArray(data.fields))
  ) {
    return formToSpecDisabled(data, submittedValues);
  }

  // Choice → disabled version
  if (innerType === "choice" || type === "interactive_choice") {
    return {
      type: "Stack",
      props: { gap: "sm" },
      children: [
        {
          type: "Text",
          props: { content: data.prompt ?? "", variant: "muted" },
        },
        {
          type: "Text",
          props: {
            content: tr("form.submittedHint"),
            variant: "muted",
            size: "xs",
          },
        },
      ],
    };
  }

  return messageToSpec(msg);
}

/**
 * Convert a StreamMessage to a json-render nested spec.
 * Returns null for messages that should not be rendered (empty, system).
 */
export function messageToSpec(
  msg: StreamMessage,
  issues?: readonly FormIssue[],
): NestedSpec | null {
  // Player message — right-aligned bubble
  if (msg.role === "user") {
    return {
      type: "PlayerMessage",
      props: { content: msg.content },
    };
  }

  // Block message (interactive form, notification, choice)
  if (msg.block) {
    return blockToSpec(msg.block, issues);
  }

  // Narrative / story text
  if (msg.role === "assistant" && msg.content) {
    const children: NestedSpec[] = [
      { type: "Prose", props: { content: msg.content } },
    ];
    if (msg.runtimeId) {
      children.push({ type: "Source", props: { label: msg.runtimeId } });
    }
    return {
      type: "Stack",
      props: { gap: "xs" },
      children,
    };
  }

  return null;
}

/**
 * Convert an interaction block to a json-render nested spec.
 *
 * Framework-owned block types (form, choice, notification, ui-spec) are
 * handled here. Anything else falls through to `null` and renders as raw
 * JSON. Plugins that want a custom inline UI should emit a `ui-spec` block
 * carrying a nested json-render spec tree — this keeps the framework
 * agnostic to plugin-specific block type strings.
 */
function blockToSpec(
  block: Record<string, unknown>,
  issues?: readonly FormIssue[],
): NestedSpec | null {
  const type = block.type as string;
  const data = (block.data ?? block) as Record<string, unknown>;
  const innerType = data.type as string | undefined;

  // Form / interactive_form
  if (
    innerType === "form" ||
    type === "interactive_form" ||
    (data.fields && Array.isArray(data.fields))
  ) {
    return formToSpec(data, issues);
  }

  // Notification
  if (type === "notification" || innerType === "notification") {
    return {
      type: "Alert",
      props: {
        level: data.level ?? "info",
        title: data.title ?? "",
        message: data.message ?? "",
      },
    };
  }

  // Choice
  if (innerType === "choice" || type === "interactive_choice") {
    return choiceToSpec(data);
  }

  // Plugin-authored inline UI. Convention: `block.type === "ui-spec"` (or
  // `data.type === "ui-spec"`), with a `spec` field carrying the nested
  // json-render tree. The spec's root component must be registered in the
  // catalog — unregistered components just render as nothing.
  if (type === "ui-spec" || innerType === "ui-spec") {
    const spec = data.spec as NestedSpec | undefined;
    if (spec && typeof spec === "object" && typeof spec.type === "string") {
      return spec;
    }
    return null;
  }

  // Unknown block — raw display
  return null;
}

/** One input of a form, as the form block and the composer declare it. */
export interface FormFieldDefinition {
  name: string;
  label?: string;
  description?: string;
  type: string;
  required?: boolean;
  placeholder?: string;
  options?: string[] | Array<{ value: string; label: string }>;
  defaultValue?: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  control?: "input" | "stepper" | "slider";
}

export interface FormBudgetDefinition {
  total: number;
  mode?: "exact" | "max";
  label?: string;
  fields: Array<FormBudgetFieldDefinition>;
}

interface FormBudgetFieldDefinition {
  name: string;
  base?: number;
  weight?: number;
  costs?: number[];
}

function readFormBudget(raw: unknown): FormBudgetDefinition | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.total !== "number" ||
    !Number.isFinite(record.total) ||
    record.total < 0 ||
    !Array.isArray(record.fields) ||
    record.fields.length === 0
  ) {
    return undefined;
  }
  const fields: FormBudgetFieldDefinition[] = [];
  for (const item of record.fields) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return undefined;
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.name !== "string" || !entry.name) return undefined;
    fields.push({
      name: entry.name,
      ...(typeof entry.base === "number" && Number.isFinite(entry.base)
        ? { base: entry.base }
        : {}),
      ...(typeof entry.weight === "number" &&
      Number.isFinite(entry.weight) &&
      entry.weight > 0
        ? { weight: entry.weight }
        : {}),
      ...(isCostTable(entry.costs) ? { costs: entry.costs } : {}),
    });
  }
  return {
    total: record.total,
    ...(record.mode === "max" || record.mode === "exact"
      ? { mode: record.mode }
      : {}),
    ...(typeof record.label === "string" && record.label.trim()
      ? { label: record.label }
      : {}),
    fields,
  };
}

function isCostTable(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (cost) => typeof cost === "number" && Number.isFinite(cost) && cost >= 0,
    )
  );
}

/**
 * The inputs of a form as json-render field elements, each bound to
 * `/form/<name>`. `errors` holds the refusal text to show under a field. The
 * composer draws an action kind's fields with the same elements.
 */
export function formFieldsToSpec(
  fields: readonly FormFieldDefinition[],
  errors: ReadonlyMap<string, readonly string[]> = new Map(),
  budget?: FormBudgetDefinition,
): NestedSpec[] {
  const budgetedNames = budget
    ? new Set(budget.fields.map((entry) => entry.name))
    : undefined;
  return fields.map((field) => {
    const options = field.options?.map((opt) =>
      typeof opt === "string" ? { value: opt, label: opt } : opt,
    );
    return {
      type: "FormField",
      props: {
        fieldType: field.type,
        label: field.label ?? field.name,
        ...(field.description ? { description: field.description } : {}),
        placeholder: field.placeholder,
        required: field.required,
        options,
        defaultValue: field.defaultValue,
        min: field.min,
        max: field.max,
        step: field.step,
        ...(field.control ? { control: field.control } : {}),
        ...(budget && budgetedNames?.has(field.name)
          ? { fieldName: field.name, budget }
          : {}),
        error: errors.get(field.name)?.join(" "),
        value: { $bindState: `/form/${field.name}` },
      },
    };
  });
}

/**
 * Convert a form block to a json-render nested spec.
 */
function formToSpec(
  data: Record<string, unknown>,
  issues: readonly FormIssue[] = [],
): NestedSpec {
  const title = (data.title as string) ?? tr("form.defaultTitle");
  const description =
    typeof data.description === "string" && data.description.trim()
      ? data.description.trim()
      : undefined;
  const budget = readFormBudget(data.budget);
  const fields = (data.fields ?? []) as FormFieldDefinition[];
  const submitLabel = (data.submitLabel as string) ?? tr("form.submit");
  const narrativeTemplate = data.narrativeTemplate as string | undefined;

  const children: NestedSpec[] = [{ type: "FormHeader", props: { title } }];

  // Why the form is shown again, written by its plugin for the player.
  if (typeof data.notice === "string" && data.notice.trim()) {
    children.push({
      type: "Alert",
      props: { level: "warning", message: data.notice },
    });
  }

  // Refusals that belong to no field; the others sit under their field.
  const formLevel = issues
    .filter((issue) => !issue.field)
    .map((issue) => issue.message);
  if (formLevel.length > 0) {
    children.push({
      type: "Alert",
      props: { level: "error", message: formLevel.join("\n") },
    });
  }
  const fieldErrors = new Map<string, string[]>();
  for (const issue of issues) {
    if (!issue.field) continue;
    fieldErrors.set(issue.field, [
      ...(fieldErrors.get(issue.field) ?? []),
      issue.message,
    ]);
  }

  if (description) {
    children.push({
      type: "Text",
      props: { content: description, variant: "muted", size: "sm" },
    });
  }

  if (budget) {
    children.push({
      type: "FormBudget",
      props: {
        total: budget.total,
        mode: budget.mode,
        label: budget.label,
        fields: budget.fields,
      },
    });
  }

  // Narrative template — a muted intro preview with blanks for the fields the
  // player hasn't filled. The `Text` component renders plain text, so the raw
  // template's markdown and newlines would leak through verbatim: weaker models
  // double-escape newlines in the tool-call JSON (literal `\n`), and bolding a
  // blank placeholder (`**___**`) is meaningless here. Normalise to clean inline
  // prose before rendering.
  if (narrativeTemplate && !description) {
    const preview = narrativeTemplate
      .replace(/\{\{[^}]+\}\}/g, "___")
      .replace(/\*\*(.+?)\*\*/g, "$1") // drop markdown bold markers
      .replace(/(?:\\n|\n)+/g, " ") // collapse escaped/real newlines
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    children.push({
      type: "Text",
      props: { content: preview, variant: "muted", size: "sm" },
    });
  }

  // Form fields
  children.push(...formFieldsToSpec(fields, fieldErrors, budget));

  // Submit button
  children.push({
    type: "SubmitButton",
    props: { label: submitLabel },
    on: {
      click: {
        action: "submitForm",
        params: { formId: data.interactionId ?? data.formId ?? "form" },
      },
    },
  });

  return {
    type: "Form",
    children,
  };
}

/**
 * Convert a form block to a disabled json-render spec (post-submission).
 * Render saved values inline; an absent value stays empty so another form's
 * live state cannot alter a historical submission.
 */
function formToSpecDisabled(
  data: Record<string, unknown>,
  submittedValues?: Record<string, unknown>,
): NestedSpec {
  const title = (data.title as string) ?? tr("form.defaultTitle");

  const fields = (data.fields ?? []) as Array<{
    name: string;
    label?: string;
    type: string;
    options?: string[] | Array<{ value: string; label: string }>;
  }>;

  const children: NestedSpec[] = [{ type: "FormHeader", props: { title } }];

  for (const field of fields) {
    const options = field.options?.map((opt) =>
      typeof opt === "string" ? { value: opt, label: opt } : opt,
    );
    const raw = submittedValues?.[field.name];
    const submittedValue = raw === undefined || raw === null ? "" : String(raw);
    const props: Record<string, unknown> = {
      fieldType: field.type,
      label: field.label ?? field.name,
      options,
      disabled: true,
      value: raw ?? "",
      placeholder: submittedValue,
    };
    children.push({ type: "FormField", props });
  }

  children.push({
    type: "SubmitButton",
    props: { label: tr("form.submitted"), disabled: true },
  });

  return {
    type: "Form",
    children,
  };
}

/**
 * Convert a choice block to a json-render nested spec: the prompt, then the
 * options as a `ChoiceList`, so they look and behave like every other set of
 * options in the active style scheme.
 */
function choiceToSpec(data: Record<string, unknown>): NestedSpec {
  const prompt = (data.prompt as string) ?? "";
  const choices = (data.choices ?? []) as Array<{
    id: string;
    label: string;
    description?: string;
  }>;

  const children: NestedSpec[] = [];
  if (prompt) {
    children.push({
      type: "Text",
      props: { content: prompt, variant: "muted" },
    });
  }

  children.push({
    type: "ChoiceList",
    children: choices.map((choice) => ({
      type: "Choice",
      props: {
        title: choice.label,
        ...(choice.description ? { description: choice.description } : {}),
      },
      on: {
        click: {
          action: "selectChoice",
          params: { choiceId: choice.id, label: choice.label },
        },
      },
    })),
  });

  return {
    type: "Stack",
    props: { gap: "sm" },
    children,
  };
}
