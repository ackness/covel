package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	defaultRepoURL   = "https://github.com/ackness/covel"
	defaultGitHubAPI = "https://api.github.com/repos/ackness/covel/releases/latest"
	maxManifestBytes = 256 * 1024
	updateCheckTTL   = 15 * time.Minute
	maxUpdateRedir   = 5
)

var (
	commitHexRe = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)
	// Mirrors web/changelog.ts strict SemVer 2.0 grammar (no leading zeroes on core parts, no empty prerelease IDs).
	semverRe = regexp.MustCompile(`^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
)

// UpdateChannelConfig mirrors desktop/src/paths.ts update.json schema.
type UpdateChannelConfig struct {
	Source    string `json:"source"`
	CustomURL string `json:"customUrl,omitempty"`
}

// ControlStatus matches DesktopUpdateStatus expected by web/build-info.ts and GeneralTab.tsx.
type ControlStatus struct {
	Channel             string `json:"channel"`
	CustomURL           string `json:"customUrl,omitempty"`
	State               string `json:"state"`
	CurrentVersion      string `json:"currentVersion"`
	CurrentCommit       string `json:"currentCommit,omitempty"`
	ShellVersion        string `json:"shellVersion"`
	DataDir             string `json:"dataDir,omitempty"`
	LatestVersion       string `json:"latestVersion,omitempty"`
	LatestCommit        string `json:"latestCommit,omitempty"`
	ReleaseURL          string `json:"releaseUrl,omitempty"`
	CanApply            bool   `json:"canApply"`
	CanApplyFull        bool   `json:"canApplyFull"`
	CanConfigureChannel bool   `json:"canConfigureChannel"`
	Error               string `json:"error,omitempty"`
	CheckedAt           string `json:"checkedAt,omitempty"`
}

// BuildMeta mirrors resolveBuildInfo() metadata read from build-info.json, env, or package.json.
type BuildMeta struct {
	Version    string
	Commit     string
	Repository string
}

func ReadBuildMeta(serverRoot, fallbackVersion string, getenv func(string) string) BuildMeta {
	meta := BuildMeta{Version: fallbackVersion, Repository: defaultRepoURL}

	if data, err := os.ReadFile(filepath.Join(serverRoot, "package.json")); err == nil {
		var pkg struct {
			Version string `json:"version"`
		}
		if json.Unmarshal(data, &pkg) == nil && strings.TrimSpace(pkg.Version) != "" {
			meta.Version = strings.TrimSpace(pkg.Version)
		}
	}
	if data, err := os.ReadFile(filepath.Join(serverRoot, "build-info.json")); err == nil {
		var info struct {
			Version    string `json:"version"`
			Commit     string `json:"commit"`
			Repository string `json:"repository"`
		}
		if json.Unmarshal(data, &info) == nil {
			if strings.TrimSpace(info.Version) != "" {
				meta.Version = strings.TrimSpace(info.Version)
			}
			if commitHexRe.MatchString(strings.TrimSpace(info.Commit)) {
				meta.Commit = strings.ToLower(strings.TrimSpace(info.Commit))
			}
			if clean, ok := ValidateCustomUpdateURL(info.Repository, false); ok {
				meta.Repository = clean
			}
		}
	}
	if envVer := strings.TrimSpace(getenv("COVEL_BUILD_VERSION")); envVer != "" {
		meta.Version = envVer
	}
	for _, key := range []string{"COVEL_BUILD_COMMIT", "GIT_SHA", "SOURCE_COMMIT", "GITHUB_SHA"} {
		if raw := strings.TrimSpace(getenv(key)); commitHexRe.MatchString(raw) {
			meta.Commit = strings.ToLower(raw)
			break
		}
	}
	if envRepo := strings.TrimSpace(getenv("COVEL_PUBLIC_REPO")); envRepo != "" {
		if clean, ok := ValidateCustomUpdateURL(envRepo, false); ok {
			meta.Repository = clean
		}
	}
	return meta
}

type inFlightCheck struct {
	epoch  uint64
	done   chan struct{}
	result ControlStatus
}

// ControlServer handles loopback desktop control requests from web/build-info.ts
// (/status, /check, /channel, /apply, /restart, /open-data-dir).
type ControlServer struct {
	ln              net.Listener
	srv             *http.Server
	url             string
	token           string
	configFile      string
	apiURL          string
	releasePrefix   string
	fallbackRelURL  string
	allowHTTPCustom bool
	client          *http.Client
	getenv          func(string) string

	cfgMu         sync.Mutex
	mu            sync.RWMutex
	epoch         uint64
	inFlight      *inFlightCheck
	channel       UpdateChannelConfig
	status        ControlStatus
	lastChecked   time.Time
	onOpenDataDir func() error
	onRestart     func()
}

type ControlOptions struct {
	Build           BuildMeta
	ShellVersion    string
	DataDir         string
	ConfigFile      string
	GitHubAPIURL    string
	AllowHTTPCustom bool
	HTTPClient      *http.Client
	Getenv          func(string) string
	OnOpenDataDir   func() error
	OnRestart       func()
}

func NewControlServer(opts ControlOptions) (*ControlServer, error) {
	token, err := randomHex(24)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	getenv := opts.Getenv
	if getenv == nil {
		getenv = os.Getenv
	}
	repo := opts.Build.Repository
	if repo == "" {
		repo = defaultRepoURL
	}
	apiURL := opts.GitHubAPIURL
	if apiURL == "" {
		apiURL = githubLatestAPIURL(repo)
	}
	cfgFile := opts.ConfigFile
	if cfgFile == "" && opts.DataDir != "" {
		cfgFile = filepath.Join(opts.DataDir, "update.json")
	}
	ch := readUpdateChannelConfig(cfgFile, getenv, opts.AllowHTTPCustom)
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 8 * time.Second}
	}

	c := &ControlServer{
		ln:              ln,
		url:             "http://" + ln.Addr().String(),
		token:           token,
		configFile:      cfgFile,
		apiURL:          apiURL,
		releasePrefix:   strings.TrimRight(repo, "/") + "/releases/",
		fallbackRelURL:  strings.TrimRight(repo, "/") + "/releases/latest",
		allowHTTPCustom: opts.AllowHTTPCustom,
		client:          client,
		getenv:          getenv,
		channel:         ch,
		status: ControlStatus{
			Channel:             ch.Source,
			CustomURL:           ch.CustomURL,
			State:               "idle",
			CurrentVersion:      opts.Build.Version,
			CurrentCommit:       opts.Build.Commit,
			ShellVersion:        opts.ShellVersion,
			DataDir:             opts.DataDir,
			CanApply:            false,
			CanApplyFull:        false,
			CanConfigureChannel: true,
		},
		onOpenDataDir: opts.OnOpenDataDir,
		onRestart:     opts.OnRestart,
	}
	c.srv = &http.Server{
		Handler:           c,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	go func() {
		_ = c.srv.Serve(ln)
	}()
	return c, nil
}

func (c *ControlServer) URL() string   { return c.url }
func (c *ControlServer) Token() string { return c.token }

func (c *ControlServer) authorize(r *http.Request) bool {
	auth := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if !strings.HasPrefix(auth, prefix) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(auth[len(prefix):]), []byte(c.token)) == 1
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (c *ControlServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "Unauthorized"})
		return
	}

	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/status":
		st := c.Check(r.Context(), false)
		writeJSON(w, http.StatusOK, st)

	case r.Method == http.MethodPost && r.URL.Path == "/check":
		st := c.Check(r.Context(), true)
		writeJSON(w, http.StatusOK, st)

	case r.Method == http.MethodPost && r.URL.Path == "/channel":
		var req UpdateChannelConfig
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Invalid channel payload"})
			return
		}
		clean, err := normalizeUpdateChannel(req, c.allowHTTPCustom)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		// Serialize disk write + epoch bump + in-memory channel swap so concurrent switches never diverge.
		c.cfgMu.Lock()
		if c.configFile != "" {
			if err := writeUpdateChannelAtomic(c.configFile, clean); err != nil {
				c.cfgMu.Unlock()
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
		c.mu.Lock()
		c.epoch++
		c.inFlight = nil
		c.channel = clean
		c.lastChecked = time.Time{}
		c.status.Channel = clean.Source
		c.status.CustomURL = clean.CustomURL
		c.status.State = "idle"
		c.status.Error = ""
		c.status.LatestVersion = ""
		c.status.LatestCommit = ""
		c.status.ReleaseURL = ""
		c.status.CheckedAt = ""
		c.mu.Unlock()
		c.cfgMu.Unlock()
		st := c.Check(r.Context(), true)
		writeJSON(w, http.StatusOK, st)

	case r.Method == http.MethodPost && r.URL.Path == "/apply":
		writeJSON(w, http.StatusConflict, map[string]any{
			"ok":    false,
			"error": "In-app runtime layer apply is not enabled in the MyGo shell; open the release page to upgrade.",
		})

	case r.Method == http.MethodPost && r.URL.Path == "/open-data-dir":
		c.mu.RLock()
		dir := c.status.DataDir
		fn := c.onOpenDataDir
		c.mu.RUnlock()
		if dir != "" {
			_ = os.MkdirAll(dir, 0o755)
		}
		if fn != nil {
			if err := fn(); err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	case r.Method == http.MethodPost && r.URL.Path == "/restart":
		c.mu.RLock()
		state := c.status.State
		fn := c.onRestart
		c.mu.RUnlock()
		if state != "ready" {
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "No staged update is ready to restart into"})
			return
		}
		if fn != nil {
			go fn()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "restarting": true})

	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "Not found"})
	}
}

// Check runs a real read-only release check with epoch fencing and in-flight coalescing.
func (c *ControlServer) Check(ctx context.Context, force bool) ControlStatus {
	c.mu.Lock()
	cur := c.status
	ch := c.channel
	myEpoch := c.epoch
	last := c.lastChecked
	if !force && c.getenv("COVEL_NO_UPDATE_CHECK") == "1" {
		c.mu.Unlock()
		return cur
	}
	if !force && !last.IsZero() && time.Since(last) < updateCheckTTL {
		c.mu.Unlock()
		return cur
	}
	if c.inFlight != nil && c.inFlight.epoch == myEpoch {
		flight := c.inFlight
		c.mu.Unlock()
		select {
		case <-flight.done:
			c.mu.RLock()
			if c.epoch != myEpoch {
				latest := c.status
				c.mu.RUnlock()
				return latest
			}
			c.mu.RUnlock()
			return flight.result
		case <-ctx.Done():
			c.mu.RLock()
			latest := c.status
			c.mu.RUnlock()
			return latest
		}
	}
	flight := &inFlightCheck{epoch: myEpoch, done: make(chan struct{})}
	c.inFlight = flight
	c.mu.Unlock()

	checkedAt := time.Now().UTC().Format(time.RFC3339)
	next := ControlStatus{
		Channel:             ch.Source,
		CustomURL:           ch.CustomURL,
		CurrentVersion:      cur.CurrentVersion,
		CurrentCommit:       cur.CurrentCommit,
		ShellVersion:        cur.ShellVersion,
		DataDir:             cur.DataDir,
		ReleaseURL:          c.fallbackRelURL,
		CanApply:            false,
		CanApplyFull:        false,
		CanConfigureChannel: true,
		CheckedAt:           checkedAt,
	}

	latestVer, latestCommit, relURL, err := c.fetchLatestRelease(ctx, ch, cur.CurrentVersion)
	cacheTime := true
	if err != nil {
		next.State = "error"
		next.Error = err.Error()
		cacheTime = false
	} else {
		if relURL != "" {
			next.ReleaseURL = relURL
		}
		next.LatestVersion = latestVer
		next.LatestCommit = latestCommit
		if latestVer == "" {
			next.State = "up_to_date"
		} else {
			cmp, ok := compareSemver(latestVer, cur.CurrentVersion)
			newer := ok && (cmp > 0 || (cmp == 0 && latestCommit != "" && cur.CurrentCommit != "" && latestCommit != cur.CurrentCommit))
			if newer {
				next.State = "available"
			} else {
				next.State = "up_to_date"
			}
		}
	}

	c.mu.Lock()
	var committed ControlStatus
	if c.epoch == myEpoch {
		c.status = next
		if cacheTime {
			c.lastChecked = time.Now()
		}
		committed = next
	} else {
		// Channel changed while this slow request was in flight; return current epoch status instead of stale result.
		committed = c.status
	}
	if c.inFlight == flight {
		c.inFlight = nil
	}
	flight.result = committed
	close(flight.done)
	c.mu.Unlock()
	return committed
}

func (c *ControlServer) fetchLatestRelease(ctx context.Context, ch UpdateChannelConfig, curVer string) (string, string, string, error) {
	if ch.Source == "custom" {
		if ch.CustomURL == "" {
			return "", "", "", errors.New("custom update URL is not configured")
		}
		raw, err := c.fetchBoundedJSON(ctx, ch.CustomURL+"/covel-runtime-manifest.json", curVer)
		if err != nil {
			return "", "", "", err
		}
		var manifest struct {
			Version    string `json:"version"`
			Commit     string `json:"commit"`
			ReleaseURL string `json:"releaseUrl"`
		}
		if err := json.Unmarshal(raw, &manifest); err != nil {
			return "", "", "", fmt.Errorf("invalid manifest JSON: %w", err)
		}
		ver := normalizeSemverText(manifest.Version)
		commit := ""
		if commitHexRe.MatchString(strings.TrimSpace(manifest.Commit)) {
			commit = strings.ToLower(strings.TrimSpace(manifest.Commit))
		}
		relURL := ""
		if u, err := url.Parse(strings.TrimSpace(manifest.ReleaseURL)); err == nil && u.Scheme == "https" && u.Host != "" {
			relURL = u.String()
		}
		return ver, commit, relURL, nil
	}

	raw, err := c.fetchBoundedJSON(ctx, c.apiURL, curVer)
	if err != nil {
		return "", "", "", err
	}
	var payload struct {
		TagName    string `json:"tag_name"`
		HTMLURL    string `json:"html_url"`
		Draft      bool   `json:"draft"`
		Prerelease bool   `json:"prerelease"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return "", "", "", fmt.Errorf("invalid release JSON: %w", err)
	}
	if payload.Draft || payload.Prerelease || strings.TrimSpace(payload.TagName) == "" {
		return "", "", "", nil
	}
	ver := normalizeSemverText(payload.TagName)
	relURL := ""
	if strings.HasPrefix(payload.HTMLURL, c.releasePrefix) {
		relURL = payload.HTMLURL
	}
	return ver, "", relURL, nil
}

