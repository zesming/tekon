import { createHash, createPublicKey, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  openHubDatabase,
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

    // v0.48.0: im.updateConfig validates input, rejects non-owner tokens, recovers invalid env override & persists settings!
    const badUpdateRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSess.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.updateConfig', input: { profile: '--evil', autoStart: true } }),
    });
    expect(badUpdateRes.status).toBe(400);
    expect(await badUpdateRes.text()).toContain('LARK_INVALID_PROFILE');

    // Recover by saving a valid profile + autoStart via im.updateConfig
    const updateRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSess.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.updateConfig', input: { profile: 'tekon', autoStart: true } }),
    });
    expect(updateRes.status).toBe(200);
    const updateBody = (await updateRes.json()) as {
      result: {
        config: {
          profile: string | null;
          autoStart: boolean;
          effectiveProfile: string | null;
          profileSource: string;
        };
        availableProfiles: Array<{ name: string }>;
        restarted: boolean;
        restartError: string | null;
      };
    };
    expect(updateBody.result.config).toEqual({
      profile: 'tekon',
      autoStart: true,
      effectiveProfile: 'tekon',
      profileSource: 'settings',
    });
    expect(Array.isArray(updateBody.result.availableProfiles)).toBe(true);
    expect(updateBody.result.restarted).toBe(false);
    expect(updateBody.result.restartError).toBeNull();

    // Non-owner scoped token is forbidden from updating IM config
    const scopedTok = issueScopedToken(server.hub.hubDb, {
      label: 'Scoped Admin',
      scopes: ['read', 'operate', 'approve', 'admin'],
      projectIds: ['*'],
      issuer: createOwnerLocalPrincipal(),
    });
    const deniedUpdate = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${scopedTok.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.updateConfig', input: { autoStart: false } }),
    });
    expect(deniedUpdate.status).toBe(403);

    // Clearing profile resets back to default
    const clearRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSess.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.updateConfig', input: { profile: null, autoStart: false } }),
    });
    expect(clearRes.status).toBe(200);
    const clearBody = (await clearRes.json()) as {
      result: { config: { profile: string | null; autoStart: boolean; effectiveProfile: string | null; profileSource: string } };
    };
    expect(clearBody.result.config).toEqual({
      profile: null,
      autoStart: false,
      effectiveProfile: null,
      profileSource: 'default',
    });

    // SF-05: Non-owner `read` token receives empty availableProfiles list!
    const readOnlyTok = issueScopedToken(server.hub.hubDb, {
      label: 'Read Only',
      scopes: ['read'],
      projectIds: ['*'],
      issuer: createOwnerLocalPrincipal(),
    });
    const readImStatus = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${readOnlyTok.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.status' }),
    });
    expect(readImStatus.status).toBe(200);
    const readImBody = (await readImStatus.json()) as {
      result: { availableProfiles: unknown[] };
    };
    expect(readImBody.result.availableProfiles).toEqual([]);

    // MF-01: Concurrent interleaved `im.updateConfig` + `hub.updateSettings` MUST keep persisted DB & runtime profile identical!
    const [rA, rB] = await Promise.all([
      fetch(`${server.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ownerSess.plaintextToken}`,
        },
        body: JSON.stringify({ path: 'im.updateConfig', input: { profile: 'prof_alpha', autoStart: true } }),
      }),
      fetch(`${server.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ownerSess.plaintextToken}`,
        },
        body: JSON.stringify({ path: 'hub.updateSettings', input: { larkProfile: 'prof_beta' } }),
      }),
    ]);
    expect(rA.status).toBe(200);
    expect(rB.status).toBe(200);
    const afterRaceRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSess.plaintextToken}`,
      },
      body: JSON.stringify({ path: 'im.status' }),
    });
    const afterRaceBody = (await afterRaceRes.json()) as {
      result: { config: { profile: string | null; effectiveProfile: string | null } };
    };
    expect(afterRaceBody.result.config.profile).toBe(afterRaceBody.result.config.effectiveProfile);
    expect(['prof_alpha', 'prof_beta']).toContain(afterRaceBody.result.config.profile);
  }, 20_000);

  it('MF-02 & MF-04: preserves temp env profile when updating unrelated settings/autoStart and fails closed on corrupted persisted larkProfile', async () => {
    // 1) MF-02: Temporary env profile `temp_bot` MUST survive unrelated `hub.updateSettings` and `im.updateConfig({ autoStart: true })`!
    const home1 = makeTmp('tekon-m1b-mf02-home-');
    const repo1 = makeTmp('tekon-m1b-mf02-repo-');
    initGitRepo(repo1);
    const srv1 = await createWebServer({
      projectRoot: repo1,
      port: 0,
      userHome: home1,
      env: { TEKON_LARK_PROFILE: 'temp_bot' },
    });
    servers.push(srv1);
    await srv1.listen();
    const owner1 = createOwnerSessionPrincipal(srv1.hub.hubDb, { label: 'Owner1', projectIds: ['*'] });

    const updOther = await fetch(`${srv1.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner1.plaintextToken}` },
      body: JSON.stringify({ path: 'hub.updateSettings', input: { maxHubConcurrency: 6 } }),
    });
    expect(updOther.status).toBe(200);

    const updAuto = await fetch(`${srv1.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner1.plaintextToken}` },
      body: JSON.stringify({ path: 'im.updateConfig', input: { autoStart: true } }),
    });
    expect(updAuto.status).toBe(200);
    const updAutoBody = (await updAuto.json()) as {
      result: { config: { profile: string | null; autoStart: boolean; effectiveProfile: string | null; profileSource: string } };
    };
    expect(updAutoBody.result.config).toEqual({
      profile: null,
      autoStart: true,
      effectiveProfile: 'temp_bot',
      profileSource: 'env',
    });

    // 2) MF-04: Corrupted persisted `larkProfile: "--evil"` in hub.sqlite MUST fail closed on startup (never fall back to default bot!)
    const home2 = makeTmp('tekon-m1b-mf04-home-');
    const repo2 = makeTmp('tekon-m1b-mf04-repo-');
    initGitRepo(repo2);
    const preDb = openHubDatabase({ userHome: home2 });
    preDb
      .prepare(
        `insert into hub_settings (key, value_json, updated_at) values (?, ?, ?)
         on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(
        'hub.preferences',
        JSON.stringify({ larkProfile: '--evil', larkAutoStart: true }),
        new Date().toISOString(),
      );
    preDb.close();

    const srv2 = await createWebServer({
      projectRoot: repo2,
      port: 0,
      userHome: home2,
    });
    servers.push(srv2);
    await srv2.listen();
    const owner2 = createOwnerSessionPrincipal(srv2.hub.hubDb, { label: 'Owner2', projectIds: ['*'] });

    const corruptStatusRes = await fetch(`${srv2.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner2.plaintextToken}` },
      body: JSON.stringify({ path: 'im.status' }),
    });
    expect(corruptStatusRes.status).toBe(200);
    const corruptStatus = (await corruptStatusRes.json()) as {
      result: {
        larkCli: { botReady: boolean; error?: string };
        larkGateway: { lastError: string | null };
      };
    };
    expect(corruptStatus.result.larkCli.botReady).toBe(false);
    expect(corruptStatus.result.larkCli.error).toContain('LARK_INVALID_PROFILE');
    expect(corruptStatus.result.larkGateway.lastError).toContain('LARK_INVALID_PROFILE');

    const corruptStartRes = await fetch(`${srv2.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner2.plaintextToken}` },
      body: JSON.stringify({ path: 'im.startLark' }),
    });
    expect(corruptStartRes.status).toBeGreaterThanOrEqual(400);
    expect(await corruptStartRes.text()).toContain('LARK_INVALID_PROFILE');

    // Owner repairs corrupted persisted profile cleanly via im.updateConfig
    const repairRes = await fetch(`${srv2.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner2.plaintextToken}` },
      body: JSON.stringify({ path: 'im.updateConfig', input: { profile: 'tekon' } }),
    });
    expect(repairRes.status).toBe(200);
    const repairBody = (await repairRes.json()) as {
      result: { config: { profile: string | null; effectiveProfile: string | null } };
    };
    expect(repairBody.result.config.profile).toBe('tekon');
    expect(repairBody.result.config.effectiveProfile).toBe('tekon');

    // 3) MF-R2-01: Truncated JSON `{` in hub.preferences MUST ALSO fail closed on Web startup!
    const home3 = makeTmp('tekon-m1b-mfr201-home-');
    const repo3 = makeTmp('tekon-m1b-mfr201-repo-');
    initGitRepo(repo3);
    const preDb3 = openHubDatabase({ userHome: home3 });
    preDb3
      .prepare(
        `insert into hub_settings (key, value_json, updated_at) values ('hub.preferences', '{', ?)
         on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(new Date().toISOString());
    preDb3.close();
    const srv3 = await createWebServer({ projectRoot: repo3, port: 0, userHome: home3 });
    servers.push(srv3);
    await srv3.listen();
    const owner3 = createOwnerSessionPrincipal(srv3.hub.hubDb, { label: 'Owner3', projectIds: ['*'] });
    const truncStart = await fetch(`${srv3.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner3.plaintextToken}` },
      body: JSON.stringify({ path: 'im.startLark' }),
    });
    expect(truncStart.status).toBeGreaterThanOrEqual(400);
    expect(await truncStart.text()).toContain('LARK_INVALID_PROFILE');

    // 4) MF-R2-02: Live hot-switch prof_a -> prof_b while prof_a teardown is delayed + concurrent im.sendTest!
    // Verifies old bot exits before new bot starts AND concurrent sendTest routes strictly to prof_b (NEVER prof_a)!
    const home4 = makeTmp('tekon-m1b-hotswitch-home-');
    const repo4 = makeTmp('tekon-m1b-hotswitch-repo-');
    const binDir4 = makeTmp('tekon-m1b-fake-lark-bin-');
    const logPath4 = join(home4, 'hot-switch.jsonl');
    initGitRepo(repo4);
    const fakeLarkBin = join(binDir4, 'lark-cli');
    writeFileSync(
      fakeLarkBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const pIdx = args.indexOf('--profile');
const prof = pIdx >= 0 ? args[pIdx + 1] : '';
appendFileSync(${JSON.stringify(logPath4)}, JSON.stringify({ ev: 'spawn', prof, args }) + '\\n');
if (args[0] === 'profile' && args[1] === 'list') {
  process.stdout.write(JSON.stringify([{ name: 'prof_a', appId: 'cli_a' }, { name: 'prof_b', appId: 'cli_b' }]));
  process.exit(0);
} else if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, brand: 'feishu', appId: 'cli_' + prof, identities: { bot: { available: true, status: 'ready', openId: 'ou_' + prof, appName: prof } } }));
  process.exit(0);
} else if (args.includes('+messages-send')) {
  process.stdout.write(JSON.stringify({ ok: true, data: { message_id: 'om_' + prof } }));
  process.exit(0);
} else {
  process.stderr.write('[event] ready\\n');
  if (prof === 'prof_a') {
    process.on('SIGTERM', () => {
      setTimeout(() => {
        appendFileSync(${JSON.stringify(logPath4)}, JSON.stringify({ ev: 'exit_a', prof }) + '\\n');
        process.exit(0);
      }, 200);
    });
  } else {
    process.on('SIGTERM', () => process.exit(0));
  }
  process.stdin.resume();
  setInterval(() => {}, 10000);
}
`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir4}:${prevPath ?? ''}`;
    try {
      const srv4 = await createWebServer({
        projectRoot: repo4,
        port: 0,
        userHome: home4,
        env: { TEKON_LARK_PROFILE: 'prof_a' },
      });
      servers.push(srv4);
      await srv4.listen();
      const owner4 = createOwnerSessionPrincipal(srv4.hub.hubDb, { label: 'Owner4', projectIds: ['*'] });

      // Start live gateway on prof_a
      const startA = await fetch(`${srv4.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${owner4.plaintextToken}` },
        body: JSON.stringify({ path: 'im.startLark' }),
      });
      expect(startA.status).toBe(200);

      // Fire hot-switch prof_a -> prof_b AND concurrently call im.sendTest 30ms later while prof_a is mid-SIGTERM!
      const switchPromise = fetch(`${srv4.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${owner4.plaintextToken}` },
        body: JSON.stringify({ path: 'im.updateConfig', input: { profile: 'prof_b' } }),
      });
      await new Promise((r) => setTimeout(r, 30));
      const sendDuringSwitchPromise = fetch(`${srv4.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${owner4.plaintextToken}` },
        body: JSON.stringify({ path: 'im.sendTest', input: { chatId: 'oc_hot_switch_target' } }),
      });
      const [switchRes, sendRes] = await Promise.all([switchPromise, sendDuringSwitchPromise]);
      expect(switchRes.status).toBe(200);
      const switchBody = (await switchRes.json()) as {
        result: { restarted: boolean; restartError: string | null; config: { effectiveProfile: string | null } };
      };
      expect(switchBody.result.restarted).toBe(true);
      expect(switchBody.result.restartError).toBeNull();
      expect(switchBody.result.config.effectiveProfile).toBe('prof_b');

      expect(sendRes.status).toBe(200);
      const sendBody = (await sendRes.json()) as { result: { messageId?: string; sent: boolean } };
      // MUST have waited and sent via prof_b — NEVER prof_a!
      expect(sendBody.result.sent).toBe(true);
      expect(sendBody.result.messageId).toBe('om_prof_b');

      // Stop gateway cleanly
      const stopB = await fetch(`${srv4.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${owner4.plaintextToken}` },
        body: JSON.stringify({ path: 'im.stopLark' }),
      });
      expect(stopB.status).toBe(200);

      // Verify prof_a consumers exited BEFORE prof_b consumers started!
      const events = readFileSync(logPath4, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { ev: string; prof: string; args?: string[] });
      const lastExitA = events.map((e) => e.ev).lastIndexOf('exit_a');
      const firstConsumeB = events.findIndex(
        (e) => e.ev === 'spawn' && e.prof === 'prof_b' && e.args?.includes('consume'),
      );
      expect(lastExitA).toBeGreaterThan(-1);
      expect(firstConsumeB).toBeGreaterThan(lastExitA);
    } finally {
      process.env.PATH = prevPath;
    }
  }, 25_000);
});
