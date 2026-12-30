import { createHash, createPublicKey, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  addHubProject,
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  findDeviceByPrincipalId,
  issueScopedToken,
  listHubAuditEvents,
  migrateDatabase,
  openTekonDatabase,
  verifyHubAuditChain,
} from '@tekon/core';

import { createWebServer, type RunningWebServer } from '../../src/server/http.js';

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, '.tekon'), { recursive: true });
  const db = openTekonDatabase({ filename: join(dir, '.tekon', 'tekon.sqlite') });
  migrateDatabase(db);
  db.close();
  writeFileSync(
    join(dir, '.tekon', 'web-session.json'),
    JSON.stringify({ token: 'legacy-m1b-token-1234567890' }),
    'utf8',
  );
}

function encodeCoseP256PublicKey(publicKeyPem: string): Buffer {
  const jwk = createPublicKey(publicKeyPem).export({ format: 'jwk' }) as { x: string; y: string };
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
}

function buildAttestedRegistrationCeremony(input: {
  challenge: string;
  origin: string;
  rpId: string;
  credentialId: string;
  publicKeyPem: string;
  counter?: number;
}) {
  const clientDataBuf = Buffer.from(
    JSON.stringify({
      type: 'webauthn.create',
      challenge: input.challenge,
      origin: input.origin,
    }),
    'utf8',
  );
  const rpIdHash = createHash('sha256').update(input.rpId, 'utf8').digest();
  const flags = Buffer.from([0x45]); // UP + UV + AT
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(input.counter ?? 1, 0);
  const aaguid = Buffer.alloc(16, 0x22);
  const rawCredId = Buffer.from(input.credentialId, 'base64url');
  const credIdLen = Buffer.alloc(2);
  credIdLen.writeUInt16BE(rawCredId.length, 0);
  const coseKey = encodeCoseP256PublicKey(input.publicKeyPem);
  const authData = Buffer.concat([rpIdHash, flags, counterBuf, aaguid, credIdLen, rawCredId, coseKey]);
  return {
    clientDataJsonBase64Url: clientDataBuf.toString('base64url'),
    authenticatorDataBase64Url: authData.toString('base64url'),
  };
}

function buildWebAuthnAssertion(input: {
  challenge: string;
  origin: string;
  rpId: string;
  counter: number;
  privateKeyPem: string;
}) {
  const clientDataBuf = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge: input.challenge,
      origin: input.origin,
    }),
    'utf8',
  );
  const rpIdHash = createHash('sha256').update(input.rpId, 'utf8').digest();
  const flags = Buffer.from([0x05]);
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(input.counter, 0);
  const authData = Buffer.concat([rpIdHash, flags, counterBuf]);

  const clientDataHash = createHash('sha256').update(clientDataBuf).digest();
  const signedPayload = Buffer.concat([authData, clientDataHash]);
  const signer = createSign('sha256');
  signer.update(signedPayload);
  signer.end();
  const signature = signer.sign(input.privateKeyPem);

  return {
    clientDataJsonBase64Url: clientDataBuf.toString('base64url'),
    authenticatorDataBase64Url: authData.toString('base64url'),
    signatureBase64Url: signature.toString('base64url'),
  };
}

