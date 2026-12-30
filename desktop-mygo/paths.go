package main

import (
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// DesktopPaths mirrors desktop/src/paths.ts so CLI, Electron, and MyGo share ~/.covel by default.
type DesktopPaths struct {
	DataDir          string
	DataSource       string // isolated | env | portable | home
	RuntimeDir       string
	CompileCacheRoot string
	UpdateConfigFile string
	LegacyDataDir    string
}

// ParseUserDataDirArg extracts and validates an explicit --user-data-dir flag.
func ParseUserDataDirArg(args []string) (string, bool, error) {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--user-data-dir" {
			if i+1 >= len(args) {
				return "", true, fmt.Errorf("--user-data-dir requires a directory path")
			}
			val := strings.TrimSpace(args[i+1])
			if val == "" || strings.HasPrefix(val, "-") {
				return "", true, fmt.Errorf("invalid --user-data-dir value: %q", args[i+1])
			}
			abs, err := filepath.Abs(val)
			return abs, true, err
		}
		if after, ok := strings.CutPrefix(arg, "--user-data-dir="); ok {
			val := strings.TrimSpace(after)
			if val == "" || strings.HasPrefix(val, "-") {
				return "", true, fmt.Errorf("invalid --user-data-dir value: %q", after)
			}
			abs, err := filepath.Abs(val)
			return abs, true, err
		}
	}
	return "", false, nil
}