func (c *ControlServer) fetchBoundedJSON(ctx context.Context, startURL, curVer string) ([]byte, error) {
	baseParsed, err := url.Parse(startURL)
	if err != nil {
		return nil, err
	}
	origin := baseParsed.Scheme + "://" + baseParsed.Host

	noRedirClient := *c.client
	noRedirClient.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}

	cur := startURL
	for hop := 0; hop <= maxUpdateRedir; hop++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, cur, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "Covel/"+curVer)
		resp, err := noRedirClient.Do(req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			loc := resp.Header.Get("Location")
			_ = resp.Body.Close()
			if loc == "" || hop == maxUpdateRedir {
				return nil, errors.New("too many redirects")
			}
			curParsed, _ := url.Parse(cur)
			next, err := curParsed.Parse(loc)
			if err != nil || next.User != nil || !strings.EqualFold(next.Scheme+"://"+next.Host, origin) {
				return nil, errors.New("blocked cross-origin redirect on update source")
			}
			cur = next.String()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("update server returned HTTP %d", resp.StatusCode)
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxManifestBytes+1))
		_ = resp.Body.Close()
		if err != nil {
			return nil, err
		}
		if len(data) > maxManifestBytes {
			return nil, errors.New("manifest too large")
		}
		return data, nil
	}
	return nil, errors.New("too many redirects")
}

