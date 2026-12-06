import { createMemoryHistory, createRouter } from "@tanstack/react-router";
import { expect, it, vi } from "vitest";
import { routeTree } from "../../route-tree.js";

vi.mock("../__root.js", async () => {
  const { createRootRoute } = await import("@tanstack/react-router");
  return { Route: createRootRoute() };
});
vi.mock("../session.js", () => ({ SessionPage: () => null }));
vi.mock("../debug.js", () => ({ DebugPage: () => null }));

it("redirects the app root to the world list without pushing a history entry", async () => {
  const history = createMemoryHistory({ initialEntries: ["/"] });
  const router = createRouter({ routeTree, history });
  await router.load();
  expect(history.location.pathname).toBe("/session");
  expect(history.length).toBe(1);
});

it.each([
  {
    url: "/session?sid=session-a&panel=images",
    routeId: "/session",
    search: { sid: "session-a", panel: "images" },
  },
  {
    url: "/session?sid=&panel=unknown",
    routeId: "/session",
    search: { sid: undefined, panel: undefined },
  },
  {
    url: "/debug?sid=session-a&view=plugins&pluginId=map",
    routeId: "/debug",
    search: { sid: "session-a", view: "plugins", pluginId: "map" },
  },
])("validates search parameters for $url", async ({ url, routeId, search }) => {
  const history = createMemoryHistory({ initialEntries: [url] });
  const router = createRouter({ routeTree, history });
  await router.load();
  expect(router.state.matches.at(-1)).toMatchObject({
    routeId,
    search,
    status: "success",
  });
});
