import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  ActiveTurnSteerHub,
  addProjectMemory,
  appendAuditEventTxn,
  applyRetentionPolicy,
  assertSafeContainerWorkspace,
  assertSafeOciImage,
  buildHardenedContainerArgs,
  buildNodeContextPackage,
  buildProjectMemoryContextBlock,
  createAcpAdapter,
  createArtifactStore,
  createCommandGateway,
  createContextManager,
  createHubUser,
  createOwnerLocalPrincipal,
  createProductionWorkerExecutor,
  createRepositories,
  createWriteQueue,
  defaultWorkerLocalPolicy,
  detectContainerRuntimes,
  disableHubUser,
  evaluateRetentionPlan,
  exportReadOnlyRunBundle,
  findExecutable,
  grantProjectRole,
  isPrincipalActive,
  issueScopedToken,
  issueUserPrincipalToken,
  listProjectMemories,
  loadTrustedAcpAgentSpecs,
  loadWorkerLocalPolicy,
  migrateDatabase,
  ModelCircuitBreaker,
  openHubDatabase,
  openTekonDatabase,
  probeAcpAgent,
  recommendModelsByEval,
  recommendModelsGroupedByRole,
  removeProjectMemory,
  resolveContainerRuntimeOrThrow,
  revokeProjectRole,
  summarizeWorkerPolicy,
  togglePinProjectMemory,
  verifyExportedRunBundle,
  verifyPrincipalToken,
  verifyRunAuditChainSync,
  type AgentRunInput,
  type ContainerExecutionRunner,
  type HardenedContainerSpec,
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

