import { createECDH, createHash, createPublicKey, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  assertSafeLarkProfile,
  assertSafeLarkTarget,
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
  getHubSettings,
  httpsPostPinnedPublicIp,
  isLarkConsumerReadyStderrLine,
  isPrivateOrRestrictedIp,
  issueScopedToken,
  LarkCliImAdapter,
  listHubAuditEvents,
  listHubDevices,
  listImBindings,
  listImTaskRoutes,
  listLarkCliProfiles,
  listPasskeyCredentials,
  listPushSubscriptions,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  parseImCommandText,
  parseLarkCardActionEventLine,
  parseLarkMessageEventLine,
  probeLarkCliStatus,
  redeemPairingCode,
  registerPushSubscription,
  resolveBoundImPrincipal,
  revokeHubDevice,
  touchDeviceLastSeenByPrincipal,
  unbindImAccount,
  unregisterPushSubscription,
  updateHubSettings,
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
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
}
process.stdin.resume();
setInterval(() => {}, 10000);
`,
        { mode: 0o755 },
      );
      const silentAdapter = new LarkCliImAdapter({ bin: silentStub, profile: '', readyTimeoutMs: 250 });
      await expect(
        silentAdapter.start({
          onMessage: async () => undefined,
          onCardAction: async () => undefined,
        }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED/u);
      expect(silentAdapter.status().connected).toBe(false);

      // Genuine ready lark-cli child: verifies `--profile tekon` forwarding, sequential consumer boot
      // (ignores premature `started`/`listening`/`not ready` lines), `--user-id` vs `--chat-id` auto-selection,
      // and `updateStatusCard` profile forwarding!
      const invokeLogPath = join(fakeHome, 'lark-invocations.jsonl');
      const readyStub = join(fakeHome, 'ready-lark-cli.mjs');
      writeFileSync(
        readyStub,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(invokeLogPath)}, JSON.stringify({ t: Date.now(), args }) + '\\n');
const authIdx = args.indexOf('auth');
if (authIdx >= 0) {
  const profIdx = args.indexOf('--profile');
  const prof = profIdx >= 0 ? args[profIdx + 1] : undefined;
  process.stdout.write(JSON.stringify({ ok: true, brand: 'feishu', appId: 'cli_test', profile: prof, identities: { bot: { available: true, status: 'ready', openId: 'ou_real_bot_99', appName: 'TestBot' } } }));
  process.exit(0);
}
if (args.includes('+messages-send') || args.includes('+messages-reply') || args.includes('/open-apis/interactive/v1/card/update')) {
  process.stdout.write(JSON.stringify({ ok: true, data: { message_id: 'om_stub_1' } }));
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
process.stderr.write('[event] started bus daemon\\n');
process.stderr.write('[event] listening\\n');
process.stderr.write('[event] bus not ready yet\\n');
const delayMs = args.includes('im.message.receive_v1') ? 80 : 10;
setTimeout(() => {
  appendFileSync(${JSON.stringify(invokeLogPath)}, JSON.stringify({ t: Date.now(), ready: args }) + '\\n');
  process.stderr.write('[event] ready event_key=test\\n');
}, delayMs);
setInterval(() => {}, 10000);
`,
        { mode: 0o755 },
      );
      const probed = await probeLarkCliStatus({ bin: readyStub, profile: 'tekon' });
      expect(probed).toMatchObject({
        installed: true,
        botReady: true,
        brand: 'feishu',
        profile: 'tekon',
        appId: 'cli_test',
        appName: 'TestBot',
        botOpenId: 'ou_real_bot_99',
      });
      const readyAdapter = new LarkCliImAdapter({ bin: readyStub, profile: 'tekon', readyTimeoutMs: 2000 });
      await readyAdapter.start({
        onMessage: async () => undefined,
        onCardAction: async () => undefined,
      });
      expect(readyAdapter.status().connected).toBe(true);
      await readyAdapter.sendText('ou_target_user', 'hello user');
      await readyAdapter.sendStatusCard('oc_target_chat', sampleCard('run_new_1'));
      await readyAdapter.updateStatusCard('upd_tok_1', sampleCard('run_new_1'));
      await expect(readyAdapter.sendText('-bad-target', 'nope')).rejects.toThrow(/LARK_INVALID_TARGET/u);
      await expect(readyAdapter.sendStatusCard('-bad-target', sampleCard('run_new_1'))).rejects.toThrow(
        /LARK_INVALID_TARGET/u,
      );
      await readyAdapter.stop();
      expect(readyAdapter.status().running).toBe(false);
      expect(() => new LarkCliImAdapter({ bin: readyStub, profile: '--evil' })).toThrow(/LARK_INVALID_PROFILE/u);

      const logEntries = readFileSync(invokeLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { t: number; args?: string[]; ready?: string[] });
      const authCall = logEntries.find((e) => e.args?.includes('auth'));
      expect(authCall?.args).toEqual(['--profile', 'tekon', 'auth', 'status', '--json', '--verify']);
      const msgSpawnCall = logEntries.find((e) => e.args?.includes('im.message.receive_v1'));
      expect(msgSpawnCall?.args).toEqual([
        '--profile',
        'tekon',
        'event',
        'consume',
        'im.message.receive_v1',
        '--as',
        'bot',
      ]);
      const cardSpawnCall = logEntries.find((e) => e.args?.includes('card.action.trigger'));
      expect(cardSpawnCall?.args).toEqual([
        '--profile',
        'tekon',
        'event',
        'consume',
        'card.action.trigger',
        '--as',
        'bot',
      ]);
      const msgReadyIdx = logEntries.findIndex((e) => e.ready?.includes('im.message.receive_v1'));
      const cardSpawnIdx = logEntries.findIndex((e) => e.args?.includes('card.action.trigger'));
      expect(msgReadyIdx).toBeGreaterThan(-1);
      expect(cardSpawnIdx).toBeGreaterThan(msgReadyIdx);
      const sendUserCall = logEntries.find((e) => e.args?.includes('ou_target_user'));
      expect(sendUserCall?.args?.slice(0, 2)).toEqual(['--profile', 'tekon']);
      expect(sendUserCall?.args).toContain('--user-id');
      const sendChatCall = logEntries.find((e) => e.args?.includes('oc_target_chat'));
      expect(sendChatCall?.args?.slice(0, 2)).toEqual(['--profile', 'tekon']);
      expect(sendChatCall?.args).toContain('--chat-id');
      const updateCardCall = logEntries.find((e) => e.args?.includes('/open-apis/interactive/v1/card/update'));
      expect(updateCardCall?.args?.slice(0, 2)).toEqual(['--profile', 'tekon']);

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

  it('B5: enforces LarkCliImAdapter lifecycle safety (MF-01 early exit, MF-02 strict ready, MF-03 stop/restart race, SF-02..06)', async () => {
    const fakeHome = makeTmp('tekon-m1b-lark-hardening-');
    const prevEnvProfile = process.env.TEKON_LARK_PROFILE;
    delete process.env.TEKON_LARK_PROFILE;

    const cardPayload: ImStatusCardPayload = {
      projectId: 'proj_a',
      projectName: 'RepoA',
      runId: 'run_b5',
      title: 'Status',
      status: 'running',
      summaryMarkdown: 'ok',
      webDeepLink: 'https://tekon.local/?task=run_b5',
    };

    try {
      // MF-02: Positive-match ready stderr classifier rejects negated / misleading lines
      expect(isLarkConsumerReadyStderrLine('[event] ready event_key=im.message.receive_v1')).toBe(true);
      expect(isLarkConsumerReadyStderrLine('[event] connected')).toBe(true);
      expect(isLarkConsumerReadyStderrLine('[event] subscribed')).toBe(true);
      expect(isLarkConsumerReadyStderrLine('[event] started bus daemon')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] listening')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] bus not ready yet')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] not connected')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] not subscribed')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] disconnected')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] failed ready check')).toBe(false);

      // SF-04: Control chars / whitespace / leading dash rejected & sanitized
      expect(() => assertSafeLarkProfile('bad\n\x00prof')).toThrow(/LARK_INVALID_PROFILE/u);
      try {
        assertSafeLarkProfile('bad\n\x07prof');
      } catch (err) {
        expect((err as Error).message).not.toContain('\n');
        expect((err as Error).message).not.toContain('\x07');
      }
      expect(() => assertSafeLarkTarget('oc_123 bad')).toThrow(/LARK_INVALID_TARGET/u);
      expect(() => assertSafeLarkTarget('oc_123\x00')).toThrow(/LARK_INVALID_TARGET/u);

      // MF-01 (a): Message consumer exits early with code 2 -> start() MUST reject (never resolve!)
      const msgCrashStub = join(fakeHome, 'msg-crash.mjs');
      writeFileSync(
        msgCrashStub,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else if (args.includes('im.message.receive_v1')) {
  setTimeout(() => process.exit(2), 20);
  process.stdin.resume();
} else {
  process.stderr.write('[event] ready\\n');
  process.stdin.resume();
  setInterval(() => {}, 10000);
}
`,
        { mode: 0o755 },
      );
      const msgCrashAdapter = new LarkCliImAdapter({ bin: msgCrashStub, profile: '', readyTimeoutMs: 1500 });
      await expect(
        msgCrashAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED.*code=2/u);
      expect(msgCrashAdapter.status().running).toBe(false);
      expect(msgCrashAdapter.status().connected).toBe(false);

      // MF-01 (b): Card consumer exits early with code 2 -> start() MUST reject & clean up message consumer!
      const cardCrashStub = join(fakeHome, 'card-crash.mjs');
      writeFileSync(
        cardCrashStub,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else if (args.includes('card.action.trigger')) {
  setTimeout(() => process.exit(2), 20);
  process.stdin.resume();
} else {
  process.stderr.write('[event] ready\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {}, 10000);
}
`,
        { mode: 0o755 },
      );
      const cardCrashAdapter = new LarkCliImAdapter({ bin: cardCrashStub, profile: '', readyTimeoutMs: 1500 });
      await expect(
        cardCrashAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED.*code=2/u);
      expect(cardCrashAdapter.status().running).toBe(false);
      expect(cardCrashAdapter.status().connected).toBe(false);

      // MF-01 (c): Message consumer dies WHILE card consumer is still waiting for ready -> start() rejects immediately!
      const msgDiesDuringCardStub = join(fakeHome, 'msg-dies-during-card.mjs');
      writeFileSync(
        msgDiesDuringCardStub,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else if (args.includes('im.message.receive_v1')) {
  process.stderr.write('[event] ready\\n');
  setTimeout(() => process.exit(3), 60);
  process.stdin.resume();
} else {
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {}, 10000);
}
`,
        { mode: 0o755 },
      );
      const t0 = Date.now();
      const midCrashAdapter = new LarkCliImAdapter({
        bin: msgDiesDuringCardStub,
        profile: '',
        readyTimeoutMs: 4000,
      });
      await expect(
        midCrashAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED.*code=3/u);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(midCrashAdapter.status().running).toBe(false);

      // MF-02: Negated stderr + malformed/error JSON stdout MUST NOT mark ready!
      const negatedStub = join(fakeHome, 'negated-ready.mjs');
      writeFileSync(
        negatedStub,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
}
process.stderr.write('[event] not connected\\n');
process.stderr.write('[event] not subscribed\\n');
process.stderr.write('[event] bus not ready yet\\n');
process.stdout.write('{"error":"not ready"}\\n');
process.stdout.write('{invalid-json\\n');
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 10000);
`,
        { mode: 0o755 },
      );
      const negatedAdapter = new LarkCliImAdapter({ bin: negatedStub, profile: '', readyTimeoutMs: 250 });
      await expect(
        negatedAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED/u);
      expect(negatedAdapter.status().connected).toBe(false);

      // MF-03: stop() mid-probe immediately followed by start() MUST NOT swallow the second start()!
      const raceLog = join(fakeHome, 'race-log.jsonl');
      const slowProbeStub = join(fakeHome, 'slow-probe.mjs');
      writeFileSync(
        slowProbeStub,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(raceLog)}, JSON.stringify(args) + '\\n');