describe('M1b Anywhere Control Web API (Hardened Round 3)', () => {
  const dirs: string[] = [];
  const servers: RunningWebServer[] = [];

  const makeTmp = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await srv.close();
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { force: true, recursive: true });
    }
  });

  it('rejects non-loopback plaintext HTTP startup and disables anonymous loopback whitelist behind reverse proxy / forwarded headers (MF-B2 #3)', async () => {
    const fakeHome = makeTmp('tekon-m1b-tls-home-');
    const repo = makeTmp('tekon-m1b-tls-repo-');
    initGitRepo(repo);

    await expect(
      createWebServer({
        projectRoot: repo,
        host: '0.0.0.0',
        port: 0,
        userHome: fakeHome,
      }),
    ).rejects.toThrow(/REMOTE_TLS_REQUIRED/u);

    // R3-09: Non-loopback host WITH trustProxy: true STILL rejects plaintext HTTP!
    await expect(
      createWebServer({
        projectRoot: repo,
        host: '0.0.0.0',
        port: 0,
        userHome: fakeHome,
        trustProxy: true,
        publicUrl: 'https://tekon.tailnet.ts.net',
      }),
    ).rejects.toThrow(/REMOTE_TLS_REQUIRED/u);

    // R3-09: trustProxy on loopback WITHOUT https:// publicUrl rejects!
    await expect(
      createWebServer({
        projectRoot: repo,
        host: '127.0.0.1',
        port: 0,
        userHome: fakeHome,
        trustProxy: true,
      }),
    ).rejects.toThrow(/TRUST_PROXY_HTTPS_REQUIRED/u);

    // Behind a reverse proxy (trustProxy: true on loopback + https publicUrl), anonymous loopback whitelist MUST be disabled -> 401!
    const proxied = await createWebServer({
      projectRoot: repo,
      port: 0,
      userHome: fakeHome,
      trustProxy: true,
      publicUrl: 'https://tekon.tailnet.ts.net',
    });
    servers.push(proxied);
    await proxied.listen();

    const anonProxied = await fetch(`${proxied.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'workflow.list' }),
    });
    expect(anonProxied.status).toBe(401);
  });

  it('enforces PWA SW safety, COSE Passkey ceremony + real delivery.createPr step-up, forwarded-header guard, project admin isolation, push conflict & audit attribution', async () => {
    const fakeHome = makeTmp('tekon-m1b-home-');
    const repoA = makeTmp('tekon-m1b-repo-a-');
    const repoB = makeTmp('tekon-m1b-repo-b-');
    initGitRepo(repoA);
    initGitRepo(repoB);

    const server = await createWebServer({
      projectRoot: repoA,
      port: 0,
      userHome: fakeHome,
      publicUrl: 'https://tekon.tailnet.ts.net',
    });
    servers.push(server);
    await server.listen();

    const ownerLocal = createOwnerLocalPrincipal();
    const projectB = addHubProject(server.hub.hubDb, { repoPath: repoB, name: 'RepoB' }, {
      principalId: ownerLocal.id,
      principalKind: ownerLocal.kind,
    });
    const projectAId = server.hub.defaultProjectId;

    // Forwarded header disables anonymous loopback whitelist even without trustProxy!
    const forwardedAnon = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.9',
      },
      body: JSON.stringify({ path: 'workflow.list' }),
    });
    expect(forwardedAnon.status).toBe(401);

    const swText = await (await fetch(`${server.url}/sw.js`)).text();
    expect(swText).toContain("url.pathname.startsWith('/api/')");
    expect(swText).toContain("SHELL_CACHE_PREFIX = 'tekon-shell-'");
    expect(swText).toContain("rawPath.startsWith('//')");
    expect(swText).toContain('PUSH_BODY_BY_TYPE');

    const badSchemeRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: server.url.replace('http://', 'https://'),
      },
      body: JSON.stringify({ path: 'project.health' }),
    });
    expect(badSchemeRes.status).toBe(400);

    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Owner Mac',
      projectIds: ['*'],
    });

    const callRpc = async (
      path: string,
      input: unknown,
      token: string,
      extraHeaders: Record<string, string> = {},
      projectId?: string,
    ) => {
      const res = await fetch(`${server.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...(projectId ? { 'x-project-id': projectId } : {}),
          ...extraHeaders,
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
      const json = (await res.json()) as { result?: unknown; error?: { code: string; message: string } };
      return { status: res.status, ...json };
    };

    const pairA = await callRpc(
      'device.createPairing',
      { label: 'Phone A', scopes: ['read', 'operate', 'approve'], projectIds: [projectAId, projectB.id] },
      ownerSession.plaintextToken,
    );
    expect(pairA.status).toBe(200);
    const pairAData = pairA.result as { pairingCode: string; pairingUrl: string };
    expect(pairAData.pairingUrl).toContain('https://tekon.tailnet.ts.net/#pair=');

    const redeemA = await fetch(`${server.url}/api/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairAData.pairingCode, deviceName: 'iPhone A', platform: 'ios', surface: 'pwa' }),
    });
    expect(redeemA.status).toBe(200);
    const devA = ((await redeemA.json()) as {
      result: { device: { id: string }; principal: { id: string; kind: string }; plaintextToken: string };
    }).result;

    const projBAdmin = issueScopedToken(server.hub.hubDb, {
      label: 'ProjB Admin',
      scopes: ['read', 'admin'],
      projectIds: [projectB.id],
      issuer: ownerLocal,
    });
    const listDevByB = await callRpc('device.list', {}, projBAdmin.plaintextToken);
    expect(listDevByB.status).toBe(200);
    expect((listDevByB.result as { devices: Array<{ id: string }> }).devices).toHaveLength(0);

    const listImByB = await callRpc('im.listBindings', {}, projBAdmin.plaintextToken);
    expect(listImByB.status).toBe(403);

    // Full COSE CBOR Passkey registration ceremony
    const regChRes = await callRpc('device.createPasskeyRegChallenge', undefined, devA.plaintextToken);
    expect(regChRes.status).toBe(200);
    const regCh = (regChRes.result as { challenge: { id: string; challenge: string; rpId: string; expectedOrigin: string } }).challenge;
    const { publicKey, privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const credId = randomBytes(16).toString('base64url');
    const regPayload = buildAttestedRegistrationCeremony({
      challenge: regCh.challenge,
      origin: regCh.expectedOrigin,
      rpId: regCh.rpId,
      credentialId: credId,
      publicKeyPem: publicKey,
      counter: 1,
    });
    const regDone = await callRpc(
      'device.completePasskeyRegistration',
      {
        challengeId: regCh.id,
        credentialId: credId,
        ...regPayload,
        label: 'iPhone FaceID',
      },
      devA.plaintextToken,
    );
    expect(regDone.status).toBe(200);

    const prNoStepUp = await callRpc(
      'delivery.createPr',
      { runId: 'run_missing_for_delivery_check', approveHuman: true },
      devA.plaintextToken,
      {},
      projectAId,
    );
    expect(prNoStepUp.status).toBe(403);

    const suChRes = await callRpc(
      'device.createStepUpChallenge',
      { projectId: projectAId, action: 'delivery.createPr', resourceId: 'run_missing_for_delivery_check' },
      devA.plaintextToken,
    );
    const suCh = (suChRes.result as { challenge: { id: string; challenge: string; rpId: string; expectedOrigin: string } }).challenge;
    const assertion = buildWebAuthnAssertion({
      challenge: suCh.challenge,
      origin: suCh.expectedOrigin,
      rpId: suCh.rpId,
      counter: 2,
      privateKeyPem: privateKey,
    });
    const suVerify = await callRpc(
      'device.verifyStepUp',
      { challengeId: suCh.id, credentialId: credId, ...assertion },
      devA.plaintextToken,
    );
    const stepUpToken = (suVerify.result as { stepUpToken: string }).stepUpToken;

    // Cross-project rejected (403)
    const prWrongProject = await callRpc(
      'delivery.createPr',
      { runId: 'run_missing_for_delivery_check', approveHuman: true },
      devA.plaintextToken,
      { 'x-tekon-stepup-token': stepUpToken },
      projectB.id,
    );
    expect(prWrongProject.status).toBe(403);

    // Exact project reaches real delivery router -> 404 NOT_FOUND (not 403/400!)
    const prValidStepUp = await callRpc(
      'delivery.createPr',
      { runId: 'run_missing_for_delivery_check', approveHuman: true },
      devA.plaintextToken,
      { 'x-tekon-stepup-token': stepUpToken, 'x-tekon-surface': 'pwa' },
      projectAId,
    );
    expect(prValidStepUp.status).toBe(404);

    // Replay rejected (403)
    const prReplay = await callRpc(
      'delivery.createPr',
      { runId: 'run_missing_for_delivery_check', approveHuman: true },
      devA.plaintextToken,
      { 'x-tekon-stepup-token': stepUpToken },
      projectAId,
    );
    expect(prReplay.status).toBe(403);

    // Push cross-principal conflict -> 409
    const subA = await callRpc(
      'push.subscribe',
      { endpoint: 'https://push.example.test/conflict-1', p256dh: 'k1', auth: 'a1' },
      devA.plaintextToken,
    );
    expect(subA.status).toBe(200);
    const subConflict = await callRpc(
      'push.subscribe',
      { endpoint: 'https://push.example.test/conflict-1', p256dh: 'k2', auth: 'a2' },
      ownerSession.plaintextToken,
    );
    expect(subConflict.status).toBe(409);

    // Whitespace steer rejected -> 400
    const badSteer = await callRpc('task.steer', { runId: 'run_any', note: '   ' }, devA.plaintextToken, {}, projectAId);
    expect(badSteer.status).toBe(400);

    // Device lastSeenAt updated + audit chain valid
    const devRecord = findDeviceByPrincipalId(server.hub.hubDb, devA.principal.id);
    expect(devRecord?.lastSeenAt).toBeTruthy();
    expect(listHubAuditEvents(server.hub.hubDb, { limit: 50 }).some((e) => e.type === 'hub.stepup.verified')).toBe(true);
    expect(verifyHubAuditChain(server.hub.hubDb).valid).toBe(true);

    // Revoke device -> immediate 401
    expect((await callRpc('device.revoke', { deviceId: devA.device.id }, ownerSession.plaintextToken)).status).toBe(200);
    expect((await callRpc('inbox.list', undefined, devA.plaintextToken)).status).toBe(401);
  });

  it('rate-limits POST /api/pair/redeem after 10 attempts per minute', async () => {
    const fakeHome = makeTmp('tekon-m1b-rl-home-');
    const repo = makeTmp('tekon-m1b-rl-repo-');
    initGitRepo(repo);

    const server = await createWebServer({
      projectRoot: repo,
      port: 0,
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    let lastStatus = 0;
    for (let i = 0; i < 11; i++) {
      const res = await fetch(`${server.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: `pair_invalid_attempt_${i}_${'a'.repeat(16)}` }),
      });
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);
  });

  it('isolates invalid TEKON_LARK_PROFILE to IM diagnostics without crashing Hub startup (SF-01)', async () => {
    const fakeHome = makeTmp('tekon-m1b-badprof-home-');
    const repo = makeTmp('tekon-m1b-badprof-repo-');
    initGitRepo(repo);

    const server = await createWebServer({
      projectRoot: repo,
      port: 0,
      userHome: fakeHome,
      env: { TEKON_LARK_PROFILE: '--evil' },
    });
    servers.push(server);
    await server.listen();

    const ownerSess = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Owner SF01',
      projectIds: ['*'],
    });

    // Hub still boots and serves im.status with LARK_INVALID_PROFILE diagnostic
    const statusRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSess.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.status' }),
    });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      result: {
        larkCli: { installed: boolean; botReady: boolean; error?: string };
        larkGateway: { running: boolean; connected: boolean; lastError: string | null };
      };
    };
    expect(statusBody.result.larkCli.installed).toBe(false);
    expect(statusBody.result.larkCli.botReady).toBe(false);
    expect(statusBody.result.larkCli.error).toContain('LARK_INVALID_PROFILE');
    expect(statusBody.result.larkGateway.running).toBe(false);
    expect(statusBody.result.larkGateway.lastError).toContain('LARK_INVALID_PROFILE');

    // Attempting to start Lark gateway or send test card with invalid profile fails closed with LARK_INVALID_PROFILE
    const startRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSess.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.startLark' }),
    });
    expect(startRes.status).toBeGreaterThanOrEqual(400);
    const startText = await startRes.text();
    expect(startText).toContain('LARK_INVALID_PROFILE');

    const sendTestRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSess.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.sendTest', input: { chatId: 'oc_123' } }),
    });
    expect(sendTestRes.status).toBeGreaterThanOrEqual(400);
    expect(await sendTestRes.text()).toContain('LARK_INVALID_PROFILE');

    // Stopping Lark gateway and shutting down Hub cleanly succeed under invalid profile
    const stopRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSess.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.stopLark' }),
    });
    expect(stopRes.status).toBe(200);
  });
});
