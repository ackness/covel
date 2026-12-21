import { hiddenPluginDataNamespace } from "@covel/shared";
import type { DataStore } from "@covel/store";
import type { SessionReceiverBinding } from "@covel/shared/world-content";

type Reader = Partial<Pick<DataStore, "getSessionWorldBinding">>;
export function receiverNamespace(b: SessionReceiverBinding) {
  return b.visibility === "hidden"
    ? hiddenPluginDataNamespace(b.namespace)
    : b.namespace;
}

/** Resolve logical names only inside the receiving plugin's own execution. */
export async function ownNamespace(
  store: Reader,
  sessionId: string,
  pluginId: string,
  namespace: string,
) {
  if (namespace.startsWith("_")) return namespace;
  const binding = await store.getSessionWorldBinding?.(sessionId);
  const receiver = binding?.receiverBindings.find(
    (b) => b.pluginId === pluginId && b.namespace === namespace,
  );
  return receiver ? receiverNamespace(receiver) : namespace;
}

export async function readonlyNamespace(
  store: Reader,
  sessionId: string,
  pluginId: string,
  namespace: string,
) {
  const binding = await store.getSessionWorldBinding?.(sessionId);
  return (
    binding?.receiverBindings.some(
      (b) =>
        b.pluginId === pluginId &&
        b.readMode === "readonly" &&
        (b.namespace === namespace || receiverNamespace(b) === namespace),
    ) ?? false
  );
}
