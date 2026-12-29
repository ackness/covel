import { z } from "zod";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** "kernel" marks methods that only the kernel itself calls. */
export type Caller = "plugin" | "player" | "model" | "kernel";

export type Method = {
  description?: string;
  input: z.ZodType;
  output: z.ZodType;
  /** "write" methods run inside a step; "read" methods can never change state. */
  effect: "read" | "write";
  /** Who may call it. Defaults to plugins only. */
  callers?: readonly Caller[];
  /** Providers may omit extension methods. Callers must handle an unavailable method. */
  optional?: true;
};

export type Methods = Record<string, Method>;

export type Contract<M extends Methods = Methods> = {
  name: string;
  /** "host" contracts can only be used by plugins that run with the program. */
  scope: "game" | "host";
  methods: M;
};

export function defineContract<const M extends Methods>(
  name: string,
  spec: { scope?: "game" | "host"; methods: M },
): Contract<M> {
  if (!/^[a-z][a-z0-9-]*@\d+$/.test(name)) throw new Error(`Bad contract name: ${name}`);
  return { name, scope: spec.scope ?? "game", methods: spec.methods };
}

/** What another plugin sees of a contract: only the methods meant for plugins. */
export type Client<M extends Methods> = {
  [K in keyof M as M[K] extends { callers: readonly (infer C)[] } ? ("plugin" extends C ? K : never) : K]: (input: z.input<M[K]["input"]>) => Promise<z.output<M[K]["output"]>>;
};

export type ErrorCode =
  | "invalid_input"
  | "not_found"
  | "not_allowed"
  | "conflict"
  | "unavailable"
  | "expired"
  | "cancelled"
  | "internal";

export type Failure = { code: string; message: string; retryable: boolean };

export type Result = { ok: true; value: Json } | { ok: false; error: Failure };

export class CovelError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

/** Creates an error a plugin can throw. */
export function fail(
  code: ErrorCode | (string & {}),
  message: string,
  options: { retryable?: boolean } = {},
): CovelError {
  return new CovelError(code, message, options.retryable ?? false);
}

export function toFailure(error: unknown): Failure {
  if (error instanceof CovelError)
    return { code: error.code, message: error.message, retryable: error.retryable };
  return {
    code: "internal",
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}
