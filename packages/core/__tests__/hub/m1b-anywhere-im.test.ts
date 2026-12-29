import { createECDH, createHash, createPublicKey, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  assertSafePushEndpointUrl,
  bindImAccount,
  buildLarkTaskCard,
  buildSanitizedPushPayload,
  completePasskeyRegistration,
  computeAppShellIntegrity,
  consumeStepUpToken,
  createAgentDiscoveryRegistry,
  createImCommandRouter,
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  createPairingSession,
  createPasskeyRegistrationChallenge,
  createProviderAdapterResolver,
  createStepUpChallenge,
  createWorkbenchRuntime,
  createWriteQueue,
  decryptRelayEnvelope,
  decryptWebPushAes128Gcm,
  deriveE2ESessionKey,
  dispatchWebPushNotifications,
  encryptRelayEnvelope,
  ensureVapidKeyPair,
  evaluateRiskGate,
  readDeliveryDeclaration,
  findDeviceByPrincipalId,
  generateE2ERelayKeyPair,
  httpsPostPinnedPublicIp,
  isPrivateOrRestrictedIp,
  issueScopedToken,
  LarkCliImAdapter,
  listHubAuditEvents,
  listHubDevices,
  listImBindings,
  listImTaskRoutes,
  listPasskeyCredentials,
  listPushSubscriptions,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  parseImCommandText,
  parseLarkCardActionEventLine,
  parseLarkMessageEventLine,
  redeemPairingCode,
  registerPushSubscription,
  resolveBoundImPrincipal,
  revokeHubDevice,
  touchDeviceLastSeenByPrincipal,
  unbindImAccount,
  unregisterPushSubscription,
  verifyAppShellIntegrity,
  verifyHubAuditChain,
  verifyStepUpAssertion,
  type AgentAdapter,
  type ImCommandExecutor,
  type ImStatusCardPayload,
} from '../../src/index.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

/** Encodes a P-256 public key PEM into standard COSE EC2 ES256 CBOR map (RFC 9052). */
function encodeCoseP256PublicKey(publicKeyPem: string): Buffer {
  const jwk = createPublicKey(publicKeyPem).export({ format: 'jwk' }) as { x: string; y: string };
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  // CBOR map(5): { 1: 2, 3: -7, -1: 1, -2: bstr(32) x, -3: bstr(32) y }
  return Buffer.concat([
    Buffer.from([0xa5]), // map(5)
    Buffer.from([0x01, 0x02]), // 1: 2 (kty=EC2)
    Buffer.from([0x03, 0x26]), // 3: -7 (alg=ES256)
    Buffer.from([0x20, 0x01]), // -1: 1 (crv=P-256)
    Buffer.from([0x21, 0x58, 0x20]), // -2: bstr(32)
    x,
    Buffer.from([0x22, 0x58, 0x20]), // -3: bstr(32)
    y,
  ]);
}

