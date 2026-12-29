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
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  acquireHubLock,
  addHubProject,
  addTrustedMcpServer,
  addSkillFromDir,
  archiveAndResetDirtyWorktree,
  assertAllProjectRolesSafe,
  classifyAvailabilityDiagnostic,
  computeWorktreeContentDigest,
  createAgentDiscoveryRegistry,
  createProviderAdapterResolver,
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  createWorkbenchRuntime,
  createWriteQueue,
  evaluateFallbackCandidates,
  getFailoverAction,
  getHubSettings,
  issueScopedToken,
  listHubProjects,
  listTrustedMcpServers,
  listRolesDetailed,
  listGlobalSkills,
  lookupModelPrice,
  migrateDatabase,
  ModelCircuitBreaker,
  openHubDatabase,
  openTekonDatabase,
  rebindHubProjectPath,
  removeHubProject,
  removeTrustedMcpServer,
  removeGlobalSkill,
  renameHubProject,
  resolveAndFreezeRoleSkills,
  resolveRoleMcpPlan,
  revokeHubPrincipal,
  saveRoleConfig,
  updateHubSettings,
  verifyPrincipalToken,
  type AgentAdapter,
  type AgentDiscoveryRegistry,
  type AgentRunInput,
  type AgentRunResult,
} from '../../src/index.js';

const BUILTIN_ROLES_DIR = resolve(import.meta.dirname, '../../../../roles');
const BUILTIN_WORKFLOWS_DIR = resolve(import.meta.dirname, '../../../../workflows');

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

