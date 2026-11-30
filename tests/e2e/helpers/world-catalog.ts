import type { BrowserContext, Page } from "@playwright/test";

interface CatalogFixture {
  id: string;
  name: string;
  description: string;
  createdAt: string;
}

export async function mockCatalog(
  target: Page | BrowserContext,
  getCatalog: () => readonly CatalogFixture[],
) {
  await target.route("**/api/worlds", (route) =>
    route.fulfill({ json: { items: getCatalog() } }),
  );
  await target.route("**/api/worlds/*", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const world = getCatalog().find(({ id }) => pathname.endsWith(`/${id}`));
    return world
      ? route.fulfill({ json: world })
      : route.fulfill({ status: 404, json: { error: "World not found" } });
  });
}
