import type { DirectProviderType } from "../../../web/messages.ts";
import { localModelBase, relayTarget, uploadRelayText, type RelayEvent } from "../../../web/shared/model-relay.ts";

export type RelayConfig = { url: string; type: DirectProviderType; apiKey: string };
let approved: RelayConfig | undefined;
export function approveRelay(config?: RelayConfig) {
  if (approved && config && approved.url === config.url && approved.type === config.type && approved.apiKey === config.apiKey) return;
  approved = config && localModelBase(config.url) ? config : undefined;
}

export function activeRelayKey(url: string, type: DirectProviderType) {
  return approved?.url === url && approved.type === type ? approved.apiKey : "";
}

type LocalReply = { status: number; stream?: boolean; body: ReadableStream<BufferSource> };

/** One tab, one initiating HTTP request. Never accept a destination from the server alone. */
export function browserRelay(draft?: RelayConfig, listModels = false) {
  const config = draft ?? approved;
  if (!config || !localModelBase(config.url)) return;
  const { url: base, apiKey, type } = config;
  const token = crypto.randomUUID();
  const jobs = new Map<string, AbortController>();
  const headers = { "x-covel-relay": token };

  async function forward(event: Extract<RelayEvent, { type: "relay" }>) {
    const { id } = event;
    const controller = new AbortController();
    const { signal } = controller;
    jobs.set(id, controller);
    let worker: Worker | undefined, seq = 0;
    async function post(text: string, done: boolean, head?: LocalReply, failed = false) {
      const response = await fetch("/models/relay", {
        method: "POST", signal: failed ? AbortSignal.timeout(3000) : signal, headers: { ...headers, "x-covel-call": id, "content-type": "application/json" },
        body: JSON.stringify({ seq: seq++, status: head?.status, stream: head?.stream, text, done, failed }),
      });
      if (!response.ok || !(await response.json()).ok) throw new Error("Relay upload rejected");
    }
    try {
      const url = relayTarget(base, event.url, listModels ? type : undefined);
      if (!url || listModels !== (event.body === null) || url.origin === location.origin || event.protocol !== type || (!draft && config !== approved)) throw new Error("Unapproved address");
      const reply = await new Promise<LocalReply>((resolve, reject) => {
        worker = new Worker("/models/relay-worker.js?origin=" + encodeURIComponent(url.origin));
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        worker.onerror = reject;
        worker.onmessage = ({ data }) => data ? resolve(data) : reject();
        const outbound = new Headers(event.headers);
        if (apiKey) {
          if (type === "anthropic") outbound.set("x-api-key", apiKey);
          else if (type === "google") outbound.set("x-goog-api-key", apiKey);
          else outbound.set("authorization", "Bearer " + apiKey);
        }
        worker.postMessage({ ...event, headers: Object.fromEntries(outbound) });
      });
      const reader = reply.body.pipeThrough(new TextDecoderStream()).getReader();
      await uploadRelayText(reader, signal, (text, done) => post(text, done, seq === 0 ? reply : undefined));
    } catch {
      if (!signal.aborted) await post("", true, undefined, true).catch(() => {});
    } finally {
      worker?.terminate();
      jobs.delete(id);
    }
  }

  return {
    headers,
    handle(event: RelayEvent) {
      if (event.type === "relay-cancel") jobs.get(event.id)?.abort();
      else void forward(event);
    },
    close() { for (const job of jobs.values()) job.abort(); },
  };
}
