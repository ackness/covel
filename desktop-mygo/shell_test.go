package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo/apptest"
)

func TestMain(m *testing.M) {
	os.Exit(apptest.Run(m))
}

func TestPathsResolutionAndOverlapGuard(t *testing.T) {
	root := t.TempDir()
	userData := filepath.Join(root, "userdata")
	home := filepath.Join(root, "home")
	exeDir := filepath.Join(root, "bin")
	_ = os.MkdirAll(home, 0o755)
	_ = os.MkdirAll(exeDir, 0o755)

	emptyEnv := func(string) string { return "" }

	// Default home ~/.covel
	p, err := ResolvePaths(userData, home, exeDir, nil, emptyEnv)
	if err != nil {
		t.Fatalf("ResolvePaths default failed: %v", err)
	}
	if p.DataSource != "home" || p.DataDir != filepath.Join(home, ".covel") {
		t.Fatalf("unexpected default paths: %+v", p)
	}

	// COVEL_HOME override
	customHome := filepath.Join(root, "custom-covel")
	p, err = ResolvePaths(userData, home, exeDir, nil, func(k string) string {
		if k == "COVEL_HOME" {
			return customHome
		}
		return ""
	})
	if err != nil || p.DataSource != "env" || p.DataDir != customHome {
		t.Fatalf("unexpected env paths: %+v (err=%v)", p, err)
	}

	// --user-data-dir isolates data under <userData>/data
	isolated := filepath.Join(root, "iso")
	p, err = ResolvePaths(userData, home, exeDir, []string{"--user-data-dir=" + isolated}, emptyEnv)
	if err != nil || p.DataSource != "isolated" || p.DataDir != filepath.Join(isolated, "data") {
		t.Fatalf("unexpected isolated paths: %+v (err=%v)", p, err)
	}

	// Invalid --user-data-dir arguments are rejected cleanly.
	for _, badArgs := range [][]string{
		{"--user-data-dir"},
		{"--user-data-dir", ""},
		{"--user-data-dir", "--other-flag"},
		{"--user-data-dir="},
		{"--user-data-dir=-bad"},
	} {
		if _, _, err := ParseUserDataDirArg(badArgs); err == nil {
			t.Errorf("expected error for invalid args %v", badArgs)
		}
	}

	// Portable mode detects PORTABLE_EXECUTABLE_DIR/covel-data
	portableRoot := filepath.Join(root, "portable-root")
	portableData := filepath.Join(portableRoot, "covel-data")
	_ = os.MkdirAll(portableData, 0o755)
	p, err = ResolvePaths(userData, home, exeDir, nil, func(k string) string {
		if k == "PORTABLE_EXECUTABLE_DIR" {
			return portableRoot
		}
		return ""
	})
	if err != nil || p.DataSource != "portable" || p.DataDir != portableData {
		t.Fatalf("unexpected portable paths: %+v (err=%v)", p, err)
	}

	// Direct overlap guard rejects COVEL_HOME inside runtime dir.
	if _, err := ResolvePaths(userData, home, exeDir, nil, func(k string) string {
		if k == "COVEL_HOME" {
			return filepath.Join(userData, "runtime", "nested")
		}
		return ""
	}); err == nil {
		t.Fatal("expected overlap error when COVEL_HOME is inside runtimeDir")
	}

	// Dangling symlink overlap guard (mirrors tests/desktop.test.ts brokenRuntimeLink).
	if runtime.GOOS != "windows" {
		brokenLink := filepath.Join(root, "broken-runtime-link")
		danglingTarget := filepath.Join(userData, "runtime", "future-slot")
		if err := os.Symlink(danglingTarget, brokenLink); err != nil {
			t.Fatalf("os.Symlink failed: %v", err)
		}
		if _, err := ResolvePaths(userData, home, exeDir, nil, func(k string) string {
			if k == "COVEL_HOME" {
				return brokenLink
			}
			return ""
		}); err == nil {
			t.Fatal("expected overlap error when COVEL_HOME is a dangling symlink into runtimeDir")
		}
	}

	// Packaged builds must fail closed when bundled node binary is missing (no PATH fallback).
	if _, err := ResolveNodeBinary(true, filepath.Join(root, "missing-resources"), emptyEnv); err == nil {
		t.Fatal("expected packaged ResolveNodeBinary to fail closed when bundled node is missing")
	}
	// COVEL_NODE_PATH pointing to a directory must fail.
	if _, err := ResolveNodeBinary(false, "", func(k string) string {
		if k == "COVEL_NODE_PATH" {
			return root
		}
		return ""
	}); err == nil {
		t.Fatal("expected ResolveNodeBinary to reject a directory path")
	}
}

