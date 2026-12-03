### Security

- **Desktop packaging moves to patched `tar` 8.0.5.** Overrides `tar` to 8.0.5 (via an exact `minimumReleaseAgeExclude` entry) for `app-builder-lib` and `node-gyp@12.4.0` to remediate the `UnpackSync` sync-stream hang advisory (`GHSA-25mm-r35j-6hgm` / `CVE-2026-140252`) and includes a pinned `node-gyp@12.4.0` patch adapting its streamed header-tarball download to `tar` 8's `input` API.
