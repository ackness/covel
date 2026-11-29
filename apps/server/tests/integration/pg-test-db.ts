import { createIsolatedPgDatabase as createDatabase } from "@covel/store/testing";

export type { IsolatedPgDatabase } from "@covel/store/testing";

export function createIsolatedPgDatabase(baseUrl: string, prefix: string) {
  return createDatabase(baseUrl, prefix, {
    connectTimeout: 3,
    creationError: (name) =>
      `[server-pg-test] could not create isolated database "${name}"; refusing to use the shared database`,
  });
}
