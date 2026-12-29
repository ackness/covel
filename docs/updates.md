# Release notes and update sources

Open **Settings → General → Version & updates → Release notes** to read the installed release offline or review a pending update. Closing the reminder remembers that version in this browser. Desktop also remembers the last dismissal in the data directory across changes of loopback port. Other modal windows delay automatic reminders. Public mode disables this feature.

## Preparing a release

Prepend a record to [web/covel-changelog.json](../web/covel-changelog.json). Keep previous records for players who skip versions. The top-level object contains `schema: 1` and a nonempty `releases` array. The following example shows one release.

```json
{
  "version": "0.2.0",
  "date": "2026-12-27",
  "items": [{
    "category": "features",
    "area": {"en": "Studio", "zh": "创作工坊"},
    "summary": {"en": "Preview changes", "zh": "预览修改"},
    "details": [{"en": "themes", "zh": "主题"}, {"en": "worlds", "zh": "世界"}],
    "pr": 42
  }]
}
```

- Use a unique semantic version without a leading `v` or build metadata. The ISO calendar date is optional. Include at least one item.
- Choose `features`, `improvements`, `performance`, `fixes` or `other`. Write a short standalone summary. Optional fields are the module name `area`, the capability list `details` shown in parentheses, and a positive integer `pr`.
- Each summary, area and detail requires nonempty English text under `en`. Supply `zh`, `ja` and `ru` when available. Missing translations fall back individually to English. All content is plain text.
- The desktop runtime packer validates the schema, checks the first version against the runtime, and writes compact `covel-changelog.json` (maximum 256 KiB). The manual release workflow (`.github/workflows/release.yml`, triggered via `workflow_dispatch` with optional `site_base` and `publish_release` inputs) runs a fast `preflight` job (version alignment, changelog validation, high+ lockfile audit, and formal tag/immutability/key checks) before building. Dry-run rehearsals (`publish_release: false`) package unsigned runtime bundles without reading `COVEL_UPDATE_PRIVATE_KEY`. Setting `publish_release: true` requires an existing annotated `v*` semantic-version tag on `origin/main` with no existing published or draft release, requires both `COVEL_UPDATE_PRIVATE_KEY` and `COVEL_UPDATE_PUBLIC_KEY`, signs and verifies `covel-runtime-manifest.json.sig` in an isolated signing step (see [Desktop update signing keys](deployment.md#desktop-update-signing-keys)), verifies every manifest layer's size/hash and `SHA256SUMS.txt`, attests build provenance, creates a draft GitHub Release, verifies all remote asset SHA-256 digests before publishing it once, and marks prerelease tags containing `-` (such as `v0.1.0-rc1`) as prereleases. For a custom CDN, copy `covel-changelog.json` and `covel-runtime-manifest.json.sig` beside the runtime manifest under the same HTTPS base URL.

## Reading notes

Private clients request `GET /update?notes&language=ja` on demand. The server uses the active desktop or standalone channel. GitHub uses the repository's `releases/latest/download/covel-changelog.json`. A missing asset (HTTP 404) triggers one request to `/repos/{owner}/{repo}/releases?per_page=40`. For manual releases use this English Markdown convention with a semantic version tag, category headings, optional module headings, single-line bullets and optional trailing PR numbers.

```md
## fixes
### Desktop
- Restore the previous window size (#42)
```

Drafts and prereleases are skipped in this fallback (and GitHub's `releases/latest` endpoint serves only non-prerelease releases, so prerelease builds such as `0.1.0-rc1` rely on the bundled `web/covel-changelog.json` or a custom HTTPS CDN/R2 channel). Custom channels read only `<base>/covel-changelog.json` and allow only same-origin redirects. Each fetch is limited to 256 KiB, five redirects and eight seconds. Large GitHub lists may exceed this limit. No remote notes are cached. Channel changes discard outstanding results.

The dialog counts matching releases after the installed version through the target inclusive, then groups the newest 40 by category and module. An empty or failed response leaves update controls available. Release text never controls downloads or installation. Runtime signature and integrity checks remain independent.
