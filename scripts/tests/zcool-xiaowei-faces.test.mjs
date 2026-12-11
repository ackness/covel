import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseUnicodeRange,
  withoutCodePoints,
} from "../../apps/web/scripts/zcool-xiaowei-faces.mjs";

const script = fileURLToPath(
  new URL("../../apps/web/scripts/zcool-xiaowei-faces.mjs", import.meta.url),
);

test("the committed ZCOOL XiaoWei faces match the installed package", () => {
  execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" });
});

test("solid-square glyphs are cut out of every range", () => {
  const ranges = withoutCodePoints(
    parseUnicodeRange("U+56dc-56df,U+5703"),
    [0x56de, 0x5703, 0x5704],
  );
  assert.deepEqual(ranges, [
    [0x56dc, 0x56dd],
    [0x56df, 0x56df],
  ]);
});
