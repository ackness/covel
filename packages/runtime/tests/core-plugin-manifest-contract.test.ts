import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { RuntimeManifest } from "@covel/shared";
import { getRuntimeSpec } from "@covel/shared";
import {
  discoverPlugins,
  loadPluginManifest,
  loadPluginDefinition,
} from "@covel/plugin-loader";

const PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../plugins");

interface LoadedPluginMd {
  readonly manifest: RuntimeManifest;
  readonly promptTemplate: string;
}

async function loadParsedPlugins(): Promise<readonly LoadedPluginMd[]> {
  const discoveries = await discoverPlugins(PLUGINS_DIR);
  const parsed: LoadedPluginMd[] = [];
  for (const discovery of discoveries) {
    const plugins = await loadPluginManifest(discovery);
    parsed.push(
      ...plugins.map((plugin) => ({
        manifest: plugin.manifest,
        promptTemplate: plugin.promptTemplate ?? "",
      })),
    );
  }
  return parsed;
}

async function loadRuntimeManifests(): Promise<Map<string, RuntimeManifest>> {
  const parsed = await loadParsedPlugins();
  return new Map(parsed.map(({ manifest }) => [manifest.name, manifest]));
}

function requireRuntime(
  manifests: ReadonlyMap<string, RuntimeManifest>,
  runtimeId: string,
): RuntimeManifest {
  const manifest = manifests.get(runtimeId);
  if (!manifest) {
    throw new Error(`Missing runtime manifest: ${runtimeId}`);
  }
  return manifest;
}