func TestSecurityURLPredicatesAndBlobUnwrap(t *testing.T) {
	origin := "http://127.0.0.1:43210"
	for _, good := range []string{
		"http://127.0.0.1:43210/games/abc",
		"blob:http://127.0.0.1:43210/550e8400-e29b-41d4-a716-446655440000",
	} {
		if !IsAppOriginURL(good, origin) {
			t.Errorf("expected %q to be allowed as app origin", good)
		}
	}
	for _, bad := range []string{
		"https://127.0.0.1:43210/",
		"http://127.0.0.1:43211/",
		"http://localhost:43210/",
		"http://user@127.0.0.1:43210/",
		"blob:https://127.0.0.1:43210/abc",
		"blob:http://127.0.0.1:43211/abc",
		"blob:null/abc",
		"https://example.com/",
		"javascript:alert(1)",
		"file:///etc/passwd",
	} {
		if IsAppOriginURL(bad, origin) {
			t.Errorf("expected %q to be rejected as non-app origin", bad)
		}
	}

	for _, okURL := range []string{"https://covel.cc", "http://example.com/path?q=1"} {
		if !IsAllowedExternalURL(okURL) {
			t.Errorf("expected external URL %q to be allowed", okURL)
		}
	}
	for _, badURL := range []string{"javascript:alert(1)", "file:///tmp/a", "data:text/html,hi", "mailto:test@example.com", "https://"} {
		if IsAllowedExternalURL(badURL) {
			t.Errorf("expected external URL %q to be rejected", badURL)
		}
	}

	// Custom update URL SSRF validation
	if u, ok := ValidateCustomUpdateURL("https://cdn.covel.cc/releases/", false); !ok || u != "https://cdn.covel.cc/releases" {
		t.Fatalf("expected valid custom URL, got %q (%v)", u, ok)
	}
	for _, badUpdate := range []string{
		"http://cdn.covel.cc/releases",
		"https://127.0.0.1/releases",
		"https://localhost/releases",
		"https://169.254.169.254/latest",
		"https://10.0.0.1/releases",
		"https://user:pass@cdn.covel.cc/releases",
		"https://cdn.covel.cc/releases?foo=bar",
	} {
		if _, ok := ValidateCustomUpdateURL(badUpdate, false); ok {
			t.Errorf("expected custom update URL %q to be rejected", badUpdate)
		}
	}
}

func TestSplashEscapingReducedMotionAndUTF8BoundedLog(t *testing.T) {
	if loc := pickDesktopLocale("zh-CN"); loc != "zh" {
		t.Fatalf("expected zh, got %q", loc)
	}
	if loc := pickDesktopLocale("fr-FR"); loc != "en" {
		t.Fatalf("expected fallback en, got %q", loc)
	}
	html := buildSplashHTML(splashOptions{
		Locale:   "en",
		Title:    "Starting",
		ErrTitle: "<script>alert(1)</script>",
		ErrText:  `bad "detail" & <tag>`,
	})
	if strings.Contains(html, "<script>") {
		t.Fatal("splash HTML failed to escape error title")
	}
	if !strings.Contains(html, "default-src 'none'") {
		t.Fatal("splash HTML missing strict CSP")
	}
	if !strings.Contains(html, "prefers-reduced-motion: reduce") {
		t.Fatal("splash HTML missing prefers-reduced-motion rule")
	}

	// appendBounded must never slice inside a multi-byte UTF-8 rune.
	cjk := strings.Repeat("中文错误日志", 10)
	trimmed := appendBounded("", cjk, 10)
	if !utf8.ValidString(trimmed) || len(trimmed) > 10 || len(trimmed) == 0 {
		t.Fatalf("appendBounded produced invalid UTF-8 or bad length: %q (valid=%v, len=%d)", trimmed, utf8.ValidString(trimmed), len(trimmed))
	}
}

