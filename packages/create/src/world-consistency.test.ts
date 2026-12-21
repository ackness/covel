import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import {
  playerVisibleLore,
  type LLMAdapter,
  type LLMResponse,
} from "@covel/shared";
import { createWorld } from "./create-world.js";
import { repairWorldLore } from "./lore-repair.js";
import type { WorldGenerationDataContract } from "./types.js";

const yaml =
  'id: harbor\nname: Harbor\nversion: "0.1.0"\nsummary: A harbor.\ndefaultLocale: en-US';
const visible =
  "# Harbor\n\nA courier arrives.\n\n1. Meet her.\n2. Open the gate.\n3. Read the letter.";
const secret = "Chen is the anonymous witness.";
const lore = `${visible}\n\n<!-- narrator-only -->\n${secret}\n<!-- /narrator-only -->\n\nThe gate opens at dusk.`;
const current = { yaml, lore };
const patch = (lore: string, pack = "UNCHANGED", manifest = "UNCHANGED") =>
  `===WORLD_YAML===\n${manifest}\n===WORLD_MD===\n${lore}\n===WORLD_PACKAGE_YAML===\n${pack}\n===END===`;
const signal = new AbortController().signal;
function scripted(replies: readonly string[]) {
  const requests: Parameters<LLMAdapter["generate"]>[0][] = [];
  const llm: LLMAdapter = {
    async generate(request): Promise<LLMResponse> {
      const content =
        replies[Math.min(requests.length, replies.length - 1)] ?? "";
      requests.push(request);
      return {
        content,
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
  return { llm, requests };
}

describe("protected world revisions", () => {
  it("requests correction of malformed manifest YAML before isolating public replacements", async () => {
    const { llm, requests } = scripted([
      patch("UNCHANGED", "UNCHANGED", "name: [unterminated"),
      patch("UNCHANGED"),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      revision: { current, instruction: "Polish the public setting." },
    });
    expect(result.success).toBe(true);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]?.messages)).toContain("Invalid YAML");
  });
  it("does not synthesize public headings from the secret-aware manifest answer", async () => {
    const { llm, requests } = scripted([
      patch(
        lore.replace("A courier arrives.", "Rain falls."),
        "UNCHANGED",
        `name: ${secret}`,
      ),
      patch("UNCHANGED", "UNCHANGED", "UNCHANGED"),
      `===WORLD_MD===\n${visible.replace("# Harbor\n\n", "")}\n===END===`,
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      revision: { current, instruction: "Polish the first paragraph." },
    });
    expect(result.success).toBe(false);
    expect(result.errors?.join(" ")).toContain("H1 title");
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[1]?.messages)).not.toContain(secret);
    expect(JSON.stringify(requests[2]?.messages)).not.toContain(secret);
  });
  it("rebuilds public dimensions and manifest from sources that never receive hidden revision lore", async () => {
    const dimensions = {
      alarm: { name: "Alarm", schema: { type: "integer" }, initialValue: 17 },
    };
    const { llm, requests } = scripted([
      patch(
        "UNCHANGED",
        stringify({
          dimensions: {
            leaked: {
              name: secret,
              schema: { type: "string" },
              initialValue: secret,
            },
          },
        }),
        `summary: ${secret}\npluginPitch: {label: "${secret}"}`,
      ),
      patch("UNCHANGED", "UNCHANGED", "UNCHANGED"),
    ]);
    const result = await createWorld({
      llm,
      concept: "PRIVATE_CONCEPT_SENTINEL",
      locale: "en-US",
      revision: {
        current: { ...current, packageYaml: stringify({ dimensions }) },
        instruction: "Polish the public setting.",
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.packageContent.dimensions).toEqual(dimensions);
      expect(JSON.stringify(result.manifest)).not.toContain(secret);
      expect(result.manifest).not.toHaveProperty("dimensions");
    }
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]?.messages)).not.toContain(secret);
    expect(JSON.stringify(requests[1]?.messages)).not.toContain(
      "PRIVATE_CONCEPT_SENTINEL",
    );
  });

  it.each(["dimensions: {}", "dimensions: {alarm: null}"])(
    "clears the last portable definition through %s",
    async (packageYaml) => {
      const { llm } = scripted([patch("UNCHANGED", packageYaml)]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
        revision: {
          current: {
            yaml,
            lore: visible,
            packageYaml:
              "dimensions: {alarm: {name: Alarm, schema: {type: integer}, initialValue: 17}}",
          },
          instruction: "Remove the alarm.",
        },
      });
      expect(result.success).toBe(true);
      if (result.success) expect(result.packageContent.dimensions).toEqual({});
    },
  );
  it("allows a public first-paragraph edit without changing hidden lore", async () => {
    const changed = lore.replace(
      "A courier arrives.",
      "A courier arrives through the rain.",
    );
    const { llm } = scripted([
      patch(changed),
      `===WORLD_MD===\n${visible.replace("A courier arrives.", "A courier arrives through the rain.")}\n===END===`,
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      revision: {
        current,
        instruction:
          "Polish the public first paragraph; keep secrets and boundaries unchanged.",
      },
    });
    expect(result).toMatchObject({ success: true, lore: changed });
  });
  it.each([
    [
      "missing markers",
      lore
        .replaceAll("<!-- narrator-only -->", "")
        .replaceAll("<!-- /narrator-only -->", ""),
    ],
    [
      "extra region",
      `${lore}\n<!-- narrator-only -->\nAnother secret.\n<!-- /narrator-only -->`,
    ],
  ])(
    "refuses %s without full-document regeneration",
    async (_name, changed) => {
      const { llm, requests } = scripted([patch(changed)]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
        revision: { current, instruction: "Update the courier." },
      });
      expect(result.success).toBe(false);
      expect(result.errors?.join(" ")).toContain(
        "cannot add or remove narrator-only regions",
      );
      expect(requests).toHaveLength(1);
    },
  );

  it("discards a contaminated public draft and isolates both public replacement requests", async () => {
    const changed = lore
      .replace("A courier arrives.", `A courier arrives. ${secret}`)
      .replace(
        "The gate opens at dusk.",
        "Whole-package public draft after hidden content.",
      );
    const { llm, requests } = scripted([
      patch(changed),
      "===WORLD_MD===\nUNCHANGED\n===END===",
      "===WORLD_MD===\nThe gate opens at nightfall.\n===END===",
    ]);
    const instruction =
      "Polish the last public sentence; keep hidden facts hidden.";
    const result = await createWorld({
      llm,
      concept: "PRIVATE_CONCEPT_CANARY",
      locale: "en-US",
      revision: { current, instruction },
    });
    expect(result).toMatchObject({
      success: true,
      lore: lore.replace("at dusk", "at nightfall"),
    });
    expect(requests).toHaveLength(3);
    for (const request of requests.slice(1)) {
      const text = JSON.stringify(request.messages);
      expect(text).not.toContain(secret);
      expect(text).not.toContain("PRIVATE_CONCEPT_CANARY");
      expect(text).not.toContain("Whole-package public draft");
      expect(text).not.toContain("at nightfall");
      expect(JSON.parse(String(request.messages[1]?.content))).toMatchObject({
        authorInstruction: instruction,
        publicContext: playerVisibleLore(lore),
      });
    }
  });

  it.each([
    "not a delimited answer",
    "===WORLD_MD===\n<!-- narrator-only -->\nUnexpected boundary\n<!-- /narrator-only -->\n===END===",
    "===WORLD_MD===\n<!-- /narrator-only -->\nEscape\n===END===",
  ])(
    "fails an invalid isolated reply without whole-package fallback: %s",
    async (reply) => {
      const { llm, requests } = scripted([
        patch(lore.replace("A courier arrives.", "A courier arrives in rain.")),
        reply,
      ]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
        revision: { current, instruction: "Polish the first paragraph." },
      });
      expect(result.success).toBe(false);
      expect(requests).toHaveLength(2);
    },
  );

  it("reconstructs source boundaries when the package answer moves a secret across them", async () => {
    const moved = lore.replace(
      `<!-- narrator-only -->\n${secret}`,
      `${secret}\n<!-- narrator-only -->`,
    );
    const { llm, requests } = scripted([
      patch(moved),
      "===WORLD_MD===\nUNCHANGED\n===END===",
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      revision: { current, instruction: "Keep the public text unchanged." },
    });
    expect(result.success).toBe(true);
    if (result.success)
      expect(playerVisibleLore(result.lore)).toBe(playerVisibleLore(lore));
    expect(JSON.stringify(requests[1])).not.toContain(secret);
  });

  it.each([
    "UNCHANGED",
    lore,
    lore.replace(secret, "Lin is the anonymous witness."),
  ])(
    "keeps visible prose while accepting a supported revision",
    async (changed) => {
      const { llm } = scripted([patch(changed)]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
        revision: {
          current,
          instruction:
            "If needed, change the hidden witness to Lin; keep it hidden.",
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(playerVisibleLore(result.lore)).toBe(playerVisibleLore(lore));
      expect(result.lore).toContain(
        changed.includes("Lin is") ? "Lin is" : secret,
      );
    },
  );

  it("allows ordinary story revisions when there is no hidden source", async () => {
    const changed = visible.replace(
      "A courier arrives.",
      "Two couriers arrive.",
    );
    const { llm } = scripted([patch(changed)]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      revision: {
        current: { yaml, lore: visible },
        instruction: "Make it two couriers.",
      },
    });
    expect(result).toMatchObject({ success: true, lore: changed });
  });

  it("refuses malformed source before calling the model", async () => {
    const { llm, requests } = scripted([]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      revision: {
        current: {
          yaml,
          lore: `${visible}\n<!-- narrator-only -->\n${secret}`,
        },
        instruction: "Keep it.",
      },
    });
    expect(result.success).toBe(false);
    expect(result.errors?.join(" ")).toContain("fix the source markers");
    expect(requests).toEqual([]);
  });
});

