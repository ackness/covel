import type { Failure } from "#kernel";
import type { ScreenEvent } from "../messages.ts";

export type StreamError = { status: number; failure: Failure };

/** Default client-side silent-stall threshold (3 missed 15s server heartbeats). */
export const STREAM_STALL_MS = 45_000;

/**
 * Connects to a POST fetch SSE endpoint, parsing `data:` frames while enforcing a silent-stall
 * watchdog that resets on every incoming chunk (including `:\n\n` keepalive heartbeats).
 */
export async function streamEventFeed(
  url: string,
  handlers: {
    onEvent: (event: ScreenEvent) => void;
    onHttpError?: (err: StreamError) => void;
    onDisconnect?: () => void;
  },
  signal: AbortSignal,
  opts: { stallTimeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<void> {
  const fetchImpl = opts.fetch ?? fetch;
  const stallTimeoutMs = opts.stallTimeoutMs ?? STREAM_STALL_MS;
  const stallAc = new AbortController();
  const streamSignal = AbortSignal.any([signal, stallAc.signal]);
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const clearStall = () => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };
  const armStall = () => {
    clearStall();
    if (stallTimeoutMs > 0 && Number.isFinite(stallTimeoutMs)) {
      stallTimer = setTimeout(() => stallAc.abort(), stallTimeoutMs);
    }
  };

  let response: Response;
  armStall();
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
      signal: streamSignal,
    });
  } catch {
    clearStall();
    if (!signal.aborted) handlers.onDisconnect?.();
    return;
  }
  if (signal.aborted) {
    clearStall();
    return;
  }
  if (!response.ok || !response.body) {
    clearStall();
    let failure: Failure = { code: "unavailable", message: `HTTP ${response.status}`, retryable: response.status >= 500 || response.status === 429 };
    try {
      const parsed = (await response.json()) as { error?: Failure };
      if (parsed?.error?.code) failure = parsed.error;
    } catch {}
    handlers.onHttpError?.({ status: response.status, failure });
    return;
  }

  const reader = response.body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  streamSignal.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  armStall();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || streamSignal.aborted) break;
      if (value && value.byteLength > 0) armStall();
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";
      for (const frame of parts) {
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          try {
            handlers.onEvent(JSON.parse(line.slice(6)) as ScreenEvent);
          } catch {}
        }
      }
    }
  } catch {
    // Stream aborted, stalled, or disconnected.
  } finally {
    clearStall();
    streamSignal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
  if (!signal.aborted) handlers.onDisconnect?.();
}
