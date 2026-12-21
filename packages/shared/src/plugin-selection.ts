import type { ExtensionDeclaration } from "./extension-points/index.js";
import {
  kernelExtensionPoints,
  isKernelExtensionContract,
  INVALID_KERNEL_CONFLICT,
  kernelConflictMessage,
} from "./extension-points/contracts.js";
import { isSingleProviderContract } from "./framework-contracts.js";
import type { PluginRuntimeSummary } from "./types/plugin-api.js";
import type { PluginManifest } from "./types/plugin-manifest.js";

export interface SessionPluginCandidate {
  readonly id: string;
  readonly kind: "core" | "plugin";
  readonly source: "builtin" | "community";
  readonly authorized: boolean;
  readonly provides?: PluginManifest["provides"];
  /** Data destinations, separate from runtime and service capabilities. */
  readonly acceptsWorldData?: readonly string[];
  readonly runtimes?: readonly Pick<
    PluginRuntimeSummary,
    "presentation" | "stage"
  >[];
  readonly requires?: readonly string[];
  readonly conflicts?: readonly string[];
  readonly extensions?: readonly ExtensionDeclaration[];
  /** Topics of `contributes.events`; one session has one declarer per topic. */
  readonly eventTopics?: readonly string[];
}
export interface PluginResolutionRejection {
  readonly pluginId: string;
  readonly code:
    | typeof INVALID_KERNEL_CONFLICT
    | "unknown-plugin"
    | "approval-required"
    | "excluded"
    | "missing-provider"
    | "ambiguous-provider"
    | "conflict"
    | "single-provider-conflict"
    | "event-topic-conflict"
    | "default-replaced";
  readonly reason: string;
  readonly candidates?: readonly string[];
  readonly path?: readonly (string | number)[];
  /** The required contract nobody provides, on a dependency rejection. */
  readonly contract?: string;
}
/**
 * A plugin turned off because something it requires is missing or has
 * several providers. It is not the player's choice: the session plays on
 * without it and tells the player which contract it waits for.
 */
export const isDependencyRejection = (
  item: PluginResolutionRejection,
): item is PluginResolutionRejection & { readonly contract: string } =>
  (item.code === "missing-provider" || item.code === "ambiguous-provider") &&
  item.contract !== undefined;
/** A contract the session's world requires that no active plugin provides. */
export interface UnmetWorldRequirement {
  readonly contract: string;
  readonly code:
    | "missing-provider"
    | "ambiguous-provider"
    | "approval-required"
    | "excluded";
  readonly candidates?: readonly string[];
}
export interface SessionPluginResolution {
  readonly active: string[];
  readonly autoAdded: string[];
  readonly rejected: PluginResolutionRejection[];
  readonly unmet: UnmetWorldRequirement[];
  readonly unmetData: UnmetWorldRequirement[];
}
/**
 * Requirements that are a setup problem (no provider, or several and none
 * chosen) rather than a choice the player made. Neither stops a session: it
 * starts without that part of the world, and the player is told.
 */
export const isBlockingWorldRequirement = (item: UnmetWorldRequirement) =>
  item.code === "missing-provider" || item.code === "ambiguous-provider";
const singlePoints = new Set<string>(
  Object.values(kernelExtensionPoints)
    .filter((point) => point.mode === "single")
    .map((point) => point.id),
);
/** Kernel dependencies require implementations, not a root capability claim. */
export const providedContracts = (
  plugin: Pick<SessionPluginCandidate, "provides" | "extensions">,
): string[] => contracts(plugin as SessionPluginCandidate);
const contracts = (plugin: SessionPluginCandidate): string[] => [
  ...(plugin.provides ?? [])
    .map((p) => (typeof p === "string" ? p : p.contract))
    .filter((contract) => !isKernelExtensionContract(contract)),
  ...(plugin.extensions ?? []).flatMap((extension) => [
    extension.point,
    ...(extension.point === kernelExtensionPoints.uiSlot.id && extension.slot
      ? [extension.slot]
      : []),
  ]),
];
/**
 * The written conflicts that still decide something. A conflict with a
 * single-provider framework contract is implied by the contract itself.
 */