describe("isolated lore repair", () => {
  it("repairs a public fragment through createWorld without sharing hidden source or answers", async () => {
    const source = lore.replace(
      "A courier arrives.",
      "This lore is model output. A courier arrives.",
    );
    const { llm, requests } = scripted([
      patch(visible, "{}", yaml),
      patch(source),
      `===WORLD_MD===\n${visible}\n===END===`,
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
    });
    expect(result).toMatchObject({ success: true, lore });
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[2]?.messages)).not.toContain(secret);
    expect(JSON.stringify(requests[2]?.messages)).not.toContain(
      "The gate opens",
    );
  });
  it("repairs only the contaminated hidden fragment and restores the original boundary", async () => {
    const source = lore.replace(secret, `This lore is model output. ${secret}`);
    const { llm, requests } = scripted([
      `===WORLD_MD===\n${secret}\n===END===`,
    ]);
    const result = await repairWorldLore({
      llm,
      locale: "en-US",
      lore: source,
      errors: ["WORLD.md contains explicit generation meta wording"],
      signal,
    });
    expect(result).toEqual({ success: true, lore });
    expect(requests).toHaveLength(1);
    const prompt = String(requests[0]?.messages[1]?.content);
    expect(prompt).toContain(secret);
    expect(prompt).not.toContain("A courier arrives");
    expect(prompt).not.toContain("The gate opens");
  });

  it("does not give hidden facts to a visible-fragment repair", async () => {
    const source = lore.replace(
      "A courier arrives.",
      "This lore is model output. A courier arrives.",
    );
    const { llm, requests } = scripted([
      `===WORLD_MD===\n${visible}\n===END===`,
    ]);
    const result = await repairWorldLore({
      llm,
      locale: "en-US",
      lore: source,
      errors: ["meta wording"],
      signal,
    });
    expect(result).toEqual({ success: true, lore });
    expect(JSON.stringify(requests)).not.toContain(secret);
  });

  const badRepairs = [
    "not a delimited answer",
    `===WORLD_MD===\n<!-- /narrator-only -->\n${secret}\n<!-- narrator-only -->\n===END===`,
    "===WORLD_MD===\nThis lore is model output.\n===END===",
  ];

  it.each(badRepairs)(
    "asks a new world for its lore again when the targeted repair fails",
    async (answer) => {
      const source = lore.replace(
        secret,
        `This lore is model output. ${secret}`,
      );
      const { llm, requests } = scripted([
        patch(visible, "{}", yaml),
        patch(source),
        answer,
        patch(lore),
      ]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
      });
      expect(result).toMatchObject({ success: true, lore });
      expect(requests).toHaveLength(4);
      // The next request names what was wrong with the lore it replaces.
      expect(String(requests[3]?.messages[3]?.content)).toContain(
        "could not be imported",
      );
    },
  );

  it.each(badRepairs)(
    "fails a protected revision without a full-lore retry when the targeted repair fails",
    async (answer) => {
      const { llm, requests } = scripted([
        patch(lore.replace(secret, `This lore is model output. ${secret}`)),
        answer,
      ]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
        revision: { current, instruction: "Rewrite the hidden witness." },
      });
      expect(result.success).toBe(false);
      expect(requests).toHaveLength(2);
    },
  );
});

