import {
  actingCharacterOf,
  ToolError,
  getToolContent,
  withModelView,
  translate,
} from "@covel/plugin-handlers-utils";
import { checkFormDefaults, defaultNarrative } from "../lib/form-defaults.js";
import {
  NAME_FIELD,
  PLAYER_NAME_VALIDATOR,
  isNameTaken,
  nameTakenMessage,
  takenNameDigests,
  takenNameKeys,
} from "../lib/player-name.js";

const COLLECTABLE_TYPES = ["string", "enum"];
const CHARACTER_FORM_ID = "char-creation";

/**
 * The answers of an earlier character form in this session, or null. The
 * setup guard turns a usable submission into the player, so one that is still
 * here when the form is asked for again is one the world refused.
 */
async function earlierAnswers(context) {
  try {
    const inputs = (await context.store?.listPlayerInputs()) ?? [];
    const values = inputs.findLast(
      (input) => input.formId === CHARACTER_FORM_ID,
    )?.values;
    return values && typeof values === "object" && !Array.isArray(values)
      ? values
      : null;
  } catch {
    return null;
  }
}

/** Keep an earlier answer as the field's default when the field still takes it. */
function withEarlierAnswer(field, answer) {
  if (typeof answer !== "string" || !answer.trim()) return field;
  if (field.type === "select") {
    const options = (field.options ?? []).map((option) =>
      typeof option === "string" ? option : option.value,
    );
    if (!options.includes(answer)) return field;
  } else if (field.type !== "text" && field.type !== "textarea") return field;
  return { ...field, defaultValue: answer };
}

/**
 * What the form may hold in this world, written for the model: a rejection
 * that only says "not allowed" makes it guess the next field.
 */
function collectableFields(attributes) {
  const usable = [...attributes.values()].filter((attribute) =>
    COLLECTABLE_TYPES.includes(attribute.type),
  );
  if (!usable.length)
    return "This world declares no string or enum attribute, so the form has one field: characterName. Write the other details as fixed text in narrativeTemplate.";
  const list = usable
    .map((attribute) =>
      attribute.type === "enum"
        ? `${attribute.id} (enum: ${(attribute.options ?? []).join(" | ")})`
        : `${attribute.id} (string)`,
    )
    .join(", ");
  return `The form may hold characterName and these attributes of the world: ${list}. Remove every other field, and its placeholder in narrativeTemplate.`;
}

/** Validate against the authoritative same-turn schema before showing a form. */
export default function ({ tool }, createFormTool) {
  return tool({
    name: "create-character-form",
    description:
      "Create the opening character form. Collect characterName and optional declared string/enum attributes only; retain numeric and compound attribute defaults.",
    // Use the ordinary form action and the name validator below. Neither is
    // model input: an invented action kind makes the player's answer unsendable.
    parameters: createFormTool.parametersSchema.omit({
      actionKind: true,
      validation: true,
    }),
    execute: async (params, context) => {
      const schema = context.world.characterSchema;
      const attributes = new Map(
        (schema?.attributes ?? []).map((attribute) => [
          attribute.id,
          attribute,
        ]),
      );
      const isName = (field) =>
        field.name === "characterName" &&
        field.type === "text" &&
        field.required === true;
      // Name every field that cannot stay, so one correction is enough.
      const refused = params.fields
        .filter((field) => !isName(field))
        .map((field) => ({ field, attribute: attributes.get(field.name) }))
        .filter(
          ({ attribute }) =>
            !attribute || !COLLECTABLE_TYPES.includes(attribute.type),
        )
        .map(({ field, attribute }) =>
          attribute
            ? `${field.name} (a ${attribute.type} attribute: it keeps its default)`
            : `${field.name} (not an attribute of this world)`,
        );
      if (refused.length)
        throw new ToolError(
          "invalid-input",
          `The form cannot collect: ${refused.join(", ")}. ${collectableFields(attributes)}`,
        );
      for (const field of params.fields) {
        if (isName(field)) continue;
        const attribute = attributes.get(field.name);
        if (
          attribute.type === "string" &&
          !["text", "textarea", "select"].includes(field.type)
        ) {
          throw new ToolError(
            "invalid-input",
            `Field ${field.name} requires a string-valued input.`,
          );
        }
        if (attribute.type === "enum") {
          const options =
            field.options?.map((option) =>
              typeof option === "string" ? option : option.value,
            ) ?? [];
          if (
            field.type !== "select" ||
            !options.length ||
            options.some((option) => !attribute.options?.includes(option))
          ) {
            throw new ToolError(
              "invalid-input",
              `Field ${field.name} must use the world's exact enum options.`,
            );
          }
        }
      }
      if (!params.fields.some(isName)) {
        throw new ToolError(
          "invalid-input",
          "Include a required characterName text field.",
        );
      }
      checkFormDefaults(params, attributes, context.locale);
      // The setup guard finds this form's submission by this id, so it is set
      // here: the id must not depend on what the model passed. The validator
      // gets the names the world's characters have now, so a taken name is
      // refused at the field, before the answer is stored.
      const playerId = actingCharacterOf(
        [],
        context.world.characters ?? [],
        context.world.seats ?? [],
      )?.id;
      const taken = takenNameKeys(context.world.characters, playerId);
      const form = {
        ...params,
        formId: CHARACTER_FORM_ID,
        // The form reaches the player's client: digests, never the names.
        validation: {
          name: PLAYER_NAME_VALIDATOR,
          data: takenNameDigests(
            context.world.characters,
            `${context.sessionId}:${context.turnId}`,
            playerId,
          ),
        },
      };
      const earlier = await earlierAnswers(context);
      // Asked again after a refused submission: the player corrects the form
      // instead of filling it in from nothing. A name that a character of the
      // world has is not filled in again.
      const nameTaken = earlier && isNameTaken(taken, earlier[NAME_FIELD]);
      const offered = earlier
        ? {
            ...form,
            fields: params.fields.map((field) =>
              nameTaken && field.name === NAME_FIELD
                ? field
                : withEarlierAnswer(field, earlier[field.name]),
            ),
            notice: nameTaken
              ? nameTakenMessage(context, earlier[NAME_FIELD])
              : translate(
                  context,
                  "Some of your answers no longer fit this world. Check the form and try again.",
                ),
          }
        : form;
      const result = await createFormTool.execute(offered, context);
      const filledNarrative = defaultNarrative(offered);
      return withModelView(
        { ...getToolContent(result), filledNarrative },
        { data: { filledNarrative } },
      );
    },
  });
}
