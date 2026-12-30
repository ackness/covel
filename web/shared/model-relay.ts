import type { DirectProviderType } from "../messages.ts";

/** Only explicit local addresses belong to the player's browser. Never infer them from server DNS. */
export function localModelBase(raw: string): URL | undefined {
  const url = URL.parse(raw);
  if (!url || url.username || url.password || /[?#\\\x00-\x1f]|%(?:2f|5c|2e|25)/i.test(raw)) return;
  const h = url.hostname;
  const loopback = h === "localhost" || h === "127.0.0.1";
  const lan = /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(h) && /^\d+\.\d+\.\d+\.\d+$/.test(h);
  if (!loopback && !lan && !/^[a-z0-9.-]+\.local$/.test(h)) return;
  if (url.protocol === "https:" || (loopback && url.protocol === "http:")) return url;
}

export type RelayEvent =
  | { type: "relay"; protocol: DirectProviderType; id: string; url: string; headers: Record<string, string>; body: string | null }
  | { type: "relay-cancel"; id: string };

export function relayTarget(base: string, raw: string, listFor?: DirectProviderType): URL | undefined {
  const root = localModelBase(base), target = URL.parse(raw);
  if (!root || !target || target.origin !== root.origin || target.username || target.password || target.hash) return;
  const prefix = root.pathname.replace(/\/+$/, "") + "/";
  if (/%(?:2f|5c|2e|25)|\\/i.test(raw) || !target.pathname.startsWith(prefix)) return;
  if (listFor && target.pathname !== prefix + (listFor === "vercel" ? "config" : "models")) return;
  return target;
}

/** Coalesce tokens during an upload and drain them even if the model pauses before the next token. */
export async function uploadRelayText(
  reader: ReadableStreamDefaultReader<string>, signal: AbortSignal, post: (text: string, done: boolean) => Promise<void>,
) {
  let buffer = "", sending: Promise<void> | undefined, failure: unknown;
  const stop = () => { void reader.cancel().catch(() => {}); };
  async function drain() {
    try {
      while (buffer && !signal.aborted) {
        const text = buffer;
        buffer = "";
        await post(text, false);
      }
    } catch (error) {
      failure = error;
      stop();
    } finally { sending = undefined; }
  }
  signal.addEventListener("abort", stop, { once: true });
  try {
    while (!signal.aborted && !failure) {
      const { done, value } = await reader.read();
      if (done) break;
      // Even JSON-escaped control characters fit the upload limit. Never split a surrogate pair.
      for (const piece of value.match(/[\s\S]{1,16384}/gu) ?? []) {
        if (buffer.length >= 32768) await sending;
        if (signal.aborted || failure) break;
        buffer += piece;
        sending ??= drain();
      }
    }
    await sending;
    if (failure) throw failure;
    if (!signal.aborted) await post("", true);
  } finally { signal.removeEventListener("abort", stop); }
}
