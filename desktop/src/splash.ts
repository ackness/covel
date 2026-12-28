export type DesktopLocale = "en" | "zh" | "ja" | "ru";

export type SplashOptions = {
  locale: DesktopLocale;
  title: string;
  hint?: string;
  subtitle?: string;
  badge?: string;
  error?: {
    heading: string;
    detail: string;
  };
};

const SUPPORTED_LOCALES = new Set<string>(["en", "zh", "ja", "ru"]);

/** Maps an OS / Electron locale tag (e.g. "zh-CN", "ja-JP") to one of Covel's 4 locales. */
export function pickDesktopLocale(locale: string | undefined): DesktopLocale {
  const base = (locale ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return SUPPORTED_LOCALES.has(base) ? (base as DesktopLocale) : "en";
}

/** True when launched from an electron-builder Windows NSIS portable single-file EXE. */
export function isPortableLaunch(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PORTABLE_EXECUTABLE_FILE?.trim());
}

/** Matches Covel's Default (Studio) ground color so window creation and splash never flash white. */
export function splashBackgroundColor(dark: boolean): string {
  return dark ? "#0d0f14" : "#f6f7f9";
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Builds a zero-script, strict-CSP startup splash page matching Covel's Default theme. */
export function buildSplashHtml(options: SplashOptions): string {
  const lang = escapeHtml(options.locale);
  const title = escapeHtml(options.title);
  const badgeHtml = options.badge ? `<div class="badge">${escapeHtml(options.badge)}</div>` : "";
  const hintHtml = options.hint ? `<p class="hint">${escapeHtml(options.hint)}</p>` : "";
  const subtitleHtml = options.subtitle ? `<p class="note">${escapeHtml(options.subtitle)}</p>` : "";
  const bodyHtml = options.error
    ? `<div class="error" role="alert">
    <h1 class="error-title">${escapeHtml(options.error.heading)}</h1>
    <p class="error-detail">${escapeHtml(options.error.detail)}</p>
  </div>`
    : `<div class="spinner" aria-hidden="true">
    <span class="ring ring-1"></span><span class="ring ring-2"></span><span class="ring ring-3"></span><span class="dot"></span>
  </div>
  <h1 class="status" role="status" aria-live="polite">${title}</h1>
  ${hintHtml}
  ${subtitleHtml}`;

  return `<!DOCTYPE html>
<html lang="${lang}">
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
    background: radial-gradient(ellipse 68% 48% at 22% 0%, var(--glow), transparent 64%), var(--ground);
    color: var(--text); user-select: none; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .brand-row { display: flex; align-items: center; gap: 10px; margin-bottom: 36px; animation: fade-in 0.16s ease-out both; }
  .brand { font-size: 36px; font-weight: 700; letter-spacing: 0.12em; color: var(--text); }
  .badge {
    font-size: 11px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase;
    padding: 3px 9px; border-radius: 999px; border: 1px solid var(--line);
    background: var(--surface); color: var(--accent);
  }
  .spinner { position: relative; width: 52px; height: 52px; margin-bottom: 28px; animation: fade-in 0.16s ease-out both; }
  .ring { position: absolute; inset: 0; border-radius: 50%; border: 2px solid transparent; }
  .ring-1 { border-top-color: var(--accent); animation: spin 1.1s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite; }
  .ring-2 { inset: 6px; border-right-color: var(--accent-2); animation: spin 1.6s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite reverse; }
  .ring-3 { inset: 12px; border-bottom-color: var(--muted); animation: spin 2.2s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite; }
  .dot {
    position: absolute; top: 50%; left: 50%; width: 5px; height: 5px; border-radius: 50%;
    background: var(--accent); transform: translate(-50%, -50%); animation: pulse 2s ease-in-out infinite;
  }
  .status { font-size: 16px; font-weight: 600; letter-spacing: 0.01em; color: var(--text); text-align: center; animation: fade-in 0.16s ease-out both; }
  .hint { margin-top: 8px; font-size: 13px; color: var(--muted); text-align: center; max-width: 440px; line-height: 1.55; animation: fade-in 0.16s ease-out both; }
  .note {
    margin-top: 22px; padding: 12px 16px; max-width: 480px; border-radius: 10px;
    border: 1px solid var(--line); border-inline-start: 3px solid var(--accent); background: var(--surface);
    font-size: 13px; color: var(--text); opacity: 0.9; text-align: center; line-height: 1.6;
    animation: fade-in 0.16s ease-out both;
  }
  .error {
    max-width: 480px; padding: 18px 20px; border-radius: 12px;
    border: 1px solid var(--line); background: var(--surface); text-align: center;
  }
  .error-title { font-size: 15px; font-weight: 600; color: var(--danger); margin-bottom: 8px; }
  .error-detail { font-size: 12.5px; color: var(--muted); line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes pulse {
    0%, 100% { opacity: 0.45; transform: translate(-50%, -50%) scale(1); }
    50% { opacity: 1; transform: translate(-50%, -50%) scale(1.5); }
  }
  @keyframes fade-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
  @media (prefers-reduced-motion: reduce) {
    .brand-row, .spinner, .ring, .dot, .status, .hint, .note { animation: none !important; opacity: 1; transform: none; }
    .dot { transform: translate(-50%, -50%); }
  }
</style>
</head>
<body>
  <div class="brand-row"><span class="brand">COVEL</span>${badgeHtml}</div>
  ${bodyHtml}
</body>
</html>`;
}

export function splashDataUrl(options: SplashOptions): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildSplashHtml(options))}`;
}
