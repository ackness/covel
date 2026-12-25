/**
 * Reads the per-request CSP nonce injected into `<meta name="csp-nonce">` by `web/server.ts`
 * and exposes it to `get-nonce` (`react-style-singleton` / `react-remove-scroll`) and Radix Viewports,
 * enabling strict `style-src 'self' 'nonce-...'` with zero `'unsafe-inline'`.
 */
let cachedNonce: string | undefined;

export function initCspNonce(): string | undefined {
  if (typeof document === "undefined") return undefined;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]');
  const value = meta?.content?.trim();
  if (value) {
    cachedNonce = value;
    (globalThis as { __webpack_nonce__?: string }).__webpack_nonce__ = value;
  }
  return cachedNonce;
}

export function getCspNonce(): string | undefined {
  return cachedNonce ?? initCspNonce();
}
