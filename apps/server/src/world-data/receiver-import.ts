import type { DataStore, MediaStore, SessionRecord } from "@covel/store";
import type { WorldDataReceiverImport } from "@covel/shared";
import { bindWorld, planBinding } from "./v2-binder.js";
import { prepareAssets } from "./v2-assets.js";
import {
  finalizeWorldDataMediaRefs,
  releaseWorldDataMediaRefs,
} from "./session-import/media-handling.js";
import { worldDataImportNotices } from "./notices.js";
import type { PluginCatalogue } from "./validate-world-package.js";
import { WorldDataImportError } from "./types.js";

export async function enableWorldReceivers(args: {
  store: DataStore;
  mediaStore?: MediaStore;
  session: SessionRecord;
  joined: readonly string[];
  active: readonly string[];
  registry: PluginCatalogue;
  worldsDirs: readonly string[];
  update: Pick<SessionRecord, "activePlugins" | "metadata" | "updatedAt">;
}): Promise<WorldDataReceiverImport | undefined> {
  const { store, mediaStore, session, joined, update } = args;
  const binding = joined.length
    ? await store.getSessionWorldBinding(session.id)
    : null;
  if (!binding) {
    await store.updateSession(session.id, update);
    return;
  }
  const revision = await store.getWorldRevision(binding.worldRevisionId);
  if (!revision) throw new WorldDataImportError("Missing world revision");
  const plan = await planBinding(
    revision,
    binding.locale,
    args.registry,
    args.active,
    binding,
  );
  const refs = await prepareAssets(
    mediaStore,
    revision.worldId,
    args.worldsDirs,
    session.id,
    plan.assets,
  );
  const added: string[] = [];
  try {
    for (const ref of refs)
      if (!(await mediaStore?.isReferencedBy(ref.id, session.id)))
        added.push(ref.id);
    await finalizeWorldDataMediaRefs({ mediaStore, refs });
    const imported = await store.withTransaction(async (tx) => {
      await tx.updateSession(session.id, {
        ...update,
        metadata: {
          ...update.metadata,
          ...(plan.provider
            ? { _dimensionProviderPluginId: plan.provider }
            : {}),
        },
      });
      return bindWorld(tx, session.id, plan, new Date().toISOString());
    });
    return {
      imported,
      conflicts: 0,
      receivers: joined.filter(
        (id) =>
          id === plan.provider ||
          plan.targets.some(
            (t) =>
              t.binding.pluginId === id &&
              !binding.receiverBindings.some(
                (b) =>
                  b.pluginId === id &&
                  b.namespace === t.binding.namespace &&
                  b.contract === t.binding.contract,
              ),
          ),
      ),
      notices: worldDataImportNotices(plan.diagnostics),
    };
  } catch (error) {
    await Promise.allSettled(
      added.map((id) => mediaStore?.removeRef(id, session.id)),
    );
    await releaseWorldDataMediaRefs({ mediaStore, refs });
    throw error;
  }
}
