package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

// shellVersion is overridden at production build time via -ldflags "-X main.shellVersion=...".
var shellVersion = "0.1.0-rc1-mygo"

type desktopShell struct {
	mu           sync.Mutex
	bootWG       sync.WaitGroup
	win          *mygo.Window
	navigatedWin *mygo.Window
	pageSession  *mygo.Session
	proxy        *AuthProxy
	control      *ControlServer
	server       *RunningServer
	paths        DesktopPaths
	nodePath     string
	serverRoot   string
	runtimeSrc   string
	shellVersion string
	splashHTML   string
	downloads    map[string]string // tmpPath -> finalPath
	ready        bool
	quitting     bool
	fatalShown   bool
	cancelBoot   context.CancelFunc
}

func main() {
	for _, arg := range os.Args[1:] {
		if arg == "--self-test" {
			if err := runSelfTest(); err != nil {
				fmt.Fprintf(os.Stderr, "self-test failed: %v\n", err)
				os.Exit(1)
			}
			return
		}
	}

	mygo.App.SetName("Covel")
	if mygo.App.Version() == "" {
		mygo.App.SetVersion(shellVersion)
	}

	overrideUserData, isolated, err := ParseUserDataDirArg(os.Args[1:])
	if err != nil {
		log.Fatal(err)
	}
	if isolated {
		mygo.App.SetPath(mygo.PathUserData, overrideUserData)
	} else if !mygo.App.RequestSingleInstanceLock() {
		return
	}

	shell := &desktopShell{
		shellVersion: appShellVersion(),
		downloads:    make(map[string]string),
	}
	mygo.App.SetMenu(buildAppMenu())

	mygo.App.OnSecondInstance(func(_ []string, _ string) {
		shell.mu.Lock()
		win := shell.win
		shell.mu.Unlock()
		if win != nil {
			win.Restore()
			win.Focus()
		}
	})

	mygo.App.OnWindowAllClosed(func() {
		if runtime.GOOS != "darwin" {
			mygo.App.Quit()
		}
	})

	mygo.App.OnActivate(func(hasVisibleWindows bool) {
		if hasVisibleWindows {
			return
		}
		shell.mu.Lock()
		quitting := shell.quitting
		existing := shell.win
		splash := shell.splashHTML
		shell.mu.Unlock()
		if quitting {
			return
		}
		if existing != nil {
			existing.Restore()
			existing.Show()
			existing.Focus()
			return
		}
		shell.createMainWindow(splash)
		shell.navigateIfReady()
	})

	mygo.App.OnQuit(func() {
		shell.shutdown()
	})

	mygo.App.WhenReady(func() {
		if err := shell.start(); err != nil {
			_, labels := resolveDesktopLabels(mygo.App.Locale())
			shell.showFatalError(labels.StartupFailedTitle, err.Error())
		}
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func appShellVersion() string {
	if v := strings.TrimSpace(mygo.App.Version()); v != "" {
		return v
	}
	return shellVersion
}

func missingWebViewMessage() string {
	switch runtime.GOOS {
	case "windows":
		return "Microsoft Edge WebView2 Runtime is required to run Covel. Install WebView2 Runtime from Microsoft and launch Covel again."
	case "linux":
		return "GTK 4.14+ and WebKitGTK 6.0 (libwebkitgtk-6.0) are required to run Covel on Linux."
	default:
		return "System WebView runtime is unavailable on this machine."
	}
}

func buildAppMenu() *mygo.Menu {
	items := []*mygo.MenuItem{
		{Role: mygo.RoleEditMenu},
		{Role: mygo.RoleViewMenu},
		{Role: mygo.RoleWindowMenu},
	}
	if runtime.GOOS == "darwin" {
		items = append([]*mygo.MenuItem{{Role: mygo.RoleAppMenu}}, items...)
	}
	return mygo.NewMenu(items)
}

func (s *desktopShell) start() error {
	if !mygo.WebViewAvailable() {
		return errors.New(missingWebViewMessage())
	}

	userData, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return err
	}
	homeDir, err := mygo.App.Path(mygo.PathHome)
	if err != nil {
		homeDir, err = os.UserHomeDir()
		if err != nil {
			return err
		}
	}
	resourcesDir, _ := mygo.App.Path(mygo.PathResources)
	exePath, _ := os.Executable()
	exeDir := filepath.Dir(exePath)
	cwd, _ := os.Getwd()

	paths, err := ResolvePaths(userData, homeDir, exeDir, os.Args[1:], os.Getenv)
	if err != nil {
		return err
	}
	if paths.LegacyDataDir != "" {
		log.Printf("Detected legacy desktop data at %s; unified data dir is %s", paths.LegacyDataDir, paths.DataDir)
	}
	serverRoot, runtimeSrc, err := ResolveServerRoot(mygo.App.IsPackaged(), resourcesDir, cwd, exeDir, os.Getenv)
	if err != nil {
		return err
	}
	nodePath, err := ResolveNodeBinary(mygo.App.IsPackaged(), resourcesDir, os.Getenv)
	if err != nil {
		return err
	}

	locale, labels := resolveDesktopLabels(mygo.App.Locale())
	_, statErr := os.Stat(filepath.Join(paths.DataDir, "games.db"))
	firstRun := errors.Is(statErr, os.ErrNotExist)
	subtitle := ""
	badge := ""
	if paths.DataSource == "portable" {
		subtitle = labels.StartupPortable
		badge = labels.StartupPortableBadge
	} else if firstRun {
		subtitle = labels.StartupFirstRun
	}
	splash := buildSplashHTML(splashOptions{
		Locale:   locale,
		Title:    labels.StartupTitle,
		Hint:     labels.StartupHint,
		Subtitle: subtitle,
		Badge:    badge,
	})

	preferredPort := 0
	if paths.DataSource != "isolated" {
		preferredPort = defaultProxyPort
	}
	proxy, err := NewAuthProxy(preferredPort)
	if err != nil {
		return err
	}
	buildMeta := ReadBuildMeta(serverRoot, s.shellVersion, os.Getenv)
	control, err := NewControlServer(ControlOptions{
		Build:        buildMeta,
		ShellVersion: s.shellVersion,
		DataDir:      paths.DataDir,
		ConfigFile:   paths.UpdateConfigFile,
		OnOpenDataDir: func() error {
			return mygo.Shell.OpenPath(paths.DataDir)
		},
	})
	if err != nil {
		_ = proxy.Close(context.Background())
		return err
	}

	ctx, cancel := context.WithCancel(context.Background())
	var pageSession *mygo.Session
	if paths.DataSource == "isolated" {
		pageSession = mygo.NewEphemeralSession()
	}
	s.mu.Lock()
	s.paths = paths
	s.pageSession = pageSession
	s.nodePath = nodePath
	s.serverRoot = serverRoot
	s.runtimeSrc = runtimeSrc
	s.proxy = proxy
	s.control = control
	s.splashHTML = splash
	s.cancelBoot = cancel
	s.mu.Unlock()

	s.createMainWindow(splash)
	s.startBootAsync(ctx, s.bootBackend, func() {
		s.navigateIfReady()
	})
	return nil
}

// startBootAsync runs non-UI backend startup under bootWG and releases bootWG BEFORE any
// synchronous UI call (LoadURL / Dialog) so OnQuit->shutdown() can never deadlock.
func (s *desktopShell) startBootAsync(
	ctx context.Context,
	bootFn func(context.Context) (*RunningServer, error),
	onReady func(),
) {
	s.bootWG.Add(1)
	go func() {
		_, err := bootFn(ctx)
		s.bootWG.Done()
		if err != nil {
			if ctx.Err() == nil {
				_, labels := resolveDesktopLabels(mygo.App.Locale())
				s.showFatalError(labels.StartupFailedTitle, err.Error())
			}
			return
		}
		if onReady != nil {
			onReady()
		}
	}()
}

// claimPendingNavigation atomically pairs s.win and s.ready under s.mu so whichever arrives last
// (bootBackend or createMainWindow/OnActivate) navigates each window exactly once.
func (s *desktopShell) claimPendingNavigation() (*mygo.Window, string, *RunningServer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.quitting || !s.ready || s.win == nil || s.navigatedWin == s.win || s.proxy == nil {
		return nil, "", nil, nil
	}
	bootURL, err := s.proxy.BootstrapURL()
	if err != nil {
		return nil, "", nil, err
	}
	s.navigatedWin = s.win
	return s.win, bootURL, s.server, nil
}

func (s *desktopShell) navigateIfReady() {
	win, bootURL, srv, err := s.claimPendingNavigation()
	if err != nil {
		_, labels := resolveDesktopLabels(mygo.App.Locale())
		s.showFatalError(labels.StartupFailedTitle, err.Error())
		return
	}
	if win == nil || bootURL == "" {
		return
	}
	if err := win.Page().LoadURL(bootURL); err != nil {
		s.mu.Lock()
		stillQuitting := s.quitting
		if s.navigatedWin == win {
			s.navigatedWin = nil
		}
		s.mu.Unlock()
		if !stillQuitting {
			_, labels := resolveDesktopLabels(mygo.App.Locale())
			s.showFatalError(labels.StartupFailedTitle, err.Error())
		}
		return
	}
	if srv != nil && !srv.IsAlive() {
		s.handleUnexpectedExit(srv, "exited during navigation", "")
	}
}

func (s *desktopShell) createMainWindow(splashHTML string) *mygo.Window {
	s.mu.Lock()
	session := s.pageSession
	s.mu.Unlock()
	win := mygo.NewWindow(mygo.WindowOptions{
		Title:           "Covel",
		Width:           1280,
		Height:          840,
		MinWidth:        390,
		MinHeight:       600,
		BackgroundColor: "light-dark(#f6f7f9, #0d0f14)",
		StateKey:        "main",
		Hidden:          true,
		AutoHideMenuBar: true,
		Page:            mygo.PageOptions{Session: session},
	})
	win.OnReadyToShow(func() {
		win.Show()
	})
	win.OnClosed(func() {
		s.mu.Lock()
		if s.win == win {
			s.win = nil
		}
		if s.navigatedWin == win {
			s.navigatedWin = nil
		}
		s.mu.Unlock()
	})

	page := win.Page()
	page.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if e.URL == "" || e.URL == "about:blank" {
			return
		}
		s.mu.Lock()
		proxy := s.proxy
		s.mu.Unlock()
		if proxy != nil && IsAppOriginURL(e.URL, proxy.Origin()) {
			return
		}
		e.PreventDefault()
		openExternalSafely(e.URL)
	})
	page.SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
		openExternalSafely(req.URL)
		return nil
	})
	// Allow only microphone capture for optional STT on Covel's own loopback origin.
	page.SetPermissionHandler(func(req mygo.PermissionRequest) bool {
		s.mu.Lock()
		proxy := s.proxy
		s.mu.Unlock()
		if proxy == nil || !IsAppOriginURL(req.Origin, proxy.Origin()) {
			return false
		}
		return len(req.Permissions) == 1 && req.Permissions[0] == mygo.PermissionMicrophone
	})
	// Write downloads to a sibling temp file first because MyGo removes the target path before
	// writing; atomic rename on completion guarantees existing save backups are never lost on failure.
	page.OnWillDownload(func(e *mygo.DownloadEvent) {
		chosen, err := mygo.Dialog.Save(mygo.SaveDialogOptions{
			Parent:      win,
			DefaultPath: e.Path,
		})
		if err != nil || chosen == "" {
			e.PreventDefault()
			return
		}
		tmpPath, err := stageTempDownloadPath(chosen)
		if err != nil {
			e.PreventDefault()
			return
		}
		s.trackPendingDownload(tmpPath, chosen)
		e.Path = tmpPath
	})
	page.OnDownloadDone(func(d *mygo.Download) {
		finalPath, tracked := s.popPendingDownload(d.Path)
		if !tracked {
			return
		}
		if err := finalizeDownload(d.Path, finalPath, d.Err); err != nil && !errors.Is(err, mygo.ErrDownloadCanceled) {
			go func(errMsg string) {
				_, _ = mygo.Dialog.Message(mygo.MessageOptions{
					Parent:  win,
					Type:    mygo.MessageError,
					Title:   "Export failed",
					Message: "Could not save file",
					Detail:  errMsg,
				})
			}(err.Error())
		}
	})
	page.LoadHTML(splashHTML, "")

	s.mu.Lock()
	s.win = win
	s.mu.Unlock()
	return win
}

