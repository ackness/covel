import type {
  PermissionPluginSummary,
  PermissionsPolicyOverrides,
  PermissionsSnapshot,
  PluginGrantDecisions,
} from "@covel/shared/permissions";
import { getDesktopRestAuthHeaders } from "@/lib/desktop-bridge.js";
import { request } from "./request.js";

export type { PermissionPluginSummary, PermissionsSnapshot };

export function getPermissionsSnapshot(
  signal?: AbortSignal,
): Promise<PermissionsSnapshot> {
  return request<PermissionsSnapshot>("/api/permissions/snapshot", {
    signal,
    silentErrors: true,
    retry: false,
  });
}

export function updatePermissionsPolicy(
  policy: PermissionsPolicyOverrides | null,
): Promise<PermissionsSnapshot> {
  return request<PermissionsSnapshot>("/api/permissions/policy", {
    method: "PUT",
    headers: getDesktopRestAuthHeaders(),
    body: JSON.stringify({ policy }),
    operatorAuth: true,
  });
}

export async function listPermissionPlugins(
  signal?: AbortSignal,
): Promise<PermissionPluginSummary[]> {
  const response = await request<{ items: PermissionPluginSummary[] }>(
    "/api/permissions/plugins",
    {
      signal,
      headers: getDesktopRestAuthHeaders(),
      operatorAuth: true,
      silentErrors: true,
      retry: false,
    },
  );
  return response.items;
}

export async function setPluginGrants(
  pluginId: string,
  body: {
    readonly decisions: PluginGrantDecisions;
    readonly expectedDigest?: string;
  },
): Promise<PermissionPluginSummary> {
  const response = await request<{
    ok: boolean;
    plugin: PermissionPluginSummary;
  }>(`/api/permissions/plugins/${encodeURIComponent(pluginId)}/grants`, {
    method: "PUT",
    headers: getDesktopRestAuthHeaders(),
    body: JSON.stringify(body),
    operatorAuth: true,
  });
  return response.plugin;
}

export function deletePluginGrants(pluginId: string): Promise<{
  readonly ok: boolean;
  readonly pluginId: string;
  readonly revokedSessionGrants: number;
}> {
  return request<{
    ok: boolean;
    pluginId: string;
    revokedSessionGrants: number;
  }>(`/api/permissions/plugins/${encodeURIComponent(pluginId)}/grants`, {
    method: "DELETE",
    headers: getDesktopRestAuthHeaders(),
    operatorAuth: true,
  });
}
