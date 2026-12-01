import type { StreamMessage } from "@/stores/session-store.js";
import {
  publicInteraction,
  readBlockInteractionRef,
} from "@covel/shared/actions";
import { isPendingInteractionMessage } from "./game-view/interaction-blocks.js";

/** Host-only references. A new frame gets a new registry, never old handles. */
export function createInteractionHandles() {
  const entries = new Map<
    string,
    { message: StreamMessage; fingerprint: string; handle: string }
  >();
  const consumed = new Set<string>();
  let closed = false;
  const fingerprint = (message: StreamMessage) =>
    JSON.stringify([message.turnId, message.block]);
  return {
    sync(messages: readonly StreamMessage[], submitted: ReadonlySet<string>) {
      for (const [id, entry] of entries) {
        const message = messages.find((item) => item.id === id);
        if (
          !message ||
          fingerprint(message) !== entry.fingerprint ||
          !isPendingInteractionMessage(message, messages, submitted)
        )
          entries.delete(id);
      }
    },
    issue(message: StreamMessage): string | undefined {
      if (
        closed ||
        !message.block ||
        !readBlockInteractionRef(message.block, message.turnId).turnId
      )
        return;
      const key = fingerprint(message);
      let entry = entries.get(message.id);
      if (entry?.fingerprint !== key) {
        entry = { message, fingerprint: key, handle: crypto.randomUUID() };
        entries.set(message.id, entry);
      }
      return consumed.has(entry.handle) ? undefined : entry.handle;
    },
    resolve(
      handle: string,
      messages: readonly StreamMessage[],
      submitted: ReadonlySet<string>,
    ) {
      if (closed || consumed.has(handle)) return;
      this.sync(messages, submitted);
      const entry = [...entries.values()].find(
        (item) => item.handle === handle,
      );
      if (!entry?.message.block) return;
      const interaction = publicInteraction(entry.message.block);
      if (interaction.type === "unavailable") return;
      return {
        blockId: entry.message.id,
        ...readBlockInteractionRef(entry.message.block, entry.message.turnId),
        type: interaction.type,
      };
    },
    consume(handle: string) {
      consumed.add(handle);
    },
    close() {
      closed = true;
      entries.clear();
      consumed.clear();
    },
  };
}
