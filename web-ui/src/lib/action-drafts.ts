import type { ShownStep } from "../../../web/messages.ts";
import { restoreStoppedDraft } from "../../../web/shared/session-notice.ts";

// Keep the next input separate from the unconfirmed submission, even while showing both.
type Draft = { text: string; requests: string[]; pending?: string; joined?: boolean; seen?: number; change?: string; rewriteOf?: string };
export type PendingEdit = { seq: number; parent: number; said?: string; request?: string; text: string };
const key = (id: string) => "covel:drafts:" + id;

/** A single tab's ordinary actions. Edits to history never replace them. */
export class ActionDrafts {
  // Interrupted history edits are offered again only when reopening the same turn in memory.
  readonly edits = new Map<number, PendingEdit>();
  private entries = new Map<number, Draft>();
  private id?: string;
  tip?: number;

  constructor(id?: string) {
    this.id = id;
    if (!id) return;
    try {
      for (const [seq, entry] of JSON.parse(sessionStorage.getItem(key(id)) ?? "[]")) {
        if (Number.isInteger(seq) && typeof entry?.text === "string" &&
          Array.isArray(entry.requests) && entry.requests.every((id: unknown) => typeof id === "string") &&
          (entry.pending === undefined || typeof entry.pending === "string") &&
          (entry.joined === undefined || typeof entry.joined === "boolean") &&
          (entry.seen === undefined || Number.isInteger(entry.seen)) &&
          (entry.rewriteOf === undefined || typeof entry.rewriteOf === "string") &&
          (entry.change === undefined || typeof entry.change === "string")) this.entries.set(seq, entry);
      }
    } catch { /* Storage is optional. */ }
  }

  get current() { return this.tip === undefined ? undefined : this.entries.get(this.tip); }

  remap(id: string) {
    if (this.id) moveActionDrafts(this.id, id);
    this.id = id;
  }

  get text() { return this.textOf(this.current); }

  private textOf(entry?: Draft) {
    const { text = "", pending, joined } = entry ?? {};
    if (pending && joined) return pending + "\n" + text;
    return pending ? restoreStoppedDraft(text, pending) : text;
  }

  // Keep the rewind's submission separate from both ordinary branch drafts.
  beginRewrite(seen: number, rewriteOf?: string) {
    this.tip = seen;
    this.entries.set(seen, { text: "", requests: [], rewriteOf });
  }

  rewriteText(request: string) {
    for (const entry of this.entries.values()) if (entry.rewriteOf === request) return this.textOf(entry);
  }

  edit(text: string, sending?: string) {
    const entry = this.current ?? { text: "", requests: [] };
    if (!entry.pending || sending === entry.requests.at(-1)) return this.set({ ...entry, text });
    // Keep an automatically joined prefix separate even after the player changes the suffix.
    const prefix = entry.pending + "\n";
    if (this.text === prefix + entry.text && text.startsWith(prefix)) {
      this.set({ ...entry, text: text.slice(prefix.length), joined: true });
    } else this.set({ ...entry, text, pending: undefined });
  }

  submit(draft: string, action: string, request: string, seen: number) {
    const pending = draft.trim() === action ? draft : action;
    const text = pending === draft ? "" : draft;
    const { requests = [], rewriteOf } = this.current ?? {};
    if (requests.at(-1) !== request) requests.push(request);
    // Replace the previous attempt in the same storage write as the new submission.
    if (rewriteOf) {
      for (const [seq, entry] of this.entries) if (entry.rewriteOf === rewriteOf && seq !== this.tip) this.entries.delete(seq);
    }
    this.set({ text, requests, pending, seen, rewriteOf });
    return text;
  }

  confirm(request: string, advanced = true) {
    const entry = this.current;
    if (entry?.requests.at(-1) !== request) return;
    this.set(advanced ? { ...entry, pending: undefined, rewriteOf: undefined } : { text: entry.text, requests: [] });
  }

  // Keep the link to a possible late commit, but retry a stopped action with a fresh request.
  stop(request: string) {
    const entry = this.current;
    if (entry?.requests.at(-1) === request) this.set({ ...entry, seen: undefined });
  }

  followChange(request: string, seen: number) {
    const entry = this.current ?? { text: "", requests: [] };
    this.set({ ...entry, change: request, seen });
  }

  private set(entry: Draft) {
    if (this.tip === undefined) return;
    // A blank composer can still receive new text before the stream catches up.
    if (entry.text || entry.requests.length || entry.change) this.entries.set(this.tip, entry);
    else this.entries.delete(this.tip);
    if (!this.id) return;
    try {
      if (this.entries.size) sessionStorage.setItem(key(this.id), JSON.stringify([...this.entries]));
      else sessionStorage.removeItem(key(this.id));
    } catch { /* Keep in-memory drafts if browser storage is blocked or full. */ }
  }

  // An older attempt can succeed after a newer one was submitted from the same head.
  select(tip: number, steps: readonly Pick<ShownStep, "seq" | "request">[], advancing: boolean, seen = tip) {
    const previous = this.tip;
    // A reload during a rewrite can find an unconfirmed submission at the rewind step.
    this.tip = this.entries.has(seen) ? seen : tip;
    // Returning here via undo invalidates the old request even though the branch tip is unchanged.
    if (this.current?.seen !== undefined && this.current.seen !== seen) this.set({ text: this.text, requests: [] });
    for (const [seq, entry] of this.entries) {
      if (seq === this.tip) continue;
      const arrived = steps.findLast((s) => s.request && entry.requests.includes(s.request))?.request;
      const changed = entry.change && steps.some((s) => s.request === entry.change);
      if (!arrived && !changed && !(advancing && previous === seq && steps.some((s) => s.seq === seq))) continue;
      this.entries.delete(seq);
      delete entry.change;
      delete entry.rewriteOf;
      if (arrived) {
        entry.requests = entry.requests.slice(entry.requests.indexOf(arrived) + 1);
        if (!entry.requests.length) delete entry.pending;
      }
      this.set(this.current ?? entry);
    }
  }
}

export function moveActionDrafts(id: string, nextId?: string): void {
  if (id === nextId) return;
  try {
    const saved = sessionStorage.getItem(key(id));
    if (nextId && saved && !sessionStorage.getItem(key(nextId))) sessionStorage.setItem(key(nextId), saved);
    sessionStorage.removeItem(key(id));
  } catch { /* Storage is optional. */ }
}
