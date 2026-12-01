### Security

- **Dev scripts and desktop packaging move to patched `cross-spawn` and `glob` releases.** Upgrades `cross-spawn` to 7.1.2 (via an exact `minimumReleaseAgeExclude` entry) across root dev scripts and electron-builder transitive consumers to patch Windows batch-file command injection (`GHSA-ghv9-86vm-4v8m`, `GHSA-w3gc-668g-rf8f`), backslash argument injection (`GHSA-m6qr-m48x-3xhh`), and the 7.1.0 `%~dp0` regression, while updating `@electron/asar`'s `glob` override to 14.0.6 (`GHSA-qxr8-q827-836c`) with `minimatch` 11.0.9 within the seven-day release-age policy.
