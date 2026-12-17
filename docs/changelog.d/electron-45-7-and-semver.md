### Security

- **Desktop upgrades to Electron 45.7.0 (Node 24.23.0, Chromium 156.0.8078.129) and patches transitive `semver` range-parsing ReDoS advisories.** Updates desktop runtime verification to Electron 45.7.0 / Node 24.23.0 within the seven-day release-age policy, and pins transitive `semver` resolutions to `5.7.3`, `6.3.2`, and `7.8.6` to address `GHSA-rfgr-cjwv-66j6` / `CVE-2026-137201` across desktop build dependencies. See [runtime and HTTP client updates](../en/internals/security.md#runtime-and-http-client-updates).
