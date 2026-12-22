import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  loadPackage,
  type AbilityContext,
  type PackageCode,
} from "@covel/core";
import { checkPackages } from "../src/check.js";
import { runCli } from "../src/cli.js";
import { readPackageDir } from "../src/read-dir.js";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const libDir = (name: string) => path.join(root, "library", name);

describe("library/ packages", () => {
  it("passes check for mist-harbor alone with expected structure and zero problems", () => {
    const res = checkPackages([libDir("mist-harbor")]);
    expect(res.exitCode).toBe(0);
    expect(res.problems).toEqual([]);
    expect(res.library.start).toBe("mist-harbor#arrival");

    const items = [...res.library.items.values()];
    const notes = items.filter((i) => i.type === "note");
    const places = items.filter((i) => i.type === "place");
    const things = items.filter((i) => i.type === "thing");
    const chars = items.filter((i) => i.type === "character");
    const states = items.filter((i) => i.type === "state");
    const triggers = items.filter((i) => i.type === "trigger");

    expect(notes).toHaveLength(4);
    expect(notes.filter((n) => n.secret)).toHaveLength(1);
    expect(places).toHaveLength(3);
    expect(things).toHaveLength(3);
    expect(chars).toHaveLength(3);
    expect(chars.every((c) => c.at !== undefined)).toBe(true);
    expect(states).toHaveLength(3);
    expect(triggers).toHaveLength(2);
    expect(res.output).toContain(
      `mist-harbor: ${items.length} items, no problems`,
    );
  });

  it("passes check for covel/weather alone and binds all four weather items", () => {
    const res = checkPackages([libDir("weather")]);
    expect(res.exitCode).toBe(0);
    expect(res.problems).toEqual([]);

    const weathers = [...res.library.items.values()].filter(
      (i) => i.type === "other" && i.definedBy === "covel/weather#weather",
    );
    expect(weathers).toHaveLength(4);
    expect(res.library.items.get("covel/weather#sky")?.type).toBe("state");
    expect(
      [...res.library.items.values()].some((i) => i.type === "playbook"),
    ).toBe(true);
  });

  it("passes check for covel/dice without running code/ and notes that code was not checked", () => {
    const res = checkPackages([libDir("dice")]);
    expect(res.exitCode).toBe(0);
    expect(res.problems).toEqual([]);
    expect(res.output).toContain("covel/dice: 0 items, no problems");
    expect(res.output).toContain("code/ was not run or checked");
  });

  it("loads and runs covel/dice code/index.js check ability across all four outcomes", async () => {
    const mod = (await import(
      pathToFileURL(path.join(libDir("dice"), "code/index.js")).href
    )) as { default: PackageCode };
    const dicePkg = loadPackage(readPackageDir(libDir("dice")));
    const lib = buildLibrary([dicePkg], {
      code: new Map([["covel/dice", mod.default]]),
    });
    expect(lib.problems).toEqual([]);
    const check = lib.abilities.get("covel/dice#check")!;
    expect(check).toBeDefined();

    const rollWith = (roll: number, input: Record<string, string | number>) => {
      const ctx = {
        turn: 1,
        signal: new AbortController().signal,
        random: () => roll,
      } as unknown as AbilityContext;
      return check.run(input, ctx);
    };

    expect(rollWith(20, { action: "爬塔" })).toEqual({
      roll: 20,
      total: 20,
      target: 12,
      outcome: "great success",
    });
    expect(rollWith(12, { action: "稳住船舵", difficulty: "normal" })).toEqual({
      roll: 12,
      total: 12,
      target: 12,
      outcome: "success",
    });
    expect(rollWith(10, { action: "攀上湿阶", difficulty: "normal" })).toEqual({
      roll: 10,
      total: 10,
      target: 12,
      outcome: "success at a cost",
    });
    expect(
      rollWith(5, { action: "撬开锁扣", difficulty: "hard", bonus: 2 }),
    ).toEqual({
      roll: 5,
      total: 7,
      target: 16,
      outcome: "failure",
    });
  });

  it("passes check for mist-harbor-weather with --with mist-harbor and weather, and all four together", async () => {
    const cli = await runCli([
      "check",
      libDir("mist-harbor-weather"),
      "--with",
      libDir("mist-harbor"),
      "--with",
      libDir("weather"),
    ]);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toBe("mist-harbor-weather: 3 items, no problems");

    // Without --with, the inactive package still reports its loaded item count
    // and hints to add the missing needs with --with <dir>.
    const alone = checkPackages([libDir("mist-harbor-weather")]);
    expect(alone.exitCode).toBe(1);
    expect(alone.output.split("\n")[0]).toBe(
      "mist-harbor-weather: 3 items, 1 error",
    );
    expect(alone.output).toContain("add it with --with <dir>");
    expect(alone.output).toContain(
      `  ${libDir("mist-harbor-weather")}/package.yaml:6 needs`,
    );

    const all = checkPackages([
      libDir("mist-harbor"),
      libDir("weather"),
      libDir("dice"),
      libDir("mist-harbor-weather"),
    ]);
    expect(all.exitCode).toBe(0);
    expect(all.problems).toEqual([]);
    expect(all.library.about("mist-harbor#mara")).toHaveLength(1);
    expect(all.library.about("mist-harbor#pier")).toHaveLength(1);
  });
});
