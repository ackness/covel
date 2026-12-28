import type { Failure } from "#kernel";

const MODEL_FAILURE_RE =
  /authentication failed|payment required|access forbidden|endpoint or model not found|proxy authentication failed|rate limited|No model is configured|No decision model is configured|does not support/i;

export type RestoredDraft = { text: string; snapshot: string };

export function restoreStoppedDraft(current: string, pending: string): string {
  if (!pending.trim()) return current;
  if (!current.trim()) return pending;
  if (current.includes(pending)) return current;
  return `${pending}\n${current}`;
}

export function stripRestoredDraft(current: string, pending: string, restored?: RestoredDraft): string {
  if (!pending.trim()) return current;
  if (current.trim() === pending) return "";
  if (restored?.text === pending) {
    if (current === restored.snapshot && current === pending) return "";
    const prefix = `${pending}\n`;
    if (current.startsWith(prefix)) return current.slice(prefix.length);
  }
  return current;
}

export function isModelFailure(failure: Failure): boolean {
  if (failure.code === "rate_limited") return true;
  return failure.code === "unavailable" && MODEL_FAILURE_RE.test(failure.message);
}

export function noticeDetail(failure: Failure, localizedCode: string, explicitExtra?: string): string | undefined {
  const extra = explicitExtra?.trim();
  if (extra && extra !== localizedCode) return extra;
  if (failure.code !== "unavailable" && failure.code !== "not_allowed") return undefined;
  const message = failure.message.trim();
  return message && message !== localizedCode ? message : undefined;
}
