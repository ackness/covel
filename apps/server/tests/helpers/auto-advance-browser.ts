import {
  createBrowserFixtureSession,
  serveBrowserFixture,
  setBrowserFixtureEnv,
} from "./browser-fixture.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryStore } from "@covel/store/memory";
import { bootstrapApi } from "../../src/routes/api/bootstrap.js";
import { closeTestApi } from "./close-api.js";
import { submittedOutput } from "./output-submission.js";

/** The browser fixture's API, also exercised without sockets by its boot regression. */
export async function createAdvancementBrowserFixture() {
  const root = await mkdtemp(join(tmpdir(), "covel-advance-browser-"));
  const builtin = join(root, "plugins"),
    user = join(root, "user");
  await mkdir(join(builtin, "story-probe"), { recursive: true });
  await mkdir(user);
  await writeFile(
    join(builtin, "story-probe", "PLUGIN.md"),
    `---
id: story-probe
description: Scripted advancement story
runtime:
  schedule: { stage: narrative }
  io:
    visibility: story
---
Tell a short story.
`,
  );
  const restoreEnv = setBrowserFixtureEnv(user);
  const store = createMemoryStore();
  let calls = 0;
  let holdAt: number | undefined;
  let gate = Promise.withResolvers<void>();
  const boot = await bootstrapApi({
    store,
    storeBackend: "memory",
    pluginsDir: builtin,
    pluginsDirs: [builtin, user],
    llmAdapter: {
      generate: async (request) => {
        const index = ++calls;
        if (index === holdAt)
          await Promise.race([
            gate.promise,
            new Promise<void>((_, reject) => {
              const abort = () =>
                reject(new DOMException("Stopped", "AbortError"));
              if (request.signal?.aborted) abort();
              else
                request.signal?.addEventListener("abort", abort, {
                  once: true,
                });
            }),
          ]);
        return submittedOutput(
          {
            segments: [{ kind: "narration", text: `Saved scene ${index}.` }],
            yield: "continue",
          },
          { inputTokens: 1, outputTokens: 1 },
        );
      },
    },
  });
  const sessionId = await createBrowserFixtureSession(
    boot,
    { id: "advance-world", name: "Advancement world" },
    ["story-probe"],
    2,
  );
  return {
    app: boot.app,
    sessionId,
    store,
    calls: () => calls,
    holdNextAuto() {
      holdAt = calls + 2;
      gate = Promise.withResolvers<void>();
    },
    release() {
      gate.resolve();
    },
    async close() {
      gate.resolve();
      await closeTestApi(boot);
      await store.close();
      await rm(root, { recursive: true, force: true });
      restoreEnv();
    },
  };
}

/** An isolated HTTP host for the real browser's session and streaming requests. */
export async function startAdvancementBrowserHost() {
  return serveBrowserFixture(await createAdvancementBrowserFixture());
}
