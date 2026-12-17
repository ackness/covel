import { expect, test, type Page } from "@playwright/test";
import {
  ONBOARDING_VERSION,
  seedBrowserSettings,
  openAppSettings,
} from "./helpers/player.js";

test.use({ viewport: { width: 1280, height: 900 } });

async function openProviderSettings(
  page: Page,
  entries: Record<string, unknown> = {},
) {
  await seedBrowserSettings(page, {
    "ui.onboardedVersion": ONBOARDING_VERSION,
    "ui.locale": "en-US",
    ...entries,
  });
  await page.goto("/session");
  await openAppSettings(page);
  const dialog = page.getByRole("dialog");
  const mobileNav = dialog.getByRole("combobox", {
    name: "Settings",
    exact: true,
  });
  if (await mobileNav.isVisible()) {
    await mobileNav.selectOption({ label: "Providers & keys" });
  } else {
    await dialog
      .getByRole("button", { name: "Providers & keys", exact: true })
      .click();
  }
  return dialog;
}

async function savedEntries(page: Page) {
  return page.evaluate(
    () => JSON.parse(localStorage.getItem("covel:settings")!).entries,
  );
}

test("expanded probe errors fit under the model row at 1280px and 390px", async ({
  page,
}) => {
  const modelId = "test-responses-model";
  const error = `Connect Timeout Error (${"upstream-host.example/".repeat(12)})`;
  await page.route("**/api/ai/ping", (route) =>
    route.fulfill({
      json: { ok: false, latencyMs: 10_000, errorKind: "timeout", error },
    }),
  );
  const settings = await openProviderSettings(page, {
    "llm.providers": [
      {
        id: "probe-fixture",
        name: "Probe fixture",
        baseUrl: "https://example.invalid/v1",
        protocol: "openai-responses-v1",
        models: [{ ref: "probe-model", modelId }],
      },
    ],
  });
  await settings
    .getByRole("button", { name: /probe-fixture.*1 model/i })
    .click();
  await settings.getByRole("tab", { name: /^Models\b/ }).click();
  const row = settings.getByRole("group", { name: modelId, exact: true });
  const model = row.getByText(modelId, { exact: true });
  const testButton = row.getByRole("button", { name: "Test", exact: true });

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const before = (await model.boundingBox())!;
    if (width === 1280) {
      await testButton.click();
    }
    const showDetails = row.getByRole("button", { name: "Show details" });
    await expect(showDetails).toBeVisible();
    const detailsId = await showDetails.getAttribute("aria-controls");
    expect(detailsId).toBeTruthy();
    await showDetails.click();

    const details = row.locator(`[id=${JSON.stringify(detailsId)}]`);
    await expect(details).toContainText(error);
    const after = (await model.boundingBox())!;
    const button = (await testButton.boundingBox())!;
    const panel = (await details.boundingBox())!;
    const bounds = (await row.boundingBox())!;
    expect(after.width).toBeGreaterThanOrEqual(before.width);
    expect(after.height).toBe(before.height);
    expect(panel.y).toBeGreaterThanOrEqual(button.y + button.height);
    expect(panel.width).toBeGreaterThan(bounds.width * 0.75);
    expect(panel.x + panel.width).toBeLessThanOrEqual(bounds.x + bounds.width);

    if (width === 1280) {
      await row.getByRole("button", { name: "Hide details" }).click();
      await expect(details).toBeHidden();
    }
  }
});

