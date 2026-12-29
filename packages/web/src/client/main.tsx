import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';

import { AuthProvider } from './context/auth-context.js';
import { FlashProvider } from './context/flash-context.js';
import { router } from './App.js';
import {
  persistPairedDeviceToken,
  persistToken,
  readPairCodeFromLocation,
  readTokenFromLocation,
  redeemPairCode,
  stripTokenFragment,
} from './lib/session-bootstrap.js';
import { setRpcSessionToken } from './lib/rpc-client.js';

import './styles/workbench.css';

// Sync persisted theme synchronously before first render without violating strict CSP (`script-src 'self'`)
try {
  const savedTheme = localStorage.getItem('tekon.workbench.theme');
  if (savedTheme === 'dark' || savedTheme === 'light') {
    document.documentElement.dataset.theme = savedTheme;
  }
} catch {
  // ignore storage errors
}

// Register PWA Service Worker (static shell cache + Web Push; never caches /api/*)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Non-fatal in insecure or restricted browsing contexts
    });
  });
}

async function bootstrap() {
  let initialToken = readTokenFromLocation();
  const pairCode = readPairCodeFromLocation();
  if (pairCode) {
    stripTokenFragment();
    try {
      const redeemed = await redeemPairCode(pairCode);
      if (redeemed) {
        initialToken = redeemed.token;
        persistPairedDeviceToken(redeemed.token);
        try {
          sessionStorage.removeItem('tekon.pairError');
        } catch {
          // ignore
        }
      } else {
        // SF-B9: Do not silently fall back without notifying user that pairing failed!
        try {
          sessionStorage.setItem('tekon.pairError', '设备配对码无效、已过期或已被使用，请重新生成配对链接。');
        } catch {
          // ignore
        }
      }
    } catch {
      try {
        sessionStorage.setItem('tekon.pairError', '设备配对请求失败，请检查网络连接后重试。');
      } catch {
        // ignore
      }
    }
  }
  persistToken(initialToken);
  setRpcSessionToken(initialToken);

  createRoot(document.getElementById('root')!).render(
    <AuthProvider initialToken={initialToken}>
      <FlashProvider>
        <RouterProvider router={router} />
      </FlashProvider>
    </AuthProvider>,
  );
}

void bootstrap();