func githubLatestAPIURL(repo string) string {
	u, err := url.Parse(repo)
	if err != nil || !strings.EqualFold(u.Hostname(), "github.com") {
		return defaultGitHubAPI
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) < 2 {
		return defaultGitHubAPI
	}
	return fmt.Sprintf("https://api.github.com/repos/%s/%s/releases/latest", parts[0], parts[1])
}

func readUpdateChannelConfig(configFile string, getenv func(string) string, allowHTTP bool) UpdateChannelConfig {
	envSrc := strings.ToLower(strings.TrimSpace(getenv("COVEL_UPDATE_SOURCE")))
	envURL, okEnv := ValidateCustomUpdateURL(getenv("COVEL_UPDATE_URL"), allowHTTP)
	if envSrc == "custom" && okEnv {
		return UpdateChannelConfig{Source: "custom", CustomURL: envURL}
	}
	if envSrc == "github" {
		if okEnv {
			return UpdateChannelConfig{Source: "github", CustomURL: envURL}
		}
		return UpdateChannelConfig{Source: "github"}
	}
	if configFile != "" {
		if data, err := os.ReadFile(configFile); err == nil {
			var saved UpdateChannelConfig
			if json.Unmarshal(data, &saved) == nil {
				savedURL, okSaved := ValidateCustomUpdateURL(saved.CustomURL, allowHTTP)
				if saved.Source == "custom" && okSaved {
					return UpdateChannelConfig{Source: "custom", CustomURL: savedURL}
				}
				if okSaved {
					return UpdateChannelConfig{Source: "github", CustomURL: savedURL}
				}
				return UpdateChannelConfig{Source: "github"}
			}
		}
	}
	if okEnv {
		return UpdateChannelConfig{Source: "github", CustomURL: envURL}
	}
	return UpdateChannelConfig{Source: "github"}
}