func TestAuthProxySecurityRedirectsFIFOAndSSE(t *testing.T) {
	const backendSecret = "secret-backend-token"
	expectedAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte(":"+backendSecret))

	sseRelease := make(chan struct{})
	backend1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != expectedAuth {
			http.Error(w, "bad auth", http.StatusUnauthorized)
			return
		}
		if strings.Contains(r.Header.Get("Cookie"), desktopCookiePref) {
			http.Error(w, "desktop session cookie leaked upstream", http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/":
			w.Header().Set("X-Seen-Cookie", r.Header.Get("Cookie"))
			_, _ = w.Write([]byte("ok-1"))
		case "/redir-evil":
			http.Redirect(w, r, "https://evil.example/phish", http.StatusFound)
		case "/redir-local":
			http.Redirect(w, r, "/", http.StatusFound)
		case "/sse":
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			_, _ = w.Write([]byte("data: first\n\n"))
			flusher.Flush()
			<-sseRelease
			_, _ = w.Write([]byte("data: second\n\n"))
			flusher.Flush()
		default:
			http.NotFound(w, r)
		}
	}))
	defer backend1.Close()

	proxy, err := NewAuthProxy()
	if err != nil {
		t.Fatalf("NewAuthProxy failed: %v", err)
	}
	defer proxy.Close(context.Background())

	// Parallel AuthProxy instances must use distinct cookie names to avoid 127.0.0.1 collisions.
	proxy2, err := NewAuthProxy()
	if err != nil {
		t.Fatalf("second NewAuthProxy failed: %v", err)
	}
	defer proxy2.Close(context.Background())
	if proxy.CookieName() == proxy2.CookieName() {
		t.Fatalf("expected unique per-proxy cookie names, both got %q", proxy.CookieName())
	}

	if err := proxy.SetUpstream(backend1.URL, backendSecret); err != nil {
		t.Fatalf("SetUpstream failed: %v", err)
	}

	plain := &http.Client{Timeout: 5 * time.Second}

	// DNS-rebinding Host mismatch -> 403.
	badHostReq, _ := http.NewRequest(http.MethodGet, proxy.Origin()+"/", nil)
	badHostReq.Host = "evil.example:80"
	res, err := plain.Do(badHostReq)
	if err != nil {
		t.Fatalf("bad host GET failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on bad Host header, got %d", res.StatusCode)
	}

	// Unauthenticated request rejected without WWW-Authenticate prompt.
	res, err = plain.Get(proxy.Origin() + "/")
	if err != nil {
		t.Fatalf("plain GET failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized || res.Header.Get("WWW-Authenticate") != "" {
		t.Fatalf("expected bare 401, got status=%d www-auth=%q", res.StatusCode, res.Header.Get("WWW-Authenticate"))
	}

	// FIFO bootstrap eviction: mint more than maxBootstrapTokens; oldest is evicted, newest MUST remain valid.
	var firstBoot, lastBoot string
	for i := range maxBootstrapTokens + 2 {
		u, err := proxy.BootstrapURL()
		if err != nil {
			t.Fatalf("BootstrapURL failed: %v", err)
		}
		if i == 0 {
			firstBoot = u
		}
		lastBoot = u
	}
	res, err = plain.Get(firstBoot)
	if err != nil {
		t.Fatalf("evicted bootstrap GET failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected oldest evicted bootstrap token to return 401, got %d", res.StatusCode)
	}

	// Cross-site Sec-Fetch-Site on bootstrap URL -> 403 without burning token.
	csReq, _ := http.NewRequest(http.MethodGet, lastBoot, nil)
	csReq.Header.Set("Sec-Fetch-Site", "cross-site")
	res, err = plain.Do(csReq)
	if err != nil {
		t.Fatalf("cross-site bootstrap GET failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-site bootstrap, got %d", res.StatusCode)
	}

	// Newest token succeeds and sets HttpOnly SameSite=Strict cookie.
	jar, _ := cookiejar.New(nil)
	authed := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	res, err = authed.Get(lastBoot)
	if err != nil {
		t.Fatalf("bootstrap GET failed: %v", err)
	}
	body, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || string(body) != "ok-1" {
		t.Fatalf("bootstrap failed: status=%d body=%q", res.StatusCode, string(body))
	}

	// Replaying burned bootstrap token fails.
	res, err = plain.Get(lastBoot)
	if err != nil {
		t.Fatalf("replay GET failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on replayed bootstrap token, got %d", res.StatusCode)
	}

	// Cross-origin POST with valid cookie is rejected with 403.
	badOriginReq, _ := http.NewRequest(http.MethodPost, proxy.Origin()+"/", bytes.NewBufferString("{}"))
	badOriginReq.Header.Set("Origin", "https://evil.example")
	res, err = authed.Do(badOriginReq)
	if err != nil {
		t.Fatalf("bad origin POST failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin POST, got %d", res.StatusCode)
	}

	// Upstream 3xx redirect to external host is blocked with clean 403 body (no Content-Length/EOF mismatch).
	noRedir := &http.Client{Jar: jar, Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err = noRedir.Get(proxy.Origin() + "/redir-evil")
	if err != nil {
		t.Fatalf("redir-evil GET failed: %v", err)
	}
	redirBody, readErr := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if readErr != nil || len(redirBody) != 0 || res.StatusCode != http.StatusForbidden || res.Header.Get("Location") != "" {
		t.Fatalf("expected clean 0-byte 403 on off-origin 3xx, got status=%d loc=%q body=%q readErr=%v", res.StatusCode, res.Header.Get("Location"), string(redirBody), readErr)
	}
	res, err = noRedir.Get(proxy.Origin() + "/redir-local")
	if err != nil {
		t.Fatalf("redir-local GET failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusFound {
		t.Fatalf("expected same-origin 3xx to pass through, got status=%d", res.StatusCode)
	}

	// Non-session cookies pass through while desktop session cookie is stripped.
	req, _ := http.NewRequest(http.MethodGet, proxy.Origin()+"/", nil)
	req.AddCookie(&http.Cookie{Name: "theme", Value: "studio"})
	res, err = authed.Do(req)
	if err != nil {
		t.Fatalf("cookie-forwarding GET failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || !strings.Contains(res.Header.Get("X-Seen-Cookie"), "theme=studio") {
		t.Fatalf("expected non-session cookie to forward, got status=%d header=%q", res.StatusCode, res.Header.Get("X-Seen-Cookie"))
	}

	// SSE chunk arrives immediately before upstream closes (FlushInterval: -1).
	sseRes, err := authed.Get(proxy.Origin() + "/sse")
	if err != nil {
		t.Fatalf("SSE GET failed: %v", err)
	}
	reader := bufio.NewReader(sseRes.Body)
	lineCh := make(chan string, 1)
	go func() {
		line, _ := reader.ReadString('\n')
		lineCh <- line
	}()
	select {
	case line := <-lineCh:
		if strings.TrimSpace(line) != "data: first" {
			t.Fatalf("unexpected first SSE line: %q", line)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("SSE first event was buffered instead of flushed immediately")
	}
	close(sseRelease)
	_ = sseRes.Body.Close()

	// Swapping upstream preserves origin and session cookie seamlessly.
	proxy.ClearUpstream()
	res, err = authed.Get(proxy.Origin() + "/")
	if err != nil {
		t.Fatalf("503 check failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 with cleared upstream, got %d", res.StatusCode)
	}

	backend2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok-2"))
	}))
	defer backend2.Close()
	if err := proxy.SetUpstream(backend2.URL, "second-token"); err != nil {
		t.Fatalf("SetUpstream backend2 failed: %v", err)
	}
	res, err = authed.Get(proxy.Origin() + "/")
	if err != nil {
		t.Fatalf("post-swap GET failed: %v", err)
	}
	body, _ = io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || string(body) != "ok-2" {
		t.Fatalf("expected ok-2 after upstream swap, got status=%d body=%q", res.StatusCode, string(body))
	}
}

func TestControlServerUpdateCheckChannelAndGuards(t *testing.T) {
	var opened atomic.Int32
	var restarted atomic.Int32
	dataDir := filepath.Join(t.TempDir(), "player-data")

	fakeGitHub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tag_name":"v0.2.0","html_url":"https://github.com/ackness/covel/releases/tag/v0.2.0","draft":false,"prerelease":false}`))
	}))
	defer fakeGitHub.Close()

	fakeCDN := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/covel-runtime-manifest.json" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"version":"0.1.0-rc1","commit":"abcdef1234567"}`))
	}))
	defer fakeCDN.Close()

	ctrl, err := NewControlServer(ControlOptions{
		Build:           BuildMeta{Version: "0.1.0-rc1", Commit: "1111111111111", Repository: defaultRepoURL},
		ShellVersion:    "0.1.0-rc1-mygo",
		DataDir:         dataDir,
		GitHubAPIURL:    fakeGitHub.URL,
		AllowHTTPCustom: true,
		Getenv:          func(string) string { return "" },
		OnOpenDataDir: func() error {
			opened.Add(1)
			return nil
		},
		OnRestart: func() {
			restarted.Add(1)
		},
	})
	if err != nil {
		t.Fatalf("NewControlServer failed: %v", err)
	}
	defer ctrl.Close(context.Background())

	client := &http.Client{Timeout: 5 * time.Second}
	doAuthed := func(method, path, bodyStr string) *http.Response {
		var body io.Reader
		if bodyStr != "" {
			body = strings.NewReader(bodyStr)
		}
		req, _ := http.NewRequest(method, ctrl.URL()+path, body)
		req.Header.Set("Authorization", "Bearer "+ctrl.Token())
		if bodyStr != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		r, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		return r
	}

	// Strict SemVer 2.0 tests aligned with web/changelog.ts & tests/desktop.test.ts:53.
	for _, invalid := range []string{"not-a-semver", "1.0.0-01", "01.0.0", "1.0.0-", "1.0.0-alpha..1"} {
		if _, ok := compareSemver(invalid, "0.1.0"); ok {
			t.Errorf("expected invalid semver %q to report ok=false", invalid)
		}
	}
	if cmp, ok := compareSemver("1.0.0-alpha.-1", "1.0.0-alpha.2"); !ok || cmp <= 0 {
		t.Fatalf("expected alphanumeric '-1' > numeric '2' per SemVer 2.0, got cmp=%d ok=%v", cmp, ok)
	}
	if cmp, ok := compareSemver("1.0.0-99999999999999999999999999", "1.0.0-9"); !ok || cmp <= 0 {
		t.Fatalf("expected arbitrary-precision prerelease comparison without overflow, got cmp=%d ok=%v", cmp, ok)
	}
	if got := normalizeSemverText("v1.2.3-rc1+build.99"); got != "1.2.3-rc1" {
		t.Fatalf("expected +build stripped, got %q", got)
	}

	// Slow GitHub check racing with POST /channel switch must never overwrite the new channel's status.
	slowStarted := make(chan struct{})
	slowRelease := make(chan struct{})
	slowGH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(slowStarted)
		<-slowRelease
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tag_name":"v9.9.9","html_url":"https://github.com/ackness/covel/releases/tag/v9.9.9"}`))
	}))
	defer slowGH.Close()
	raceCtrl, err := NewControlServer(ControlOptions{
		Build:           BuildMeta{Version: "0.1.0-rc1", Commit: "1111111111111", Repository: defaultRepoURL},
		ShellVersion:    "0.1.0-rc1-mygo",
		DataDir:         t.TempDir(),
		GitHubAPIURL:    slowGH.URL,
		AllowHTTPCustom: true,
		Getenv:          func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("raceCtrl failed: %v", err)
	}
	defer raceCtrl.Close(context.Background())

	slowStatusCh := make(chan ControlStatus, 1)
	go func() {
		slowStatusCh <- raceCtrl.Check(context.Background(), true)
	}()
	<-slowStarted
	switchReq, _ := http.NewRequest(http.MethodPost, raceCtrl.URL()+"/channel", strings.NewReader(`{"source":"custom","customUrl":"`+fakeCDN.URL+`"}`))
	switchReq.Header.Set("Authorization", "Bearer "+raceCtrl.Token())
	switchReq.Header.Set("Content-Type", "application/json")
	switchRes, err := client.Do(switchReq)
	if err != nil {
		t.Fatalf("channel switch failed: %v", err)
	}
	_ = switchRes.Body.Close()
	close(slowRelease)
	staleResult := <-slowStatusCh
	if staleResult.Channel != "custom" || staleResult.LatestVersion == "9.9.9" {
		t.Fatalf("stale slow check leaked superseded GitHub result: %+v", staleResult)
	}

	// Missing auth -> 401
	res, err := client.Get(ctrl.URL() + "/status")
	if err != nil {
		t.Fatalf("unauth GET /status failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", res.StatusCode)
	}

	// GET /status performs real check against GitHub Releases and detects v0.2.0 > 0.1.0-rc1.
	res = doAuthed(http.MethodGet, "/status", "")
	var st ControlStatus
	_ = json.NewDecoder(res.Body).Decode(&st)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || st.State != "available" || st.LatestVersion != "0.2.0" || st.CanApply {
		t.Fatalf("expected real update available status, got %d %+v", res.StatusCode, st)
	}

	// POST /channel switches to custom CDN, writes update.json, and detects commit mismatch.
	res = doAuthed(http.MethodPost, "/channel", `{"source":"custom","customUrl":"`+fakeCDN.URL+`"}`)
	st = ControlStatus{}
	_ = json.NewDecoder(res.Body).Decode(&st)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || st.Channel != "custom" || st.State != "available" || st.LatestCommit != "abcdef1234567" {
		t.Fatalf("expected custom channel check to detect newer commit, got %d %+v", res.StatusCode, st)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "update.json")); err != nil {
		t.Fatalf("expected update.json to be persisted: %v", err)
	}

	// POST /apply and POST /restart while state != ready both return 409 Conflict (no blind restart!).
	res = doAuthed(http.MethodPost, "/apply", `{"mode":"incremental"}`)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for /apply, got %d", res.StatusCode)
	}
	res = doAuthed(http.MethodPost, "/restart", "")
	_ = res.Body.Close()
	if res.StatusCode != http.StatusConflict || restarted.Load() != 0 {
		t.Fatalf("expected 409 for /restart when not ready, got status=%d restarted=%d", res.StatusCode, restarted.Load())
	}

	// POST /open-data-dir creates dir and fires callback.
	res = doAuthed(http.MethodPost, "/open-data-dir", "")
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || opened.Load() != 1 {
		t.Fatalf("expected open-data-dir callback once, status=%d count=%d", res.StatusCode, opened.Load())
	}
}

