const VALUE_FLAGS = new Set([
  "--add-reporter",
  "--browser",
  "-c",
  "--config",
  "-g",
  "--grep",
  "-G",
  "--grep-invert",
  "--global-timeout",
  "-j",
  "--workers",
  "--last-failed-file",
  "--max-failures",
  "--output",
  "--reporter",
  "--retries",
  "--run-agents",
  "--shard",
  "--test-list",
  "--test-list-invert",
  "--timeout",
  "--trace",
  "--tsconfig",
  "--ui-host",
  "--ui-port",
  "--update-source-method",
]);

const BOOLEAN_FLAGS = new Set([
  "--fail-on-flaky-tests",
  "--forbid-only",
  "--fully-parallel",
  "--headed",
  "--ignore-snapshots",
  "--last-failed",
  "--list",
  "--no-deps",
  "--pass-with-no-tests",
  "--quiet",
  "--ui",
  "-x",
  "-h",
  "--help",
]);

const OPTIONAL_VALUE_MODES = {
  "--debug": new Set(["inspector", "cli"]),
  "-u": new Set(["all", "changed", "missing", "none", "default"]),
  "--update-snapshots": new Set([
    "all",
    "changed",
    "missing",
    "none",
    "default",
  ]),
};

const ALL_MODES = Object.freeze({ needProd: true, needDev: true });

function isPlaywrightTestCommand(argv) {
  if (!Array.isArray(argv) || argv.length < 3) return false;
  if (!/playwright/i.test(argv[1] ?? "")) return false;
  return argv.indexOf("test", 2) >= 2;
}

/**
 * Determine which Playwright frontend webServer entries (`chromium` build on
 * :5183 vs `chromium-dev` Vite on :5181) are needed for the current CLI run.
 * Fails open (`needProd: true, needDev: true`) outside `playwright test` or when
 * filters/projects cannot be narrowed cleanly.
 *
 * @param {readonly string[]} argv
 * @param {readonly string[]} specs
 * @param {ReadonlySet<string>} sourceSpecs
 * @returns {{ needProd: boolean; needDev: boolean }}
 */
export function selectWebServerModes(argv, specs, sourceSpecs) {
  if (!isPlaywrightTestCommand(argv)) return { ...ALL_MODES };

  const testIndex = argv.indexOf("test", 2);
  const args = argv.slice(testIndex + 1);
  const projects = [];
  const positional = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;

    if (afterDoubleDash) {
      positional.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!token.startsWith("-")) {
      positional.push(token);
      continue;
    }

    const eqIndex = token.indexOf("=");
    const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);

    if (flag === "--project") {
      if (inlineValue !== undefined) {
        if (inlineValue) projects.push(inlineValue);
      } else {
        while (i + 1 < args.length) {
          const next = args[i + 1];
          if (
            next === undefined ||
            next.startsWith("-") ||
            next.includes("/") ||
            next.includes("\\") ||
            next.includes(".spec")
          ) {
            break;
          }
          projects.push(next);
          i += 1;
        }
      }
      continue;
    }

    if (VALUE_FLAGS.has(flag)) {
      if (inlineValue === undefined && i + 1 < args.length) i += 1;
      continue;
    }

    if (flag === "--shuffle") {
      if (inlineValue === undefined && /^\d+$/.test(args[i + 1] ?? "")) i += 1;
      continue;
    }

    if (flag === "--only-changed") {
      continue;
    }

    const modes = OPTIONAL_VALUE_MODES[flag];
    if (modes) {
      if (inlineValue === undefined && modes.has(args[i + 1] ?? "")) i += 1;
      continue;
    }

    if (BOOLEAN_FLAGS.has(flag)) {
      continue;
    }

    // Fail open on unrecognized flags so flag arguments are never mistaken for spec filters.
    return { ...ALL_MODES };
  }

  let projectProd = true;
  let projectDev = true;
  if (projects.length > 0) {
    if (
      projects.some((name) => name !== "chromium" && name !== "chromium-dev")
    ) {
      return { ...ALL_MODES };
    }
    projectProd = projects.includes("chromium");
    projectDev = projects.includes("chromium-dev");
  }

  let specProd = true;
  let specDev = true;
  if (positional.length > 0) {
    const needles = [];
    for (const raw of positional) {
      const cleaned = raw
        .replaceAll("\\", "/")
        .replace(/^(?:\.\/)+/, "")
        .replace(/:\d+(?::\d+)?$/, "");
      if (!cleaned || !/^[a-zA-Z0-9._/@-]+$/.test(cleaned)) {
        return { ...ALL_MODES };
      }
      needles.push(cleaned.toLowerCase());
    }
    const matched = specs.filter((spec) => {
      const candidate = `tests/e2e/${spec}`.toLowerCase();
      return needles.some((needle) => candidate.includes(needle));
    });
    if (matched.length === 0) return { ...ALL_MODES };
    specProd = matched.some((spec) => !sourceSpecs.has(spec));
    specDev = matched.some((spec) => sourceSpecs.has(spec));
  }

  return {
    needProd: projectProd && specProd,
    needDev: projectDev && specDev,
  };
}
