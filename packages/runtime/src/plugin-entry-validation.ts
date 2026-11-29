import type { WireModuleShape } from "@covel/ai-provider";
import { rpcActionNameSchema } from "@covel/shared";
import { APP_EVENT_NAMES, scheduledTaskIdSchema } from "@covel/shared/platform";
import { z } from "zod";

type InvalidRegistration = (operation: string, message: string) => Error;

const defaultInvalid: InvalidRegistration = (operation, message) =>
  new Error(`${operation}: ${message}`);

const rpcOptionsSchema = z
  .object({
    description: z.string().optional(),
    trustLevel: z.enum(["builtin", "community"]).optional(),
  })
  .strict();

export function validatePluginRegistrationOptions(
  schema: z.ZodType,
  options: unknown,
  invalid: (message: string) => Error,
): void {
  const result = schema.safeParse(options === undefined ? {} : options);
  if (!result.success) {
    throw invalid(
      result.error.issues
        .map(
          (issue) => `${issue.path.join(".") || "options"}: ${issue.message}`,
        )
        .join("; "),
    );
  }
}

function validateId(
  schema: z.ZodType,
  id: string,
  invalid: (message: string) => Error,
): void {
  const result = schema.safeParse(id);
  if (!result.success) {
    throw invalid(result.error.issues.map((issue) => issue.message).join("; "));
  }
}

function hasNamedHandler(name: unknown, handler: unknown): name is string {
  return (
    typeof name === "string" &&
    name.trim() !== "" &&
    typeof handler === "function"
  );
}

export function validatePluginActionRegistration(
  operation: "registerRpc" | "registerAppAction",
  action: unknown,
  handler: unknown,
  invalid: InvalidRegistration = defaultInvalid,
): void {
  if (!hasNamedHandler(action, handler)) {
    throw invalid(
      operation,
      "expected a non-empty action name and a handler function",
    );
  }
  validateId(rpcActionNameSchema, action, (message) =>
    invalid(operation, message),
  );
}

export function validatePluginRpcRegistration(
  action: unknown,
  handler: unknown,
  options: unknown,
  invalid: InvalidRegistration = defaultInvalid,
): void {
  validatePluginRegistrationOptions(rpcOptionsSchema, options, (message) =>
    invalid("registerRpc", message),
  );
  validatePluginActionRegistration("registerRpc", action, handler, invalid);
}

export function validatePluginAppEventRegistration(
  event: unknown,
  handler: unknown,
  invalid: InvalidRegistration = defaultInvalid,
): void {
  if (
    typeof event !== "string" ||
    !(APP_EVENT_NAMES as readonly string[]).includes(event) ||
    typeof handler !== "function"
  ) {
    throw invalid(
      "onAppEvent",
      "expected a valid AppEvent name and handler function",
    );
  }
}

export function validatePluginScheduledTaskRegistration(
  taskId: unknown,
  handler: unknown,
  invalid: InvalidRegistration = defaultInvalid,
): void {
  if (!hasNamedHandler(taskId, handler)) {
    throw invalid(
      "registerScheduledTask",
      "expected a taskId and handler function",
    );
  }
  validateId(scheduledTaskIdSchema, taskId, (message) =>
    invalid("registerScheduledTask", message),
  );
}

export function validatePluginFormValidatorRegistration(
  name: unknown,
  validator: unknown,
  invalid: InvalidRegistration = defaultInvalid,
): void {
  if (!hasNamedHandler(name, validator)) {
    throw invalid(
      "registerFormValidator",
      "expected a name and validator function",
    );
  }
}

export function validatePluginWireModule(
  wires: unknown,
  invalid: InvalidRegistration = defaultInvalid,
): void {
  if (!wires || typeof wires !== "object" || Array.isArray(wires)) {
    throw invalid(
      "registerWires",
      "expected { image?, speech?, transcription?, music?, text? }",
    );
  }
}

export function pluginMediaWireGroups(wires: WireModuleShape) {
  return [
    { kind: "image", wires: wires.image, method: "generate" },
    { kind: "speech", wires: wires.speech, method: "synthesize" },
    { kind: "transcription", wires: wires.transcription, method: "transcribe" },
    { kind: "music", wires: wires.music, method: "compose" },
  ] as const;
}

type WireGroupMethod =
  ReturnType<typeof pluginMediaWireGroups>[number]["method"] | "text";

/** Validate each wire just before the caller claims or registers it. */
export function* validatedPluginWires<T extends readonly { id: string }[]>(
  wires: T | undefined,
  method: WireGroupMethod,
  invalid: InvalidRegistration = defaultInvalid,
): Iterable<T[number]> {
  if (wires !== undefined && !Array.isArray(wires)) {
    throw invalid("registerWires", `${method} wires must be an array`);
  }
  const methods = method === "text" ? ["generateText", "streamText"] : [method];
  for (const wire of wires ?? []) {
    if (
      !wire ||
      typeof wire !== "object" ||
      typeof wire.id !== "string" ||
      wire.id === "" ||
      methods.some((name) => typeof Reflect.get(wire, name) !== "function")
    ) {
      const shape = methods.map((name) => `${name}: function`).join(", ");
      throw invalid("registerWires", `expected { id: string, ${shape} }`);
    }
    yield wire;
  }
}