const writtenConflicts = (plugin: SessionPluginCandidate): string[] =>
  (plugin.conflicts ?? []).filter(
    (contract) => !isSingleProviderContract(contract),
  );
const isDefault = (plugin: SessionPluginCandidate, contract: string) =>
  plugin.provides?.some(
    (p) => typeof p !== "string" && p.contract === contract && p.default,
  ) ?? false;

/** One deterministic authority for requested, excluded and dependency activation. */
export function resolveSessionPlugins(args: {
  readonly requested: readonly string[];
  readonly excluded?: readonly string[];
  readonly plugins: readonly SessionPluginCandidate[];
  /** Contracts the session's world needs; the world acts as one more requirer. */
  readonly requiredContracts?: readonly string[];
  readonly requiredDataContracts?: readonly string[];
  /** Limit core defaults and inferred world providers during a live selection update. */
  readonly automaticPluginIds?: readonly string[];
  /** Global optional helper defaults requested across new sessions. */
  readonly globalDefaults?: readonly string[];
  /**
   * Resolve a set the player already confirmed: add nothing (no `core`
   * package, world provider or dependency) and drop the members the
   * installed versions cannot run together.
   */
  readonly fixed?: boolean;
  readonly selectionPolicy?: "standard" | "explicit-only";
}): SessionPluginResolution {
  const fixed = args.fixed === true;
  const explicitOnly = args.selectionPolicy === "explicit-only";
  const inferDefaults = !fixed && !explicitOnly;
  const globalDefaults = inferDefaults ? (args.globalDefaults ?? []) : [];
  const registry = new Map(args.plugins.map((p) => [p.id, p]));
  const requested = new Set(args.requested);
  const worldRequired = [...new Set(args.requiredContracts ?? [])];
  const dataRequired = [...new Set(args.requiredDataContracts ?? [])];
  const excluded = new Set(args.excluded ?? []);
  const rejected = new Map<string, PluginResolutionRejection>();
  const active = new Set<string>();
  const autoAdded = new Set<string>();
  const reject = (
    id: string,
    code: PluginResolutionRejection["code"],
    reason: string,
    candidates?: string[],
    path?: readonly (string | number)[],
    contract?: string,
  ) => {
    active.delete(id);
    autoAdded.delete(id);
    if (!rejected.has(id))
      rejected.set(id, {
        pluginId: id,
        code,
        reason,
        ...(candidates ? { candidates } : {}),
        ...(path ? { path } : {}),
        ...(contract ? { contract } : {}),
      });
  };
  const eligible = (p: SessionPluginCandidate) =>
    !excluded.has(p.id) &&
    (p.source === "builtin" || p.authorized) &&
    !rejected.has(p.id);
  const allowedAutomatically = (plugin: SessionPluginCandidate) =>
    !args.automaticPluginIds || args.automaticPluginIds.includes(plugin.id);
  const add = (id: string, automatic: boolean) => {
    const p = registry.get(id);
    if (!p) {
      reject(id, "unknown-plugin", `Plugin ${id} is not installed`);
      return;
    }
    if (excluded.has(id)) {
      reject(id, "excluded", `Plugin ${id} was explicitly disabled`);
      return;
    }
    if (p.source !== "builtin" && !p.authorized) {
      reject(id, "approval-required", `Plugin ${id} requires approval`);
      return;
    }
    const invalidConflict =
      p.conflicts?.findIndex(isKernelExtensionContract) ?? -1;
    if (invalidConflict !== -1) {
      reject(
        id,
        INVALID_KERNEL_CONFLICT,
        kernelConflictMessage(p.conflicts![invalidConflict]!),
        undefined,
        ["conflicts", invalidConflict],
      );
      return;
    }
    active.add(id);
    if (automatic && !requested.has(id)) autoAdded.add(id);
  };
  const provided = (contract: string, selected = active) =>
    [...selected].some((id) => contracts(registry.get(id)!).includes(contract));
  /** The only explicit provider of a contract, else its only default one. */
  const chooseProvider = (contract: string, worldRequirement = false) => {
    const candidates = args.plugins.filter(
      (candidate) =>
        eligible(candidate) &&
        (!worldRequirement || allowedAutomatically(candidate)) &&
        contracts(candidate).includes(contract),
    );
    const explicit = candidates.filter(
      (candidate) => !isDefault(candidate, contract),
    );
    const defaults = candidates.filter((candidate) =>
      isDefault(candidate, contract),
    );
    const choice =
      explicit.length === 1
        ? explicit[0]
        : defaults.length === 1
          ? defaults[0]
          : undefined;
    return { candidates, choice };
  };
  for (const id of requested) add(id, false);
  if (inferDefaults)
    for (const p of args.plugins)
      if (p.kind === "core" && !active.has(p.id) && allowedAutomatically(p))
        add(p.id, true);
  // World providers join before plugin dependencies resolve, so the loop below
  // also resolves what they require.
  for (const contract of inferDefaults ? worldRequired : []) {
    if (provided(contract)) continue;
    const { choice } = chooseProvider(contract, true);
    if (choice) add(choice.id, true);
  }
  const conflictsWithActive = (
    candidate: SessionPluginCandidate,
    selected = active,
  ): boolean => {
    const candidateContracts = contracts(candidate);
    const candidateWritten = writtenConflicts(candidate);
    for (const activeId of selected) {
      const held = registry.get(activeId)!;
      const heldContracts = contracts(held);
      const heldWritten = writtenConflicts(held);
      if (
        candidateWritten.some((c) => heldContracts.includes(c)) ||
        heldWritten.some((c) => candidateContracts.includes(c))
      ) {
        return true;
      }
      if (
        candidateContracts.some(
          (contract) =>
            isSingleProviderContract(contract) &&
            heldContracts.includes(contract),
        )
      ) {
        return true;
      }
      if (
        candidate.extensions?.some(
          (ext) =>
            singlePoints.has(ext.point) &&
            held.extensions?.some((other) => other.point === ext.point),
        )
      ) {
        return true;
      }
      if (
        candidate.eventTopics?.some((topic) =>
          held.eventTopics?.includes(topic),
        )
      ) {
        return true;
      }
    }
    return false;
  };
  for (const id of globalDefaults) {
    if (active.has(id)) continue;
    const candidate = registry.get(id);
    if (!candidate || !eligible(candidate) || !allowedAutomatically(candidate))
      continue;
    if (!conflictsWithActive(candidate)) add(id, true);
  }

  // The active Set iterator includes newly added dependencies and terminates on
  // cycles. A fixed set adds no provider: the pass after the conflict check
  // drops a member whose requirement no other member provides.
  for (const id of fixed ? [] : active) {
    const p = registry.get(id)!;
    for (const required of p.requires ?? []) {
      if (provided(required)) continue;
      const { candidates, choice } = chooseProvider(required);
      if (choice) add(choice.id, true);
      else {
        const awaitingApproval = args.plugins.filter(
          (candidate) =>
            !excluded.has(candidate.id) &&
            contracts(candidate).includes(required) &&
            candidate.source === "community" &&
            !candidate.authorized,
        );
        reject(
          id,
          candidates.length
            ? "ambiguous-provider"
            : awaitingApproval.length
              ? "approval-required"
              : "missing-provider",
          `Cannot resolve required contract ${required}`,
          (candidates.length ? candidates : awaitingApproval).map(
            (candidate) => candidate.id,
          ),
          undefined,
          required,
        );
        break;
      }
    }
  }

  // Decide which gameplay the player selected (including its requirements)
  // before letting any data add receivers. A receiver must not change this
  // composition, even through a multi-hop dependency or a default replacement.
  const hasSelectedSetup = [...active].some((id) =>
    registry.get(id)!.runtimes?.some((runtime) => runtime.stage === "setup"),
  );
  const inferredReceiverClosure = (plugin: SessionPluginCandidate) => {
    if (!allowedAutomatically(plugin)) return;
    const closure = new Set(active);
    const additions = new Set<SessionPluginCandidate>();
    const include = (candidate: SessionPluginCandidate) => {
      if (
        candidate.runtimes?.some(
          (runtime) =>
            runtime.presentation !== undefined ||
            (!hasSelectedSetup && runtime.stage === "setup"),
        ) ||
        conflictsWithActive(candidate, closure)
      )
        return false;
      closure.add(candidate.id);
      additions.add(candidate);
      return true;
    };
    if (!include(plugin)) return;
    for (const candidate of additions) {
      for (const required of candidate.requires ?? []) {
        if (provided(required, closure)) continue;
        const { choice } = chooseProvider(required);
        if (!choice || !include(choice)) return;
      }
    }
    return additions;
  };

  for (const contract of inferDefaults ? dataRequired : []) {
    if (
      [...active].some((id) =>
        registry.get(id)!.acceptsWorldData?.includes(contract),
      )
    )
      continue;
    const receivers: Set<SessionPluginCandidate>[] = [];
    const pending: SessionPluginCandidate[] = [];
    for (const plugin of args.plugins) {
      if (
        excluded.has(plugin.id) ||
        !plugin.acceptsWorldData?.includes(contract)
      )
        continue;
      const additions = inferredReceiverClosure(plugin);
      if (!additions) continue;
      if (eligible(plugin)) receivers.push(additions);
      else if (plugin.source === "community" && !plugin.authorized)
        pending.push(plugin);
    }
    if (receivers.length === 1) {
      for (const dependency of receivers[0]!) add(dependency.id, true);
    } else if (receivers.length === 0 && pending.length === 1)
      add(pending[0]!.id, true);
  }

  const accepted: string[] = [];
  /** Accept `id` unless it collides with a package accepted before it. */
  const admit = (id: string) => {
    const p = registry.get(id)!;
    // A package pruned since it was accepted no longer holds anything.
    const held = accepted.filter((other) => active.has(other));
    const conflict = held.find((other) => {
      const q = registry.get(other)!;
      return (
        writtenConflicts(p).some((c) => contracts(q).includes(c)) ||
        writtenConflicts(q).some((c) => contracts(p).includes(c))
      );
    });
    if (conflict) {
      reject(id, "conflict", `Conflicts with ${conflict}`);
      return;
    }
    const duplicate = held.find((other) =>
      p.extensions?.some(
        (extension) =>
          singlePoints.has(extension.point) &&
          registry
            .get(other)!
            .extensions?.some(
              (otherExtension) => otherExtension.point === extension.point,
            ),
      ),
    );
    if (duplicate) {
      reject(
        id,
        "single-provider-conflict",
        `Single extension point already provided by ${duplicate}`,
      );
      return;
    }
    // A framework contract with one provider per session excludes a second
    // provider package the way a `single` extension point does.
    const taken = contracts(p)
      .filter(isSingleProviderContract)
      .flatMap((contract) => {
        const holder = held.find((other) =>
          contracts(registry.get(other)!).includes(contract),
        );
        return holder ? [{ contract, holder }] : [];
      })[0];
    if (taken) {
      reject(
        id,
        "single-provider-conflict",
        `${taken.contract} admits one provider per session and ${taken.holder} already provides it`,
        [taken.holder],
      );
      return;
    }
    // A topic names one payload contract for every emitter and subscriber of
    // the session, so two declarations of it cannot both be in force.
    const topicOwner = held.find((other) =>
      p.eventTopics?.some((topic) =>
        registry.get(other)!.eventTopics?.includes(topic),
      ),
    );
    if (topicOwner) {
      const topic = p.eventTopics!.find((candidate) =>
        registry.get(topicOwner)!.eventTopics?.includes(candidate),
      )!;
      reject(
        id,
        "event-topic-conflict",
        `Event topic "${topic}" is declared by both ${topicOwner} and ${id}; a session can have one of them`,
        [topicOwner],
      );
      return;
    }
    accepted.push(id);
  };
  const candidates = [...active];
  const automaticCandidates = [...autoAdded];
  const admissionRejections = new Map(rejected);
  // Conflict and replacement decisions are tentative until requirements hold.
  // Each failed round removes at least one unsupported candidate, then admits
  // the remaining candidates again with their defaults still available.
  const unsupported = new Map<string, PluginResolutionRejection>();
  const pruneUnprovided = (replacements: ReadonlySet<string> = new Set()) => {
    // Drop one failed candidate, then reconsider admission. In particular, a
    // failed replacement must restore its default before judging consumers
    // that lost another contract the default also provided.
    // Find the entire failure chain without changing admission. A replacement
    // can lose a required provider indirectly; removing its consumers first
    // would make their rejection permanent before the default returns.
    const viable = new Set(active);
    const failures: { id: string; contract: string }[] = [];
    while (true) {
      const wave = [...viable].flatMap((id) => {
        const contract = registry
          .get(id)!
          .requires?.find(
            (required) =>
              ![...viable].some((candidate) =>
                contracts(registry.get(candidate)!).includes(required),
              ),
          );
        return contract ? [{ id, contract }] : [];
      });
      if (!wave.length) break;
      for (const failure of wave) {
        viable.delete(failure.id);
        failures.push(failure);
      }
    }
    const failed =
      failures.find(({ id }) => replacements.has(id)) ??
      failures.find(
        ({ contract }) =>
          !candidates.some(
            (id) =>
              !unsupported.has(id) &&
              contracts(registry.get(id)!).includes(contract),
          ),
      ) ??
      failures[0];
    if (failed) {
      const { id, contract: missing } = failed;
      const pending = args.plugins.filter(
        (provider) =>
          contracts(provider).includes(missing) &&
          rejected.get(provider.id)?.code === "approval-required",
      );
      reject(
        id,
        pending.length ? "approval-required" : "missing-provider",
        `Required contract ${missing} has no active provider`,
        pending.map((provider) => provider.id),
        undefined,
        missing,
      );
      unsupported.set(id, rejected.get(id)!);
    }
  };
  // Explicit requests precede dependencies; ties retain stable request/catalog order.
  // A default that may be replaced waits until its replacements are settled.
  const ordered = candidates.sort(
    (a, b) => Number(!requested.has(a)) - Number(!requested.has(b)),
  );
  while (true) {
    active.clear();
    for (const id of candidates) if (!unsupported.has(id)) active.add(id);
    autoAdded.clear();
    for (const id of automaticCandidates) if (active.has(id)) autoAdded.add(id);
    rejected.clear();
    for (const [id, rejection] of [...admissionRejections, ...unsupported])
      rejected.set(id, rejection);
    accepted.length = 0;
    const replacers = new Map<string, string[]>();
    for (const id of active) {
      const others = (registry.get(id)!.provides ?? []).flatMap((provided) =>
        typeof provided !== "string" && provided.default
          ? [...active].filter(
              (other) =>
                other !== id &&
                contracts(registry.get(other)!).includes(provided.contract) &&
                !isDefault(registry.get(other)!, provided.contract),
            )
          : [],
      );
      if (others.length) replacers.set(id, others);
    }
    const before = unsupported.size;
    for (const id of ordered)
      if (active.has(id) && !replacers.has(id)) admit(id);
    pruneUnprovided();
    if (unsupported.size > before) continue;
    const pending = new Set(
      ordered.filter((id) => active.has(id) && replacers.has(id)),
    );
    const replacements = new Set<string>();
    while (pending.size > 0) {
      const waiting = [...pending];
      // Settle replacement chains from their end. In a cycle, stable request
      // order chooses the first package to hold its contracts.
      const id =
        waiting.find((candidate) =>
          replacers.get(candidate)!.every((other) => !pending.has(other)),
        ) ?? waiting[0]!;
      pending.delete(id);
      const others = replacers.get(id);
      if (!others) continue;
      const replacement = others.find(
        (other) => active.has(other) && accepted.includes(other),
      );
      if (replacement) {
        replacements.add(replacement);
        reject(
          id,
          "default-replaced",
          `A non-default provider (${replacement}) replaces ${id}`,
        );
      } else admit(id);
    }
    pruneUnprovided(replacements);
    if (unsupported.size === before) break;
  }
  // A provider added only for the world or via globalDefaults has no requesting
  // plugin; without this seed it would be pruned as an orphaned dependency.
  const globalDefaultSet = new Set(globalDefaults);
  const reachable = new Set(
    [...active].filter(
      (id) =>
        requested.has(id) ||
        globalDefaultSet.has(id) ||
        (!explicitOnly &&
          (registry.get(id)!.kind === "core" ||
            dataRequired.some((contract) =>
              registry.get(id)!.acceptsWorldData?.includes(contract),
            ) ||
            worldRequired.some((contract) =>
              contracts(registry.get(id)!).includes(contract),
            ))),
    ),
  );
  for (const id of reachable)
    for (const required of registry.get(id)!.requires ?? [])
      for (const candidate of active)
        if (contracts(registry.get(candidate)!).includes(required))
          reachable.add(candidate);
  for (const id of active)
    if (!reachable.has(id)) {
      active.delete(id);
      autoAdded.delete(id);
    }
  const ids = (plugins: readonly SessionPluginCandidate[]) =>
    plugins.map((plugin) => plugin.id);
  const missingRequirements = (
    required: readonly string[],
    matches: (plugin: SessionPluginCandidate, contract: string) => boolean,
  ) =>
    required.flatMap((contract): UnmetWorldRequirement[] => {
      if ([...active].some((id) => matches(registry.get(id)!, contract)))
        return [];
      const providers = args.plugins.filter((plugin) =>
        matches(plugin, contract),
      );
      if (explicitOnly && !providers.some((plugin) => requested.has(plugin.id)))
        return [{ contract, code: "excluded", candidates: ids(providers) }];
      if (providers.length === 0)
        return [{ contract, code: "missing-provider" }];
      const allowed = providers.filter((plugin) => !excluded.has(plugin.id));
      if (allowed.length === 0)
        return [{ contract, code: "excluded", candidates: ids(providers) }];
      const usable = allowed.filter(eligible);
      if (usable.length > 1)
        return [
          { contract, code: "ambiguous-provider", candidates: ids(usable) },
        ];
      const pending = allowed.filter(
        (plugin) => plugin.source === "community" && !plugin.authorized,
      );
      if (pending.length > 0)
        return [
          { contract, code: "approval-required", candidates: ids(pending) },
        ];
      return [{ contract, code: "missing-provider", candidates: ids(allowed) }];
    });
  const unmet = missingRequirements(worldRequired, (p, c) =>
    contracts(p).includes(c),
  );
  const unmetData = missingRequirements(
    dataRequired,
    (p, c) => p.acceptsWorldData?.includes(c) === true,
  );
  return {
    active: [...active],
    autoAdded: [...autoAdded].filter((id) => active.has(id)),
    rejected: [...rejected.values()],
    unmet,
    unmetData,
  };
}

