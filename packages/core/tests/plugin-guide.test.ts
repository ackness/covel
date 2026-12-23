/** Runs the examples of PLUGIN-GUIDE.md as they are printed: people copy them. */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { openGame } from "../src/game.js";
import { buildLibrary, loadPackage } from "../src/items/index.js";
import { memoryStore, scriptedModel } from "../src/testing.js";
import type { ModelRequest, PackageCode } from "../src/types.js";

const guide = readFileSync(
  new URL("../PLUGIN-GUIDE.md", import.meta.url),
  "utf8",
);
const spec = readFileSync(new URL("../SPEC.md", import.meta.url), "utf8");
const blocksOf = (lang: string) =>
  [...guide.matchAll(new RegExp(`^\`\`\`${lang}\n(.*?)^\`\`\``, "gms"))].map(
    (m) => m[1]!,
  );

it("has examples that load and play as they are", async () => {
  const [rumors, tired] = blocksOf("yaml");
  const [js] = blocksOf("js");
  const world = `kind: world
id: w
start: yard
items: [{ type: place, id: yard, name: Yard }]
`;
  const packages = [
    loadPackage(new Map([["package.yaml", world]])),
    loadPackage(new Map([["package.yaml", rumors!]])),
    loadPackage(
      new Map([
        ["package.yaml", tired!],
        ["code/index.js", js!],
      ]),
    ),
  ];
  const code = new Map<string, PackageCode>([
    ["tired", await import(`data:text/javascript,${encodeURIComponent(js!)}`)],
  ]);
  expect(buildLibrary(packages, { code }).problems).toEqual([]);

  const host = async (request: ModelRequest) => {
    const isHost = request.tools?.some((t) => t.name === "look");
    const answered = request.messages.some((m) => m.role === "tool");
    return scriptedModel([
      isHost
        ? "The cat knocks over a bucket."
        : answered
          ? "Done."
          : {
              toolCalls: [
                {
                  name: "change",
                  input: {
                    state: "rumor",
                    set: "The cat did it.",
                    why: "They saw it.",
                  },
                },
              ],
            },
    ])(request);
  };
  const game = await openGame({
    id: "g",
    packages,
    code,
    store: memoryStore(),
    random: () => 0.5,
    models: {
      host,
      keeper: async (request) =>
        scriptedModel([
          {
            toolCalls: [{ name: "record", input: { summary: "They waited." } }],
          },
        ])(request),
    },
  });
  await game.agree(game.pending());
  await (
    await game.start()
  ).settled;
  for (let turn = 1; turn <= 10; turn++) {
    const settled = await (await game.play([{ text: "I wait." }])).settled;
    expect(settled.problems).toEqual([]);
  }
  const shown = JSON.stringify(game.view());
  expect(shown).toContain("The cat did it.");
  expect(shown).toContain("You can hardly keep your eyes open.");
});

it("links to sections that SPEC.md has", () => {
  const anchors = [...spec.matchAll(/^#+ (.+)$/gm)].map((m) =>
    m[1]!
      .toLowerCase()
      .replace(/[^\p{L}\p{N} -]/gu, "")
      .replaceAll(" ", "-"),
  );
  const links = [...guide.matchAll(/\(SPEC\.md#([^)]+)\)/g)].map((m) => m[1]);
  expect(links.length).toBeGreaterThan(0);
  expect(anchors).toEqual(expect.arrayContaining(links));
});