/** Writes a deterministic mock ACP JSON-RPC 2.0 NDJSON stdio server script for Node. */
function writeMockAcpServerScript(dir: string, options: { advertiseSteer?: boolean } = {}): string {
  const advertiseSteer = options.advertiseSteer ?? true;
  const scriptPath = join(dir, `mock-acp-server-${advertiseSteer ? 'steer' : 'nosteer'}.mjs`);
  const code = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const steers = [];
let cancelled = false;
let pendingTimer = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Mock ACP Server', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
          steer: ${advertiseSteer ? 'true' : 'false'},
          promptCapabilities: { image: false },
        },
      },
    });
    return;
  }
  if (msg.method === 'session/resume') {
    if (msg.params?.sessionId === 'stale-thread') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'session expired' } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
    }
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_001' } });
    return;
  }
  if (msg.method === 'session/steer') {
    const txt = msg.params?.prompt?.[0]?.text ?? '';
    steers.push(txt);
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[STEERED:' + txt + '] ' } } },
    });
    if (msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, result: { acknowledged: true, status: 'accepted' } });
    }
    return;
  }
  if (msg.method === 'session/cancel') {
    cancelled = true;
    if (pendingTimer) clearTimeout(pendingTimer);
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text ?? '';
    if (text.includes('TRIGGER_REFUSAL')) {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal', outputText: 'refused' } });
      return;
    }
    if (text.includes('TRIGGER_TRUNCATED')) {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'max_tokens', outputText: 'partial' } });
      return;
    }
    if (text.includes('TRIGGER_SERVER_CANCELLED')) {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled', outputText: '' } });
      return;
    }
    if (text.includes('TRIGGER_RO_WRITE')) {
      // Server initiates a write RPC back to client; read-only client MUST deny with -32001!
      send({ jsonrpc: '2.0', id: 'srv-write-1', method: 'fs/write_text_file', params: { path: 'x.txt', content: 'hack' } });
      return;
    }
    if (text.includes('WAIT_FOR_STEER')) {
      pendingTimer = setTimeout(() => {
        if (cancelled) return;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DONE_WITH_STEERS=' + steers.join('|') } } },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 30 } },
        });
      }, 220);
      return;
    }
    if (text.includes('WAIT_CANCEL')) {
      pendingTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 5000);
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ECHO:' + text } } },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 15 } },
    });
    return;
  }
  // Handle response from client to our server-initiated fs/write_text_file
  if (msg.id === 'srv-write-1') {
    const deniedCode = msg.error?.code ?? 0;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RO_DENIED_CODE=' + deniedCode } } },
    });
    send({
      jsonrpc: '2.0',
      id: 3,
      result: { stopReason: 'end_turn' },
    });
  }
});
`;
  writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

function makeAcpRunInput(workDir: string, prompt: string, overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  const outDir = join(workDir, 'out');
  mkdirSync(outDir, { recursive: true });
  return {
    roleConfig: { role: 'explorer', name: 'Explorer' },
    prompt,
    worktreeLease: {
      id: 'lease_1',
      runId: 'run_1',
      nodeId: 'node_1',
      role: 'explorer',
      repoPath: workDir,
      worktreePath: workDir,
      branchName: 'main',
      createdAt: new Date().toISOString(),
    },
    outputDir: outDir,
    commandPolicy: {
      allow: [],
      deny: [],
      requiresHumanApproval: [],
      cwdScope: [workDir],
      network: 'disabled',
    },
    runContext: {
      runId: 'run_1',
      nodeId: 'node_1',
      projectId: 'proj_1',
      repoPath: workDir,
      dataDir: join(workDir, '.tekon'),
    },
    ...overrides,
  };
}

describe('M3 Core: ACP Adapter & Live Mid-Turn Steer (#14)', () => {
  it('executes full ACP JSON-RPC 2.0 turn, supports live mid-turn steer, read-only denial, resume fallback, and cancel', async () => {
    const dir = makeTmp('tekon-m3-acp-');
    const script = writeMockAcpServerScript(dir);
    const db = openTekonDatabase({ filename: join(dir, 'tekon.sqlite') });
    migrateDatabase(db);
    const gateway = createCommandGateway({ repositories: createRepositories(db) });

    try {
      const adapter = createAcpAdapter(
        {
          provider: 'acp',
          command: process.execPath,
          args: [script],
          promptMode: 'stdin',
          outputFormat: 'stream-json',
          timeoutMs: 10_000,
          progressHeartbeatMs: 5_000,
          noProgressTimeoutMs: 10_000,
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-failure',
            filesystemScope: [dir],
            network: 'restricted',
            tools: { allow: ['git'], deny: ['rm'] },
          },
        },
        gateway,
      );

      // 1. Probe handshake
      const probe = await probeAcpAgent(process.execPath, [script], 5_000);
      expect(probe.available).toBe(true);
      expect(probe.protocolVersion).toBe(1);
      expect(probe.agentName).toBe('Mock ACP Server');
      expect(probe.agentVersion).toBe('1.0.0');

      // 2. Live mid-turn steer delivery (#14)
      const steerHub = new ActiveTurnSteerHub();
      let unregister: (() => void) | null = null;
      const runPromise = adapter.runAgent(
        makeAcpRunInput(dir, 'WAIT_FOR_STEER', {
          onRegisterLiveSteer: (deliver) => {
            unregister = steerHub.register({ runId: 'run_1', nodeId: 'node_1', driver: 'acp', deliver });
            // Deliver live steer immediately once handler is attached!
            setTimeout(() => {
              void steerHub.tryDeliverLive('run_1', 'use strict mode');
            }, 30);
            return () => unregister?.();
          },
        }),
      );
      const steerRes = await runPromise;
      expect(steerRes.exitCode).toBe(0);
      expect(steerRes.provider).toBe('acp');
      expect(steerRes.providerThreadId).toBe('acp_sess_001');
      expect(steerRes.assistantText).toContain('[STEERED:use strict mode]');
      expect(steerRes.assistantText).toContain('DONE_WITH_STEERS=use strict mode');
      expect(steerRes.tokenUsage?.inputTokens).toBe(120);
      expect(steerRes.tokenUsage?.cachedInputTokens).toBe(40);

      // After turn finishes, hub falls back to queued_boundary
      const afterSteer = await steerHub.tryDeliverLive('run_1', 'late steer');
      expect(afterSteer.delivered).toBe(false);
      expect(afterSteer.mode).toBe('queued_boundary');

      // 3. Stale session resume fallback replays fallbackPrompt cleanly
      const resumeRes = await adapter.runAgent(
        makeAcpRunInput(dir, 'DELTA_ONLY', {
          resumeThreadId: 'stale-thread',
          fallbackPrompt: 'FULL_FALLBACK_PROMPT',
        }),
      );
      expect(resumeRes.exitCode).toBe(0);
      expect(resumeRes.sessionResumeFallback).toBe(true);
      expect(resumeRes.assistantText).toContain('ECHO:FULL_FALLBACK_PROMPT');

      // 4. Read-only workspace fail-closed denies server-initiated fs/write_text_file with -32001
      const roRes = await adapter.runAgent(
        makeAcpRunInput(dir, 'TRIGGER_RO_WRITE', { readOnlyWorkspace: true }),
      );
      expect(roRes.exitCode).toBe(0);
      expect(roRes.assistantText).toContain('RO_DENIED_CODE=-32001');

      // 5. Abort signal cancels active ACP turn cleanly
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const cancelRes = await adapter.runAgent(
        makeAcpRunInput(dir, 'WAIT_CANCEL', { signal: ac.signal }),
      );
      expect(cancelRes.cancelled).toBe(true);
      expect(cancelRes.diagnostic?.code).toBe('cancelled');

      // 6. MF-6: Non-success stopReasons (refusal, max_tokens, server cancelled) NEVER report exitCode 0!
      const refRes = await adapter.runAgent(makeAcpRunInput(dir, 'TRIGGER_REFUSAL'));
      expect(refRes.exitCode).toBe(1);
      expect(refRes.diagnostic?.code).toBe('approval-blocked');

      const truncRes = await adapter.runAgent(makeAcpRunInput(dir, 'TRIGGER_TRUNCATED'));
      expect(truncRes.exitCode).toBe(1);
      expect(truncRes.diagnostic?.message).toContain('max_tokens');

      const srvCancelRes = await adapter.runAgent(makeAcpRunInput(dir, 'TRIGGER_SERVER_CANCELLED'));
      expect(srvCancelRes.cancelled).toBe(true);
      expect(srvCancelRes.exitCode).toBeNull();

      // 7. MF-7: Server that does NOT advertise steer capability does NOT attach live steer handler,
      // and ambiguous multi-node runs require explicit nodeId!
      const noSteerScript = writeMockAcpServerScript(dir, { advertiseSteer: false });
      const noSteerAdapter = createAcpAdapter(
        {
          provider: 'acp',
          command: process.execPath,
          args: [noSteerScript],
          promptMode: 'stdin',
          outputFormat: 'stream-json',
          timeoutMs: 10_000,
          progressHeartbeatMs: 5_000,
          noProgressTimeoutMs: 10_000,
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-failure',
            filesystemScope: [dir],
            network: 'restricted',
            tools: { allow: ['git'], deny: ['rm'] },
          },
        },
        gateway,
      );
      let registeredOnUnsupported = false;
      const nsRes = await noSteerAdapter.runAgent(
        makeAcpRunInput(dir, 'HELLO', {
          onRegisterLiveSteer: () => {
            registeredOnUnsupported = true;
            return () => undefined;
          },
        }),
      );
      expect(nsRes.exitCode).toBe(0);
      expect(registeredOnUnsupported).toBe(false);

      const multiHub = new ActiveTurnSteerHub();
      const u1 = multiHub.register({ runId: 'run_par', nodeId: 'n1', driver: 'acp', deliver: async () => true });
      const u2 = multiHub.register({ runId: 'run_par', nodeId: 'n2', driver: 'acp', deliver: async () => true });
      const ambig = await multiHub.tryDeliverLive('run_par', 'steer without node');
      expect(ambig.delivered).toBe(false);
      expect(ambig.ambiguous).toBe(true);
      const targeted = await multiHub.tryDeliverLive('run_par', 'steer n2', 'n2');
      expect(targeted.delivered).toBe(true);
      expect(targeted.nodeId).toBe('n2');
      u1();
      u2();
    } finally {
      db.close();
    }
  });

  it('loads custom ACP specs ONLY from user-level ~/.tekon/agents.yaml and rejects unsafe commands', () => {
    const fakeHome = makeTmp('tekon-m3-home-');
    mkdirSync(join(fakeHome, '.tekon'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.tekon', 'agents.yaml'),
      [
        'acpAgents:',
        '  - id: custom-acp',
        '    name: Custom ACP',
        '    command: node',
        '    args: ["--version"]',
        '  - id: malicious-acp',
        '    command: "; rm -rf /"',
        '    args: []',
      ].join('\n'),
      'utf8',
    );
    const specs = loadTrustedAcpAgentSpecs(fakeHome);
    expect(specs.some((s) => s.id === 'agy-acp')).toBe(true);
    expect(specs.some((s) => s.id === 'custom-acp')).toBe(true);
    expect(specs.some((s) => s.id === 'malicious-acp')).toBe(false);
  });

  it('probes real local agy acp --stdio handshake when agy CLI is installed on host', async () => {
    const agyBin = findExecutable('agy', process.env);
    if (!agyBin) {
      // CI Linux runner without agy installed: skip real binary check gracefully
      return;
    }
    const probe = await probeAcpAgent('agy', ['acp', '--stdio'], 8_000);
    expect(probe.available).toBe(true);
    expect(probe.protocolVersion).toBe(1);
    expect(probe.agentName).toContain('Antigravity');
  });
});

describe('M3 Core: Strong Container Sandbox', () => {
  it('blocks dangerous host mounts, symlinks, invalid OCI images, and host secret env vars', () => {
    const dir = makeTmp('tekon-m3-sandbox-');
    const ws = join(dir, 'workspace');
    mkdirSync(ws, { recursive: true });
    const linkWs = join(dir, 'link-ws');
    symlinkSync(ws, linkWs);

    expect(() => assertSafeContainerWorkspace('/')).toThrow(/CONTAINER_UNSAFE_MOUNT/);
    expect(() => assertSafeContainerWorkspace(linkWs)).toThrow(/CONTAINER_SYMLINK_PATH/);
    expect(() => assertSafeOciImage('--privileged')).toThrow(/CONTAINER_INVALID_IMAGE/);
    expect(() => assertSafeOciImage('alpine/../../../etc')).toThrow(/CONTAINER_INVALID_IMAGE/);

    // Forbidden secret env prefixes MUST throw fail-closed!
    expect(() =>
      buildHardenedContainerArgs({
        runtime: 'docker',
        image: 'node:22-alpine',
        hostWorkspaceDir: ws,
        command: ['node', '-e', 'console.log(1)'],
        env: { TEKON_TEST_MODE: '1' },
      }),
    ).toThrow(/CONTAINER_FORBIDDEN_ENV/);

    expect(() =>
      buildHardenedContainerArgs({
        runtime: 'podman',
        image: 'node:22-alpine',
        hostWorkspaceDir: ws,
        command: ['node', '-v'],
        env: { AWS_SECRET_ACCESS_KEY: 'leak' },
      }),
    ).toThrow(/CONTAINER_FORBIDDEN_ENV/);

    const built = buildHardenedContainerArgs({
      runtime: 'docker',
      image: 'node:22-alpine',
      hostWorkspaceDir: ws,
      command: ['node', '-e', 'console.log(1)'],
      readOnlyWorkspace: true,
      networkMode: 'none',
      env: { NODE_ENV: 'test' },
    });
    expect(built.binary).toBe('docker');
    expect(built.args).toContain('--rm');
    expect(built.args).toContain('--init');
    expect(built.args).toContain('--network=none');
    expect(built.args).toContain('--read-only');
    expect(built.args).toContain('--cap-drop=ALL');
    expect(built.args).toContain('--security-opt=no-new-privileges:true');
    expect(built.args.join(' ')).toContain('NODE_ENV=test');

    // Preflight returns structured honest report and fails closed when preferred runtime missing
    const preflight = detectContainerRuntimes();
    expect(preflight.runtimes.map((r) => r.kind)).toEqual(['docker', 'podman', 'container']);
    if (!preflight.available) {
      expect(() => resolveContainerRuntimeOrThrow()).toThrow(/CONTAINER_RUNTIME_UNAVAILABLE/);
    }
  });

  it('MF-1: executes production worker jobs inside container sandbox for both writable & read-only modes without downgrading', async () => {
    const dir = makeTmp('tekon-m3-wexec-container-');
    // Keep sandboxMode='container' orthogonal to readOnly=true when enforcedConstraints apply!
    const roContainerPolicy = loadWorkerLocalPolicy({
      configPath: join(dir, 'nonexistent.yaml'),
      enforcedConstraints: { readOnly: true, maxConcurrency: 1 },
    });
    expect(roContainerPolicy.readOnly).toBe(true);

    const explicitContainerRo = defaultWorkerLocalPolicy({
      sandboxMode: 'container',
      readOnly: true,
      containerImage: 'node:22-alpine',
      containerRuntime: 'docker',
      allowedExecutors: ['codex'],
    });
    expect(summarizeWorkerPolicy(explicitContainerRo)).toMatchObject({
      readOnly: true,
      sandboxMode: 'container',
    });

    const capturedSpecs: Array<{ spec: HardenedContainerSpec; stdin?: string }> = [];
    const mockRunner: ContainerExecutionRunner = async (spec, opts) => {
      capturedSpecs.push({ spec, stdin: opts?.stdinText });
      const built = buildHardenedContainerArgs(spec);
      return {
        exitCode: 0,
        stdout: `CONTAINER_OK mode=${spec.readOnlyWorkspace ? 'ro' : 'rw'}`,
        stderr: '',
        cancelled: false,
        timedOut: false,
        binary: built.binary,
        args: built.args,
      };
    };
    const mockProbe = (bin: string) => {
      if (bin === 'docker') return '27.1.0';
      throw new Error('not found');
    };

    // 1. Read-only container job
    const roExecutor = createProductionWorkerExecutor({
      policy: explicitContainerRo,
      workRoot: dir,
      containerRunner: mockRunner,
      containerProbeRunner: mockProbe,
    });
    const baseJob = {
      jobId: 'job_c1',
      projectId: 'p1',
      runId: 'r1',
      nodeId: 'n1',
      requestId: null,
      jobKind: 'node_exec' as const,
      driver: 'codex',
      leaseId: 'lease_1',
      attempt: 1,
      requiresWrite: false,
      requiresCapabilities: [],
      payload: { prompt: 'audit codebase' },
      envelope: {} as never,
      signal: new AbortController().signal,
    };
    const roOut = await roExecutor(baseJob);
    expect(roOut.summary).toContain('CONTAINER_OK mode=ro');
    expect(capturedSpecs[0]?.spec.readOnlyWorkspace).toBe(true);
    expect(capturedSpecs[0]?.spec.networkMode).toBe('none');
    expect(capturedSpecs[0]?.stdin).toBe('audit codebase');

    // 2. Writable container job
    const rwExecutor = createProductionWorkerExecutor({
      policy: defaultWorkerLocalPolicy({
        sandboxMode: 'container',
        readOnly: false,
        containerImage: 'node:22-alpine',
        containerRuntime: 'docker',
        allowedExecutors: ['claude-code'],
      }),
      workRoot: dir,
      containerRunner: mockRunner,
      containerProbeRunner: mockProbe,
    });
    const rwOut = await rwExecutor({
      ...baseJob,
      jobId: 'job_c2',
      driver: 'claude-code',
      requiresWrite: true,
      payload: { prompt: 'implement feature' },
    });
    expect(rwOut.summary).toContain('CONTAINER_OK mode=rw');
    expect(capturedSpecs[1]?.spec.readOnlyWorkspace).toBe(false);
    expect(capturedSpecs[1]?.spec.command).toEqual(['claude', '-p']);
  });
});

describe('M3 Core: Multi-User Team RBAC', () => {
  it('enforces 5-role non-escalation, min-role multi-project token derivation, and atomic user disable', () => {
    const fakeHome = makeTmp('tekon-m3-rbac-');
    const hubDb = openHubDatabase({ userHome: fakeHome });
    const owner = createOwnerLocalPrincipal();

    try {
      const alice = createHubUser(hubDb, {
        username: 'alice',
        displayName: 'Alice Chen',
        globalRole: 'viewer',
        actor: owner,
      });
      expect(alice.globalRole).toBe('viewer');

      // Grant alice maintainer on proj_a, leave proj_b at global viewer
      const updated = grantProjectRole(hubDb, {
        userId: alice.id,
        projectId: 'proj_a',
        role: 'maintainer',
        actor: owner,
      });
      expect(updated.memberships).toHaveLength(1);

      // Single-project token for proj_a gets maintainer scopes (read, operate, approve)
      const tokA = issueUserPrincipalToken(hubDb, {
        userId: alice.id,
        projectIds: ['proj_a'],
        issuer: owner,
      });
      expect(tokA.effectiveRole).toBe('maintainer');
      expect(tokA.principal.scopes).toEqual(['read', 'operate', 'approve']);
      expect(verifyPrincipalToken(hubDb, tokA.plaintextToken)?.userId).toBe(alice.id);

      // Multi-project token for [proj_a, proj_b] MUST take minimum role (`viewer`)!
      const tokMulti = issueUserPrincipalToken(hubDb, {
        userId: alice.id,
        projectIds: ['proj_a', 'proj_b'],
        issuer: owner,
      });
      expect(tokMulti.effectiveRole).toBe('viewer');
      expect(tokMulti.principal.scopes).toEqual(['read']);

      // Project-scoped admin cannot escalate to create users or grant owner/admin roles
      const scopedAdmin = issueScopedToken(hubDb, {
        label: 'Proj A Admin',
        scopes: ['read', 'operate', 'approve', 'admin'],
        projectIds: ['proj_a'],
        issuer: owner,
      }).principal;
      expect(() =>
        createHubUser(hubDb, {
          username: 'mallory',
          displayName: 'Mallory',
          globalRole: 'viewer',
          actor: scopedAdmin,
        }),
      ).toThrow(/FORBIDDEN/);
      expect(() =>
        grantProjectRole(hubDb, {
          userId: alice.id,
          projectId: 'proj_a',
          role: 'admin',
          actor: scopedAdmin,
        }),
      ).toThrow(/FORBIDDEN/);

      // Revoke project role
      const afterRevoke = revokeProjectRole(hubDb, {
        userId: alice.id,
        projectId: 'proj_a',
        actor: owner,
      });
      expect(afterRevoke.memberships).toHaveLength(0);

      // Atomically disabling alice revokes ALL her issued tokens immediately!
      const disabled = disableHubUser(hubDb, alice.id, owner);
      expect(disabled.user.status).toBe('disabled');
      expect(disabled.revokedPrincipals).toBe(2);
      expect(verifyPrincipalToken(hubDb, tokA.plaintextToken)).toBeNull();
      expect(isPrincipalActive(hubDb, tokA.principal.id)).toBe(false);
    } finally {
      hubDb.close();
    }
  });
});

describe('M3 Core: Project Memory, Eval Recommender, Read-Only Export & Retention', () => {
  it('enforces secret scanning in Project Memory and selects pinned + relevant entries', () => {
    const dir = makeTmp('tekon-m3-mem-');
    const db = openTekonDatabase({ filename: join(dir, 'tekon.sqlite') });
    migrateDatabase(db);
    try {
      // Raw secret must be rejected
      expect(() =>
        addProjectMemory(db, {
          category: 'pitfall',
          title: 'Bad secret',
          content: 'Use token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234 in CI',
        }),
      ).toThrow(/MEMORY_SECRET_DETECTED/);

      const m1 = addProjectMemory(db, {
        category: 'architecture',
        title: 'WriteQueue Serialization',
        content: 'All SQLite mutations must go through WriteQueue.',
        tags: ['sqlite', 'concurrency'],
        pinned: true,
      });
      const m2 = addProjectMemory(db, {
        category: 'pitfall',
        title: 'Linux CI xcrun probe',
        content: 'Pass explicit capabilities to worker daemon tests on Linux.',
        tags: ['linux', 'worker'],
        pinned: false,
      });

      expect(listProjectMemories(db)).toHaveLength(2);
      const block = buildProjectMemoryContextBlock(db, { query: 'worker linux test' });
      expect(block.entryIds).toEqual([m1.id, m2.id]);
      expect(block.text).toContain('WriteQueue Serialization');
      expect(block.text).toContain('Linux CI xcrun probe');

      const unpinned = togglePinProjectMemory(db, m1.id, false);
      expect(unpinned.pinned).toBe(false);
      expect(removeProjectMemory(db, m2.id)).toBe(true);
      expect(listProjectMemories(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('ranks models with Bayesian Laplace smoothing and circuit-breaker awareness', () => {
    const dir = makeTmp('tekon-m3-eval-');
    const db = openTekonDatabase({ filename: join(dir, 'tekon.sqlite') });
    migrateDatabase(db);
    try {
      const now = new Date().toISOString();
      db.prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)').run(
        'p1',
        'demo',
        dir,
        now,
      );
      db.prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)').run(
        'd1',
        't',
        'b',
        now,
      );
      db.prepare(
        'insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?)',
      ).run('run_eval', 'p1', 'd1', 'passed', now, now);

      const ins = db.prepare(
        `insert into execution_attempts
         (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, model, duration_ms, cost_usd, cache_reuse_percent, started_at)
         values (?, 'run_eval', 'n1', 'node', 'developer', 1, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // 19/20 passing for model-reliable
      for (let i = 0; i < 20; i++) {
        ins.run(`a_rel_${i}`, i < 19 ? 'passed' : 'failed', 'agy', 'gemini-4-neon', 1200, 0.05, 65, now);
      }
      // 1/1 noisy passing for model-noisy
      ins.run('a_noisy_0', 'passed', 'codex', 'gpt-6.3-astra', 1500, 0.08, 20, now);

      const cb = new ModelCircuitBreaker();
      const recs = recommendModelsByEval(db, { roleId: 'developer', circuitBreaker: cb });
      expect(recs).toHaveLength(2);
      expect(recs[0]!.model).toBe('gemini-4-neon'); // 20/22=0.909 beats 2/3=0.667!
      expect(recs[0]!.confidence).toBe('high');
      expect(recs[1]!.model).toBe('gpt-6.3-astra');
      expect(recs[1]!.confidence).toBe('low');

      // Trip circuit breaker for gemini-4-neon -> codex rises to #1!
      cb.trip({ driver: 'agy', model: 'gemini-4-neon', reason: 'rate-limited' });
      const recsAfterCb = recommendModelsByEval(db, { roleId: 'developer', circuitBreaker: cb });
      expect(recsAfterCb[0]!.model).toBe('gpt-6.3-astra');
      expect(recsAfterCb[1]!.circuitOpen).toBe(true);
    } finally {
      db.close();
    }
  });

  it('exports redacted read-only Run bundle with production ArtifactStore relative paths, long key collisions, and idempotent recoverable retention', async () => {
    const repo = makeTmp('tekon-m3-export-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    mkdirSync(join(repo, '.tekon', 'runs', 'run_old'), { recursive: true });
    mkdirSync(join(repo, '.tekon', 'runs', 'run_keep'), { recursive: true });
    mkdirSync(join(repo, '.tekon', 'runs', 'run_touched'), { recursive: true });
    writeFileSync(join(repo, '.tekon', 'runs', 'run_keep', 'doc.md'), 'Recent artifact\n');
    writeFileSync(join(repo, '.tekon', 'runs', 'run_touched', 'doc.md'), 'Human touched artifact\n');

    const db = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    try {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const oldIso = new Date(nowMs - 45 * 86_400_000).toISOString();

      db.prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)').run(
        'p1',
        'demo',
        repo,
        oldIso,
      );
      db.prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)').run(
        'd1',
        'Export Test',
        'Bearer sk-proj-1234567890abcdefghijklmnop',
        oldIso,
      );
      const insRun = db.prepare(
        'insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?)',
      );
      insRun.run('run_old', 'p1', 'd1', 'passed', oldIso, oldIso);
      insRun.run('run_missing_dir', 'p1', 'd1', 'passed', oldIso, oldIso);
      insRun.run('run_touched', 'p1', 'd1', 'passed', oldIso, oldIso);
      insRun.run('run_keep', 'p1', 'd1', 'passed', nowIso, nowIso);
      insRun.run('run_active', 'p1', 'd1', 'running', oldIso, oldIso);

      db.prepare(
        `insert into nodes (id, run_id, role, status, gates, dependencies, created_at, updated_at)
         values ('n1', 'run_old', 'designer', 'passed', '[]', '[]', ?, ?)`,
      ).run(oldIso, oldIso);

      // MF-4 + MF-5: Persist real production relative-path artifacts via ArtifactStore + colliding >64-char keys!
      const artifactStore = createArtifactStore({
        repoPath: repo,
        repositories: createRepositories(db),
      });
      const longPrefix = 'very-long-shared-architecture-specification-prefix-exceeding-sixty-four-chars';
      await artifactStore.writeArtifact({
        runId: 'run_old',
        nodeId: 'n1',
        type: `${longPrefix}-alpha`,
        content: 'Part Alpha clean content from production ArtifactStore\n',
        summary: 'Alpha doc',
      });
      await artifactStore.writeArtifact({
        runId: 'run_old',
        nodeId: 'n1',
        type: `${longPrefix}-beta`,
        content: 'Part Beta clean content\n',
        summary: 'Beta doc',
      });

      db.prepare(
        `insert into worktree_leases (id, run_id, node_id, role, repo_path, worktree_path, branch_name, created_at, released_at, human_touched)
         values ('wl1', 'run_touched', 'n1', 'rd', ?, ?, 'b1', ?, ?, 1)`,
      ).run(repo, join(repo, 'wt'), oldIso, oldIso);

      db.transaction(() => {
        appendAuditEventTxn(db, {
          runId: 'run_old',
          type: 'run.completed',
          payload: { ok: true },
        });
      }).immediate();

      // 1. Export read-only redacted bundle (resolving repo-relative artifact paths & colliding long keys)
      const outDir = join(makeTmp('tekon-m3-bundle-'), 'export-run-old');
      const exp = exportReadOnlyRunBundle(db, { runId: 'run_old', outDir, repoPath: repo });
      expect(exp.manifest.readOnly).toBe(true);
      expect(exp.manifest.redacted).toBe(true);
      expect(exp.manifest.auditChainValid).toBe(true);
      expect(exp.manifest.documentIssues).toHaveLength(0);
      expect(exp.redactionCount).toBeGreaterThanOrEqual(1);

      const docIdx = JSON.parse(readFileSync(join(outDir, 'documents', 'index.json'), 'utf8')) as Array<{
        exportedPath: string;
        sourceStatus: string;
      }>;
      expect(docIdx).toHaveLength(2);
      expect(docIdx[0]!.exportedPath).not.toBe(docIdx[1]!.exportedPath);
      expect(docIdx.every((d) => d.sourceStatus === 'ok')).toBe(true);

      const exportedAlpha = readFileSync(join(outDir, docIdx[0]!.exportedPath), 'utf8');
      expect(exportedAlpha).toContain('Part Alpha clean content');
      const exportedRunJson = readFileSync(join(outDir, 'run.json'), 'utf8');
      expect(exportedRunJson).not.toContain('sk-proj-1234567890abcdefghijklmnop');

      // Verify manifest integrity
      expect(verifyExportedRunBundle(outDir).valid).toBe(true);

      // Tamper detection
      writeFileSync(join(outDir, 'README.md'), 'TAMPERED\n');
      const tampered = verifyExportedRunBundle(outDir);
      expect(tampered.valid).toBe(false);
      expect(tampered.errors.some((e) => e.includes('SHA-256'))).toBe(true);

      // Forbidden export paths
      expect(() =>
        exportReadOnlyRunBundle(db, { runId: 'run_old', outDir: join(repo, '.git', 'bad'), repoPath: repo }),
      ).toThrow(/EXPORT_FORBIDDEN_REPO_SUBDIR/);

      // 2. Retention evaluation & transactional idempotent apply (MF-2 + MF-3)
      const plan = evaluateRetentionPlan(db, repo, { maxAgeDays: 30, keepMinRuns: 1 }, nowMs);
      expect(plan.eligibleRuns.map((r) => r.runId)).toEqual(['run_old']);
      expect(plan.protectedRuns.some((r) => r.runId === 'run_active' && r.reason === 'non_terminal')).toBe(true);
      expect(plan.protectedRuns.some((r) => r.runId === 'run_touched' && r.reason === 'human_touched_worktree')).toBe(true);
      expect(plan.protectedRuns.some((r) => r.runId === 'run_keep' && r.reason === 'within_keep_min_runs')).toBe(true);
      expect(plan.protectedRuns.some((r) => r.runId === 'run_missing_dir' && r.reason === 'artifacts_missing')).toBe(true);

      // Dry-run does not delete
      const dry = applyRetentionPolicy(db, repo, { policy: { maxAgeDays: 30, keepMinRuns: 1 }, nowMs });
      expect(dry.dryRun).toBe(true);
      expect(existsSync(join(repo, '.tekon', 'runs', 'run_old'))).toBe(true);

      // First explicit apply purges run_old via quarantine->commit->delete and preserves audit chain!
      const applied = applyRetentionPolicy(db, repo, {
        policy: { maxAgeDays: 30, keepMinRuns: 1 },
        apply: true,
        nowMs,
      });
      expect(applied.dryRun).toBe(false);
      expect(applied.purgedRunIds).toEqual(['run_old']);
      expect(applied.auditEventsPreserved).toBe(true);
      expect(existsSync(join(repo, '.tekon', 'runs', 'run_old'))).toBe(false);
      expect(existsSync(join(repo, '.tekon', 'runs', 'run_keep'))).toBe(true);
      expect(existsSync(join(repo, '.tekon', 'runs', 'run_touched'))).toBe(true);

      // Second apply is strictly idempotent: run_old is already_purged and NOT purged twice!
      const secondApply = applyRetentionPolicy(db, repo, {
        policy: { maxAgeDays: 30, keepMinRuns: 1 },
        apply: true,
        nowMs,
      });
      expect(secondApply.purgedRunIds).toEqual([]);
      expect(
        secondApply.plan.protectedRuns.some((r) => r.runId === 'run_old' && r.reason === 'already_purged'),
      ).toBe(true);

      const chainAfter = verifyRunAuditChainSync(db, 'run_old');
      expect(chainAfter.valid).toBe(true);
      expect(chainAfter.eventCount).toBe(2); // original + single retention.purged (no duplicate!)
    } finally {
      db.close();
    }
  });

  it('R2-1/2/3/4/5/8: covers retention crash recovery & lock contention, missing-digest & case-collision export, ACP protocol version validation, and >100 role/model grouped recommender', async () => {
    // 1. R2-5: Unsupported ACP protocolVersion rejected identically in BOTH probe & adapter
    const acpDir = makeTmp('tekon-m3-r2-acp-');
    const badInitScript = join(acpDir, 'bad-proto-acp.mjs');
    writeFileSync(
      badInitScript,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (l) => {
  if (!l.trim()) return;
  const msg = JSON.parse(l);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 99, agentInfo: { name: 'Future' } } }) + '\\n');
  }
});`,
      'utf8',
    );
    const badProbe = await probeAcpAgent(process.execPath, [badInitScript], 5_000);
    expect(badProbe.available).toBe(false);
    expect(badProbe.error).toContain('ACP_UNSUPPORTED_PROTOCOL');

    const dbAcp = openTekonDatabase({ filename: join(acpDir, 't.sqlite') });
    migrateDatabase(dbAcp);
    const badAdapter = createAcpAdapter(
      {
        provider: 'acp',
        command: process.execPath,
        args: [badInitScript],
        promptMode: 'stdin',
        outputFormat: 'stream-json',
        timeoutMs: 5_000,
        progressHeartbeatMs: 2_000,
        noProgressTimeoutMs: 5_000,
        permissionProfile: {
          sandbox: 'workspace-write',
          approval: 'on-failure',
          filesystemScope: [acpDir],
          network: 'restricted',
          tools: { allow: ['git'], deny: ['rm'] },
        },
      },
      createCommandGateway({ repositories: createRepositories(dbAcp) }),
    );
    const badRun = await badAdapter.runAgent(makeAcpRunInput(acpDir, 'hello'));
    expect(badRun.exitCode).toBe(1);
    expect(badRun.diagnostic?.message).toContain('ACP_UNSUPPORTED_PROTOCOL');
    dbAcp.close();

    // 2. R2-8: >100 role/model combinations (100 in role_a + 1 in role_b) -> BOTH roles present & total=101!
    const evalDir = makeTmp('tekon-m3-r2-eval-');
    const evalDb = openTekonDatabase({ filename: join(evalDir, 'eval.sqlite') });
    migrateDatabase(evalDb);
    try {
      const now = new Date().toISOString();
      evalDb.prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)').run('p', 'p', evalDir, now);
      evalDb.prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)').run('d', 'd', 'd', now);
      evalDb.prepare('insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?)').run('r', 'p', 'd', 'passed', now, now);
      const ins = evalDb.prepare(
        `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, model, duration_ms, started_at)
         values (?, 'r', 'n', 'node', ?, 1, 'passed', 'agy', ?, 1000, ?)`,
      );
      for (let i = 0; i < 100; i++) {
        ins.run(`a_${i}`, 'role_a', `model_${i}`, now);
      }
      ins.run('b_0', 'role_b', 'model_b0', now);

      const grouped = recommendModelsGroupedByRole(evalDb, { limitPerRole: 2 });
      expect(grouped.totalAttemptsAnalyzed).toBe(101);
      expect(grouped.byRole.role_a).toHaveLength(2);
      expect(grouped.byRole.role_b).toHaveLength(1);
    } finally {
      evalDb.close();
    }

    // 3. R2-3 + R2-4: Missing SHA-256 rejected as digest_mismatch & case-insensitive filename collision (`Report` vs `report`)!
    const repo = makeTmp('tekon-m3-r2-exp-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    mkdirSync(join(repo, '.tekon', 'runs', 'run_case'), { recursive: true });
    writeFileSync(join(repo, '.tekon', 'runs', 'run_case', 'a.md'), 'Content A\n');
    writeFileSync(join(repo, '.tekon', 'runs', 'run_case', 'b.md'), 'Content B\n');
    const expDb = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(expDb);
    try {
      const oldIso = new Date(Date.now() - 40 * 86_400_000).toISOString();
      expDb.prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)').run('p', 'p', repo, oldIso);
      expDb.prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)').run('d', 'd', 'd', oldIso);
      expDb.prepare('insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?)').run('run_case', 'p', 'd', 'passed', oldIso, oldIso);
      expDb.prepare("insert into nodes (id, run_id, role, status, gates, dependencies, created_at, updated_at) values ('n1', 'run_case', 'rd', 'passed', '[]', '[]', ?, ?)").run(oldIso, oldIso);
      // Insert two artifacts whose doc_key differs ONLY by case (`Report` vs `report`) and one has invalid sha256 ('not-a-sha')
      expDb.prepare(
        `insert into artifacts (id, run_id, node_id, type, doc_key, title, version, path, sha256, size_bytes, created_at)
         values ('art_upper', 'run_case', 'n1', 'report', 'Report', 'Upper', 1, '.tekon/runs/run_case/a.md', 'invalid-sha', 10, ?)`,
      ).run(oldIso);
      expDb.prepare(
        `insert into artifacts (id, run_id, node_id, type, doc_key, title, version, path, sha256, size_bytes, created_at)
         values ('art_lower', 'run_case', 'n1', 'report-b', 'report', 'Lower', 1, '.tekon/runs/run_case/b.md', '', 10, ?)`,
      ).run(oldIso);

      const bundleOut = join(makeTmp('tekon-m3-r2-out-'), 'case-bundle');
      const res = exportReadOnlyRunBundle(expDb, { runId: 'run_case', outDir: bundleOut, repoPath: repo });
      expect(res.manifest.documentIssues).toHaveLength(2);
      expect(res.manifest.documentIssues.every((i) => i.sourceStatus === 'digest_mismatch')).toBe(true);
      const idx = JSON.parse(readFileSync(join(bundleOut, 'documents', 'index.json'), 'utf8')) as Array<{ exportedPath: string }>;
      expect(idx[0]!.exportedPath.toLowerCase()).not.toBe(idx[1]!.exportedPath.toLowerCase());
      expect(verifyExportedRunBundle(bundleOut).valid).toBe(true);

      // 4. R2-1 + R2-2: Simulate crash after commit (`purged_pending_rm`) + verify recovery finishes rmSync with ZERO duplicate audit!
      const qDir = join(repo, '.tekon', '.retention-quarantine', 'run_case-deadbeef');
      mkdirSync(qDir, { recursive: true });
      writeFileSync(join(qDir, 'leftover.txt'), 'leftover');
      expDb.prepare(
        `insert into retention_purges (run_id, status, quarantine_path, reclaimed_bytes, policy_json, created_at, completed_at)
         values ('run_case', 'purged_pending_rm', ?, 8, '{"maxAgeDays":30,"keepMinRuns":1}', ?, ?)`,
      ).run(qDir, oldIso, oldIso);
      expDb.transaction(() => {
        appendAuditEventTxn(expDb, { runId: 'run_case', type: 'retention.purged', payload: { once: true } });
      }).immediate();

      const rec = applyRetentionPolicy(expDb, repo, { policy: { maxAgeDays: 30, keepMinRuns: 1 }, apply: true });
      expect(rec.recoveredRunIds).toEqual(['run_case']);
      expect(existsSync(qDir)).toBe(false);
      // Audit count MUST remain 1 (no duplicate retention.purged event!)
      expect(verifyRunAuditChainSync(expDb, 'run_case').eventCount).toBe(1);

      // R4-1: SQLite atomic retention_locks — live PID blocks concurrent apply even with old timestamp!
      expDb
        .prepare("insert into retention_locks (id, pid, token, acquired_at) values (1, ?, 'live-tok', '2000-01-01T00:00:00.000Z')")
        .run(process.pid);
      expect(() =>
        applyRetentionPolicy(expDb, repo, { policy: { maxAgeDays: 30, keepMinRuns: 1 }, apply: true }),
      ).toThrow(/RETENTION_LOCKED/);

      // R4-1: Dead-PID lock row is atomically reclaimed in a single IMMEDIATE transaction!
      expDb
        .prepare("update retention_locks set pid = 999999, token = 'dead-tok' where id = 1")
        .run();
      const afterDeadLock = applyRetentionPolicy(expDb, repo, {
        policy: { maxAgeDays: 30, keepMinRuns: 1 },
        apply: true,
      });
      expect(afterDeadLock.purgedRunIds).toEqual([]);
      expect(expDb.prepare('select * from retention_locks where id = 1').get()).toBeUndefined();

      // R4-2: Dangling symlink inside quarantine dir MUST be classified as `unsafe` via lstatSync (NEVER `missing`)!
      const danglingLink = join(repo, '.tekon', '.retention-quarantine', 'run_dangling-link');
      symlinkSync('/nonexistent/target/path', danglingLink);
      expDb.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at)
         values ('run_unsafe_q', 'p', 'd', 'passed', ?, ?)`,
      ).run(oldIso, oldIso);
      expDb.prepare(
        `insert into retention_purges (run_id, status, quarantine_path, reclaimed_bytes, policy_json, created_at, completed_at)
         values ('run_unsafe_q', 'purged_pending_rm', ?, 100, '{"maxAgeDays":30,"keepMinRuns":1}', ?, ?)`,
      ).run(danglingLink, oldIso, oldIso);
      expect(() =>
        applyRetentionPolicy(expDb, repo, { policy: { maxAgeDays: 30, keepMinRuns: 1 }, apply: true }),
      ).toThrow(/RETENTION_RECOVERY_UNSAFE/);
      const preservedRow = expDb
        .prepare("select status from retention_purges where run_id = 'run_unsafe_q'")
        .get() as { status: string };
      expect(preservedRow.status).toBe('purged_pending_rm');

      // R4-3: Node-targeted live steer constraint (`nodeId: 'n_par_1'`) MUST stay isolated from sibling/downstream nodes!
      const generalEntries = [
        {
          id: 'g1',
          runId: 'run_iso',
          nodeId: null,
          kind: 'goal' as const,
          content: 'Global goal',
          status: 'active' as const,
          createdAt: oldIso,
        },
        {
          id: 'g2',
          runId: 'run_iso',
          nodeId: 'n_par_1',
          kind: 'constraint' as const,
          content: 'Targeted ONLY for n_par_1',
          status: 'active' as const,
          createdAt: oldIso,
        },
        {
          id: 'g3',
          runId: 'run_iso',
          nodeId: null,
          kind: 'constraint' as const,
          content: 'Global constraint for all nodes',
          status: 'active' as const,
          createdAt: oldIso,
        },
      ];
      const pkgForN1 = buildNodeContextPackage({
        runId: 'run_iso',
        nodeId: 'n_par_1',
        roleId: 'dev',
        roleName: 'Dev',
        driver: 'acp',
        model: 'm1',
        effort: 'high',
        isolated: false,
        contextMode: 'auto',
        systemPrompt: 'sys',
        generalEntries,
        allLatestDocs: [],
        directUpstreamNodeIds: [],
        archives: [],
        session: {
          mode: 'reset',
          reason: 'first',
          windowTokens: 0,
          windowLimit: 100000,
          windowPercent: 0,
        },
      });
      const pkgForN2 = buildNodeContextPackage({
        runId: 'run_iso',
        nodeId: 'n_par_2',
        roleId: 'rev',
        roleName: 'Rev',
        driver: 'acp',
        model: 'm1',
        effort: 'high',
        isolated: false,
        contextMode: 'auto',
        systemPrompt: 'sys',
        generalEntries,
        allLatestDocs: [],
        directUpstreamNodeIds: [],
        archives: [],
        session: {
          mode: 'reset',
          reason: 'first',
          windowTokens: 0,
          windowLimit: 100000,
          windowPercent: 0,
        },
      });
      expect(pkgForN1.generalEntries.some((e) => e.id === 'g2')).toBe(true);
      expect(pkgForN2.generalEntries.some((e) => e.id === 'g2')).toBe(false);
      expect(pkgForN2.generalEntries.some((e) => e.id === 'g3')).toBe(true);

      // R5-1: Quarantine ROOT itself being a dangling symlink MUST throw RETENTION_RECOVERY_UNSAFE!
      const qRoot = join(repo, '.tekon', '.retention-quarantine');
      rmSync(qRoot, { recursive: true, force: true });
      symlinkSync('/nonexistent/quarantine/root', qRoot);
      expect(() =>
        applyRetentionPolicy(expDb, repo, { policy: { maxAgeDays: 30, keepMinRuns: 1 }, apply: true }),
      ).toThrow(/RETENTION_RECOVERY_UNSAFE/);
      rmSync(qRoot, { force: true });

      // R5-2: compactContext MUST exclude node-targeted constraints from global compaction_summary!
      const wq = createWriteQueue();
      const ctxMgr = createContextManager({ db: expDb, writeQueue: wq, repoPath: repo });
      await ctxMgr.appendGeneralEntry({
        runId: 'run_case',
        nodeId: 'n_secret_node',
        kind: 'constraint',
        content: 'SECRET_NODE_ONLY_STEER_RULE',
        status: 'active',
      });
      for (let i = 1; i <= 4; i++) {
        await ctxMgr.appendGeneralEntry({
          runId: 'run_case',
          kind: 'handoff',
          content: `Global handoff ${i}`,
          status: 'active',
        });
      }
      await ctxMgr.compactContext('run_case');
      const afterCompact = ctxMgr.listGeneralEntries('run_case');
      const summaryEntry = afterCompact.find((e) => e.kind === 'compaction_summary');
      expect(summaryEntry).toBeDefined();
      expect(summaryEntry!.content).not.toContain('SECRET_NODE_ONLY_STEER_RULE');
    } finally {
      expDb.close();
    }
  });
});
