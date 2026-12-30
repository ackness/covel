export * from "../../../web/shared/model-presets.ts";

/** Yields one macrotask after React commits refreshed `info` before notifying live `covel:models` listeners. */
export async function emitModelsUpdated(hasModel: boolean, cleared = false): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, 0));
  dispatchEvent(new CustomEvent("covel:models", { detail: { hasModel, cleared } }));
}