test("hosted local provider setup shows provider-specific instructions and the browser origin", async ({
  page,
}) => {
  await page.route("**/api/health", async (route) => {
    const response = await route.fetch();
    const health = await response.json();
    await route.fulfill({
      json: {
        ...health,
        deployment: { form: "hosted", modelRelay: true },
        storage: { data: { frontendMode: "local", backend: "memory" } },
      },
    });
  });
  const settings = await openProviderSettings(page);
  await settings
    .getByRole("button", { name: "Add provider", exact: true })
    .click();
  const create = page.getByRole("dialog", {
    name: "Add provider",
    exact: true,
  });
  const provider = create.getByRole("combobox", {
    name: "Provider",
    exact: true,
  });
  const summary = create.getByText("Local connection setup", { exact: true });
  const guide = create.locator("details").filter({
    has: page.getByText("Local connection setup", { exact: true }),
  });
  const origin = new URL(page.url()).origin;
  for (const [id, hint] of [
    ["magpie", "Settings → Network & sharing → Web"],
    ["ollama", `OLLAMA_ORIGINS=${origin}`],
    ["lmstudio", "Enable CORS in the LM Studio local server settings"],
    ["llamacpp", "allow the website origin below"],
  ] as const) {
    await provider.selectOption(id);
    if (!(await guide.locator("code").isVisible())) await summary.click();
    await expect(guide).toContainText(hint);
    await expect(guide.locator("code")).toHaveText(origin);
    await expect(
      guide.getByRole("button", { name: "Copy website origin" }),
    ).toBeEnabled();
  }
  await provider.selectOption("google");
  await expect(guide).toBeHidden();
});

test("TypeSafe and Google Gemini native models retain their protocols and bindings across reload", async ({
  page,
}) => {
  await page.route("**/api/presets", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/llm-config", (route) =>
    route.fulfill({ json: { configured: false, providers: [], slots: {} } }),
  );
  const settings = await openProviderSettings(page);

  // 1) Add TypeSafe evaluation provider first so empty-store story binding stays unset.
  await settings
    .getByRole("button", { name: "Add provider", exact: true })
    .first()
    .click();
  let create = page.getByRole("dialog", {
    name: "Add provider",
    exact: true,
  });
  await create.getByPlaceholder("Provider ID, e.g. openai").fill("typesafe");
  await create
    .getByRole("combobox", { name: "API protocol", exact: true })
    .selectOption("evaluation");
  await expect(
    create.getByRole("combobox", { name: "Evaluation API", exact: true }),
  ).toHaveValue("typesafe-systemone-v1");
  await create
    .getByRole("textbox", { name: /^Model IDs(?:\s|$)/ })
    .fill("jev-latest");
  await create
    .getByRole("button", { name: "Add provider", exact: true })
    .click();
  await expect(create).toHaveCount(0);
  const typesafeProfile = (await savedEntries(page))["llm.providers"].find(
    (item: { id: string }) => item.id === "typesafe",
  );
  expect(typesafeProfile).toMatchObject({
    baseUrl: "https://api.typesafe.ai/v1",
    protocol: "typesafe-systemone-v1",
    models: [{ modelId: "jev-latest" }],
  });
  expect((await savedEntries(page))["llm.slotConfig"]?.story).toBeUndefined();

  // 2) Add Google Gemini native provider and verify story text binding.
  await settings
    .getByRole("button", { name: "Add provider", exact: true })
    .first()
    .click();
  create = page.getByRole("dialog", {
    name: "Add provider",
    exact: true,
  });
  await create.getByPlaceholder("Provider ID, e.g. openai").fill("google");
  await create
    .getByRole("combobox", { name: "API protocol", exact: true })
    .selectOption("google-generative-ai-v1");
  await create
    .getByRole("textbox", { name: /^Model IDs(?:\s|$)/ })
    .fill("gemini-3.1-pro-preview");
  await create
    .getByRole("button", { name: "Add provider", exact: true })
    .click();
  await expect(create).toHaveCount(0);
  const entries = await savedEntries(page);
  const googleProfile = entries["llm.providers"].find(
    (item: { id: string }) => item.id === "google",
  );
  expect(googleProfile).toMatchObject({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    protocol: "google-generative-ai-v1",
    models: [{ modelId: "gemini-3.1-pro-preview" }],
  });
  expect(entries["llm.slotConfig"].story.modelRef).toBe(
    googleProfile.models[0].ref,
  );

  await page.reload();
  const reloadedProviders = (await savedEntries(page))["llm.providers"];
  expect(
    reloadedProviders.find((item: { id: string }) => item.id === "typesafe"),
  ).toEqual(typesafeProfile);
  expect(
    reloadedProviders.find((item: { id: string }) => item.id === "google"),
  ).toEqual(googleProfile);
});

