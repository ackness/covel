/**
 * Reads named exports from plugin `code/index.js` modules, enforces the
 * package-disabling rule for broken `at: check` runtimes, and resolves
 * `read`/`writes` declarations and function bindings for `runtime` items.
 */
import { isItemId, parseRef } from "../refs.js";
import {
  CREATE_KINDS,
  READ_KINDS,
  type CreateKind,
  type GiveCheckFn,
  type Item,
  type LoadedPackage,
  type PackageInfo,
  type Problem,
  type ReadKind,
  type Runtime,
  type RuntimeFn,
  type RuntimeItem,
  type StateCheckFn,
  type StateItem,
  type TypeItem,
} from "../types.js";
import { isRecord } from "../values.js";
import { hintOf, nearest } from "./near.js";
import { createReporter, reportAt, type Report } from "./report.js";
import { findType, formatScopedTypeError } from "./type-lookup.js";

const UNREADABLE_ITEM_TYPES = new Set(["trigger", "view", "runtime"]);

export type RuntimeExports = ReadonlyMap<string, unknown>;

/** Reads every named export once so what was checked is always what runs. */
export function readCodeExports(module: unknown): RuntimeExports | string {
  if (module === undefined) return "its code/ was not provided";
  if (!isRecord(module)) return "code/index.js must export functions by name";
  try {
    return new Map(Object.keys(module).map((key) => [key, module[key]]));
  } catch {
    return "reading the exports of code/index.js failed";
  }
}

const itemWho = (item: Item) => ({
  package: item.package,
  item: item.id,
  source: item.source,
});

const functionExportNames = (exports?: RuntimeExports): string[] =>
  exports
    ? [...exports]
        .filter(([k, v]) => k !== "default" && typeof v === "function")
        .map(([k]) => k)
    : [];

function bindRuntimeExport(
  pkg: LoadedPackage,
  rt: RuntimeItem,
  exports: RuntimeExports | undefined,
  unchecked: boolean,
  report: Report,
): RuntimeFn | StateCheckFn | GiveCheckFn | undefined {
  const fnName = rt.fn!;
  if (!pkg.hasCode) {
    report(
      `runtime "${rt.id}" needs function "${fnName}" in code/index.js, but package "${pkg.info!.id}" has no code/`,
      { field: "function" },
    );
    return undefined;
  }
  if (unchecked) return undefined;
  const val = exports?.get(fnName);
  if (val === undefined) {
    report(`code/index.js does not export function "${fnName}"`, {
      field: "function",
      hint: hintOf(nearest(fnName, functionExportNames(exports), 1)),
    });
    return undefined;
  }
  if (typeof val !== "function") {
    report(`export "${fnName}" in code/index.js must be a function`, {
      field: "function",
    });
    return undefined;
  }
  return val as RuntimeFn | StateCheckFn | GiveCheckFn;
}

function reportDefaultExport(
  id: string,
  exports: RuntimeExports | undefined,
  unchecked: boolean,
  problems: Problem[],
): void {
  if (!unchecked && exports?.has("default")) {
    reportAt(
      problems,
      { package: id, source: { file: "code/index.js" } },
      "default export is not supported; export functions by name",
      { field: "default" },
    );
  }
}

/**
 * Validates every `at: check` runtime in a plugin before library assembly.
 * If ANY check cannot be built (`brought` ID collision on
 * the check or its `on` state, bad `on`, missing `code/`, or missing/non-function
 * export), reports errors and returns false so the entire plugin and its
 * dependents stay inactive.
 */