if (args.includes('auth')) {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
    process.exit(0);
  }, 100);
} else {
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setTimeout(() => process.stderr.write('[event] ready\\n'), 30);
  setInterval(() => {}, 10000);
}
`,
        { mode: 0o755 },
      );
      const raceAdapter = new LarkCliImAdapter({ bin: slowProbeStub, profile: '', readyTimeoutMs: 2000 });
      const firstStart = raceAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined });
      await new Promise((r) => setTimeout(r, 20));
      await raceAdapter.stop();
      await raceAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined });
      await firstStart;
      expect(raceAdapter.status().running).toBe(true);
      expect(raceAdapter.status().connected).toBe(true);
      await raceAdapter.stop();
      const raceCalls = readFileSync(raceLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as string[]);
      expect(raceCalls.filter((a) => a.includes('auth')).length).toBe(2);
      expect(raceCalls.some((a) => a.includes('im.message.receive_v1'))).toBe(true);
      expect(raceCalls.some((a) => a.includes('card.action.trigger'))).toBe(true);

      // SF-02 + SF-03 + SF-05 + SF-06: Offline --verify fallback, ENOENT detection, invalid profile 0 spawns,
      // frozen profile across env mutation, plus ou_ card / oc_ text / replyToMessageId forwarding!
      const fallbackLog = join(fakeHome, 'fallback-log.jsonl');
      const fallbackStub = join(fakeHome, 'fallback-lark.mjs');
      writeFileSync(
        fallbackStub,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(fallbackLog)}, JSON.stringify(args) + '\\n');
if (args.includes('--verify')) {
  process.stderr.write('network unreachable\\n');
  process.exit(1);
}
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, brand: 'feishu', appId: 'cli_offline', identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
}
if (args.includes('+messages-send') || args.includes('+messages-reply')) {
  process.stdout.write(JSON.stringify({ ok: true, data: { message_id: 'om_fb_1' } }));
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
process.stderr.write('[event] ready\\n');
setInterval(() => {}, 10000);
`,
        { mode: 0o755 },
      );

      // Invalid profile MUST NOT invoke subprocess at all (verify exact 0-delta spawn count!)
      const beforeInvalidCount = existsSync(fallbackLog)
        ? readFileSync(fallbackLog, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      const badProbe = await probeLarkCliStatus({ bin: fallbackStub, profile: '--evil' });
      expect(badProbe.installed).toBe(false);
      expect(badProbe.error).toContain('LARK_INVALID_PROFILE');
      const afterInvalidCount = existsSync(fallbackLog)
        ? readFileSync(fallbackLog, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      expect(afterInvalidCount).toBe(beforeInvalidCount);

      // Missing binary reports installed=false via err.code === ENOENT
      const missingProbe = await probeLarkCliStatus({ bin: join(fakeHome, 'nonexistent-lark-cli'), profile: '' });
      expect(missingProbe.installed).toBe(false);
      expect(missingProbe.error).toContain('未安装');

      // Offline --verify falls back cleanly to `auth status --json`
      const offlineProbe = await probeLarkCliStatus({ bin: fallbackStub, profile: 'tekon' });
      expect(offlineProbe).toMatchObject({
        installed: true,
        botReady: true,
        profile: 'tekon',
        appId: 'cli_offline',
      });

      // Adapter constructed with no profile freezes default profile even if TEKON_LARK_PROFILE is later set
      const frozenAdapter = new LarkCliImAdapter({ bin: fallbackStub, readyTimeoutMs: 2000 });
      process.env.TEKON_LARK_PROFILE = 'mutated_later';
      await frozenAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined });
      await frozenAdapter.stop();

      // Send paths: oc_ text, ou_ card, text reply, card reply with profile, invalid target 0-delta spawn
      const profAdapter = new LarkCliImAdapter({ bin: fallbackStub, profile: 'tekon' });
      await profAdapter.sendText('oc_text_chat', 'hi chat');
      await profAdapter.sendStatusCard('ou_card_user', cardPayload);
      await profAdapter.sendText('oc_text_chat', 'hi reply', 'om_parent_1');
      await profAdapter.sendStatusCard('oc_text_chat', cardPayload, 'om_card_parent_1');
      const beforeBadTarget = readFileSync(fallbackLog, 'utf8').trim().split('\n').length;
      await expect(profAdapter.sendText('oc_text_chat', 'bad reply', '-evil')).rejects.toThrow(
        /LARK_INVALID_TARGET/u,
      );
      expect(readFileSync(fallbackLog, 'utf8').trim().split('\n').length).toBe(beforeBadTarget);

      const fbCalls = readFileSync(fallbackLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as string[]);
      expect(fbCalls.some((a) => a.includes('--evil'))).toBe(false);
      expect(fbCalls.some((a) => a.includes('mutated_later'))).toBe(false);
      expect(fbCalls).toContainEqual(['--profile', 'tekon', 'auth', 'status', '--json', '--verify']);
      expect(fbCalls).toContainEqual(['--profile', 'tekon', 'auth', 'status', '--json']);
      const ocTextCall = fbCalls.find((a) => a.includes('oc_text_chat') && a.includes('+messages-send'));
      expect(ocTextCall?.slice(0, 2)).toEqual(['--profile', 'tekon']);
      expect(ocTextCall).toContain('--chat-id');
      const ouCardCall = fbCalls.find((a) => a.includes('ou_card_user') && a.includes('+messages-send'));
      expect(ouCardCall?.slice(0, 2)).toEqual(['--profile', 'tekon']);
      expect(ouCardCall).toContain('--user-id');
      const replyCall = fbCalls.find((a) => a.includes('om_parent_1') && a.includes('+messages-reply'));
      expect(replyCall?.slice(0, 2)).toEqual(['--profile', 'tekon']);
      expect(replyCall).toContain('--message-id');
      const cardReplyCall = fbCalls.find((a) => a.includes('om_card_parent_1') && a.includes('+messages-reply'));
      expect(cardReplyCall?.slice(0, 2)).toEqual(['--profile', 'tekon']);
      expect(cardReplyCall).toContain('--message-id');
      expect(cardReplyCall).toContain('interactive');
    } finally {
      if (prevEnvProfile === undefined) delete process.env.TEKON_LARK_PROFILE;
      else process.env.TEKON_LARK_PROFILE = prevEnvProfile;
    }
  });

  it('B6: closes MF-01-R2 (exit vs delayed close), MF-02-R2 (boolean-false/error JSON), MF-03-R2 (Gen-1 cleanup isolation), MF-04-R2 (zero startup-failure side effects) & SF-03/05', async () => {
    const fakeHome = makeTmp('tekon-m1b-lark-r2-');
    const prevEnvProfile = process.env.TEKON_LARK_PROFILE;
    delete process.env.TEKON_LARK_PROFILE;
    const adaptersToClean: LarkCliImAdapter[] = [];

    try {
      // MF-02-R2: Reject boolean false / waiting state / error envelopes / object sender_id!
      expect(isLarkConsumerReadyStderrLine('[event] ready=false')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] connected: false')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('waiting for state=ready')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] status=ready')).toBe(true);
      expect(
        parseLarkMessageEventLine(
          JSON.stringify({
            ok: false,
            error: 'bad',
            message_id: 'om_a',
            chat_id: 'oc_a',
            sender_id: {},
            text: 'bad',
          }),
        ),
      ).toBeNull();
      expect(
        parseLarkMessageEventLine(
          JSON.stringify({
            message_id: 'om_b',
            chat_id: 'oc_b',
            sender_id: { open_id: 'ou_nested' },
            text: 'bad',
          }),
        ),
      ).toBeNull();
      expect(
        parseLarkCardActionEventLine(
          JSON.stringify({
            ok: false,
            event_id: 'ev_1',
            chat_id: 'oc_a',
            operator_id: 'ou_a',
            action_value: { action: 'task.pause' },
          }),
        ),
      ).toBeNull();
      // SF-04: Reject leading/trailing control chars before trim
      expect(() => assertSafeLarkProfile('tekon\n')).toThrow(/LARK_INVALID_PROFILE/u);
      expect(() => assertSafeLarkTarget('\toc_123')).toThrow(/LARK_INVALID_TARGET/u);

      // MF-02-R2 subprocess: `[event] ready=false` MUST NOT connect!
      const boolFalseStub = join(fakeHome, 'bool-false.mjs');
      writeFileSync(
        boolFalseStub,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else {
  process.stderr.write('[event] ready=false\\n');
  process.stderr.write('[event] connected: false\\n');
  process.stderr.write('waiting for state=ready\\n');
  process.stdout.write(JSON.stringify({ ok: false, error: 'bad', message_id: 'om_a', chat_id: 'oc_a', sender_id: {}, text: 'bad' }) + '\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {}, 10000);
}
`,
        { mode: 0o755 },
      );
      let falseHandlerCalled = false;
      const boolFalseAdapter = new LarkCliImAdapter({ bin: boolFalseStub, profile: '', readyTimeoutMs: 250 });
      adaptersToClean.push(boolFalseAdapter);
      await expect(
        boolFalseAdapter.start({
          onMessage: async () => {
            falseHandlerCalled = true;
          },
          onCardAction: async () => {
            falseHandlerCalled = true;
          },
        }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED/u);
      expect(falseHandlerCalled).toBe(false);
      expect(boolFalseAdapter.status().connected).toBe(false);

      // MF-01-R2: Message consumer exits with code 3 while a grandchild holds inherited stdio open (close delayed!)
      // -> `exit` listener MUST catch it immediately and fail start()!
      const exitBeforeCloseStub = join(fakeHome, 'exit-before-close.mjs');
      writeFileSync(
        exitBeforeCloseStub,
        `#!/usr/bin/env node
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else if (args.includes('im.message.receive_v1')) {
  process.stderr.write('[event] ready\\n');
  // Grandchild inherits stdio for 600ms so 'close' is delayed well past parent 'exit'!
  const hold = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600)'], { stdio: 'inherit' });
  hold.unref();
  setTimeout(() => process.exit(3), 25);
} else {
  setTimeout(() => process.stderr.write('[event] ready\\n'), 150);
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {}, 10000);
}
`,
        { mode: 0o755 },
      );
      const exitBeforeCloseAdapter = new LarkCliImAdapter({
        bin: exitBeforeCloseStub,
        profile: '',
        readyTimeoutMs: 2000,
      });
      adaptersToClean.push(exitBeforeCloseAdapter);
      await expect(
        exitBeforeCloseAdapter.start({
          onMessage: async () => undefined,
          onCardAction: async () => undefined,
        }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED.*code=3/u);
      expect(exitBeforeCloseAdapter.status().running).toBe(false);
      expect(exitBeforeCloseAdapter.status().connected).toBe(false);

      // MF-04-R2: Message arrives during startup while card consumer crashes -> ZERO handler invocation & ZERO outbound reply!
      const startupSideEffectLog = join(fakeHome, 'side-effect.jsonl');
      const startupFailMsgStub = join(fakeHome, 'startup-fail-msg.mjs');
      writeFileSync(
        startupFailMsgStub,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else if (args.includes('+messages-send') || args.includes('+messages-reply')) {
  appendFileSync(${JSON.stringify(startupSideEffectLog)}, JSON.stringify(args) + '\\n');
  process.stdout.write(JSON.stringify({ ok: true, data: { message_id: 'om_leaked' } }));
  process.exit(0);
} else if (args.includes('im.message.receive_v1')) {
  process.stdout.write(JSON.stringify({ event_id: 'ev_early_1', message_id: 'om_early_1', chat_id: 'oc_early', chat_type: 'p2p', sender_id: 'ou_u1', text: '/run leaked' }) + '\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {}, 10000);
} else {
  setTimeout(() => process.exit(2), 40);
  process.stdin.resume();
}
`,
        { mode: 0o755 },
      );
      let leakedHandlerInvoked = false;
      const startupFailAdapter = new LarkCliImAdapter({
        bin: startupFailMsgStub,
        profile: '',
        readyTimeoutMs: 2000,
      });
      adaptersToClean.push(startupFailAdapter);
      await expect(
        startupFailAdapter.start({
          onMessage: async () => {
            leakedHandlerInvoked = true;
            await new Promise((r) => setTimeout(r, 120));
            return { ok: true, text: 'should never be sent' };
          },
          onCardAction: async () => undefined,
        }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED.*code=2/u);
      await new Promise((r) => setTimeout(r, 200));
      expect(leakedHandlerInvoked).toBe(false);
      expect(existsSync(startupSideEffectLog)).toBe(false);

      // MF-03-R2: Deterministic handshake — Gen-1 message consumer crashes unexpectedly while Gen-1 card consumer
      // stays mid-teardown; Gen-2 starts cleanly in the meantime -> Gen-1 async cleanup MUST NOT overwrite Gen-2 lastError!
      const genStateFile = join(fakeHome, 'gen-counter.txt');
      const gen1CrashFlag = join(fakeHome, 'gen1-crash.flag');
      const gen1CardReleaseFlag = join(fakeHome, 'gen1-card-release.flag');
      const gen1CardExitedFlag = join(fakeHome, 'gen1-card-exited.flag');
      writeFileSync(genStateFile, '0', 'utf8');
      const genIsolationStub = join(fakeHome, 'gen-isolation.mjs');
      writeFileSync(
        genIsolationStub,
        `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('auth')) {
  const n = Number(readFileSync(${JSON.stringify(genStateFile)}, 'utf8').trim()) + 1;
  writeFileSync(${JSON.stringify(genStateFile)}, String(n), 'utf8');
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else {
  const gen = Number(readFileSync(${JSON.stringify(genStateFile)}, 'utf8').trim());
  process.stderr.write('[event] ready\\n');
  if (gen === 1 && args.includes('im.message.receive_v1')) {
    const poll = setInterval(() => {
      if (existsSync(${JSON.stringify(gen1CrashFlag)})) {
        clearInterval(poll);
        process.exit(4);
      }
    }, 15);
    process.stdin.resume();
  } else if (gen === 1 && args.includes('card.action.trigger')) {
    // Hold exit on SIGTERM until test signals release (after Gen-2 is connected)
    process.on('SIGTERM', () => {
      const waitRel = setInterval(() => {
        if (existsSync(${JSON.stringify(gen1CardReleaseFlag)})) {
          clearInterval(waitRel);
          writeFileSync(${JSON.stringify(gen1CardExitedFlag)}, 'done', 'utf8');
          process.exit(0);
        }
      }, 15);
    });
    process.stdin.resume();
    setInterval(() => {}, 10000);
  } else {
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
    setInterval(() => {}, 10000);
  }
}
`,
        { mode: 0o755 },
      );
      const genAdapter = new LarkCliImAdapter({ bin: genIsolationStub, profile: '', readyTimeoutMs: 4000 });
      adaptersToClean.push(genAdapter);
      await genAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined });
      expect(genAdapter.status().connected).toBe(true);
      // Deterministically trigger Gen-1 message consumer crash AFTER Gen-1 is fully connected
      writeFileSync(gen1CrashFlag, 'crash', 'utf8');
      for (let i = 0; i < 100 && genAdapter.status().running; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(genAdapter.status().running).toBe(false);
      expect(genAdapter.status().lastError).toContain('code=4');
      // Start Gen-2 BEFORE releasing Gen-1 card consumer teardown
      await genAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined });
      expect(genAdapter.status()).toEqual({ running: true, connected: true, lastError: null });
      // Release Gen-1 card consumer and wait for its teardown to complete -> Gen-2 lastError MUST STAY null!
      writeFileSync(gen1CardReleaseFlag, 'release', 'utf8');
      for (let i = 0; i < 100 && !existsSync(gen1CardExitedFlag); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(existsSync(gen1CardExitedFlag)).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(genAdapter.status()).toEqual({ running: true, connected: true, lastError: null });
      await genAdapter.stop();

      // SF-03 & SF-05: Explicit auth failure under `--verify` MUST NOT fall back to local status,
      // and stderr mentioning `ENOENT` on an installed binary MUST NOT claim `installed: false`!
      const strictAuthLog = join(fakeHome, 'strict-auth.jsonl');
      const strictAuthStub = join(fakeHome, 'strict-auth.mjs');
      writeFileSync(
        strictAuthStub,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(strictAuthLog)}, JSON.stringify(args) + '\\n');
