import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { fail } from "#kernel";
import type { ExternalPluginPermission } from "../web/messages.ts";
import { describe, problem, readPluginManifest, type Packs } from "./packs.ts";
import { consent, snapshot, trustFile } from "./plugins.ts";

/** Contracts that can spend money, seize the conversation, or read world secrets. */
export const SENSITIVE_CONTRACTS = new Set(["model@1", "kernel@1", "facts@1", "values@1"]);

const contractName = z.string().regex(/^[a-z][a-z0-9-]*@\d+$/);
export const pluginIdSchema = z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/);
export const grantPermissionSchema = z.object({
  id: pluginIdSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  uses: z.array(contractName),
});
export const revokePermissionSchema = z.object({ id: pluginIdSchema });

export function sanitizePathError(message: string, folder: string, gamesPath?: string): string {
  const packName = basename(folder);
  const normFolder = folder.replaceAll("\\", "/");
  let clean = message.replaceAll(folder, packName).replaceAll(normFolder, packName);
  if (gamesPath && gamesPath !== ":memory:") {
    const dir = dirname(gamesPath);
    const normDir = dir.replaceAll("\\", "/");
    clean = clean.replaceAll(dir, "<data>").replaceAll(normDir, "<data>");
  }
  return clean.replace(/(?:[A-Za-z]:\\|\/)[^\s'"]+/g, (match) => basename(match.replaceAll("\\", "/")) || "<path>");
}

function loadTrust(gamesPath: string): { path: string; trusted: Record<string, string> } {
  try {
    return trustFile(gamesPath);
  } catch (error) {
    const msg = problem(error);
    if (msg.startsWith("Expected a regular file")) throw fail("not_allowed", "trusted.json must be a regular file");
    throw fail("invalid_input", "trusted.json is invalid");
  }
}

/** Atomically writes trusted.json beside the games DB, refusing symlinks (including dangling ones). */
export function writeTrust(path: string, trusted: Record<string, string>): void {
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true });
  if (!lstatSync(folder).isDirectory()) throw fail("not_allowed", "Trust folder must be a directory");
  try {
    if (!lstatSync(path).isFile()) throw fail("not_allowed", "trusted.json must be a regular file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmp = join(folder, `.trusted.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(trusted, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw error;
  }
}

function readStatic(folder: string, expectedId: string): { manifest: ReturnType<typeof readPluginManifest>; digest: string; uses: string[] } {
  const manifest = readPluginManifest(folder);
  if (manifest.id !== expectedId) throw new Error(`Plugin id changed on disk: expected ${expectedId}, found ${manifest.id}`);
  const { digest } = snapshot(folder);
  return { manifest, digest, uses: manifest.uses.toSorted() };
}

/**
 * Inspects installed outside plugins purely statically from disk (never executing plugin code).
 * Uses the exact same digest and consent token format as `cli/pack.ts trust`.
 */
export function inspectPermissions(packs: Packs, gamesPath: string | undefined, language: string): ExternalPluginPermission[] {
  let trusted: Record<string, string> = {};
  let trustError: string | undefined;
  if (gamesPath && gamesPath !== ":memory:") {
    try {
      trusted = trustFile(gamesPath).trusted;
    } catch (error) {
      const msg = problem(error);
      trustError = msg.startsWith("Expected a regular file") ? "trusted.json must be a regular file" : "trusted.json is invalid";
    }
  }
  const out: ExternalPluginPermission[] = [];
  for (const entry of packs.plugins.values()) {
    if (!entry.external) continue;
    const recorded = Object.hasOwn(trusted, entry.id) ? trusted[entry.id] : undefined;
    const pack = basename(entry.folder);
    try {
      const { manifest, digest, uses } = readStatic(entry.folder, entry.id);
      const token = consent(digest, uses);
      const status = !recorded ? "untrusted" : recorded === token ? "trusted" : "changed";
      const loadProblem = entry.problem && !entry.problem.startsWith("not trusted")
        ? sanitizePathError(entry.problem, entry.folder, gamesPath)
        : undefined;
      const issue = trustError ?? loadProblem;
      out.push({
        ...describe({ id: entry.id, title: manifest.title, summary: manifest.summary }, language),
        pack,
        uses,
        sensitive: [...new Set(uses.filter((name) => SENSITIVE_CONTRACTS.has(name)))],
        status,
        digest,
        ...(issue ? { problem: issue } : {}),
      });
    } catch (error) {
      const uses = entry.uses.toSorted();
      out.push({
        ...describe(entry, language),
        pack,
        uses,
        sensitive: [...new Set(uses.filter((name) => SENSITIVE_CONTRACTS.has(name)))],
        status: recorded ? "changed" : "untrusted",
        problem: sanitizePathError(problem(error), entry.folder, gamesPath),
      });
    }
  }
  return out;
}

/**
 * Grants consent to an outside plugin, binding BOTH exact code/text digest AND declared contracts
 * to prevent TOCTOU tampering between inspection and consent.
 */
export function grantPermission(packs: Packs, gamesPath: string, rawInput: z.infer<typeof grantPermissionSchema>): { digest: string; uses: string[] } {
  if (!gamesPath || gamesPath === ":memory:") throw fail("not_allowed", "Trust file is not configured");
  const input = grantPermissionSchema.parse(rawInput);
  const entry = packs.plugins.get(input.id);
  if (!entry) throw fail("not_found", `No plugin ${input.id}`);
  if (!entry.external) throw fail("not_allowed", `${input.id} is built in`);
  let fresh: ReturnType<typeof readStatic>;
  try {
    fresh = readStatic(entry.folder, entry.id);
  } catch (error) {
    throw fail("invalid_input", sanitizePathError(problem(error), entry.folder, gamesPath));
  }
  const expectedToken = consent(fresh.digest, fresh.uses);
  if (fresh.digest !== input.digest || expectedToken !== consent(input.digest, input.uses)) {
    throw fail("conflict", "Plugin files or requested contracts changed since inspection");
  }
  const { path, trusted } = loadTrust(gamesPath);
  const next = { ...trusted, [entry.id]: expectedToken };
  writeTrust(path, next);
  return { digest: fresh.digest, uses: fresh.uses };
}

/** Validates trusted.json and computes the updated map if any of `ids` are currently consented. */
export function planRevocations(gamesPath: string, ids: readonly string[]): { path: string; next?: Record<string, string> } {
  if (!gamesPath || gamesPath === ":memory:") throw fail("not_allowed", "Trust file is not configured");
  const { path, trusted } = loadTrust(gamesPath);
  const drop = new Set(ids.map((raw) => pluginIdSchema.parse(raw)).filter((id) => Object.hasOwn(trusted, id)));
  if (drop.size === 0) return { path };
  return { path, next: Object.fromEntries(Object.entries(trusted).filter(([key]) => !drop.has(key))) };
}

/** Revokes consent for an outside plugin by removing it from trusted.json. */
export function revokePermission(packs: Packs, gamesPath: string, rawId: string): void {
  if (!gamesPath || gamesPath === ":memory:") throw fail("not_allowed", "Trust file is not configured");
  const id = pluginIdSchema.parse(rawId);
  const entry = packs.plugins.get(id);
  if (entry && !entry.external) throw fail("not_allowed", `${id} is built in`);
  const { path, trusted } = loadTrust(gamesPath);
  const recorded = Object.hasOwn(trusted, id);
  if (!entry && !recorded) throw fail("not_found", `No plugin ${id}`);
  if (!recorded) return;
  const next = Object.fromEntries(Object.entries(trusted).filter(([key]) => key !== id));
  writeTrust(path, next);
}
