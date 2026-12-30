# Covel MyGo WebView Shell (Exploration PoC)

Experimental desktop shell replacing Electron's Chromium process with OS-native WebViews
(`WKWebView` on macOS, `WebView2` on Windows, `WebKitGTK 6.0` on Linux) via
[`egoist/mygo`](https://github.com/egoist/mygo) (`CGO_ENABLED=0`), while keeping
Covel's existing TypeScript kernel, plugins, Vercel AI SDK v7, SQLite storage, and
React `web-ui/` untouched.

## Architecture

- **Window & OS integration (`main.go`)**: single-instance lock (bypassed when
  `--user-data-dir` isolates a profile), native menu bar (macOS Edit/View/Window/App
  roles, auto-hidden on Windows/Linux), window state persistence (`StateKey: "main"`),
  dark/light Studio splash screen (`splash.go`), external link guard (`OnWillNavigate`
  supporting `blob:` download URLs, `SetWindowOpenHandler` -> `mygo.Shell.OpenExternal`),
  explicit microphone-only `SetPermissionHandler`, and native Save dialogs via
  `OnWillDownload`.
- **Authenticated loopback proxy (`proxy.go`)**: binds a stable preferred loopback port
  (`127.0.0.1:43197`, falling back to `:0`) to preserve `localStorage` across launches
  and backend restarts. Exchanges a single-use FIFO-evicted 32-byte bootstrap token for
  an `HttpOnly; SameSite=Strict` session cookie, validates `Host`/`Origin`/`Sec-Fetch-Site`,
  blocks off-origin upstream `3xx` redirects, strips the desktop cookie before forwarding,
  injects `Authorization: Basic ...`, and uses `FlushInterval: -1` for zero-buffering SSE.
- **TypeScript server supervisor (`server.go`, `server_windows.go`)**: spawns
  `web/serve.ts --port 0` via Node 26 (fail-closed to `<resources>/runtime/node[.exe]` in
  packaged builds), drains stdout/stderr pipes to EOF before `cmd.Wait()`, attaches a
  Win32 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object on Windows, enforces
  `COVEL_EXIT_ON_STDIN_EOF=1` graceful shutdown, and runs `/healthz`, `/`, and `/start`
  readiness checks.
- **Desktop control loopback (`control.go`)**: serves `/status`, `/check`, `/channel`,
  `/apply` (`409`), `/restart` (`409` unless `ready`), and `/open-data-dir` with Bearer
  auth matching `web/build-info.ts`.

## Commands

Run from `desktop-mygo/` after building `web-ui/dist`:

```sh
go test -v -race ./...            # unit + apptest + live Covel server E2E
go run . --self-test              # headless live boot + proxy auth + /start check
go run .                          # launch desktop window (dev mode)
node scripts/build.ts             # cross-compile raw production binaries to $TMPDIR
```

## Known Cross-Platform Gaps Before Production Adoption

1. **macOS minimum version (`15.4`)**: keeping existing `web-ui/` (`Map.groupBy` in
   `ReleaseDialog.tsx` needs WebKit 17.4 / macOS 14.4), Node 26 (needs macOS 13.5+),
   and all 8 bundled `.ogg` Vorbis BGM tracks (WebKit 18.4 / macOS 15.4+) untouched
   sets the full-parity floor to **macOS 15.4** (updated in `mygo.json`). Supporting
   older macOS 13.5–15.3 would require polyfilling `Map.groupBy` and converting or
   decoding `.ogg` audio.
2. **Incremental runtime updates**: `desktop/src/runtime.ts` + `desktop/src/update.ts`
   layered `code`/`deps`/`worlds` tar.gz hot-updates are not ported to Go; `/check` and
   `/channel` work read-only with epoch fencing and point users to releases, while
   `/apply` and `/restart` return `409`.
3. **Full bundle assembly**: `scripts/build.ts` only benchmarks stripped production Go
   binaries in `$TMPDIR` (`mygo.production=1` disables dev mode, while `IsPackaged()`
   requires full `mygo build` package metadata). Real `.app`/`.dmg`/NSIS packaging also
   requires staging the per-platform Node 26 binary under
   `resources/<platform>/runtime/node[.exe]` (signed with `entitlements.node.mac.plist`)
   and `app-server` via `desktop/scripts/stage.ts`, followed by target-OS GUI smoke
   testing.