describe("core plugin manifest contract", () => {
  it("lets bundled agent runtimes inherit the shared tool budget", async () => {
    const manifests = await loadRuntimeManifests();
    for (const manifest of manifests.values()) {
      if (manifest.runtimeType !== "function") {
        expect(manifest.maxSteps, manifest.name).toBeUndefined();
      }
    }
  });

  it("keeps the Pre-Game chain in framework scheduling order", async () => {
    const manifests = await loadRuntimeManifests();
    const pregame = requireRuntime(manifests, "pregame");
    const schemaGen = requireRuntime(manifests, "world-init/schema-gen");
    const playerInit = requireRuntime(manifests, "char-creator/player-init");

    expect(pregame).toMatchObject({
      stage: "setup",
      runtimeType: "function",
      handler: "./handler.js",
      trigger: { type: "auto", maxTriggerCount: 1 },
    });
    expect(schemaGen).toMatchObject({
      stage: "setup",
      after: [{ capability: "session.opening@1" }],
      model: "plugin",
      guard: "../../guard.js",
      trigger: { type: "auto", maxTriggerCount: 1 },
      requireToolUse: true,
      completeAfterTools: ["initialize-world"],
      maxRetries: 3,
      output: { schema: "./output.schema.json" },
    });
    expect(schemaGen.tools?.plugin).toEqual(["initialize-world"]);
    // schema-gen writes the world schema during setup; it has no reason to
    // read its own plugin-data back, and its prompt never mentioned the read
    // tools it used to declare.
    expect(schemaGen.tools?.builtin).toBeUndefined();

    expect(playerInit.trigger).toBeUndefined(); // `auto`, the default
    expect(playerInit).toMatchObject({
      stage: "setup",
      model: "plugin",
      guard: "./guard.js",
      requireToolUse: true,
      maxRetries: 3,
      // Order one-time setup providers without requiring them on form submission.
      after: [
        { capability: "session.opening@1" },
        { capability: "world-data-provider@1" },
      ],
    });
    expect(playerInit.completeAfterTools).toBeUndefined();
    expect(playerInit.inputs?.["pregame-opening"]).toMatchObject({
      from: { capability: "session.opening@1" },
      select: "/narrativeOutput",
    });

    // All three resolve to the setup stage. pregame / schema-gen still ride the
    // priority-band derivation (the loader forbids `stage: setup` on their
    // scheduled trigger); player-init declares `stage` explicitly.
    for (const manifest of [pregame, schemaGen, playerInit]) {
      expect(getRuntimeSpec(manifest).stage).toBe("setup");
    }
  });

  it("keeps the main-loop DAG around narrator and downstream plugins", async () => {
    const manifests = await loadRuntimeManifests();
    const retriever = requireRuntime(manifests, "npc-graph/rag-retriever");
    const narrator = requireRuntime(manifests, "narrator");
    const chatModeNarrator = requireRuntime(
      manifests,
      "chat-mode-narrator/narrate",
    );
    const rawDownstreamIds = ["char-creator/character-tracker"];
    const structuredDownstreamIds = [
      "codex",
      "npc-graph/extractor",
      "core-quest/log",
      "affinity",
      "inventory/ledger",
    ];
    const rawDownstreams = rawDownstreamIds.map((id) =>
      requireRuntime(manifests, id),
    );
    const structuredDownstreams = structuredDownstreamIds.map((id) =>
      requireRuntime(manifests, id),
    );
    const worldIr = requireRuntime(manifests, "world-ir");

    expect(retriever).toMatchObject({
      stage: "pre-turn",
      runtimeType: "function",
      handler: "./handler.js",
    });
    // `auto`, the default trigger, every turn.
    expect(retriever.trigger).toBeUndefined();

    expect(narrator).toMatchObject({
      stage: "narrative",
      model: "story",
      outputKind: "story",
    });
    // `auto`, the default trigger: nothing to compile.
    expect(narrator.trigger).toBeUndefined();
    expect(narrator.inputs).toMatchObject({
      "npc-relationships": {
        from: { capability: "graph-rag@1" },
        select: "/npcContext",
      },
      "check-results": {
        from: { capability: "action-check@1" },
        select: "/checkContext",
      },
    });
    expect(narrator.tools?.builtin).toEqual([
      "list-characters",
      "get-character",
      "memory-search",
      "emit-event",
      "world-dimension-get",
      "world-dimension-list",
    ]);
    expect(chatModeNarrator.tools?.builtin).toEqual([
      "list-characters",
      "get-character",
      "memory-search",
      "emit-event",
      "world-dimension-get",
      "world-dimension-list",
      "delegate",
      "delegate-batch",
    ]);

    const guide = requireRuntime(manifests, "guide");
    expect(getRuntimeSpec(guide).stage).toBe("post-turn");
    // A required typed binding is both its DAG edge and same-turn gate.
    expect(guide.needs ?? []).toEqual([]);
    // `cardinality: one` and `required: true` are the defaults, left out.
    expect(guide.inputs?.narrative).toEqual({
      from: { capability: "narrative-engine@2" },
      select: "/narrativeOutput",
      accepts: "./schemas/narrative-output.schema.json",
    });
    expect(guide).toMatchObject({
      model: "plugin",
      outputContract: "scene-prompts@1",
      requireToolUse: true,
      llm: {
        reasoningEffort: "disabled",
        toolChoice: "required",
      },
      completeAfterTools: ["generate-guide"],
      maxRetries: 3,
    });
    expect(
      requireRuntime(manifests, "char-creator/character-tracker"),
    ).toMatchObject({
      tools: {
        builtin: ["sync-characters", "get-character"],
      },
      completeAfterTools: ["sync-characters"],
      llm: { reasoningEffort: "disabled" },
      maxRetries: 3,
      callTimeoutMs: 30000,
    });

    const ledger = requireRuntime(manifests, "inventory/ledger");
    for (const downstream of [
      ...rawDownstreams,
      worldIr,
      ...structuredDownstreams,
    ]) {
      if (downstream === ledger) continue;
      expect(getRuntimeSpec(downstream).stage).toBe("post-turn");
    }
    // The ledger joins the event batch of check settlement through its own
    // post-turn signal, so it sees the operations that already paid a check.
    expect(
      getRuntimeSpec(requireRuntime(manifests, "inventory/reconcile")).stage,
    ).toBe("post-turn");
    expect(ledger.trigger).toEqual({
      type: "event",
      topic: "inventory.reconcile",
    });
    expect(ledger.after).toEqual([
      { capability: "check-settlement@1" },
      { capability: "combat-settlement@1" },
    ]);

    // Character tracking consumes attributed segments from any @2 provider.
    for (const downstream of rawDownstreams) {
      expect(downstream.needs).toEqual([{ capability: "narrative-engine@2" }]);
      expect(Object.values(downstream.inputs ?? {})).toContainEqual(
        expect.objectContaining({
          from: expect.objectContaining({ capability: "narrative-engine@2" }),
          select: "/segments",
        }),
      );
    }

    // The shared extractor owns the only typed narrative-to-WorldIR
    // conversion. State plugins consume its same-turn typed output and no
    // longer duplicate raw narrator injections.
    expect(worldIr.outputContract).toBe("world-ir@2");
    expect(worldIr.inputs?.narrative).toEqual({
      from: { capability: "narrative-engine@2" },
      select: "/segments",
    });
    expect(worldIr.output).toEqual({
      from: { tool: "submit-world-facts" },
      schema: "contract:world-ir@2",
      recordAs: "world-ir-v1",
    });
    expect(worldIr.tools?.plugin).toEqual(["submit-world-facts"]);
    expect(worldIr.requireToolUse).toBe(true);
    expect(worldIr.completeAfterTools).toEqual(["submit-world-facts"]);
    expect(
      requireRuntime(manifests, "world-init/dimension-tracker").llm,
    ).toEqual({ reasoningEffort: "disabled", toolChoice: "required" });
    // Business work precedes the separate empty final submission.
    expect(worldIr.llm).toEqual({
      reasoningEffort: "disabled",
      toolChoice: "required",
    });
    for (const downstream of structuredDownstreams) {
      expect(downstream.needs).toBeUndefined();
      expect(downstream.inputs?.worldIR).toEqual({
        from: { capability: "world-ir@2" },
        required: false,
      });
    }

    // Ledgers that only reconcile typed WorldIR events run without a model.
    for (const id of ["core-quest/log", "inventory/ledger"]) {
      expect(requireRuntime(manifests, id)).toMatchObject({
        runtimeType: "function",
        handler: "./handler.js",
      });
    }
    expect(
      requireRuntime(manifests, "affinity").completeAfterTools,
    ).toBeUndefined();
    expect(
      requireRuntime(manifests, "codex").completeAfterTools,
    ).toBeUndefined();
    for (const id of [
      "npc-graph/extractor",
      "affinity",
      "codex",
      "char-creator/character-tracker",
    ]) {
      const extractor = requireRuntime(manifests, id);
      expect(extractor).not.toHaveProperty("requireExplicitCompletion");
      expect(extractor.requireToolUse).toBe(
        id === "char-creator/character-tracker" ? true : undefined,
      );
      // Each reads a conversation of story text; a required tool call keeps
      // the model from continuing the story; final output is submitted separately.
      expect(extractor.llm?.toolChoice).toBe("required");
    }

    expect(
      [...rawDownstreams, worldIr, ...structuredDownstreams]
        .filter((manifest) => manifest.runtimeType !== "function")
        .map((manifest) => manifest.model),
    ).toEqual(["plugin", "plugin", "plugin", "plugin", "plugin"]);
  });

  it("keeps manual Chat Mode utilities outside automatic scheduling", async () => {
    const manifests = await loadRuntimeManifests();
    const manualUtilityIds = ["character-blueprint/presence"];

    for (const runtimeId of manualUtilityIds) {
      const manifest = requireRuntime(manifests, runtimeId);
      expect(manifest.trigger).toMatchObject({ type: "manual" });
      expect(manifest.stage).toBeUndefined();
    }
  });

  it("never inlines player input or upstream runtime output into PLUGIN bodies", async () => {
    const parsed = await loadParsedPlugins();

    for (const { manifest, promptTemplate } of parsed) {
      // Player input rides the user role exclusively. A `{{ player.message }}`
      // interpolation would copy it un-escaped into the system prompt.
      expect(
        promptTemplate.includes("{{ player.message }}"),
        `${manifest.name}: PLUGIN body must not interpolate {{ player.message }} `,
      ).toBe(false);

      // When a runtime declares an `input.inject` for upstream output,
      // the framework already appends an escaped XML block (segment 5). A raw
      // `{{ inputs.* }}` interpolation in the body would inject a SECOND,
      // un-escaped copy of the same data.
      expect(
        /\{\{\s*inputs\./.test(promptTemplate),
        `${manifest.name}: PLUGIN body must not raw-interpolate {{ inputs.* }} — use input.inject `,
      ).toBe(false);
    }
  });

  it("keeps check-system rules out of the narrative engines", async () => {
    // The `action-check@1` provider injects the whole rule set as `checkContext`.
    // A copy in an engine body would bind that engine to one resolution system
    // and contradict a replacement provider.
    for (const engine of ["narrator", "chat-mode-narrator"]) {
      for (const file of ["PLUGIN.md", "PLUGIN.zh.md"]) {
        const source = await readFile(
          path.join(PLUGINS_DIR, engine, file),
          "utf-8",
        );
        for (const term of ["check.resolved", "DC", "d20", "天然 20"]) {
          expect(source, `${engine}/${file}: ${term}`).not.toContain(term);
        }
      }
    }
  });

  it("keeps bundled core packages enabled by their kind", async () => {
    const discoveries = await discoverPlugins(PLUGINS_DIR);
    for (const id of ["pregame", "world-init", "char-creator", "narrator"]) {
      const discovery = discoveries.find((entry) => entry.id === id);
      expect(discovery, id).toBeDefined();
      const definition = await loadPluginDefinition(discovery!);
      expect(definition.packageManifest.plugin.kind, id).toBe("core");
      for (const { manifest } of definition.manifests) {
        expect(manifest).not.toHaveProperty("pluginType");
      }
    }
  });
});
