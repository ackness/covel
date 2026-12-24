import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { createProgram, loadWorld } from "../cli/program.ts";

const world = join(import.meta.dirname, "../worlds/mist-harbour");

/** Plays as fast as it can and prints the request id of every step it was told is stored. */
const player = `
  import { createProgram } from "${join(import.meta.dirname, "../cli/program.ts")}";
  const game = await createProgram({ games: process.argv[1] }).kernel.open("g");
  for (let i = 0; ; i++) {
    const request = process.pid + "-" + i;
    const result = await game.call("main@1/respond", { text: "hello" }, request);
    console.log(result.ok ? request : "FAILED " + result.error.message);
  }`;

test("killing the program at any moment loses nothing that was confirmed", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(folder, { recursive: true }));
  const games = join(folder, "games.db");
  await createProgram({ games }).kernel.create({ id: "g", ...(await loadWorld(world, "en")).start, first: undefined });

  const confirmed: string[] = [];
  for (let round = 0; round < 6; round++) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", player, games], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(child, "exit");
    let mine = 0;
    for await (const line of createInterface({ input: child.stdout })) {
      confirmed.push(line);
      if (++mine === 3) setTimeout(() => child.kill("SIGKILL"), round * 1.7);
    }
    await exited;
  }
  const game = await createProgram({ games }).kernel.open("g");
  const stored = new Set(game.steps().map((step) => step.call.request));
  assert.ok(confirmed.length >= 18);
  assert.deepEqual(confirmed.filter((request) => !stored.has(request)), []);
  assert.equal((await game.call("main@1/respond", { text: "still here" })).ok, true);
});
