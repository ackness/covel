import { submittedStory } from "../helpers/output-submission.js";
/**
 * The encounter plugin in real turns: the story is told the foes through
 * `story-context@1`, starts a fight with a `combat.round` receipt, and in
 * the next turn reads the rolled round and reports its attack. The recorder
 * commits the fight and the player's hit points.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { LLMAdapter, LLMResponse } from "@covel/runtime";
import { createMemoryStore } from "@covel/store/memory";
import { bootstrapApi } from "../../src/routes/api/bootstrap.js";
import { closeTestApi } from "../helpers/close-api.js";

const PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../../plugins");

/** Starts the fight, then attacks the hound with might as the note says. */
class ScriptedNarrator implements LLMAdapter {
  storyPrompts: string[] = [];
  reported: unknown[] = [];

  async generate(
    params: Parameters<LLMAdapter["generate"]>[0],
  ): Promise<LLMResponse> {
    if (!params.tools?.some((tool) => tool.name === "emit-event"))
      return submittedStory("The marsh is quiet.");
    const text = JSON.stringify(params.messages);
    const emitted = params.messages.some((message) =>
      message.toolCalls?.some((call) => call.name === "emit-event"),
    );
    if (emitted) return submittedStory("Steel meets teeth in the fog.");
    this.storyPrompts.push(text);
    const hit = /`bog-hound` \+ `might`[^|]*?\(hit: (true|false)\)/.exec(text);
    const data = hit
      ? {
          attack: {
            target: "bog-hound",
            attribute: "might",
            hit: hit[1] === "true",
          },
        }
      : { start: ["bog-hound"] };
    this.reported.push(data);
    return {
      content: null,
      toolCalls: [
        {
          id: `round-${this.reported.length}`,
          name: "emit-event",
          arguments: JSON.stringify({ topic: "combat.round", data }),
        },
      ],
      finishReason: "tool_calls",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }
}

describe("encounter in a turn", () => {
  let boot: Awaited<ReturnType<typeof bootstrapApi>>;
  const narrator = new ScriptedNarrator();
  const store = createMemoryStore();

  beforeAll(async () => {
    vi.stubEnv("COVEL_RANDOM_SEED", "5");
    boot = await bootstrapApi({
      pluginsDir: PLUGINS_DIR,
      llmAdapter: narrator,
      store,
      storeBackend: "memory",
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await closeTestApi(boot);
    await store.close();
  });

  async function playTurn(sessionId: string, requestId: string) {
    const response = await boot.app.request("/api/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId,
        type: "submit_actions",
        sessionId,
        payload: { actions: [{ kind: "say", text: "I draw my sword" }] },
      }),
    });
    const stream = await response.text();
    expect(response.status, stream).toBe(200);
    expect(stream).not.toContain('"error.occurred"');
  }

  it("starts a fight, plays a round and keeps the player's hit points", async () => {
    const created = await boot.app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        locale: "en-US",
        plugins: ["narrator", "encounter", "inventory"],
      }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { id: sessionId } = (await created.json()) as { id: string };
    const now = new Date().toISOString();
    await store.upsertCharacterSchema({
      sessionId,
      version: 1,
      types: ["npc"],
      attributes: [
        {
          id: "might",
          name: "Might",
          type: "number",
          min: 1,
          max: 20,
          category: "abilities",
        },
        {
          id: "agility",
          name: "Agility",
          type: "number",
          min: 1,
          max: 20,
          category: "abilities",
        },
        {
          id: "hp",
          name: "Hit points",
          type: "number",
          min: 0,
          max: 12,
          category: "stats",
        },
      ],
      createdAt: now,
      updatedAt: now,
    });
    const playerId = `player-${sessionId}`;
    await store.upsertCharacter({
      id: playerId,
      sessionId,
      name: "Sam",
      type: "player",
      fields: { might: 16, agility: 14, hp: 12 },
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    const session = await store.getSession(sessionId);
    await store.updateSession(sessionId, {
      phase: "playing",
      setupRuntimes: Object.fromEntries(
        Object.entries(session!.setupRuntimes).map(([runtimeId, state]) => [
          runtimeId,
          {
            ...state,
            state: "done" as const,
            resolution: "completed" as const,
            attempts: Math.max(1, state.attempts),
            completedAt: now,
          },
        ]),
      ),
      updatedAt: now,
    });
    const seed = async (
      pluginId: string,
      namespace: string,
      value: Record<string, unknown>,
    ) =>
      store.setPluginData({
        id: `${namespace}-${String(value.id)}`,
        sessionId,
        pluginId,
        namespace,
        key: String(value.id),
        value: value as never,
        createdAt: now,
        updatedAt: now,
      });
    await seed("encounter", "foes", {
      id: "bog-hound",
      name: "Bog hound",
      hp: 30,
      armorClass: 12,
      attack: 4,
      damage: "1d6+2",
    });
    await seed("inventory", "items", {
      id: "sword",
      name: "Sword",
      quantity: 1,
      equipped: true,
      effects: { damage: "1d6" },
    });

    await playTurn(sessionId, "req-fight-1");
    expect(narrator.storyPrompts[0]).toContain("`bog-hound` Bog hound");
    const opened = await store.getPluginData(
      sessionId,
      "encounter",
      "encounter",
      "current",
    );
    expect(opened?.value).toMatchObject({
      active: true,
      round: 0,
      foes: [{ key: "bog-hound", hp: 30 }],
    });

    await playTurn(sessionId, "req-fight-2");
    expect(narrator.storyPrompts[1]).toContain("## Fight: round 1");
    expect(narrator.storyPrompts[1]).toContain("weapon Sword (1d6)");
    const round = (
      await store.getPluginData(sessionId, "encounter", "encounter", "current")
    )?.value as {
      round: number;
      player: { hp: number };
      foes: { hp: number }[];
    };
    expect(round.round).toBe(1);
    const attack = narrator.reported[1] as { attack: { hit: boolean } };
    expect(round.foes[0]!.hp < 30).toBe(attack.attack.hit);
    const player = (await store.listCharacters(sessionId)).find(
      (character) => character.id === playerId,
    );
    expect(player?.fields).toMatchObject({ might: 16, hp: round.player.hp });
    expect(player?.version).toBe(round.player.hp === 12 ? 1 : 2);
    const messages = await store.listPluginData(
      sessionId,
      "encounter",
      "message",
    );
    expect(messages).toHaveLength(2);
  });
});
