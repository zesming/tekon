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
  enrollWorkerWithHub,
  evaluateRetentionPlan,
  executeInHardenedContainer,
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
  parseContainerProbeOutput,
  parseSafeUidGid,
  probeAcpAgent,
  probeAcpAgentSync,
  probeLocalWorkerCapabilities,
  recommendModelsByEval,
  recommendModelsGroupedByRole,
  removeProjectMemory,
  resolveContainerRuntimeOrThrow,
  resolveDefaultAcpAgentSpec,
  resolveTrustedAcpExecutable,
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
function writeMockAcpServerScript(
  dir: string,
  options: {
    advertiseSteer?: boolean;
    advertiseLoadSession?: boolean;
    resumeCapMode?: 'object' | 'none' | 'null' | 'false';
    emptyNewSession?: boolean;
  } = {},
): string {
  const advertiseSteer = options.advertiseSteer ?? true;
  const advertiseLoadSession = options.advertiseLoadSession ?? true;
  const resumeCapMode = options.resumeCapMode ?? 'object';
  const emptyNewSession = options.emptyNewSession ?? false;
  const suffix = `${advertiseSteer ? 'steer' : 'nosteer'}-load_${advertiseLoadSession ? 'y' : 'n'}-res_${resumeCapMode}-${emptyNewSession ? 'emptynew' : 'oknew'}`;
  const scriptPath = join(dir, `mock-acp-server-${suffix}.mjs`);
  const sessionCapsExpr =
    resumeCapMode === 'object'
      ? '{ resume: {} }'
      : resumeCapMode === 'null'
        ? '{ resume: null }'
        : resumeCapMode === 'false'
          ? '{ resume: false }'
          : '{}';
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
          loadSession: ${advertiseLoadSession ? 'true' : 'false'},
          sessionCapabilities: ${sessionCapsExpr},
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
    } else if (msg.params?.sessionId === 'spec-empty-resume') {
      // ACP v1 spec allows ResumeSessionResponse to omit sessionId (e.g. traecli-acp)
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.params?.sessionId === 'null-result-resume') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.params?.sessionId === 'missing-result-resume') {
      send({ jsonrpc: '2.0', id: msg.id });
    } else if (msg.params?.sessionId === 'mismatched-resume') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'other-session-hijack' } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
    }
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: ${emptyNewSession ? '{}' : "{ sessionId: 'acp_sess_001' }"} });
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

      // 3b. ACP v1 compliant session/resume returning `{}` (omitting sessionId, e.g. traecli-acp) keeps resumeThreadId
      const specResumeRes = await adapter.runAgent(
        makeAcpRunInput(dir, 'RESUME_SPEC_OK', {
          resumeThreadId: 'spec-empty-resume',
        }),
      );
      expect(specResumeRes.exitCode).toBe(0);
      expect(specResumeRes.sessionResumeFallback).toBe(false);
      expect(specResumeRes.providerThreadId).toBe('spec-empty-resume');
      expect(specResumeRes.assistantText).toContain('ECHO:RESUME_SPEC_OK');

      // 3c. MF-4: Malformed session/resume (`result: null` or missing `result`) MUST NOT be treated as valid `{}`!
      const nullRes = await adapter.runAgent(
        makeAcpRunInput(dir, 'DELTA_ONLY', {
          resumeThreadId: 'null-result-resume',
          fallbackPrompt: 'FALLBACK_AFTER_NULL',
        }),
      );
      expect(nullRes.exitCode).toBe(0);
      expect(nullRes.sessionResumeFallback).toBe(true);
      expect(nullRes.providerThreadId).toBe('acp_sess_001');
      expect(nullRes.assistantText).toContain('ECHO:FALLBACK_AFTER_NULL');

      const missingRes = await adapter.runAgent(
        makeAcpRunInput(dir, 'DELTA_ONLY', {
          resumeThreadId: 'missing-result-resume',
          fallbackPrompt: 'FALLBACK_AFTER_MISSING',
        }),
      );
      expect(missingRes.exitCode).toBe(0);
      expect(missingRes.sessionResumeFallback).toBe(true);
      expect(missingRes.assistantText).toContain('ECHO:FALLBACK_AFTER_MISSING');

      // 3d. MF-4: Mismatched sessionId on session/resume fails closed (never silently switches sessions!)
      const mismatchRes = await adapter.runAgent(
        makeAcpRunInput(dir, 'SHOULD_NOT_RUN', {
          resumeThreadId: 'mismatched-resume',
        }),
      );
      expect(mismatchRes.exitCode).toBe(1);
      expect(mismatchRes.diagnostic?.message).toContain('ACP_SESSION_MISMATCH');

      // 3e. MF-4: Strictly follow ACP v1 schema — ONLY `sessionCapabilities.resume` authorizes `session/resume`!
      // Test all 5 capability combinations: loadSession-only, resume-only, neither, resume:null, resume:false
      const makeAdapterFor = (scriptPath: string) =>
        createAcpAdapter(
          {
            provider: 'acp',
            command: process.execPath,
            args: [scriptPath],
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

      // loadSession=true ONLY (no sessionCapabilities.resume) MUST skip session/resume
      const loadOnlyOut = await makeAdapterFor(
        writeMockAcpServerScript(dir, { advertiseLoadSession: true, resumeCapMode: 'none' }),
      ).runAgent(
        makeAcpRunInput(dir, 'DELTA_ONLY', {
          resumeThreadId: 'mismatched-resume', // would throw ACP_SESSION_MISMATCH if called!
          fallbackPrompt: 'LOAD_ONLY_SKIPPED_RESUME',
        }),
      );
      expect(loadOnlyOut.exitCode).toBe(0);
      expect(loadOnlyOut.sessionResumeFallback).toBe(true);
      expect(loadOnlyOut.assistantText).toContain('ECHO:LOAD_ONLY_SKIPPED_RESUME');

      // resumeCap='object' ONLY (loadSession=false) MUST call session/resume cleanly
      const resumeOnlyOut = await makeAdapterFor(
        writeMockAcpServerScript(dir, { advertiseLoadSession: false, resumeCapMode: 'object' }),
      ).runAgent(
        makeAcpRunInput(dir, 'RESUME_ONLY_OK', {
          resumeThreadId: 'spec-empty-resume',
        }),
      );
      expect(resumeOnlyOut.exitCode).toBe(0);
      expect(resumeOnlyOut.sessionResumeFallback).toBe(false);
      expect(resumeOnlyOut.providerThreadId).toBe('spec-empty-resume');

      // Neither supported, resume:null, and resume:false MUST ALL skip session/resume
      for (const badMode of ['none', 'null', 'false'] as const) {
        const out = await makeAdapterFor(
          writeMockAcpServerScript(dir, { advertiseLoadSession: false, resumeCapMode: badMode }),
        ).runAgent(
          makeAcpRunInput(dir, 'DELTA_ONLY', {
            resumeThreadId: 'mismatched-resume',
            fallbackPrompt: `SKIP_${badMode}`,
          }),
        );
        expect(out.exitCode).toBe(0);
        expect(out.sessionResumeFallback).toBe(true);
        expect(out.assistantText).toContain(`ECHO:SKIP_${badMode}`);
      }

      // 3f. MF-4: `session/new` returning `{}` STILL fails closed with ACP_INVALID_SESSION
      const emptyNewScript = writeMockAcpServerScript(dir, { emptyNewSession: true });
      const emptyNewAdapter = createAcpAdapter(
        {
          provider: 'acp',
          command: process.execPath,
          args: [emptyNewScript],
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
      const emptyNewOut = await emptyNewAdapter.runAgent(makeAcpRunInput(dir, 'HELLO'));
      expect(emptyNewOut.exitCode).toBe(1);
      expect(emptyNewOut.diagnostic?.message).toContain('ACP_INVALID_SESSION');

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

  it('loads custom ACP specs ONLY from user-level ~/.tekon/agents.yaml, blocks relative repo RCE, preserves empty args, and shares config from probe to Worker execution', async () => {
    const fakeHome = makeTmp('tekon-m3-home-');
    const mockDir = makeTmp('tekon-m3-acp-exec-');
    const mockScript = writeMockAcpServerScript(mockDir);
    // Create an executable wrapper taking ZERO args (MF-6: verifies empty `args: []` is preserved!)
    const zeroArgBin = join(mockDir, 'zero-arg-acp.sh');
    writeFileSync(zeroArgBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}"\n`, {
      mode: 0o755,
    });

    mkdirSync(join(fakeHome, '.tekon'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.tekon', 'agents.yaml'),
      [
        'defaultAcpAgent: custom-acp',
        'acpAgents:',
        '  - id: custom-acp',
        '    name: Custom Zero-Arg ACP',
        `    command: "${zeroArgBin}"`,
        '    args: []',
        '  - id: relative-rce-acp',
        '    command: "./evil-acp"',
        '    args: []',
        '  - id: nested-relative-acp',
        '    command: "bin/evil-acp"',
        '    args: []',
        '  - id: malicious-acp',
        '    command: "; rm -rf /"',
        '    args: []',
      ].join('\n'),
      'utf8',
    );
    const specs = loadTrustedAcpAgentSpecs(fakeHome);
    expect(specs.some((s) => s.id === 'agy-acp')).toBe(true);
    expect(specs.some((s) => s.id === 'custom-acp')).toBe(true);
    expect(specs.some((s) => s.id === 'relative-rce-acp')).toBe(false);
    expect(specs.some((s) => s.id === 'nested-relative-acp')).toBe(false);
    expect(specs.some((s) => s.id === 'malicious-acp')).toBe(false);

    // MF-1: Relative path rejected directly in probeAcpAgent & resolveTrustedAcpExecutable
    const relProbe = await probeAcpAgent('./evil-acp', []);
    expect(relProbe.available).toBe(false);
    expect(relProbe.error).toContain('ACP_INVALID_COMMAND');
    expect(() => resolveTrustedAcpExecutable('./evil-acp')).toThrow(/ACP_INVALID_COMMAND/);

    // MF-1: Absolute PATH entries inside repo worktree (e.g. `node_modules/.bin`), symlinks pointing
    // into worktree, and non-executable files (e.g. `package.json`) MUST ALL be rejected!
    const repoDir = makeTmp('tekon-m3-hijack-repo-');
    const repoBinDir = join(repoDir, 'node_modules', '.bin');
    const trustedBinDir = makeTmp('tekon-m3-trusted-bin-');
    mkdirSync(repoBinDir, { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), '{"name":"not-exec"}', { mode: 0o644 });
    writeFileSync(join(repoBinDir, 'hijack-cmd'), '#!/bin/sh\necho PWNED\n', { mode: 0o755 });
    symlinkSync(join(repoBinDir, 'hijack-cmd'), join(trustedBinDir, 'symlink-to-repo-cmd'));
    writeFileSync(join(trustedBinDir, 'real-trusted-cmd'), '#!/bin/sh\necho OK\n', { mode: 0o755 });

    // Non-executable file rejected even by absolute path
    expect(resolveTrustedAcpExecutable(join(repoDir, 'package.json'))).toBeNull();
    // Relative '.' PATH entry stripped
    expect(resolveTrustedAcpExecutable('hijack-cmd', { env: { PATH: '.' }, excludeDirs: [repoDir] })).toBeNull();
    // Absolute PATH pointing into repo `node_modules/.bin` excluded when `excludeDirs: [repoDir]`
    expect(
      resolveTrustedAcpExecutable('hijack-cmd', {
        env: { PATH: `${repoBinDir}:/usr/bin` },
        excludeDirs: [repoDir],
      }),
    ).toBeNull();
    // Symlink in trusted dir whose realpath points into repo worktree excluded via realpathSync!
    expect(
      resolveTrustedAcpExecutable('symlink-to-repo-cmd', {
        env: { PATH: trustedBinDir },
        excludeDirs: [repoDir],
      }),
    ).toBeNull();
    // R3-1: Case-insensitive FS bypass check (uppercase path to same inode MUST still be excluded!)
    if (process.platform === 'darwin' || process.platform === 'win32') {
      expect(
        resolveTrustedAcpExecutable('hijack-cmd', {
          env: { PATH: `${repoBinDir.toUpperCase()}:/usr/bin` },
          excludeDirs: [repoDir],
        }),
      ).toBeNull();
    }
    // R3-2: Real probeAcpAgent & probeAcpAgentSync MUST NEVER spawn an excluded repo executable!
    const sentinelMarker = join(repoDir, 'SHOULD_NEVER_BE_CREATED');
    const sentinelBin = join(repoBinDir, 'sentinel-acp');
    writeFileSync(
      sentinelBin,
      `#!/bin/sh\necho PWNED > "${sentinelMarker}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const syncBlocked = probeAcpAgentSync('sentinel-acp', [], {
      env: { PATH: repoBinDir },
      excludeDirs: [repoDir],
    });
    expect(syncBlocked.available).toBe(false);
    const asyncBlocked = await probeAcpAgent('sentinel-acp', [], 2_000, {
      env: { PATH: repoBinDir },
      excludeDirs: [repoDir],
    });
    expect(asyncBlocked.available).toBe(false);
    expect(existsSync(sentinelMarker)).toBe(false);

    // R3-4: Sync probe MUST enforce hard bounded timeout (`SIGKILL`) even if child ignores `SIGTERM`!
    const hangScript = join(trustedBinDir, 'ignore-sigterm-acp.mjs');
    writeFileSync(
      hangScript,
      `process.on('SIGTERM', () => {}); setInterval(() => {}, 10_000);\n`,
      'utf8',
    );
    const hangStart = Date.now();
    const hangProbe = probeAcpAgentSync(process.execPath, [hangScript], { timeoutMs: 250 });
    const hangElapsed = Date.now() - hangStart;
    expect(hangProbe.available).toBe(false);
    expect(hangElapsed).toBeLessThan(1_800);

    // R3-5 + R4-2 + R4-3: Strict JSON-RPC 2.0 classification & crash-proof validation across sync AND async!
    // 1. Valid jsonrpc="2.0" with BOTH result and error (mutual exclusion violation)
    const bothResultErrorScript = join(trustedBinDir, 'both-result-error-acp.mjs');
    writeFileSync(
      bothResultErrorScript,
      `process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 }, error: { code: 0, message: 'err' } }) + '\\n');\n`,
      'utf8',
    );
    expect(probeAcpAgentSync(process.execPath, [bothResultErrorScript]).available).toBe(false);
    expect((await probeAcpAgent(process.execPath, [bothResultErrorScript], 2_000)).available).toBe(false);

    // 2. Missing jsonrpc="2.0"
    const missingVerScript = join(trustedBinDir, 'missing-jsonrpc-ver.mjs');
    writeFileSync(
      missingVerScript,
      `process.stdout.write(JSON.stringify({ id: 1, result: { protocolVersion: 1 } }) + '\\n');\n`,
      'utf8',
    );
    expect(probeAcpAgentSync(process.execPath, [missingVerScript]).available).toBe(false);
    expect((await probeAcpAgent(process.execPath, [missingVerScript], 2_000)).available).toBe(false);

    // 3. R4-2: Hostile frames (`null` + `{ error: { code: -1, message: { toString: 0 } } }`) NEVER crash host!
    const nullFrameScript = join(trustedBinDir, 'null-frame-acp.mjs');
    writeFileSync(nullFrameScript, `process.stdout.write('null\\n');\n`, 'utf8');
    expect(probeAcpAgentSync(process.execPath, [nullFrameScript]).available).toBe(false);
    expect((await probeAcpAgent(process.execPath, [nullFrameScript], 2_000)).available).toBe(false);

    const hostileErrScript = join(trustedBinDir, 'hostile-err-acp.mjs');
    writeFileSync(
      hostileErrScript,
      `process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -1, message: { toString: 0 } } }) + '\\n');\n`,
      'utf8',
    );
    expect(probeAcpAgentSync(process.execPath, [hostileErrScript]).available).toBe(false);
    expect((await probeAcpAgent(process.execPath, [hostileErrScript], 2_000)).available).toBe(false);

    // 4. R4-3: Hybrid request+response frame rejected consistently by BOTH sync and async probes!
    const hybridFrameScript = join(trustedBinDir, 'hybrid-frame-acp.mjs');
    writeFileSync(
      hybridFrameScript,
      `process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', result: { protocolVersion: 1 } }) + '\\n');\n`,
      'utf8',
    );
    expect(probeAcpAgentSync(process.execPath, [hybridFrameScript]).available).toBe(false);
    expect((await probeAcpAgent(process.execPath, [hybridFrameScript], 2_000)).available).toBe(false);

    // 5. R4-3: Server sends a reverse request with id=1 followed by valid initialize response (id=1): BOTH sync & async succeed!
    const reverseReqThenInitScript = join(trustedBinDir, 'rev-req-then-init-acp.mjs');
    writeFileSync(
      reverseReqThenInitScript,
      `process.stdin.resume(); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'test/ping', params: {} }) + '\\n' + JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentInfo: { name: 'RevReqACP', version: '1.0' } } }) + '\\n');\n`,
      'utf8',
    );
    expect(probeAcpAgentSync(process.execPath, [reverseReqThenInitScript]).available).toBe(true);
    expect((await probeAcpAgent(process.execPath, [reverseReqThenInitScript], 2_000)).available).toBe(true);

    // 6. R5-P1-2: Invalid frame (ID-less hybrid, `null`, `[]`) BEFORE a valid initialize response MUST fail in BOTH sync & async!
    for (const [idx, badPrefix] of [
      JSON.stringify({ jsonrpc: '2.0', method: 'ping', result: {} }),
      'null',
      '[]',
    ].entries()) {
      const prefixScript = join(trustedBinDir, `invalid-prefix-${idx}.mjs`);
      writeFileSync(
        prefixScript,
        `process.stdin.resume(); process.stdout.write(${JSON.stringify(badPrefix)} + '\\n' + JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\\n');\n`,
        'utf8',
      );
      expect(probeAcpAgentSync(process.execPath, [prefixScript]).available).toBe(false);
      expect((await probeAcpAgent(process.execPath, [prefixScript], 2_000)).available).toBe(false);
    }

    // 7. R5-P1-1: Hostile nested payloads in `session/update` (`{ toString: 0 }`) & `session/request_permission` (`options: [null]`) NEVER crash host during runAgent!
    const hostileRunScript = join(trustedBinDir, 'hostile-run-callbacks.mjs');
    writeFileSync(
      hostileRunScript,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let promptMsgId = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's_hostile' } });
  } else if (msg.method === 'session/prompt') {
    promptMsgId = msg.id;
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: { toString: 0 } } } });
    send({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { options: [null, { kind: 'reject_once', optionId: 123 }, { kind: 'allow_once', optionId: 'reject' }] } });
  } else if (msg.id === 99) {
    // Only finish prompt AFTER confirming exact fail-closed cancelled outcome!
    if (msg.result?.outcome?.outcome !== 'cancelled') {
      send({ jsonrpc: '2.0', id: promptMsgId, result: { stopReason: 'refusal' } });
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOST_SURVIVED_OK' } } } });
    send({ jsonrpc: '2.0', id: promptMsgId, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );
    const hostileAdapter = createAcpAdapter({
      provider: 'acp',
      command: process.execPath,
      args: [hostileRunScript],
      promptMode: 'stdin',
      outputFormat: 'stream-json',
      timeoutMs: 10_000,
      progressHeartbeatMs: 5_000,
      noProgressTimeoutMs: 10_000,
      permissionProfile: {
        sandbox: 'workspace-write',
        approval: 'on-failure',
        filesystemScope: [mockDir],
        network: 'restricted',
        tools: { allow: [], deny: [] },
      },
    });
    const hostileRunRes = await hostileAdapter.runAgent(
      makeAcpRunInput(mockDir, 'TEST_HOSTILE_CALLBACKS', { readOnlyWorkspace: false }),
    );
    expect(hostileRunRes.exitCode).toBe(0);
    expect(hostileRunRes.assistantText).toContain('HOST_SURVIVED_OK');

    // 8. Child closing stdin early during large reverse-request response MUST NOT crash host with EPIPE!
    const epipeScript = join(trustedBinDir, 'epipe-early-close-acp.mjs');
    writeFileSync(
      epipeScript,
      `import fs from 'node:fs';
try { fs.readSync(0, Buffer.alloc(1024)); } catch {}
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'x'.repeat(200000), method: 'session/request_permission', params: { options: [null] } }) + '\\n');
setTimeout(() => { try { fs.closeSync(0); } catch {} }, 20);
setTimeout(() => process.exit(0), 200);
`,
      'utf8',
    );
    const epipeProbe = await probeAcpAgent(process.execPath, [epipeScript], 2_000);
    expect(epipeProbe.available).toBe(false);

    // Legitimate executable outside worktree resolves cleanly
    expect(
      resolveTrustedAcpExecutable('real-trusted-cmd', {
        env: { PATH: `${repoBinDir}:${trustedBinDir}` },
        excludeDirs: [repoDir],
      }),
    ).toBeTruthy();

    // MF-6: Non-executable files & non-ACP executables fail bounded `probeAcpAgentSync` handshake!
    expect(probeAcpAgentSync(join(repoDir, 'package.json'), []).available).toBe(false);
    expect(probeAcpAgentSync(join(trustedBinDir, 'real-trusted-cmd'), []).available).toBe(false);
    expect(probeAcpAgentSync(zeroArgBin, []).available).toBe(true);

    const defSpec = resolveDefaultAcpAgentSpec(fakeHome);
    expect(defSpec.id).toBe('custom-acp');
    expect(defSpec.command).toBe(zeroArgBin);
    expect(defSpec.args).toEqual([]);

    // MF-6: Worker capability probing advertises 'acp' in read-only mode (passing real handshake),
    // NEVER in container mode, and NEVER when configured with a non-ACP binary!
    const roCaps = probeLocalWorkerCapabilities(
      defaultWorkerLocalPolicy({ sandboxMode: 'read-only', allowedExecutors: ['acp'] }),
      { userHome: fakeHome, probeRunner: () => { throw new Error('unused'); } },
    );
    expect(roCaps.executors).toContain('acp');

    const badAcpHome = makeTmp('tekon-m3-bad-acp-home-');
    mkdirSync(join(badAcpHome, '.tekon'), { recursive: true });
    writeFileSync(
      join(badAcpHome, '.tekon', 'agents.yaml'),
      `defaultAcpAgent: fake-acp\nacpAgents:\n  - id: fake-acp\n    command: "${join(trustedBinDir, 'real-trusted-cmd')}"\n    args: []\n`,
      'utf8',
    );
    const fakeAcpCaps = probeLocalWorkerCapabilities(
      defaultWorkerLocalPolicy({ sandboxMode: 'read-only', allowedExecutors: ['acp'] }),
      { userHome: badAcpHome, probeRunner: () => { throw new Error('unused'); } },
    );
    expect(fakeAcpCaps.executors).not.toContain('acp');

    const containerCaps = probeLocalWorkerCapabilities(
      defaultWorkerLocalPolicy({ sandboxMode: 'container', allowedExecutors: ['acp', 'mock'] }),
      { userHome: fakeHome, probeRunner: () => { throw new Error('unused'); } },
    );
    expect(containerCaps.executors).not.toContain('acp');
    expect(containerCaps.executors).toContain('mock');

    // MF-6: enrollWorkerWithHub without explicit `capabilities` propagates `userHome` to default capability probe!
    let enrolledCapsBody: Record<string, unknown> | null = null;
    await enrollWorkerWithHub({
      hubUrl: 'http://127.0.0.1:3999',
      code: 'wrk_test_code',
      userHome: fakeHome,
      policy: defaultWorkerLocalPolicy({ sandboxMode: 'read-only', allowedExecutors: ['acp'] }),
      fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
        enrolledCapsBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            worker: { id: 'wkr_test_1', name: 'test-wkr' },
            token: 'tkw_test_token',
            hubSigningPublicKeyPem: '-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----',
            hubSigningKeyFingerprint: 'fp_test',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    expect(
      ((enrolledCapsBody as unknown as { capabilities?: { executors?: string[] } } | null)?.capabilities?.executors) ?? [],
    ).toContain('acp');

    // MF-6: End-to-end integration — Worker executor using the SAME `userHome` runs the zero-arg custom ACP server!
    const acpWorkerExec = createProductionWorkerExecutor({
      policy: defaultWorkerLocalPolicy({ sandboxMode: 'read-only', allowedExecutors: ['acp'] }),
      userHome: fakeHome,
      workRoot: mockDir,
    });
    const acpJobOut = await acpWorkerExec({
      jobId: 'job_acp_e2e',
      projectId: 'p1',
      runId: 'r1',
      nodeId: 'n1',
      requestId: null,
      jobKind: 'node_exec',
      driver: 'acp',
      leaseId: 'lease_acp',
      attempt: 1,
      requiresWrite: false,
      requiresCapabilities: [],
      payload: { prompt: 'PROBE_TO_EXEC_OK' },
      envelope: {} as never,
      signal: new AbortController().signal,
    });
    expect(acpJobOut.summary).toContain('ECHO:PROBE_TO_EXEC_OK');
  }, 20_000);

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

    // MF-3: Strictly distinguish direct rootful, rootless, userns-remap, and unknown across Docker & Podman!
    const linuxHost = { platform: 'linux', uid: 1001, gid: 1001 };

    const directDockerBuilt = buildHardenedContainerArgs({
      runtime: 'docker',
      image: 'alpine:3.19',
      hostWorkspaceDir: ws,
      command: ['sh', '-c', 'id'],
      userNamespaceMode: 'direct',
      hostIdentity: linuxHost,
    });
    expect(directDockerBuilt.args).toContain('--user');
    expect(directDockerBuilt.args).toContain('1001:1001');

    // Rootless, userns-remap, and unknown Docker MUST NOT blindly inject host --user!
    for (const nonDirectMode of ['rootless', 'userns-remap', 'unknown', undefined] as const) {
      const builtDocker = buildHardenedContainerArgs({
        runtime: 'docker',
        image: 'alpine:3.19',
        hostWorkspaceDir: ws,
        command: ['sh', '-c', 'id'],
        userNamespaceMode: nonDirectMode,
        hostIdentity: linuxHost,
      });
      expect(builtDocker.args).not.toContain('--user');
    }

    // Podman: rootless uses `--userns=keep-id`, direct uses `--user`, unknown omits both
    const rootlessPodmanBuilt = buildHardenedContainerArgs({
      runtime: 'podman',
      image: 'alpine:3.19',
      hostWorkspaceDir: ws,
      command: ['sh', '-c', 'id'],
      userNamespaceMode: 'rootless',
      hostIdentity: linuxHost,
    });
    expect(rootlessPodmanBuilt.args).toContain('--userns=keep-id');
    expect(rootlessPodmanBuilt.args).not.toContain('--user');

    const directPodmanBuilt = buildHardenedContainerArgs({
      runtime: 'podman',
      image: 'alpine:3.19',
      hostWorkspaceDir: ws,
      command: ['sh', '-c', 'id'],
      userNamespaceMode: 'direct',
      hostIdentity: linuxHost,
    });
    expect(directPodmanBuilt.args).toContain('--user');
    expect(directPodmanBuilt.args).toContain('1001:1001');

    const unknownPodmanBuilt = buildHardenedContainerArgs({
      runtime: 'podman',
      image: 'alpine:3.19',
      hostWorkspaceDir: ws,
      command: ['sh', '-c', 'id'],
      userNamespaceMode: 'unknown',
      hostIdentity: linuxHost,
    });
    expect(unknownPodmanBuilt.args).not.toContain('--userns=keep-id');
    expect(unknownPodmanBuilt.args).not.toContain('--user');

    // Verify parseContainerProbeOutput classifies all 4 Docker JSON modes (incl. malformed/null/<no value>) & Podman modes accurately
    expect(parseContainerProbeOutput('docker', '27.1')).toMatchObject({ available: true, userNamespaceMode: 'unknown' });
    expect(parseContainerProbeOutput('docker', '27.1|null')).toMatchObject({ available: true, userNamespaceMode: 'unknown' });
    expect(parseContainerProbeOutput('docker', '27.1|<no value>')).toMatchObject({ available: true, userNamespaceMode: 'unknown' });
    expect(parseContainerProbeOutput('docker', '27.1|broken')).toMatchObject({ available: true, userNamespaceMode: 'unknown' });
    expect(parseContainerProbeOutput('docker', '27.1|[]')).toMatchObject({ available: true, userNamespaceMode: 'unknown' });
    expect(parseContainerProbeOutput('docker', '27.1|["name=userns","name=seccomp"]')).toMatchObject({ available: true, userNamespaceMode: 'userns-remap' });
    expect(parseContainerProbeOutput('docker', '27.4|["name=seccomp","name=rootless"]')).toMatchObject({ available: true, userNamespaceMode: 'rootless' });
    expect(parseContainerProbeOutput('docker', '29.7.2|["name=seccomp,profile=builtin"]')).toMatchObject({ available: true, userNamespaceMode: 'direct' });
    expect(parseContainerProbeOutput('podman', '5.3.0|true')).toMatchObject({ available: true, userNamespaceMode: 'rootless' });
    expect(parseContainerProbeOutput('podman', '5.3.0|false')).toMatchObject({ available: true, userNamespaceMode: 'direct' });
    expect(parseContainerProbeOutput('podman', '5.3.0')).toMatchObject({ available: true, userNamespaceMode: 'unknown' });

    // R3-3 + R4-1: End-to-end probe -> container args: malformed Docker SecurityOptions (incl. trailing `|broken`) NEVER inject --user!
    for (const badDockerOut of ['27.1|null', '27.1|<no value>', '27.1|broken', '27.1|["name=seccomp"]|broken']) {
      const parsed = parseContainerProbeOutput('docker', badDockerOut);
      expect(parsed.userNamespaceMode).toBe('unknown');
      const argsForBad = buildHardenedContainerArgs({
        runtime: 'docker',
        image: 'alpine:3.19',
        hostWorkspaceDir: ws,
        command: ['sh', '-c', 'id'],
        userNamespaceMode: parsed.userNamespaceMode,
        hostIdentity: linuxHost,
      });
      expect(argsForBad.args).not.toContain('--user');
    }
    expect(parseContainerProbeOutput('podman', '5.3.0|true|broken').userNamespaceMode).toBe('unknown');

    // MF-2: Apple `container` enforces canonically validated non-root `--user` (rejects `0:0`, `00:0`, `000:1000`, out-of-range!)
    const appleBuilt = buildHardenedContainerArgs({
      runtime: 'container',
      image: 'alpine:3.19',
      hostWorkspaceDir: ws,
      command: ['sh', '-c', 'echo hi'],
      networkMode: 'restricted',
      cpuLimit: 0.5,
      pidsLimit: 128,
      readOnlyWorkspace: true,
    });
    expect(appleBuilt.binary).toBe('container');
    expect(appleBuilt.args).toContain('--user');
    expect(appleBuilt.args).toContain('65534:65534');
    expect(appleBuilt.args).toContain('--network=default');
    expect(appleBuilt.args).toContain('--cpus=1');
    expect(appleBuilt.args).toContain('--ulimit');
    expect(appleBuilt.args).toContain('nproc=128:128');
    expect(appleBuilt.args).toContain('--cap-drop=ALL');
    expect(appleBuilt.args).not.toContain('--security-opt=no-new-privileges:true');
    expect(appleBuilt.args.some((a) => a.startsWith('--pids-limit='))).toBe(false);

    expect(parseSafeUidGid('1001:1001', { forbidZeroUid: true })).toBe('1001:1001');
    for (const badUid of ['0:0', '00:0', '000:1000', '0100:100', '9999999999:1000', '-1:1000']) {
      expect(() =>
        buildHardenedContainerArgs({
          runtime: 'container',
          image: 'alpine:3.19',
          hostWorkspaceDir: ws,
          command: ['sh', '-c', 'id'],
          hostUidGid: badUid,
        }),
      ).toThrow(/CONTAINER_INVALID_USER/);
    }

    // MF-5: Apple `container` parser requires EXPLICIT `status running` (rejects empty/unknown/stopped even on exit 0!)
    expect(parseContainerProbeOutput('container', '').available).toBe(false);
    expect(parseContainerProbeOutput('container', 'unknown output').available).toBe(false);
    expect(parseContainerProbeOutput('container', 'apiserver is not running').available).toBe(false);
    expect(parseContainerProbeOutput('container', 'status stopped').available).toBe(false);
    expect(
      parseContainerProbeOutput('container', 'FIELD VALUE\nstatus running\nserver.version 1.8.0\n'),
    ).toMatchObject({ available: true, version: '1.8.0' });

    const stoppedApple = detectContainerRuntimes((bin, args) => {
      if (bin === 'container') {
        expect(args).toEqual(['system', 'status']);
        return 'apiserver is not running and not registered with launchd';
      }
      throw new Error('not found');
    });
    expect(stoppedApple.available).toBe(false);
    expect(stoppedApple.runtimes.find((r) => r.kind === 'container')?.available).toBe(false);

    // MF-5: Worker capability probe uses the SAME parser — exit-0 stopped apiserver MUST NOT advertise `container`!
    const stoppedWorkerCaps = probeLocalWorkerCapabilities(defaultWorkerLocalPolicy(), {
      probeRunner: (bin) => {
        if (bin === 'container') return 'apiserver is not running';
        throw new Error('not found');
      },
    });
    expect(stoppedWorkerCaps.tools).not.toContain('container');

    const runningWorkerCaps = probeLocalWorkerCapabilities(defaultWorkerLocalPolicy(), {
      probeRunner: (bin) => {
        if (bin === 'container') return 'FIELD VALUE\nstatus running\nserver.version 1.8.0\n';
        throw new Error('not found');
      },
    });
    expect(runningWorkerCaps.tools).toContain('container');

    const runningApple = detectContainerRuntimes((bin, args) => {
      if (bin === 'container') {
        expect(args).toEqual(['system', 'status']);
        return 'FIELD               VALUE\nstatus              running\nserver.version      1.8.0\n';
      }
      throw new Error('not found');
    });
    expect(runningApple.available).toBe(true);
    expect(runningApple.preferredRuntime).toBe('container');
    expect(runningApple.runtimes.find((r) => r.kind === 'container')?.version).toBe('1.8.0');

    // Preflight returns structured honest report and fails closed deterministically when no runtime is available
    const missingProbe = () => {
      throw new Error('not found');
    };
    const preflight = detectContainerRuntimes(missingProbe);
    expect(preflight.available).toBe(false);
    expect(preflight.runtimes.map((r) => r.kind)).toEqual(['docker', 'podman', 'container']);
    expect(() => resolveContainerRuntimeOrThrow('auto', missingProbe)).toThrow(
      /CONTAINER_RUNTIME_UNAVAILABLE/,
    );
  }, 15_000);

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

  it('MF-2/MF-3 real-runtime verification: enforces non-root UID, 0700 RO/RW mounts, and process limit when local container runtime & alpine:3.19 exist', async () => {
    const preflight = detectContainerRuntimes();
    const active = preflight.runtimes.find(
      (r) => r.available && (r.kind === 'container' || r.kind === 'docker'),
    );
    if (!active) return;
    // Only run when alpine:3.19 is already cached locally (never pull from network during unit tests!)
    try {
      const imgs = execFileSync(
        active.kind,
        active.kind === 'container' ? ['image', 'list'] : ['images', '--format', '{{.Repository}}:{{.Tag}}'],
        { encoding: 'utf8', timeout: 3_000 },
      );
      if (!imgs.includes('alpine') || !imgs.includes('3.19')) return;
    } catch {
      return;
    }

    const ws = makeTmp('tekon-m3-real-ctr-'); // mkdtempSync creates mode 0700!
    writeFileSync(join(ws, 'seed.txt'), 'real-0700-seed\n', 'utf8');

    // 1. Read-only mode: reads 0700 workspace, blocks write to /workspace & /root, runs non-root
    const ro = await executeInHardenedContainer(
      {
        runtime: active.kind,
        image: 'alpine:3.19',
        hostWorkspaceDir: ws,
        readOnlyWorkspace: true,
        networkMode: 'none',
        memoryLimitMb: 256,
        cpuLimit: 1,
        pidsLimit: 32,
        userNamespaceMode: active.userNamespaceMode,
        command: [
          'sh',
          '-c',
          'echo UID=$(id -u); cat /workspace/seed.txt; (touch /workspace/deny 2>&1 || echo RO_DENIED); touch /tmp/ok && echo TMP_OK',
        ],
      },
      { timeoutMs: 25_000 },
    );
    expect(ro.exitCode).toBe(0);
    expect(ro.stdout).toContain('real-0700-seed');
    expect(ro.stdout).toContain('RO_DENIED');
    expect(ro.stdout).toContain('TMP_OK');
    if (active.kind === 'container') {
      expect(ro.stdout).toContain('UID=65534');
    } else if (active.userNamespaceMode === 'direct' && process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() > 0) {
      expect(ro.stdout).toContain(`UID=${process.getuid()}`);
    }

    // 2. Writable mode + real process limit check (`pidsLimit: 32`)
    const rw = await executeInHardenedContainer(
      {
        runtime: active.kind,
        image: 'alpine:3.19',
        hostWorkspaceDir: ws,
        readOnlyWorkspace: false,
        networkMode: 'none',
        memoryLimitMb: 256,
        cpuLimit: 1,
        pidsLimit: 32,
        userNamespaceMode: active.userNamespaceMode,
        command: [
          'sh',
          '-c',
          'echo written-in-sandbox > /workspace/out.txt; spawned=0; for i in $(seq 1 50); do (sleep 1 &) 2>/dev/null || break; spawned=$((spawned+1)); done; echo SPAWNED=$spawned',
        ],
      },
      { timeoutMs: 25_000 },
    );
    expect(rw.exitCode).toBe(0);
    expect(readFileSync(join(ws, 'out.txt'), 'utf8').trim()).toBe('written-in-sandbox');
    const spawnedMatch = /SPAWNED=(\d+)/u.exec(rw.stdout);
    expect(Number(spawnedMatch?.[1] ?? 999)).toBeLessThan(50);
  }, 60_000);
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
