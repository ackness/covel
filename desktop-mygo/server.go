package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	maxStartupLogBytes = 16 * 1024
	maxRuntimeLogBytes = 4 * 1024
	serverStartTimeout = 15 * time.Second
)

var readyLineRe = regexp.MustCompile(`^http://localhost:(\d+)$`)

type StartServerOptions struct {
	NodePath      string
	ServerRoot    string
	DataDir       string
	CompileCache  string
	ShellVersion  string
	RuntimeSource string
	ControlURL    string
	ControlToken  string
	OnExit        func(srv *RunningServer, reason string, stderr string)
}

type RunningServer struct {
	URL     string
	Port    int
	Token   string
	DataDir string

	cmd      *exec.Cmd
	stdin    io.WriteCloser
	procHook *platformProcHook
	doneCh   chan struct{}

	mu       sync.Mutex
	stopping bool
	exited   bool
	stderr   string
}

// appendBounded trims from the front while preserving valid UTF-8 rune boundaries.
func appendBounded(prev, chunk string, limit int) string {
	combined := prev + chunk
	if len(combined) <= limit {
		return combined
	}
	start := len(combined) - limit
	for start < len(combined) && !utf8.RuneStart(combined[start]) {
		start++
	}
	return combined[start:]
}

// StartCovelServer spawns web/serve.ts with --port 0 (OS-assigned ephemeral port, zero TOCTOU race).
func StartCovelServer(ctx context.Context, opts StartServerOptions) (*RunningServer, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	packsDir := filepath.Join(opts.DataDir, "packs")
	if err := os.MkdirAll(packsDir, 0o755); err != nil {
		return nil, err
	}
	token, err := randomHex(24)
	if err != nil {
		return nil, err
	}

	env := filteredEnviron("COVEL_HEALTH_FILE")
	env = append(env,
		"COVEL_PASSWORD="+token,
		"COVEL_EXIT_ON_STDIN_EOF=1",
		"COVEL_SHELL_VERSION="+opts.ShellVersion,
		"COVEL_DATA_DIR="+opts.DataDir,
	)
	if opts.RuntimeSource == "bundled" || opts.RuntimeSource == "updated" {
		env = append(env, "COVEL_RUNTIME_SOURCE="+opts.RuntimeSource)
	}
	if opts.ControlURL != "" && opts.ControlToken != "" {
		env = append(env,
			"COVEL_DESKTOP_CONTROL_URL="+opts.ControlURL,
			"COVEL_DESKTOP_CONTROL_TOKEN="+opts.ControlToken,
		)
	}
	if opts.CompileCache != "" && os.Getenv("NODE_COMPILE_CACHE") == "" {
		env = append(env, "NODE_COMPILE_CACHE="+opts.CompileCache)
	}

	cmd := exec.Command(
		opts.NodePath,
		filepath.Join(opts.ServerRoot, "web", "serve.ts"),
		"--host", "127.0.0.1",
		"--port", "0",
		"--games", filepath.Join(opts.DataDir, "games.db"),
		"--models", filepath.Join(opts.DataDir, "models.json"),
		"--packs", packsDir,
	)
	cmd.Dir = opts.ServerRoot
	cmd.Env = env
	configureServerCmd(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, err
	}

	rs := &RunningServer{
		Token:    token,
		DataDir:  opts.DataDir,
		cmd:      cmd,
		stdin:    stdin,
		procHook: attachChildLifecycle(cmd),
		doneCh:   make(chan struct{}),
	}

	readyCh := make(chan int, 1)
	readyClosed := make(chan struct{})
	var readyOnce sync.Once
	var pipesWG sync.WaitGroup
	pipesWG.Add(2)

	// Drain stdout continuously; capture the OS-assigned port from `http://localhost:<port>`.
	go func() {
		defer pipesWG.Done()
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 4096), 64*1024)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if m := readyLineRe.FindStringSubmatch(line); m != nil {
				if p, convErr := strconv.Atoi(m[1]); convErr == nil && p > 0 {
					readyOnce.Do(func() {
						readyCh <- p
						close(readyClosed)
					})
				}
			}
		}
	}()

	// Drain stderr into a bounded UTF-8-safe buffer until EOF.
	go func() {
		defer pipesWG.Done()
		buf := make([]byte, 4096)
		for {
			n, readErr := stderr.Read(buf)
			if n > 0 {
				rs.mu.Lock()
				limit := maxRuntimeLogBytes
				select {
				case <-readyClosed:
				default:
					limit = maxStartupLogBytes
				}
				rs.stderr = appendBounded(rs.stderr, string(buf[:n]), limit)
				rs.mu.Unlock()
			}
			if readErr != nil {
				return
			}
		}
	}()

	// Per os/exec contract, drain StdoutPipe/StderrPipe to EOF BEFORE calling cmd.Wait()
	// so startup error output is never truncated by Wait closing the pipe fds.
	var waitErr error
	go func() {
		pipesWG.Wait()
		waitErr = cmd.Wait()
		rs.procHook.close()
		rs.mu.Lock()
		rs.exited = true
		stopping := rs.stopping
		logTail := strings.TrimSpace(rs.stderr)
		rs.mu.Unlock()
		close(rs.doneCh)
		if !stopping && opts.OnExit != nil {
			select {
			case <-readyClosed:
				reason := "code 0"
				if waitErr != nil {
					reason = waitErr.Error()
				}
				opts.OnExit(rs, reason, logTail)
			default:
			}
		}
	}()

	timer := time.NewTimer(serverStartTimeout)
	defer timer.Stop()

	select {
	case port := <-readyCh:
		rs.Port = port
		rs.URL = fmt.Sprintf("http://127.0.0.1:%d", port)
		return rs, nil
	case <-rs.doneCh:
		rs.mu.Lock()
		logTail := strings.TrimSpace(rs.stderr)
		rs.mu.Unlock()
		return nil, fmt.Errorf("covel server exited early (%v): %s", waitErr, logTail)
	case <-timer.C:
		_ = rs.Stop(3 * time.Second)
		rs.mu.Lock()
		logTail := strings.TrimSpace(rs.stderr)
		rs.mu.Unlock()
		return nil, fmt.Errorf("covel server timed out waiting for ready URL: %s", logTail)
	case <-ctx.Done():
		_ = rs.Stop(3 * time.Second)
		return nil, ctx.Err()
	}
}