func stageTempDownloadPath(finalPath string) (string, error) {
	suffix, err := randomHex(8)
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(finalPath), ".covel-dl-"+suffix+".tmp"), nil
}

// finalizeDownload commits a completed temp download into finalPath or removes ONLY the temp file on failure.
func finalizeDownload(tmpPath, finalPath string, dlErr error) error {
	if dlErr != nil {
		_ = os.Remove(tmpPath)
		return dlErr
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func (s *desktopShell) trackPendingDownload(tmpPath, finalPath string) {
	s.mu.Lock()
	if s.downloads == nil {
		s.downloads = make(map[string]string)
	}
	s.downloads[tmpPath] = finalPath
	s.mu.Unlock()
}

func (s *desktopShell) popPendingDownload(tmpPath string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	finalPath, ok := s.downloads[tmpPath]
	if ok {
		delete(s.downloads, tmpPath)
	}
	return finalPath, ok
}

// bootBackend performs only non-UI backend startup/verification and atomically commits upstream + ready state.
func (s *desktopShell) bootBackend(ctx context.Context) (*RunningServer, error) {
	srv, err := s.launchAndVerify(ctx)
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	if s.quitting || ctx.Err() != nil {
		s.mu.Unlock()
		_ = srv.Stop(3 * time.Second)
		return nil, context.Canceled
	}
	if !srv.IsAlive() {
		s.mu.Unlock()
		return nil, errors.New("covel server exited before activation")
	}
	if err := s.proxy.SetUpstream(srv.URL, srv.Token); err != nil {
		s.mu.Unlock()
		_ = srv.Stop(3 * time.Second)
		return nil, err
	}
	s.server = srv
	s.ready = true
	s.mu.Unlock()
	return srv, nil
}

func (s *desktopShell) launchAndVerify(ctx context.Context) (*RunningServer, error) {
	s.mu.Lock()
	if s.quitting {
		s.mu.Unlock()
		return nil, context.Canceled
	}
	opts := StartServerOptions{
		NodePath:      s.nodePath,
		ServerRoot:    s.serverRoot,
		DataDir:       s.paths.DataDir,
		ShellVersion:  s.shellVersion,
		RuntimeSource: s.runtimeSrc,
		ControlURL:    s.control.URL(),
		ControlToken:  s.control.Token(),
		OnExit:        s.handleUnexpectedExit,
	}
	if s.paths.DataSource != "portable" {
		if cacheDir, err := EnsureManagedCompileCache(s.paths.CompileCacheRoot, s.shellVersion); err == nil {
			opts.CompileCache = cacheDir
		}
	}
	s.mu.Unlock()

	srv, err := StartCovelServer(ctx, opts)
	if err != nil {
		return nil, err
	}
	if err := srv.VerifyReady(ctx); err != nil {
		_ = srv.Stop(3 * time.Second)
		return nil, err
	}
	return srv, nil
}

func (s *desktopShell) handleUnexpectedExit(exited *RunningServer, reason, stderr string) {
	s.mu.Lock()
	if s.quitting || !s.ready || s.server != exited {
		s.mu.Unlock()
		return
	}
	s.server = nil
	s.ready = false
	proxy := s.proxy
	s.mu.Unlock()

	if proxy != nil {
		proxy.ClearUpstream()
	}
	_, labels := resolveDesktopLabels(mygo.App.Locale())
	msg := strings.ReplaceAll(labels.ServerExitedMessage, "{code}", reason)
	if stderr != "" {
		msg = msg + "\n\n" + stderr
	}
	s.showFatalError(labels.ServerExitedTitle, msg)
}

func (s *desktopShell) showFatalError(title, detail string) {
	s.mu.Lock()
	if s.quitting || s.fatalShown {
		s.mu.Unlock()
		return
	}
	s.fatalShown = true
	win := s.win
	s.mu.Unlock()

	if win != nil {
		loc, _ := resolveDesktopLabels(mygo.App.Locale())
		win.Page().LoadHTML(buildSplashHTML(splashOptions{
			Locale:   loc,
			Title:    title,
			ErrTitle: title,
			ErrText:  detail,
		}), "")
		win.Show()
		_, _ = mygo.Dialog.Message(mygo.MessageOptions{
			Parent:  win,
			Type:    mygo.MessageError,
			Title:   title,
			Message: title,
			Detail:  detail,
		})
	} else {
		mygo.Dialog.Error(title, detail)
	}
	mygo.App.Quit()
}

func (s *desktopShell) shutdown() {
	s.mu.Lock()
	if s.quitting {
		s.mu.Unlock()
		return
	}
	s.quitting = true
	cancel := s.cancelBoot
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	// Safe to wait: bootWG only wraps non-UI backend startup/verification and releases before LoadURL/Dialog.
	s.bootWG.Wait()

	s.mu.Lock()
	srv := s.server
	proxy := s.proxy
	control := s.control
	pendingTmp := make([]string, 0, len(s.downloads))
	for tmp := range s.downloads {
		pendingTmp = append(pendingTmp, tmp)
	}
	s.downloads = nil
	s.server = nil
	s.mu.Unlock()

	for _, tmp := range pendingTmp {
		_ = os.Remove(tmp)
	}
	if srv != nil {
		_ = srv.Stop(5 * time.Second)
	}
	if proxy != nil {
		ctx, stopCtx := context.WithTimeout(context.Background(), 2*time.Second)
		_ = proxy.Close(ctx)
		stopCtx()
	}
	if control != nil {
		ctx, stopCtx := context.WithTimeout(context.Background(), 2*time.Second)
		_ = control.Close(ctx)
		stopCtx()
	}
}

func openExternalSafely(rawURL string) {
	if IsAllowedExternalURL(rawURL) {
		_ = mygo.Shell.OpenExternal(rawURL)
	}
}

// runSelfTest boots the real Node 26 server behind AuthProxy and ControlServer in a temp data dir
// and verifies auth boundaries, bootstrap cookie exchange, /start metadata, and clean shutdown.
// Note: this validates the dev/unpacked runtime layout; full packaged bundle smoke tests require `mygo build`.
func runSelfTest() error {
	t0 := time.Now()
	cwd, _ := os.Getwd()
	exePath, _ := os.Executable()
	exeDir := filepath.Dir(exePath)
	resourcesDir := filepath.Join(exeDir, "resources")

	serverRoot, runtimeSrc, err := ResolveServerRoot(false, resourcesDir, cwd, exeDir, os.Getenv)
	if err != nil {
		return err
	}
	nodePath, err := ResolveNodeBinary(false, resourcesDir, os.Getenv)
	if err != nil {
		return err
	}
	tmpDir, err := os.MkdirTemp("", "covel-mygo-selftest-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmpDir)

	proxy, err := NewAuthProxy()
	if err != nil {
		return err
	}
	defer proxy.Close(context.Background())

	buildMeta := ReadBuildMeta(serverRoot, shellVersion, os.Getenv)
	control, err := NewControlServer(ControlOptions{
		Build:        buildMeta,
		ShellVersion: shellVersion,
		DataDir:      tmpDir,
		Getenv: func(k string) string {
			if k == "COVEL_NO_UPDATE_CHECK" {
				return "1"
			}
			return os.Getenv(k)
		},
	})
	if err != nil {
		return err
	}
	defer control.Close(context.Background())

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	srv, err := StartCovelServer(ctx, StartServerOptions{
		NodePath:      nodePath,
		ServerRoot:    serverRoot,
		DataDir:       tmpDir,
		ShellVersion:  shellVersion,
		RuntimeSource: runtimeSrc,
		ControlURL:    control.URL(),
		ControlToken:  control.Token(),
	})
	if err != nil {
		return err
	}
	defer srv.Stop(5 * time.Second)

	if err := srv.VerifyReady(ctx); err != nil {
		return err
	}
	if err := proxy.SetUpstream(srv.URL, srv.Token); err != nil {
		return err
	}

	plainClient := &http.Client{Timeout: 5 * time.Second}
	res, err := plainClient.Get(proxy.Origin() + "/start?language=en")
	if err != nil {
		return err
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		return fmt.Errorf("expected 401 without cookie, got %d", res.StatusCode)
	}

	jar, _ := cookiejar.New(nil)
	authed := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	bootURL, err := proxy.BootstrapURL()
	if err != nil {
		return err
	}
	res, err = authed.Get(bootURL)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("bootstrap -> / returned HTTP %d", res.StatusCode)
	}

	res, err = plainClient.Get(bootURL)
	if err != nil {
		return err
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		return fmt.Errorf("expected 401 on replayed bootstrap token, got %d", res.StatusCode)
	}

	res, err = authed.Get(proxy.Origin() + "/start?language=en")
	if err != nil {
		return err
	}
	var start struct {
		Worlds []any `json:"worlds"`
		Build  struct {
			Version        string `json:"version"`
			ShellVersion   string `json:"shellVersion"`
			CanOpenDataDir bool   `json:"canOpenDataDir"`
		} `json:"build"`
	}
	err = json.NewDecoder(res.Body).Decode(&start)
	_ = res.Body.Close()
	if err != nil || res.StatusCode != http.StatusOK {
		return fmt.Errorf("/start via proxy failed (status=%d, err=%v)", res.StatusCode, err)
	}
	if len(start.Worlds) == 0 || start.Build.ShellVersion != shellVersion || !start.Build.CanOpenDataDir {
		return fmt.Errorf("unexpected /start payload: %+v", start.Build)
	}

	fmt.Printf("self-test OK in %dms (worlds=%d, version=%s, shell=%s, canOpenDataDir=%v)\n",
		time.Since(t0).Milliseconds(), len(start.Worlds), start.Build.Version, start.Build.ShellVersion, start.Build.CanOpenDataDir)
	return nil
}
