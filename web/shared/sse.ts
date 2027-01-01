import type { Failure } from "#kernel";
import type { ScreenEvent } from "../messages.ts";

export type StreamError = { status: number; failure: Failure };

/** Default client-side silent-stall threshold (3 missed 15s server heartbeats). */
export const STREAM_STALL_MS = 45_000;

/**
 * Connects to a POST fetch SSE endpoint, parsing `data:` frames while enforcing a silent-stall
 * watchdog across connect, error-body reads, and every incoming stream chunk (including `:\n\n` heartbeats).
 */
export async function streamEventFeed<T = ScreenEvent>(
  url: string,
  handlers: {
    onEvent: (event: T) => void;
    onHttpError?: (err: StreamError) => void;
    onDisconnect?: () => void;
  },
  signal: AbortSignal,
  opts: { stallTimeoutMs?: number; fetch?: typeof fetch; response?: Response; headers?: Record<string, string> } = {},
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
    response = opts.response ?? await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...opts.headers },
      body: "null",
      signal: streamSignal,
    });
  } catch {
    clearStall();
    if (!signal.aborted) handlers.onDisconnect?.();
    return;
  }
  if (streamSignal.aborted) {
    clearStall();
    void response.body?.cancel().catch(() => {});
    if (!signal.aborted) handlers.onDisconnect?.();
    return;
  }
  if (!response.ok || !response.body) {
    let failure: Failure = { code: "unavailable", message: `HTTP ${response.status}`, retryable: response.status >= 500 || response.status === 429 };
    if (response.body) {
      const errReader = response.body.getReader();
      const onErrAbort = () => { void errReader.cancel().catch(() => {}); };
      streamSignal.addEventListener("abort", onErrAbort, { once: true });
      const errDecoder = new TextDecoder();
      let raw = "", rawBytes = 0, oversized = false;
      armStall();
      try {
        for (;;) {
          const { value, done } = await errReader.read();
          if (done || streamSignal.aborted) break;
          if (value && value.byteLength > 0) {
            armStall();
            rawBytes += value.byteLength;
            if (rawBytes > 65_536) { oversized = true; break; }
            raw += errDecoder.decode(value, { stream: true });
          }
        }
        raw += errDecoder.decode();
        if (!streamSignal.aborted && !oversized && raw) {
          const parsed = JSON.parse(raw) as { error?: Failure };
          if (parsed?.error?.code) failure = parsed.error;
        }
      } catch {
        // Non-JSON body, aborted, or stalled while reading error body.
      } finally {
        clearStall();
        streamSignal.removeEventListener("abort", onErrAbort);
        void errReader.cancel().catch(() => {});
      }
    } else {
      clearStall();
    }
    if (signal.aborted) return;
    if (stallAc.signal.aborted) {
      handlers.onDisconnect?.();
      return;
    }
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
    readLoop: for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        // Stream aborted, stalled, or disconnected.
        break;
      }
      const { value, done } = chunk;
      if (done || streamSignal.aborted) break;
      if (value && value.byteLength > 0) armStall();
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";
      for (const frame of parts) {
        for (const line of frame.split("\n")) {
          if (streamSignal.aborted) break readLoop;
          if (!line.startsWith("data: ")) continue;
          let parsed: T;
          try {
            parsed = JSON.parse(line.slice(6)) as T;
          } catch {
            continue;
          }
          if (streamSignal.aborted) break readLoop;
          handlers.onEvent(parsed);
        }
      }
    }
  } finally {
    clearStall();
    streamSignal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
  if (!signal.aborted) handlers.onDisconnect?.();
}
