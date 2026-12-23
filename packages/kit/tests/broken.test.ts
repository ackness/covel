import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkPackages } from "../src/check.js";
import { runCli } from "../src/cli.js";

const brokenDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "broken",
);

interface ExpectedProblem {
  readonly level: "error" | "notice";
  readonly file: string;
  readonly line: number;
  readonly item?: string;
  readonly field?: string;
  readonly hintContains?: string;
  readonly exitCode: 0 | 1;
}

describe("covel check on deliberately broken packages", () => {
  it("checks what code/ exports only when that is allowed", async () => {
    const dir = path.join(brokenDir, "16-ability-bad-input");
    const plain = await runCli(["check", dir]);
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toContain("--allow-code");

    const loaded = await runCli(["check", dir, "--allow-code"]);
    expect(loaded.exitCode).toBe(1);
    expect(loaded.stdout).toContain(
      'kick.function code/index.js does not export function "kick" (did you mean "kikc"?)',
    );
    expect(loaded.stdout).toContain(
      'code/index.js kikc unused export "kikc" (did you mean "kick"?)',
    );
    expect(loaded.stdout).toContain("runtimes: brawl#dodge");

    const broken = path.join(brokenDir, "02-missing-id");
    const both = await runCli(["check", broken, dir, "--allow-code"]);
    expect(both.exitCode).toBe(1);
    expect(both.stdout).toContain('needs "id"');
  });

  it("reports file, field, and kind hint statically for a bad runtime input field", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "covel-bad-input-"));
    try {
      writeFileSync(
        path.join(tmp, "package.yaml"),
        [
          "kind: plugin",
          "id: bad-input",
          "items:",
          "  - type: runtime",
          "    id: strike",
          "    description: Hit something.",
          "    function: strike",
          "    input:",
          "      target: txt",
        ].join("\n") + "\n",
      );
      for (const args of [
        ["check", tmp],
        ["check", tmp, "--allow-code"],
      ]) {
        const res = await runCli(args);
        expect(res.exitCode).toBe(1);
        expect(res.stdout).toContain("package.yaml:");
        expect(res.stdout).toContain("strike.input.target");
        expect(res.stdout).toContain('unknown kind "txt"');
        expect(res.stdout).toContain('did you mean "text"?');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each<[string, ExpectedProblem]>([
    [
      "01-bad-manifest-yaml",
      {
        level: "error",
        file: "package.yaml",
        line: 2,
        exitCode: 1,
      },
    ],
    [
      "02-missing-id",
      {
        level: "error",
        file: "package.yaml",
        line: 1,
        field: "id",
        exitCode: 1,
      },
    ],
    [
      "03-reserved-session-id",
      {
        level: "error",
        file: "package.yaml",
        line: 1,
        field: "id",
        exitCode: 1,
      },
    ],
    [
      "04-missing-start",
      {
        level: "error",
        file: "package.yaml",
        line: 2,
        field: "start",
        exitCode: 1,
      },
    ],
    [
      "05-missing-need",
      {
        level: "error",
        file: "package.yaml",
        line: 2,
        field: "needs",
        hintContains: "add it with --with <dir>",
        exitCode: 1,
      },
    ],
    [
      "06-duplicate-id",
      {
        level: "error",
        file: "b.md",
        line: 2,
        item: "pier",
        field: "id",
        exitCode: 1,
      },
    ],
    [
      "07-frontmatter-typo",
      {
        level: "notice",
        file: "mara.md",
        line: 4,
        item: "mara",
        field: "nmae",
        exitCode: 0,
      },
    ],
    [
      "08-state-out-of-bounds",
      {
        level: "error",
        file: "states.yaml",
        line: 6,
        item: "oil",
        field: "value",
        exitCode: 1,
      },
    ],
    [
      "09-reserved-state-id",
      {
        level: "error",
        file: "states.yaml",
        line: 3,
        item: "turn",
        field: "id",
        exitCode: 1,
      },
    ],
    [
      "10-type-common-field",
      {
        level: "error",
        file: "types.yaml",
        line: 5,
        item: "card",
        field: "fields.name",
        exitCode: 1,
      },
    ],
    [
      "11-trigger-bad-comparison",
      {
        level: "error",
        file: "triggers.yaml",
        line: 11,
        item: "bad-cmp",
        field: "when.sky",
        exitCode: 1,
      },
    ],
    [
      "12-trigger-missing-char-key",
      {
        level: "error",
        file: "triggers.yaml",
        line: 11,
        item: "no-key",
        field: "when.trust",
        exitCode: 1,
      },
    ],
    [
      "13-trigger-wildcard-set",
      {
        level: "error",
        file: "triggers.yaml",
        line: 13,
        item: "wild-set",
        field: "do[0].set.trust[*]",
        exitCode: 1,
      },
    ],
    [
      "14-type-misfit",
      {
        level: "notice",
        file: "fog.md",
        line: 4,
        item: "fog",
        field: "efect",
        exitCode: 0,
      },
    ],
    [
      "15-dangling-about",
      {
        level: "notice",
        file: "extra.md",
        line: 3,
        item: "extra",
        field: "about",
        exitCode: 0,
      },
    ],
    [
      "17-missing-kind",
      {
        level: "error",
        file: "package.yaml",
        line: 1,
        field: "kind",
        exitCode: 1,
      },
    ],
    [
      "18-world-with-type",
      {
        level: "error",
        file: "types.yaml",
        line: 1,
        item: "weather",
        field: "type",
        exitCode: 1,
      },
    ],
    [
      "19-world-foreign-trigger",
      {
        level: "error",
        file: "triggers.yaml",
        line: 5,
        item: "peek-weather",
        field: "when.covel/weather#sky",
        exitCode: 1,
      },
    ],
    [
      "20-thing-unknown-holder",
      {
        level: "error",
        file: "things.yaml",
        line: 6,
        item: "lamp",
        field: "stock.ghost",
        exitCode: 1,
      },
    ],
    [
      "21-give-missing-end",
      {
        level: "error",
        file: "triggers.yaml",
        line: 6,
        item: "drop-lamp",
        field: "do[0].give.to",
        exitCode: 1,
      },
    ],
    [
      "22-trigger-sentence-when",
      {
        level: "error",
        file: "triggers.yaml",
        line: 4,
        item: "old-style",
        field: "when",
        hintContains: 'put the sentence in "event"',
        exitCode: 1,
      },
    ],
    [
      "23-trigger-do-and-cases",
      {
        level: "error",
        file: "triggers.yaml",
        line: 6,
        item: "both-outcomes",
        field: "cases",
        exitCode: 1,
      },
    ],
    [
      "24-trigger-every-turn-event",
      {
        level: "error",
        file: "triggers.yaml",
        line: 5,
        item: "bad-repeat",
        field: "repeat",
        exitCode: 1,
      },
    ],
    [
      "25-trigger-reveal-public",
      {
        level: "error",
        file: "triggers.yaml",
        line: 6,
        item: "show-intro",
        field: "do[0].reveal",
        exitCode: 1,
      },
    ],
    [
      "26-trigger-has-unknown-thing",
      {
        level: "error",
        file: "triggers.yaml",
        line: 7,
        item: "needs-key",
        field: "when.has.thing",
        exitCode: 1,
      },
    ],
    [
      "27-world-trigger-notice",
      {
        level: "error",
        file: "triggers.yaml",
        line: 6,
        item: "ping",
        field: "do[0].notice",
        hintContains: 'use "tell" or write a "rule"',
        exitCode: 1,
      },
    ],
    [
      "28-type-two-event-fields",
      {
        level: "error",
        file: "types.yaml",
        line: 6,
        item: "quest",
        field: "fields.second",
        exitCode: 1,
      },
    ],
    [
      "29-each-outside-needs",
      {
        level: "error",
        file: "triggers.yaml",
        line: 4,
        item: "finish",
        field: "each",
        exitCode: 1,
      },
    ],
    [
      "30-apply-non-effect",
      {
        level: "error",
        file: "items.yaml",
        line: 12,
        item: "finish",
        field: "do[0].apply",
        exitCode: 1,
      },
    ],
    [
      "31-view-unknown-field",
      {
        level: "error",
        file: "items.yaml",
        line: 11,
        item: "board",
        field: "show",
        exitCode: 1,
      },
    ],
  ])("reports exact file, line, item and field for %s", (name, expected) => {
    const dir = path.join(brokenDir, name);
    const res = checkPackages([dir]);
    expect(res.exitCode).toBe(expected.exitCode);
    expect(res.problems).toContainEqual(
      expect.objectContaining({
        level: expected.level,
        file: expected.file,
        line: expected.line,
        item: expected.item,
        field: expected.field,
      }),
    );

    const clickable = `${dir}/${expected.file}:${expected.line}`;
    const prefix =
      expected.item && expected.field
        ? `  ${clickable} ${expected.item}.${expected.field}`
        : expected.field
          ? `  ${clickable} ${expected.field}`
          : `  ${clickable}`;
    const lines = res.output.split("\n");
    // Summary line comes first, then indented clickable problem lines.
    expect(lines[0]).not.toMatch(/^\s/);
    expect(lines.some((line) => line.startsWith(prefix))).toBe(true);
    if (expected.hintContains) {
      expect(res.output).toContain(expected.hintContains);
    }
  });
});
