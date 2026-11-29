import { serve } from "@hono/node-server";
import type { bootstrapApi } from "../../src/routes/api/bootstrap.js";
import { buildUiSpecsResponse } from "../../src/routes/misc-api/ui-specs.js";

type TestApi = Awaited<ReturnType<typeof bootstrapApi>>;

export function setBrowserFixtureEnv(userPluginsDir: string): () => void {
  const original = {
    NODE_ENV: process.env.NODE_ENV,
    COVEL_USER_PLUGINS_DIR: process.env.COVEL_USER_PLUGINS_DIR,
    COVEL_DESKTOP_REST_TOKEN: process.env.COVEL_DESKTOP_REST_TOKEN,
  };
  process.env.NODE_ENV = "test";
  process.env.COVEL_USER_PLUGINS_DIR = userPluginsDir;
  delete process.env.COVEL_DESKTOP_REST_TOKEN;
  return () => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export async function createBrowserFixtureSession(
  boot: TestApi,
  world: { id: string; name: string },
  plugins: string[],
  autoAdvanceLimit: number,
): Promise<string> {
  // The application mounts these boot routes outside bootstrapApi. The
  // scripted adapter has no configured presets.
  boot.app.get("/api/presets", (c) => c.json({ items: [] }));
  boot.app.get("/api/llm-config", (c) =>
    c.json({ configured: false, slots: {}, providers: [] }),
  );
  boot.app.get("/api/ui-specs", async (c) =>
    c.json(
      await buildUiSpecsResponse({
        registry: boot.registry,
        store: boot.store,
        sessionId: c.req.query("sessionId"),
      }),
    ),
  );
  const post = async (path: string, body: object) => {
    const response = await boot.app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, locale: "en-US" }),
    });
    if (!response.ok) throw new Error(await response.text());
    return response;
  };
  await post("/api/worlds", world);
  const response = await post("/api/sessions", {
    worldId: world.id,
    plugins,
    autoAdvanceLimit,
  });
  const { id } = (await response.json()) as { id: string };
  await boot.store.updateSession(id, { phase: "playing" });
  return id;
}

export async function serveBrowserFixture<
  T extends { app: TestApi["app"]; close(): Promise<void> },
>(fixture: T) {
  const server = serve({
    fetch: (request) => fixture.app.fetch(request),
    port: 0,
    hostname: "127.0.0.1",
  });
  try {
    if (!server.listening)
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test host address");
    return {
      ...fixture,
      get app() {
        return fixture.app;
      },
      baseUrl: `http://127.0.0.1:${address.port}`,
      async close() {
        await fixture.close();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      },
    };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}
