const STORAGE_KEY = 'tekon.sessionToken';
const PAIRED_DEVICE_STORAGE_KEY = 'tekon.pairedDeviceToken';

/**
 * Resolve the initial session token at app startup (F7-P0-01 + M1b PWA Pairing #14):
 * - `#token=` (local Owner session) stays strictly in tab-scoped `sessionStorage`.
 * - Redeemed `#pair=` (scoped revocable `issued-token` for paired PWA/mobile devices)
 *   is stored in `localStorage` under `tekon.pairedDeviceToken` so installed PWAs and
 *   Web Push cold-start windows restore cleanly across browser restarts (cleared automatically on 401/revoke).
 */
export function readTokenFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash;
  if (hash.length > 1) {
    const fromHash = new URLSearchParams(hash.slice(1)).get('token');
    if (fromHash) return fromHash;
  }
  try {
    const tabToken = window.sessionStorage.getItem(STORAGE_KEY);
    if (tabToken) return tabToken;
  } catch {
    // ignore
  }
  try {
    return window.localStorage.getItem(PAIRED_DEVICE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Persist (or clear) the session token in sessionStorage. */
export function persistToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (token) window.sessionStorage.setItem(STORAGE_KEY, token);
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage failures
  }
}

/** Persist (or clear) a redeemed paired device token across PWA cold starts. */
export function persistPairedDeviceToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (token) {
      window.localStorage.setItem(PAIRED_DEVICE_STORAGE_KEY, token);
      window.sessionStorage.setItem(STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(PAIRED_DEVICE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failures
  }
}

/**
 * R3-10: Conditionally clears BOTH sessionStorage and localStorage ONLY when the stored value
 * matches the exact `failedToken` that returned 401 — protects newly switched identities & Owner sessions!
 */
export function clearStoredTokenIfMatches(failedToken: string): void {
  if (typeof window === 'undefined' || !failedToken) return;
  try {
    if (window.sessionStorage.getItem(STORAGE_KEY) === failedToken) {
      window.sessionStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  try {
    if (window.localStorage.getItem(PAIRED_DEVICE_STORAGE_KEY) === failedToken) {
      window.localStorage.removeItem(PAIRED_DEVICE_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

/** True when the current URL fragment carries a bootstrap token. */
export function hashHasToken(): boolean {
  if (typeof window === 'undefined') return false;
  const hash = window.location.hash;
  return hash.length > 1 && !!new URLSearchParams(hash.slice(1)).get('token');
}

/** Remove the token/pair fragment from the address bar without a navigation. */
export function stripTokenFragment(): void {
  if (typeof window === 'undefined') return;
  const { pathname, search } = window.location;
  // Preserve React Router's history metadata (idx/key/usr). Replacing it with
  // null makes the current entry look external and can break back/forward
  // semantics after bootstrap or a same-document token refresh.
  window.history.replaceState(window.history.state, '', pathname + search);
}

/** Read a one-time M1b device pairing code from `#pair=<code>`. */
export function readPairCodeFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash;
  if (hash.length <= 1) return null;
  const code = new URLSearchParams(hash.slice(1)).get('pair');
  return code && code.trim().length > 0 ? code.trim() : null;
}

/** Detect whether Tekon is running inside an installed PWA standalone window or regular browser. */
export function detectClientSurface(): 'pwa' | 'web' {
  if (typeof window === 'undefined') return 'web';
  const nav = navigator as { standalone?: boolean };
  if (nav.standalone === true) return 'pwa';
  try {
    if (window.matchMedia('(display-mode: standalone)').matches) return 'pwa';
  } catch {
    // ignore matchMedia errors in non-browser test environments
  }
  return 'web';
}

/** Redeem a one-time `#pair=<code>` fragment for a scoped device token via POST /api/pair/redeem. */
export async function redeemPairCode(code: string): Promise<{
  token: string;
  deviceName: string;
} | null> {
  const surface = detectClientSurface();
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const platform =
    /iPhone|iPad|iPod/i.test(ua)
      ? 'ios'
      : /Android/i.test(ua)
        ? 'android'
        : /Mac/i.test(ua)
          ? 'macos'
          : /Win/i.test(ua)
            ? 'windows'
            : 'web';
  const deviceName = `${platform.toUpperCase()} ${surface.toUpperCase()}`;
  const resp = await fetch('/api/pair/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName, platform, surface }),
  });
  if (!resp.ok) {
    return null;
  }
  const json = (await resp.json()) as {
    result?: { plaintextToken?: string; device?: { name?: string } };
  };
  const token = json.result?.plaintextToken;
  if (!token) return null;
  return {
    token,
    deviceName: json.result?.device?.name ?? deviceName,
  };
}
