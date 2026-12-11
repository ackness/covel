import type { MiddlewareHandler } from "hono";
import { compress } from "hono/compress";

/** The local model relay passes a model's answer through as it streams. */
const STREAMED_API_PATH = /^\/api\/model-relay\//;

/**
 * Gzip for API answers: a world document or a session snapshot is JSON of a
 * few hundred KB that shrinks to about a third. Event streams keep their
 * chunks as sent (`compress` leaves `text/event-stream` alone), and so do
 * the model relay's streamed answers, which this skips by path.
 */
export function apiCompression(): MiddlewareHandler {
  const gzip = compress({ encoding: "gzip" });
  return (c, next) =>
    STREAMED_API_PATH.test(c.req.path) ? next() : gzip(c, next);
}
