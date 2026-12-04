### Security

- **The documentation site's Mermaid diagrams now use DOMPurify 3.5.0.** Overrides `dompurify@<3.5.0` to `3.5.0` within the seven-day release-age policy, resolving the template-sanitization advisories GHSA-qm7q-q8h9-jg8q and GHSA-hrxw-jjj6-2g2j.

### Changed

- **Eligible workspace dependencies are refreshed and a `pnpm deps:audit` script is added.** Updates Hono 4.13.23, `i18next` 27.2.9, `lucide-react` 1.81.0, `react-resizable-panels` 4.24.3, Vite 8.4.0, Vitest and `@vitest/coverage-v8` 5.1.2 (including the tools scaffold), `@electron/asar` 4.3.4, `fallow` 3.49.0, `@types/node` 26.6.11, and `@types/react` 19.3.3 within the seven-day release-age policy; `pnpm deps:audit` runs `pnpm audit` on demand across runtime and dev dependencies without adding network access to `pnpm check` (see [commands](../en/internals/commands.md#individual-checks)).
