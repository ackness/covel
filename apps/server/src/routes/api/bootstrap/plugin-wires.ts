import {
  AiProviderError,
  attachSourceWireErrorContext,
  registerImageWire,
  registerMusicWire,
  registerSpeechWire,
  registerTextWire,
  registerTranscriptionWire,
  WireAlreadyRegisteredError,
  type TextWire,
  type WireOwner,
  type WireModuleShape,
} from "@covel/ai-provider";
import { pluginMediaWireGroups, validatedPluginWires } from "@covel/runtime";
import { withWireEndpoint } from "./entry-http.js";
import {
  invalidRegistration,
  PluginRegistrationError,
} from "./plugin-registration-error.js";

export type { WireModuleShape } from "@covel/ai-provider";

/**
 * A wire's arguments without the local model relay. The first argument is the
 * slot's resolved config; its `relay` reaches the player's browser and is
 * for the framework's own provider requests, never for plugin code.
 */
function forWire<T extends readonly unknown[]>(args: T): T {
  const [config, ...rest] = args;
  if (!config || typeof config !== "object") return args;
  if (!("relay" in config) && !("relayable" in config)) return args;
  const {
    relay: _relay,
    relayable: _relayable,
    ...clean
  } = config as {
    relay?: unknown;
    relayable?: unknown;
  };
  return [clean, ...rest] as unknown as T;
}

/**
 * Register entry-provided wires under the `<pluginId>/<wireId>` namespace.
 * Every wire carries its plugin as owner, so it serves only sessions in which
 * that plugin is active. Each call runs with the slot's endpoint, which the
 * package's `covel.http` may reach without declaring it.
 */
export function registerNamespaced(
  pluginId: string,
  mod: WireModuleShape,
  onRegistered: (dispose: () => void) => void = () => {},
  invoke: <T>(fn: () => T | Promise<T>) => Promise<T> = async (fn) => fn(),
  builtin = false,
): void {
  const owner: WireOwner = { pluginId, builtin };
  // The first argument of every wire method is the slot's resolved config.
  const call = <T>(args: readonly unknown[], fn: () => T | Promise<T>) =>
    invoke(() => withWireEndpoint(pluginId, args[0], fn));
  const groups = pluginMediaWireGroups(mod);
  const mediaRegistrars = {
    image: registerImageWire,
    speech: registerSpeechWire,
    transcription: registerTranscriptionWire,
    music: registerMusicWire,
  };

  const register = (id: string, registration: () => () => void): void => {
    try {
      onRegistered(registration());
    } catch (err) {
      if (err instanceof WireAlreadyRegisteredError) {
        throw new PluginRegistrationError(
          "registerWires",
          `wire "${id}" is already registered`,
        );
      }
      throw err;
    }
  };

  for (const wire of validatedPluginWires(
    mod.text,
    "text",
    invalidRegistration,
  )) {
    const id = `${pluginId}/${wire.id}`;
    register(id, () =>
      registerTextWire(namespacedTextWire(id, wire, pluginId, call), owner),
    );
  }

  for (const group of groups) {
    for (const wire of validatedPluginWires(
      group.wires,
      group.method,
      invalidRegistration,
    )) {
      const method = Reflect.get(wire, group.method) as (
        ...args: unknown[]
      ) => unknown;
      const namespaced = {
        ...wire,
        id: `${pluginId}/${wire.id}`,
        [group.method]: (...raw: unknown[]) => {
          const args = forWire(raw);
          return call(args, () => Reflect.apply(method, wire, args) as unknown);
        },
      };
      register(namespaced.id, () =>
        mediaRegistrars[group.kind](namespaced as never, owner),
      );
    }
  }
}

/**
 * Every call into the plugin goes through `call`, each step of a stream too:
 * a stream's body runs in the step that pulls it, not where it was created.
 */
function namespacedTextWire(
  id: string,
  wire: TextWire,
  pluginId: string,
  call: <T>(args: readonly unknown[], fn: () => T | Promise<T>) => Promise<T>,
): TextWire {
  const { generateObject, listModels } = wire;
  const callText = async <T>(
    args: readonly [Parameters<TextWire["generateText"]>[0], ...unknown[]],
    fn: () => T | Promise<T>,
  ): Promise<T> => {
    const [config] = args;
    try {
      return await call(args, fn);
    } catch (error) {
      if (!config.credentialSource) throw error;
      config.signal?.throwIfAborted();
      const reportedStatus =
        error instanceof Error ? Reflect.get(error, "statusCode") : undefined;
      const statusCode =
        typeof reportedStatus === "number" &&
        Number.isInteger(reportedStatus) &&
        reportedStatus >= 400 &&
        reportedStatus <= 599
          ? reportedStatus
          : undefined;
      const wrapped = new AiProviderError({
        code: statusCode === 429 ? "RATE_LIMITED" : "PROVIDER_ERROR",
        message: statusCode
          ? `Provider wire "${id}" returned HTTP ${statusCode}`
          : `Provider wire "${id}" failed`,
        provider: id,
        retriable:
          statusCode === 429 || (statusCode !== undefined && statusCode >= 500),
        ...(statusCode !== undefined ? { statusCode } : {}),
      });
      if (error instanceof Error) {
        const body =
          error instanceof AiProviderError
            ? error.details
            : (Reflect.get(error, "body") ?? Reflect.get(error, "details"));
        const rawMessage = error.message || undefined;
        if (body !== undefined || rawMessage !== undefined) {
          attachSourceWireErrorContext(wrapped, {
            ...(body !== undefined ? { body } : {}),
            ...(rawMessage !== undefined ? { message: rawMessage } : {}),
          });
        }
      }
      throw wrapped;
    }
  };
  return {
    ...wire,
    id,
    generateText: (...raw) => {
      const args = forWire(raw);
      return callText(args, () => wire.generateText(...args));
    },
    async *streamText(...raw) {
      const args = forWire(raw);
      const stream = await callText(args, () => wire.streamText(...args));
      const iterator = stream[Symbol.asyncIterator]();
      let done = false;
      try {
        for (;;) {
          const step = await callText(args, () => iterator.next());
          if (step.done) {
            done = true;
            return;
          }
          yield step.value;
        }
      } finally {
        if (!done)
          await withWireEndpoint(pluginId, args[0], () => iterator.return?.());
      }
    },
    ...(typeof generateObject === "function"
      ? {
          generateObject: (...raw) => {
            const args = forWire(raw);
            return callText(args, () =>
              Reflect.apply(generateObject, wire, args),
            );
          },
        }
      : {}),
    ...(typeof listModels === "function"
      ? {
          listModels: (...raw) => {
            const args = forWire(raw);
            return call(args, () => Reflect.apply(listModels, wire, args));
          },
        }
      : {}),
  };
}