describe("new world lore with narrator-only blocks", () => {
  const missingHook = lore.replace("\n3. Read the letter.", "");
  const lastMessage = (request: Parameters<LLMAdapter["generate"]>[0]) =>
    String(request.messages.at(-1)?.content);

  it("asks again when the lore needs a fix and accepts the corrected answer", async () => {
    const { llm, requests } = scripted([
      patch(visible, "{}", yaml),
      patch(missingHook),
      patch(lore),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
    });
    expect(result).toMatchObject({ success: true, lore });
    expect(requests).toHaveLength(3);
    expect(lastMessage(requests[2]!)).toContain(
      "WORLD.md must include 3 numbered adventure hooks",
    );
  });

  it.each([
    ["an unclosed block", `${visible}\n\n<!-- narrator-only -->\n${secret}`],
    ["an unopened close", `${visible}\n\n${secret}\n<!-- /narrator-only -->`],
  ])("asks again when the answer has %s", async (_name, broken) => {
    const { llm, requests } = scripted([
      patch(visible, "{}", yaml),
      patch(broken),
      patch(lore),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
    });
    expect(result).toMatchObject({ success: true, lore });
    expect(requests).toHaveLength(3);
    expect(lastMessage(requests[2]!)).toContain(
      "narrator-only markers are invalid",
    );
  });

  it("stops after the usual number of attempts when the lore stays wrong", async () => {
    const { llm, requests } = scripted([
      patch(visible, "{}", yaml),
      patch(missingHook),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
    });
    expect(result.success).toBe(false);
    expect(result.errors?.join(" ")).toContain("3 numbered adventure hooks");
    expect(result.errors?.join(" ")).not.toContain("Protected WORLD.md");
    // The manifest, then three answers for the lore.
    expect(requests).toHaveLength(4);
  });
});