// canonicalPath mirrors desktop/src/paths.ts: resolves existing paths via EvalSymlinks, and
// follows dangling symlinks via Lstat+Readlink (capped at 16 symlink hops, unlimited parent depth).
func canonicalPath(p string) string {
	cur, err := filepath.Abs(p)
	if err != nil {
		cur = filepath.Clean(p)
	}
	var tail []string
	hops := 0
	for {
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				real = filepath.Join(real, tail[i])
			}
			return real
		}
		if hops < 16 {
			if info, err := os.Lstat(cur); err == nil && info.Mode()&os.ModeSymlink != 0 {
				if linkTarget, err := os.Readlink(cur); err == nil {
					hops++
					if !filepath.IsAbs(linkTarget) {
						linkTarget = filepath.Join(filepath.Dir(cur), linkTarget)
					}
					cur = filepath.Clean(linkTarget)
					continue
				}
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			for i := len(tail) - 1; i >= 0; i-- {
				cur = filepath.Join(cur, tail[i])
			}
			return cur
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func isNestedRel(rel string) bool {
	if rel == "" || rel == "." || rel == ".." {
		return false
	}
	if filepath.IsAbs(rel) {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func rawOverlap(a, b string) bool {
	left := strings.ToLower(filepath.Clean(a))
	right := strings.ToLower(filepath.Clean(b))
	if left == right {
		return true
	}
	if rel, err := filepath.Rel(left, right); err == nil && isNestedRel(rel) {
		return true
	}
	if rel, err := filepath.Rel(right, left); err == nil && isNestedRel(rel) {
		return true
	}
	return false
}

// PathsOverlap reports whether two paths (or their canonical/dangling-symlink targets) are identical or nested.
func PathsOverlap(a, b string) bool {
	absA, _ := filepath.Abs(a)
	absB, _ := filepath.Abs(b)
	return rawOverlap(absA, absB) || rawOverlap(canonicalPath(absA), canonicalPath(absB))
}

// ResolvePaths computes Covel desktop storage paths while ensuring player data never overlaps runtime/cache dirs.
func ResolvePaths(userData, homeDir, exeDir string, args []string, getenv func(string) string) (DesktopPaths, error) {
	override, isolated, err := ParseUserDataDirArg(args)
	if err != nil {
		return DesktopPaths{}, err
	}
	if isolated {
		userData = override
	}
	absUserData, err := filepath.Abs(userData)
	if err != nil {
		return DesktopPaths{}, err
	}
	absHome, err := filepath.Abs(homeDir)
	if err != nil {
		return DesktopPaths{}, err
	}

	var dataDir, dataSource string
	if isolated {
		dataDir = filepath.Join(absUserData, "data")
		dataSource = "isolated"
	} else if envHome := strings.TrimSpace(getenv("COVEL_HOME")); envHome != "" {
		dataDir, err = filepath.Abs(envHome)
		if err != nil {
			return DesktopPaths{}, err
		}
		dataSource = "env"
	} else if portableData := detectPortableDataDir(exeDir, getenv); portableData != "" {
		dataDir = portableData
		dataSource = "portable"
	} else {
		dataDir = filepath.Join(absHome, ".covel")
		dataSource = "home"
	}

	runtimeDir := filepath.Join(absUserData, "runtime")
	compileCacheRoot := filepath.Join(absUserData, "compile-cache")
	if PathsOverlap(dataDir, runtimeDir) || PathsOverlap(dataDir, compileCacheRoot) {
		return DesktopPaths{}, fmt.Errorf("player data directory (%s) must not overlap app runtime/cache directories", dataDir)
	}

	legacyCandidate := filepath.Join(absUserData, "data")
	legacyDataDir := ""
	if dataSource == "home" && !PathsOverlap(legacyCandidate, dataDir) {
		_, hasLegacy := os.Stat(filepath.Join(legacyCandidate, "games.db"))
		_, hasUnified := os.Stat(filepath.Join(dataDir, "games.db"))
		if hasLegacy == nil && os.IsNotExist(hasUnified) {
			legacyDataDir = legacyCandidate
		}
	}

	return DesktopPaths{
		DataDir:          dataDir,
		DataSource:       dataSource,
		RuntimeDir:       runtimeDir,
		CompileCacheRoot: compileCacheRoot,
		UpdateConfigFile: filepath.Join(dataDir, "update.json"),
		LegacyDataDir:    legacyDataDir,
	}, nil
}

func detectPortableDataDir(exeDir string, getenv func(string) string) string {
	var candidates []string
	if envDir := strings.TrimSpace(getenv("PORTABLE_EXECUTABLE_DIR")); envDir != "" {
		candidates = append(candidates, envDir)
	}
	// Only probe exeDir/covel-data on Windows (macOS .app/Contents/MacOS should not hold user data).
	if runtime.GOOS == "windows" && strings.TrimSpace(exeDir) != "" {
		candidates = append(candidates, strings.TrimSpace(exeDir))
	}
	for _, base := range candidates {
		candidate := filepath.Join(base, "covel-data")
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			if abs, err := filepath.Abs(candidate); err == nil {
				return abs
			}
			return candidate
		}
	}
	return ""
}

// EnsureManagedCompileCache creates a non-symlink compile cache directory under root.
func EnsureManagedCompileCache(root, key string) (string, error) {
	if root == "" || key == "" {
		return "", nil
	}
	if info, err := os.Lstat(root); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("compile cache root must not be a symlink: %s", root)
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return "", err
	}
	safeKey := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, key)
	target := filepath.Join(root, safeKey)
	if info, err := os.Lstat(target); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("compile cache dir must not be a symlink: %s", target)
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		return "", err
	}
	return target, nil
}

func hasCovelServerEntry(dir string) bool {
	if dir == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(dir, "web", "serve.ts"))
	return err == nil
}