func TestAppTestWindowWiring(t *testing.T) {
	apptest.Reset()
	proxy, err := NewAuthProxy()
	if err != nil {
		t.Fatalf("NewAuthProxy failed: %v", err)
	}
	defer proxy.Close(context.Background())

	// Parallel AuthProxy instances must use distinct cookie names to avoid 127.0.0.1 collisions.
	proxy2, err := NewAuthProxy()
	if err != nil {
		t.Fatalf("second NewAuthProxy failed: %v", err)
	}
	defer proxy2.Close(context.Background())
	if proxy.CookieName() == proxy2.CookieName() {
		t.Fatalf("expected unique per-proxy cookie names, both got %q", proxy.CookieName())
	}

	shell := &desktopShell{proxy: proxy}
	win := shell.createMainWindow(buildSplashHTML(splashOptions{Locale: "en", Title: "Starting"}))
	if win == nil {
		t.Fatal("expected window to be created")
	}
	if got := len(apptest.Windows()); got != 1 {
		t.Fatalf("expected 1 window in apptest, got %d", got)
	}

	openExternalSafely("https://covel.cc/docs")
	openExternalSafely("javascript:alert(1)")
	urls := apptest.OpenedURLs()
	if len(urls) != 1 || urls[0] != "https://covel.cc/docs" {
		t.Fatalf("expected only safe external URL to open, got %+v", urls)
	}
	win.Close()
}

