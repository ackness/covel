import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { fail } from "#kernel";
import { MAX_BODY_BYTES, type AllowedModelEntry } from "./public-models.ts";
import { relayTarget, type RelayEvent } from "./shared/model-relay.ts";

export const relayReply = z.strictObject({
  seq: z.int().nonnegative(), status: z.int().min(200).max(599).optional(),
  stream: z.boolean().optional(), text: z.string(), done: z.boolean(), failed: z.boolean().optional(),
});
type Reply = z.infer<typeof relayReply>;
type Channel = { response: ServerResponse; token: string; ip: string };
// Authentication is added by the browser. Never send the session key back on an event stream.
const allowedHeaders = new Set([
  "content-type", "anthropic-version", "anthropic-beta", "ai-gateway-auth-method", "ai-gateway-protocol-version",
  "ai-language-model-id", "ai-language-model-specification-version", "ai-language-model-streaming",
]);

/** Send a model call only on the originating POST, including turns resumed by the game event stream. */
export function createModelRelay(clientIp: (request: IncomingMessage) => string) {
  const channel = new AsyncLocalStorage<Channel>();
  const pending = new Map<string, { token: string; ip: string; uploading: boolean; accept: (part: Reply) => Promise<void>; cancel: () => void }>();

  function transport(endpoint: AllowedModelEntry, parent?: AbortSignal): typeof fetch {
    return async (input, init) => {
      const current = channel.getStore();
      if (!current || current.response.destroyed || current.response.writableEnded) throw fail("unavailable", "Local model browser disconnected");
      const { response, token, ip } = current;
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const listModels = init?.method === "GET" && init.body == null;
      const url = relayTarget(endpoint.url, raw, listModels ? endpoint.type : undefined);
      const payload = init?.method === "POST" && typeof init.body === "string" ? init.body : null;
      if (!url || !init || (!listModels && payload === null)) throw fail("not_allowed", "Invalid local model request");
      if (payload && Buffer.byteLength(payload) > MAX_BODY_BYTES) throw fail("save_too_large", "Model request too large");
      if (pending.size >= 64 || response.writableNeedDrain || [...pending.values()].filter((job) => job.ip === ip).length >= 8) throw fail("rate_limited", "Too many local model requests");
      const signals = [parent, init.signal].filter((s): s is AbortSignal => !!s);
      const signal = AbortSignal.any(signals);
      signal.throwIfAborted();
      const id = randomUUID(), headers = new Headers(init.headers);
      const send = (event: RelayEvent) => response.write(`data: ${JSON.stringify(event)}\n\n`);
      const result = Promise.withResolvers<Response>();
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let seq = 0, bytes = 0;
      let drained: (() => void) | undefined;
      const timer = setTimeout(() => cancel(fail("unavailable", "Local model timed out")), 90_000);
      function finish() {
        clearTimeout(timer);
        drained?.();
        pending.delete(id);
        response.off("close", disconnect);
        signal.removeEventListener("abort", abort);
      }
      function disconnect() { cancel(fail("cancelled", "Local model browser disconnected")); }
      function abort() { cancel(signal.reason); }
      function cancel(error = fail("unavailable", "Local model unavailable. Check the address, browser permission and CORS.")) {
        if (!pending.has(id)) return;
        finish();
        if (!response.destroyed && !response.writableEnded) send({ type: "relay-cancel", id });
        if (controller) controller.error(error);
        else result.reject(error);
      }
      async function accept(part: Reply) {
        if (part.failed || part.seq !== seq || seq >= 8192) return cancel();
        seq++;
        bytes += Buffer.byteLength(part.text);
        if (bytes > MAX_BODY_BYTES) return cancel();
        if (!controller) {
          const status = part.status;
          if (!status || status === 204 || status === 205 || (status >= 300 && status < 400)) return cancel();
          const body = new ReadableStream<Uint8Array>({
            start(c) { controller = c; },
            pull() { drained?.(); drained = undefined; },
            cancel() { cancel(); },
          }, new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 }));
          result.resolve(new Response(body, { status, headers: { "content-type": part.stream ? "text/event-stream" : "application/json" } }));
        }
        timer.refresh();
        if (part.text) controller!.enqueue(Buffer.from(part.text));
        if (part.done) { finish(); controller!.close(); return; }
        // Hold the upload acknowledgement until the SDK can take another chunk.
        if ((controller!.desiredSize ?? 0) <= 0) await new Promise<void>((resolve) => { drained = resolve; });
      }
      pending.set(id, { token, ip, uploading: false, accept, cancel });
      signal.addEventListener("abort", abort, { once: true });
      response.once("close", disconnect);
      if (!response.headersSent) {
        response.setHeader("x-covel-stream", "relay");
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
        const heartbeat = setInterval(() => {
          if (!response.destroyed && !response.writableEnded) response.write(":\n\n");
        }, 15_000).unref();
        response.once("close", () => clearInterval(heartbeat));
      }
      send({ type: "relay", protocol: endpoint.type, id, url: url.href, body: payload, headers: Object.fromEntries([...headers].filter(([key]) => allowedHeaders.has(key))) });
      return result.promise;
    };
  }

  return {
    transport,
    run(request: IncomingMessage, response: ServerResponse, route: () => Promise<void>) {
      const token = request.headers["x-covel-relay"];
      if (typeof token !== "string" || !/^[a-f0-9-]{36}$/.test(token)) return route();
      return channel.run({ token, response, ip: clientIp(request) }, route);
    },
    // One bounded upload at a time per already rate-limited call.
    claimReply(request: IncomingMessage) {
      const id = request.headers["x-covel-call"];
      if (request.method !== "POST" || request.url !== "/models/relay" || typeof id !== "string") return;
      const job = pending.get(id);
      if (!job || job.uploading || job.token !== request.headers["x-covel-relay"]) return;
      job.uploading = true;
      return async (part: Reply | undefined) => {
        if (!pending.has(id)) return false;
        if (!part) job.cancel();
        else await job.accept(part);
        job.uploading = false;
        return true;
      };
    },
    close() { for (const job of pending.values()) job.cancel(); },
  };
}
