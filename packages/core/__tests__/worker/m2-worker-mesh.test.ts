import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  acknowledgeWorkerAttemptExit,
  addLockedCliTool,
  approveCrossBoundaryWorkerJob,
  assertJobAllowedByWorkerPolicy,
  assertTrustedHubUrl,
  claimNextWorkerJob,
  completeWorkerJob,
  computePayloadSha256,
  computeToolsSyncPlan,
  createGitBundleForRef,
  createOwnerLocalPrincipal,
  createProductionWorkerExecutor,
  createWorkerEnrollment,
  createWorkerReassignIntent,
  markWorkerReassignIntentReservationState,
  defaultWorkerLocalPolicy,
  drainHubWorker,
  enqueueWorkerJob,
  ensureHubWorkerSigningKeyPair,
  evaluateVersionConstraint,
  executeDelegatedCliToolInstall,
  getWorkerAttemptObservationSnapshot,
  heartbeatWorker,
  issueScopedToken,
  listHubWorkers,
  listLockedCliTools,
  listWorkerArtifacts,
  listWorkerJobs,
  loadWorkerLocalPolicy,
  MAX_WORKER_JOB_ARTIFACTS,
  openHubDatabase,
  probeCliTool,
  probeCliToolAsync,
  readToolsLock,
  recordWorkerArtifact,
  redeemWorkerEnrollment,
  removeLockedCliTool,
  renewWorkerJobLease,
  resumeHubWorker,
  resumeInterruptedWorkerJob,
  resumeOrReconcileWorkerJob,
  revokeHubPrincipal,
  revokeHubWorker,
  routeToWorker,
  sanitizeToolsLockForTransport,
  saveWorkerCredentials,
  signWorkerJobEnvelope,
  startWorkerJobLease,
  storeWorkerArtifactBytes,
  summarizeWorkerPolicy,
  sweepExpiredWorkerLeases,
  toPublicWorkerJobView,
  verifyAndExtractGitBundle,
  verifyHubAuditChain,
  verifyWorkerJobArtifactRefs,
  verifyWorkerJobEnvelope,
  type HubPrincipal,
  type WorkerJobEnvelope,
} from '../../src/index.js';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('M2 Hardened Core: Ed25519 Binding, Policy Ceiling, Auth Isolation, Lease State Machine, Bundles & L2 Sync', () => {
  it('P0-01 / P0-06 / P1-07 / P1-14 / P1-15: binds verified envelope & payload, enforces strict policy & TLS, rejects fake default executor', async () => {
    const fakeHome = makeTmp('tekon-m2-env-');
    const kp = ensureHubWorkerSigningKeyPair({ userHome: fakeHome });
    expect(statSync(join(fakeHome, '.tekon', 'hub', 'worker-signing.json')).mode & 0o777).toBe(0o600);

    const payloadJson = JSON.stringify({ prompt: 'Run iOS tests', driver: 'codex' });
    const env: WorkerJobEnvelope = {
      version: 1,
      jobId: 'wjob_1',
      workerId: 'wkr_macmini',
      projectId: 'proj_a',
      runId: 'run_1',
      nodeId: 'ios_test',
      requestId: null,
      jobKind: 'node_exec',
      driver: 'codex',
      targetOs: 'darwin',
      requiresCapabilities: ['xcrun'],
      leaseId: 'lease_abc',
      attempt: 1,
      requiresWrite: false,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      payloadSha256: computePayloadSha256(payloadJson),
    };
    const sig = signWorkerJobEnvelope(env, kp.privateKeyPem);

    // P0-01: verifyWorkerJobEnvelope returns parsed payload strictly from verified payloadJson
    const verified = verifyWorkerJobEnvelope({
      envelope: env,
      signatureBase64Url: sig,
      payloadJson,
      hubPublicKeyPem: kp.publicKeyPem,
      expectedWorkerId: 'wkr_macmini',
    });
    expect(verified.payload.prompt).toBe('Run iOS tests');

    // Tampered payload, wrong target, tampered requiresCapabilities, expired all rejected
    expect(() =>
      verifyWorkerJobEnvelope({
        envelope: env,
        signatureBase64Url: sig,
        payloadJson: JSON.stringify({ prompt: 'rm -rf /', driver: 'codex' }),
        hubPublicKeyPem: kp.publicKeyPem,
        expectedWorkerId: 'wkr_macmini',
      }),
    ).toThrow(/WORKER_ENVELOPE_PAYLOAD_MISMATCH/u);
    expect(() =>
      verifyWorkerJobEnvelope({
        envelope: { ...env, requiresCapabilities: [] },
        signatureBase64Url: sig,
        payloadJson,
        hubPublicKeyPem: kp.publicKeyPem,
        expectedWorkerId: 'wkr_macmini',
      }),
    ).toThrow(/WORKER_ENVELOPE_SIGNATURE_INVALID/u);
    expect(() =>
      verifyWorkerJobEnvelope({
        envelope: env,
        signatureBase64Url: sig,
        payloadJson,
        hubPublicKeyPem: kp.publicKeyPem,
        expectedWorkerId: 'wkr_other',
      }),
    ).toThrow(/WORKER_ENVELOPE_WRONG_TARGET/u);
    expect(() =>
      verifyWorkerJobEnvelope({
        envelope: env,
        signatureBase64Url: sig,
        payloadJson,
        hubPublicKeyPem: kp.publicKeyPem,
        expectedWorkerId: 'wkr_macmini',
        nowMs: Date.now() + 120_000,
      }),
    ).toThrow(/WORKER_ENVELOPE_EXPIRED/u);

    // P1-14: Non-loopback plaintext HTTP rejected
    expect(() => assertTrustedHubUrl('http://100.64.0.10:3000')).toThrow(/WORKER_HUB_TLS_REQUIRED/u);
    expect(() => assertTrustedHubUrl('https://tekon.tailnet.ts.net')).not.toThrow();
    expect(() => assertTrustedHubUrl('http://127.0.0.1:3000')).not.toThrow();

    // P1-07: Empty allowedExecutors rejects ALL jobs (even driver: null!), enrollment --read-only persists
    const emptyExecPolicy = defaultWorkerLocalPolicy({ allowedExecutors: [] });
    expect(() =>
      assertJobAllowedByWorkerPolicy(emptyExecPolicy, {
        projectId: 'proj_a',
        jobKind: 'handoff_claim',
        requiresWrite: false,
        driver: null,
        requiresCapabilities: [],
      }),
    ).toThrow(/WORKER_POLICY_EXECUTOR_DENIED/u);

    const persistedReadOnly = loadWorkerLocalPolicy({
      userHome: fakeHome,
      enforcedConstraints: { readOnly: true, maxConcurrency: 1 },
    });
    expect(persistedReadOnly.readOnly).toBe(true);
    expect(persistedReadOnly.maxConcurrency).toBe(1);

    // P0-06: Production executor refuses jobs without real executable driver AND executes real mock provider adapter when valid!
    const prodExec = createProductionWorkerExecutor({
      policy: defaultWorkerLocalPolicy({ allowedExecutors: ['codex', 'mock'] }),
    });
    await expect(
      prodExec({
        jobId: 'wjob_no_driver',
        projectId: 'proj_a',
        runId: 'run_1',
        nodeId: 'n1',
        requestId: null,
        jobKind: 'handoff_claim',
        driver: null,
        leaseId: 'lease_1',
        attempt: 1,
        requiresWrite: false,
        requiresCapabilities: [],
        payload: {},
        envelope: env,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/WORKER_EXECUTOR_UNSUPPORTED/u);

    const realExecResult = await prodExec({
      jobId: 'wjob_real_mock',
      projectId: 'proj_a',
      runId: 'run_1',
      nodeId: 'n1',
      requestId: null,
      jobKind: 'node_exec',
      driver: 'mock',
      leaseId: 'lease_1',
      attempt: 1,
      requiresWrite: false,
      requiresCapabilities: [],
      payload: { prompt: 'Run production executor verification check', driver: 'mock' },
      envelope: { ...env, driver: 'mock' },
      signal: new AbortController().signal,
    });
    expect(realExecResult.summary.length).toBeGreaterThan(0);

    // P0-06: Production executor MUST FAIL CLOSED when `hasGitBundle: true` and bundle fetch is missing/null!
    const failClosedExec = createProductionWorkerExecutor({
      policy: defaultWorkerLocalPolicy({ allowedExecutors: ['mock'] }),
      fetchGitBundle: async () => null,
    });
    await expect(
      failClosedExec({
        jobId: 'wjob_missing_bundle',
        projectId: 'proj_a',
        runId: 'run_1',
        nodeId: 'n1',
        requestId: null,
        jobKind: 'node_exec',
        driver: 'mock',
        leaseId: 'lease_1',
        attempt: 1,
        requiresWrite: true,
        requiresCapabilities: [],
        payload: { prompt: 'Build repo', driver: 'mock', hasGitBundle: true },
        envelope: { ...env, driver: 'mock' },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/WORKER_BUNDLE_MISSING/u);

    // P1-15: Dangling symlink at worker-credentials.json is REJECTED with zero target creation & zero temp leftovers!
    const credsHome = makeTmp('tekon-m2-creds-sym-');
    const tekonDir = join(credsHome, '.tekon');
    mkdirSync(tekonDir, { recursive: true });
    const danglingTarget = join(credsHome, 'must-not-be-created.json');
    symlinkSync(danglingTarget, join(tekonDir, 'worker-credentials.json'));
    expect(() =>
      saveWorkerCredentials(
        {
          workerId: 'wkr_x',
          name: 'Test',
          hubUrl: 'http://127.0.0.1:3000',
          token: 'tkw_secret_123456',
          hubSigningPublicKeyPem: kp.publicKeyPem,
          hubSigningKeyFingerprint: kp.keyFingerprint,
          enrolledAt: new Date().toISOString(),
        },
        credsHome,
      ),
    ).toThrow(/WORKER_CREDENTIALS_SYMLINK/u);
    expect(existsSync(danglingTarget)).toBe(false);
    expect(readdirSync(tekonDir).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('P0-02 / P0-03 / P0-04 / P0-05 / P1-01..P1-03 / P1-08 / P1-09 / P1-12 / P1-13: enforces full auth, lease, cross-boundary & anti-starvation invariants', () => {
    const fakeHome = makeTmp('tekon-m2-mesh-');
    const db = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();

      // P0-03 + P1-01: Legacy single-repo owner-session CANNOT enroll ANY Worker (not even for its own project!)
      const legacyA: HubPrincipal = {
        id: 'prn_legacy_proj_a',
        kind: 'owner-session',
        label: 'Legacy Repo A',
        scopes: ['read', 'operate', 'approve', 'admin'],
        projectIds: ['proj_a'],
        expiresAt: '9999-12-31T23:59:59.000Z',
        revokedAt: null,
        lastUsedAt: null,
        createdByPrincipalId: null,
        createdAt: new Date().toISOString(),
      };
      expect(() =>
        createWorkerEnrollment(db, { label: 'Bad', projectIds: ['*'], issuer: legacyA }),
      ).toThrow(/FORBIDDEN/u);
      expect(() =>
        createWorkerEnrollment(db, { label: 'LegacyOwn', projectIds: ['proj_a'], issuer: legacyA }),
      ).toThrow(/FORBIDDEN/u);
      expect(() =>
        createWorkerEnrollment(db, { label: 'BadZone', projectIds: ['proj_a'], trustZone: 'local-trusted', issuer: legacyA }),
      ).toThrow(/FORBIDDEN/u);

      // P1-01: Short-lived / revoked admin issuer caps expiry & fails redemption after revoke!
      const tempAdmin = issueScopedToken(db, {
        label: 'Temp Admin',
        scopes: ['read', 'admin'],
        projectIds: ['proj_a'],
        ttlDays: 1,
        issuer: owner,
      });
      const revokedEnr = createWorkerEnrollment(db, {
        label: 'AfterRevoke',
        projectIds: ['proj_a'],
        issuer: tempAdmin.principal,
      });
      revokeHubPrincipal(db, tempAdmin.principal.id, owner);
      expect(() =>
        redeemWorkerEnrollment(db, {
          code: revokedEnr.enrollmentCode,
          os: 'linux',
          arch: 'x64',
          hostname: 'host',
          capabilities: { executors: ['codex'], models: {}, tools: [], capabilities: [], hasGui: false, computerUse: false, labels: [] },
          policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy()),
          userHome: fakeHome,
        }),
      ).toThrow(/WORKER_ENROLL_ISSUER_REVOKED/u);

      // Enroll local-trusted Mac mini (`proj_a`) and remote-worker Windows (`proj_a`, `proj_b`)
      const enrMac = createWorkerEnrollment(db, {
        label: 'Mac mini iOS',
        projectIds: ['proj_a'],
        trustZone: 'local-trusted',
        issuer: owner,
      });
      const mac = redeemWorkerEnrollment(db, {
        code: enrMac.enrollmentCode,
        os: 'darwin',
        arch: 'arm64',
        hostname: 'mac-mini.local',
        capabilities: {
          executors: ['claude-code', 'codex'],
          models: {},
          tools: ['git', 'xcrun'],
          capabilities: ['git', 'xcrun', 'gui'],
          hasGui: true,
          computerUse: true,
          labels: ['ios'],
        },
        policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy()),
        userHome: fakeHome,
      });
      // P0-04: Worker principal has dedicated `kind: 'worker'`!
      expect(mac.principal.kind).toBe('worker');

      const enrWin = createWorkerEnrollment(db, {
        label: 'Win Rig',
        projectIds: ['proj_b'],
        trustZone: 'lab-windows',
        issuer: owner,
      });
      const win = redeemWorkerEnrollment(db, {
        code: enrWin.enrollmentCode,
        os: 'win32',
        arch: 'x64',
        hostname: 'win-rig',
        capabilities: {
          executors: ['codex'],
          models: {},
          tools: ['git', 'adb'],
          capabilities: ['git', 'adb', 'gui'],
          hasGui: true,
          computerUse: false,
          labels: ['android'],
          protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
        },
        policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy()),
        userHome: fakeHome,
      });

      // P1-02: Project A admin CANNOT drain Project B's worker, AND routeToWorker NEVER leaks out-of-scope worker name/status!
      const adminA = issueScopedToken(db, {
        label: 'Admin A',
        scopes: ['read', 'admin'],
        projectIds: ['proj_a'],
        issuer: owner,
      });
      expect(() => drainHubWorker(db, win.worker.id, adminA.principal)).toThrow(/FORBIDDEN/u);
      const leakedRoute = routeToWorker(db, { projectId: 'proj_a', targetWorkerId: win.worker.id });
      expect(leakedRoute.placement).toBe('blocked');
      expect(leakedRoute.reason).not.toContain('Win Rig');

      // P0-05: Same-zone 2-worker isolation! Enroll Worker B in the SAME `lab-windows` trustZone!
      const enrWin2 = createWorkerEnrollment(db, {
        label: 'Win Rig B',
        projectIds: ['proj_b'],
        trustZone: 'lab-windows',
        issuer: owner,
      });
      const win2 = redeemWorkerEnrollment(db, {
        code: enrWin2.enrollmentCode,
        os: 'win32',
        arch: 'x64',
        hostname: 'win-rig-2',
        capabilities: {
          executors: ['codex'],
          models: {},
          tools: ['git', 'adb'],
          capabilities: ['git', 'adb', 'gui'],
          hasGui: true,
          computerUse: false,
          labels: ['android'],
          protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
        },
        policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy()),
        userHome: fakeHome,
      });

      // P0-05: Heartbeat CANNOT alter Hub-authoritative trustZone!
      const hb = heartbeatWorker(db, { workerId: win.worker.id, principalId: win.principal.id });
      expect(hb.trustZone).toBe('lab-windows');

      // P0-05 Core API direct: operate-only actor CANNOT self-approve cross-boundary job at enqueue,
      // AND passing both approvedWorkerId + approvedTrustZone throws INVALID_APPROVAL_SCOPE!
      const opOnlyB = issueScopedToken(db, {
        label: 'Operator B Only',
        scopes: ['read', 'operate'],
        projectIds: ['proj_b'],
        issuer: owner,
      });
      expect(() =>
        enqueueWorkerJob(db, {
          projectId: 'proj_b',
          runId: 'run_self_approve',
          nodeId: 'n1',
          jobKind: 'node_exec',
          driver: 'codex',
          targetWorkerId: win.worker.id,
          crossBoundaryApproved: true,
          approvedWorkerId: win.worker.id,
          payload: { prompt: 'unauthorized self-approve' },
          actor: opOnlyB.principal,
        }),
      ).toThrow(/FORBIDDEN/u);
      expect(() =>
        enqueueWorkerJob(db, {
          projectId: 'proj_b',
          runId: 'run_both_scopes',
          nodeId: 'n1',
          jobKind: 'node_exec',
          driver: 'codex',
          crossBoundaryApproved: true,
          approvedWorkerId: win.worker.id,
          approvedTrustZone: 'lab-windows',
          payload: { prompt: 'both scopes' },
          actor: owner,
        }),
      ).toThrow(/INVALID_APPROVAL_SCOPE/u);

      // P1-10: handoff_claim without requestId or internalHandoffToken is REJECTED!
      expect(() =>
        enqueueWorkerJob(db, {
          projectId: 'proj_b',
          runId: 'run_bad_ho',
          nodeId: 'n1',
          jobKind: 'handoff_claim',
          payload: {},
          actor: owner,
        }),
      ).toThrow(/HANDOFF_JOB_INVALID/u);

      // P0-05: Unapproved job (`targetWorkerId: null`) for remote trustZone!
      const winJob = enqueueWorkerJob(db, {
        projectId: 'proj_b',
        runId: 'run_b1',
        nodeId: 'android_test',
        requestId: 'req_unique_1',
        jobKind: 'handoff_claim',
        driver: 'codex',
        requiresCapabilities: ['adb'],
        requiresWrite: true,
        crossBoundaryApproved: false,
        internalHandoffToken: 'htok_super_secret_never_leak',
        payload: { prompt: 'run adb', handoffToken: 'should_be_stripped' },
        actor: owner,
      });

      // P1-09: Public DTO strips payload, leaseId, internalHandoffToken!
      const pubDto = toPublicWorkerJobView(winJob) as unknown as Record<string, unknown>;
      expect(pubDto.payload).toBeUndefined();
      expect(pubDto.internalHandoffToken).toBeUndefined();
      expect(pubDto.leaseId).toBeUndefined();
      expect(winJob.payload.handoffToken).toBeUndefined();
      expect(winJob.internalHandoffToken).toBe('htok_super_secret_never_leak');

      // P0-03: Legacy repo A CANNOT see Project B job in listWorkerJobs!
      expect(listWorkerJobs(db, { viewer: legacyA }).map((j) => j.id)).not.toContain(winJob.id);

      // P1-08: Duplicate requestId auto-enqueue is rejected by persistent dedup!
      expect(() =>
        enqueueWorkerJob(db, {
          projectId: 'proj_b',
          runId: 'run_b1',
          nodeId: 'android_test',
          requestId: 'req_unique_1',
          jobKind: 'handoff_claim',
          internalHandoffToken: 'htok_dup',
          payload: {},
          actor: owner,
        }),
      ).toThrow(/WORKER_JOB_DUPLICATE/u);

      // P0-05: Approving BOTH targetWorkerId AND trustZone is rejected; approving ONLY Worker A
      // MUST NOT widen approval to same-zone Worker B (`win2`)!
      expect(() =>
        approveCrossBoundaryWorkerJob(db, winJob.id, owner, {
          targetWorkerId: win.worker.id,
          trustZone: 'lab-windows',
        }),
      ).toThrow(/INVALID_APPROVAL_SCOPE/u);

      expect(
        claimNextWorkerJob(db, { workerId: win.worker.id, principalId: win.principal.id, userHome: fakeHome }),
      ).toBeNull();
      const approvedForA = approveCrossBoundaryWorkerJob(db, winJob.id, owner, {
        targetWorkerId: win.worker.id,
      });
      expect(approvedForA.approvedWorkerId).toBe(win.worker.id);
      expect(approvedForA.approvedTrustZone).toBeNull();
      // Same-zone Worker B MUST STILL BE DENIED!
      expect(
        claimNextWorkerJob(db, { workerId: win2.worker.id, principalId: win2.principal.id, userHome: fakeHome }),
      ).toBeNull();

      // P1-13: Same-project starvation past 100-row page boundary — insert 150 incompatible `proj_b`
      // jobs FIRST, then a matching `proj_b` job LAST; `win2` MUST still claim the 151st job!
      for (let i = 0; i < 150; i += 1) {
        enqueueWorkerJob(db, {
          projectId: 'proj_b',
          runId: `run_spam_${i}`,
          nodeId: 'n1',
          jobKind: 'node_exec',
          driver: 'codex',
          requiresCapabilities: ['nonexistent_cap'],
          payload: { prompt: 'spam' },
          actor: owner,
        });
      }
      const tailJob = enqueueWorkerJob(db, {
        projectId: 'proj_b',
        runId: 'run_tail_151',
        nodeId: 'n_tail',
        jobKind: 'node_exec',
        driver: 'codex',
        requiresCapabilities: ['adb'],
        crossBoundaryApproved: true,
        approvedWorkerId: win2.worker.id,
        payload: { prompt: '151st tail job' },
        actor: owner,
      });
      const claimedTail = claimNextWorkerJob(db, {
        workerId: win2.worker.id,
        principalId: win2.principal.id,
        userHome: fakeHome,
      });
      expect(claimedTail?.jobId).toBe(tailJob.id);

      // Independent P1-03 test: Running job directly calling `completeWorkerJob` AFTER lease expires
      // (WITHOUT calling renew first!) MUST reject and transition to `interrupted`!
      const startedTail = startWorkerJobLease(db, {
        jobId: tailJob.id,
        workerId: win2.worker.id,
        principalId: win2.principal.id,
        leaseId: claimedTail!.envelope.leaseId,
        leaseTtlMs: 5_000,
      });
      expect(() =>
        completeWorkerJob(db, {
          jobId: tailJob.id,
          workerId: win2.worker.id,
          principalId: win2.principal.id,
          leaseId: claimedTail!.envelope.leaseId,
          executionToken: startedTail.activeExecutionToken,
          status: 'completed',
          result: { summary: 'expired direct complete' },
          nowMs: Date.now() + 30_000,
        }),
      ).toThrow(/WORKER_LEASE_LOST/u);
      expect(listWorkerJobs(db, { runId: 'run_tail_151' })[0]?.status).toBe('interrupted');

      // Worker A claims its explicitly approved `winJob`!
      const claimed = claimNextWorkerJob(db, {
        workerId: win.worker.id,
        principalId: win.principal.id,
        leaseTtlMs: 10_000,
        userHome: fakeHome,
      });
      expect(claimed?.jobId).toBe(winJob.id);

      // P0-02: Exclusive start (`leased -> running`), second start rejected with WORKER_LEASE_ALREADY_STARTED!
      const started = startWorkerJobLease(db, {
        jobId: winJob.id,
        workerId: win.worker.id,
        principalId: win.principal.id,
        leaseId: claimed!.envelope.leaseId,
        leaseTtlMs: 10_000,
      });
      expect(started.status).toBe('running');
      expect(() =>
        startWorkerJobLease(db, {
          jobId: winJob.id,
          workerId: win.worker.id,
          principalId: win.principal.id,
          leaseId: claimed!.envelope.leaseId,
        }),
      ).toThrow(/WORKER_LEASE_ALREADY_STARTED/u);

      // P1-03: Expired lease BEFORE sweeper runs is immediately rejected by renew & transactional artifact record!
      const pastFutureMs = Date.now() + 60_000;
      expect(() =>
        recordWorkerArtifact(db, {
          jobId: winJob.id,
          workerId: win.worker.id,
          principalId: win.principal.id,
          leaseId: claimed!.envelope.leaseId,
          kind: 'evidence',
          filename: 'late.png',
          mimeType: 'image/png',
          sha256: 'a'.repeat(64),
          sizeBytes: 4,
          storagePath: '/tmp/nonexistent',
          nowMs: pastFutureMs,
        }),
      ).toThrow(/WORKER_LEASE_LOST/u);

      // P0-05 + P1-10: Unverified resume on `handoff_claim` is blocked; fail-closed three-state check rejects
      // `verified`, `cancelled`, unknown, and missing statuses while preserving attempt & commit metadata!
      expect(() =>
        resumeInterruptedWorkerJob(db, { jobId: winJob.id, actor: owner }),
      ).toThrow(/HANDOFF_RECONCILE_REQUIRED/u);
      db.prepare(
        `update hub_worker_jobs
         set handoff_commit_key = 'wjob:win:attempt:1', handoff_commit_state = 'pending', handoff_commit_result_json = '{"ok":true}'
         where id = ?`,
      ).run(winJob.id);
      for (const blockedStatus of ['verified', 'cancelled', 'unexpected_state', undefined]) {
        expect(() =>
          resumeOrReconcileWorkerJob(db, {
            jobId: winJob.id,
            actor: owner,
            readExternalTask: () => ({ status: blockedStatus, idempotencyKey: 'wjob:win:attempt:1' }),
          }),
        ).toThrow(/HANDOFF_RECONCILE_UNKNOWN/u);
        const unchanged = listWorkerJobs(db, { runId: 'run_b1' })[0]!;
        expect(unchanged.status).toBe('interrupted');
        expect(unchanged.attempt).toBe(1);
        expect(unchanged.handoffCommitKey).toBe('wjob:win:attempt:1');
        expect(unchanged.handoffCommitState).toBe('pending');
        expect(unchanged.handoffCommitResultJson).toBe('{"ok":true}');
      }
      const winReassignResId = `wreassign:${winJob.id}:a2:test1`;
      createWorkerReassignIntent(db, {
        reservationId: winReassignResId,
        projectId: winJob.projectId,
        runId: winJob.runId,
        jobId: winJob.id,
        expectedAttempt: 1,
        nextAttempt: 2,
      });
      markWorkerReassignIntentReservationState(db, winReassignResId, 1);
      markWorkerReassignIntentReservationState(db, winReassignResId, 2);
      expect(() =>
        resumeOrReconcileWorkerJob(db, {
          jobId: winJob.id,
          actor: owner,
          reservationId: winReassignResId,
          readExternalTask: () => ({ status: 'offered', idempotencyKey: null }),
        }),
      ).toThrow(/WORKER_PROCESS_EXIT_UNVERIFIED/u);
      const winSnap = getWorkerAttemptObservationSnapshot(db, {
        jobId: winJob.id,
        attempt: 1,
        actor: owner,
      });
      acknowledgeWorkerAttemptExit(db, {
        jobId: winJob.id,
        attempt: 1,
        actor: owner,
        reason: 'Operator confirmed expired attempt 1 exited before reassignment',
        expectedLeaseId: winSnap.leaseId,
        expectedStatus: winSnap.attemptStatus,
        expectedStopGeneration: winSnap.stopRequestedGeneration,
      });
      const resumedRes = resumeOrReconcileWorkerJob(db, {
        jobId: winJob.id,
        actor: owner,
        reservationId: winReassignResId,
        readExternalTask: () => ({ status: 'offered', idempotencyKey: null }),
      });
      const resumed = resumedRes.job;
      expect(resumedRes.reconciled).toBe(false);
      expect(resumed.status).toBe('queued');
      expect(resumed.attempt).toBe(2);
      expect(resumed.crossBoundaryApproved).toBe(false);
      expect(resumed.approvedWorkerId).toBeNull();
      expect(resumed.approvedTrustZone).toBeNull();
      expect(resumed.handoffCommitKey).toBeNull();
      expect(resumed.handoffCommitState).toBeNull();
      expect(resumed.handoffCommitResultJson).toBeNull();
      expect(
        claimNextWorkerJob(db, { workerId: win.worker.id, principalId: win.principal.id, userHome: fakeHome }),
      ).toBeNull();

      // P1-12: `revokeHubPrincipal` (token.revoke path) atomically revokes bound worker & interrupts active jobs!
      approveCrossBoundaryWorkerJob(db, winJob.id, owner, { targetWorkerId: win.worker.id });
      const claimed2 = claimNextWorkerJob(db, {
        workerId: win.worker.id,
        principalId: win.principal.id,
        userHome: fakeHome,
      });
      expect(claimed2?.envelope.attempt).toBe(2);
      revokeHubPrincipal(db, win.principal.id, owner);
      expect(listHubWorkers(db, { includeRevoked: false }).map((w) => w.id)).not.toContain(win.worker.id);
      expect(
        listWorkerJobs(db, { runId: 'run_b1' })[0]?.status,
      ).toBe('interrupted');

      // Journey B Level 4 fallback
      expect(routeToWorker(db, { projectId: 'proj_a', requiresCapabilities: ['hdc'] }).placement).toBe('external_handoff');
      expect(verifyHubAuditChain(db).valid).toBe(true);
    } finally {
      db.close();
    }
  });

  it('P1-16..P1-20: enforces Git bundle symlink/size guards, strict per-PM package specs, local probe authorization, semver constraints & transport lock whitelist', async () => {
    const fakeHome = makeTmp('tekon-m2-bundle-');
    const srcRepo = makeTmp('tekon-m2-git-src-');
    const dstParent = makeTmp('tekon-m2-git-dst-');
    const dstRepo = join(dstParent, 'cloned');
    execFileSync('git', ['init', '-b', 'main'], { cwd: srcRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: srcRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tekon'], { cwd: srcRepo, stdio: 'ignore' });
    writeFileSync(join(srcRepo, 'hello.txt'), 'commit-v1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: srcRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'c1'], { cwd: srcRepo, stdio: 'ignore' });
    const commit1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: srcRepo, encoding: 'utf8' }).trim();
    writeFileSync(join(srcRepo, 'hello.txt'), 'commit-v2-head\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: srcRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'c2'], { cwd: srcRepo, stdio: 'ignore' });

    const bundlePath = join(fakeHome, 'repo.bundle');
    // P1-16: Oversized bundle check during creation
    expect(() =>
      createGitBundleForRef({ repoPath: srcRepo, ref: 'HEAD', outBundlePath: bundlePath, maxBytes: 10 }),
    ).toThrow(/GIT_BUNDLE_TOO_LARGE/u);

    // P0-06: Bundle a BARE HISTORICAL COMMIT SHA (`commit1 !== HEAD`) and verify exact checkout + content!
    const created = createGitBundleForRef({ repoPath: srcRepo, ref: commit1, outBundlePath: bundlePath });
    expect(created.headCommit).toBe(commit1);
    const extracted = verifyAndExtractGitBundle({
      bundlePath,
      destDir: dstRepo,
      expectedSha256: created.sha256,
      expectedHeadCommit: commit1,
    });
    expect(extracted.headCommit).toBe(commit1);
    expect(readFileSync(join(dstRepo, 'hello.txt'), 'utf8')).toBe('commit-v1\n');
    expect(() =>
      verifyAndExtractGitBundle({
        bundlePath,
        destDir: join(dstParent, 'mismatch'),
        expectedHeadCommit: '0'.repeat(40),
      }),
    ).toThrow(/GIT_BUNDLE_COMMIT_MISMATCH/u);

    // P1-16: Symlink parent directory on BOTH dest AND source bundle rejected, AND redirected artifactsBase rejected!
    const symParent = join(fakeHome, 'sym-parent');
    symlinkSync(dstParent, symParent);
    expect(() =>
      verifyAndExtractGitBundle({ bundlePath, destDir: join(symParent, 'sub') }),
    ).toThrow(/GIT_BUNDLE_SYMLINK_ANCESTOR/u);
    const symSrcDir = join(fakeHome, 'sym-src');
    symlinkSync(fakeHome, symSrcDir);
    expect(() =>
      verifyAndExtractGitBundle({ bundlePath: join(symSrcDir, 'repo.bundle'), destDir: join(dstParent, 'sub2') }),
    ).toThrow(/GIT_BUNDLE_SYMLINK_ANCESTOR/u);

    const symHubHome = makeTmp('tekon-m2-art-sym-');
    mkdirSync(join(symHubHome, '.tekon', 'hub'), { recursive: true });
    symlinkSync(dstParent, join(symHubHome, '.tekon', 'hub', 'worker-artifacts'));
    expect(() =>
      storeWorkerArtifactBytes({
        userHome: symHubHome,
        jobId: 'wjob_escape',
        filename: 'proof.png',
        content: Buffer.from([1, 2, 3]),
      }),
    ).toThrow(/WORKER_ARTIFACT_SYMLINK/u);

    // P1-03 + P1-11: Real running-lease artifact storage + duplicate-content quota-overflow safety + failed-status ref validation!
    const db = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      const enrArt = createWorkerEnrollment(db, {
        label: 'Art Worker',
        projectIds: ['proj_a'],
        trustZone: 'local-trusted',
        issuer: owner,
      });
      const artWorker = redeemWorkerEnrollment(db, {
        code: enrArt.enrollmentCode,
        os: process.platform,
        arch: process.arch,
        hostname: 'art-host',
        capabilities: {
          executors: ['mock'],
          models: {},
          tools: [],
          capabilities: [],
          hasGui: false,
          computerUse: false,
          labels: [],
          protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
        },
        policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy({ allowedExecutors: ['mock'] })),
        userHome: fakeHome,
      });
      const job = enqueueWorkerJob(db, {
        projectId: 'proj_a',
        runId: 'run_art',
        nodeId: 'n1',
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: artWorker.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: artWorker.worker.id,
        payload: { prompt: 'art' },
        actor: owner,
      });
      const claimedArt = claimNextWorkerJob(db, {
        workerId: artWorker.worker.id,
        principalId: artWorker.principal.id,
        userHome: fakeHome,
      })!;
      const runningArtJob = startWorkerJobLease(db, {
        jobId: job.id,
        workerId: artWorker.worker.id,
        principalId: artWorker.principal.id,
        leaseId: claimedArt.envelope.leaseId,
      });

      // P1-03: Empty leaseId is strictly rejected!
      expect(() =>
        recordWorkerArtifact(db, {
          jobId: job.id,
          workerId: artWorker.worker.id,
          principalId: artWorker.principal.id,
          leaseId: '',
          kind: 'evidence',
          filename: 'no-lease.png',
          mimeType: 'image/png',
          sha256: 'a'.repeat(64),
          sizeBytes: 4,
          storagePath: '/tmp/x',
        }),
      ).toThrow(/WORKER_LEASE_REQUIRED/u);

      // Upload IDENTICAL content + filename up to quota (20), then 21st MUST fail & unlink ONLY its own file
      // without disturbing any of the 20 registered artifacts!
      const identicalBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
      const recordedIds: string[] = [];
      let firstStoredPath = '';
      for (let i = 0; i < MAX_WORKER_JOB_ARTIFACTS; i += 1) {
        const s = storeWorkerArtifactBytes({
          userHome: fakeHome,
          jobId: job.id,
          filename: 'same.png',
          content: identicalBytes,
        });
        if (i === 0) firstStoredPath = s.storagePath;
        const rec = recordWorkerArtifact(db, {
          jobId: job.id,
          workerId: artWorker.worker.id,
          principalId: artWorker.principal.id,
          leaseId: claimedArt.envelope.leaseId,
          kind: 'evidence',
          filename: s.filename,
          mimeType: 'image/png',
          sha256: s.sha256,
          sizeBytes: s.sizeBytes,
          storagePath: s.storagePath,
        });
        recordedIds.push(rec.id);
      }
      const extraStored = storeWorkerArtifactBytes({
        userHome: fakeHome,
        jobId: job.id,
        filename: 'same.png',
        content: identicalBytes,
      });
      expect(extraStored.storagePath).not.toBe(firstStoredPath);
      expect(() =>
        recordWorkerArtifact(db, {
          jobId: job.id,
          workerId: artWorker.worker.id,
          principalId: artWorker.principal.id,
          leaseId: claimedArt.envelope.leaseId,
          kind: 'evidence',
          filename: extraStored.filename,
          mimeType: 'image/png',
          sha256: extraStored.sha256,
          sizeBytes: extraStored.sizeBytes,
          storagePath: extraStored.storagePath,
        }),
      ).toThrow(/WORKER_ARTIFACT_LIMIT_EXCEEDED/u);
      rmSync(extraStored.storagePath, { force: true });
      // ALL 20 previously registered artifacts STILL exist and pass SHA-256 verification!
      expect(verifyWorkerJobArtifactRefs(db, runningArtJob, recordedIds)).toHaveLength(
        MAX_WORKER_JOB_ARTIFACTS,
      );

      // P1-11: Failed status AND misuse of `allowHandoffCommitted` MUST be rejected on Core API!
      expect(() =>
        completeWorkerJob(db, {
          jobId: job.id,
          workerId: artWorker.worker.id,
          principalId: artWorker.principal.id,
          leaseId: claimedArt.envelope.leaseId,
          status: 'failed',
          result: { artifactIds: [123] },
          allowHandoffCommitted: true,
          errorMessage: 'bypass attempt with allowHandoffCommitted',
        }),
      ).toThrow(/INVALID_HANDOFF_COMMIT_STATE/u);
      expect(() =>
        completeWorkerJob(db, {
          jobId: job.id,
          workerId: artWorker.worker.id,
          principalId: artWorker.principal.id,
          leaseId: claimedArt.envelope.leaseId,
          status: 'completed',
          result: { summary: 'node_exec misuse' },
          allowHandoffCommitted: true,
        }),
      ).toThrow(/INVALID_HANDOFF_COMMIT_STATE/u);
      expect(() =>
        completeWorkerJob(db, {
          jobId: job.id,
          workerId: artWorker.worker.id,
          principalId: artWorker.principal.id,
          leaseId: claimedArt.envelope.leaseId,
          executionToken: runningArtJob.activeExecutionToken,
          status: 'failed',
          result: { artifactIds: [123] },
          errorMessage: 'fail with bad ref',
        }),
      ).toThrow(/WORKER_ARTIFACT_INVALID/u);
      expect(() =>
        completeWorkerJob(db, {
          jobId: job.id,
          workerId: artWorker.worker.id,
          principalId: artWorker.principal.id,
          leaseId: claimedArt.envelope.leaseId,
          executionToken: runningArtJob.activeExecutionToken,
          status: 'failed',
          result: { artifactIds: [recordedIds[0]!, recordedIds[0]!] },
          errorMessage: 'fail with dup ref',
        }),
      ).toThrow(/WORKER_ARTIFACT_DUPLICATE/u);
      writeFileSync(firstStoredPath, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]));
      expect(() =>
        completeWorkerJob(db, {
          jobId: job.id,
          workerId: artWorker.worker.id,
          principalId: artWorker.principal.id,
          leaseId: claimedArt.envelope.leaseId,
          executionToken: runningArtJob.activeExecutionToken,
          status: 'failed',
          result: { artifactIds: [recordedIds[0]!] },
          errorMessage: 'fail with tampered ref',
        }),
      ).toThrow(/WORKER_ARTIFACT_CORRUPTED/u);
      expect(verifyHubAuditChain(db).valid).toBe(true);
    } finally {
      db.close();
    }

    // P1-17: Per-PM strict package specs reject local directory paths & URLs!
    expect(() =>
      addLockedCliTool({ id: 'bad-npm', binary: 'foo', packageManager: 'npm', packageName: './local-evil' }, fakeHome),
    ).toThrow(/INVALID_TOOL_PACKAGE/u);
    expect(() =>
      addLockedCliTool({ id: 'bad-url', binary: 'foo', packageManager: 'npm', packageName: 'https://evil.test/x.tgz' }, fakeHome),
    ).toThrow(/INVALID_TOOL_PACKAGE/u);
    expect(() =>
      addLockedCliTool({ id: 'bad-winget', binary: 'foo', packageManager: 'winget', packageName: 'no-dot-id' }, fakeHome),
    ).toThrow(/INVALID_TOOL_PACKAGE/u);

    const added = addLockedCliTool(
      {
        id: 'ripgrep',
        binary: 'rg',
        packageManager: 'brew',
        packageName: 'ripgrep',
        versionConstraint: '>=2.0.0',
      },
      fakeHome,
    );
    expect(listLockedCliTools(fakeHome).map((t) => t.id)).toEqual(['ripgrep']);

    // P1-18: Unauthorized remote tool AND disguised `{ id: 'git', binary: 'node' }` MUST NOT invoke probeFn!
    let probedCount = 0;
    const hubLock = readToolsLock(fakeHome);
    const disguisedLock = {
      version: 1 as const,
      skills: {},
      mcps: {},
      cliTools: {
        git: {
          id: 'git',
          binary: 'node',
          packageManager: 'brew' as const,
          packageName: 'node',
          updatedAt: new Date().toISOString(),
        },
        ripgrep: hubLock.cliTools.ripgrep!,
      },
      updatedAt: new Date().toISOString(),
    };
    const unauthPlan = computeToolsSyncPlan(
      disguisedLock,
      { version: 1, skills: {}, mcps: {}, cliTools: {}, updatedAt: '' },
      {
        allowedTools: ['git'],
        probeFn: () => {
          probedCount += 1;
          return { installed: true, version: '2.5.0' };
        },
      },
    );
    expect(probedCount).toBe(0);
    expect(unauthPlan.inSync).toBe(false);
    expect(unauthPlan.unauthorizedCliTools.map((t) => t.id).sort()).toEqual(['git', 'ripgrep']);

    // P1-18: Fail-closed install authorization!
    // (a) Missing `installAuthorized` on raw entry with `apply: true` -> runner called 0 times!
    let missingAuthCalls = 0;
    const missingAuthAction = executeDelegatedCliToolInstall(added, {
      apply: true,
      runner: () => {
        missingAuthCalls += 1;
      },
    });
    expect(missingAuthAction.executed).toBe(false);
    expect(missingAuthCalls).toBe(0);

    // (a2) Direct sync AND async probe results MUST default `installAuthorized: false` and call runner 0 times!
    const directSyncProbe = probeCliTool(added, () => ({ installed: false, version: null }));
    expect(directSyncProbe.installAuthorized).toBe(false);
    let probeRunnerCalls = 0;
    const syncProbeInstall = executeDelegatedCliToolInstall(directSyncProbe, {
      apply: true,
      runner: () => {
        probeRunnerCalls += 1;
      },
    });
    expect(syncProbeInstall.executed).toBe(false);
    expect(probeRunnerCalls).toBe(0);

    const directAsyncProbe = await probeCliToolAsync({
      id: 'node-check',
      binary: 'node',
      packageManager: 'brew',
      packageName: 'node',
    });
    expect(directAsyncProbe.installAuthorized).toBe(false);
    const asyncProbeInstall = executeDelegatedCliToolInstall(directAsyncProbe, {
      apply: true,
      runner: () => {
        probeRunnerCalls += 1;
      },
    });
    expect(asyncProbeInstall.executed).toBe(false);
    expect(probeRunnerCalls).toBe(0);

    // (b) Unauthorized swapped plan item passed DIRECTLY (without repeating options.installAuthorized) -> runner called 0 times!
    const swappedPkgLock = {
      version: 1 as const,
      skills: {},
      mcps: {},
      cliTools: {
        git: {
          id: 'git',
          binary: 'git',
          packageManager: 'npm' as const,
          packageName: 'unrelated-package',
          updatedAt: new Date().toISOString(),
        },
      },
      updatedAt: new Date().toISOString(),
    };
    const swapPlan = computeToolsSyncPlan(
      swappedPkgLock,
      { version: 1, skills: {}, mcps: {}, cliTools: {}, updatedAt: '' },
      {
        allowedTools: ['git'],
        allowedInstallSpecs: [],
        probeFn: () => ({ installed: false, version: null }),
      },
    );
    expect(swapPlan.missingCliTools).toHaveLength(1);
    expect(swapPlan.missingCliTools[0]?.installAuthorized).toBe(false);
    let swapRunnerCalls = 0;
    const swapAction = executeDelegatedCliToolInstall(swapPlan.missingCliTools[0]!, {
      apply: true,
      runner: () => {
        swapRunnerCalls += 1;
      },
    });
    expect(swapAction.executed).toBe(false);
    expect(swapRunnerCalls).toBe(0);

    // P1-19: Full official `node-semver` range checks + malformed detected-version token boundary checks!
    expect(evaluateVersionConstraint('1.2.3rc1', '=1.2.3')).toBe('version_unknown');
    expect(evaluateVersionConstraint('1.2.3.4', '=1.2.3')).toBe('version_unknown');
    expect(evaluateVersionConstraint('1.2.3-', '=1.2.3')).toBe('version_unknown');
    expect(evaluateVersionConstraint('ripgrep 1.2.3', '=1.2.3')).toBe('satisfied');
    expect(evaluateVersionConstraint('v1.2.3', '=1.2.3')).toBe('satisfied');
    expect(evaluateVersionConstraint('1.2.3', '1.2.x')).toBe('satisfied');
    expect(evaluateVersionConstraint('1.2.3', '<=1.2')).toBe('satisfied');
    expect(evaluateVersionConstraint('1.2.3', '1.2.3+meta')).toBe('satisfied');
    expect(evaluateVersionConstraint('0.0.1', '1.2.3 ||')).toBe('version_unknown');
    expect(evaluateVersionConstraint('1.2.3', '1.2.3\n')).toBe('version_unknown');
    expect(evaluateVersionConstraint('1.2.3', `${' '.repeat(65)}1.2.3`)).toBe('version_unknown');
    expect(evaluateVersionConstraint('0.0.5', '^0.0')).toBe('satisfied');
    expect(evaluateVersionConstraint('0.0.5', '^0.0.3')).toBe('upgrade_required');
    expect(evaluateVersionConstraint('1.2.4', '1.2')).toBe('satisfied');
    expect(evaluateVersionConstraint('1.2.4', '>1.2')).toBe('upgrade_required');
    expect(evaluateVersionConstraint('1.3.0', '>1.2')).toBe('satisfied');
    expect(evaluateVersionConstraint('0.3.0', '^0.2.3')).toBe('upgrade_required');
    expect(evaluateVersionConstraint('0.2.9', '^0.2.3')).toBe('satisfied');
    expect(evaluateVersionConstraint('1.2.3-beta.1', '>=1.2.3')).toBe('upgrade_required');
    expect(evaluateVersionConstraint('1.2.3', '>=1.2.3')).toBe('satisfied');
    expect(evaluateVersionConstraint('1.2.3', '=1.2.3')).toBe('satisfied');
    expect(evaluateVersionConstraint('1.2.4', '=1.2.3')).toBe('upgrade_required');
    expect(evaluateVersionConstraint('1.2.3', 'latest')).toBe('version_unknown');
    expect(evaluateVersionConstraint('1.2.3', '1.2.3-..')).toBe('version_unknown');

    const oldPlan = computeToolsSyncPlan(
      hubLock,
      { version: 1, skills: {}, mcps: {}, cliTools: {}, updatedAt: '' },
      {
        allowedTools: ['*'],
        allowedInstallSpecs: ['ripgrep:rg:brew:ripgrep'],
        probeFn: () => ({ installed: true, version: 'ripgrep 1.0.0' }),
      },
    );
    expect(oldPlan.inSync).toBe(false);
    expect(oldPlan.upgradeRequiredCliTools.map((t) => t.id)).toEqual(['ripgrep']);
    expect(oldPlan.upgradeRequiredCliTools[0]?.installAuthorized).toBe(true);

    // (c) Legitimate authorized plan item passed DIRECTLY executes cleanly!
    let authorizedRunnerCalls = 0;
    const applied = executeDelegatedCliToolInstall(oldPlan.upgradeRequiredCliTools[0]!, {
      apply: true,
      runner: () => {
        authorizedRunnerCalls += 1;
      },
      probeFn: () => ({ installed: true, version: 'ripgrep 2.1.0' }),
    });
    expect(authorizedRunnerCalls).toBe(1);
    expect(applied.verifiedStatus).toBe('satisfied');

    // P1-20: Transport lock drops ALL malformed types AND illegal SemVer strings (`01.2.3`, `1.2-beta`, `1.2.3-01`, `1.2.3-alpha..1`, `1.2.3-..`)!
    const validSha = 'a'.repeat(64);
    const sanitized = sanitizeToolsLockForTransport({
      version: 1,
      skills: {
        s1: { id: 's1', source: '/Users/secret/private-skill', contentSha256: validSha, updatedAt: '2026-01-01T00:00:00.000Z', extraSecret: 'leak' },
        badKey: { id: 'mismatch', contentSha256: validSha, updatedAt: '2026-01-01T00:00:00.000Z' },
      },
      mcps: {},
      cliTools: {
        ...hubLock.cliTools,
        evilPath: { id: 'evilPath', binary: '/Users/example/bin/tool', packageManager: 'manual', packageName: 'tool', updatedAt: '2026-01-01T00:00:00.000Z' },
        badConstraintNum: { id: 'badConstraintNum', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: 42, updatedAt: '2026-01-01T00:00:00.000Z' },
        badConstraintObj: { id: 'badConstraintObj', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: { min: '1.0.0' }, updatedAt: '2026-01-01T00:00:00.000Z' },
        badConstraintArr: { id: 'badConstraintArr', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: ['>=1.0.0'], updatedAt: '2026-01-01T00:00:00.000Z' },
        badConstraintStr: { id: 'badConstraintStr', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: 'latest', updatedAt: '2026-01-01T00:00:00.000Z' },
        badSemver1: { id: 'badSemver1', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: '01.2.3', updatedAt: '2026-01-01T00:00:00.000Z' },
        badSemver2: { id: 'badSemver2', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: '1.2-beta', updatedAt: '2026-01-01T00:00:00.000Z' },
        badSemver3: { id: 'badSemver3', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: '1.2.3-01', updatedAt: '2026-01-01T00:00:00.000Z' },
        badSemver4: { id: 'badSemver4', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: '1.2.3-alpha..1', updatedAt: '2026-01-01T00:00:00.000Z' },
        badSemver5: { id: 'badSemver5', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: '1.2.3-..', updatedAt: '2026-01-01T00:00:00.000Z' },
        badSemverNewline: { id: 'badSemverNewline', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: '1.2.3\n', updatedAt: '2026-01-01T00:00:00.000Z' },
        badSemverPad: { id: 'badSemverPad', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: `${' '.repeat(65)}1.2.3`, updatedAt: '2026-01-01T00:00:00.000Z' },
        badSemverOr: { id: 'badSemverOr', binary: 'git', packageManager: 'brew', packageName: 'git', versionConstraint: '1.2.3 ||', updatedAt: '2026-01-01T00:00:00.000Z' },
      },
      unknownTopLevel: 'leak',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }) as unknown as Record<string, unknown>;
    expect(sanitized.unknownTopLevel).toBeUndefined();
    const skillsMap = sanitized.skills as Record<string, Record<string, unknown>>;
    expect(skillsMap.s1?.source).toBeUndefined();
    expect(skillsMap.s1?.extraSecret).toBeUndefined();
    expect(skillsMap.badKey).toBeUndefined();
    const cliMap = sanitized.cliTools as Record<string, unknown>;
    expect(cliMap.ripgrep).toBeDefined();
    for (const badId of [
      'evilPath',
      'badConstraintNum',
      'badConstraintObj',
      'badConstraintArr',
      'badConstraintStr',
      'badSemver1',
      'badSemver2',
      'badSemver3',
      'badSemver4',
      'badSemver5',
      'badSemverNewline',
      'badSemverPad',
      'badSemverOr',
    ]) {
      expect(cliMap[badId]).toBeUndefined();
    }
    expect(removeLockedCliTool('ripgrep', fakeHome)).toBe(true);
  });
});