/**
 * A session's plugin set: the plugins the player confirmed (the session's
 * `activePlugins`), checked against the installed versions. Nothing joins on
 * its own, a newly installed `core` package included. A member that is not
 * installed, or whose installed version lacks a provider or conflicts with an
 * earlier member, is left out and reported in `rejected`; the rest play on.
 * Approval is not part of the set: the trust gate checks it per plugin.
 */
export function resolveConfirmedSessionPlugins(args: {
  readonly confirmed: readonly string[];
  readonly plugins: readonly Omit<SessionPluginCandidate, "authorized">[];
  readonly requiredContracts?: readonly string[];
  readonly requiredDataContracts?: readonly string[];
}): SessionPluginResolution {
  return resolveSessionPlugins({
    requested: args.confirmed,
    plugins: args.plugins.map((plugin) => ({ ...plugin, authorized: true })),
    ...(args.requiredContracts
      ? { requiredContracts: args.requiredContracts }
      : {}),
    requiredDataContracts: args.requiredDataContracts,
    fixed: true,
  });
}

/**
 * The plugins a resolution turned off for a missing dependency that the
 * player meant to have: requested ones and `core` ones. A session confirms
 * them with the rest, so they stay off while the dependency is missing,
 * the player is told why, and they run again once it is back.
 */
export function disabledDependents(
  resolution: Pick<SessionPluginResolution, "rejected">,
  args: {
    readonly requested: readonly string[];
    readonly plugins: readonly Pick<SessionPluginCandidate, "id" | "kind">[];
  },
): (PluginResolutionRejection & { readonly contract: string })[] {
  const core = new Set(
    args.plugins.filter((plugin) => plugin.kind === "core").map((p) => p.id),
  );
  return resolution.rejected
    .filter(isDependencyRejection)
    .filter(
      (item) =>
        args.requested.includes(item.pluginId) || core.has(item.pluginId),
    );
}
