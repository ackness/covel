import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  collectChromiumExecutables,
  ensureChromiumDeps,
  findMissingSharedLibs,
} from "../ensure-chromium-deps.mjs";

test("findMissingSharedLibs extracts only missing shared-library lines", () => {
  const sample = [
    "\tlinux-vdso.so.1 (0x00007fff)",
    "\tlibgbm.so.1 => /lib/x86_64-linux-gnu/libgbm.so.1 (0x00007f)",
    "\tlibnss3.so => not found",
    "\tlibatk-1.0.so.0 => not found",
  ].join("\n");
  assert.deepEqual(findMissingSharedLibs(sample), [
    "libnss3.so => not found",
    "libatk-1.0.so.0 => not found",
  ]);
  assert.deepEqual(
    findMissingSharedLibs("\tlibc.so.6 => /lib/libc.so.6\n"),
    [],
  );
});

test("collectChromiumExecutables discovers both chrome and sibling headless shell", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "covel-chromium-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const chrome = path.join(root, "chromium-1255", "chrome-linux64", "chrome");
  const shell = path.join(
    root,
    "chromium_headless_shell-1255",
    "chrome-headless-shell-linux64",
    "chrome-headless-shell",
  );
  mkdirSync(path.dirname(chrome), { recursive: true });
  mkdirSync(path.dirname(shell), { recursive: true });
  writeFileSync(chrome, "");
  writeFileSync(shell, "");

  assert.deepEqual(collectChromiumExecutables(chrome), [chrome, shell]);
  assert.deepEqual(collectChromiumExecutables(path.join(root, "missing")), []);
});

test("ensureChromiumDeps skips install-deps when all libraries resolve and fails closed otherwise", () => {
  let installs = 0;
  const ok = ensureChromiumDeps({
    platform: "linux",
    executables: ["/fake/chrome", "/fake/chrome-headless-shell"],
    runLdd: () => "\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x0)\n",
    installDeps: () => {
      installs += 1;
      return 0;
    },
  });
  assert.equal(ok.installed, false);
  assert.equal(ok.status, 0);
  assert.equal(installs, 0);

  const missing = ensureChromiumDeps({
    platform: "linux",
    executables: ["/fake/chrome"],
    runLdd: () => "\tlibgbm.so.1 => not found\n",
    installDeps: () => {
      installs += 1;
      return 0;
    },
  });
  assert.equal(missing.installed, true);
  assert.equal(missing.status, 0);
  assert.deepEqual(missing.missing, ["libgbm.so.1 => not found"]);
  assert.equal(installs, 1);

  const empty = ensureChromiumDeps({
    platform: "linux",
    executables: [],
    installDeps: () => {
      installs += 1;
      return 0;
    },
  });
  assert.equal(empty.installed, true);
  assert.equal(installs, 2);

  const lddFailure = ensureChromiumDeps({
    platform: "linux",
    executables: ["/fake/chrome"],
    runLdd: () => {
      throw new Error("ldd unavailable");
    },
    installDeps: () => {
      installs += 1;
      return 7;
    },
  });
  assert.equal(lddFailure.installed, true);
  assert.equal(lddFailure.status, 7);
  assert.equal(installs, 3);
});
