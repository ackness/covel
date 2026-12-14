#!/usr/bin/env node
/**
 * e2e-serve — build the app as players get it and serve it for Playwright.
 *
 * `playwright.config.ts` starts this next to the Vite dev server. Specs that
 * import the app's own modules in the page need the dev server; every other
 * spec runs against this build. A fresh browser context loads the dev server's
 * hundreds of separate modules on every page, and one Vite process serves them
 * all, so the suite waited on it instead of running in parallel.
 *
 * The build goes to dist/web-e2e, never over a packaged build in dist/web,
 * and is a production build even when the shell or `.env` says otherwise.
 *
 *   node scripts/e2e-serve.mjs [--host 127.0.0.1] [--port 5183]
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";
import { spawnCommand } from "../../../scripts/lib/command-shim.mjs";

const ALLOWED_READING_CASES = new Set([
  "",
  "native",
  "dialog-radix",
  "dialog-base",
]);

function replaceExactOnce(source, target, replacement, label) {
  const parts = source.split(target);
  if (parts.length !== 2) {
    throw new Error(
      `[e2e-serve] expected 1 match for ${label}, found ${parts.length - 1}`,
    );
  }
  return `${parts[0]}${replacement}${parts[1]}`;
}

function createReadingExperimentPlugin(readingCase, cleanMeasure) {
  const webSrcRoot = path.normalize(
    fileURLToPath(new URL("../src", import.meta.url)),
  );
  const settingsDialogPath = path.join(
    webSrcRoot,
    "settings",
    "SettingsDialog.tsx",
  );

  const dialogImport =
    readingCase === "dialog-base"
      ? "@/experiments/reading/dialog-base.js"
      : "@/experiments/reading/dialog-native.js";

  const injectWidget = !(
    cleanMeasure &&
    (readingCase === "dialog-radix" || readingCase === "dialog-base")
  );

  const dialogImportBlock = [
    "import {",
    "  Dialog,",
    "  DialogContent,",
    "  DialogDescription,",
    "  DialogHeader,",
    "  DialogTitle,",
    '} from "@/components/ui/dialog.js";',
  ].join("\n");

  const dialogReplacementBlock = [
    "import {",
    "  Dialog,",
    "  DialogContent,",
    "  DialogDescription,",
    "  DialogHeader,",
    "  DialogTitle,",
    `} from "${dialogImport}";`,
  ].join("\n");

  let dialogHits = 0;
  let widgetHits = 0;

  return {
    name: "covel-reading-experiment",
    enforce: "pre",
    transform(code, id) {
      const cleanId = path.normalize(id.split("?", 1)[0] ?? id);

      if (cleanId === settingsDialogPath) {
        let next = replaceExactOnce(
          code,
          dialogImportBlock,
          dialogReplacementBlock,
          `SettingsDialog dialog import (${readingCase})`,
        );
        dialogHits += 1;
        if (injectWidget) {
          next = replaceExactOnce(
            next,
            'import { SettingWidget } from "./widgets/index.js";',
            'import { SettingWidget } from "@/experiments/reading/reading-setting-widget.js";',
            `SettingsDialog SettingWidget import (${readingCase})`,
          );
          widgetHits += 1;
        }
        return { code: next, map: null };
      }

      return null;
    },
    buildEnd(error) {
      if (error) return;
      if (dialogHits !== 1) {
        throw new Error(
          `[e2e-serve] expected 1 Dialog transform hit for ${readingCase}, got ${dialogHits}`,
        );
      }
      const expectedWidgetHits = injectWidget ? 1 : 0;
      if (widgetHits !== expectedWidgetHits) {
        throw new Error(
          `[e2e-serve] expected ${expectedWidgetHits} SettingWidget transform hits for ${readingCase} (clean=${cleanMeasure}), got ${widgetHits}`,
        );
      }
    },
  };
}

const { values } = parseArgs({
  options: {
    "build-only": { type: "boolean", default: false },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "5183" },
  },
});
process.env.NODE_ENV = "production";
const outDir = fileURLToPath(new URL("../../../dist/web-e2e", import.meta.url));

if (values["build-only"]) {
  const readingCase = process.env.VITE_READING_CASE ?? "";
  const cleanMeasure = process.env.VITE_READING_CLEAN_MEASURE === "1";
  if (!ALLOWED_READING_CASES.has(readingCase)) {
    throw new Error(
      `[e2e-serve] invalid VITE_READING_CASE=${JSON.stringify(readingCase)}`,
    );
  }
  await build({
    logLevel: "warn",
    plugins: readingCase
      ? [createReadingExperimentPlugin(readingCase, cleanMeasure)]
      : [],
    build: { outDir, emptyOutDir: true },
  });
  process.exit(0);
}

// Content-addressed output, rather than an existence check: edits invalidate
// the build, while smoke/acceptance/stress can serve the same fresh bundle.
const status = await new Promise((resolve, reject) => {
  const child = spawnCommand(
    "pnpm",
    ["exec", "turbo", "build:e2e", "--filter=@covel/web"],
    {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      stdio: "inherit",
    },
  );
  child.once("error", reject);
  child.once("exit", (code) => resolve(code ?? 1));
});
if (status !== 0) process.exit(status);
const server = await preview({
  build: { outDir },
  preview: { host: values.host, port: Number(values.port), strictPort: true },
});
server.printUrls();
