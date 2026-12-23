/**
 * The one ledger of what the model submitted and `covel create` could not take.
 * An entry leaves it when it is resubmitted correctly, removed, or when none of
 * the paragraphs it cites is in the document any more.
 */
import { isItemId } from "../refs.js";
import { unsettledFix } from "./prompt.js";
import type { CreateRecord, UnsettledItem } from "./types.js";

export interface Rejection extends Omit<UnsettledItem, "key"> {
  /** An item id, or the `!n` key of the entry this one replaces. */
  readonly id?: string;
}

export class Unsettled {
  private readonly entries = new Map<string, UnsettledItem>();
  /** Suggestions are not taken right after author choices; these wait for the next full round. */
  private readonly waiting: UnsettledItem[] = [];
  /** Quotes of entries that were taken; if they are rejected again, these still count. */
  private readonly takenQuotes = new Map<string, readonly string[]>();
  private nextKey: number;

  constructor(
    last: CreateRecord | undefined,
    inDocument: ReadonlySet<string>,
    holdSuggestions: boolean,
  ) {
    this.nextKey = last?.nextUnsettled ?? 1;
    for (const entry of last?.unsettled ?? []) {
      const n = numberOfKey(entry.key);
      if (n !== undefined) this.nextKey = Math.max(this.nextKey, n + 1);
      if (entry.from.length > 0 && !entry.from.some((q) => inDocument.has(q)))
        continue;
      if (holdSuggestions && entry.list === "suggestions")
        this.waiting.push(entry);
      else this.entries.set(entry.key, entry);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  list(): UnsettledItem[] {
    return [...this.entries.values()];
  }

  /** One line per entry: what is wrong and how to settle it. */
  lines(): string[] {
    return this.list().map(lineOf);
  }

  /** Enters what cannot be taken and returns the line that tells the model. */
  reject({ id, ...entry }: Rejection): string {
    const known = id !== undefined ? this.entries.get(id) : undefined;
    const key =
      id && (isItemId(id) || (known && known.list === entry.list))
        ? id
        : `!${this.nextKey++}`;
    const before = this.entries.get(key);
    const name = entry.name || before?.name;
    const from = before?.from ?? this.takenQuotes.get(key) ?? [];
    const full: UnsettledItem = {
      key,
      ...(entry.list ? { list: entry.list } : {}),
      type: entry.type,
      ...(name ? { name } : {}),
      reason: entry.reason,
      from: [...new Set([...from, ...entry.from])],
    };
    this.entries.set(key, full);
    return lineOf(full);
  }

  /** The item was resubmitted and taken. */
  settle(id: string): void {
    const entry = this.entries.get(id);
    if (entry) this.takenQuotes.set(id, entry.from);
    this.entries.delete(id);
  }

  /** The model gave it up. Returns whether it was there. */
  drop(key: string): boolean {
    this.takenQuotes.delete(key);
    return this.entries.delete(key);
  }

  /** `!n` keys are never reused, so an unknown one that was given out is settled already. */
  isSpentKey(key: string): boolean {
    const n = numberOfKey(key);
    return n !== undefined && n < this.nextKey;
  }

  toRecord(): Pick<CreateRecord, "unsettled" | "nextUnsettled"> {
    const unsettled = [...this.entries.values(), ...this.waiting];
    return {
      ...(unsettled.length > 0 ? { unsettled } : {}),
      ...(this.nextKey > 1 ? { nextUnsettled: this.nextKey } : {}),
    };
  }
}

function numberOfKey(key: string): number | undefined {
  const match = /^!(\d+)$/.exec(key);
  return match ? Number(match[1]) : undefined;
}

const lineOf = (entry: UnsettledItem): string =>
  `${entry.key.startsWith("!") ? `[${entry.key}] ` : ""}${entry.reason} — ${unsettledFix(entry)}`;
