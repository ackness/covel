import { createHash, timingSafeEqual } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { extname, join } from "node:path";
import { z } from "zod";
import { canonicalLanguage, fail, pick, shortId, toFailure, translate, type Game, type Json, type Kernel, type Step } from "#kernel";
import { describeWorld, loadWorld, saidIn } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";
import type { ScreenEvent, ShownStep, Start } from "./messages.ts";

/** The command line and the page say many of the same things, so they share their words. */
const texts = readTexts(join(import.meta.dirname, "../cli/texts"));
export const themesFolder = join(import.meta.dirname, "../themes");

const page = join(import.meta.dirname, "page");
const files: Record<string, string> = {
  "/": "index.html",
  "/page.js": "page.ts",
  "/style.css": "style.css",
  "/icon.png": "icon.png",
};
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};
const statuses: Record<string, number> = { invalid_input: 400, not_allowed: 403, not_found: 404, conflict: 409 };
const ASSET = /^[\w-]+(\.[\w-]+)*\.(css|webp|png|jpg|woff2|woff|ttf|otf)$/;

const themeSchema = z.object({ title: z.record(z.string(), z.string()) });
const newGame = z.object({ world: z.string(), language: z.string() });
const playerCall = z.object({ name: z.string(), input: z.json(), request: z.string().min(1), seen: z.int().optional() });

/**
 * A client like the command line: it only calls contracts and passes on what the game reports.
 * Everybody plays the same games: one password for all, or none and then only under this computer's own names.
 */
export function createWeb(options: { kernel: Kernel; hasModel: boolean; worlds: string; themes?: string; password?: string }) {
  const { kernel, password } = options;
  const themesRoot = options.themes ?? themesFolder;

  function admit({ headers }: IncomingMessage): boolean {
    // Without a password, another website could rename its own host to reach the games through this browser.
    if (!password) return ["localhost", "127.0.0.1"].includes((headers.host ?? "").replace(/:\d+$/, ""));
    const [, sent = ""] = /^Basic (.+)$/i.exec(headers.authorization ?? "") ?? [];
    const given = Buffer.from(sent, "base64").toString().replace(/^[^:]*:/, ""); // Any user name will do.
    const hash = (text: string) => createHash("sha256").update(text).digest();
    return timingSafeEqual(hash(given), hash(password));
  }

  const dirIds = async (root: string) =>
    (await readdir(root, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory() && /^[\w-]+$/.test(entry.name)) // It becomes part of game names and addresses.
      .map((entry) => entry.name)
      .sort();
  const subfolder = async (root: string, id: string, label: string) => {
    if (!(await dirIds(root)).includes(id)) throw fail("not_found", `No ${label} ${id}`);
    return join(root, id);
  };

  async function start(language: string): Promise<Start> {
    const ids = await dirIds(options.worlds);
    const worlds: Start["worlds"] = [];
    for (const id of ids)
      try {
        const { title, summary, cover, theme, style } = await describeWorld(join(options.worlds, id), language);
        worlds.push({ id, title, summary, cover: cover && `${id}/${cover}`, theme, style });
      } catch (error) {
        console.error(`World ${id} is left out`, error); // The others can still be played.
      }
    const themes: Start["themes"] = [];
    for (const id of await dirIds(themesRoot))
      try {
        const folder = join(themesRoot, id);
        await access(join(folder, "theme.css"));
        const { title } = themeSchema.parse(JSON.parse(await readFile(join(folder, "theme.json"), "utf8")));
        themes.push({ id, title: pick(title, language) ?? id });
      } catch (error) {
        console.error(`Theme ${id} is left out`, error);
      }
    return {
      texts: Object.fromEntries(Object.keys(texts.en!).map((key) => [key, translate(texts, language, key)!])),
      languages: Object.keys(texts),
      themes,
      worlds,
      // A game is named after its world, see shortId below.
      games: (await kernel.list()).map(({ game, time }) => ({ id: game, world: ids.find((id) => id === game.replace(/-[^-]+$/, "")) ?? null, time })),
      hasModel: options.hasModel,
    };
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!admit(request)) {
      response.writeHead(password ? 401 : 403, password ? { "www-authenticate": 'Basic realm="Covel", charset="UTF-8"' } : {}).end();
      return;
    }
    const url = URL.parse(request.url ?? "/", "http://localhost");
    if (!url) throw fail("invalid_input", "Bad address");
    const language = canonicalLanguage(url.searchParams.get("language") ?? "en");
    const file = files[url.pathname];
    if (request.method === "GET" && file) return sendFile(response, join(page, file));
    if (!["same-origin", "none", undefined].includes(request.headers["sec-fetch-site"] as string | undefined))
      throw fail("not_allowed", "Not from another website");

    const [area, id, action, ...rest] = url.pathname.split("/").slice(1);
    if (rest.length > 0) throw fail("not_found", "No such address");
    if (request.method === "GET") {
      if (area === "start" && id === undefined) return sendJson(response, await start(language));
      // Only pictures, styles and fonts, so a world or theme cannot serve a page or a script under this address.
      if (area === "themes" && id && action && ASSET.test(action))
        return sendFile(response, join(await subfolder(themesRoot, id, "theme"), action));
      if (area === "worlds" && id && action && ASSET.test(action))
        return sendFile(response, join(await subfolder(options.worlds, id, "world"), action));
    }
    if (request.method === "POST" && area === "games") {
      if (id === undefined) {
        const input = await body(request, newGame);
        const { start } = await loadWorld(await subfolder(options.worlds, input.world, "world"), input.language);
        const names = (await kernel.list()).map(({ game }) => game);
        const game = await kernel.create({ id: shortId(input.world, (id) => names.includes(id)), ...start });
        return sendJson(response, { id: game.id });
      }
      const game = await kernel.open(decode(id));
      if (action === "events") {
        await body(request, z.null());
        return follow(game, language, response);
      }
      if (action === "call") {
        const { name, input, request: requestId, seen } = await body(request, playerCall);
        return sendJson(response, await game.call(name, input as Json, requestId, seen));
      }
      if (action === "stop") {
        await body(request, z.null());
        game.stop();
        return sendJson(response, null);
      }
    }
    throw fail("not_found", "No such address");
  }

  return createServer((request, response) => {
    route(request, response).catch((error) => {
      const failure = toFailure(error);
      if (failure.code === "internal") console.error(error);
      if (response.headersSent) response.end();
      else sendJson(response, { ok: false, error: failure }, statuses[failure.code] ?? 500);
    });
  });
}

