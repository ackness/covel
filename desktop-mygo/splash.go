package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"html"
	"strings"
)

//go:embed texts.json
var embeddedTextsJSON []byte

type desktopLabels struct {
	ServerExitedTitle    string `json:"serverExitedTitle"`
	ServerExitedMessage  string `json:"serverExitedMessage"`
	StartupTitle         string `json:"startupTitle"`
	StartupHint          string `json:"startupHint"`
	StartupFirstRun      string `json:"startupFirstRun"`
	StartupPortable      string `json:"startupPortable"`
	StartupPortableBadge string `json:"startupPortableBadge"`
	StartupFailedTitle   string `json:"startupFailedTitle"`
}

var desktopTexts = func() map[string]desktopLabels {
	var out map[string]desktopLabels
	if err := json.Unmarshal(embeddedTextsJSON, &out); err != nil {
		panic(err)
	}
	return out
}()

func pickDesktopLocale(tag string) string {
	base := strings.ToLower(strings.TrimSpace(tag))
	if i := strings.IndexAny(base, "-_"); i >= 0 {
		base = base[:i]
	}
	if _, ok := desktopTexts[base]; ok {
		return base
	}
	return "en"
}

func resolveDesktopLabels(tag string) (string, desktopLabels) {
	loc := pickDesktopLocale(tag)
	return loc, desktopTexts[loc]
}

type splashOptions struct {
	Locale   string
	Title    string
	Hint     string
	Subtitle string
	Badge    string
	ErrTitle string
	ErrText  string
}

// buildSplashHTML renders Covel's zero-script, strict-CSP Studio splash page (mirrors desktop/src/splash.ts).
func buildSplashHTML(opts splashOptions) string {
	badge := ""
	if opts.Badge != "" {
		badge = fmt.Sprintf(`<div class="badge">%s</div>`, html.EscapeString(opts.Badge))
	}
	body := ""
	if opts.ErrTitle != "" {
		body = fmt.Sprintf(`<div class="error" role="alert"><h1 class="error-title">%s</h1><p class="error-detail">%s</p></div>`,
			html.EscapeString(opts.ErrTitle), html.EscapeString(opts.ErrText))
	} else {
		hint := ""
		if opts.Hint != "" {
			hint = fmt.Sprintf(`<p class="hint">%s</p>`, html.EscapeString(opts.Hint))
		}
		sub := ""
		if opts.Subtitle != "" {
			sub = fmt.Sprintf(`<p class="note">%s</p>`, html.EscapeString(opts.Subtitle))
		}
		body = fmt.Sprintf(`<div class="spinner" aria-hidden="true"><span class="ring ring-1"></span><span class="ring ring-2"></span><span class="ring ring-3"></span><span class="dot"></span></div><h1 class="status" role="status" aria-live="polite">%s</h1>%s%s`,
			html.EscapeString(opts.Title), hint, sub)
	}

	return fmt.Sprintf(`<!DOCTYPE html>
<html lang="%s">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Covel</title>
<style>
  :root {
    color-scheme: dark light;
    --ground: #0d0f14; --surface: #151820; --line: #242834;
    --text: #edf0f5; --muted: #949cad; --accent: #9b87f5; --accent-2: #6fb2f2;
    --danger: #f0726c; --glow: rgb(155 135 245 / 0.14);
  }
  @media (prefers-color-scheme: light) {
    :root {
      --ground: #f6f7f9; --surface: #ffffff; --line: #dde1ea;
      --text: #151821; --muted: #586070; --accent: #5c49cc; --accent-2: #2a6bbf;
      --danger: #c03b35; --glow: rgb(92 73 204 / 0.08);
    }
  }
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh; padding: 32px 24px;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    background: radial-gradient(ellipse 68%% 48%% at 22%% 0%%, var(--glow), transparent 64%%), var(--ground);
    color: var(--text); user-select: none; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif;
  }
  .brand-row { display: flex; align-items: center; gap: 10px; margin-bottom: 36px; }
  .brand { font-size: 36px; font-weight: 700; letter-spacing: 0.12em; }
  .badge { font-size: 11px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--accent); }
  .spinner { position: relative; width: 52px; height: 52px; margin-bottom: 28px; }
  .ring { position: absolute; inset: 0; border-radius: 50%%; border: 2px solid transparent; }
  .ring-1 { border-top-color: var(--accent); animation: spin 1.1s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite; }
  .ring-2 { inset: 6px; border-right-color: var(--accent-2); animation: spin 1.6s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite reverse; }
  .ring-3 { inset: 12px; border-bottom-color: var(--muted); animation: spin 2.2s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite; }
  .dot { position: absolute; top: 50%%; left: 50%%; width: 5px; height: 5px; border-radius: 50%%; background: var(--accent); transform: translate(-50%%, -50%%); }
  .status { font-size: 16px; font-weight: 600; text-align: center; }
  .hint { margin-top: 8px; font-size: 13px; color: var(--muted); text-align: center; max-width: 440px; line-height: 1.55; }
  .note { margin-top: 22px; padding: 12px 16px; max-width: 480px; border-radius: 10px; border: 1px solid var(--line); border-inline-start: 3px solid var(--accent); background: var(--surface); font-size: 13px; text-align: center; line-height: 1.6; }
  .error { max-width: 480px; padding: 18px 20px; border-radius: 12px; border: 1px solid var(--line); background: var(--surface); text-align: center; }
  .error-title { font-size: 15px; font-weight: 600; color: var(--danger); margin-bottom: 8px; }
  .error-detail { font-size: 12.5px; color: var(--muted); line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .ring, .dot { animation: none !important; opacity: 1; }
  }
</style>
</head>
<body>
  <div class="brand-row"><span class="brand">COVEL</span>%s</div>
  %s
</body>
</html>`, html.EscapeString(opts.Locale), badge, body)
}