function buildAttestedRegistrationPayload(input: {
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
  const flags = Buffer.from([0x45]); // UP(0x01) + UV(0x04) + AT(0x40)
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(input.counter ?? 1, 0);
  const aaguid = Buffer.alloc(16, 0x11);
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
  const flags = Buffer.from([0x05]); // UP + UV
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

describe('M1b Core Hardened (Round 3): Pairing, COSE WebAuthn, RFC 8291 Push, E2E Relay & Feishu IM', () => {
  it('B1: enforces single-use pairing CAS, explicit empty scope/project rejection, viewer filtering, lastSeen & atomic revocation', () => {
    const fakeHome = makeTmp('tekon-m1b-home-');
    const db = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      expect(() =>
        createPairingSession(db, { label: 'Empty Scopes', scopes: [], projectIds: ['proj_a'], issuer: owner }),
      ).toThrow(/TOKEN_SCOPE_EMPTY/u);
      expect(() =>
        createPairingSession(db, { label: 'Empty Projects', scopes: ['read'], projectIds: [], issuer: owner }),
      ).toThrow(/TOKEN_PROJECT_EMPTY/u);

      const pairA = createPairingSession(db, {
        label: 'Phone A',
        scopes: ['read', 'operate', 'approve'],
        projectIds: ['proj_a'],
        baseUrl: 'https://tekon.tailnet.ts.net',
        issuer: owner,
      });
      const devA = redeemPairingCode(db, {
        code: pairA.pairingCode,
        deviceName: 'iPhone A',
        platform: 'ios',
        surface: 'pwa',
      });
      expect(devA.principal.kind).toBe('issued-token');
      expect(() =>
        redeemPairingCode(db, { code: pairA.pairingCode, deviceName: 'Attacker' }),
      ).toThrow(/PAIRING_CODE_USED/u);

      const pairB = createPairingSession(db, {
        label: 'Phone B',
        scopes: ['read', 'operate'],
        projectIds: ['proj_b'],
        issuer: owner,
      });
      const devB = redeemPairingCode(db, { code: pairB.pairingCode, deviceName: 'iPhone B' });

      const adminA = issueScopedToken(db, {
        label: 'Admin A',
        scopes: ['read', 'admin'],
        projectIds: ['proj_a'],
        issuer: owner,
      });
      expect(listHubDevices(db, { viewer: adminA.principal }).map((d) => d.id)).toEqual([devA.device.id]);

      const beforeSeen = findDeviceByPrincipalId(db, devA.principal.id)!.lastSeenAt;
      expect(touchDeviceLastSeenByPrincipal(db, devA.principal.id)).toBe(devA.device.id);
      const afterSeen = findDeviceByPrincipalId(db, devA.principal.id)!.lastSeenAt;
      expect(Date.parse(afterSeen!)).toBeGreaterThanOrEqual(Date.parse(beforeSeen!));

      const uaEcdh = createECDH('prime256v1');
      uaEcdh.generateKeys();
      registerPushSubscription(db, {
        principalId: devA.principal.id,
        deviceId: devA.device.id,
        endpoint: 'https://push.example.test/devA',
        p256dh: uaEcdh.getPublicKey().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      });
      revokeHubDevice(db, devA.device.id, owner);
      expect(findDeviceByPrincipalId(db, devA.principal.id)).toBeNull();
      expect(listPushSubscriptions(db, devA.principal.id)).toHaveLength(0);
      expect(listHubDevices(db).map((d) => d.id)).toEqual([devB.device.id]);
      expect(verifyHubAuditChain(db).valid).toBe(true);
    } finally {
      db.close();
    }
  });

  it('B2/B3: verifies COSE attestedCredentialData & first-passkey race (MF-B1), project-bound step-up & counter rollback (MF-B6), RFC 8291 aes128gcm Web Push decrypt round-trip (MF-B15)', async () => {
    const fakeHome = makeTmp('tekon-m1b-sec-');
    const db = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      const pair = createPairingSession(db, {
        label: 'Mobile Approver',
        scopes: ['read', 'operate', 'approve'],
        projectIds: ['proj_alpha', 'proj_beta'],
        issuer: owner,
      });
      const dev = redeemPairingCode(db, {
        code: pair.pairingCode,
        deviceName: 'iPhone 16 Pro',
        surface: 'pwa',
      });

      const readOnlyTok = issueScopedToken(db, {
        label: 'Read Only',
        scopes: ['read'],
        projectIds: ['proj_alpha'],
        issuer: owner,
      });

      // Open TWO concurrent first-passkey registration challenges before either completes (MF-B1 #2 race check!)
      const regCh1 = createPasskeyRegistrationChallenge(db, {
        principal: dev.principal,
        deviceId: dev.device.id,
        rpId: 'tekon.tailnet.ts.net',
        expectedOrigin: 'https://tekon.tailnet.ts.net',
      });
      const regCh2 = createPasskeyRegistrationChallenge(db, {
        principal: dev.principal,
        deviceId: dev.device.id,
        rpId: 'tekon.tailnet.ts.net',
        expectedOrigin: 'https://tekon.tailnet.ts.net',
      });

      const kp1 = generateKeyPairSync('ec', {
        namedCurve: 'P-256',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const credId1 = randomBytes(16).toString('base64url');
      const credId2 = randomBytes(16).toString('base64url');

      // Missing AT flag / 37-byte stub MUST be rejected (MF-B1 #1)!
      const shortAuthData = Buffer.concat([
        createHash('sha256').update('tekon.tailnet.ts.net').digest(),
        Buffer.from([0x05]),
        Buffer.alloc(4),
      ]);
      expect(() =>
        completePasskeyRegistration(db, {
          principal: dev.principal,
          deviceId: dev.device.id,
          challengeId: regCh1.id,
          credentialId: credId1,
          clientDataJsonBase64Url: Buffer.from(
            JSON.stringify({ type: 'webauthn.create', challenge: regCh1.challenge, origin: 'https://tekon.tailnet.ts.net' }),
          ).toString('base64url'),
          authenticatorDataBase64Url: shortAuthData.toString('base64url'),
        }),
      ).toThrow(/WEBAUTHN_AUTHDATA_INVALID/u);

      // Mismatched claimed credentialId vs attested credentialId MUST be rejected!
      const goodReg1 = buildAttestedRegistrationPayload({
        challenge: regCh1.challenge,
        origin: 'https://tekon.tailnet.ts.net',
        rpId: 'tekon.tailnet.ts.net',
        credentialId: credId1,
        publicKeyPem: kp1.publicKey,
        counter: 1,
      });
      expect(() =>
        completePasskeyRegistration(db, {
          principal: dev.principal,
          deviceId: dev.device.id,
          challengeId: regCh1.id,
          credentialId: credId2, // wrong!
          ...goodReg1,
        }),
      ).toThrow(/WEBAUTHN_CREDID_MISMATCH/u);

      // Complete 1st Passkey registration (deriving publicKey strictly from COSE CBOR!)
      const cred = completePasskeyRegistration(db, {
        principal: dev.principal,
        deviceId: dev.device.id,
        challengeId: regCh1.id,
        credentialId: credId1,
        ...goodReg1,
        label: 'FaceID',
      });
      expect(cred.counter).toBe(1);
      expect(listPasskeyCredentials(db, dev.principal.id)).toHaveLength(1);

      // Completing pre-issued 2nd challenge WITHOUT step-up MUST FAIL inside transaction (MF-B1 #2)!
      const reg2Payload = buildAttestedRegistrationPayload({
        challenge: regCh2.challenge,
        origin: 'https://tekon.tailnet.ts.net',
        rpId: 'tekon.tailnet.ts.net',
        credentialId: credId2,
        publicKeyPem: kp1.publicKey,
        counter: 1,
      });
      expect(() =>
        completePasskeyRegistration(db, {
          principal: dev.principal,
          deviceId: dev.device.id,
          challengeId: regCh2.id,
          credentialId: credId2,
          ...reg2Payload,
        }),
      ).toThrow(/STEP_UP_REQUIRED/u);

      // Step-up bound to proj_alpha + run_42
      const ch1 = createStepUpChallenge(db, {
        principal: dev.principal,
        projectId: 'proj_alpha',
        rpId: 'tekon.tailnet.ts.net',
        expectedOrigin: 'https://tekon.tailnet.ts.net',
        action: 'delivery.createPr',
        resourceId: 'run_42',
      });

      // Counter rollback 1 -> 0 rejected
      const rollbackZero = buildWebAuthnAssertion({
        challenge: ch1.challenge,
        origin: 'https://tekon.tailnet.ts.net',
        rpId: 'tekon.tailnet.ts.net',
        counter: 0,
        privateKeyPem: kp1.privateKey,
      });
      expect(() =>
        verifyStepUpAssertion(db, {
          principal: dev.principal,
          deviceId: dev.device.id,
          challengeId: ch1.id,
          credentialId: credId1,
          ...rollbackZero,
        }),
      ).toThrow(/STEP_UP_COUNTER_REPLAY/u);

      const goodAssert = buildWebAuthnAssertion({
        challenge: ch1.challenge,
        origin: 'https://tekon.tailnet.ts.net',
        rpId: 'tekon.tailnet.ts.net',
        counter: 2,
        privateKeyPem: kp1.privateKey,
      });
      const verified = verifyStepUpAssertion(db, {
        principal: dev.principal,
        deviceId: dev.device.id,
        challengeId: ch1.id,
        credentialId: credId1,
        ...goodAssert,
      });

      expect(
        consumeStepUpToken(db, {
          token: verified.stepUpToken,
          principalId: dev.principal.id,
          projectId: 'proj_beta',
          action: 'delivery.createPr',
          resourceId: 'run_42',
        }),
      ).toBe(false);
      expect(
        consumeStepUpToken(db, {
          token: verified.stepUpToken,
          principalId: dev.principal.id,
          projectId: 'proj_alpha',
          action: 'delivery.createPr',
          resourceId: 'run_42',
        }),
      ).toBe(true);
      expect(
        consumeStepUpToken(db, {
          token: verified.stepUpToken,
          principalId: dev.principal.id,
          projectId: 'proj_alpha',
          action: 'delivery.createPr',
          resourceId: 'run_42',
        }),
      ).toBe(false);

      expect(
        evaluateRiskGate({ action: 'delivery.createPr', surface: 'im_lark', principal: dev.principal }).code,
      ).toBe('IM_HIGH_RISK_FORBIDDEN');

      // SF-B1: Loose vapid.json permissions tightened back to 0o600
      const vapid1 = ensureVapidKeyPair({ userHome: fakeHome });
      const vapidFile = join(fakeHome, '.tekon', 'hub', 'vapid.json');
      chmodSync(vapidFile, 0o644);
      expect(ensureVapidKeyPair({ userHome: fakeHome }).publicKeyBase64Url).toBe(vapid1.publicKeyBase64Url);
      expect(statSync(vapidFile).mode & 0o777).toBe(0o600);

      // MF-B15 (#11): Real RFC 8291 `aes128gcm` Web Push encryption & subscriber-side decryption round-trip!
      const uaEcdh = createECDH('prime256v1');
      uaEcdh.generateKeys();
      const uaPrivB64 = uaEcdh.getPrivateKey().toString('base64url');
      const uaPubB64 = uaEcdh.getPublicKey().toString('base64url');
      const uaAuthB64 = randomBytes(16).toString('base64url');

      registerPushSubscription(db, {
        principalId: dev.principal.id,
        deviceId: dev.device.id,
        endpoint: 'https://push.example.test/rfc8291-ep',
        p256dh: uaPubB64,
        auth: uaAuthB64,
      });
      expect(() =>
        registerPushSubscription(db, {
          principalId: readOnlyTok.principal.id,
          endpoint: 'https://push.example.test/rfc8291-ep',
          p256dh: uaPubB64,
          auth: uaAuthB64,
        }),
      ).toThrow(/PUSH_ENDPOINT_CONFLICT/u);

      const pushPayload = buildSanitizedPushPayload({
        type: 'needs_you',
        projectId: 'proj_alpha',
        runId: 'run_42',
        projectName: 'SecretApp tkn_hub_1234567890abcdef',
        status: 'confirm_checkpoint',
      });
      expect(pushPayload.title).not.toContain('tkn_hub_1234567890abcdef');

      let capturedEncoding = '';
      let capturedCiphertext: Buffer | null = null;
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        capturedEncoding = headers['Content-Encoding'] ?? '';
        capturedCiphertext = Buffer.from(init?.body as Uint8Array);
        return new Response(null, { status: 201 });
      }) as typeof fetch;

      const dispatchRes = await dispatchWebPushNotifications(db, {
        userHome: fakeHome,
        payload: pushPayload,
        fetchFn: mockFetch,
      });
      expect(dispatchRes.delivered).toBe(1);
      expect(capturedEncoding).toBe('aes128gcm');
      expect(capturedCiphertext).toBeTruthy();
      // Wire bytes MUST NOT contain plaintext!
      expect(capturedCiphertext!.toString('utf8')).not.toContain('run_42');
      // Subscriber with (uaPriv, uaAuth) decrypts exact JSON payload cleanly!
      const decrypted = JSON.parse(
        decryptWebPushAes128Gcm({
          ciphertext: capturedCiphertext!,
          subscriberPrivateKeyBase64Url: uaPrivB64,
          subscriberAuthBase64Url: uaAuthB64,
        }).toString('utf8'),
      ) as { type: string; urlPath: string };
      expect(decrypted.type).toBe('needs_you');
      expect(decrypted.urlPath).toContain('run_42');

      expect(unregisterPushSubscription(db, dev.principal.id, 'https://push.example.test/rfc8291-ep')).toBe(true);

      // E2E relay + SRI check
      const kpA = generateE2ERelayKeyPair();
      const kpB = generateE2ERelayKeyPair();
      const keyA = deriveE2ESessionKey({
        localPrivateKeyBase64Url: kpA.privateKeyBase64Url,
        remotePublicKeyBase64Url: kpB.publicKeyBase64Url,
        sessionId: 'rs_1',
      });
      const keyB = deriveE2ESessionKey({
        localPrivateKeyBase64Url: kpB.privateKeyBase64Url,
        remotePublicKeyBase64Url: kpA.publicKeyBase64Url,
        sessionId: 'rs_1',
      });
      const sri = computeAppShellIntegrity('<html>ok</html>');
      expect(verifyAppShellIntegrity('<html>ok</html>', sri)).toBe(true);
      const env = encryptRelayEnvelope({
        sessionKey: keyA,
        sessionId: 'rs_1',
        seq: 1,
        plaintext: 'hello-relay',
        appShellSri: sri,
      });
      expect(
        decryptRelayEnvelope({
          sessionKey: keyB,
          envelope: env,
          expectedSessionId: 'rs_1',
          expectedAppShellSri: sri,
          lastAcceptedSeq: 0,
        }),
      ).toBe('hello-relay');
      expect(() =>
        decryptRelayEnvelope({
          sessionKey: keyB,
          envelope: env,
          expectedSessionId: 'rs_1',
          expectedAppShellSri: sri,
          lastAcceptedSeq: 1,
        }),
      ).toThrow(/E2E_REPLAY_DETECTED/u);
    } finally {
      db.close();
    }
  });

  it('B4: verifies IM botOpenId mention binding (#6), unknown card chat_type route verification (#7), card secret redaction (#4), and silent lark-cli timeout fail-closed (#9)', async () => {
    const fakeHome = makeTmp('tekon-m1b-im-');
    const db = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      const ownerSess = createOwnerSessionPrincipal(db, { label: 'Owner', projectIds: ['*'] });
      const imTok = issueScopedToken(db, {
        label: 'Lark Bot Token',
        scopes: ['read', 'operate', 'approve'],
        projectIds: ['proj_a'],
        issuer: owner,
      });

      expect(() =>
        bindImAccount(db, {
          channel: 'lark',
          externalUserId: 'ou_1',
          principalId: ownerSess.principal.id,
          actor: owner,
        }),
      ).toThrow(/IM_OWNER_BINDING_FORBIDDEN/u);

      const binding = bindImAccount(db, {
        channel: 'lark',
        externalUserId: 'ou_valid',
        principalId: imTok.principal.id,
        displayName: 'Operator',
        actor: owner,
      });

      // #6: Group mention matching binds strictly to botOpenId (never display name!)
      const msgWithBotId = parseLarkMessageEventLine(
        JSON.stringify({
          event_id: 'ev_b1',
          message_id: 'om_b1',
          chat_id: 'oc_g1',
          chat_type: 'group',
          sender_id: 'ou_valid',
          mentions: [{ id: { open_id: 'ou_real_bot_99' }, name: 'RenamedBot' }],
          text: '@RenamedBot /status',
        }),
        { botOpenId: 'ou_real_bot_99' },
      );
      expect(msgWithBotId?.mentionedBot).toBe(true);

      const msgWithoutKnownBot = parseLarkMessageEventLine(
        JSON.stringify({
          event_id: 'ev_b2',
          message_id: 'om_b2',
          chat_id: 'oc_g1',
          chat_type: 'group',
          sender_id: 'ou_valid',
          mentions: [{ id: { open_id: 'ou_other_person' }, name: 'Tekon Impostor' }],
          text: '@Tekon Impostor /status',
        }),
        { botOpenId: 'ou_real_bot_99' },
      );
      expect(msgWithoutKnownBot?.mentionedBot).toBe(false);

      // #4: Card redacts Tekon tokens inside projectName AND currentNodeName!
      const redactedCard = buildLarkTaskCard({
        projectId: 'proj_a',
        projectName: 'Proj tkn_hub_secret12345678',
        runId: 'run_1',
        title: 'Status',
        status: 'paused',
        currentNodeName: 'Node pair_secret9876543210',
        summaryMarkdown: 'Safe update',
        webDeepLink: 'https://tekon.local/?task=run_1',
        allowApproveCheckpoint: true,
        requiresStrongWebAction: true,
      });
      const cardJson = JSON.stringify(redactedCard);
      expect(cardJson).not.toContain('tkn_hub_secret12345678');
      expect(cardJson).not.toContain('pair_secret9876543210');
      expect(cardJson).not.toContain('task.approveCheckpoint');

      // #7: Card event without chat_type parses as 'unknown' and is REJECTED unless backed by explicit chatId binding OR persisted card route!
      const cardEvtNoType = parseLarkCardActionEventLine(
        JSON.stringify({
          event_id: 'card_ev_unk_1',
          message_id: 'om_c1',
          chat_id: 'oc_untrusted_group',
          operator_id: 'ou_valid',
          action_value: JSON.stringify({
            action: 'task.confirmBlueprint',
            projectId: 'proj_a',
            runId: 'run_new_1',
            decisionVersion: 2,
          }),
        }),
      );
      expect(cardEvtNoType?.chatType).toBe('unknown');

      let confirmedBpVersion: number | null = null;
      const sampleCard = (runId: string, projectId = 'proj_a'): ImStatusCardPayload => ({
        projectId,
        projectName: 'RepoA',
        runId,
        title: `任务 ${runId}`,
        status: 'paused',
        pauseReason: 'blueprint_review',
        summaryMarkdown: '动态计划已就绪',
        webDeepLink: `https://tekon.local/?project=${projectId}&task=${runId}`,
        decisionVersion: 2,
        allowConfirmBlueprint: true,
      });
      const executor: ImCommandExecutor = {
        async listTasks() {
          return [{ runId: 'run_1', status: 'running', projectId: 'proj_a', projectName: 'RepoA' }];
        },
        async getStatusCard(_p, runId) {
          return sampleCard(runId ?? 'run_1');
        },
        async startTask() {
          return sampleCard('run_new_1');
        },
        async pauseTask(_p, runId, _b, projectId) {
          return sampleCard(runId, projectId);
        },
        async resumeTask(_p, runId, _b, projectId) {
          return sampleCard(runId, projectId);
        },
        async approveCheckpoint(_p, runId, _v, _b, projectId) {
          return sampleCard(runId, projectId);
        },
        async confirmBlueprint(_p, runId, version, _b, projectId) {
          confirmedBpVersion = version;
          return { ...sampleCard(runId, projectId), status: 'running' };
        },
        async steerTask(_p, runId, _n, _b, projectId) {
          return sampleCard(runId, projectId);
        },
        buildWebDeepLink(runId) {
          return `https://tekon.local/?task=${runId ?? ''}`;
        },
      };
      const router = createImCommandRouter({ hubDb: db, executor });

      // Untrusted group card callback without persisted route MUST be denied!
      const deniedUnk = await router.handleCardAction(cardEvtNoType!);
      expect(deniedUnk.ok).toBe(false);
      expect(deniedUnk.deniedCode).toBe('IM_PRINCIPAL_NOT_BOUND');

      // Start task in p2p chat -> persists route -> unknown chat_type card callback from THAT chat succeeds!
      await router.handleMessage({
        channel: 'lark',
        eventId: 'ev_start_p2p',
        messageId: 'om_start_p2p',
        chatId: 'oc_p2p_ok',
        chatType: 'p2p',
        senderUserId: 'ou_valid',
        text: '/run 调研',
        timestamp: new Date().toISOString(),
      });
      expect(listImTaskRoutes(db, 'proj_a', 'run_new_1')).toHaveLength(1);

      const allowedCard = await router.handleCardAction({
        ...cardEvtNoType!,
        eventId: 'card_ev_ok_2',
        chatId: 'oc_p2p_ok',
      });
      expect(allowedCard.ok).toBe(true);
      expect(confirmedBpVersion).toBe(2);

      // Nit: /approve strictly requires `v<N>` prefix
      expect(parseImCommandText('/approve run_1 2')).toEqual({
        kind: 'unknown_slash',
        raw: '/approve',
      });
      expect(parseImCommandText('/approve run_1 v2')).toEqual({
        kind: 'approve',
        runId: 'run_1',
        decisionVersion: 2,
      });

      // #9: Silent hanging lark-cli child MUST fail closed on readyTimeoutMs (NEVER fake connected=true!)
      const silentStub = join(fakeHome, 'silent-lark-cli.mjs');
      writeFileSync(
        silentStub,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'auth') {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
}
process.stdin.resume();
setInterval(() => {}, 10000);
`,
        { mode: 0o755 },
      );
      const silentAdapter = new LarkCliImAdapter({ bin: silentStub, readyTimeoutMs: 250 });
      await expect(
        silentAdapter.start({
          onMessage: async () => undefined,
          onCardAction: async () => undefined,
        }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED/u);
      expect(silentAdapter.status().connected).toBe(false);

      // Genuine ready lark-cli child succeeds and stops cleanly
      const readyStub = join(fakeHome, 'ready-lark-cli.mjs');
      writeFileSync(
        readyStub,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'auth') {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready', open_id: 'ou_real_bot_99' } } }));
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
process.stderr.write('connected ready\\n');
setInterval(() => {}, 10000);
`,
        { mode: 0o755 },
      );
      const readyAdapter = new LarkCliImAdapter({ bin: readyStub, readyTimeoutMs: 2000 });
      await readyAdapter.start({
        onMessage: async () => undefined,
        onCardAction: async () => undefined,
      });
      expect(readyAdapter.status().connected).toBe(true);
      await readyAdapter.stop();
      expect(readyAdapter.status().running).toBe(false);

      // R3-07 + R4-03 + R5-04 + R6-03: Canonical IPv4 & 128-bit CIDR IPv6 SSRF filter (incl. full IANA 2001::/23, 3fff::/20, 5f00::/16)
      expect(() => assertSafePushEndpointUrl('https://127.0.0.1/push')).toThrow(/PUSH_ENDPOINT_SSRF_BLOCKED/u);
      expect(() => assertSafePushEndpointUrl('https://169.254.169.254/latest')).toThrow(/PUSH_ENDPOINT_SSRF_BLOCKED/u);
      expect(() => assertSafePushEndpointUrl('https://localhost/push')).toThrow(/PUSH_ENDPOINT_SSRF_BLOCKED/u);
      expect(() => assertSafePushEndpointUrl('https://push.example.test:8443/sub')).toThrow(/PUSH_ENDPOINT_INVALID/u);
      expect(isPrivateOrRestrictedIp('198.18.0.1')).toBe(true);
      expect(isPrivateOrRestrictedIp('203.0.113.5')).toBe(true);
      expect(isPrivateOrRestrictedIp('fd12::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('2001:db8::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('2001:2::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('2001:0002:0000:0000:0000:0000:0000:0001')).toBe(true);
      expect(isPrivateOrRestrictedIp('2001:5::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('2001:1ff::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('3fff::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('3fff:fff::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('5f00::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('2001:0000:4136::1')).toBe(true);
      expect(isPrivateOrRestrictedIp('8.8.8.8')).toBe(false);
      expect(isPrivateOrRestrictedIp('2001:4860:4860::8888')).toBe(false);
      expect(isPrivateOrRestrictedIp('3fff:1000::1')).toBe(false);
      expect(isPrivateOrRestrictedIp('2606:4700:4700::1111')).toBe(false);

      // R5-03 + R6-02: Real Node.js https.request pinned-IP tests (default autoSelectFamily `all: true`,
      // `agent: false` connection isolation, slow body fast-close, 302 redirect rejection, DNS timeout deadline!)
      const certDir = makeTmp('tekon-push-tls-');
      const keyPath = join(certDir, 'key.pem');
      const certPath = join(certDir, 'cert.pem');
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=push.example.test'],
        { stdio: 'ignore' },
      );
      let receivedPath = '';
      let acceptedSockets = 0;
      let resolveSlowBodyClosed!: () => void;
      const slowBodyClosed = new Promise<boolean>((resolve) => {
        resolveSlowBodyClosed = () => resolve(true);
      });
      const tlsSrv = createHttpsServer(
        { key: readFileSync(keyPath), cert: readFileSync(certPath) },
        (req, res) => {
          receivedPath = req.url ?? '';
          req.resume();
          if (req.url === '/redirect') {
            res.statusCode = 302;
            res.setHeader('Location', 'https://127.0.0.1/internal');
            res.end();
            return;
          }
          if (req.url === '/slow-body') {
            res.socket?.once('close', () => {
              resolveSlowBodyClosed();
            });
            res.writeHead(201, { 'Content-Type': 'text/plain' });
            res.write('partial');
            // Intentionally keep body open; client MUST resolve & destroy immediately after headers!
            return;
          }
          res.statusCode = 201;
          res.end();
        },
      );
      tlsSrv.on('secureConnection', () => {
        acceptedSockets += 1;
      });
      await new Promise<void>((r) => tlsSrv.listen(0, '127.0.0.1', () => r()));
      try {
        const srvPort = (tlsSrv.address() as { port: number }).port;
        const pinnedRes = await httpsPostPinnedPublicIp({
          url: new URL('https://push.example.test/pinned-check'),
          verifiedAddress: '127.0.0.1',
          verifiedFamily: 4,
          port: srvPort,
          rejectUnauthorized: false,
          headers: { 'Content-Type': 'application/octet-stream' },
          body: Buffer.from('cipher'),
        });
        expect(pinnedRes.status).toBe(201);
        expect(receivedPath).toBe('/pinned-check');

        // Second request MUST establish a brand-new isolated socket (`agent: false`, never reused!)
        // and destroy the slow response stream promptly after headers!
        const slowStart = Date.now();
        const pinnedRes2 = await httpsPostPinnedPublicIp({
          url: new URL('https://push.example.test/slow-body'),
          verifiedAddress: '127.0.0.1',
          verifiedFamily: 4,
          port: srvPort,
          rejectUnauthorized: false,
          headers: { 'Content-Type': 'application/octet-stream' },
          body: Buffer.from('cipher'),
          timeoutMs: 2_000,
        });
        expect(pinnedRes2.status).toBe(201);
        expect(Date.now() - slowStart).toBeLessThan(1_000);
        expect(acceptedSockets).toBeGreaterThanOrEqual(2);
        const closedInTime = await Promise.race([
          slowBodyClosed,
          new Promise<boolean>((r) => setTimeout(() => r(false), 1_000)),
        ]);
        expect(closedInTime).toBe(true);

        // 302 redirect MUST be rejected immediately
        await expect(
          httpsPostPinnedPublicIp({
            url: new URL('https://push.example.test/redirect'),
            verifiedAddress: '127.0.0.1',
            verifiedFamily: 4,
            port: srvPort,
            rejectUnauthorized: false,
            headers: { 'Content-Type': 'application/octet-stream' },
            body: Buffer.from('cipher'),
          }),
        ).rejects.toThrow(/PUSH_REDIRECT_BLOCKED/u);

        // DNS hanging beyond total deadline MUST fail fast under unified deadline!
        const subEcdh = createECDH('prime256v1');
        subEcdh.generateKeys();
        registerPushSubscription(db, {
          principalId: binding.principalId,
          endpoint: 'https://slow-dns.example.test/sub',
          p256dh: subEcdh.getPublicKey().toString('base64url'),
          auth: randomBytes(16).toString('base64url'),
        });
        const t0 = Date.now();
        const dnsTimeoutRes = await dispatchWebPushNotifications(db, {
          userHome: fakeHome,
          payload: buildSanitizedPushPayload({
            projectId: 'proj_a',
            runId: 'run_dns',
            title: 'DNS Timeout Check',
            status: 'paused',
            type: 'needs_you',
          }),
          timeoutMs: 120,
          lookupFn: () => new Promise(() => undefined),
        });
        expect(dnsTimeoutRes.failed).toBe(1);
        expect(Date.now() - t0).toBeLessThan(1_500);
      } finally {
        await new Promise<void>((r) => tlsSrv.close(() => r()));
      }

      // R5-01 + R5-02: Real WorkbenchRuntime two-client interleaved updateBlueprint / confirmBlueprint / saveTaskAsTemplate CAS regression!
      const rtRepo = makeTmp('tekon-m1b-cas-repo-');
      execFileSync('git', ['init', '-b', 'main'], { cwd: rtRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: rtRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: rtRepo, stdio: 'ignore' });
      writeFileSync(join(rtRepo, 'README.md'), '# cas test\n');
      execFileSync('git', ['add', '.'], { cwd: rtRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: rtRepo, stdio: 'ignore' });

      const rtDb = openTekonDatabase(join(rtRepo, '.tekon', 'tekon.sqlite'));
      migrateDatabase(rtDb);
      const rtQueue = createWriteQueue();
      const mockPlanner: AgentAdapter = {
        async runAgent() {
          const planJson = JSON.stringify({
            summary: 'Initial Dynamic Plan',
            nodes: [
              { id: 'step-1', name: 'Research', roleId: 'explorer', expectedDoc: 'research.md', confirmAfter: false },
            ],
          });
          return {
            provider: 'claude-code',
            exitCode: 0,
            durationMs: 5,
            outputFiles: [],
            assistantText: planJson,
          };
        },
      };
      const builtInRolesDir = resolve(import.meta.dirname, '../../../../roles');
      const builtInWorkflowsDir = resolve(import.meta.dirname, '../../../../workflows');
      const rt = createWorkbenchRuntime({
        db: rtDb,
        writeQueue: rtQueue,
        repoPath: rtRepo,
        builtInRolesDir,
        builtInWorkflowsDir,
        userHome: fakeHome,
        discovery: {
          ...createAgentDiscoveryRegistry(),
          async getSnapshot() {
            return {
              scannedAt: new Date().toISOString(),
              agents: [
                {
                  id: 'claude-code',
                  name: 'Claude Code',
                  status: 'ready',
                  executable: true,
                  models: ['claude-sonnet-4-5', 'claude-opus-4-6'],
                  efforts: ['low', 'medium', 'high'],
                  capabilities: [],
                },
                {
                  id: 'codex',
                  name: 'Codex',
                  status: 'ready',
                  executable: true,
                  models: ['gpt-6.3-astra'],
                  efforts: ['low', 'medium', 'high', 'xhigh'],
                  capabilities: [],
                },
                {
                  id: 'agy',
                  name: 'Antigravity',
                  status: 'ready',
                  executable: true,
                  models: ['gemini-4-neon'],
                  efforts: ['low', 'medium', 'high'],
                  capabilities: [],
                },
              ],
            };
          },
          async refresh() {
            return this.getSnapshot();
          },
        },
        resolver: createProviderAdapterResolver({
          defaultDriver: 'claude-code',
          adapters: { 'claude-code': mockPlanner, codex: mockPlanner, agy: mockPlanner },
        }),
      });
      try {
        const dyn = await rt.createTask({ mode: 'dynamic', prompt: 'CAS blueprint test' });
        await rt.waitForIdle(dyn.runId);
        const initial = rt.getTaskDetail(dyn.runId);
        expect(initial.blueprintStatus).toBe('review');
        const v0 = initial.decisionVersion;

        // Client A updates v0 -> v1 (returns frozen snapshot strictly at v1)
        const snapA = await rt.updateBlueprint(dyn.runId, {
          expectedDecisionVersion: v0,
          nodes: [
            { id: 'step-a', name: 'Plan A', roleId: 'explorer', expectedDoc: 'a.md', confirmAfter: false },
          ],
        });
        expect(snapA.decisionVersion).toBe(v0 + 1);
        expect(snapA.blueprint?.nodes[0]?.name).toBe('Plan A');

        // Client B concurrently updates v1 -> v2
        const snapB = await rt.updateBlueprint(dyn.runId, {
          expectedDecisionVersion: snapA.decisionVersion,
          nodes: [
            { id: 'step-b', name: 'Plan B', roleId: 'explorer', expectedDoc: 'b.md', confirmAfter: false },
          ],
        });
        expect(snapB.decisionVersion).toBe(v0 + 2);

        // Client A trying to confirm OR save-as-template using its reviewed v1 MUST fail with CHECKPOINT_STALE (cannot approve/save B's Plan B!)
        await expect(
          rt.confirmBlueprint(dyn.runId, { expectedDecisionVersion: snapA.decisionVersion }),
        ).rejects.toThrow(/CHECKPOINT_STALE/u);
        await expect(
          rt.saveTaskAsTemplate(dyn.runId, {
            name: 'Stale Template A',
            expectedDecisionVersion: snapA.decisionVersion,
          }),
        ).rejects.toThrow(/CHECKPOINT_STALE/u);

        // Client B saving template using verified v2 succeeds with Plan B!
        const savedTpl = await rt.saveTaskAsTemplate(dyn.runId, {
          name: 'Verified Template B',
          expectedDecisionVersion: snapB.decisionVersion,
        });
        expect(savedTpl.name).toBe('Verified Template B');
      } finally {
        rtDb.close();
      }

      // R3-01: Workbench v4 frozen delivery declaration passes extraction while legacy v1 still fails closed!
      const v4Decl = readDeliveryDeclaration(
        JSON.stringify({
          version: 4,
          templateId: 'devflow',
          delivery: { deliverable: true },
        }),
      );
      expect(v4Decl.ok).toBe(true);
      const legacyV1 = readDeliveryDeclaration(JSON.stringify({ version: 1, templateId: 'old' }));
      expect(legacyV1.ok).toBe(false);

      // R3-06: Text event missing chat_type parses as 'unknown' and is denied with IM_CHAT_TYPE_UNKNOWN!
      const unknownChatMsg = parseLarkMessageEventLine(
        JSON.stringify({
          event_id: 'ev_unk_txt',
          message_id: 'om_unk_txt',
          chat_id: 'oc_some_chat',
          sender_id: 'ou_valid',
          text: '/list',
        }),
      );
      expect(unknownChatMsg?.chatType).toBe('unknown');
      const unkRes = await router.handleMessage(unknownChatMsg!);
      expect(unkRes.ok).toBe(false);
      expect(unkRes.deniedCode).toBe('IM_CHAT_TYPE_UNKNOWN');

      // Bonus: Bare 64-char hex Owner session token is masked in Feishu cards
      const hex64 = 'a'.repeat(64);
      const hexCardJson = JSON.stringify(
        buildLarkTaskCard({
          projectId: 'proj_a',
          projectName: `Proj ${hex64}`,
          runId: 'run_1',
          title: 'Status',
          status: 'passed',
          summaryMarkdown: 'Done',
          webDeepLink: 'https://tekon.local/',
        }),
      );
      expect(hexCardJson).not.toContain(hex64);

      unbindImAccount(db, binding.id, owner);
      expect(listHubAuditEvents(db, { limit: 50 }).some((e) => e.type === 'hub.im.blueprint_confirmed')).toBe(true);
      expect(verifyHubAuditChain(db).valid).toBe(true);
    } finally {
      db.close();
    }
  });
});