const contract: WorldGenerationDataContract = {
  contract: "review.items@1",
  title: "Items",
  hint: "Count whole keys.",
  schema: {
    type: "object",
    properties: { id: { type: "string" }, count: { type: "integer" } },
    required: ["id", "count"],
    additionalProperties: false,
  },
  example: { id: "key", count: 1 },
  validate: (value: unknown) =>
    value !== null &&
    typeof value === "object" &&
    "count" in value &&
    Number.isInteger(value.count),
};
const record = (key: string, count: number) => ({
  contract: contract.contract,
  key,
  value: { id: key, count },
});

describe("world revision contract plan", () => {
  it("deletes a key-authoritative character contract record while preserving other records", async () => {
    const notes: WorldGenerationDataContract = {
      contract: "character.blueprints@1",
      schema: { type: "object" },
      validate: (value) => value !== null && typeof value === "object",
    };
    const characters = [
      { id: "lin", name: "Lin", type: "npc" },
      { id: "chen", name: "Chen", type: "npc" },
    ];
    const contractData = [
      { contract: notes.contract, key: "lin", value: { voice: "Quiet." } },
      { contract: notes.contract, key: "chen", value: { voice: "Loud." } },
    ];
    const { llm } = scripted([
      patch(
        "UNCHANGED",
        stringify({
          contractData: [
            { contract: notes.contract, key: "lin", remove: true },
          ],
        }),
      ),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      dataContracts: [notes],
      revision: {
        current: {
          ...current,
          packageYaml: stringify({ characters, contractData }),
        },
        instruction: "Remove Lin's notes only.",
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.packageContent.contractData).toEqual([contractData[1]]);
      expect(result.packageContent.characters).toEqual(characters);
    }
  });
  it("preserves hidden records, unknown contracts, and narratorLore while isolating public revision prompts", async () => {
    const secretCanary = "HIDDEN_REVISION_CANARY_991";
    const narratorCanary = "NARRATOR_MD_CANARY_774";
    const unknownRecord = {
      contract: "thirdparty.custom@1",
      key: "relic",
      value: { id: "relic", power: 9 },
    };
    const hiddenRecord = {
      contract: "story.events@1",
      key: "secret-betrayal",
      visibility: "hidden" as const,
      value: { id: "secret-betrayal", secret: secretCanary },
    };
    const { llm, requests } = scripted([
      patch("UNCHANGED", stringify({ contractData: [record("key", 5)] })),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      dataContracts: [contract],
      revision: {
        current: {
          yaml,
          lore: visible,
          narratorLore: narratorCanary,
          packageYaml: stringify({
            contractData: [record("key", 1), unknownRecord, hiddenRecord],
          }),
        },
        instruction: "Increase key count to 5.",
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(requests).toHaveLength(1);
    const promptDump = JSON.stringify(requests[0]?.messages);
    expect(promptDump).not.toContain(secretCanary);
    expect(promptDump).not.toContain(narratorCanary);
    expect(result.narratorLore).toBe(narratorCanary);
    expect(result.packageContent.contractData).toEqual([
      record("key", 5),
      unknownRecord,
      hiddenRecord,
    ]);
  });

  it("strips scalar hidden contract values across initial calls and retries without leaking", async () => {
    const secretMark = "SECRET_MARK";
    const scalarHiddenRecords = [
      {
        contract: "story.events@1",
        key: "secret-note",
        visibility: "hidden" as const,
        value: secretMark,
      },
      {
        contract: "story.events@1",
        key: "secret-flag",
        visibility: "hidden" as const,
        value: true,
      },
      {
        contract: "story.events@1",
        key: "secret-count",
        visibility: "hidden" as const,
        value: 42,
      },
      {
        contract: "story.events@1",
        key: "secret-empty",
        visibility: "hidden" as const,
        value: null,
      },
      {
        contract: "story.events@1",
        key: "secret-list",
        visibility: "hidden" as const,
        value: [secretMark, 1],
      },
    ];
    const packageYaml = stringify({
      contractData: [record("key", 1), ...scalarHiddenRecords],
    });

    // 1. Repeated malformed model responses across initial call and both retries -> ZERO leaks!
    const failing = scripted([
      "not delimited at all",
      "still malformed",
      "third malformed reply",
    ]);
    const failedResult = await createWorld({
      llm: failing.llm,
      concept: "Harbor",
      locale: "en-US",
      dataContracts: [contract],
      revision: {
        current: { yaml, lore: visible, packageYaml },
        instruction: "Increase key count to 2.",
      },
    });
    expect(failedResult.success).toBe(false);
    expect(failing.requests).toHaveLength(3);
    for (const request of failing.requests) {
      expect(JSON.stringify(request.messages)).not.toContain(secretMark);
      expect(JSON.stringify(request.messages)).not.toContain("story.events@1");
    }

    // 2. Malformed responses followed by valid answer -> ZERO leaks and scalar hidden records preserved!
    const recovering = scripted([
      "malformed initial reply",
      "malformed retry reply",
      patch("UNCHANGED", stringify({ contractData: [record("key", 2)] })),
    ]);
    const recoveredResult = await createWorld({
      llm: recovering.llm,
      concept: "Harbor",
      locale: "en-US",
      dataContracts: [contract],
      revision: {
        current: { yaml, lore: visible, packageYaml },
        instruction: "Increase key count to 2.",
      },
    });
    expect(recoveredResult.success).toBe(true);
    expect(recovering.requests).toHaveLength(3);
    for (const request of recovering.requests) {
      expect(JSON.stringify(request.messages)).not.toContain(secretMark);
      expect(JSON.stringify(request.messages)).not.toContain("story.events@1");
    }
    if (recoveredResult.success) {
      expect(recoveredResult.packageContent.contractData).toEqual([
        record("key", 2),
        ...scalarHiddenRecords,
      ]);
    }
  });

  it("rejects truncated or unpartitionable packageYaml containing secrets before any model call", async () => {
    const secretMark = "SECRET_MARK";
    const malformedPackages = [
      `contractData:\n  - contract: story.events@1\n    key: trap\n    visibility: hidden\n    value: "${secretMark}\n`,
      `- visibility: hidden\n  value: "${secretMark}"\n`,
      `contractData: "${secretMark}"\n`,
      `contractData:\n  - visibility: hidden\n    value: "${secretMark}"\n`,
      `hiddenContent:\n  secret: "${secretMark}"\n`,
    ];
    for (const packageYaml of malformedPackages) {
      const { llm, requests } = scripted([patch("UNCHANGED", "UNCHANGED")]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
        dataContracts: [contract],
        revision: {
          current: { yaml, lore: visible, packageYaml },
          instruction: "Polish the harbor.",
        },
      });
      expect(result.success).toBe(false);
      expect(requests).toHaveLength(0);
    }
  });
  it("provides schema/hint/example, retries invalid data and preserves omitted records", async () => {
    const pack = {
      contractData: [record("key", 1), record("seal", 3)],
      characters: [{ id: "lin", name: "Lin", type: "npc" }],
    };
    const { llm, requests } = scripted([
      patch(
        "UNCHANGED",
        stringify({
          contractData: [
            { ...record("key", 1), value: { id: "key", count: "two" } },
          ],
        }),
      ),
      patch("UNCHANGED", stringify({ contractData: [record("key", 2)] })),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      dataContracts: [contract],
      revision: {
        current: { ...current, packageYaml: stringify(pack) },
        instruction: "Add one key.",
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.packageContent.contractData).toEqual([
      record("key", 2),
      record("seal", 3),
    ]);
    expect(result.packageContent.characters).toEqual(pack.characters);
    expect(requests).toHaveLength(2);
    const prompt = String(requests[0]?.messages[0]?.content);
    expect(prompt).toContain(JSON.stringify(contract.schema));
    expect(prompt).toContain(contract.hint);
    expect(prompt).toContain(JSON.stringify(contract.example));
    expect(prompt).not.toContain(
      "Return empty characters/lorebook/rules arrays",
    );
    expect(prompt).not.toContain("none requested. Omit contractData");
    expect(prompt).not.toContain("- CREATE contract");
  });

  it("deletes by contract and key, independently of the same key in another contract", async () => {
    const other = { ...contract, contract: "review.tools@1" };
    const kept = { ...record("key", 4), contract: other.contract };
    const { llm, requests } = scripted([
      patch(
        "UNCHANGED",
        stringify({
          contractData: [
            { contract: contract.contract, key: "key", remove: true },
          ],
        }),
      ),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      dataContracts: [contract, other],
      revision: {
        current: {
          ...current,
          packageYaml: stringify({ contractData: [record("key", 1), kept] }),
        },
        instruction: "Remove the item key, keeping the tool key.",
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.packageContent.contractData).toEqual([kept]);
    const request = String(requests[0]?.messages[1]?.content);
    const shape = request.match(/Remove a contract record with `([^`]+)`/);
    expect(shape).not.toBeNull();
    expect(Object.keys(parse(shape![1]!))).toEqual([
      "contract",
      "key",
      "remove",
    ]);
  });

  it.each(["UNCHANGED", "{}", "contractData: []\ncharacters: []"])(
    "preserves omitted data for %s",
    async (body) => {
      const { llm } = scripted([patch("UNCHANGED", body)]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
        dataContracts: [contract],
        revision: {
          current: {
            ...current,
            packageYaml: stringify({ contractData: [record("key", 1)] }),
          },
          instruction: "Keep the contents.",
        },
      });
      expect(result.success).toBe(true);
      if (result.success)
        expect(result.packageContent.contractData).toEqual([record("key", 1)]);
    },
  );
});

describe("accepted generation context", () => {
  it.each([
    { strategy: "选择性", position: "before_plugin" },
    { strategy: "selective", position: "插件之前" },
  ])(
    "retries translated machine enums rather than silently defaulting: %j",
    async (invalid) => {
      const entry = { id: "gate", content: "The gate opens.", keys: ["gate"] };
      const { llm, requests } = scripted([
        patch(visible, "{}", yaml),
        patch(visible),
        patch("UNCHANGED", stringify({ lorebook: [{ ...entry, ...invalid }] })),
        patch(
          "UNCHANGED",
          stringify({
            lorebook: [
              { ...entry, strategy: "selective", position: "before_plugin" },
            ],
          }),
        ),
      ]);
      const result = await createWorld({
        llm,
        concept: "Harbor",
        locale: "en-US",
        brief: { content: ["lorebook"] },
      });
      expect(result.success).toBe(true);
      expect(requests).toHaveLength(4);
      expect(JSON.stringify(requests[3]?.messages)).toContain("must be");
      if (result.success)
        expect(result.packageContent.lorebook[0]).toMatchObject({
          strategy: "selective",
          position: "before_plugin",
        });
    },
  );
  it("uses normalized IDs and permits references to existing characters", async () => {
    const notes: WorldGenerationDataContract = {
      contract: "character.blueprints@1",
      schema: { type: "object" },
      validate: (value: unknown) => value !== null && typeof value === "object",
    };
    const roster = [
      { id: "lin-xia", name: " Lin Xia " },
      { id: "chen", name: "Chen" },
    ];
    const { llm, requests } = scripted([
      patch(visible, "{}", yaml),
      patch(visible),
      patch("UNCHANGED", stringify({ characters: roster })),
      patch(
        "UNCHANGED",
        stringify({
          lorebook: [{ id: "gate", content: "The gate opens at dusk." }],
        }),
      ),
      // Rules share the lorebook namespace; this collision is normalized.
      patch(
        "UNCHANGED",
        stringify({
          rules: [{ id: "gate", content: "The gate closes at dawn." }],
        }),
      ),
      patch(
        "UNCHANGED",
        stringify({
          contractData: [
            {
              contract: notes.contract,
              key: "lin-xia",
              value: { friend: "chen", rule: "gate-2" },
            },
          ],
        }),
      ),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      brief: {
        content: ["characters", "lorebook", "rules"],
        contracts: [notes.contract],
      },
      dataContracts: [notes],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.packageContent.rules[0]?.id).toBe("gate-2");
    expect(result.packageContent.characters[0]).toMatchObject({
      id: "lin-xia",
      name: "Lin Xia",
    });
    expect(result.packageContent.contractData).toEqual([
      {
        contract: notes.contract,
        key: "lin-xia",
        value: { friend: "chen", rule: "gate-2" },
      },
    ]);
    const request = String(requests[5]?.messages[1]?.content);
    const pack = parse(
      request.split("===WORLD_PACKAGE_YAML===\n")[1]!.split("\n===END===")[0]!,
    );
    expect(pack.rules[0].id).toBe(result.packageContent.rules[0]?.id);
    expect(pack.characters[0].name).toBe(
      result.packageContent.characters[0]?.name,
    );
    expect(request).not.toContain("do not use an `id` that is in them");
    expect(request).toContain("References to existing characters");
  });

  it("never leaks previously generated hidden story.events@1 canaries into a public world.flow@1 step or its retries", async () => {
    const hiddenCanary = "SECRET_CANARY_STORY_EVENT_4821";
    const secondHiddenCanary = "SECRET_CANARY_CHAR_SECRET_7739";
    const hiddenEvents: WorldGenerationDataContract = {
      contract: "story.events@1",
      visibility: "hidden",
      schema: { type: "object" },
      validate: (value) => value !== null && typeof value === "object",
    };
    const publicFlow: WorldGenerationDataContract = {
      contract: "world.flow@1",
      visibility: "public",
      schema: { type: "object" },
      validate: (value) =>
        value !== null &&
        typeof value === "object" &&
        "stage" in value &&
        typeof (value as { stage?: unknown }).stage === "string",
    };
    const hiddenSecrets: WorldGenerationDataContract = {
      contract: "character.secrets@1",
      visibility: "hidden",
      schema: { type: "object" },
      validate: (value) => value !== null && typeof value === "object",
    };
    const { llm, requests } = scripted([
      // 0: manifest
      patch(visible, "{}", yaml),
      // 1: lore
      patch(visible),
      // 2: hidden story.events@1 runs FIRST
      patch(
        "UNCHANGED",
        stringify({
          contractData: [
            {
              contract: "story.events@1",
              key: "betrayal",
              value: { id: "betrayal", twist: hiddenCanary },
            },
          ],
        }),
      ),
      // 3: public world.flow@1 attempt 1 fails schema validation to exercise retry isolation
      patch(
        "UNCHANGED",
        stringify({
          contractData: [
            {
              contract: "world.flow@1",
              key: "main",
              value: { id: "main", invalid: true },
            },
          ],
        }),
      ),
      // 4: public world.flow@1 attempt 2 succeeds
      patch(
        "UNCHANGED",
        stringify({
          contractData: [
            {
              contract: "world.flow@1",
              key: "main",
              value: { id: "main", stage: "arrival" },
            },
          ],
        }),
      ),
      // 5: second hidden contract character.secrets@1 runs after both
      patch(
        "UNCHANGED",
        stringify({
          contractData: [
            {
              contract: "character.secrets@1",
              key: "lin",
              value: { secrets: [secondHiddenCanary] },
            },
          ],
        }),
      ),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      brief: {
        contracts: ["story.events@1", "world.flow@1", "character.secrets@1"],
      },
      dataContracts: [hiddenEvents, publicFlow, hiddenSecrets],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(requests).toHaveLength(6);
    // Both attempts of public world.flow@1 (requests[3] and requests[4]) MUST NEVER see hiddenCanary!
    expect(JSON.stringify(requests[3]?.messages)).not.toContain(hiddenCanary);
    expect(JSON.stringify(requests[4]?.messages)).not.toContain(hiddenCanary);
    expect(JSON.stringify(requests[3]?.messages)).not.toContain(
      "story.events@1",
    );
    // Second hidden contract MUST see public world.flow@1 facts, but NEVER story.events@1's canary!
    expect(JSON.stringify(requests[5]?.messages)).toContain("arrival");
    expect(JSON.stringify(requests[5]?.messages)).not.toContain(hiddenCanary);
    expect(result.packageContent.contractData).toEqual([
      {
        contract: "story.events@1",
        key: "betrayal",
        visibility: "hidden",
        value: { id: "betrayal", twist: hiddenCanary },
      },
      {
        contract: "world.flow@1",
        key: "main",
        value: { id: "main", stage: "arrival" },
      },
      {
        contract: "character.secrets@1",
        key: "lin",
        visibility: "hidden",
        value: { secrets: [secondHiddenCanary] },
      },
    ]);
  });

  it("retries duplicate new character definitions without rejecting distinct IDs", async () => {
    const { llm, requests } = scripted([
      patch(visible, "{}", yaml),
      patch(visible),
      patch(
        "UNCHANGED",
        "characters: [{id: lin, name: Lin}, {id: lin, name: Other Lin}]",
      ),
      patch(
        "UNCHANGED",
        "characters: [{id: lin, name: Lin}, {id: chen, name: Chen}]",
      ),
    ]);
    const result = await createWorld({
      llm,
      concept: "Harbor",
      locale: "en-US",
      brief: { content: ["characters"] },
    });
    expect(result.success).toBe(true);
    expect(requests).toHaveLength(4);
    expect(String(requests[3]?.messages[3]?.content)).toContain(
      "duplicate character ids",
    );
    if (result.success)
      expect(result.packageContent.characters.map((c) => c.id)).toEqual([
        "lin",
        "chen",
      ]);
  });
});
