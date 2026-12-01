### Security

- **Desktop upgrades to Electron 45.4.1 (Node 24.22.3, Chromium 156.0.8078.100), and source/Docker deployments move to Node 26.13.1 and Undici 8.13.1.** Picks up the latest Electron, Node, and Undici security and stability fixes within the seven-day release-age policy. See [runtime and HTTP client updates](../en/internals/security.md#runtime-and-http-client-updates).

### Changed

- **Workspace toolchain and eligible dependencies are refreshed within the seven-day release-age policy.** Aligns Node 26.13.1 and pnpm 12.23.0 across mise, `package.json`, CI, and Docker; upgrades the PostgreSQL client `postgres` to 4.1.1 (verified against live PostgreSQL 18 contract and integration suites); and updates Hono 4.13.21, `@hono/node-server` 2.1.11, Vitest 5.1.1 (including the tools scaffold), Playwright 1.65.1, `@json-render/*` 0.23.2, `i18next` 27.2.6, `react-i18next` 18.0.3, `lucide-react` 1.79.0, `react-resizable-panels` 4.24.1, `tailwind-merge` 3.7.1, `tailwind-lint` 0.17.2, Vue 3.5.46, Turbo 2.11.13, `oxlint` 1.95.0, `oxc-parser` 0.160.0, `fallow` 3.48.0, `@copilotkit/aimock` 1.48.1, and the scoped PostCSS override to 8.5.33.
