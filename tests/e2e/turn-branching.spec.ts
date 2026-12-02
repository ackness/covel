import { expect, test } from "@playwright/test";
import {
  startFakeLlmProvider,
  submitOutputReply,
} from "./helpers/fake-llm-provider.js";
import {
  ONBOARDING_VERSION,
  composerInput,
  seedBrowserSettings,
  useServerWorlds,
  waitForTurnIdle,
} from "./helpers/player.js";

const original = "I take the north passage.";
const continued = "I open the iron gate.";
const alternative = "I take the south passage.";
const continuedAlternative = "I cross the stone bridge.";
const stories = [
  "A cold wind blows from the north.",
  "The iron gate swings inward.",
  "Sunlight fills the southern passage.",
  "The bridge overlooks a deep ravine.",
];
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64");

test("rewrite a turn, switch between the two histories, rename and delete a route", async ({
  page,
}) => {
  const provider = await startFakeLlmProvider();
  provider.reply = (request) => {
    const input =
      request.messages.findLast((message) =>
        [original, continued, alternative, continuedAlternative].some((text) =>
          message.includes(text),
        ),
      ) ?? "";
    const index = input.includes(continuedAlternative)
      ? 3
      : input.includes(alternative)
        ? 2
        : input.includes(continued)
          ? 1
          : 0;
    return submitOutputReply({
      segments: [{ kind: "narration", text: stories[index] }],
      yield: "user",
    });
  };
  const worldId = `branching-e2e-${crypto.randomUUID()}`;
  let sessionId: string | undefined;
  let headers: Record<string, string> = {};
  try {
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": "en-US",
    });
    await useServerWorlds(page);
    await page.route("**/api/actions", (route) =>
      route.continue({
        headers: {
          ...route.request().headers(),
          "x-slot-config": encode({
            customPresets: [
              {
                id: "fake-route",
                provider: "fake",
                model: "fake-route",
                protocol: "openai-chat-v1",
                baseUrl: provider.baseUrl,
              },
            ],
            slotBindings: { story: { modelRef: "fake-route" } },
          }),
          "x-provider-keys": encode({ fake: "test-key" }),
        },
      }),
    );
    const world = await page.request.post("/api/worlds", {
      data: { id: worldId, name: "Two Passages", locale: "en-US" },
    });
    expect(world.ok(), await world.text()).toBeTruthy();
    const created = await page.request.post("/api/sessions", {
      data: {
        worldId,
        locale: "en-US",
        plugins: ["narrator"],
        excludedPlugins: [
          "char-creator",
          "pregame",
          "world-init",
          "world-time",
          "memory",
          "history-compaction",
        ],
      },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const session = (await created.json()) as {
      id: string;
      ownerToken?: string;
    };
    sessionId = session.id;
    if (session.ownerToken) headers = { "X-Session-Token": session.ownerToken };
    await page.goto(`/session?sid=${sessionId}`);
    for (const [index, input] of [original, continued].entries()) {
      await composerInput(page).fill(input);
      await composerInput(page).press("Enter");
      await expect(
        page.getByText(stories[index]!, { exact: true }),
      ).toBeVisible();
      await waitForTurnIdle(page);
    }
    const header = page.getByTestId("header-branch-pill");
    await expect(header).toHaveCount(0);
    await page
      .getByRole("button", { name: "Edit & branch from Turn 1", exact: true })
      .focus();
    await page.keyboard.press("Enter");
    const editor = page.getByRole("textbox", {
      name: "Edit & branch from Turn 1",
    });
    await expect(editor).toHaveValue(original);
    await editor.fill(alternative);
    await editor.press("Enter");
    await expect(page.getByText(stories[2]!, { exact: true })).toBeVisible();
    await expect(page.getByText(continued, { exact: true })).toHaveCount(0);
    await expect(page.getByText(stories[1]!, { exact: true })).toHaveCount(0);
    await waitForTurnIdle(page);
    await composerInput(page).fill(continuedAlternative);
    await composerInput(page).press("Enter");
    await expect(page.getByText(stories[3]!, { exact: true })).toBeVisible();
    await waitForTurnIdle(page);
    const switcher = page.getByTestId("turn-route-switcher");
    await expect(switcher).toContainText("2 / 2");
    await expect(header).toHaveText("Route 2/2");
    await page.getByRole("button", { name: "Stage", exact: true }).click();
    const stage = page.getByTestId("stage-hud");
    await stage
      .getByRole("button", { name: "Fullscreen stage", exact: true })
      .click();
    await expect(header).toHaveCount(0);
    await stage.getByRole("button", { name: "Route 2/2", exact: true }).click();
    await expect(
      page.getByRole("dialog", { name: "Story Routes" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await stage.getByRole("button", { name: "History", exact: true }).click();
    const history = page.getByRole("dialog", { name: "Conversation history" });
    await expect(history.getByTestId("turn-route-switcher")).toContainText(
      "2 / 2",
    );
    await page.keyboard.press("Escape");
    await stage
      .getByRole("button", { name: "Exit stage", exact: true })
      .click();

    await switcher
      .getByRole("button", { name: /Previous route at Turn 1/ })
      .click();
    await expect(page.getByText(stories[0]!, { exact: true })).toBeVisible();
    await expect(page.getByText(continued, { exact: true })).toBeVisible();
    await expect(page.getByText(stories[1]!, { exact: true })).toBeVisible();
    await expect(page.getByText(alternative, { exact: true })).toHaveCount(0);
    await expect(page.getByText(stories[3]!, { exact: true })).toHaveCount(0);
    await switcher
      .getByRole("button", { name: /Next route at Turn 1/ })
      .click();
    await expect(page.getByText(stories[2]!, { exact: true })).toBeVisible();
    await expect(page.getByText(stories[3]!, { exact: true })).toBeVisible();
    await expect(page.getByText(continued, { exact: true })).toHaveCount(0);
    await header.click();
    const drawer = page.getByRole("dialog", { name: "Story Routes" });
    await expect(drawer).toBeVisible();
    await drawer
      .getByRole("button", { name: /Rename Turn 1 · Route 2\/2/ })
      .click();
    await drawer
      .getByRole("textbox", { name: /Rename Turn 1 · Route 2\/2/ })
      .fill("Sunlit Passage");
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(drawer.getByText("Sunlit Passage")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(header).toHaveText("Sunlit Passage");
    await header.click();
    const deleteRoute = drawer.getByRole("button", {
      name: /Delete Turn 1 · Route 2\/2 · Sunlit Passage/,
    });
    const confirmation = page.getByRole("dialog", {
      name: "Delete this route?",
    });
    await deleteRoute.click();
    await expect(confirmation).toContainText(
      "This permanently deletes 2 turns across 1 route.",
    );
    await confirmation
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(confirmation).toHaveCount(0);
    await expect(drawer.getByText("Sunlit Passage")).toBeVisible();
    await deleteRoute.click();
    const request = page.waitForRequest(
      (req) =>
        req.method() === "DELETE" && req.url().includes("/branches/nodes/"),
    );
    await confirmation
      .getByRole("button", { name: "Delete route", exact: true })
      .click();
    const deletion = await request;
    expect(deletion.postDataJSON()).toEqual({
      cascade: true,
      expectedDeletedNodeIds: [deletion.url().split("/").at(-1), expect.any(String)],
    });
    await expect(drawer.getByText("Sunlit Passage")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByText(stories[1]!, { exact: true })).toBeVisible();
    await expect(page.getByText(alternative, { exact: true })).toHaveCount(0);
    await expect(page.getByText(stories[3]!, { exact: true })).toHaveCount(0);
    await expect(header).toHaveCount(0);
  } finally {
    if (sessionId)
      await page.request.delete(`/api/sessions/${sessionId}`, { headers });
    await page.request.delete(`/api/worlds/${worldId}`);
    await provider.close();
  }
});