/**
 * Everything that happens in a game, until the reader leaves. A page that comes back gets the whole screen again.
 * It answers a POST because free Cloudflare tunnels hold back the answer to a GET until it is complete.
 */
function follow(game: Game, language: string, response: ServerResponse): void {
  if (response.destroyed) return; // The page left while the game was being opened.
  const send = (event: ScreenEvent) => response.write(`data: ${JSON.stringify(event)}\n\n`);
  const show = (step: Step): ShownStep => ({
    request: step.call.request,
    said: saidIn(step),
    shows: step.shows.map((shown) => ({
      block: game.render(shown, language),
      story: shown.block.type === "text" && typeof shown.block.text === "string",
    })),
  });
  const screen = (): ScreenEvent => ({ type: "screen", steps: game.steps().map(show) });

  let asked = false;
  /** Views wait in the queue of the game, so they come when everything before them is done, failed or not. */
  const sendViews = async () => {
    if (asked) return;
    asked = true;
    const views = await game.views().finally(() => (asked = false));
    const at = (place: string) =>
      views.filter((view) => view.place === place).map((view) => ({ plugin: view.plugin, block: game.render(view, language) }));
    send({ type: "views", panel: at("panel"), focus: at("focus"), ideas: at("ideas"), undo: game.canUndo(), seen: game.steps().at(-1)!.seq });
  };
  const refresh = () => void sendViews().catch((error) => send({ type: "failed", error: toFailure(error) }));

  const first = screen(); // If this fails, the page gets an error instead of an empty stream.
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  send(first);
  const leave = game.subscribe((event) => {
    if (event.type === "preview" || event.type === "failed") send(event);
    else if (event.type === "step" && event.parent === event.seq - 1) send({ type: "step", step: show(game.steps().at(-1)!) });
    else send(screen());
    refresh();
  });
  const alive = setInterval(() => response.write(":\n\n"), 25_000); // Proxies close silent connections.
  response.on("close", () => {
    leave();
    clearInterval(alive);
  });

  void game.resume().then((result) => {
    if (result && !result.ok) send({ type: "failed", error: result.error });
  });
  refresh();
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw fail("not_found", "Bad address");
  }
}

async function body<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  // Browsers ask before sending this type across sites, and nobody answers them.
  if (!request.headers["content-type"]?.startsWith("application/json")) throw fail("invalid_input", "Send JSON");
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) {
    text += chunk;
    if (text.length > 100_000) throw fail("invalid_input", "Too long");
  }
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw fail("invalid_input", "This request has the wrong shape");
  }
}

function sendJson(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
}

async function sendFile(response: ServerResponse, path: string): Promise<void> {
  const type = extname(path);
  const content = await readFile(path).catch(() => {
    throw fail("not_found", "No such file");
  });
  response
    .writeHead(200, {
      "content-type": mime[type] ?? "application/octet-stream",
      "cache-control": "no-cache",
      "content-security-policy": "default-src 'self'",
    })
    .end(type === ".ts" ? stripTypeScriptTypes(content.toString()) : content);
}