func (s *RunningServer) IsAlive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.stopping && !s.exited
}

func (s *RunningServer) Stop(timeout time.Duration) error {
	s.mu.Lock()
	if s.exited {
		s.mu.Unlock()
		return nil
	}
	s.stopping = true
	s.mu.Unlock()

	// Closing stdin triggers COVEL_EXIT_ON_STDIN_EOF=1 cleanly on Windows, macOS, and Linux.
	if s.stdin != nil {
		_ = s.stdin.Close()
	}
	signalServerGraceful(s.cmd)

	select {
	case <-s.doneCh:
		return nil
	case <-time.After(timeout):
		if s.cmd.Process != nil {
			_ = s.cmd.Process.Kill()
		}
		<-s.doneCh
		return nil
	}
}

// VerifyReady mirrors desktop/src/main.ts's startup healthchecks (/healthz, /, /start?language=en).
func (s *RunningServer) VerifyReady(ctx context.Context) error {
	client := &http.Client{Timeout: 5 * time.Second}
	auth := "Basic " + base64.StdEncoding.EncodeToString([]byte(":"+s.Token))

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL+"/healthz", nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	var health struct {
		OK bool `json:"ok"`
	}
	err = json.NewDecoder(resp.Body).Decode(&health)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || err != nil || !health.OK {
		return fmt.Errorf("/healthz check failed (status=%d, ok=%v, err=%v)", resp.StatusCode, health.OK, err)
	}

	req, err = http.NewRequestWithContext(ctx, http.MethodGet, s.URL+"/", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", auth)
	resp, err = client.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("app shell returned HTTP %d", resp.StatusCode)
	}

	req, err = http.NewRequestWithContext(ctx, http.MethodGet, s.URL+"/start?language=en", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", auth)
	resp, err = client.Do(req)
	if err != nil {
		return err
	}
	var start struct {
		Worlds []any          `json:"worlds"`
		Build  map[string]any `json:"build"`
	}
	err = json.NewDecoder(resp.Body).Decode(&start)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || err != nil {
		return fmt.Errorf("/start returned HTTP %d (err=%v)", resp.StatusCode, err)
	}
	if start.Worlds == nil || start.Build == nil {
		return errors.New("/start returned invalid payload")
	}
	return nil
}

func filteredEnviron(dropKeys ...string) []string {
	drop := make(map[string]struct{}, len(dropKeys))
	for _, k := range dropKeys {
		drop[strings.ToUpper(k)] = struct{}{}
	}
	raw := os.Environ()
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		k, _, _ := strings.Cut(entry, "=")
		if _, skip := drop[strings.ToUpper(k)]; skip {
			continue
		}
		out = append(out, entry)
	}
	return out
}