test("failed provider creation keeps its draft and deleting its last model retains the connection", async ({
  page,
}) => {
  const settings = await openProviderSettings(page);
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    let fail = true;
    Storage.prototype.setItem = function (key, value) {
      if (key === "covel:settings" && fail) {
        const entries = JSON.parse(value).entries;
        if (
          entries["llm.providers"]?.some(
            (profile: { id: string }) => profile.id === "lifecycle-fixture",
          )
        ) {
          fail = false;
          throw new DOMException(
            "Synthetic test failure",
            "QuotaExceededError",
          );
        }
      }
      return setItem.call(this, key, value);
    };
  });
  await settings
    .getByRole("button", { name: "Add provider", exact: true })
    .first()
    .click();
  const create = page.getByRole("dialog", {
    name: "Add provider",
    exact: true,
  });
  await create
    .getByPlaceholder("Provider ID, e.g. openai")
    .fill("lifecycle-fixture");
  await create
    .getByRole("textbox", { name: /^Model IDs(?:\s|$)/ })
    .fill("synthetic-model");
  await create
    .getByRole("button", { name: "Add provider", exact: true })
    .click();
  await expect(create.getByRole("alert")).toHaveText("Could not save setting");
  await expect(
    create.getByRole("textbox", { name: /^Model IDs(?:\s|$)/ }),
  ).toHaveValue("synthetic-model");
  expect((await savedEntries(page))["llm.providers"]).toBeUndefined();
  await create
    .getByRole("button", { name: "Add provider", exact: true })
    .click();
  await expect(create).toHaveCount(0);
  await settings.getByRole("tab", { name: /^Models\b/ }).click();
  await settings
    .getByRole("group", { name: "synthetic-model", exact: true })
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Delete model configuration?" })
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await expect
    .poll(async () => (await savedEntries(page))["llm.providers"]?.[0]?.models)
    .toEqual([]);
  await expect(
    settings.getByRole("button", { name: /lifecycle-fixture.*0 models/ }),
  ).toBeVisible();
  await page.reload();
  expect((await savedEntries(page))["llm.providers"][0].id).toBe(
    "lifecycle-fixture",
  );
});

test("an import finishing after a connection edit reports a conflict and preserves that edit", async ({
  page,
}) => {
  const settings = await openProviderSettings(page);
  const profile = {
    id: "import-fixture",
    name: "Import fixture",
    baseUrl: "https://original.example/v1",
    models: [{ ref: "import-model", modelId: "synthetic-model" }],
  };
  const file = (name: string) => ({
    name,
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 2, providers: [profile] })),
  });
  await settings
    .getByLabel("Import", { exact: true })
    .setInputFiles(file("current.json"));
  await expect
    .poll(async () => (await savedEntries(page))["llm.providers"])
    .toEqual([profile]);
  await settings
    .getByRole("button", { name: /import-fixture.*1 model\b/ })
    .click();
  await page.evaluate(() => {
    const read = File.prototype.text;
    const control = window as unknown as { releaseProviderImport?: () => void };
    File.prototype.text = async function () {
      const content = await read.call(this);
      if (this.name === "delayed.json") {
        await new Promise<void>((resolve) => {
          control.releaseProviderImport = resolve;
        });
      }
      return content;
    };
  });
  await settings
    .getByLabel("Import", { exact: true })
    .setInputFiles(file("delayed.json"));
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          typeof (window as unknown as { releaseProviderImport?: () => void })
            .releaseProviderImport,
      ),
    )
    .toBe("function");
  await settings
    .getByRole("textbox", { name: "API endpoint", exact: true })
    .fill("https://edited.example/v1");
  await settings
    .getByRole("textbox", { name: "API endpoint", exact: true })
    .press("Tab");
  await expect
    .poll(async () => (await savedEntries(page))["llm.providers"][0].baseUrl)
    .toBe("https://edited.example/v1");
  await page.evaluate(() =>
    (
      window as unknown as { releaseProviderImport: () => void }
    ).releaseProviderImport(),
  );
  await expect(settings.getByRole("alert")).toContainText(
    "Model settings changed while reading the file",
  );
  expect((await savedEntries(page))["llm.providers"][0].baseUrl).toBe(
    "https://edited.example/v1",
  );
});