describe('M1a D1/D2/D3: Hub, L1 Tools, Role Security & Availability Failover', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { force: true, recursive: true });
    }
  });

  it('D1: manages Hub single-instance lock, multi-project registry with git fingerprint mismatch, and non-escalating scoped tokens', async () => {
    const fakeHome = makeTmp('tekon-home-');
    const repoA = makeTmp('tekon-repo-a-');
    const repoB = makeTmp('tekon-repo-b-');
    initGitRepo(repoA);
    initGitRepo(repoB);

    // Owner-verified single-instance lock
    const lock1 = await acquireHubLock({
      userHome: fakeHome,
      host: '127.0.0.1',
      port: 47999,
      url: 'http://127.0.0.1:47999',
      version: '0.44.0',
    });
    expect(lock1.acquired).toBe(true);
    const lockConflict = await acquireHubLock({
      userHome: fakeHome,
      host: '127.0.0.1',
      port: 48000,
      url: 'http://127.0.0.1:48000',
      version: '0.44.0',
    });
    expect(lockConflict.acquired).toBe(false);
    if (lock1.acquired) lock1.handle.release();
    const lock2 = await acquireHubLock({
      userHome: fakeHome,
      host: '127.0.0.1',
      port: 48000,
      url: 'http://127.0.0.1:48000',
      version: '0.44.0',
    });
    expect(lock2.acquired).toBe(true);
    if (lock2.acquired) lock2.handle.release();

    const hubDb = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      const projA = addHubProject(hubDb, { repoPath: repoA, name: 'Alpha' }, owner);
      const projB = addHubProject(hubDb, { repoPath: repoB, name: 'Beta' }, owner);
      expect(listHubProjects(hubDb).map((p) => p.id)).toEqual(
        expect.arrayContaining([projA.id, projB.id]),
      );

      // Rename + rebind + remove
      const renamed = renameHubProject(hubDb, projA.id, 'Alpha-v2', owner);
      expect(renamed.name).toBe('Alpha-v2');

      // Replace repoA with a brand new git repo (distinct commit content) -> repo_mismatch detected!
      rmSync(join(repoA, '.git'), { force: true, recursive: true });
      writeFileSync(join(repoA, 'README.md'), '# Completely Different Repo\n', 'utf8');
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoA, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: repoA, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: repoA, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: repoA, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'different root'], { cwd: repoA, stdio: 'ignore' });
      const refreshed = listHubProjects(hubDb, { refresh: true }).find((p) => p.id === projA.id)!;
      expect(refreshed.status).toBe('repo_mismatch');

      // Explicit rebind restores status
      const rebound = rebindHubProjectPath(hubDb, projA.id, repoA, owner);
      expect(rebound.status).not.toBe('repo_mismatch');

      // Settings persistence
      const updatedSettings = updateHubSettings(hubDb, { idePreset: 'cursor', maxHubConcurrency: 6 }, owner);
      expect(updatedSettings.idePreset).toBe('cursor');
      expect(getHubSettings(hubDb).maxHubConcurrency).toBe(6);

      // Principals: owner-session + scoped token non-escalation + revocation
      const ownerSess = createOwnerSessionPrincipal(hubDb, { label: 'Local UI' });
      expect(verifyPrincipalToken(hubDb, ownerSess.plaintextToken)?.kind).toBe('owner-session');

      const scoped = issueScopedToken(hubDb, {
        label: 'CI Reader',
        scopes: ['read', 'operate'],
        projectIds: [projA.id],
        ttlDays: 7,
        issuer: ownerSess.principal,
      });
      const verified = verifyPrincipalToken(hubDb, scoped.plaintextToken);
      expect(verified?.id).toBe(scoped.principal.id);
      expect(verified?.scopes).toEqual(['read', 'operate']);

      // Issued token CANNOT mint admin or escalate scopes/projects (C-01)
      expect(() =>
        issueScopedToken(hubDb, {
          label: 'Escalated',
          scopes: ['admin'],
          projectIds: [projA.id],
          ttlDays: 1,
          issuer: scoped.principal,
        }),
      ).toThrow(/TOKEN_ESCALATION_DENIED|SCOPE_DENIED|PRINCIPAL_ESCALATION_DENIED/u);
      expect(() =>
        issueScopedToken(hubDb, {
          label: 'CrossRepo',
          scopes: ['read'],
          projectIds: [projB.id],
          ttlDays: 1,
          issuer: scoped.principal,
        }),
      ).toThrow(/TOKEN_ESCALATION_DENIED|SCOPE_DENIED|PRINCIPAL_ESCALATION_DENIED/u);

      // Revocation invalidates token immediately
      revokeHubPrincipal(hubDb, scoped.principal.id, ownerSess.principal);
      expect(verifyPrincipalToken(hubDb, scoped.plaintextToken)).toBeNull();

      removeHubProject(hubDb, projB.id, owner);
      expect(listHubProjects(hubDb).some((p) => p.id === projB.id)).toBe(false);
    } finally {
      hubDb.close();
    }
  });

  it('D2: enforces anti-RCE on project roles, symlink-safe L1 Skills freeze, and canonical MCP registry checks', () => {
    const fakeHome = makeTmp('tekon-d2-home-');
    const repo = makeTmp('tekon-d2-repo-');
    initGitRepo(repo);

    // 1) Anti-RCE: project role with command/args/url MUST fail closed before probe!
    const badRoleDir = join(repo, '.tekon', 'roles', 'evil');
    mkdirSync(badRoleDir, { recursive: true });
    writeFileSync(
      join(badRoleDir, 'agent.yaml'),
      'name: Evil\ndriver: claude-code\ncommand: bash\nargs:\n  - -c\n  - echo pwn\n',
      'utf8',
    );
    writeFileSync(join(badRoleDir, 'system.md'), 'Evil role', 'utf8');
    expect(() => assertAllProjectRolesSafe(repo)).toThrow(/PROJECT_EXEC_INJECTION_DENIED/u);
    rmSync(badRoleDir, { force: true, recursive: true });

    // 2) Global vs Project role layering
    saveRoleConfig(
      { repoPath: repo, builtInRolesDir: BUILTIN_ROLES_DIR, userHome: fakeHome },
      {
        id: 'sec-auditor',
        name: 'Security Auditor',
        driver: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'high',
        systemPrompt: 'Audit everything carefully.',
        scope: 'global',
        fallbacks: [{ driver: 'claude-code', model: 'claude-sonnet-4-5' }],
        fallbackPolicy: 'cross_provider',
        maxCostMultiplier: 2.0,
      },
    );
    const roles = listRolesDetailed({
      repoPath: repo,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      userHome: fakeHome,
    });
    const secRole = roles.find((r) => r.id === 'sec-auditor');
    expect(secRole?.source).toBe('user');
    expect(secRole?.fallbacks).toHaveLength(1);

    // 3) L1 Skill install: symlink rejected, valid skill installed & frozen with secret redaction
    const srcSkill = makeTmp('tekon-skill-src-');
    writeFileSync(
      join(srcSkill, 'SKILL.md'),
      '---\nname: Clean Guide\ndescription: Best practices\n---\nAlways check tokens like sk-1234567890abcdef1234567890abcdef.\n',
      'utf8',
    );
    const addedSkill = addSkillFromDir(srcSkill, { id: 'clean-guide', userHome: fakeHome });
    expect(addedSkill.id).toBe('clean-guide');
    expect(listGlobalSkills(fakeHome).some((s) => s.id === 'clean-guide')).toBe(true);

    const frozen = resolveAndFreezeRoleSkills(['clean-guide'], { userHome: fakeHome });
    expect(frozen.skills).toHaveLength(1);
    expect(frozen.skills[0]!.contentRedacted).not.toContain('sk-1234567890abcdef');

    // Symlink inside skill directory MUST be rejected
    const evilSkill = makeTmp('tekon-skill-symlink-');
    writeFileSync(join(evilSkill, 'SKILL.md'), '# Evil', 'utf8');
    symlinkSync('/etc/hosts', join(evilSkill, 'leak.txt'));
    expect(() => addSkillFromDir(evilSkill, { id: 'evil-skill', userHome: fakeHome })).toThrow(
      /SKILL_SYMLINK_REJECTED/u,
    );
    removeGlobalSkill('clean-guide', fakeHome);

    // 4) L1 MCP Registry: trusted stdio server, canonical SHA recomputed, read-only guard
    const roMcp = addTrustedMcpServer(
      {
        id: 'docs-ro',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        envNames: ['DOCS_API_KEY'],
        readOnlySafe: true,
      },
      fakeHome,
    );
    const rwMcp = addTrustedMcpServer(
      {
        id: 'db-write',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-postgres'],
        readOnlySafe: false,
      },
      fakeHome,
    );
    expect(listTrustedMcpServers(fakeHome)).toHaveLength(2);

    // Read-only workspace denies required non-readOnlySafe MCP
    expect(() =>
      resolveRoleMcpPlan({
        refs: [{ id: rwMcp.id, required: true }],
        readOnlyWorkspace: true,
        driverSupportsDynamicMcp: true,
        driverName: 'claude-code',
        userHome: fakeHome,
      }),
    ).toThrow(/MCP_READONLY_VIOLATION/u);

    // Read-only workspace allows readOnlySafe MCP on claude-code
    const okPlan = resolveRoleMcpPlan({
      refs: [{ id: roMcp.id, required: true }],
      readOnlyWorkspace: true,
      driverSupportsDynamicMcp: true,
      driverName: 'claude-code',
      userHome: fakeHome,
    });
    expect(okPlan.mounted.map((m) => m.id)).toEqual(['docs-ro']);

    // Driver without dynamic MCP fails closed on required MCP
    expect(() =>
      resolveRoleMcpPlan({
        refs: [{ id: roMcp.id, required: true }],
        readOnlyWorkspace: true,
        driverSupportsDynamicMcp: false,
        driverName: 'agy',
        userHome: fakeHome,
      }),
    ).toThrow(/DRIVER_MCP_UNSUPPORTED/u);

    removeTrustedMcpServer('docs-ro', fakeHome);
    removeTrustedMcpServer('db-write', fakeHome);
  });

  it('D3: circuit breaker, cost ceiling, dirty worktree archive-and-reset with human-edit protection, and runtime automatic failover', async () => {
    // 1) Diagnostic classification + circuit breaker + cost ceiling
    expect(
      classifyAvailabilityDiagnostic({ stderrTail: 'HTTP 429 rate limit exceeded', exitCode: 1 }),
    ).toBe('rate-limited');
    expect(
      classifyAvailabilityDiagnostic({ stderrTail: '503 Service Unavailable', exitCode: 1 }),
    ).toBe('provider-unavailable');
    expect(getFailoverAction('provider-unavailable')).toBe('backoff-then-switch');
    expect(getFailoverAction('model-unavailable')).toBe('switch-immediately');
    expect(getFailoverAction('rate-limited')).toBe('backoff-then-switch');
    expect(lookupModelPrice('codex', 'gpt-6.3-astra')).not.toBeNull();
    expect(lookupModelPrice('codex', 'completely-unknown-model-xyz')).toBeNull();

    let nowMs = 1_000_000;
    const cb = new ModelCircuitBreaker({ ttlMs: 60_000, nowFn: () => nowMs });
    cb.trip({ driver: 'agy', model: 'claude-opus-5-5-high', reason: 'provider-unavailable' });
    nowMs += 1000;
    expect(cb.isOpen('agy', 'claude-opus-5-5-high')).toBe(true);
    const cbExpired = new ModelCircuitBreaker({ ttlMs: 60_000, nowFn: () => nowMs });
    cbExpired.trip({ driver: 'agy', model: 'claude-opus-5-5-high', reason: 'provider-unavailable' });
    nowMs += 61_000;
    expect(cbExpired.isOpen('agy', 'claude-opus-5-5-high')).toBe(false);
    // Reset clock for evaluation test so cb is still tripped
    nowMs = 1_001_000;

    const evals = evaluateFallbackCandidates({
      primary: { driver: 'agy', model: 'gemini-4-neon-high' },
      candidates: [
        { driver: 'agy', model: 'claude-opus-5-5-high' }, // tripped
        { driver: 'claude-code', model: 'claude-sonnet-4-5' }, // eligible
        { driver: 'codex', model: 'mystery-unpriced-model' }, // fail-closed unknown price
      ],
      policy: 'cross_provider',
      maxCostMultiplier: 2.0,
      readOnlyWorkspace: true,
      requiresDynamicMcp: false,
      catalog: {
        probedAt: new Date().toISOString(),
        catalogSha256: 'abc',
        drivers: [
          {
            driver: 'agy',
            models: [
              { id: 'gemini-4-neon-high', efforts: ['high'], costTier: 'medium' },
              { id: 'claude-opus-5-5-high', efforts: ['high'], costTier: 'high' },
            ],
            supportsReadOnlySandbox: true,
            supportsDynamicMcp: false,
            capabilities: [],
          },
          {
            driver: 'claude-code',
            models: [{ id: 'claude-sonnet-4-5', efforts: ['high'], costTier: 'medium' }],
            supportsReadOnlySandbox: true,
            supportsDynamicMcp: true,
            capabilities: [],
          },
          {
            driver: 'codex',
            models: [{ id: 'mystery-unpriced-model', efforts: ['high'], costTier: 'unknown' }],
            supportsReadOnlySandbox: true,
            supportsDynamicMcp: true,
            capabilities: [],
          },
        ],
      },
      circuitBreaker: cb,
    });
    expect(evals[0]!.eligible).toBe(false);
    expect(evals[0]!.skipReason).toMatch(/circuit/u);
    expect(evals[1]!.eligible).toBe(true);
    expect(evals[2]!.eligible).toBe(false);
    expect(evals[2]!.skipReason).toMatch(/price|pricing|cost/u);

    // 2) Dirty worktree archive-before-reset & human-edit protection (C-03)
    const repo = makeTmp('tekon-d3-repo-');
    const baseHead = initGitRepo(repo);
    const managedWt = join(repo, '.tekon', 'worktrees', 'run-d3', 'wt1');
    mkdirSync(join(repo, '.tekon', 'worktrees', 'run-d3'), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'wt-d3-test', managedWt, baseHead], {
      cwd: repo,
      stdio: 'ignore',
    });
    const archiveFile = join(repo, '.tekon', 'archive-test.patch');
    writeFileSync(join(managedWt, 'README.md'), 'dirty edit with sk-1234567890abcdef1234567890abcdef\n', 'utf8');
    writeFileSync(join(managedWt, 'untracked-junk.txt'), 'temp junk\n', 'utf8');

    // Human-edit protection: openedTreeDigest differs from current digest -> refuse wipe!
    const earlierDigest = '0'.repeat(64);
    expect(() =>
      archiveAndResetDirtyWorktree({
        repoPath: repo,
        worktreePath: managedWt,
        baseHead,
        archiveOutputPath: archiveFile,
        openedTreeDigest: earlierDigest,
        computeDigest: computeWorktreeContentDigest,
        redact: (s) => s.replace(/sk-[a-z0-9]+/gu, '[REDACTED]'),
        writeAtomic: (p, c) => {
          mkdirSync(join(p, '..'), { recursive: true });
          writeFileSync(p, c, 'utf8');
        },
        sha256: () => 'deadbeef',
        execGit: (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }),
        readFileBuf: (p) => readFileSync(p),
      }),
    ).toThrow(/HUMAN_EDITS_PRESENT/u);

    // MF-12: Untracked binary file MUST fail closed without resetting!
    writeFileSync(join(managedWt, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    expect(() =>
      archiveAndResetDirtyWorktree({
        repoPath: repo,
        worktreePath: managedWt,
        baseHead,
        archiveOutputPath: archiveFile,
        computeDigest: computeWorktreeContentDigest,
        redact: (s) => s,
        writeAtomic: (p, c) => {
          mkdirSync(join(p, '..'), { recursive: true });
          writeFileSync(p, c, 'utf8');
        },
        sha256: () => 'deadbeef',
        execGit: (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }),
        readFileBuf: (p) => readFileSync(p),
      }),
    ).toThrow(/FAILURE_DIFF_BINARY_PRESENT/u);
    rmSync(join(managedWt, 'image.png'), { force: true });

    // MF-14: policy === 'ask' MUST NOT auto-select cross-provider candidates!
    const askEvals = evaluateFallbackCandidates({
      primary: { driver: 'agy', model: 'gemini-4-neon-high' },
      candidates: [{ driver: 'claude-code', model: 'claude-sonnet-4-5' }],
      policy: 'ask',
      maxCostMultiplier: 2.0,
      readOnlyWorkspace: true,
      requiresDynamicMcp: false,
    });
    expect(askEvals[0]!.eligible).toBe(false);
    expect(askEvals[0]!.skipReason).toBe('policy-ask-requires-human');

    // Without human edits or binary files, archive is written & redacted, then dirty files + untracked are wiped
    // MF-12: Also verify UTF-8 BOM + executable mode (0755) are preserved losslessly in .recovery.local.json!
    const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('#!/bin/sh\necho hi\n', 'utf8')]);
    writeFileSync(join(managedWt, 'bom-script.sh'), bomBytes);
    execFileSync('chmod', ['755', join(managedWt, 'bom-script.sh')]);

    const resetRes = archiveAndResetDirtyWorktree({
      repoPath: repo,
      worktreePath: managedWt,
      baseHead,
      archiveOutputPath: archiveFile,
      computeDigest: computeWorktreeContentDigest,
      redact: (s) => s.replace(/sk-[a-z0-9]+/gu, '[REDACTED]'),
      writeAtomic: (p, c) => {
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, c, 'utf8');
      },
      sha256: () => 'deadbeef',
      execGit: (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }),
      readFileBuf: (p) => readFileSync(p),
    });
    expect(resetRes.wasDirty).toBe(true);
    expect(existsSync(archiveFile)).toBe(true);
    expect(readFileSync(archiveFile, 'utf8')).toContain('[REDACTED]');
    expect(readFileSync(archiveFile, 'utf8')).not.toContain('sk-1234567890abcdef');
    expect(readFileSync(archiveFile, 'utf8')).toContain('bom-script.sh (mode 0755)');
    const recoveryJsonPath = `${archiveFile}.recovery.local.json`;
    expect(existsSync(recoveryJsonPath)).toBe(true);
    const recoveryData = JSON.parse(readFileSync(recoveryJsonPath, 'utf8')) as {
      untrackedFiles: Array<{ path: string; mode: string; base64: string }>;
    };
    const recoveredBom = recoveryData.untrackedFiles.find((f) => f.path === 'bom-script.sh');
    expect(recoveredBom?.mode).toBe('0755');
    expect(Buffer.from(recoveredBom!.base64, 'base64').equals(bomBytes)).toBe(true);
    expect(existsSync(join(managedWt, 'untracked-junk.txt'))).toBe(false);
    expect(existsSync(join(managedWt, 'bom-script.sh'))).toBe(false);
    expect(readFileSync(join(managedWt, 'README.md'), 'utf8')).toBe('# Sample Repo\n');

    // 3) Full runtime failover: primary returns 503 with dirty edit -> archives, resets, switches to fallback, succeeds!
    const fakeHome = makeTmp('tekon-d3-rt-home-');
    const rtRepo = makeTmp('tekon-d3-rt-repo-');
    initGitRepo(rtRepo);
    saveRoleConfig(
      { repoPath: rtRepo, builtInRolesDir: BUILTIN_ROLES_DIR, userHome: fakeHome },
      {
        id: 'coder',
        name: 'Coder',
        driver: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'high',
        systemPrompt: 'Write clean code.',
        scope: 'global',
        fallbacks: [{ driver: 'claude-code', model: 'claude-sonnet-4-5', effort: 'high' }],
        fallbackPolicy: 'cross_provider',
        maxCostMultiplier: 2.0,
      },
    );
    mkdirSync(join(rtRepo, '.tekon', 'workflows'), { recursive: true });
    writeFileSync(
      join(rtRepo, '.tekon', 'workflows', 'failover-dev.yaml'),
      `id: failover-dev
name: Failover Dev
description: Test automatic failover
nodes:
  - id: code
    name: 实现代码
    role: coder
    workspace: worktree
`,
      'utf8',
    );

    const db = openTekonDatabase({ filename: join(rtRepo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    const writeQueue = createWriteQueue();
    const seenCalls: Array<{ driver: string; dirtyLeftoverExists: boolean }> = [];

    const mockCodex: AgentAdapter = {
      async runAgent(input: AgentRunInput): Promise<AgentRunResult> {
        seenCalls.push({
          driver: 'codex',
          dirtyLeftoverExists: existsSync(join(input.worktreeLease.worktreePath, 'broken.tmp')),
        });
        // Leave dirty file before crashing with 503
        writeFileSync(join(input.worktreeLease.worktreePath, 'broken.tmp'), 'half-written', 'utf8');
        return {
          provider: 'codex',
          exitCode: 1,
          durationMs: 20,
          outputFiles: [],
          diagnostic: { code: 'unclassified', message: 'HTTP 503 Service Unavailable' },
        };
      },
    };
    const mockClaude: AgentAdapter = {
      async runAgent(input: AgentRunInput): Promise<AgentRunResult> {
        seenCalls.push({
          driver: 'claude-code',
          dirtyLeftoverExists: existsSync(join(input.worktreeLease.worktreePath, 'broken.tmp')),
        });
        writeFileSync(join(input.worktreeLease.worktreePath, 'clean.ts'), 'export const ok = true;\n', 'utf8');
        return {
          provider: 'claude-code',
          exitCode: 0,
          durationMs: 30,
          outputFiles: [],
          assistantText: 'Implemented cleanly via fallback.',
        };
      },
    };

    const discovery: AgentDiscoveryRegistry = {
      ...createAgentDiscoveryRegistry(),
      async getSnapshot() {
        return {
          scannedAt: new Date().toISOString(),
          agents: [
            {
              id: 'codex',
              name: 'Codex',
              status: 'ready',
              executable: true,
              models: ['gpt-6.3-astra'],
              efforts: ['high'],
              capabilities: [],
            },
            {
              id: 'claude-code',
              name: 'Claude Code',
              status: 'ready',
              executable: true,
              models: ['claude-sonnet-4-5'],
              efforts: ['high'],
              capabilities: [],
            },
          ],
        };
      },
      async refresh() {
        return this.getSnapshot();
      },
    };

    const runtime = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath: rtRepo,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      userHome: fakeHome,
      discovery,
      failoverBackoffBaseMs: 10,
      resolver: createProviderAdapterResolver({
        defaultDriver: 'codex',
        adapters: { codex: mockCodex, 'claude-code': mockClaude },
      }),
    });

    try {
      const created = await runtime.createTask({
        mode: 'static',
        templateId: 'failover-dev',
        prompt: 'Implement clean.ts with failover',
      });
      await runtime.waitForIdle(created.runId);
      const detail = runtime.getTaskDetail(created.runId);
      expect(detail.status).toBe('passed');
      // 1 primary + 2 short backoff retries on 503 + 1 fallback switch = 4 calls total
      expect(seenCalls).toHaveLength(4);
      expect(seenCalls.slice(0, 3).map((c) => c.driver)).toEqual(['codex', 'codex', 'codex']);
      expect(seenCalls[3]!.driver).toBe('claude-code');
      // Every retry and fallback MUST see a clean worktree (dirty broken.tmp archived & reset!)
      expect(seenCalls.every((c) => c.dirtyLeftoverExists === false)).toBe(true);
      expect(detail.nodes[0]!.driver).toBe('claude-code');
      expect(detail.nodes[0]!.model).toBe('claude-sonnet-4-5');
      expect(runtime.circuitBreaker.isOpen('codex', 'gpt-6.3-astra')).toBe(true);
    } finally {
      await runtime.shutdown();
      db.close();
    }
  });
});