export function validatePackageChecks(
  pkg: LoadedPackage,
  exports: RuntimeExports | undefined,
  unchecked: boolean,
  problems: Problem[],
  brought?: ReadonlyMap<string, Item>,
): boolean {
  const info = pkg.info!;
  if (info.kind === "world") return true;
  const id = info.id;

  const checks = pkg.items.filter(
    (i): i is RuntimeItem => i.type === "runtime" && i.at === "check",
  );
  if (checks.length === 0) return true;

  const ownItems = new Map(pkg.items.map((i) => [i.ref, i] as const));
  const ownStateIds = pkg.items
    .filter((i): i is StateItem => i.type === "state")
    .map((s) => s.id);
  const broughtCollision = (ref: string): Item | undefined => {
    const b = brought?.get(ref);
    return b &&
      (b.type === "character" || b.type === "place" || b.type === "thing")
      ? b
      : undefined;
  };

  let ok = true;
  for (const chk of checks) {
    const rep = createReporter(problems, itemWho(chk));
    const chkTaken = broughtCollision(chk.ref);
    if (chkTaken) {
      rep.report(
        `check runtime "${chk.id}" conflicts with an existing ${chkTaken.type} from this game`,
        { field: "id" },
      );
    }
    const rawOn = chk.on ?? "";
    if (rawOn !== "give") {
      const p = parseRef(rawOn);
      if (!p || p.key !== undefined || p.path.length > 0) {
        rep.report(`invalid state reference "${rawOn}" in "on"`, {
          field: "on",
        });
      } else if (p.package !== undefined && p.package !== id) {
        rep.report(
          `check "on" must be a state of "${id}", not "${p.package}"`,
          {
            field: "on",
          },
        );
      } else {
        const targetRef = `${id}#${p.id}`;
        const stateTaken = broughtCollision(targetRef);
        const existing = ownItems.get(targetRef);
        if (stateTaken) {
          rep.report(
            `state "${rawOn}" in "on" conflicts with an existing ${stateTaken.type} from this game`,
            { field: "on" },
          );
        } else if (existing?.type !== "state") {
          rep.report(
            existing
              ? `"${rawOn}" is a ${existing.type}, not a state`
              : `unknown state "${rawOn}" in "on"`,
            {
              field: "on",
              ...(existing
                ? {}
                : { hint: hintOf(nearest(p.id, ownStateIds, 1)) }),
            },
          );
        }
      }
    }
    bindRuntimeExport(pkg, chk, exports, unchecked, rep.report);
    if (rep.failed()) ok = false;
  }

  if (!ok) {
    reportDefaultExport(id, exports, unchecked, problems);
    reportAt(
      problems,
      { package: id, source: info.source },
      `package "${id}" stays inactive because a "check" runtime could not be built`,
    );
    return false;
  }
  return true;
}

/**
 * Resolves `read`, `writes`, `on`, and named JS exports for every `runtime`
 * item of active plugins, dropping individual broken `call`/`after` runtimes
 * while reporting unused or default exports in `code/index.js`.
 */