test("openrouter, vercel, and evaluation-proxy share connections between chat and evaluation models", async ({
  page,
}) => {
  const settings = await openProviderSettings(page);
  // Exercise the same request overlay consumed by server-side ping routing.
  await page.route("**/api/ai/ping", (route) =>
    route.fulfill({ json: { ok: true, latencyMs: 1 } }),
  );
  for (const { provider, model, protocol, baseUrl } of [
    {
      provider: "openrouter",
      model: "typesafe/jev-1.13",
      protocol: "openrouter-decisions-v1",
      baseUrl: "https://openrouter.ai/api/v1",
    },
    {
      provider: "vercel",
      model: "typesafe-ai/jev",
      protocol: "vercel-evaluation-v4",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
    },
    {
      provider: "evaluation-proxy",
      model: "custom-judge",
      protocol: "vercel-evaluation-v4",
      baseUrl: "https://proxy.example/gateway/v1",
    },
  ]) {
    await settings
      .getByRole("button", { name: "Add provider", exact: true })
      .first()
      .click();
    const create = page.getByRole("dialog", {
      name: "Add provider",
      exact: true,
    });
    await create.getByPlaceholder("Provider ID, e.g. openai").fill(provider);
    await create.getByPlaceholder(/^Base URL \(optional/).fill(baseUrl);
    await create
      .getByRole("textbox", { name: /^Model IDs(?:\s|$)/ })
      .fill("synthetic-chat");
    await create
      .getByRole("button", { name: "Add provider", exact: true })
      .click();
    await expect(create).toHaveCount(0);
    await settings.getByRole("tab", { name: /^Models\b/ }).click();
    await settings
      .getByRole("button", { name: "Add model", exact: true })
      .click();
    const add = page.getByRole("dialog", { name: "Add model", exact: true });
    await add.getByRole("textbox", { name: /^Model IDs(?:\s|$)/ }).fill(model);
    await add
      .getByRole("combobox", { name: "API protocol", exact: true })
      .selectOption("evaluation");
    if (provider === "evaluation-proxy") {
      await add
        .getByRole("combobox", { name: "Evaluation API", exact: true })
        .selectOption(protocol);
    }
    await expect(
      add.getByRole("combobox", { name: "Evaluation API", exact: true }),
    ).toHaveValue(protocol);
    await add.getByRole("button", { name: "Add 1 model", exact: true }).click();
    await expect(add).toHaveCount(0);
    const profiles = (await savedEntries(page))["llm.providers"];
    const profile = profiles.find(
      (item: { id: string }) => item.id === provider,
    );
    expect(profile).toMatchObject({
      baseUrl,
      protocol: "openai-chat-v1",
      models: [{ modelId: "synthetic-chat" }, { modelId: model, protocol }],
    });
    const row = settings.getByRole("group", { name: model, exact: true });
    await row.getByText("Model settings", { exact: true }).click();
    await expect(
      row.getByRole("combobox", { name: "API protocol", exact: true }),
    ).toHaveValue("evaluation");
    await expect(
      row.getByRole("combobox", { name: "Evaluation API", exact: true }),
    ).toHaveValue(protocol);
    const request = page.waitForRequest("**/api/ai/ping");
    await row.getByRole("button", { name: /Test/ }).click();
    const overlay = JSON.parse(
      Buffer.from(
        (await request).headers()["x-slot-config"]!,
        "base64",
      ).toString("utf8"),
    );
    expect(overlay.customPresets).toContainEqual(
      expect.objectContaining({
        provider,
        baseUrl,
        model,
        protocol,
      }),
    );
  }
  const allProfiles = (await savedEntries(page))["llm.providers"];
  await page.reload();
  expect((await savedEntries(page))["llm.providers"]).toEqual(allProfiles);
});
