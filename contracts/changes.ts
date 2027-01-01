import { z } from "zod";
import { defineContract, fail } from "#kernel";
import { now } from "./values.ts";

/** For whoever wants to act when a value of the world changes. It runs inside the same step; if it fails, the value stays as it was. */
export const changes = defineContract("changes@1", {
  methods: {
    changed: {
      description: "A value has just changed. It may be one the player does not see.",
      input: z.object({ id: z.string(), before: now, now }),
      output: z.null(),
      effect: "write",
    },
  },
});

export type ChangeNotice = z.output<typeof changes.methods.changed.input>;

type DispatchCtx = {
  signal: AbortSignal;
  state: { get(key: "pending"): Promise<number[]>; set(key: "pending", value: number[]): Promise<void> };
  use: { listeners: readonly { changed(input: ChangeNotice): Promise<null> }[] };
};

const MAX_DISPATCHES = 30;

/**
 * Draft-local, ordered, rollback-aware dispatcher for changes@1 emitters.
 * Event payloads stay per step AbortSignal while queued ids live in draft state so
 * sibling concurrent drafts drain independently and rolled-back child calls never fire.
 */
export function createChangeDispatcher(source: string) {
  const buses = new WeakMap<AbortSignal, { nextId: number; byId: Map<number, ChangeNotice> }>();
  return async function dispatchChanges(ctx: DispatchCtx, events: readonly ChangeNotice[]): Promise<void> {
    if (ctx.use.listeners.length === 0 || events.length === 0) return;
    let bus = buses.get(ctx.signal);
    if (!bus) buses.set(ctx.signal, (bus = { nextId: 0, byId: new Map() }));
    const rawPrev = await ctx.state.get("pending");
    // Advance past any stale persisted ids from earlier saves so new ids can never collide with them.
    for (const id of rawPrev) if (id > bus.nextId) bus.nextId = id;
    const prev = rawPrev.filter((id) => bus.byId.has(id));
    const isOwner = prev.length === 0;
    const added: number[] = [];
    for (const ev of events) {
      const id = ++bus.nextId;
      bus.byId.set(id, ev);
      added.push(id);
    }
    await ctx.state.set("pending", [...prev, ...added]);
    if (!isOwner) return;
    let dispatches = 0;
    for (;;) {
      const ids = await ctx.state.get("pending");
      if (ids.length === 0) break;
      const head = ids[0]!;
      const event = bus.byId.get(head);
      if (event) {
        if (++dispatches > MAX_DISPATCHES) throw fail("internal", `Calls go in a circle: ${source} changes`);
        try {
          for (const listener of ctx.use.listeners) await listener.changed(event);
        } finally {
          bus.byId.delete(head);
        }
      }
      const after = await ctx.state.get("pending");
      await ctx.state.set("pending", after[0] === head ? after.slice(1) : after);
    }
  };
}
