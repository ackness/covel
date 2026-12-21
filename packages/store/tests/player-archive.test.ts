import { expect, it } from "vitest";
import {
  makeCharacter,
  makeMessage,
  makePlayerInput,
  makeSession,
  makeWorld,
  ts,
} from "../src/contract/test-fixtures.js";
import { buildPlayerArchive } from "../src/player-archive/index.js";

it("只保留玩家展示字段，区分段落、交互、已提交答案、候选回复和媒体", () => {
  const secret = "not-for-the-player";
  const world = makeWorld({
    lore: "原始背景",
    metadata: {
      credential: secret,
      hiddenContent: { records: [secret] },
      narratorContent: { lore: secret },
    },
  });
  const session = makeSession({
    worldId: world.id,
    metadata: {
      saveName: "海港夜航",
      ownerTokenHash: secret,
      loreOverride: `本局背景\n<!-- narrator-only -->\n${secret}\n<!-- /narrator-only -->`,
    },
    runtimeModelOverrides: { test: secret },
    activePlugins: ["display-plugin"],
  });
  const ref = { id: "a".repeat(64), mime: "image/png", size: 12 };
  const storedRef = {
    ...ref,
    url: `https://example.test/asset?token=${secret}`,
    meta: { provider: secret },
  };
  const block = (id: string, type: string, data: unknown, turnId = "turn-1") =>
    makeMessage({
      id,
      content: "",
      metadata: { kind: "plugin", turnId, block: { type, data } },
    });
  const archive = buildPlayerArchive({
    session,
    world,
    logicalTurnLedger: [],
    characters: [
      makeCharacter({
        id: "hero",
        name: "领航员",
        fields: { blueprint: secret },
      }),
    ],
    messages: [
      makeMessage({
        id: "story",
        content: "启航。",
        metadata: {
          kind: "story",
          turnId: "turn-1",
          segments: [
            {
              kind: "dialogue",
              text: "启航。",
              speaker: "领航员",
              speakerId: "hero",
              unknownField: secret,
            },
          ],
          trace: secret,
        },
      }),
      block("card", "ui.render", {
        parts: [
          {
            content: {
              spec: {
                type: "Stack",
                children: [
                  {
                    type: "EntryCard",
                    props: {
                      title: "港口图鉴",
                      content: "灯塔",
                      extra: { token: secret },
                    },
                  },
                  { type: "Text", props: { content: secret }, visible: false },
                  { type: "Image", props: { ref: storedRef } },
                  { type: "Unknown", props: { content: secret } },
                ],
              },
            },
            retry: { lastError: secret },
          },
        ],
      }),
      block("media", "asset.generate", {
        modality: "image",
        ref: storedRef,
        meta: { caption: "港口", prompt: secret },
      }),
      block("choice", "interactive_choice", {
        interactionId: "choose",
        prompt: "请选择",
        choices: [{ id: "sail", label: "出海", payload: { token: secret } }],
      }),
      block(
        "form",
        "interactive_form",
        {
          interactionId: "choose",
          fields: [{ type: "text", name: "name", label: "称呼" }],
          validation: { token: secret },
        },
        "turn-2",
      ),
      block("unknown", "future-block", { value: secret }),
      makeMessage({
        role: "assistant",
        content: secret,
        metadata: { kind: "trace" },
      }),
      makeMessage({ role: "tool", content: secret }),
      makeMessage({
        role: "user",
        content: "就叫我旅人吧",
        metadata: {
          turnId: "turn-2",
          actions: [
            {
              source: "player",
              kind: "say",
              seatId: "main",
              text: "就叫我旅人吧",
              fields: { authorization: secret },
            },
          ],
        },
      }),
    ],
    playerInputs: [
      makePlayerInput({
        turnId: "turn-1",
        formId: "choose",
        values: { selectedId: "sail", selectedLabel: "出海", extra: secret },
      }),
      makePlayerInput({
        turnId: "turn-2",
        formId: "choose",
        values: { name: "旅人", selectedLabel: secret },
      }),
    ],
    pluginData: [
      {
        pluginId: "display-plugin",
        namespace: "message",
        key: "turn-1",
        value: {
          turnId: "turn-1",
          candidates: [
            { id: "a", text: "风向已变", trace: secret },
            { id: "b", text: "扬帆吧" },
          ],
          selectedCandidateId: "a",
          acceptedCandidateId: "b",
          unknown: secret,
        },
      },
      {
        pluginId: "display-plugin",
        namespace: "_hidden.notes",
        key: "turn-1",
        value: { scene: secret },
      },
      {
        pluginId: "__kernel:control",
        namespace: "message",
        key: "turn-1",
        value: { scene: secret },
      },
      {
        pluginId: "display-plugin",
        namespace: "future",
        key: "turn-1",
        value: { scene: secret },
      },
    ].map((row, i) => ({
      id: `row-${i}`,
      sessionId: session.id,
      createdAt: ts(),
      updatedAt: ts(),
      ...row,
    })),
  });
  expect(archive).toMatchObject({
    format: "covel-player-archive",
    schemaVersion: 1,
    session: { metadata: { saveName: "海港夜航" } },
    world: { lore: "本局背景" },
  });
  expect(archive.characters[0]).toMatchObject({ id: "hero", name: "领航员" });
  expect(archive.messages[0]?.segments).toEqual([
    { kind: "dialogue", text: "启航。", speaker: "领航员", speakerId: "hero" },
  ]);
  expect(archive.messages[1]).toMatchObject({
    content: "",
    block: {
      type: "display",
      items: [
        { type: "card", title: "港口图鉴", content: "灯塔" },
        { type: "media", ref },
        { type: "unsupported" },
      ],
    },
  });
  expect(archive.messages[2]?.block).toEqual({
    type: "media",
    modality: "image",
    caption: "港口",
    ref,
  });
  expect(archive.messages[3]?.block).toMatchObject({
    type: "interaction",
    turnId: "turn-1",
    interactionId: "choose",
    display: { type: "choice", choices: [{ id: "sail", label: "出海" }] },
  });
  expect(archive.messages[5]?.block).toEqual({ type: "unsupported" });
  expect(archive.playerInputs.map(({ values }) => values)).toEqual([
    { selectedId: "sail", selectedLabel: "出海" },
    { name: "旅人" },
  ]);
  expect(archive.turns.map(({ id }) => id)).toEqual(["turn-1", "turn-2"]);
  expect(archive.pluginState).toMatchObject([
    {
      type: "message",
      turnId: "turn-1",
      display: {
        candidates: [
          { id: "a", text: "风向已变" },
          { id: "b", text: "扬帆吧" },
        ],
        selectedCandidateId: "a",
        acceptedCandidateId: "b",
      },
    },
  ]);
  expect(JSON.stringify(archive)).not.toContain(secret);
});
