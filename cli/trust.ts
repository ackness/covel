import { basename, dirname } from "node:path";
import { z } from "zod";
import { fail, pick } from "#kernel";
import type { ExternalPluginPermission } from "../web/messages.ts";
import { commitFilePair } from "./host-io.ts";
import { describe, pluginManifest, problem, readPluginManifest, type Packs, type PluginEntry } from "./packs.ts";
import { consent, snapshot, trustFile } from "./plugins.ts";

/** Contracts that can spend money, seize the conversation, or read world secrets. */
export const SENSITIVE_CONTRACTS = new Set(["model@1", "agent@1", "watch@1", "narration@1", "kernel@1", "facts@1", "values@1"]);

const contractName = z.string().regex(/^[a-z][a-z0-9-]*@\d+$/);
export const pluginIdSchema = z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/);
export const grantPermissionSchema = z.object({
  id: pluginIdSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  uses: z.array(contractName),
  slot: pluginManifest.shape.slot.nullable(),
  scope: z.enum(["game", "host"]).optional(),
});
export const revokePermissionSchema = z.object({ id: pluginIdSchema });

export function sanitizePathError(message: string, folder: string, gamesPath?: string): string {
  const packName = basename(folder);
  let clean = message.replaceAll(folder, packName).replaceAll(folder.replaceAll("\\", "/"), packName);
  if (gamesPath && gamesPath !== ":memory:") {
    const dir = dirname(gamesPath);
    clean = clean.replaceAll(dir, "<data>").replaceAll(dir.replaceAll("\\", "/"), "<data>");
  }
  return clean.replace(/(?:[A-Za-z]:\\|\/)[^\s'"]+/g, (match) => basename(match.replaceAll("\\", "/")) || "<path>");
}

function loadTrust(gamesPath: string): { path: string; trusted: Record<string, string> } {
  try { return trustFile(gamesPath); } catch (error) {
    if (problem(error).startsWith("Expected a regular file")) throw fail("not_allowed", "trusted.json must be a regular file");
    throw fail("invalid_input", "trusted.json is invalid");
  }
}

/** Atomically writes trusted.json beside the games DB, refusing symlinks (including dangling ones). */
export function writeTrust(path: string, trusted: Record<string, string>): void {
  commitFilePair(
    [{ path, content: `${JSON.stringify(trusted, null, 2)}\n`, mode: 0o600, label: "trusted.json" }],
    { nonFileCode: "not_allowed", folderLabel: "Trust folder" },
  );
}

function readStatic(folder: string, expectedId: string) {
  const manifest = readPluginManifest(folder);
  if (manifest.id !== expectedId) throw new Error(`Plugin id changed on disk: expected ${expectedId}, found ${manifest.id}`);
  return { manifest, digest: snapshot(folder, manifest.scope === "host").digest, uses: manifest.uses.toSorted() };
}

function describeHostMeta(manifest: Pick<PluginEntry, "scope" | "permissions" | "provider">, language: string) {
  if (manifest.scope !== "host") return {};
  return {
    scope: "host" as const,
    ...(manifest.permissions ? { hostPermissions: manifest.permissions } : {}),
    ...(manifest.provider
      ? {
          provider: {
            id: manifest.provider.id,
            label: pick(manifest.provider.label, language) ?? Object.values(manifest.provider.label)[0] ?? manifest.provider.id,
            protocol: manifest.provider.protocol,
            baseUrl: manifest.provider.baseUrl,
            capabilities: [...manifest.provider.capabilities],
            defaultModels: [...manifest.provider.defaultModels],
          },
        }
      : {}),
  };
}

/** Inspects installed outside plugins purely statically from disk (never executing plugin code). */
export function inspectPermissions(packs: Packs, gamesPath: string | undefined, language: string): ExternalPluginPermission[] {
  let trusted: Record<string, string> = {}, trustError: string | undefined;
  if (gamesPath && gamesPath !== ":memory:") {
    try { trusted = trustFile(gamesPath).trusted; } catch (error) {
      trustError = problem(error).startsWith("Expected a regular file") ? "trusted.json must be a regular file" : "trusted.json is invalid";
    }
  }
  const out: ExternalPluginPermission[] = [];
  for (const entry of packs.plugins.values()) {
    if (!entry.external) continue;
    const recorded = Object.hasOwn(trusted, entry.id) ? trusted[entry.id] : undefined;
    const pack = basename(entry.folder);
    try {
      const { manifest, digest, uses } = readStatic(entry.folder, entry.id);
      const token = consent(digest, uses, manifest.slot, manifest.scope);
      const status = !recorded ? "untrusted" : recorded === token ? "trusted" : "changed";
      const loadProblem = entry.problem && !entry.problem.startsWith("not trusted") ? sanitizePathError(entry.problem, entry.folder, gamesPath) : undefined;
      const issue = trustError ?? loadProblem;
      out.push({
        ...describe({ id: entry.id, title: manifest.title, summary: manifest.summary }, language),
        pack, scope: manifest.scope, uses, slot: manifest.slot,
        sensitive: [...new Set(uses.filter((name) => SENSITIVE_CONTRACTS.has(name)))],
        ...describeHostMeta(manifest, language),
        status, digest,
        ...(issue ? { problem: issue } : {}),
      });
    } catch (error) {
      const uses = entry.uses.toSorted();
      out.push({
        ...describe(entry, language), pack, scope: entry.scope, uses,
        sensitive: [...new Set(uses.filter((name) => SENSITIVE_CONTRACTS.has(name)))],
        ...describeHostMeta(entry, language),
        status: recorded ? "changed" : "untrusted",
        problem: sanitizePathError(problem(error), entry.folder, gamesPath),
      });
    }
  }
  return out;
}

const requireTrustGames = (gamesPath: string) => { if (!gamesPath || gamesPath === ":memory:") throw fail("not_allowed", "Trust file is not configured"); };

/** Bind the reviewed code, contracts and slot. The CLI has the original manifest in its pack entry. */
export function grantPermission(packs: Packs, gamesPath: string, rawInput: z.infer<typeof grantPermissionSchema>): { digest: string; uses: string[] } {
  requireTrustGames(gamesPath);
  const input = grantPermissionSchema.parse(rawInput);
  const entry = packs.plugins.get(input.id);
  if (!entry) throw fail("not_found", `No plugin ${input.id}`);
  if (!entry.external) throw fail("not_allowed", `${input.id} is built in`);
  let fresh: ReturnType<typeof readStatic>;
  try { fresh = readStatic(entry.folder, entry.id); } catch (error) { throw fail("invalid_input", sanitizePathError(problem(error), entry.folder, gamesPath)); }
  const reviewedScope = input.scope ?? entry.scope ?? "game";
  const expectedToken = consent(fresh.digest, fresh.uses, fresh.manifest.slot, fresh.manifest.scope);
  const reviewedSlot = input.slot === undefined ? entry.slot : (input.slot ?? undefined);
  if (reviewedScope !== fresh.manifest.scope || expectedToken !== consent(input.digest, input.uses, reviewedSlot, reviewedScope))
    throw fail("conflict", "Plugin files, requested contracts or slot changed since inspection");
  const { path, trusted } = loadTrust(gamesPath);
  writeTrust(path, { ...trusted, [entry.id]: expectedToken });
  return { digest: fresh.digest, uses: fresh.uses };
}

/** Validates trusted.json and computes the updated map if any of `ids` are currently consented. */
export function planRevocations(gamesPath: string, ids: readonly string[]): { path: string; next?: Record<string, string> } {
  requireTrustGames(gamesPath);
  const { path, trusted } = loadTrust(gamesPath);
  const drop = new Set(ids.map((raw) => pluginIdSchema.parse(raw)).filter((id) => Object.hasOwn(trusted, id)));
  return drop.size === 0 ? { path } : { path, next: Object.fromEntries(Object.entries(trusted).filter(([key]) => !drop.has(key))) };
}

/** Revokes consent for an outside plugin by removing it from trusted.json. */
export function revokePermission(packs: Packs, gamesPath: string, rawId: string): void {
  requireTrustGames(gamesPath);
  const id = pluginIdSchema.parse(rawId);
  const entry = packs.plugins.get(id);
  if (entry && !entry.external) throw fail("not_allowed", `${id} is built in`);
  const { path, trusted } = loadTrust(gamesPath);
  const recorded = Object.hasOwn(trusted, id);
  if (!entry && !recorded) throw fail("not_found", `No plugin ${id}`);
  if (!recorded) return;
  writeTrust(path, Object.fromEntries(Object.entries(trusted).filter(([key]) => key !== id)));
}
