import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
  useEffect,
} from 'react';
import type { ReactElement } from 'react';

import { authScope } from '../lib/query-keys.js';
import { queryCache } from '../lib/query-cache.js';
import { onRpcAuthInvalidated, setRpcSessionToken } from '../lib/rpc-client.js';
import {
  hashHasToken,
  persistPairedDeviceToken,
  persistToken,
  readPairCodeFromLocation,
  readTokenFromLocation,
  redeemPairCode,
  stripTokenFragment,
} from '../lib/session-bootstrap.js';

// ---------------------------------------------------------------------------
// Auth context types
// ---------------------------------------------------------------------------

interface AuthContextValue {
  token: string | null;
  setToken: (token: string | null) => void;
}

// ---------------------------------------------------------------------------
// Auth context
// ---------------------------------------------------------------------------

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

// ---------------------------------------------------------------------------
// Auth provider
// ---------------------------------------------------------------------------

export interface AuthProviderProps {
  children: React.ReactNode;
  /**
   * Session token resolved at startup from the URL fragment / sessionStorage
   * (F7-P0-01). `main.tsx` computes it once and also seeds the RPC client, so
   * the initial state here matches what the first-paint RPC already sends.
   */
  initialToken?: string | null;
}

/**
 * Provides the session token, hydrated from the startup bootstrap
 * (`#token=` fragment → sessionStorage) so a page refresh keeps the session
 * within the tab (F7-P0-01). The token is persisted to sessionStorage on
 * change (tab-scoped; cleared when the tab closes) and mirrored into the RPC
 * client so authenticated reads and the SSE stream send `x-session-token`.
 *
 * When the token changes, the provider clears all query-cache entries and
 * in-flight requests that belong to the previous auth scope so that stale
 * data from the old session cannot leak into the new one.
 */
export function AuthProvider({
  children,
  initialToken = null,
}: AuthProviderProps): ReactElement {
  const [token, setTokenState] = useState<string | null>(initialToken);
  const prevScopeRef = useRef<string>(authScope(initialToken));

  // Token changes can originate from the manual TopBar fallback as well as a
  // same-document `#token=` navigation. Descendant query effects run before
  // this provider's passive effect, so seed the imperative RPC client and
  // storage synchronously before scheduling the React state update. Otherwise
  // the first request for the new auth scope can still leave with the old/null
  // credential and cache a 401 under the new scope.
  const setToken = useCallback((newToken: string | null) => {
    const newScope = authScope(newToken);
    if (prevScopeRef.current !== newScope) {
      // Revoke the old scope before descendants can start their new queries.
      // This does not cancel network I/O and never touches the next scope.
      queryCache.clearByScope(prevScopeRef.current);
      prevScopeRef.current = newScope;
    }
    setRpcSessionToken(newToken);
    persistToken(newToken);
    setTokenState(newToken);
  }, []);

  // Capture both the initial bootstrap fragment and later same-document
  // fragment navigations. A user may paste a fresh `#token=` URL into an
  // already-open Tekon tab; browsers handle that as a hashchange rather than a
  // full reload, so a mount-only read would leave the old/null credential in
  // memory and the secret visible in the address bar.
  const pairSeqRef = useRef(0);

  useEffect(() => {
    const captureTokenFragment = () => {
      if (hashHasToken()) {
        pairSeqRef.current += 1;
        const fragmentToken = readTokenFromLocation();
        if (fragmentToken) {
          setToken(fragmentToken);
        }
        stripTokenFragment();
        return;
      }
      const pairCode = readPairCodeFromLocation();
      if (pairCode) {
        stripTokenFragment();
        const mySeq = ++pairSeqRef.current;
        void redeemPairCode(pairCode)
          .then((redeemed) => {
            // SF-B9: Ignore stale async pairing result if another auth transition happened!
            if (mySeq !== pairSeqRef.current) return;
            if (redeemed) {
              persistPairedDeviceToken(redeemed.token);
              setToken(redeemed.token);
            } else {
              try {
                sessionStorage.setItem('tekon.pairError', '设备配对码无效、已过期或已被使用。');
              } catch {
                // ignore
              }
            }
          })
          .catch(() => {
            if (mySeq !== pairSeqRef.current) return;
            try {
              sessionStorage.setItem('tekon.pairError', '设备配对请求失败，请重试。');
            } catch {
              // ignore
            }
          });
      }
    };

    captureTokenFragment();
    window.addEventListener('hashchange', captureTokenFragment);
    return () => window.removeEventListener('hashchange', captureTokenFragment);
  }, [setToken]);

  useEffect(() => {
    return onRpcAuthInvalidated((failedToken) => {
      setTokenState((cur) => (cur === failedToken ? null : cur));
    });
  }, []);

  // Scope revocation belongs exclusively to the synchronous setter above.
  useEffect(() => {
    // Keep the RPC client's token in sync so authenticated (auth:'session')
    // procedures and the SSE client actually send x-session-token, and persist
    // it so a refresh keeps the session (F7-P0-01). main.tsx seeds the initial
    // token before first paint; setToken() synchronously covers later changes.
    // These calls remain idempotent here as a defensive invariant.
    setRpcSessionToken(token);
    persistToken(token);
  }, [token]);

  return (
    <AuthContext.Provider value={{ token, setToken }}>
      {children}
    </AuthContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// useAuth hook
// ---------------------------------------------------------------------------

/**
 * Hook to access authentication token and setter.
 */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