if (args.includes('enoent_stderr_prof')) {
  process.stderr.write('open /tmp/missing.json: ENOENT\\n');
  process.exit(1);
} else {
  process.stdout.write(JSON.stringify({ ok: false, error: 'invalid_app_secret' }));
  process.exit(1);
}
`,
        { mode: 0o755 },
      );
      const explicitAuthFail = await probeLarkCliStatus({ bin: strictAuthStub, profile: 'revoked_prof' });
      expect(explicitAuthFail.installed).toBe(true);
      expect(explicitAuthFail.botReady).toBe(false);
      const strictCalls = readFileSync(strictAuthLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as string[]);
      // Must NOT have retried without `--verify` when explicit structured `{ ok: false }` was returned!
      expect(strictCalls).toEqual([['--profile', 'revoked_prof', 'auth', 'status', '--json', '--verify']]);

      const stderrEnoentProbe = await probeLarkCliStatus({
        bin: strictAuthStub,
        profile: 'enoent_stderr_prof',
      });
      expect(stderrEnoentProbe.installed).toBe(true);
      expect(stderrEnoentProbe.error).not.toContain('未安装');
    } finally {
      for (const a of adaptersToClean) {
        await a.stop().catch(() => {});
      }
      if (prevEnvProfile === undefined) delete process.env.TEKON_LARK_PROFILE;
      else process.env.TEKON_LARK_PROFILE = prevEnvProfile;
    }
  });

  it('B7: closes MF-01-R3/R4 (strict ready metadata allowlist), MF-02-R3/R4 (concurrent/crashed stop waits for handlers), and MF-03-R3/R4 (strict --verify fallback)', async () => {
    const fakeHome = makeTmp('tekon-m1b-lark-r3-');
    const prevEnvProfile = process.env.TEKON_LARK_PROFILE;
    delete process.env.TEKON_LARK_PROFILE;
    const adaptersToClean: LarkCliImAdapter[] = [];
    const deferredReleases: Array<() => void> = [];

    try {
      // MF-01-R3 / MF-01-R4 / MF-02-R5: Strict ASCII allowlist rejects misleading prefixes, unbalanced quotes, non-ASCII, and unknown keys!
      expect(isLarkConsumerReadyStderrLine('[event] ready = 0')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] ready check started')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] ready ok=false')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] ready ok="false"')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] ready status=waiting')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] ready error=invalid_app_secret')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[status=waiting] ready')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] status="ready')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] ready profile=\u212A')).toBe(false);
      expect(isLarkConsumerReadyStderrLine('[event] ready event_key=im.message.receive_v1')).toBe(true);
      expect(isLarkConsumerReadyStderrLine('[event] status=ready event_key=card.action.trigger')).toBe(true);
      expect(isLarkConsumerReadyStderrLine('[event] status="ready"')).toBe(true);

      const misleadingReadyStub = join(fakeHome, 'misleading-ready.mjs');
      writeFileSync(
        misleadingReadyStub,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else {
  process.stderr.write('[event] ready check started\\n');
  process.stderr.write('[event] ready = 0\\n');
  process.stderr.write('[event] ready ok="false"\\n');
  process.stderr.write('[event] ready status=waiting\\n');
  process.stderr.write('[event] ready error=invalid_app_secret\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {}, 10000);
}
`,
        { mode: 0o755 },
      );
      const misleadingAdapter = new LarkCliImAdapter({
        bin: misleadingReadyStub,
        profile: '',
        readyTimeoutMs: 250,
      });
      adaptersToClean.push(misleadingAdapter);
      await expect(
        misleadingAdapter.start({ onMessage: async () => undefined, onCardAction: async () => undefined }),
      ).rejects.toThrow(/LARK_CONSUMER_START_FAILED/u);
      expect(misleadingAdapter.status().connected).toBe(false);

      // MF-02-R3 / MF-02-R4: Deterministic test — consumer crashes while Gen-1 handler is blocked;
      // BOTH concurrent stop-A and stop-B MUST wait until Gen-1 handler completes before resolving!
      const crashSignalFile = join(fakeHome, 'trigger-crash.flag');
      const crashDuringHandlerStub = join(fakeHome, 'crash-during-handler.mjs');
      writeFileSync(
        crashDuringHandlerStub,
        `#!/usr/bin/env node
import { existsSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('auth')) {
  process.stdout.write(JSON.stringify({ ok: true, identities: { bot: { available: true, status: 'ready' } } }));
  process.exit(0);
} else if (args.includes('im.message.receive_v1')) {
  process.stderr.write('[event] ready\\n');
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ event_id: 'ev_blk_1', message_id: 'om_blk_1', chat_id: 'oc_blk', chat_type: 'p2p', sender_id: 'ou_u1', text: '/status' }) + '\\n');
  }, 40);
  const poll = setInterval(() => {
    if (existsSync(${JSON.stringify(crashSignalFile)})) {
      clearInterval(poll);
      process.exit(4);
    }
  }, 15);
  process.stdin.resume();
} else {
  process.stderr.write('[event] ready\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {}, 10000);
}
`,
        { mode: 0o755 },
      );

      let handlerStartedResolve: () => void = () => {};
      const handlerStarted = new Promise<void>((r) => {
        handlerStartedResolve = r;
      });
      let releaseHandler: () => void = () => {};
      const handlerGate = new Promise<void>((r) => {
        releaseHandler = r;
      });
      deferredReleases.push(releaseHandler);
      let handlerDone = false;

      const crashHandlerAdapter = new LarkCliImAdapter({
        bin: crashDuringHandlerStub,
        profile: '',
        readyTimeoutMs: 2000,
      });
      adaptersToClean.push(crashHandlerAdapter);
      await crashHandlerAdapter.start({
        onMessage: async () => {
          handlerStartedResolve();
          await handlerGate;
          handlerDone = true;
        },
        onCardAction: async () => undefined,
      });
      await handlerStarted;
      // Trigger Gen-1 message consumer crash while onMessage is blocked
      writeFileSync(crashSignalFile, 'crash', 'utf8');
      for (let i = 0; i < 40 && crashHandlerAdapter.status().running; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(crashHandlerAdapter.status().running).toBe(false);
      expect(crashHandlerAdapter.status().lastError).toContain('code=4');

      // Concurrent stop-A + stop-B — NEITHER may resolve while Gen-1 handler is still blocked!
      let stopAResolved = false;
      let stopBResolved = false;
      const stopA = crashHandlerAdapter.stop().then(() => {
        stopAResolved = true;
      });
      const stopB = crashHandlerAdapter.stop().then(() => {
        stopBResolved = true;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(stopAResolved).toBe(false);
      expect(stopBResolved).toBe(false);
      expect(handlerDone).toBe(false);

      // Unblock Gen-1 handler -> both concurrent stops now complete cleanly!
      releaseHandler();
      await Promise.all([stopA, stopB]);
      expect(stopAResolved).toBe(true);
      expect(stopBResolved).toBe(true);
      expect(handlerDone).toBe(true);

      // MF-02-R4 (normal running concurrent stop-A + stop-B without prior crash!)
      rmSync(crashSignalFile, { force: true });
      let h2StartedResolve: () => void = () => {};
      const h2Started = new Promise<void>((r) => {
        h2StartedResolve = r;
      });
      let releaseH2: () => void = () => {};
      const h2Gate = new Promise<void>((r) => {
        releaseH2 = r;
      });
      deferredReleases.push(releaseH2);
      let h2Done = false;
      await crashHandlerAdapter.start({
        onMessage: async () => {
          h2StartedResolve();
          await h2Gate;
          h2Done = true;
        },
        onCardAction: async () => undefined,
      });
      await h2Started;
      let normStopAResolved = false;
      let normStopBResolved = false;
      const normStopA = crashHandlerAdapter.stop().then(() => {
        normStopAResolved = true;
      });
      const normStopB = crashHandlerAdapter.stop().then(() => {
        normStopBResolved = true;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(normStopAResolved).toBe(false);
      expect(normStopBResolved).toBe(false);
      expect(h2Done).toBe(false);
      releaseH2();
      await Promise.all([normStopA, normStopB]);
      expect(normStopAResolved).toBe(true);
      expect(normStopBResolved).toBe(true);
      expect(h2Done).toBe(true);

      // MF-03-R3 / MF-03-R4: Strict `--verify` fallback — auth/credential/wrong-flag errors MUST NOT fall back!
      const verifyMatrixLog = join(fakeHome, 'verify-matrix.jsonl');
      const verifyMatrixStub = join(fakeHome, 'verify-matrix.mjs');
      writeFileSync(
        verifyMatrixStub,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const profIdx = args.indexOf('--profile');
const prof = profIdx >= 0 ? args[profIdx + 1] : '';
appendFileSync(${JSON.stringify(verifyMatrixLog)}, JSON.stringify({ prof, args }) + '\\n');
if (args.includes('--verify')) {
  if (prof === 'unrec_cred') {
    process.stderr.write('unrecognized credentials\\n');
    process.exit(1);
  } else if (prof === 'bad_prof_flag') {
    process.stderr.write('unknown flag: --profile\\n');
    process.exit(1);
  } else if (prof === 'bad_prof_hint') {
    process.stderr.write('unknown flag: --profile (try --verify)\\n');
    process.exit(1);
  } else if (prof === 'bare_verify_word') {
    process.stderr.write('flag provided but not defined: verify\\n');
    process.exit(1);
  } else if (prof === 'revoked_econnreset') {
    process.stderr.write('credentials revoked (ECONNRESET)\\n');
    process.exit(1);
  } else if (prof === 'auth_net_word') {
    process.stderr.write('authentication failed: invalid_app_secret (network available)\\n');
    process.exit(1);
  } else if (prof === 'json_auth_econnreset') {
    process.stdout.write(JSON.stringify({ error: 'credentials revoked', status: 401 }));
    process.stderr.write('ECONNRESET\\n');
    process.exit(1);
  } else if (prof === 'invalid_token_econnreset') {
    process.stderr.write('invalid_token (ECONNRESET)\\n');
    process.exit(1);
  } else if (prof === 'bad_prof_econnreset') {
    process.stderr.write('unknown flag: --profile (ECONNRESET)\\n');
    process.exit(1);
  } else if (prof === 'verify_dot_debug') {
    process.stderr.write('unknown flag: --verify.debug\\n');
    process.exit(1);
  } else if (prof === 'invalid_opt_econnreset') {
    process.stderr.write('invalid option: --profile (ECONNRESET)\\n');
    process.exit(1);
  } else if (prof === 'flag_needs_arg_econnreset') {
    process.stderr.write('flag needs an argument: --profile (ECONNRESET)\\n');
    process.exit(1);
  } else if (prof === 'multi_flag_mixed_verify') {
    process.stderr.write('unknown flag: --profile\\nunknown option: --verify\\n');
    process.exit(1);
  } else if (prof === 'uppercase_verify') {
    process.stderr.write('unknown flag: --VERIFY\\n');
    process.exit(1);
  } else if (prof === 'old_cli_no_verify') {
    process.stderr.write('unknown flag: --verify\\n');
    process.exit(1);
  }
}
process.stdout.write(JSON.stringify({ ok: true, brand: 'feishu', identities: { bot: { available: true, status: 'ready' } } }));
process.exit(0);
`,
        { mode: 0o755 },
      );

      const noFallbackProfiles = [
        'unrec_cred',
        'bad_prof_flag',
        'bad_prof_hint',
        'bare_verify_word',
        'revoked_econnreset',
        'auth_net_word',
        'json_auth_econnreset',
        'invalid_token_econnreset',
        'bad_prof_econnreset',
        'verify_dot_debug',
        'invalid_opt_econnreset',
        'flag_needs_arg_econnreset',
        'multi_flag_mixed_verify',
        'uppercase_verify',
      ];
      for (const badProf of noFallbackProfiles) {
        const res = await probeLarkCliStatus({ bin: verifyMatrixStub, profile: badProf });
        expect(res.installed).toBe(true);
        expect(res.botReady).toBe(false);
      }
      const oldCliRes = await probeLarkCliStatus({ bin: verifyMatrixStub, profile: 'old_cli_no_verify' });
      expect(oldCliRes.installed).toBe(true);
      expect(oldCliRes.botReady).toBe(true);

      const matrixEntries = readFileSync(verifyMatrixLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { prof: string; args: string[] });
      for (const badProf of noFallbackProfiles) {
        expect(matrixEntries.filter((e) => e.prof === badProf)).toHaveLength(1);
      }
      expect(matrixEntries.filter((e) => e.prof === 'old_cli_no_verify')).toHaveLength(2);
    } finally {
      for (const release of deferredReleases) {
        release();
      }
      for (const a of adaptersToClean) {
        await a.stop().catch(() => {});
      }
      if (prevEnvProfile === undefined) delete process.env.TEKON_LARK_PROFILE;
      else process.env.TEKON_LARK_PROFILE = prevEnvProfile;
    }
  });

  it('B8: persists validated HubSettings larkProfile/larkAutoStart and lists sanitized lark-cli profiles', async () => {
    const fakeHome = makeTmp('tekon-m1b-lark-cfg-');
    const db = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      expect(getHubSettings(db).larkAutoStart).toBe(false);
      expect(getHubSettings(db).larkProfile).toBeUndefined();

      const updated = updateHubSettings(
        db,
        { larkProfile: 'tekon', larkAutoStart: true },
        owner,
      );
      expect(updated.larkProfile).toBe('tekon');
      expect(updated.larkAutoStart).toBe(true);
      expect(getHubSettings(db)).toMatchObject({ larkProfile: 'tekon', larkAutoStart: true });

      expect(() => updateHubSettings(db, { larkProfile: '--evil' }, owner)).toThrow(
        /LARK_INVALID_PROFILE/u,
      );

      const cleared = updateHubSettings(db, { larkProfile: '', larkAutoStart: false }, owner);
      expect(cleared.larkProfile).toBeUndefined();
      expect(cleared.larkAutoStart).toBe(false);

      // MF-04: Corrupted DB records (`larkAutoStart: "false"` / `{}`, invalid `larkProfile: "--evil"`) MUST fail closed!
      expect(() =>
        updateHubSettings(db, { larkAutoStart: 'true' as unknown as boolean }, owner),
      ).toThrow(/LARK_INVALID_CONFIG/u);

      db.prepare(
        `insert into hub_settings (key, value_json, updated_at) values (?, ?, ?)
         on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(
        'hub.preferences',
        JSON.stringify({ larkProfile: '--evil', larkAutoStart: 'false', maxHubConcurrency: 4 }),
        new Date().toISOString(),
      );
      const corrupted = getHubSettings(db);
      expect(corrupted.larkAutoStart).toBe(false);
      expect(corrupted.larkProfile).toBeUndefined();
      expect(corrupted.larkProfileError).toContain('LARK_INVALID_PROFILE');

      // Unrelated settings update MUST be rejected on corrupted row rather than silently washing away error!
      expect(() => updateHubSettings(db, { maxHubConcurrency: 6 }, owner)).toThrow(
        /HUB_SETTINGS_CORRUPTED/u,
      );
      expect(getHubSettings(db).larkProfileError).toContain('LARK_INVALID_PROFILE');

      // Explicit valid larkProfile repair by Owner clears larkProfileError cleanly
      const repaired = updateHubSettings(db, { larkProfile: 'tekon', larkAutoStart: true }, owner);
      expect(repaired.larkProfile).toBe('tekon');
      expect(repaired.larkProfileError).toBeUndefined();
      expect(getHubSettings(db).larkProfileError).toBeUndefined();

      // MF-R2-01 + MF-R3-01 + MF-R4-01 + MF-R5-01: Unparseable / non-object / explicit null / hostile sibling field rows
      // (even WITHOUT larkProfile!) MUST ALL report larkProfileError, force larkAutoStart=false, reject non-repair
      // writes & non-Owner repair (no actor / issued-token / worker), and leave the raw corrupted row untouched!
      const nonOwnerTok = issueScopedToken(db, {
        label: 'Read Only Core',
        scopes: ['read'],
        projectIds: ['*'],
        issuer: owner,
      });
      const workerPrincipal = {
        ...owner,
        id: 'worker_principal_test',
        kind: 'worker' as const,
      };
      const ownerSessionPrincipal = {
        ...owner,
        id: 'owner_session_test',
        kind: 'owner-session' as const,
      };
      for (const badJson of [
        '{',
        'null',
        '[]',
        JSON.stringify({ larkProfile: null, larkAutoStart: true }),
        JSON.stringify({ larkProfile: '--evil', maxHubConcurrency: { toString: null } }),
        JSON.stringify({ maxHubConcurrency: { toString: null }, larkAutoStart: true }),
      ]) {
        db.prepare(
          `insert into hub_settings (key, value_json, updated_at) values (?, ?, ?)
           on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).run('hub.preferences', badJson, new Date().toISOString());
        const readBad = getHubSettings(db);
        expect(readBad.larkProfile).toBeUndefined();
        expect(readBad.larkAutoStart).toBe(false);
        expect(readBad.larkProfileError).toContain('LARK_INVALID_PROFILE');

        // Ordinary write (no larkProfile) rejected for everyone & corrupted state stays intact on re-read
        expect(() => updateHubSettings(db, { larkAutoStart: true })).toThrow(/HUB_SETTINGS_CORRUPTED/u);
        expect(() => updateHubSettings(db, { larkAutoStart: true }, nonOwnerTok.principal)).toThrow(
          /HUB_SETTINGS_CORRUPTED/u,
        );
        expect(() => updateHubSettings(db, { maxHubConcurrency: 6 }, owner)).toThrow(
          /HUB_SETTINGS_CORRUPTED/u,
        );
        const afterOrdinaryReject = getHubSettings(db);
        expect(afterOrdinaryReject.larkProfile).toBeUndefined();
        expect(afterOrdinaryReject.larkAutoStart).toBe(false);
        expect(afterOrdinaryReject.larkProfileError).toContain('LARK_INVALID_PROFILE');

        // Explicit empty-string repair requires Owner principal in Core itself (no actor / issued-token / worker all rejected)
        expect(() => updateHubSettings(db, { larkProfile: '' })).toThrow(/OWNER_SESSION_REQUIRED/u);
        expect(() => updateHubSettings(db, { larkProfile: '' }, nonOwnerTok.principal)).toThrow(
          /OWNER_SESSION_REQUIRED/u,
        );
        expect(() => updateHubSettings(db, { larkProfile: '' }, workerPrincipal)).toThrow(
          /OWNER_SESSION_REQUIRED/u,
        );
        // Raw corrupted row MUST remain completely untouched after rejected repairs
        const rawAfterReject = db
          .prepare('select value_json from hub_settings where key = ?')
          .get('hub.preferences') as { value_json: string };
        expect(rawAfterReject.value_json).toBe(badJson);
        const readAfterReject = getHubSettings(db);
        expect(readAfterReject.larkAutoStart).toBe(false);
        expect(readAfterReject.larkProfileError).toContain('LARK_INVALID_PROFILE');
      }
      // owner-session explicit empty-string repair recovers corrupted row cleanly
      const recoveredSession = updateHubSettings(
        db,
        { larkProfile: '', larkAutoStart: false },
        ownerSessionPrincipal,
      );
      expect(recoveredSession.larkProfile).toBeUndefined();
      expect(recoveredSession.larkAutoStart).toBe(false);
      expect(recoveredSession.larkProfileError).toBeUndefined();
      const persistedAfterSession = getHubSettings(db);
      expect(persistedAfterSession.larkProfile).toBeUndefined();
      expect(persistedAfterSession.larkAutoStart).toBe(false);
      expect(persistedAfterSession.larkProfileError).toBeUndefined();

      // owner-local explicit named profile update also works cleanly
      const recoveredLocal = updateHubSettings(db, { larkProfile: 'bot_a', larkAutoStart: false }, owner);
      expect(recoveredLocal.larkProfile).toBe('bot_a');
      expect(recoveredLocal.larkProfileError).toBeUndefined();

      // MF-R3-02 + MF-R4-02: Dual concurrent stop() awaits in-flight slow sendStatusCard(), AND a failing outbound
      // send produces ZERO unhandledRejection events!
      const slowSendStub = join(fakeHome, 'slow-send-lark.mjs');
      const sendDoneFile = join(fakeHome, 'send-done.flag');
      writeFileSync(
        slowSendStub,
        `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('oc_chat_fail')) {
  setTimeout(() => process.exit(1), 40);
} else if (args.includes('+messages-send')) {
  setTimeout(() => {
    writeFileSync(${JSON.stringify(sendDoneFile)}, 'done', 'utf8');
    process.stdout.write(JSON.stringify({ ok: true, data: { message_id: 'om_slow_1' } }));
    process.exit(0);
  }, 220);
} else {
  process.exit(0);
}
`,
        { mode: 0o755 },
      );
      const slowSendAdapter = new LarkCliImAdapter({ bin: slowSendStub, profile: 'bot_a' });
      let sendFinished = false;
      const sendPromise = slowSendAdapter
        .sendStatusCard('oc_chat_slow', {
          projectId: 'p1',
          projectName: 'P1',
          runId: 'run_slow',
          title: 'Slow',
          status: 'running',
          summaryMarkdown: 'ok',
          webDeepLink: 'https://tekon.local/',
        })
        .then(() => {
          sendFinished = true;
        });
      // Fire TWO concurrent stop() calls while outbound sendStatusCard is still running (220ms)
      let stopADoneBeforeSend = false;
      let stopBDoneBeforeSend = false;
      const stopWaitA = slowSendAdapter.stop().then(() => {
        if (!sendFinished) stopADoneBeforeSend = true;
      });
      const stopWaitB = slowSendAdapter.stop().then(() => {
        if (!sendFinished) stopBDoneBeforeSend = true;
      });
      await Promise.all([sendPromise, stopWaitA, stopWaitB]);
      expect(sendFinished).toBe(true);
      expect(stopADoneBeforeSend).toBe(false);
      expect(stopBDoneBeforeSend).toBe(false);
      expect(existsSync(sendDoneFile)).toBe(true);

      // MF-R4-02: Failing outbound send + concurrent stop() MUST NOT trigger unhandledRejection!
      const unhandledReasons: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandledReasons.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const failingSend = slowSendAdapter.sendText('oc_chat_fail', 'fail me');
        const caughtSend = failingSend.catch((err) => err as Error);
        await Promise.all([caughtSend, slowSendAdapter.stop(), slowSendAdapter.stop()]);
        const sendErr = await caughtSend;
        expect(sendErr).toBeInstanceOf(Error);
        expect((sendErr as Error).message).toContain('LARK_SEND_FAILED');
        await new Promise((r) => setTimeout(r, 40));
        expect(unhandledReasons).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }

      // MF-R2-03: Dual SQLite connections (simulating CLI + Web Hub) preserve distinct field updates & atomic audit chain!
      const dbPeer = openHubDatabase({ userHome: fakeHome });
      try {
        updateHubSettings(db, { larkProfile: 'bot_b' }, owner);
        updateHubSettings(dbPeer, { larkAutoStart: true }, owner);
        const merged = getHubSettings(db);
        expect(merged.larkProfile).toBe('bot_b');
        expect(merged.larkAutoStart).toBe(true);
        expect(verifyHubAuditChain(db).valid).toBe(true);
      } finally {
        dbPeer.close();
      }

      // listLarkCliProfiles projects ONLY safe fields, strips user/secrets, rejects unsafe profile names!
      const profListStub = join(fakeHome, 'profile-list-lark.mjs');
      writeFileSync(
        profListStub,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify([
  { name: 'default_app', appId: 'cli_aaa', brand: 'feishu', active: true, user: 'Sensitive Name', appSecret: 'sec_123' },
  { name: 'tekon', appId: 'cli_bbb', brand: 'feishu', active: false },
  { name: 'tekon', appId: 'cli_dup', brand: 'feishu', active: false },
  { name: '--evil', appId: 'cli_bad' },
  { name: 'bad\\nname', appId: 'cli_bad2' }
]));
`,
        { mode: 0o755 },
      );
      const profiles = await listLarkCliProfiles({ bin: profListStub });
      expect(profiles).toEqual([
        { name: 'default_app', appId: 'cli_aaa', brand: 'feishu', active: true },
        { name: 'tekon', appId: 'cli_bbb', brand: 'feishu', active: false },
      ]);
      expect(JSON.stringify(profiles)).not.toContain('Sensitive Name');
      expect(JSON.stringify(profiles)).not.toContain('sec_123');

      // Missing binary fails open to empty list
      expect(await listLarkCliProfiles({ bin: join(fakeHome, 'missing-lark-cli') })).toEqual([]);
    } finally {
      db.close();
    }
  });
});