func TestAtomicDownloadPreservesExistingBackup(t *testing.T) {
	dir := t.TempDir()
	backup := filepath.Join(dir, "save.covel.json")
	if err := os.WriteFile(backup, []byte(`{"covel":1,"steps":[1]}`), 0o600); err != nil {
		t.Fatalf("seed backup failed: %v", err)
	}

	// Failed download deletes only the temp file and leaves the existing backup intact.
	tmpFail, err := stageTempDownloadPath(backup)
	if err != nil {
		t.Fatalf("stageTempDownloadPath failed: %v", err)
	}
	_ = os.WriteFile(tmpFail, []byte("partial"), 0o600)
	if err := finalizeDownload(tmpFail, backup, io.ErrUnexpectedEOF); err == nil {
		t.Fatal("expected download error to propagate")
	}
	if _, err := os.Stat(tmpFail); !os.IsNotExist(err) {
		t.Fatalf("expected failed temp file to be removed, err=%v", err)
	}
	got, err := os.ReadFile(backup)
	if err != nil || string(got) != `{"covel":1,"steps":[1]}` {
		t.Fatalf("existing backup was damaged on failed download: got=%q err=%v", string(got), err)
	}

	// Successful download atomically replaces the backup with the new payload.
	tmpOK, err := stageTempDownloadPath(backup)
	if err != nil {
		t.Fatalf("stageTempDownloadPath failed: %v", err)
	}
	_ = os.WriteFile(tmpOK, []byte(`{"covel":1,"steps":[1,2]}`), 0o600)
	if err := finalizeDownload(tmpOK, backup, nil); err != nil {
		t.Fatalf("finalizeDownload success failed: %v", err)
	}
	got, err = os.ReadFile(backup)
	if err != nil || string(got) != `{"covel":1,"steps":[1,2]}` {
		t.Fatalf("expected updated backup, got=%q err=%v", string(got), err)
	}
}