export function resolveRuntimes(params: {
  readonly active: ReadonlyMap<string, LoadedPackage>;
  readonly items: Map<string, Item>;
  readonly types: readonly TypeItem[];
  readonly pkgById: ReadonlyMap<string, PackageInfo>;
  readonly exported: ReadonlyMap<string, RuntimeExports>;
  readonly unchecked: boolean;
  readonly problems: Problem[];
}): Map<string, Runtime> {
  const { active, items, types, pkgById, exported, unchecked, problems } =
    params;
  const runtimes = new Map<string, Runtime>();

  for (const pkg of active.values()) {
    const info = pkg.info!;
    const id = info.id;
    if (info.kind === "world") {
      if (pkg.hasCode) {
        reportAt(
          problems,
          { package: id, source: { file: "code/index.js" } },
          'a world package cannot contain "code/"',
        );
      }
      continue;
    }

    const ownExports = exported.get(id);
    const usedExports = new Set<string>();
    const requestedFns = new Set<string>();
    const allowedPkgs = new Set([id, ...(pkgById.get(id)?.needs ?? [])]);
    const visibleItems = new Map<string, Item>();
    const ownStateIds: string[] = [];
    for (const item of items.values()) {
      if (
        item.package === id ||
        (allowedPkgs.has(item.package) && !item.secret)
      ) {
        visibleItems.set(item.ref, item);
      }
      if (item.package === id && item.type === "state")
        ownStateIds.push(item.id);
    }
    const allowedTypeIds = types
      .filter((t) => allowedPkgs.has(t.package))
      .flatMap((t) => [t.id, t.ref]);
    const ownReadableIds = [...visibleItems.values()]
      .filter((i) => i.package === id && !UNREADABLE_ITEM_TYPES.has(i.type))
      .map((i) => i.id);
    const visibleRefs = [...visibleItems.values()]
      .filter((i) => !UNREADABLE_ITEM_TYPES.has(i.type))
      .map((i) => i.ref);

    const ownRuntimesById = new Map<string, RuntimeItem>();
    const fnRuntimes: RuntimeItem[] = [];
    const agentRuntimes: RuntimeItem[] = [];
    for (const rt of pkg.items) {
      if (rt.type !== "runtime") continue;
      ownRuntimesById.set(rt.id, rt);
      // Only bind items that actually survived in `items` (skip any displaced by brought entities).
      if (items.get(rt.ref) !== rt) continue;
      if (rt.agent !== undefined) agentRuntimes.push(rt);
      else fnRuntimes.push(rt);
    }
    const ownCallFnIds = [...ownRuntimesById.values()]
      .filter((r) => r.agent === undefined && r.at === "call")
      .map((r) => r.id);

    // Resolve function runtimes before agent runtimes so `tools` can verify
    // that every referenced `at: call` function built cleanly regardless of order.
    for (const rt of [...fnRuntimes, ...agentRuntimes]) {
      const isAgent = rt.agent !== undefined;
      if (!isAgent) requestedFns.add(rt.fn!);

      const rep = createReporter(problems, itemWho(rt));
      const kinds: ReadKind[] = [];
      const readTypes: string[] = [];
      const refs: string[] = [];
      const writeStates: string[] = [];
      const writeTypes: string[] = [];
      let writesThing = false;
      const createKinds: CreateKind[] = [];
      const createTypes: string[] = [];
      const resolvedTools: string[] = [];
      let onRef: string | undefined;
      let boundFn: RuntimeFn | StateCheckFn | GiveCheckFn | undefined;

      if (rt.at === "check") {
        onRef = rt.on === "give" ? "give" : `${id}#${parseRef(rt.on!)!.id}`;
        items.set(rt.ref, { ...rt, on: onRef });
        if (!unchecked && ownExports) {
          boundFn = ownExports.get(rt.fn!) as StateCheckFn | GiveCheckFn;
          usedExports.add(rt.fn!);
        }
      } else {
        for (const raw of rt.read) {
          if (
            !raw.includes("#") &&
            (READ_KINDS as readonly string[]).includes(raw)
          ) {
            const kind = raw as ReadKind;
            if (!kinds.includes(kind)) kinds.push(kind);
            continue;
          }
          const p = parseRef(raw);
          if (!p || p.key !== undefined || p.path.length > 0) {
            rep.report(`invalid reference "${raw}" in "read"`, {
              field: "read",
            });
            continue;
          }
          let target: Item | undefined;
          if (p.package !== undefined) {
            if (!allowedPkgs.has(p.package)) {
              rep.report(
                `cannot read "${raw}" because "${p.package}" is not in "needs"`,
                { field: "read", hint: `add "${p.package}" to "needs"` },
              );
              continue;
            }
            target = visibleItems.get(`${p.package}#${p.id}`);
            if (!target) {
              rep.report(`unknown item or type "${raw}" in "read"`, {
                field: "read",
                hint: hintOf(nearest(raw, visibleRefs, 1)),
              });
              continue;
            }
          } else {
            target = visibleItems.get(`${id}#${p.id}`);
            if (!target) {
              const foundType = findType(types, raw, id, {
                allowedPackages: allowedPkgs,
              });
              if (foundType.ok) {
                target = foundType.type;
              } else if (
                foundType.kind === "ambiguous" ||
                foundType.kind === "outside-needs"
              ) {
                const { message, hint } = formatScopedTypeError(raw, foundType);
                rep.report(message, { field: "read", hint });
                continue;
              } else {
                rep.report(`unknown read target "${raw}"`, {
                  field: "read",
                  hint: hintOf(
                    nearest(
                      raw,
                      [...READ_KINDS, ...ownReadableIds, ...allowedTypeIds],
                      1,
                    ),
                  ),
                });
                continue;
              }
            }
          }
          if (target.type === "type") {
            if (!readTypes.includes(target.ref)) readTypes.push(target.ref);
          } else if (UNREADABLE_ITEM_TYPES.has(target.type)) {
            rep.report(`cannot read ${target.type} "${raw}" in "read"`, {
              field: "read",
            });
          } else if (!refs.includes(target.ref)) {
            refs.push(target.ref);
          }
        }

        // Own package states, "thing", and (for functions only) types in scope for `ctx.apply`.
        for (const raw of rt.writes) {
          if (raw === "thing") {
            writesThing = true;
            continue;
          }
          const p = parseRef(raw);
          if (!p || p.key !== undefined || p.path.length > 0) {
            rep.report(`invalid reference "${raw}" in "writes"`, {
              field: "writes",
            });
            continue;
          }
          const own =
            p.package === undefined || p.package === id
              ? items.get(`${id}#${p.id}`)
              : undefined;
          if (own?.type === "state") {
            if (!writeStates.includes(own.ref)) writeStates.push(own.ref);
            continue;
          }
          const foundType = findType(types, raw, id, {
            allowedPackages: allowedPkgs,
          });
          if (
            isAgent &&
            (foundType.ok ||
              foundType.kind === "ambiguous" ||
              foundType.kind === "outside-needs")
          ) {
            rep.report(
              `agent runtime "${rt.id}" cannot include type "${raw}" in "writes"; apply effects through a "call" function runtime listed in "tools"`,
              {
                field: "writes",
                hint: 'declare a "call" function runtime with that type in "writes" and list its id in "tools"',
              },
            );
          } else if (foundType.ok) {
            if (!writeTypes.includes(foundType.type.ref))
              writeTypes.push(foundType.type.ref);
          } else if (
            foundType.kind === "ambiguous" ||
            foundType.kind === "outside-needs"
          ) {
            const { message, hint } = formatScopedTypeError(raw, foundType);
            rep.report(message, { field: "writes", hint });
          } else if (p.package !== undefined && p.package !== id) {
            rep.report(
              isAgent
                ? `cannot write "${raw}": agent "writes" only allows states of "${id}" or "thing"`
                : `cannot write "${raw}": "writes" only allows states of "${id}", "thing", or types in scope`,
              { field: "writes" },
            );
          } else if (own) {
            rep.report(
              isAgent
                ? `"${raw}" is a ${own.type}, not a state`
                : `"${raw}" is a ${own.type}, not a state or type`,
              { field: "writes" },
            );
          } else {
            rep.report(
              isAgent
                ? `unknown state "${raw}" in "writes"`
                : `unknown state or type "${raw}" in "writes"`,
              {
                field: "writes",
                hint: hintOf(
                  nearest(
                    p.id,
                    isAgent
                      ? ["thing", ...ownStateIds]
                      : ["thing", ...ownStateIds, ...allowedTypeIds],
                    1,
                  ),
                ),
              },
            );
          }
        }

        // Built-in open kinds ("character" | "place" | "thing" | "note") or types in scope.
        for (const raw of rt.creates) {
          if (
            !raw.includes("#") &&
            (CREATE_KINDS as readonly string[]).includes(raw)
          ) {
            const kind = raw as CreateKind;
            if (!createKinds.includes(kind)) createKinds.push(kind);
            continue;
          }
          const p = parseRef(raw);
          if (!p || p.key !== undefined || p.path.length > 0) {
            rep.report(`invalid reference "${raw}" in "creates"`, {
              field: "creates",
            });
            continue;
          }
          const foundType = findType(types, raw, id, {
            allowedPackages: allowedPkgs,
          });
          if (foundType.ok) {
            if (!createTypes.includes(foundType.type.ref))
              createTypes.push(foundType.type.ref);
          } else if (
            foundType.kind === "ambiguous" ||
            foundType.kind === "outside-needs"
          ) {
            const { message, hint } = formatScopedTypeError(raw, foundType);
            rep.report(message, { field: "creates", hint });
          } else {
            rep.report(
              `unknown or disallowed target "${raw}" in "creates"; use ${CREATE_KINDS.join(", ")} or a type in scope`,
              {
                field: "creates",
                hint: hintOf(
                  nearest(raw, [...CREATE_KINDS, ...allowedTypeIds], 1),
                ),
              },
            );
          }
        }

        if (isAgent) {
          for (const raw of rt.tools) {
            if (!isItemId(raw)) {
              const p = parseRef(raw);
              if (p?.package !== undefined && p.package !== id) {
                rep.report(
                  `tool "${raw}" cannot reference another package "${p.package}"; "tools" only accepts IDs of "call" function runtimes in "${id}"`,
                  { field: "tools" },
                );
              } else if (p?.package === id) {
                rep.report(
                  `tool "${raw}" must be a bare runtime ID of "${id}", not a full ref`,
                  { field: "tools", hint: `use "${p.id}"` },
                );
              } else {
                rep.report(`invalid runtime id "${raw}" in "tools"`, {
                  field: "tools",
                });
              }
              continue;
            }
            const targetRt = ownRuntimesById.get(raw);
            if (!targetRt) {
              const other = items.get(`${id}#${raw}`);
              if (other) {
                rep.report(
                  `"${raw}" in "tools" is a ${other.type}, not a "call" function runtime`,
                  { field: "tools" },
                );
              } else {
                rep.report(`unknown runtime "${raw}" in "tools"`, {
                  field: "tools",
                  hint: hintOf(nearest(raw, ownCallFnIds, 1)),
                });
              }
              continue;
            }
            if (targetRt.agent !== undefined) {
              rep.report(
                `tool "${raw}" is an agent runtime; "tools" only allows "call" function runtimes`,
                { field: "tools" },
              );
              continue;
            }
            if (targetRt.at !== "call") {
              rep.report(
                `tool "${raw}" has "at: ${targetRt.at}"; "tools" only allows "at: call" function runtimes`,
                { field: "tools" },
              );
              continue;
            }
            if (!runtimes.has(targetRt.ref)) {
              rep.report(
                `agent runtime "${rt.id}" cannot use tool "${raw}" because function runtime "${targetRt.ref}" failed to build`,
                { field: "tools" },
              );
              continue;
            }
            if (!resolvedTools.includes(targetRt.ref)) {
              resolvedTools.push(targetRt.ref);
            }
          }
        } else {
          boundFn = bindRuntimeExport(
            pkg,
            rt,
            ownExports,
            unchecked,
            rep.report,
          );
          if (boundFn) usedExports.add(rt.fn!);
        }
      }

      if (rep.failed()) {
        items.delete(rt.ref);
      } else {
        runtimes.set(rt.ref, {
          ref: rt.ref,
          package: id,
          id: rt.id,
          at: rt.at,
          ...(rt.description !== undefined
            ? { description: rt.description }
            : {}),
          ...(onRef !== undefined ? { on: onRef } : {}),
          input: rt.input,
          reads: { kinds, types: readTypes, refs },
          writes: {
            states: writeStates,
            thing: writesThing,
            types: writeTypes,
          },
          creates: {
            kinds: createKinds,
            types: createTypes,
          },
          ...(rt.asks !== undefined ? { asks: rt.asks } : {}),
          ...(boundFn ? { fn: boundFn } : {}),
          ...(rt.agent !== undefined ? { agent: rt.agent } : {}),
          tools: resolvedTools,
          ...(rt.output !== undefined ? { output: rt.output } : {}),
        });
      }
    }

    reportDefaultExport(id, ownExports, unchecked, problems);
    if (!unchecked && ownExports) {
      const src = { package: id, source: { file: "code/index.js" } };
      for (const name of ownExports.keys()) {
        if (name !== "default" && !usedExports.has(name)) {
          reportAt(problems, src, `unused export "${name}"`, {
            field: name,
            hint: hintOf(nearest(name, [...requestedFns], 1)),
            notice: true,
          });
        }
      }
    }
  }

  return runtimes;
}
