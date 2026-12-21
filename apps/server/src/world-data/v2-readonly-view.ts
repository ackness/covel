import type { DataStore, PluginDataRecord, SessionRecord } from "@covel/store";
import { isHiddenPluginDataNamespace } from "@covel/shared";
import type { PluginRegistry } from "@covel/plugin-loader";
import { createRevisionCache } from "./revision-cache.js";
import { receiverNamespace, readonlyNamespace } from "@covel/runtime";
import { resolveRevision } from "./v2-resolver.js";
import { resolveAssets } from "./v2-assets.js";
import { WorldDataImportError } from "./types.js";

/** Only scoped reads see definitions. Snapshot and branch capture keep physical state. */
export function worldReadonlyView(
  store: DataStore,
  registry: PluginRegistry,
  authorized: (session: SessionRecord, pluginId: string) => Promise<boolean>,
): DataStore {
  let generation = 0;
  registry.onChange(() => {
    generation++;
  });
  const cache = createRevisionCache<{ key: string; value: unknown }[]>(128);
  async function lookup(
    sessionId: string,
    pluginId: string,
    namespace?: string,
  ) {
    const binding = await store.getSessionWorldBinding(sessionId);
    const matches = binding?.receiverBindings.filter(
      (b) =>
        (b.readMode === "readonly" || b.visibility === "hidden") &&
        b.pluginId === pluginId &&
        (namespace === undefined || receiverNamespace(b) === namespace),
    );
    if (!binding || !matches?.length) return null;
    const rows: PluginDataRecord[] = [];
    const session = await store.getSession(sessionId);
    const allowed =
      session?.activePlugins.includes(pluginId) &&
      (await authorized(session, pluginId));
    const current = allowed ? registry.getCurrent(pluginId) : undefined;
    const declarations =
      current?.status === "error"
        ? undefined
        : current?.packageManifest?.plugin.contributes?.data;
    // Physical seed rows carry no contract ID. Deny the whole namespace if
    // any of its hidden bindings can no longer be verified.
    const blocked = new Set<string>();
    for (const b of matches) {
      const decl = declarations?.[b.namespace];
      if (
        !decl?.accepts?.includes(b.contract) ||
        (decl.visibility ?? "public") !== b.visibility ||
        (decl.readMode ?? "readonly") !== b.readMode
      )
        blocked.add(receiverNamespace(b));
    }
    const { worldRevisionId, locale } = binding;
    for (const b of matches) {
      const ns = receiverNamespace(b);
      if (blocked.has(ns) || b.readMode === "seed") continue;
      const decl = declarations?.[b.namespace];
      if (!decl) continue;
      const entries = await cache(
        JSON.stringify([worldRevisionId, locale, pluginId, ns, b.contract]),
        String(generation),
        async () => {
          const revision = await store.getWorldRevision(worldRevisionId);
          if (!revision || revision.worldId !== binding.worldId)
            throw new WorldDataImportError("Missing world revision");
          const { records } = await resolveRevision(revision, locale, registry);
          return records
            .filter(
              (item) =>
                item.visibility === b.visibility &&
                item.contract === b.contract,
            )
            .map(({ key, value }) => {
              if (decl.assets)
                resolveAssets(
                  value,
                  decl.assets,
                  revision.publicContent.assets,
                  pluginId,
                );
              return { key, value };
            });
        },
      );
      for (const { key, value } of entries)
        rows.push({
          id: JSON.stringify([worldRevisionId, pluginId, ns, key]),
          sessionId,
          pluginId,
          namespace: ns,
          key,
          value,
          createdAt: b.boundAt,
          updatedAt: b.boundAt,
        });
    }
    if (
      namespace !== undefined &&
      !blocked.has(namespace) &&
      matches.every((b) => b.readMode === "seed")
    )
      return null;
    return { rows, blocked };
  }
  const list: DataStore["listPluginData"] = async (
    sessionId,
    pluginId,
    ns,
    page,
  ) => {
    const definitions = await lookup(sessionId, pluginId, ns);
    if (!definitions)
      return store.listPluginData(sessionId, pluginId, ns, page);
    const rows =
      ns !== undefined
        ? definitions.rows
        : [
            ...(await store.listPluginData(sessionId, pluginId)).filter(
              (row) => !definitions.blocked.has(row.namespace),
            ),
            ...definitions.rows,
          ];
    const start = page?.offset ?? 0;
    return rows.slice(
      start,
      page?.limit === undefined ? undefined : start + page.limit,
    );
  };
  async function writable(sessionId: string, pluginId: string, ns: string) {
    if (await readonlyNamespace(store, sessionId, pluginId, ns))
      throw new WorldDataImportError("Read-only world definition");
  }
  const methods: Partial<DataStore> = {
    listPluginData: list,
    async getPluginData(sessionId, pluginId, ns, key) {
      const rows = (await lookup(sessionId, pluginId, ns))?.rows;
      return rows
        ? (rows.find((row) => row.key === key) ?? null)
        : store.getPluginData(sessionId, pluginId, ns, key);
    },
    async getPluginDataPromptWindow(sessionId, pluginId, ns, max) {
      if (isHiddenPluginDataNamespace(ns)) return { entries: [], total: 0 };
      const rows = (await lookup(sessionId, pluginId, ns))?.rows;
      return rows
        ? { entries: rows.slice(0, max), total: rows.length }
        : store.getPluginDataPromptWindow(sessionId, pluginId, ns, max);
    },
    async compareAndSetPluginData(row, expected) {
      await writable(row.sessionId, row.pluginId, row.namespace);
      return store.compareAndSetPluginData(row, expected);
    },
    async compareAndSetPluginDataBatch(sessionId, pluginId, rows) {
      for (const row of rows)
        await writable(sessionId, pluginId, row.namespace);
      return store.compareAndSetPluginDataBatch(sessionId, pluginId, rows);
    },
    async setPluginData(row) {
      await writable(row.sessionId, row.pluginId, row.namespace);
      return store.setPluginData(row);
    },
    async setPluginDataBatch(rows) {
      for (const row of rows)
        await writable(row.sessionId, row.pluginId, row.namespace);
      return store.setPluginDataBatch(rows);
    },
    async deletePluginData(id, plugin, ns, key) {
      await writable(id, plugin, ns);
      return store.deletePluginData(id, plugin, ns, key);
    },
  };
  return new Proxy(store, {
    get(target, key, receiver) {
      return Object.hasOwn(methods, key)
        ? Reflect.get(methods, key)
        : Reflect.get(target, key, receiver);
    },
  });
}