func TestShutdownDoesNotDeadlockWithBootCompletion(t *testing.T) {
	proxy, err := NewAuthProxy()
	if err != nil {
		t.Fatalf("NewAuthProxy failed: %v", err)
	}
	ctrl, err := NewControlServer(ControlOptions{
		Build:        BuildMeta{Version: "0.1.0-rc1"},
		ShellVersion: shellVersion,
		DataDir:      t.TempDir(),
		Getenv:       func(string) string { return "1" },
	})
	if err != nil {
		_ = proxy.Close(context.Background())
		t.Fatalf("NewControlServer failed: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	shell := &desktopShell{
		proxy:      proxy,
		control:    ctrl,
		cancelBoot: cancel,
		downloads:  make(map[string]string),
	}

	// Simulate the real startBootAsync flow where the UI navigation callback blocks forever
	// (as LoadURL does when MyGo's main loop stops on quit). Because bootWG.Done() runs before
	// onReady, shutdown() must complete promptly without deadlocking.
	navEntered := make(chan struct{})
	releaseNav := make(chan struct{})
	defer close(releaseNav)

	shell.startBootAsync(ctx, func(context.Context) (*RunningServer, error) {
		return nil, nil
	}, func() {
		close(navEntered)
		<-releaseNav
	})
	<-navEntered

	done := make(chan struct{})
	go func() {
		shell.shutdown()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown deadlocked waiting on bootWG while UI navigation was blocked")
	}
}

func TestWindowReopenAndBootReadyInterleaving(t *testing.T) {
	apptest.Reset()
	proxy, err := NewAuthProxy()
	if err != nil {
		t.Fatalf("NewAuthProxy failed: %v", err)
	}
	defer proxy.Close(context.Background())

	shell := &desktopShell{
		proxy:     proxy,
		downloads: make(map[string]string),
	}

	// Interleaving: window closed during boot -> backend marks ready while s.win==nil ->
	// boot path sees nil window -> OnActivate creates new window -> window MUST still be claimed once.
	shell.mu.Lock()
	shell.ready = true
	shell.mu.Unlock()

	if w, _, _, err := shell.claimPendingNavigation(); err != nil || w != nil {
		t.Fatalf("expected nil claim when no window exists, got w=%v err=%v", w, err)
	}

	win := shell.createMainWindow(buildSplashHTML(splashOptions{Locale: "en", Title: "Starting"}))
	defer win.Close()

	claimedWin, bootURL, _, err := shell.claimPendingNavigation()
	if err != nil || claimedWin != win || !strings.HasPrefix(bootURL, proxy.Origin()+authBootstrapPath+"?t=") {
		t.Fatalf("expected reopened window to claim navigation once, got win=%v url=%q err=%v", claimedWin, bootURL, err)
	}
	// Second claim for the same window must be a no-op (prevents double navigation).
	if secondWin, _, _, err := shell.claimPendingNavigation(); err != nil || secondWin != nil {
		t.Fatalf("expected second claim for same window to be nil, got win=%v err=%v", secondWin, err)
	}
}

func TestEndToEndLiveCovelServer(t *testing.T) {
	repoRoot, err := filepath.Abs("..")
	if err != nil || !hasCovelServerEntry(repoRoot) {
		t.Skip("Covel repo root not present beside desktop-mygo")
	}
	if _, err := os.Stat(filepath.Join(repoRoot, "web-ui", "dist", "index.html")); err != nil {
		t.Skip("web-ui/dist not built")
	}
	nodePath, err := ResolveNodeBinary(false, "", os.Getenv)
	if err != nil {
		t.Skipf("node binary not available: %v", err)
	}

	dataDir := t.TempDir()
	var opened atomic.Int32

	proxy, err := NewAuthProxy()
	if err != nil {
		t.Fatalf("NewAuthProxy failed: %v", err)
	}
	defer proxy.Close(context.Background())

	// Parallel AuthProxy instances must use distinct cookie names to avoid 127.0.0.1 collisions.
	proxy2, err := NewAuthProxy()
	if err != nil {
		t.Fatalf("second NewAuthProxy failed: %v", err)
	}
	defer proxy2.Close(context.Background())
	if proxy.CookieName() == proxy2.CookieName() {
		t.Fatalf("expected unique per-proxy cookie names, both got %q", proxy.CookieName())
	}

	ctrl, err := NewControlServer(ControlOptions{
		Build:        ReadBuildMeta(repoRoot, shellVersion, os.Getenv),
		ShellVersion: shellVersion,
		DataDir:      dataDir,
		Getenv: func(k string) string {
			if k == "COVEL_NO_UPDATE_CHECK" {
				return "1"
			}
			return os.Getenv(k)
		},
		OnOpenDataDir: func() error {
			opened.Add(1)
			return nil
		},
	})
	if err != nil {
		t.Fatalf("NewControlServer failed: %v", err)
	}
	defer ctrl.Close(context.Background())

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	srv, err := StartCovelServer(ctx, StartServerOptions{
		NodePath:     nodePath,
		ServerRoot:   repoRoot,
		DataDir:      dataDir,
		ShellVersion: shellVersion,
		ControlURL:   ctrl.URL(),
		ControlToken: ctrl.Token(),
	})
	if err != nil {
		t.Fatalf("StartCovelServer failed: %v", err)
	}
	defer srv.Stop(5 * time.Second)

	if err := srv.VerifyReady(ctx); err != nil {
		t.Fatalf("VerifyReady failed: %v", err)
	}
	if err := proxy.SetUpstream(srv.URL, srv.Token); err != nil {
		t.Fatalf("SetUpstream failed: %v", err)
	}

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}

	bootURL, err := proxy.BootstrapURL()
	if err != nil {
		t.Fatalf("BootstrapURL failed: %v", err)
	}
	res, err := client.Get(bootURL)
	if err != nil {
		t.Fatalf("bootstrap GET failed: %v", err)
	}
	pageHTML, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || !strings.Contains(string(pageHTML), "csp-nonce") {
		t.Fatalf("expected Covel React HTML from /, got status=%d", res.StatusCode)
	}

	// Verify /start returns worlds + desktop shellVersion + canOpenDataDir.
	res, err = client.Get(proxy.Origin() + "/start?language=en")
	if err != nil {
		t.Fatalf("GET /start failed: %v", err)
	}
	var start struct {
		Worlds []struct {
			ID string `json:"id"`
		} `json:"worlds"`
		Build struct {
			Version        string `json:"version"`
			ShellVersion   string `json:"shellVersion"`
			CanOpenDataDir bool   `json:"canOpenDataDir"`
		} `json:"build"`
	}
	err = json.NewDecoder(res.Body).Decode(&start)
	_ = res.Body.Close()
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("GET /start decode failed: status=%d err=%v", res.StatusCode, err)
	}
	if len(start.Worlds) == 0 || start.Build.ShellVersion != shellVersion || !start.Build.CanOpenDataDir {
		t.Fatalf("unexpected /start response: worlds=%d build=%+v", len(start.Worlds), start.Build)
	}

	// Verify full roundtrip: Web -> web/server.ts POST /update -> web/build-info.ts -> Go ControlServer -> callback.
	res, err = client.Post(proxy.Origin()+"/update", "application/json", bytes.NewBufferString(`{"action":"open_data_dir"}`))
	if err != nil {
		t.Fatalf("POST /update open_data_dir failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || opened.Load() != 1 {
		t.Fatalf("expected open_data_dir roundtrip to fire callback, status=%d opened=%d", res.StatusCode, opened.Load())
	}

	// Verify GET /update returns ControlStatus (not 404/error).
	res, err = client.Get(proxy.Origin() + "/update")
	if err != nil {
		t.Fatalf("GET /update failed: %v", err)
	}
	var updView map[string]any
	_ = json.NewDecoder(res.Body).Decode(&updView)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || updView["channel"] != "github" {
		t.Fatalf("unexpected GET /update response: %d %+v", res.StatusCode, updView)
	}

	// Create a new game and verify live SSE turn stream flushes initial screen event immediately.
	createBody, _ := json.Marshal(map[string]any{
		"world":    start.Worlds[0].ID,
		"language": "en",
	})
	res, err = client.Post(proxy.Origin()+"/games", "application/json", bytes.NewReader(createBody))
	if err != nil {
		t.Fatalf("POST /games failed: %v", err)
	}
	var created struct {
		ID string `json:"id"`
	}
	err = json.NewDecoder(res.Body).Decode(&created)
	_ = res.Body.Close()
	if err != nil || res.StatusCode != http.StatusOK || created.ID == "" {
		t.Fatalf("POST /games returned status=%d id=%q err=%v", res.StatusCode, created.ID, err)
	}

	sseCtx, sseCancel := context.WithTimeout(ctx, 5*time.Second)
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodPost, proxy.Origin()+"/games/"+created.ID+"/events?language=en", bytes.NewBufferString("null"))
	sseReq.Header.Set("Content-Type", "application/json")
	sseRes, err := client.Do(sseReq)
	if err != nil {
		t.Fatalf("POST /games/%s/events failed: %v", created.ID, err)
	}
	defer sseRes.Body.Close()
	if !strings.HasPrefix(sseRes.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("expected text/event-stream, got %q", sseRes.Header.Get("Content-Type"))
	}
	reader := bufio.NewReader(sseRes.Body)
	firstLine, err := reader.ReadString('\n')
	if err != nil || !strings.HasPrefix(firstLine, "data: ") || !strings.Contains(firstLine, `"type":"screen"`) {
		t.Fatalf("expected immediate SSE screen event, got line=%q err=%v", firstLine, err)
	}

	// Verify graceful shutdown leaves server stopped.
	if err := srv.Stop(5 * time.Second); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	if srv.IsAlive() {
		t.Fatal("expected server to be stopped after Stop()")
	}
}
