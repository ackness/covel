import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEV_SOURCE_IMPORT = /["'`]\/src\//;
const RELATIVE_IMPORT =
  /(?:\bfrom\s*|\bimport\s+)["'](\.[^"']+)["']|\bimport\s*\(\s*["'`](\.[^"'`\s]+)["'`]\s*\)/g;
const SPEC_HELPER_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs"];

function isFile(filePath) {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
}

function resolveLocalModule(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];
  if (base.endsWith(".mjs")) {
    candidates.push(base.replace(/\.mjs$/, ".mts"), base);
  } else if (base.endsWith(".cjs")) {
    candidates.push(base.replace(/\.cjs$/, ".cts"), base);
  } else if (base.endsWith(".jsx")) {
    candidates.push(base.replace(/\.jsx$/, ".tsx"), base);
  } else if (base.endsWith(".js")) {
    candidates.push(
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.js$/, ".mts"),
      base,
    );
  } else if (/\.[cm]?tsx?$/.test(base)) {
    candidates.push(base);
  } else {
    for (const ext of SPEC_HELPER_EXTENSIONS) candidates.push(`${base}${ext}`);
    for (const ext of SPEC_HELPER_EXTENSIONS) {
      candidates.push(resolve(base, `index${ext}`));
    }
  }
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Find E2E specs that dynamically import Vite dev-server `/src/...` modules,
 * either directly or through local helper modules inside `specsDir`.
 *
 * @param {string | URL} specsDir
 * @param {readonly string[]} specs
 * @returns {Set<string>}
 */
export function findSourceSpecs(specsDir, specs) {
  const rootDir = resolve(
    specsDir instanceof URL ? fileURLToPath(specsDir) : specsDir,
  );
  /** @type {Map<string, { hasDevImport: boolean; localDeps: readonly string[] }>} */
  const moduleCache = new Map();

  const insideSpecsDir = (filePath) => {
    const rel = relative(rootDir, filePath);
    return (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel)
    );
  };

  const inspectModule = (filePath) => {
    const cached = moduleCache.get(filePath);
    if (cached) return cached;
    const content = readFileSync(filePath, "utf8");
    const hasDevImport = DEV_SOURCE_IMPORT.test(content);
    const deps = new Set();
    if (!hasDevImport) {
      for (const match of content.matchAll(RELATIVE_IMPORT)) {
        const specifier = match[1] ?? match[2];
        if (!specifier) continue;
        const resolved = resolveLocalModule(filePath, specifier);
        if (resolved && insideSpecsDir(resolved)) deps.add(resolved);
      }
    }
    const info = { hasDevImport, localDeps: [...deps] };
    moduleCache.set(filePath, info);
    return info;
  };

  const usesDevSource = (entryFile) => {
    const visited = new Set([entryFile]);
    const queue = [entryFile];
    for (const filePath of queue) {
      const { hasDevImport, localDeps } = inspectModule(filePath);
      if (hasDevImport) return true;
      for (const dep of localDeps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    return false;
  };

  return new Set(specs.filter((name) => usesDevSource(resolve(rootDir, name))));
}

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
