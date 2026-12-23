### Security

- **`http-cache-semantics` and the test copy of `parse5` move to patched releases.** `http-cache-semantics` 4.3.0 fixes how cached downloads match a wildcard `Vary` header (`GHSA-f27v-pv5m-c5g6`); only the desktop packaging tools use it, to download Electron. `parse5` 8.1.1 fixes a crash on malformed text (`GHSA-wp8c-jm64-5g84`); the app already used it, now the test tools do too. Neither affected copy is part of the app players install.
