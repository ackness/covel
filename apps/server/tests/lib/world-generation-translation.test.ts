import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { expect, it } from "vitest";
import { type LLMAdapter } from "@covel/shared";
import {
  worldTranslationStatus,
  writeWorldTranslations,
} from "../../src/world-data/locale-tooling.js";
import { translateWorldPackage } from "../../src/world-data/translate-world.js";

const repo = path.resolve(import.meta.dirname, "../../../..");
it("the generation template's prose leaves enter translation; machine leaves and unmarked prose do not", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "covel-generation-leaves-"));
  try {
    const prompt = await readFile(
      path.join(repo, "prompts/server/generate-world.md"),
      "utf8",
    );
    // Exercise the actual schema examples, not an independently corrected fixture.
    const packageExample = prompt.match(
      /^## WORLD_PACKAGE_YAML\s*\n[\s\S]*?```yaml\n([\s\S]*?)```/m,
    );
    expect(packageExample).not.toBeNull();
    const packageContent = parse(packageExample![1]!);
    const dimensions = packageContent.dimensions as Record<
      string,
      {
        name: string;
        schema: Record<string, unknown>;
        initialValue: unknown;
      }
    >;
    const prose = Object.values(dimensions).filter(
      (d) => d.schema.type === "string",
    );
    const numeric = Object.values(dimensions).filter(
      (d) => d.schema.type === "integer",
    );
    const record = Object.values(dimensions).find(
      (d) => d.schema.type === "object",
    )!;
    expect(prose).toHaveLength(2);
    const authored = {
      reference: {
        ...prose[0],
        name: "世界参考",
        initialValue: "北岸由林夏看守。",
      },
      opening: {
        ...prose[1],
        name: "开局选择",
        initialValue: "陈舟带着铜钥匙来找林夏。",
      },
      count: { ...numeric[0], name: "铜币" },
      journal: {
        ...record,
        name: "地点记录",
        initialValue: {
          harbor: { description: "港口在北岸。", visited: true },
        },
      },
      identity: {
        name: "标识",
        schema: { type: "string" },
        initialValue: "lin-xia",
      },
      phase: {
        name: "阶段",
        schema: { type: "string", enum: ["waiting", "ready"] },
        initialValue: "ready",
      },
      fixed: {
        name: "固定机器值",
        schema: { type: "string", const: "stable-mode" },
        initialValue: "stable-mode",
      },
      unmarked: {
        name: "未标记正文",
        schema: { type: "string" },
        initialValue: "这段正文没有翻译标记。",
      },
    };
    await writeFile(
      path.join(root, "world.yaml"),
      stringify({
        id: "harbor",
        name: "港口",
        summary: "北岸的港口。",
        defaultLocale: "zh-CN",
      }),
    );
    await mkdir(path.join(root, "content"));
    await writeFile(
      path.join(root, "content/dimensions.yaml"),
      stringify(
        Object.entries(authored).map(([key, value]) => ({
          contract: "world.dimensions@1",
          key,
          value,
        })),
      ),
    );
    const state = await worldTranslationStatus(root, "en-US");
    const file = state.files.find((f) => f.file === "content/dimensions.yaml")!;
    const pointers = file.missing.map((u) => u.pointer);
    expect(pointers).toEqual(
      expect.arrayContaining([
        "reference.initialValue",
        "opening.initialValue",
        "journal.initialValue.harbor.description",
      ]),
    );
    for (const field of ["count", "identity", "phase", "fixed", "unmarked"])
      expect(pointers).not.toContain(`${field}.initialValue`);
    expect(pointers).not.toContain("journal.initialValue.harbor.visited");
    expect(file.notTranslatable).toContain("unmarked.initialValue");
    const textValues = file.missing.filter((u) =>
      u.pointer.includes(".initialValue"),
    );
    await writeWorldTranslations(
      root,
      "en-US",
      new Map(textValues.map((u) => [u.id, `English: ${u.pointer}`])),
    );
    const overlay = parse(
      await readFile(
        path.join(root, "locales/en-US/content/dimensions.yaml"),
        "utf8",
      ),
    );
    const translated = Object.fromEntries(
      overlay.map((r: { key: string; value: unknown }) => [r.key, r.value]),
    );
    expect(translated.reference.initialValue).toContain("English:");
    expect(translated.journal.initialValue.harbor).toEqual({
      description: expect.stringContaining("English:"),
    });
    expect(translated).not.toHaveProperty("identity");
    expect(translated).not.toHaveProperty("phase");
    expect(translated).not.toHaveProperty("count");
    expect(translated).not.toHaveProperty("fixed");
    expect(
      parse(await readFile(path.join(root, "content/dimensions.yaml"), "utf8")),
    ).toEqual(
      Object.entries(authored).map(([key, value]) => ({
        contract: "world.dimensions@1",
        key,
        value,
      })),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps narrator and hidden content out of every translation request", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "covel-hidden-translation-"));
  const requests: string[] = [];
  const secret = "Chen is the anonymous witness.";
  const llm: LLMAdapter = {
    async generate({ messages }) {
      const prompt = String(messages[0]?.content);
      requests.push(prompt);
      const input = prompt.split("Texts:\n")[1];
      const texts: Record<string, string | { text: string }> = input
        ? JSON.parse(input)
        : {};
      const content = input
        ? JSON.stringify(
            Object.fromEntries(
              Object.entries(texts).map(([id, value]) => {
                const text = typeof value === "string" ? value : value.text;
                return [
                  id,
                  text === secret ? "陈舟是匿名证人。" : "港口的灯亮了。",
                ];
              }),
            ),
          )
        : JSON.stringify({ Harbor: "港口" });
      return {
        content,
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
  try {
    await writeFile(
      path.join(root, "world.yaml"),
      "id: harbor\nname: Harbor\nsummary: A quiet harbor.\ndefaultLocale: en-US\n",
    );
    await writeFile(
      path.join(root, "WORLD.md"),
      "# Harbor\n\nA light shines.\nThe courier arrives.",
    );
    await writeFile(path.join(root, "narrator.md"), secret);
    await mkdir(path.join(root, "hidden"));
    await writeFile(
      path.join(root, "hidden", "secrets.json"),
      JSON.stringify([
        {
          contract: "private.notes@1",
          key: "one",
          value: { title: "Hidden text" },
        },
      ]),
    );
    const result = await translateWorldPackage({
      worldDir: root,
      locale: "zh-CN",
      llm,
    });
    expect(result.failed).toEqual([]);
    expect(result.written).toContain("locales/zh-CN/WORLD.md");
    const lore = await readFile(
      path.join(root, "locales/zh-CN/WORLD.md"),
      "utf8",
    );
    expect(lore).toContain("港口的灯亮了。");
    expect(requests.join(" ")).not.toContain(secret);
    expect(requests.join(" ")).not.toContain("Hidden text");
    expect(await readFile(path.join(root, "narrator.md"), "utf8")).toBe(secret);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses inline private prose before requesting translations", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "covel-hidden-translation-failure-"),
  );
  const source =
    "# Harbor\nThe light shines.\n<!-- narrator-only -->\nSecret {witness}.\n<!-- /narrator-only -->\nThe gate opens.";
  const llm: LLMAdapter = {
    async generate() {
      throw new Error("Unexpected translation request");
    },
  };
  try {
    await writeFile(
      path.join(root, "world.yaml"),
      "id: harbor\nname: Harbor\nsummary: A harbor.\ndefaultLocale: en-US\n",
    );
    await writeFile(path.join(root, "WORLD.md"), source);
    const result = await translateWorldPackage({
      worldDir: root,
      locale: "zh-CN",
      llm,
    });
    expect(result.failed).toContainEqual({
      id: "WORLD.md#",
      reason: expect.stringContaining("narrator-only"),
    });
    expect(result.written).not.toContain("locales/zh-CN/WORLD.md");
    await expect(
      readFile(path.join(root, "locales/zh-CN/WORLD.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(root, "WORLD.md"), "utf8")).toBe(source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
