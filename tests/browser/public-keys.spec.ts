import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, type DemoServer } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function startPublicKeyFixture(t: TestContext) {
  const auths: (string | undefined)[] = [];
  const mock = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string; stream?: boolean }) : {};
    auths.push(req.headers.authorization);
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content: `Mock prose from ${parsed.model}.` }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({ id: "c0", object: "chat.completion", created: 1, model: parsed.model ?? "m", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }),
    );
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;

  const visitors = await createPublicVisitors({ allowedModels: [mockUrl], allowLoopback: true, random: () => 0.5 });
  const web = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(() => { web.closeAllConnections(); web.close(); });
  const port = (web.address() as AddressInfo).port;
  const server: DemoServer = { url: `http://127.0.0.1:${port}`, port, dir: "", gamesPath: "", modelsPath: "", packsDir: "", stop: async () => {} };
  return { server, mockUrl, auths };
}

test("public demo session key UI: test, apply, play turn, reload without leaking key, isolate Visitor B, and clear", async (t: TestContext) => {
  const { server, mockUrl, auths } = await startPublicKeyFixture(t);
  const secret = "browser-visitor-token-555555";

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
  await a.page.getByRole("button", { name: "Settings" }).click();
  const dialog = a.page.getByRole("dialog", { name: "Settings" });
  await dialog.getByText(/Held in server memory only/i).waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("button", { name: "Save" }).count(), 0);
  assert.equal(await dialog.getByRole("combobox", { name: "Address" }).inputValue(), mockUrl);

  await dialog.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await dialog.getByLabel("API key").fill(secret);
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await dialog.getByText("Connected", { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Use for session" }).click();
  await dialog.getByText(/Session model active/i).waitFor({ state: "visible" });
  assert.equal(await dialog.getByLabel("API key").inputValue(), "");
  await dialog.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  await assertNoOverflow(a.page, "public desktop session key settings");
  await dialog.getByRole("button", { name: "Close" }).click();

  // Start mist-harbour, complete setup, and play a turn served by Visitor A's key.
  await startDemoGame(a.page, { world: "A Letter for the Lighthouse" });
  await sendAnswer(a.page, "Listen at the quay");
  await a.page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  assert.ok(auths.includes(`Bearer ${secret}`));

  // Reload: key is never returned in DOM or browser storage, while session remains active and demo banner stays hidden.
  await a.page.goto(server.url);
  await a.page.locator("main.home").waitFor({ state: "visible" });
  assert.equal(await a.page.locator(".no-model-bar").isVisible(), false);
  const storedText = await a.page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  assert.equal(storedText.includes(secret), false, "API key must never be stored in localStorage/sessionStorage");
  await a.page.getByRole("button", { name: "Settings" }).click();
  await dialog.waitFor({ state: "visible" });
  assert.equal(await dialog.getByLabel("API key").inputValue(), "");
  assert.match((await dialog.getByLabel("API key").getAttribute("placeholder")) ?? "", /Key active in session/i);
  await dialog.getByRole("button", { name: "Close" }).click();

  // Active allowlisted subpath URL saved via API appears in dropdown with active-key hint and updates with blank key.
  const subpathUrl = `${mockUrl}/team`;
  const subStatus = await a.page.evaluate(async ({ url, key }) => {
    const r = await fetch("/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "openai-compatible", url, model: "demo-sub", apiKey: key }),
    });
    return r.status;
  }, { url: subpathUrl, key: secret });
  assert.equal(subStatus, 200);
  await a.page.reload();
  await a.page.locator("main.home").waitFor({ state: "visible" });
  assert.equal(await a.page.locator(".no-model-bar").isVisible(), false);
  await a.page.getByRole("button", { name: "Settings" }).click();
  await dialog.waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("combobox", { name: "Address" }).inputValue(), subpathUrl);
  assert.match((await dialog.getByLabel("API key").getAttribute("placeholder")) ?? "", /Key active in session/i);
  await dialog.getByRole("textbox", { name: "Model" }).fill("demo-sub-2");
  await dialog.getByRole("button", { name: "Use for session" }).click();
  await dialog.getByText(/Session model active/i).waitFor({ state: "visible" });

  // Separate Visitor B sees zero active key from Visitor A.
  const b = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
  await b.page.getByRole("button", { name: "Settings" }).click();
  const dialogB = b.page.getByRole("dialog", { name: "Settings" });
  await dialogB.getByText(/Held in server memory only/i).waitFor({ state: "visible" });
  assert.equal(await dialogB.getByRole("button", { name: "Clear key" }).isVisible(), false);

  // Visitor A clears session key cleanly and closing Settings restores the Home demo banner immediately.
  await dialog.getByRole("button", { name: "Clear key" }).click();
  await dialog.getByText(/Session key cleared/i).waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("button", { name: "Clear key" }).isVisible(), false);
  await dialog.getByRole("button", { name: "Close" }).click();
  await a.page.locator(".no-model-bar").waitFor({ state: "visible" });

  a.assertNoErrors();
  b.assertNoErrors();
});

test("phone width + zh-CN: public session model key panel works without overflow", async (t: TestContext) => {
  const { server } = await startPublicKeyFixture(t);
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await page.locator("nav.rail button", { hasText: "\u8bbe\u7f6e" }).click();
  const dialog = page.locator("dialog.settings-dialog[open]");
  await dialog.getByText(/\u4ec5\u6682\u5b58\u5728\u4f1a\u8bdd\u5185\u5b58\u4e2d/).waitFor({ state: "visible" });
  await dialog.getByRole("textbox", { name: "\u6a21\u578b" }).fill("demo-zh");
  await dialog.getByLabel("\u5bc6\u94a5").fill("zh-ephemeral-token-123456");
  await dialog.getByRole("button", { name: "\u7528\u4e8e\u5f53\u524d\u4f1a\u8bdd" }).click();
  await dialog.getByText(/\u4f1a\u8bdd\u6a21\u578b\u5df2\u542f\u7528/).waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN public session model key");
  await dialog.getByRole("button", { name: "\u6e05\u9664\u5bc6\u94a5" }).click();
  await dialog.getByText(/\u5df2\u6e05\u9664\u4f1a\u8bdd\u5bc6\u94a5/).waitFor({ state: "visible" });
  await dialog.locator(".drawer-head button").click();
  assertNoErrors();
});
