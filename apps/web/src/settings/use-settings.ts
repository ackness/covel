import i18n from "i18next";
import { useCallback, useSyncExternalStore } from "react";
import {
  SettingsRevisionConflictError,
  type ServerSettingState,
  type SettingKey,
  type SettingsStoreApi,
} from "@covel/settings";
import { emitToast } from "@/lib/toast-channel.js";
import { getSettings } from "./store.js";

function readSettingValue<T>(store: SettingsStoreApi, key: SettingKey): T {
  return store.get<T>(key);
}

function readSettingHas(store: SettingsStoreApi, key: SettingKey): boolean {
  return store.has(key);
}

function readServerSetting(
  store: SettingsStoreApi,
  key: SettingKey,
): ServerSettingState | undefined {
  return store.serverSetting(key);
}

function useSettingSnapshot<T>(
  key: SettingKey,
  read: (store: SettingsStoreApi, key: SettingKey) => T,
): T {
  const store = getSettings();
  const subscribe = useCallback(
    (notify: () => void) => store.subscribe(key, () => notify()),
    [store, key],
  );
  const getSnapshot = useCallback(() => read(store, key), [store, key, read]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

async function runSettingMutation(mutate: () => Promise<void>): Promise<void> {
  try {
    await mutate();
  } catch (err) {
    // The store-level listener owns CAS conflicts so imperative
    // fire-and-forget writes and widget writes share one notification.
    if (err instanceof SettingsRevisionConflictError) return;
    emitToast(
      "error",
      i18n.t("settings.saveFailed", {
        defaultValue: "Could not save setting",
      }) as string,
      err instanceof Error ? err.message : String(err),
    );
    // Deliberately not rethrown: every call site is `void setValue(...)`,
    // so rethrowing would only produce an unhandled rejection. The toast
    // is the handling.
  }
}

/**
 * Read one setting reactively. Writes go through `set` (async; the return
 * value auto-updates once the store persists).
 *
 * Every widget call site is fire-and-forget (`void setValue(...)`), so a
 * rejected write would otherwise be invisible: the field keeps showing the
 * typed value while storage still holds the old one. Surface it here — one
 * chokepoint covers every widget.
 */
export function useSetting<T>(
  key: SettingKey,
): [T, (value: T) => Promise<void>] {
  const store = getSettings();
  const value = useSettingSnapshot<T>(key, readSettingValue);
  const setValue = useCallback(
    (next: T) => runSettingMutation(() => store.set<T>(key, next)),
    [store, key],
  );
  return [value, setValue];
}

/**
 * Whether the player set this key, and a way to drop that value. A cleared
 * key reads its default again, and a plugin setting follows the world again.
 */
export function useSettingOverride(
  key: SettingKey,
): [boolean, () => Promise<void>] {
  const store = getSettings();
  const overridden = useSettingSnapshot(key, readSettingHas);
  const restoreDefault = useCallback(
    () => runSettingMutation(() => store.clear(key)),
    [store, key],
  );
  return [overridden, restoreDefault];
}

/**
 * What the server says about a `scope: "server"` setting: whether it has
 * answered, and whether the player may change the value here. Undefined for a
 * setting of this device.
 */
export function useServerSettingState(
  key: SettingKey,
): ServerSettingState | undefined {
  return useSettingSnapshot(key, readServerSetting);
}

/** Access the store imperatively (e.g. for import/export, bulk ops). */
export function useSettingsStore(): SettingsStoreApi {
  return getSettings();
}
