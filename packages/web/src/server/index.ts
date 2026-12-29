import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  acquireHubLock,
  createOwnerSessionPrincipal,
  TEKON_CORE_VERSION,
  type HubLockHandle,
} from '@tekon/core';

import { createWebServer, webDevModeFromEnv } from './http.js';

const projectRoot = process.env.TEKON_PROJECT_ROOT ?? process.cwd();
const tokenPath = join(projectRoot, '.tekon', 'web-session.json');
const webSession = JSON.parse(readFileSync(tokenPath, 'utf8')) as {
  token?: unknown;
};
const legacyToken = webSession.token;
if (typeof legacyToken !== 'string' || !legacyToken) {
  throw new Error(
    `${tokenPath} 中的 web-session.json 格式无效，请重新运行 "tekon init"`,
  );
}

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const userHome = process.env.TEKON_HOME_OVERRIDE;

let lockHandle: HubLockHandle | null = null;
if (process.env.TEKON_HUB_NO_LOCK !== '1') {
  const lockRes = await acquireHubLock({
    userHome,
    host,
    port,
    url: `http://${host}:${port}`,
    version: TEKON_CORE_VERSION,
  });
  if (!lockRes.acquired) {
    console.log(
      `Tekon Hub 已在运行 (pid=${lockRes.existing.pid}): ${lockRes.existing.url}`,
    );
    process.exit(0);
  }
  lockHandle = lockRes.handle;
}

const server = await createWebServer({
  env: process.env,
  host,
  port,
  userHome,
  vite: webDevModeFromEnv(process.env),
});

try {
  await server.listen();
} catch (err) {
  lockHandle?.release();
  throw err;
}

// Mint a Hub-wide owner-session principal for this Hub daemon so the user can
// switch across all registered Hub projects (legacy repo token remains valid
// for single-repo clients, pinned to that repo).
const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
  label: `Tekon Hub UI (${new Date().toISOString().slice(0, 10)})`,
  projectIds: ['*'],
});

// Reveal the static local credential only after a successful bind. If the port
// is occupied, listen() rejects and no clickable token URL reaches the shell.
console.log(
  `url=${server.url}/#token=${encodeURIComponent(ownerSession.plaintextToken)}`,
);
// Do not print a second bare URL: terminals typically make it clickable and it
// is easy to mistake for the authenticated launch link above.
console.log('Tekon Web ready');

const shutdown = async () => {
  lockHandle?.release();
  await server.close();
  process.exit(0);
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