// ResolveServerRoot locates either the packaged app-server or the repo checkout in dev mode.
func ResolveServerRoot(packaged bool, resourcesDir, cwd, exeDir string, getenv func(string) string) (string, string, error) {
	if envRoot := strings.TrimSpace(getenv("COVEL_SERVER_ROOT")); envRoot != "" {
		abs, err := filepath.Abs(envRoot)
		if err != nil {
			return "", "", err
		}
		if hasCovelServerEntry(abs) {
			return abs, "", nil
		}
		return "", "", fmt.Errorf("COVEL_SERVER_ROOT does not contain web/serve.ts: %s", abs)
	}

	bundled := filepath.Join(resourcesDir, "app-server")
	if hasCovelServerEntry(bundled) {
		return bundled, "bundled", nil
	}
	if packaged {
		return "", "", fmt.Errorf("bundled app-server missing at %s", bundled)
	}

	for _, start := range []string{cwd, exeDir} {
		if start == "" {
			continue
		}
		cur, err := filepath.Abs(start)
		if err != nil {
			continue
		}
		for range 5 {
			if hasCovelServerEntry(cur) {
				return cur, "", nil
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
		}
	}
	return "", "", fmt.Errorf("could not locate Covel web/serve.ts (set COVEL_SERVER_ROOT or run from repo)")
}

// ResolveNodeBinary finds COVEL_NODE_PATH, the bundled runtime helper (fail-closed when packaged), or PATH in dev.
func ResolveNodeBinary(packaged bool, resourcesDir string, getenv func(string) string) (string, error) {
	if envNode := strings.TrimSpace(getenv("COVEL_NODE_PATH")); envNode != "" {
		info, err := os.Stat(envNode)
		if err != nil {
			return "", fmt.Errorf("COVEL_NODE_PATH not found: %w", err)
		}
		if info.IsDir() {
			return "", fmt.Errorf("COVEL_NODE_PATH points to a directory: %s", envNode)
		}
		return envNode, nil
	}

	name := "node"
	if runtime.GOOS == "windows" {
		name = "node.exe"
	}
	bundled := filepath.Join(resourcesDir, "runtime", name)
	if info, err := os.Stat(bundled); err == nil && !info.IsDir() {
		return bundled, nil
	}
	if packaged {
		// Fail closed in packaged builds so we never run an untrusted or incompatible PATH node binary.
		return "", fmt.Errorf("bundled Node runtime missing at %s", bundled)
	}

	found, err := exec.LookPath("node")
	if err != nil {
		return "", fmt.Errorf("node runtime not found on PATH: %w", err)
	}
	return found, nil
}

// IsAppOriginURL reports whether raw (or its unwrapped blob: inner URL) targets the exact http loopback origin.
func IsAppOriginURL(raw, appOrigin string) bool {
	target, err := url.Parse(raw)
	if err != nil {
		return false
	}
	if strings.EqualFold(target.Scheme, "blob") {
		if target.Opaque == "" {
			return false
		}
		target, err = url.Parse(target.Opaque)
		if err != nil {
			return false
		}
	}
	if target.Scheme != "http" || target.User != nil {
		return false
	}
	expected, err := url.Parse(appOrigin)
	if err != nil || expected.Scheme != "http" {
		return false
	}
	return strings.EqualFold(target.Host, expected.Host)
}

// IsAllowedExternalURL allows only http(s) URLs with a host to be handed to the OS browser.
func IsAllowedExternalURL(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return false
	}
	return parsed.Scheme == "https" || parsed.Scheme == "http"
}

func isPrivateOrLoopbackHost(hostname string) bool {
	h := strings.ToLower(strings.Trim(hostname, "[]"))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		return true
	}
	if addr, err := netip.ParseAddr(h); err == nil {
		addr = addr.Unmap()
		if addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsUnspecified() {
			return true
		}
		// Carrier-grade NAT 100.64.0.0/10
		if addr.Is4() {
			b := addr.As4()
			if b[0] == 100 && b[1] >= 64 && b[1] <= 127 {
				return true
			}
		}
		return false
	}
	return false
}

// ValidateCustomUpdateURL mirrors desktop/src/paths.ts: strict public HTTPS URL without credentials, query, or fragment.
func ValidateCustomUpdateURL(raw string, allowHTTPForTests bool) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", false
	}
	okProto := parsed.Scheme == "https" || (allowHTTPForTests && parsed.Scheme == "http")
	if !okProto {
		return "", false
	}
	if !allowHTTPForTests && isPrivateOrLoopbackHost(parsed.Hostname()) {
		return "", false
	}
	cleanPath := strings.TrimRight(parsed.Path, "/")
	return fmt.Sprintf("%s://%s%s", parsed.Scheme, parsed.Host, cleanPath), true
}
