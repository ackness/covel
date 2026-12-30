package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	authBootstrapPath  = "/_covel_auth"
	desktopCookiePref  = "covel_desktop_session_"
	bootstrapTokenTTL  = 60 * time.Second
	maxBootstrapTokens = 8
	defaultProxyPort   = 43197
)

type bootstrapEntry struct {
	token   string
	expires time.Time
}

// AuthProxy exposes a loopback origin for the WebView and authenticates it with a single-use
// bootstrap token exchanged for an HttpOnly SameSite=Strict cookie before injecting Basic Auth
// upstream to web/serve.ts. Each proxy instance uses a unique cookie name so parallel instances
// on 127.0.0.1 (including Windows WebView2 profiles) never overwrite each other's session cookie.
type AuthProxy struct {
	ln            net.Listener
	srv           *http.Server
	host          string
	origin        string
	cookieName    string
	sessionSecret string

	mu       sync.RWMutex
	upstream *upstreamTarget
	tokens   []bootstrapEntry
}

type upstreamTarget struct {
	target     *url.URL
	authHeader string
	proxy      *httputil.ReverseProxy
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// NewAuthProxy starts the loopback reverse proxy, trying preferredPort first (if > 0) before falling back to :0.
func NewAuthProxy(preferredPort ...int) (*AuthProxy, error) {
	secret, err := randomHex(32)
	if err != nil {
		return nil, err
	}
	cookieID, err := randomHex(6)
	if err != nil {
		return nil, err
	}

	var ln net.Listener
	if len(preferredPort) > 0 && preferredPort[0] > 0 {
		ln, _ = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", preferredPort[0]))
	}
	if ln == nil {
		ln, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
	}

	host := ln.Addr().String()
	p := &AuthProxy{
		ln:            ln,
		host:          host,
		origin:        "http://" + host,
		cookieName:    desktopCookiePref + cookieID,
		sessionSecret: secret,
	}
	p.srv = &http.Server{
		Handler:           p,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	go func() {
		_ = p.srv.Serve(ln)
	}()
	return p, nil
}

func (p *AuthProxy) Origin() string {
	return p.origin
}

func (p *AuthProxy) CookieName() string {
	return p.cookieName
}

func (p *AuthProxy) SetUpstream(rawURL, token string) error {
	target, err := url.Parse(rawURL)
	if err != nil {
		return err
	}
	authHeader := "Basic " + base64.StdEncoding.EncodeToString([]byte(":"+token))
	rp := &httputil.ReverseProxy{
		// FlushInterval -1 disables buffering so Covel's SSE turn stream reaches the WebView immediately.
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.Host = target.Host
			pr.Out.Header.Set("Authorization", authHeader)
			stripCookiePrefix(pr.Out, desktopCookiePref)
		},
		// Block any upstream 3xx redirect pointing outside the desktop proxy origin (guards WebView2 3xx bypass).
		ModifyResponse: func(resp *http.Response) error {
			if resp.StatusCode >= 300 && resp.StatusCode < 400 {
				locs := resp.Header.Values("Location")
				blocked := len(locs) > 1
				if !blocked && len(locs) == 1 {
					if loc := strings.TrimSpace(locs[0]); loc != "" {
						base, _ := url.Parse(p.origin)
						resolved, err := base.Parse(loc)
						blocked = err != nil || !IsAppOriginURL(resolved.String(), p.origin)
					}
				}
				if blocked {
					resp.Header.Del("Location")
					resp.Header.Del("Set-Cookie")
					resp.Header.Del("Transfer-Encoding")
					resp.Header.Del("Content-Encoding")
					resp.Header.Set("Cache-Control", "no-store")
					resp.Header.Set("Content-Length", "0")
					resp.StatusCode = http.StatusForbidden
					resp.Status = "403 Forbidden"
					resp.ContentLength = 0
					_ = resp.Body.Close()
					resp.Body = http.NoBody
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() != nil {
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Covel backend unavailable", http.StatusBadGateway)
		},
	}

	p.mu.Lock()
	p.upstream = &upstreamTarget{target: target, authHeader: authHeader, proxy: rp}
	p.mu.Unlock()
	return nil
}

func (p *AuthProxy) ClearUpstream() {
	p.mu.Lock()
	p.upstream = nil
	p.mu.Unlock()
}

// BootstrapURL mints a single-use URL that establishes the HttpOnly session cookie and redirects to /.
func (p *AuthProxy) BootstrapURL() (string, error) {
	tok, err := randomHex(32)
	if err != nil {
		return "", err
	}
	now := time.Now()
	p.mu.Lock()
	kept := p.tokens[:0]
	for _, entry := range p.tokens {
		if now.Before(entry.expires) {
			kept = append(kept, entry)
		}
	}
	// FIFO eviction: drop oldest entry when full so freshly minted tokens are never evicted.
	if len(kept) >= maxBootstrapTokens {
		kept = kept[len(kept)-maxBootstrapTokens+1:]
	}
	p.tokens = append(kept, bootstrapEntry{token: tok, expires: now.Add(bootstrapTokenTTL)})
	p.mu.Unlock()
	return fmt.Sprintf("%s%s?t=%s", p.origin, authBootstrapPath, tok), nil
}

func (p *AuthProxy) consumeBootstrapToken(candidate string) bool {
	if len(candidate) != 64 {
		return false
	}
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	matchedIdx := -1
	kept := p.tokens[:0]
	for _, entry := range p.tokens {
		if !now.Before(entry.expires) {
			continue
		}
		if matchedIdx < 0 && subtle.ConstantTimeCompare([]byte(candidate), []byte(entry.token)) == 1 {
			matchedIdx = len(kept)
			continue
		}
		kept = append(kept, entry)
	}
	p.tokens = kept
	return matchedIdx >= 0
}

func (p *AuthProxy) hasValidSession(r *http.Request) bool {
	c, err := r.Cookie(p.cookieName)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(c.Value), []byte(p.sessionSecret)) == 1
}

func (p *AuthProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Strict Host validation defends against DNS rebinding on loopback.
	if !strings.EqualFold(r.Host, p.host) {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	if r.URL.Path == authBootstrapPath {
		if r.Method != http.MethodGet {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if sfs := r.Header.Get("Sec-Fetch-Site"); sfs != "" && sfs != "none" && sfs != "same-origin" {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		if !p.consumeBootstrapToken(r.URL.Query().Get("t")) {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name:     p.cookieName,
			Value:    p.sessionSecret,
			Path:     "/",
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
		})
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}

	if !p.hasValidSession(r) {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	// Defense in depth against cross-origin mutating requests across older WebView engines.
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		if orig := strings.TrimSpace(r.Header.Get("Origin")); orig != "" && !strings.EqualFold(orig, p.origin) {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
	}

	p.mu.RLock()
	up := p.upstream
	p.mu.RUnlock()
	if up == nil {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "Covel server is starting", http.StatusServiceUnavailable)
		return
	}
	up.proxy.ServeHTTP(w, r)
}

func stripCookiePrefix(r *http.Request, prefix string) {
	cookies := r.Cookies()
	if len(cookies) == 0 {
		return
	}
	var kept []string
	for _, c := range cookies {
		if !strings.HasPrefix(c.Name, prefix) {
			kept = append(kept, c.String())
		}
	}
	if len(kept) == 0 {
		r.Header.Del("Cookie")
	} else {
		r.Header.Set("Cookie", strings.Join(kept, "; "))
	}
}

func (p *AuthProxy) Close(ctx context.Context) error {
	return p.srv.Shutdown(ctx)
}
