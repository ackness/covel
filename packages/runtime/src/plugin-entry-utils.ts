import {
  shortId,
  shortIdBatch,
  tool,
  ToolError,
  withModelView,
  withPendingProposals,
  z,
} from "@covel/tools";
import type { PluginAPI, PluginToolkit } from "./plugin-api.js";

type PluginHttp = PluginAPI["http"];

export function createPluginToolkit(): PluginToolkit {
  return {
    tool,
    z,
    shortId,
    shortIdBatch,
    withModelView,
    ToolError,
    withPendingProposals,
  };
}

/** Bind the host's HTTP facade to the current invocation without losing request cancellation. */
export function withCallSignal(
  http: PluginHttp,
  signal: AbortSignal,
): PluginHttp {
  return {
    validateBaseUrl: (url) => http.validateBaseUrl(url),
    fetchWithRetry: (input, init) =>
      http.fetchWithRetry(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      }),
  };
}

/** A provider sends requests under its own package's permissions, whoever calls it. */
export function withPluginCallHttp<
  C extends { utils?: unknown; http?: unknown; signal: AbortSignal },
>(context: C, http: PluginHttp): C {
  if (!context.utils && !context.http) return context;
  const scopedHttp = withCallSignal(http, context.signal);
  return {
    ...context,
    ...(context.utils ? { utils: scopedHttp } : {}),
    ...(context.http ? { http: scopedHttp } : {}),
  };
}