func normalizeUpdateChannel(next UpdateChannelConfig, allowHTTP bool) (UpdateChannelConfig, error) {
	if next.Source != "github" && next.Source != "custom" {
		return UpdateChannelConfig{}, errors.New("update source must be github or custom")
	}
	cleanURL, ok := ValidateCustomUpdateURL(next.CustomURL, allowHTTP)
	if next.Source == "custom" && !ok {
		return UpdateChannelConfig{}, errors.New("custom update channel requires a valid public HTTPS base URL")
	}
	if strings.TrimSpace(next.CustomURL) != "" && !ok {
		return UpdateChannelConfig{}, errors.New("invalid custom update URL (must be a public HTTPS URL without query or credentials)")
	}
	return UpdateChannelConfig{Source: next.Source, CustomURL: cleanURL}, nil
}

func writeUpdateChannelAtomic(configFile string, cfg UpdateChannelConfig) error {
	dir := filepath.Dir(configFile)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	suffix, err := randomHex(6)
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, ".update-cfg-"+suffix+".tmp")
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, configFile); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

type parsedSemver struct {
	parts [3]string
	pre   []string
	text  string
}

func isASCIIUint(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func cmpUnsignedDecimal(x, y string) int {
	if len(x) != len(y) {
		return cmpInt(len(x), len(y))
	}
	if x == y {
		return 0
	}
	if x < y {
		return -1
	}
	return 1
}

// parseSemver matches web/changelog.ts: strict SemVer 2.0 (rejects leading zeroes on numeric prerelease IDs).
func parseSemver(raw string) (parsedSemver, bool) {
	m := semverRe.FindStringSubmatch(strings.TrimSpace(raw))
	if m == nil {
		return parsedSemver{}, false
	}
	var pre []string
	if m[4] != "" {
		pre = strings.Split(m[4], ".")
		for _, id := range pre {
			if isASCIIUint(id) && len(id) > 1 && id[0] == '0' {
				return parsedSemver{}, false
			}
		}
	}
	text := m[1] + "." + m[2] + "." + m[3]
	if len(pre) > 0 {
		text += "-" + strings.Join(pre, ".")
	}
	return parsedSemver{parts: [3]string{m[1], m[2], m[3]}, pre: pre, text: text}, true
}

func normalizeSemverText(raw string) string {
	p, ok := parseSemver(raw)
	if !ok {
		return ""
	}
	return p.text
}

func compareSemver(a, b string) (int, bool) {
	pa, okA := parseSemver(a)
	pb, okB := parseSemver(b)
	if !okA || !okB {
		return 0, false
	}
	for i := range 3 {
		if d := cmpUnsignedDecimal(pa.parts[i], pb.parts[i]); d != 0 {
			return d, true
		}
	}
	if len(pa.pre) == 0 && len(pb.pre) == 0 {
		return 0, true
	}
	if len(pa.pre) == 0 {
		return 1, true
	}
	if len(pb.pre) == 0 {
		return -1, true
	}
	n := min(len(pa.pre), len(pb.pre))
	for i := range n {
		if pa.pre[i] == pb.pre[i] {
			continue
		}
		aNum := isASCIIUint(pa.pre[i])
		bNum := isASCIIUint(pb.pre[i])
		if aNum && bNum {
			return cmpUnsignedDecimal(pa.pre[i], pb.pre[i]), true
		}
		if aNum {
			return -1, true
		}
		if bNum {
			return 1, true
		}
		if pa.pre[i] < pb.pre[i] {
			return -1, true
		}
		return 1, true
	}
	return cmpInt(len(pa.pre), len(pb.pre)), true
}

func cmpInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func (c *ControlServer) Close(ctx context.Context) error {
	c.client.CloseIdleConnections()
	return c.srv.Shutdown(ctx)
}
