import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deflateSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import {
  abortWorkerReassignIntent,
  acquireRemoteWritebackLock,
  acquireWorkerJobWipPullLock,
  addHubProject,
  AgentPostExecError,
  assertNoUntrustedSymlinkAncestors,
  assertRegisteredProjectRepoIdentity,
  assertSafeContainerWorkspace,
  assertWorkerJobRunningLease,
  buildWorkerProviderCommandPolicy,
  cancelWorkerJob,
  cancelWorkerJobsForRun,
  claimNextWorkerJob,
  cleanupWorkerLocalDirs,
  clearAbandonedLocalWipPullLock,
  consumeWorkerJobWipPullLockWithAudit,
  commitRemoteNodeWritebackAndHandoff,
  completeWorkerJob,
  createAcpDeltaRedactor,
  createCommandGateway,
  createExternalHandoffManager,
  createGitBundleForRef,
  createIncrementalGitBundle,
  createOwnerLocalPrincipal,
  createProductionWorkerExecutor,
  createProviderAdapterResolver,
  createStreamingLineRedactor,
  createWorkerEnrollment,
  createWorkerReassignIntent,
  markWorkerReassignIntentReservationState,
  createWriteQueue,
  defaultWorkerLocalPolicy,
  enqueueWorkerBudgetSettlementInTx,
  enqueueWorkerJob,
  extractAuthoritativeFact1UsageSource,
  flushPendingWorkerBudgetOutbox,
  getLatestWorkerWipArtifact,
  getRunBudgetSnapshot,
  getWorkerJob,
  getWorkerReassignIntentStatus,
  heartbeatWorker,
  inspectPackStreamLimitsBeforeUnpack,
  isWorkerJobWipPullLockAlive,
  landVerifiedIncrementalBundle,
  listWorkerJobProgress,
  markWorkerJobDispatchAdmitted,
  markWorkerJobWipPullPendingReconcile,
  markWorkerJobWritebackConflict,
  markWorkerJobWritebackPending,
  markWorkerJobWritebackPostCommitConflict,
  markWorkerJobWritebackProjectRecorded,
  markWorkerJobWritebackRolledBack,
  MAX_REPO_SNAPSHOT_BUNDLE_BYTES,
  MAX_WORKER_ARTIFACT_BYTES,
  migrateDatabase,
  migrateHubDatabase,
  openHubDatabase,
  openTekonDatabase,
  parseWriteScopeJsonStrict,
  prevalidateHandoffSubmission,
  probeLocalWorkerCapabilitiesAsync,
  readGitRefOid,
  readVerifiedInlineDocument,
  rebindHubProjectPath,
  reconcileImmediateWipPullOutcome,
  reconcileStaleWipPullLock,
  releaseProjectNodeWipPullLockVerified,
  reconcileWorkerJobHandoffCompleted,
  reconcileWorkerJobHandoffFromProjectDb,
  recordWorkerJobProgress,
  recordWorkerWipArtifact,
  redeemWorkerEnrollment,
  refreshHubProjectStatus,
  registerAbandonedLocalWipPullLock,
  releaseRunBudgetReservation,
  releaseWorkerBudgetReservationChecked,
  releaseWorkerJobWipPullLock,
  reserveRunBudgetSlot,
  resolveChainedDeltasWithExternalBases,
  resolveEffectivePricingIdentity,
  resumeInterruptedWorkerJob,
  resumeOrReconcileWorkerJob,
  revokeHubPrincipal,
  revokeHubWorker,
  routeToWorker,
  runAgentWithStepEvents,
  sanitizeWorkerCompletionResult,
  setRunBudgetLimits,
  settleInterruptedWorkerJobsBudget,
  settleRunBudgetEvent,
  startWorkerJobLease,
  storeWorkerArtifactBytes,
  streamGitStdoutLines,
  summarizeWorkerPolicy,
  sweepExpiredWorkerLeases,
  sweepOrphanedProjectWritebackLocks,
  TekonWorkerDaemon,
  transitionInFlightJob,
  withRepoWritebackLock,
  verifyAndExtractGitBundleIsolated,
  verifyAndLandIncrementalBundle,
  verifyIncrementalBundleInIsolation,
  verifyLandedCommitPackIntegrity,
  WORKER_PROTOCOL_FEATURES,
  type ProviderProbe,
  type WorkerCapabilities,
} from '../../src/index.js';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tekon Test',
      GIT_AUTHOR_EMAIL: 'test@tekon.local',
      GIT_COMMITTER_NAME: 'Tekon Test',
      GIT_COMMITTER_EMAIL: 'test@tekon.local',
      ...(env ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTestRepo(): { repoDir: string; baseCommit: string } {
  const repoDir = makeTmpDir('tekon-wb-repo-');
  git(repoDir, ['init', '-q', '-b', 'main']);
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-q', '-m', 'initial commit']);
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, baseCommit };
}

function snapshotGitObjectFiles(repoDir: string): string[] {
  const objRoot = join(repoDir, '.git', 'objects');
  const out: string[] = [];
  const walk = (dir: string, rel = '') => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'info') continue;
      const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full, nextRel);
      else out.push(nextRel);
    }
  };
  if (existsSync(objRoot)) walk(objRoot);
  return out.sort();
}

function makeCloneAndBundle(
  repoDir: string,
  baseCommit: string,
  mutate: (cloneDir: string) => void,
  bundleArgs?: string[],
): { bundlePath: string; sha256: string; headCommit: string; cloneDir: string } {
  const work = makeTmpDir('tekon-wb-clone-');
  const cloneDir = join(work, 'clone');
  git(work, ['clone', '-q', repoDir, cloneDir]);
  mutate(cloneDir);
  const headCommit = git(cloneDir, ['rev-parse', 'HEAD']);
  const bundlePath = join(work, 'inc.bundle');
  git(cloneDir, bundleArgs ?? ['bundle', 'create', bundlePath, `${baseCommit}..HEAD`]);
  const bytes = readFileSync(bundlePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bundlePath, sha256, headCommit, cloneDir };
}

function makeWorkerCaps(overrides: Partial<WorkerCapabilities> = {}): WorkerCapabilities {
  return {
    executors: ['codex', 'mock'],
    models: {},
    tools: ['git', 'node'],
    capabilities: ['git', 'node'],
    hasGui: false,
    computerUse: false,
    labels: ['linux'],
    executorAuth: { codex: 'authenticated', mock: 'authenticated' },
    protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    ...overrides,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Worker incremental Git bundle writeback, isolation & anti-pollution', () => {
  it('lands valid multi-commit delta thin pack and rejects policy/object/ref violations with zero object pollution', async () => {
    const { repoDir, baseCommit } = initTestRepo();

    // 1. Valid multi-commit true thin-pack delta bundle + unrelated extra branch object in main repo
    // Seed a large 128 KiB file + pre-existing symlink + unrelated branch object in main repo
    const largeLines = Array.from({ length: 2048 }, (_, i) => `export const line_${i} = "${'x'.repeat(48)}";`).join('\n');
    writeFileSync(join(repoDir, 'src', 'large.ts'), `${largeLines}\n`, 'utf8');
    symlinkSync('README.md', join(repoDir, 'CLAUDE.md'));
    git(repoDir, ['add', 'src/large.ts', 'CLAUDE.md']);
    git(repoDir, ['commit', '-q', '-m', 'add large base file and repo symlink']);
    const thinBaseCommit = git(repoDir, ['rev-parse', 'HEAD']);
    // Add an unrelated extra branch/object in main repo to prove isolated verify ignores main-repo extra objects
    git(repoDir, ['checkout', '-q', '-b', 'unrelated-extra']);
    writeFileSync(join(repoDir, 'extra.txt'), 'unrelated main repo object\n', 'utf8');
    git(repoDir, ['add', 'extra.txt']);
    git(repoDir, ['commit', '-q', '-m', 'unrelated main repo commit']);
    git(repoDir, ['checkout', '-q', 'main']);

    const valid = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      writeFileSync(join(c, 'src', 'large.ts'), `${largeLines}\nexport const delta_tail = 1;\n`, 'utf8');
      git(c, ['add', 'src/large.ts']);
      git(c, ['commit', '-q', '-m', 'delta commit 1 on large file']);
      writeFileSync(join(c, 'src', 'helper.ts'), 'export const ok = true;\n', 'utf8');
      git(c, ['add', 'src/helper.ts']);
      git(c, ['commit', '-q', '-m', 'add helper']);
    });

    // Verify the generated bundle actually uses thin-pack delta compression (much smaller than raw 128 KiB file!)
    const validBundleStatSize = readFileSync(valid.bundlePath).byteLength;
    expect(validBundleStatSize).toBeLessThan(20_000);

    const landed = await verifyAndLandIncrementalBundle({
      repoPath: repoDir,
      bundlePath: valid.bundlePath,
      expectedSha256: valid.sha256,
      expectedBaseCommit: thinBaseCommit,
      targetBranch: 'tekon/run_wb_1/n1',
      allowedWriteScopes: ['src/**'],
    });
    expect(landed.landedRef).toBe('refs/heads/tekon/run_wb_1/n1');
    expect(landed.newOid).toBe(valid.headCommit);
    expect(landed.commitCount).toBe(2);
    expect(await readGitRefOid(repoDir, 'refs/heads/tekon/run_wb_1/n1')).toBe(valid.headCommit);

    // 1b. Single inflated blob > 10 MiB -> rejected with WRITEBACK_BLOB_TOO_LARGE & ZERO pollution
    const beforeObjsLarge = snapshotGitObjectFiles(repoDir);
    const largeBomb = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      const chunk = 'a'.repeat(1024 * 1024);
      writeFileSync(join(c, 'src', 'bomb.txt'), chunk.repeat(12), 'utf8');
      git(c, ['add', 'src/bomb.txt']);
      git(c, ['commit', '-q', '-m', 'add 12MiB compressible blob']);
    });
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: largeBomb.bundlePath,
        expectedSha256: largeBomb.sha256,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_bomb',
        allowedWriteScopes: ['src/**'],
      }),
    ).rejects.toThrow(/WRITEBACK_BLOB_TOO_LARGE/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsLarge);

    // 1c. Cumulative restored bytes > 50 MiB where EVERY individual file is < 10 MiB (6 x 9 MiB = 54 MiB)!
    const cumBomb = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      for (let i = 0; i < 6; i += 1) {
        const chunk = String.fromCharCode(65 + i).repeat(1024 * 1024);
        writeFileSync(join(c, 'src', `part-${i}.txt`), chunk.repeat(9), 'utf8');
      }
      git(c, ['add', 'src']);
      git(c, ['commit', '-q', '-m', 'add 6x9MiB files totaling 54MiB']);
    });
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: cumBomb.bundlePath,
        expectedSha256: cumBomb.sha256,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_cumbomb',
        allowedWriteScopes: ['src/**'],
      }),
    ).rejects.toThrow(/WRITEBACK_TOTAL_BYTES_EXCEEDED/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsLarge);

    // 1d. Pre-unpack PACK header object count > 5,000 -> rejected BEFORE git bundle unbundle!
    const forgedHdrPack = Buffer.alloc(12);
    forgedHdrPack.write('PACK', 0, 'ascii');
    forgedHdrPack.writeUInt32BE(2, 4);
    forgedHdrPack.writeUInt32BE(5001, 8);
    const objCountBytes = Buffer.concat([
      Buffer.from(`# v2 git bundle\n-${thinBaseCommit} base\n${valid.headCommit} refs/heads/main\n\n`, 'utf8'),
      forgedHdrPack,
    ]);
    const objCountPath = join(makeTmpDir('tekon-wb-objcnt-'), 'many.bundle');
    writeFileSync(objCountPath, objCountBytes);
    const objCountSha = createHash('sha256').update(objCountBytes).digest('hex');
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: objCountPath,
        expectedSha256: objCountSha,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_objcnt',
      }),
    ).rejects.toThrow(/WRITEBACK_OBJECT_COUNT_EXCEEDED/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsLarge);

    // 2. Intermediate commit secret leak (even if later commit deletes it!) -> rejected with ZERO new objects
    const beforeObjsSecret = snapshotGitObjectFiles(repoDir);
    const secretBundle = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      writeFileSync(
        join(c, 'src', 'leak.ts'),
        'export const key = "ghp_1234567890abcdef1234567890abcdef1234";\n',
        'utf8',
      );
      git(c, ['add', 'src/leak.ts']);
      git(c, ['commit', '-q', '-m', 'oops leak']);
      writeFileSync(join(c, 'src', 'leak.ts'), 'export const key = "clean";\n', 'utf8');
      git(c, ['add', 'src/leak.ts']);
      git(c, ['commit', '-q', '-m', 'clean up']);
    });
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: secretBundle.bundlePath,
        expectedSha256: secretBundle.sha256,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_secret',
        allowedWriteScopes: ['src/**'],
      }),
    ).rejects.toThrow(/WRITEBACK_SECRET_DETECTED/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsSecret);
    expect(await readGitRefOid(repoDir, 'refs/heads/tekon/run_wb_1/n_secret')).toBeNull();

    // 3. Intermediate commit out-of-writeScope -> rejected with ZERO new objects
    const beforeObjsScope = snapshotGitObjectFiles(repoDir);
    const scopeBundle = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      writeFileSync(join(c, 'README.md'), '# Modified outside scope\n', 'utf8');
      git(c, ['add', 'README.md']);
      git(c, ['commit', '-q', '-m', 'edit readme']);
      writeFileSync(join(c, 'README.md'), '# Repo\n', 'utf8');
      git(c, ['add', 'README.md']);
      git(c, ['commit', '-q', '-m', 'revert readme']);
    });
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: scopeBundle.bundlePath,
        expectedSha256: scopeBundle.sha256,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_scope',
        allowedWriteScopes: ['src/**'],
      }),
    ).rejects.toThrow(/WRITEBACK_SCOPE_VIOLATION/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsScope);

    // 4. Symlink & forbidden .github/workflows without writeScope -> rejected with ZERO new objects
    const beforeObjsSym = snapshotGitObjectFiles(repoDir);
    const symBundle = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      symlinkSync('/etc/passwd', join(c, 'src', 'evil-link'));
      git(c, ['add', 'src/evil-link']);
      git(c, ['commit', '-q', '-m', 'add symlink']);
    });
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: symBundle.bundlePath,
        expectedSha256: symBundle.sha256,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_sym',
      }),
    ).rejects.toThrow(/WRITEBACK_PATH_UNSAFE/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsSym);

    // 5. Binary file containing NUL -> rejected with WRITEBACK_BINARY_UNSCANNABLE
    const beforeObjsBin = snapshotGitObjectFiles(repoDir);
    const binBundle = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      writeFileSync(join(c, 'src', 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      git(c, ['add', 'src/blob.bin']);
      git(c, ['commit', '-q', '-m', 'add binary']);
    });
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: binBundle.bundlePath,
        expectedSha256: binBundle.sha256,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_bin',
      }),
    ).rejects.toThrow(/WRITEBACK_BINARY_UNSCANNABLE/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsBin);

    // 6. Non-fast-forward update onto already-landed branch -> rejected with ZERO new objects
    const beforeObjsNff = snapshotGitObjectFiles(repoDir);
    const diverged = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      writeFileSync(join(c, 'src', 'other.ts'), 'export const diverged = 1;\n', 'utf8');
      git(c, ['add', 'src/other.ts']);
      git(c, ['commit', '-q', '-m', 'diverged commit']);
    });
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: diverged.bundlePath,
        expectedSha256: diverged.sha256,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n1',
      }),
    ).rejects.toThrow(/WRITEBACK_NON_FAST_FORWARD/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsNff);

    // 7. Unreachable smuggled extra object inside pack -> rejected with WRITEBACK_UNREACHABLE_OBJECTS & ZERO new objects
    const beforeObjsSmuggle = snapshotGitObjectFiles(repoDir);
    const smuggleWork = makeTmpDir('tekon-wb-smuggle-');
    const smuggleClone = join(smuggleWork, 'clone');
    git(smuggleWork, ['clone', '-q', repoDir, smuggleClone]);
    writeFileSync(join(smuggleClone, 'src', 'clean.ts'), 'export const clean = 1;\n', 'utf8');
    git(smuggleClone, ['add', 'src/clean.ts']);
    git(smuggleClone, ['commit', '-q', '-m', 'clean commit']);
    const cleanHead = git(smuggleClone, ['rev-parse', 'HEAD']);
    // Hash an unreachable secret blob into object db and build a forged bundle containing BOTH cleanHead & extra blob
    const extraOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: smuggleClone,
      input: 'UNREACHABLE_SMUGGLED_PAYLOAD',
      encoding: 'utf8',
    }).trim();
    const packInputs = [
      ...git(smuggleClone, ['rev-list', '--objects', `${thinBaseCommit}..${cleanHead}`])
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((l) => l.split(' ')[0]!),
      extraOid,
    ].join('\n');
    const packBuf = execFileSync('git', ['pack-objects', '--stdout'], {
      cwd: smuggleClone,
      input: `${packInputs}\n`,
    });
    const forgedHeader = Buffer.from(
      `# v2 git bundle\n-${thinBaseCommit} base\n${cleanHead} refs/heads/main\n\n`,
      'utf8',
    );
    const forgedPath = join(smuggleWork, 'forged.bundle');
    const forgedBytes = Buffer.concat([forgedHeader, packBuf]);
    writeFileSync(forgedPath, forgedBytes);
    const forgedSha = createHash('sha256').update(forgedBytes).digest('hex');

    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: forgedPath,
        expectedSha256: forgedSha,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_smuggle',
      }),
    ).rejects.toThrow(/WRITEBACK_UNREACHABLE_OBJECTS/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsSmuggle);

    // 8. External git ref CAS race BEFORE prepare -> rejected with ZERO new objects in main repo
    const beforeObjsRace = snapshotGitObjectFiles(repoDir);
    const raceBundle = makeCloneAndBundle(repoDir, thinBaseCommit, (c) => {
      writeFileSync(join(c, 'src', 'race.ts'), 'export const race = 1;\n', 'utf8');
      git(c, ['add', 'src/race.ts']);
      git(c, ['commit', '-q', '-m', 'race commit']);
    });
    await expect(
      verifyAndLandIncrementalBundle({
        repoPath: repoDir,
        bundlePath: raceBundle.bundlePath,
        expectedSha256: raceBundle.sha256,
        expectedBaseCommit: thinBaseCommit,
        targetBranch: 'tekon/run_wb_1/n_race',
        assertStillAuthorized: () => {
          // Simulate an external git process creating the ref right after oldOid snapshot!
          git(repoDir, ['update-ref', 'refs/heads/tekon/run_wb_1/n_race', thinBaseCommit]);
        },
      }),
    ).rejects.toThrow(/WRITEBACK_REF_CONFLICT/u);
    expect(snapshotGitObjectFiles(repoDir)).toEqual(beforeObjsRace);
  }, 30_000);

  it('keeps gitDir strictly outside workTree and rejects tampering with WORKER_GIT_CONFIG_TAMPERED', async () => {
    const { repoDir, baseCommit } = initTestRepo();
    const tmp = makeTmpDir('tekon-iso-git-');
    const initBundle = createGitBundleForRef({
      repoPath: repoDir,
      ref: baseCommit,
      outBundlePath: join(tmp, 'init.bundle'),
    });

    const gitDir = join(tmp, 'gitdir');
    const workTree = join(tmp, 'workspace');
    const extracted = verifyAndExtractGitBundleIsolated({
      bundlePath: initBundle.bundlePath,
      gitDir,
      workTreeDir: workTree,
      expectedSha256: initBundle.sha256,
      expectedHeadCommit: baseCommit,
    });

    // Worktree contains source files and NO `.git` entry at all!
    expect(existsSync(join(workTree, 'src', 'app.ts'))).toBe(true);
    expect(existsSync(join(workTree, '.git'))).toBe(false);

    // Normal edit + incremental bundle creation succeeds (even if repo already had a tracked symlink!)
    symlinkSync('README.md', join(repoDir, 'CLAUDE.md'));
    git(repoDir, ['add', 'CLAUDE.md']);
    git(repoDir, ['commit', '-q', '-m', 'add preexisting symlink']);
    const baseWithSym = git(repoDir, ['rev-parse', 'HEAD']);
    const symInitBundle = createGitBundleForRef({
      repoPath: repoDir,
      ref: baseWithSym,
      outBundlePath: join(tmp, 'init-sym.bundle'),
    });
    const gitDir2 = join(tmp, 'gitdir2');
    const workTree2 = join(tmp, 'workspace2');
    const extracted2 = verifyAndExtractGitBundleIsolated({
      bundlePath: symInitBundle.bundlePath,
      gitDir: gitDir2,
      workTreeDir: workTree2,
      expectedSha256: symInitBundle.sha256,
      expectedHeadCommit: baseWithSym,
    });
    writeFileSync(join(workTree2, 'src', 'app.ts'), 'export const version = 99;\n', 'utf8');
    const created = await createIncrementalGitBundle({
      gitDir: extracted2.gitDir,
      workTreeDir: extracted2.workTreeDir,
      baseCommit: baseWithSym,
      outBundlePath: join(tmp, 'ok.bundle'),
      autoCommitWorktree: true,
      commitMessage: 'isolated edit',
      integritySnapshot: extracted2.integritySnapshot,
    });
    expect(created.hasChanges).toBe(true);

    // Untracked secret inside a nested directory is caught by WIP secret scanner (-uall) on its own clean extraction!
    const gdNested = join(tmp, 'gitdir-nested');
    const wtNested = join(tmp, 'workspace-nested');
    const exNested = verifyAndExtractGitBundleIsolated({
      bundlePath: symInitBundle.bundlePath,
      gitDir: gdNested,
      workTreeDir: wtNested,
      expectedSha256: symInitBundle.sha256,
      expectedHeadCommit: baseWithSym,
    });
    mkdirSync(join(wtNested, 'nested_untracked'), { recursive: true });
    writeFileSync(
      join(wtNested, 'nested_untracked', 'leak.txt'),
      'ghp_1234567890abcdef1234567890abcdef1234\n',
      'utf8',
    );
    await expect(
      createIncrementalGitBundle({
        gitDir: exNested.gitDir,
        workTreeDir: exNested.workTreeDir,
        baseCommit: baseWithSym,
        outBundlePath: join(tmp, 'wip-secret.bundle'),
        autoCommitWorktree: true,
        scanSecretsBeforeCommit: true,
        integritySnapshot: exNested.integritySnapshot,
      }),
    ).rejects.toThrow(/WIP_SECRET_DETECTED/u);

    // Secret in an ALREADY-COMMITTED intermediate commit (deleted in HEAD) on an independent clean extraction!
    const gdHist = join(tmp, 'gitdir-hist');
    const wtHist = join(tmp, 'workspace-hist');
    const exHist = verifyAndExtractGitBundleIsolated({
      bundlePath: symInitBundle.bundlePath,
      gitDir: gdHist,
      workTreeDir: wtHist,
      expectedSha256: symInitBundle.sha256,
      expectedHeadCommit: baseWithSym,
    });
    writeFileSync(join(wtHist, 'src', 'hist.ts'), 'const k = "ghp_1234567890abcdef1234567890abcdef1234";\n', 'utf8');
    git(wtHist, ['--git-dir', gdHist, '--work-tree', wtHist, 'add', 'src/hist.ts']);
    git(wtHist, ['--git-dir', gdHist, '--work-tree', wtHist, 'commit', '-q', '-m', 'leak in commit']);
    writeFileSync(join(wtHist, 'src', 'hist.ts'), 'const k = "clean";\n', 'utf8');
    git(wtHist, ['--git-dir', gdHist, '--work-tree', wtHist, 'add', 'src/hist.ts']);
    git(wtHist, ['--git-dir', gdHist, '--work-tree', wtHist, 'commit', '-q', '-m', 'remove leak']);
    await expect(
      createIncrementalGitBundle({
        gitDir: exHist.gitDir,
        workTreeDir: exHist.workTreeDir,
        baseCommit: baseWithSym,
        outBundlePath: join(tmp, 'wip-hist-secret.bundle'),
        autoCommitWorktree: false,
        scanSecretsBeforeCommit: true,
        integritySnapshot: exHist.integritySnapshot,
      }),
    ).rejects.toThrow(/WIP_SECRET_DETECTED/u);

    // Invalid UTF-8 bytes in WIP file -> rejected with WIP_BINARY_UNSCANNABLE!
    const gdUtf8 = join(tmp, 'gitdir-utf8');
    const wtUtf8 = join(tmp, 'workspace-utf8');
    const exUtf8 = verifyAndExtractGitBundleIsolated({
      bundlePath: symInitBundle.bundlePath,
      gitDir: gdUtf8,
      workTreeDir: wtUtf8,
      expectedSha256: symInitBundle.sha256,
      expectedHeadCommit: baseWithSym,
    });
    writeFileSync(join(wtUtf8, 'src', 'bad-utf8.dat'), Buffer.from([0xff, 0xfe, 0xfd]));
    await expect(
      createIncrementalGitBundle({
        gitDir: exUtf8.gitDir,
        workTreeDir: exUtf8.workTreeDir,
        baseCommit: baseWithSym,
        outBundlePath: join(tmp, 'wip-bad-utf8.bundle'),
        autoCommitWorktree: true,
        scanSecretsBeforeCommit: true,
        integritySnapshot: exUtf8.integritySnapshot,
      }),
    ).rejects.toThrow(/WIP_BINARY_UNSCANNABLE/u);

    // Tamper with gitDir/config -> BOTH writeback & WIP creation fail closed!
    writeFileSync(join(gitDir, 'config'), '\n[core]\n\thooksPath = /tmp/evil\n', { flag: 'a' });
    await expect(
      createIncrementalGitBundle({
        gitDir: extracted.gitDir,
        workTreeDir: extracted.workTreeDir,
        baseCommit,
        outBundlePath: join(tmp, 'tampered.bundle'),
        autoCommitWorktree: true,
        integritySnapshot: extracted.integritySnapshot,
      }),
    ).rejects.toThrow(/WORKER_GIT_CONFIG_TAMPERED/u);
  });

  it('auto-releases OS kernel SQLite writeback lock immediately after real SIGKILL of holder child', async () => {
    const { repoDir, baseCommit } = initTestRepo();
    const lockDbPath = join(repoDir, '.git', 'tekon-writeback.lock.sqlite');

    // Spawn a real child holding BEGIN EXCLUSIVE on the repo lock SQLite file
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `
        const Database = require('better-sqlite3');
        const db = new Database(${JSON.stringify(lockDbPath)});
        db.exec('BEGIN EXCLUSIVE');
        process.stdout.write('LOCKED\\n');
        setInterval(() => {}, 10000);
        `,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = '';
      holder.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('LOCKED')) resolveReady();
      });
      holder.once('exit', (code) => rejectReady(new Error(`holder exited early: ${code}`)));
    });

    // Kill the holder with SIGKILL — OS kernel releases POSIX lock immediately!
    holder.kill('SIGKILL');
    await new Promise<void>((r) => holder.once('exit', () => r()));

    const valid = makeCloneAndBundle(repoDir, baseCommit, (c) => {
      writeFileSync(join(c, 'src', 'after-kill.ts'), 'export const recovered = true;\n', 'utf8');
      git(c, ['add', 'src/after-kill.ts']);
      git(c, ['commit', '-q', '-m', 'after sigkill']);
    });
    const landed = await verifyAndLandIncrementalBundle({
      repoPath: repoDir,
      bundlePath: valid.bundlePath,
      expectedSha256: valid.sha256,
      expectedBaseCommit: baseCommit,
      targetBranch: 'tekon/run_sigkill/n1',
    });
    expect(landed.newOid).toBe(valid.headCommit);
  });
});

describe('Worker routing pin-block, TTL CAS, auth, cancel, progress, WIP & descriptors', () => {
  it('enforces pin blocked, queue TTL without active_jobs underflow, old-worker capability negotiation, cancel, progress & dual-branch WIP', async () => {
    const fakeHome = makeTmpDir('tekon-loop-home-');
    const hubDb = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      const policy = summarizeWorkerPolicy(defaultWorkerLocalPolicy({ maxConcurrency: 2 }));

      // Enroll modern worker & legacy worker (no protocolFeatures)
      const enrNew = createWorkerEnrollment(hubDb, {
        label: 'Modern Worker',
        projectIds: ['proj_1'],
        trustZone: 'local-trusted',
        issuer: owner,
      });
      const modern = redeemWorkerEnrollment(hubDb, {
        code: enrNew.enrollmentCode,
        os: 'linux',
        arch: 'x64',
        hostname: 'modern-1',
        capabilities: makeWorkerCaps({ executors: ['mock', 'codex'] }),
        policySummary: policy,
        maxConcurrency: 2,
        userHome: fakeHome,
      });

      const enrOld = createWorkerEnrollment(hubDb, {
        label: 'Legacy Worker',
        projectIds: ['proj_1'],
        trustZone: 'local-trusted',
        issuer: owner,
      });
      const legacy = redeemWorkerEnrollment(hubDb, {
        code: enrOld.enrollmentCode,
        os: 'linux',
        arch: 'x64',
        hostname: 'legacy-1',
        capabilities: {
          executors: ['codex'],
          models: {},
          tools: ['git'],
          capabilities: ['git'],
          hasGui: false,
          computerUse: false,
          labels: ['linux'],
          protocolFeatures: ['execution_token_v1'],
        },
        policySummary: policy,
        maxConcurrency: 1,
        userHome: fakeHome,
      });

      // 1. Pin miss returns `blocked` without leaking worker details; non-pin still falls back to `external_handoff`
      const pinMiss = routeToWorker(hubDb, {
        projectId: 'proj_other',
        targetWorkerId: modern.worker.id,
      });
      expect(pinMiss.placement).toBe('blocked');
      expect(pinMiss.reason).not.toContain('Modern Worker');

      const dynamicMiss = routeToWorker(hubDb, {
        projectId: 'proj_other',
        requiresCapabilities: ['nonexistent-tool'],
      });
      expect(dynamicMiss.placement).toBe('external_handoff');

      // 2. Heartbeat unauthenticated driver excluded from routing
      heartbeatWorker(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        capabilities: makeWorkerCaps({
          executorAuth: { codex: 'unauthenticated', mock: 'authenticated' },
        }),
      });
      const unauthRoute = routeToWorker(hubDb, {
        projectId: 'proj_1',
        targetWorkerId: modern.worker.id,
        driver: 'codex',
      });
      expect(unauthRoute.placement).toBe('blocked');

      // Restore authenticated
      heartbeatWorker(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        capabilities: makeWorkerCaps({ executors: ['mock', 'codex'] }),
      });

      // 3. Old worker cannot claim writeback or progress job, but CAN claim legacy normal job!
      const wbJob = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_cap',
        nodeId: 'n_wb',
        jobKind: 'node_exec',
        driver: 'codex',
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: 'a'.repeat(40),
        crossBoundaryApproved: true,
        approvedWorkerId: legacy.worker.id,
        payload: { prompt: 'write code' },
        actor: owner,
      });
      expect(
        claimNextWorkerJob(hubDb, {
          workerId: legacy.worker.id,
          principalId: legacy.worker.principalId,
          userHome: fakeHome,
        }),
      ).toBeNull();

      const normalJob = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_cap',
        nodeId: 'n_plain',
        jobKind: 'node_exec',
        driver: 'codex',
        targetWorkerId: legacy.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: legacy.worker.id,
        payload: { prompt: 'plain read' },
        actor: owner,
      });
      const legacyClaimed = claimNextWorkerJob(hubDb, {
        workerId: legacy.worker.id,
        principalId: legacy.worker.principalId,
        userHome: fakeHome,
      });
      expect(legacyClaimed?.jobId).toBe(normalJob.id);
      cancelWorkerJob(hubDb, { jobId: normalJob.id, actor: owner });
      cancelWorkerJob(hubDb, { jobId: wbJob.id, actor: owner });

      // 4. Queue TTL expiry moves queued -> needs_worker_attention WITHOUT touching active_jobs!
      const nowMs = Date.now();
      const ttlJob = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_ttl',
        nodeId: 'n_ttl',
        jobKind: 'node_exec',
        targetWorkerId: 'wkr_offline_pin',
        queueTtlMs: 2_000,
        payload: { prompt: 'wait for pin' },
        actor: owner,
        nowMs,
      });
      const sweptTtl = sweepExpiredWorkerLeases(hubDb, nowMs + 5_000);
      expect(sweptTtl.expiredQueuedJobIds).toContain(ttlJob.id);
      const afterTtl = getWorkerJob(hubDb, ttlJob.id)!;
      expect(afterTtl.status).toBe('needs_worker_attention');
      expect(afterTtl.attentionReason).toBe('queue_ttl_expired');
      // Sweeping again is idempotent (no duplicate audit event)
      const sweptAgain = sweepExpiredWorkerLeases(hubDb, nowMs + 10_000);
      expect(sweptAgain.expiredQueuedJobIds).toHaveLength(0);

      // 5. Concurrent 2 writable jobs on modern worker -> cancelling 1 leaves active_jobs === 1
      const j1 = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_conc',
        nodeId: 'n1',
        jobKind: 'node_exec',
        requiresWrite: true,
        writebackSourceCommit: '1'.repeat(40),
        targetWorkerId: modern.worker.id,
        noProgressTimeoutMs: 5_000,
        crossBoundaryApproved: true,
        approvedWorkerId: modern.worker.id,
        payload: { prompt: 'j1' },
        actor: owner,
      });
      const j2 = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_conc',
        nodeId: 'n2',
        jobKind: 'node_exec',
        requiresWrite: true,
        writebackSourceCommit: '1'.repeat(40),
        targetWorkerId: modern.worker.id,
        noProgressTimeoutMs: 5_000,
        crossBoundaryApproved: true,
        approvedWorkerId: modern.worker.id,
        payload: { prompt: 'j2' },
        actor: owner,
      });
      const c1 = claimNextWorkerJob(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        userHome: fakeHome,
      })!;
      const c2 = claimNextWorkerJob(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        userHome: fakeHome,
      })!;
      startWorkerJobLease(hubDb, {
        jobId: c1.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c1.envelope.leaseId,
      });
      startWorkerJobLease(hubDb, {
        jobId: c2.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c2.envelope.leaseId,
      });

      // Record progress on c1 (redacts secrets + enforces final serialized <= 4096 bytes)
      const progRes = recordWorkerJobProgress(hubDb, {
        jobId: c1.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c1.envelope.leaseId,
        events: [
          {
            type: 'output/progress',
            payload: { tail: 'token=ghp_1234567890abcdef1234567890abcdef1234' },
          },
        ],
      });
      expect(progRes.accepted).toBe(1);
      const events = listWorkerJobProgress(hubDb, { jobId: c1.jobId });
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events[0]!.payload)).not.toContain('ghp_1234567890');

      // Quote-heavy payload exceeding 4096 bytes AFTER JSON escaping -> strictly bounded <= 4096 UTF-8 bytes!
      // Also verify oversized parseable timestamp string is strictly normalized to canonical ISO-8601!
      const hugeTs = `2026-01-01T00:00:00.000Z${' '.repeat(10_000)}`;
      recordWorkerJobProgress(hubDb, {
        jobId: c1.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c1.envelope.leaseId,
        events: [{ type: 'output/progress', ts: hugeTs, payload: { tail: '"'.repeat(2500) } }],
      });
      const eventsAfterBig = listWorkerJobProgress(hubDb, { jobId: c1.jobId });
      const bigEv = eventsAfterBig[eventsAfterBig.length - 1]!;
      expect(bigEv.payload.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(bigEv), 'utf8')).toBeLessThanOrEqual(4096);
      expect(bigEv.createdAt.length).toBeLessThanOrEqual(30);

      // Empty string writeScope is treated as corrupted (never silently relaxed to [])!
      expect(() => parseWriteScopeJsonStrict('')).toThrow(/WRITEBACK_SCOPE_CORRUPTED/u);
      expect(() => parseWriteScopeJsonStrict('   ')).toThrow(/WRITEBACK_SCOPE_CORRUPTED/u);

      // Fact 1 strictness: reject oldOid === newOid, reject wrong lease replay, and clear writeback_commit_state on resume after rollback!
      const jF1 = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_f1',
        nodeId: 'n_f1',
        jobKind: 'node_exec',
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: '1'.repeat(40),
        targetWorkerId: modern.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: modern.worker.id,
        payload: { prompt: 'f1 test' },
        actor: owner,
      });
      const cF1 = claimNextWorkerJob(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        userHome: fakeHome,
      });
      // modern worker already at 2 active jobs (c1, c2); test Fact 1 directly on c2!
      expect(cF1).toBeNull();
      cancelWorkerJob(hubDb, { jobId: jF1.id, actor: owner });
      expect(() =>
        markWorkerJobWritebackPending(hubDb, {
          jobId: c2.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: c2.envelope.leaseId,
          targetRef: 'refs/heads/tekon/run_conc/n2',
          oldOid: '2'.repeat(40),
          newOid: '2'.repeat(40),
          artifactSha256: 'a'.repeat(64),
        }),
      ).toThrow(/WRITEBACK_NOOP_NOT_PENDING/u);
      markWorkerJobWritebackPending(hubDb, {
        jobId: c2.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c2.envelope.leaseId,
        targetRef: 'refs/heads/tekon/run_conc/n2',
        oldOid: '0'.repeat(40),
        newOid: '2'.repeat(40),
        artifactSha256: 'a'.repeat(64),
      });
      // Concurrent duplicate Fact 1 with IDENTICAL intent MUST throw WORKER_JOB_COMMIT_PENDING (exclusive ownership)!
      expect(() =>
        markWorkerJobWritebackPending(hubDb, {
          jobId: c2.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: c2.envelope.leaseId,
          targetRef: 'refs/heads/tekon/run_conc/n2',
          oldOid: '0'.repeat(40),
          newOid: '2'.repeat(40),
          artifactSha256: 'a'.repeat(64),
        }),
      ).toThrow(/WORKER_JOB_COMMIT_PENDING/u);
      // Wrong leaseId MUST NOT succeed on replay!
      expect(() =>
        markWorkerJobWritebackPending(hubDb, {
          jobId: c2.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: 'lease_wrong_replay',
          targetRef: 'refs/heads/tekon/run_conc/n2',
          oldOid: '0'.repeat(40),
          newOid: '2'.repeat(40),
          artifactSha256: 'a'.repeat(64),
        }),
      ).toThrow(/WORKER_LEASE_LOST/u);
      // Roll back c2 -> resume -> attempt 2 clears writeback_commit_state so Fact 1 works cleanly again!
      markWorkerJobWritebackRolledBack(hubDb, {
        jobId: c2.jobId,
        expectedAttempt: 1,
        targetStatus: 'interrupted',
        errorMessage: 'simulated rollback',
      });
      const c2Job = getWorkerJob(hubDb, c2.jobId)!;
      const c2ReassignResId = `wreassign:${c2.jobId}:a2:test`;
      createWorkerReassignIntent(hubDb, {
        reservationId: c2ReassignResId,
        projectId: c2Job.projectId,
        runId: c2Job.runId,
        jobId: c2.jobId,
        expectedAttempt: 1,
        nextAttempt: 2,
      });
      markWorkerReassignIntentReservationState(hubDb, c2ReassignResId, 1);
      markWorkerReassignIntentReservationState(hubDb, c2ReassignResId, 2);
      // Verify physical/operator exit is required before reassignment (MF-03)
      expect(() =>
        resumeInterruptedWorkerJob(hubDb, {
          jobId: c2.jobId,
          actor: owner,
          reservationId: c2ReassignResId,
        }),
      ).toThrow(/WORKER_PROCESS_EXIT_UNVERIFIED/u);
      hubDb
        .prepare('update hub_worker_job_attempts set operator_exit_acked_at = ? where job_id = ? and attempt = 1')
        .run(new Date().toISOString(), c2.jobId);
      const resumedC2 = resumeInterruptedWorkerJob(hubDb, {
        jobId: c2.jobId,
        actor: owner,
        reservationId: c2ReassignResId,
      });
      expect(resumedC2.attempt).toBe(2);
      expect(resumedC2.writebackCommitState).toBeNull();
      // Re-claim & start c2 on attempt 2 so remaining test steps stay green!
      hubDb
        .prepare('update hub_worker_jobs set cross_boundary_approved = 1, approved_worker_id = ?, approved_attempt = 2 where id = ?')
        .run(modern.worker.id, c2.jobId);
      const c2Reclaimed = claimNextWorkerJob(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        userHome: fakeHome,
      })!;
      expect(c2Reclaimed.jobId).toBe(c2.jobId);
      startWorkerJobLease(hubDb, {
        jobId: c2Reclaimed.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c2Reclaimed.envelope.leaseId,
      });
      c2.envelope.leaseId = c2Reclaimed.envelope.leaseId;

      // Cancel c1 -> active_jobs drops from 2 to 1; progress on cancelled job throws WORKER_JOB_CANCELLED!
      cancelWorkerJob(hubDb, { jobId: c1.jobId, actor: owner });
      const activeCount = (
        hubDb
          .prepare('select active_jobs from hub_workers where id = ?')
          .get(modern.worker.id) as { active_jobs: number }
      ).active_jobs;
      expect(activeCount).toBe(1);
      expect(() =>
        recordWorkerJobProgress(hubDb, {
          jobId: c1.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: c1.envelope.leaseId,
          events: [{ type: 'output/progress', payload: { tail: 'late' } }],
        }),
      ).toThrow(/WORKER_JOB_CANCELLED/u);

      // 6. Dual-branch WIP upload: Branch B (cancelled within 15min window) succeeds; duplicate & expired & mismatched base rejected!
      const wipStored = storeWorkerArtifactBytes({
        userHome: fakeHome,
        jobId: c1.jobId,
        filename: 'wip.bundle',
        content: Buffer.from('fake-wip-bytes'),
      });
      // Wrong baseCommit rejected
      expect(() =>
        recordWorkerWipArtifact(hubDb, {
          jobId: c1.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: c1.envelope.leaseId,
          filename: wipStored.filename,
          sha256: wipStored.sha256,
          sizeBytes: wipStored.sizeBytes,
          storagePath: wipStored.storagePath,
          baseCommit: '9'.repeat(40),
          headCommit: '2'.repeat(40),
        }),
      ).toThrow(/WRITEBACK_BASE_MISMATCH/u);

      const wipRec = recordWorkerWipArtifact(hubDb, {
        jobId: c1.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c1.envelope.leaseId,
        filename: wipStored.filename,
        sha256: wipStored.sha256,
        sizeBytes: wipStored.sizeBytes,
        storagePath: wipStored.storagePath,
        baseCommit: '1'.repeat(40),
        headCommit: '2'.repeat(40),
      });
      expect(wipRec.wip).toBe(true);
      expect(getLatestWorkerWipArtifact(hubDb, c1.jobId)?.id).toBe(wipRec.id);

      // Duplicate Branch B WIP upload on same cancelled attempt -> rejected!
      expect(() =>
        recordWorkerWipArtifact(hubDb, {
          jobId: c1.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: c1.envelope.leaseId,
          filename: wipStored.filename,
          sha256: wipStored.sha256,
          sizeBytes: wipStored.sizeBytes,
          storagePath: wipStored.storagePath,
          baseCommit: '1'.repeat(40),
          headCommit: '2'.repeat(40),
        }),
      ).toThrow(/WORKER_WIP_DUPLICATE/u);

      // Expired Branch B WIP window (>15min after cancel) -> rejected!
      const jExp = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_wip_exp',
        nodeId: 'n_exp',
        jobKind: 'node_exec',
        requiresWrite: true,
        writebackSourceCommit: '1'.repeat(40),
        targetWorkerId: modern.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: modern.worker.id,
        payload: { prompt: 'wip exp' },
        actor: owner,
      });
      const cExp = claimNextWorkerJob(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        userHome: fakeHome,
      })!;
      cancelWorkerJob(hubDb, { jobId: cExp.jobId, actor: owner });
      hubDb
        .prepare('update hub_worker_jobs set wip_upload_deadline_at = ? where id = ?')
        .run(new Date(Date.now() - 60_000).toISOString(), cExp.jobId);
      expect(() =>
        recordWorkerWipArtifact(hubDb, {
          jobId: cExp.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: cExp.envelope.leaseId,
          filename: wipStored.filename,
          sha256: wipStored.sha256,
          sizeBytes: wipStored.sizeBytes,
          storagePath: wipStored.storagePath,
          baseCommit: '1'.repeat(40),
          headCommit: '2'.repeat(40),
        }),
      ).toThrow(/WORKER_WIP_WINDOW_EXPIRED/u);

      // Writable job WITHOUT frozen writebackSourceCommit MUST reject self-reported WIP baseCommit!
      const jNoBase = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_wip_nobase',
        nodeId: 'n_nb',
        jobKind: 'node_exec',
        requiresWrite: true,
        targetWorkerId: modern.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: modern.worker.id,
        payload: { prompt: 'no frozen base' },
        actor: owner,
      });
      const cNoBase = claimNextWorkerJob(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        userHome: fakeHome,
      })!;
      expect(() =>
        recordWorkerWipArtifact(hubDb, {
          jobId: cNoBase.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: cNoBase.envelope.leaseId,
          filename: wipStored.filename,
          sha256: wipStored.sha256,
          sizeBytes: wipStored.sizeBytes,
          storagePath: wipStored.storagePath,
          baseCommit: '1'.repeat(40),
          headCommit: '2'.repeat(40),
        }),
      ).toThrow(/WRITEBACK_BASE_MISSING/u);
      cancelWorkerJob(hubDb, { jobId: cNoBase.jobId, actor: owner });

      // Read-only job WIP upload -> rejected with WRITEBACK_READONLY_FORBIDDEN!
      const jRo = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        runId: 'run_wip_ro',
        nodeId: 'n_ro',
        jobKind: 'node_exec',
        requiresWrite: false,
        targetWorkerId: modern.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: modern.worker.id,
        payload: { prompt: 'ro' },
        actor: owner,
      });
      const cRo = claimNextWorkerJob(hubDb, {
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        userHome: fakeHome,
      })!;
      expect(() =>
        recordWorkerWipArtifact(hubDb, {
          jobId: cRo.jobId,
          workerId: modern.worker.id,
          principalId: modern.worker.principalId,
          leaseId: cRo.envelope.leaseId,
          filename: wipStored.filename,
          sha256: wipStored.sha256,
          sizeBytes: wipStored.sizeBytes,
          storagePath: wipStored.storagePath,
          baseCommit: '1'.repeat(40),
          headCommit: '2'.repeat(40),
        }),
      ).toThrow(/WRITEBACK_READONLY_FORBIDDEN/u);
      cancelWorkerJob(hubDb, { jobId: cRo.jobId, actor: owner });

      // Branch A (running c2 with active lease) succeeds!
      const wipStored2 = storeWorkerArtifactBytes({
        userHome: fakeHome,
        jobId: c2.jobId,
        filename: 'wip2.bundle',
        content: Buffer.from('running-wip-bytes'),
      });
      const wipRec2 = recordWorkerWipArtifact(hubDb, {
        jobId: c2.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c2.envelope.leaseId,
        filename: wipStored2.filename,
        sha256: wipStored2.sha256,
        sizeBytes: wipStored2.sizeBytes,
        storagePath: wipStored2.storagePath,
        baseCommit: '1'.repeat(40),
        headCommit: '3'.repeat(40),
      });
      expect(wipRec2.wip).toBe(true);

      // 7. Inline document descriptor verification & tamper detection
      const c2Live = getWorkerJob(hubDb, c2.jobId);
      const done2 = completeWorkerJob(hubDb, {
        jobId: c2.jobId,
        workerId: modern.worker.id,
        principalId: modern.worker.principalId,
        leaseId: c2.envelope.leaseId,
        executionToken: c2Live?.activeExecutionToken,
        status: 'completed',
        result: { summary: 'done', documentContent: '# Report\nAll clean.' },
      });
      const verifiedDoc = readVerifiedInlineDocument(done2);
      expect(verifiedDoc?.content).toBe('# Report\nAll clean.');
      expect(verifiedDoc?.descriptor.kind).toBe('inline');

      // Tamper stored documentContent -> readVerifiedInlineDocument throws ARTIFACT_INTEGRITY_FAILED!
      const tampered = {
        ...done2,
        result: { ...(done2.result ?? {}), documentContent: '# Report\nTAMPERED!' },
      };
      expect(() => readVerifiedInlineDocument(tampered)).toThrow(/ARTIFACT_INTEGRITY_FAILED/u);

      // Legacy record without inlineDescriptor synthesizes descriptor cleanly
      const legacyResult = { ...(done2.result ?? {}) };
      delete legacyResult.inlineDescriptor;
      const synth = readVerifiedInlineDocument({ id: done2.id, result: legacyResult });
      expect(synth?.descriptor.sha256).toBe(verifiedDoc?.descriptor.sha256);

      // 8. Run cancel cascade & idempotent Hub migration re-run
      const j3 = enqueueWorkerJob(hubDb, {
        projectId: 'proj_1',
        workspaceDbId: 'ws_cascade_test',
        runId: 'run_cascade',
        nodeId: 'n1',
        jobKind: 'node_exec',
        payload: { prompt: 'to cancel' },
        actor: owner,
      });
      const cascade = cancelWorkerJobsForRun(hubDb, {
        projectId: 'proj_1',
        runId: 'run_cascade',
        workspaceDbId: 'ws_cascade_test',
        actor: owner,
      });
      expect(cascade.cancelledJobIds).toContain(j3.id);
      expect(() => migrateHubDatabase(hubDb)).not.toThrow();
    } finally {
      hubDb.close();
    }
  });

  it('preserves runtime unauthenticated lock across weak-evidence probe refresh and recovers on strong evidence', async () => {
    const policy = defaultWorkerLocalPolicy({ allowedExecutors: ['codex', 'mock'] });
    const runtimeUnauth = new Set<string>(['codex']);
    const capsWeak = await probeLocalWorkerCapabilitiesAsync(policy, {
      skipSystemProbe: false,
      probeRunner: () => 'v1.0.0',
      runtimeUnauthenticated: runtimeUnauth,
      probeProviderFn: async (): Promise<ProviderProbe> => ({
        provider: 'codex',
        command: 'codex',
        installed: true,
        auth: 'stored-login',
        version: '1.0.0',
      }),
    });
    // Weak stored-login evidence MUST NOT override runtime-confirmed unauthenticated lock!
    expect(capsWeak.executorAuth?.codex).toBe('unauthenticated');
    expect(capsWeak.executorAuth?.mock).toBe('authenticated');

    // Strong authenticated evidence (e.g. api-key) recovers codex auth cleanly!
    const capsStrong = await probeLocalWorkerCapabilitiesAsync(policy, {
      skipSystemProbe: false,
      probeRunner: () => 'v1.0.0',
      runtimeUnauthenticated: runtimeUnauth,
      probeProviderFn: async (): Promise<ProviderProbe> => ({
        provider: 'codex',
        command: 'codex',
        installed: true,
        auth: 'api-key',
        version: '1.0.0',
      }),
    });
    expect(capsStrong.executorAuth?.codex).toBe('authenticated');
  });

  it('enforces project-side writeback lock, atomic Fact 3 commit, orphan sweep, and EvidenceStore integrity', async () => {
    const repoDir = makeTmpDir('tekon-proj-wb-');
    mkdirSync(join(repoDir, '.tekon'), { recursive: true });
    const db = openTekonDatabase({ filename: join(repoDir, '.tekon', 'tekon.sqlite') });
    try {
      migrateDatabase(db);
      // Idempotent re-migration
      expect(() => migrateDatabase(db)).not.toThrow();

      const now = new Date().toISOString();
      db.prepare(
        `insert into demands (id, title, body, created_at) values ('dem_1', 'test', 'test', ?)`,
      ).run(now);
      db.prepare(
        `insert into projects (id, name, repo_path, created_at) values ('prj_1', 'test', ?, ?)`,
      ).run(repoDir, now);
      db.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
         values ('run_lock_1', 'prj_1', 'dem_1', 'paused', 'workflow', ?, ?)`,
      ).run(now, now);
      db.prepare(
        `insert into nodes (id, run_id, role, workspace, status, inputs, outputs, gates, dependencies, node_order, attempt_generation, created_at, updated_at)
         values ('n1', 'run_lock_1', 'coder', 'worktree', 'paused', '[]', '[]', '[]', '[]', 0, 1, ?, ?)`,
      ).run(now, now);
      db.prepare(
        `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, started_at)
         values ('att_1', 'run_lock_1', 'n1', 'external', 'coder', 1, 'awaiting_external', 'external', ?)`,
      ).run(now);

      const writeQueue = createWriteQueue({ isClosed: () => db.isClosed() });
      const handoff = createExternalHandoffManager({ db, writeQueue, repoPath: repoDir });
      const offered = await handoff.createOffer({
        runId: 'run_lock_1',
        nodeId: 'n1',
        attemptId: 'att_1',
        nodeName: 'Remote Build',
        prompt: 'build it',
        contextManifest: {},
        requiredCapabilities: ['git'],
      });

      // Stale attempt_generation is rejected before locking!
      expect(() =>
        acquireRemoteWritebackLock(db, {
          runId: 'run_lock_1',
          nodeId: 'n1',
          attemptGeneration: 2,
          jobId: 'wjob_stale',
          handoffRequestId: offered.task.requestId,
          handoffToken: offered.handoffToken,
        }),
      ).toThrow(/WRITEBACK_STALE_GENERATION/u);

      // Acquire project writeback lock -> blocks cancelActiveOffers and competing lock!
      const lock = acquireRemoteWritebackLock(db, {
        runId: 'run_lock_1',
        nodeId: 'n1',
        attemptGeneration: 1,
        jobId: 'wjob_1',
        handoffRequestId: offered.task.requestId,
        handoffToken: offered.handoffToken,
      });
      expect(lock.locked).toBe(true);
      expect(() =>
        acquireRemoteWritebackLock(db, {
          runId: 'run_lock_1',
          nodeId: 'n1',
          attemptGeneration: 1,
          jobId: 'wjob_other',
        }),
      ).toThrow(/WRITEBACK_LOCK_CONFLICT/u);

      // cancelActiveOffers skips locked external_tasks!
      const cancelled = await handoff.cancelActiveOffers('run_lock_1');
      expect(cancelled).toBe(0);

      // Pre-validation rejects secret BEFORE Fact 1!
      expect(() =>
        prevalidateHandoffSubmission({
          summary: 'ok',
          documentContent: 'secret=ghp_1234567890abcdef1234567890abcdef1234',
        }),
      ).toThrow(/HANDOFF_SECRET_DETECTED/u);

      // Normal submitHandoff CANNOT bypass active remote writeback lock!
      await expect(
        handoff.submitHandoff('run_lock_1', {
          requestId: offered.task.requestId,
          handoffToken: offered.handoffToken,
          summary: 'normal submit racing locked remote task',
        }),
      ).rejects.toThrow(/WRITEBACK_COMMIT_PENDING/u);

      // Simulate Fact 3 crash AFTER status='submitted' AND AFTER expires_at passed:
      // recovery via submitHandoff with matching idempotencyKey + writebackCommit completes atomically & releases BOTH locks!
      const baseSha = 'a'.repeat(40);
      const headSha = 'b'.repeat(40);
      db.prepare(
        `update external_tasks
         set status = 'submitted',
             idempotency_key = 'wjob:wjob_1:attempt:1',
             summary = 'Remote node recovered from submitted crash',
             result_json = ?,
             expires_at = '2020-01-01T00:00:00.000Z'
         where request_id = ?`,
      ).run(
        JSON.stringify({
          __verifiedArtifactId: `artifact_ext_${offered.task.id}`,
          __verifiedHasDocumentContent: true,
          __verifiedDocumentContent: '# Done',
          __verifiedWritebackJobId: 'wjob_1',
        }),
        offered.task.requestId,
      );
      const submittedRecovered = await handoff.submitHandoff('run_lock_1', {
        requestId: offered.task.requestId,
        handoffToken: offered.handoffToken,
        idempotencyKey: 'wjob:wjob_1:attempt:1',
        summary: 'Remote node recovered from submitted crash',
        documentContent: '# Done',
        executorIdentity: 'worker:wkr_1',
        writebackCommit: {
          jobId: 'wjob_1',
          branchName: 'tekon/run_lock_1/n1',
          baseCommitSha: baseSha,
          headCommitSha: headSha,
          attemptGeneration: 1,
        },
      });
      expect(submittedRecovered.task.status).toBe('completed');

      // Replaying completed handoff with SAME SHA but DIFFERENT jobId MUST STILL throw HANDOFF_IDEMPOTENCY_CONFLICT!
      await expect(
        handoff.submitHandoff('run_lock_1', {
          requestId: offered.task.requestId,
          handoffToken: offered.handoffToken,
          idempotencyKey: 'wjob:wjob_1:attempt:1',
          summary: 'Replay with same SHA but wrong jobId',
          writebackCommit: {
            jobId: 'wjob_wrong',
            branchName: 'tekon/run_lock_1/n1',
            baseCommitSha: baseSha,
            headCommitSha: headSha,
            attemptGeneration: 1,
          },
        }),
      ).rejects.toThrow(/HANDOFF_IDEMPOTENCY_CONFLICT/u);

      const nodeRow = db
        .prepare(
          'select branch_name, commit_sha, remote_base_sha, pending_writeback_job_id from nodes where id = ?',
        )
        .get('n1') as Record<string, unknown>;
      expect(nodeRow.branch_name).toBe('tekon/run_lock_1/n1');
      expect(nodeRow.commit_sha).toBe(headSha);
      expect(nodeRow.remote_base_sha).toBe(baseSha);
      expect(nodeRow.pending_writeback_job_id).toBeNull();

      // Orphaned lock sweeper releases stale locks whose Hub job is inactive
      db.prepare(`update nodes set pending_writeback_job_id = 'wjob_dead' where id = 'n1'`).run();
      const swept = sweepOrphanedProjectWritebackLocks(db, (jid) => jid === 'wjob_still_active');
      expect(swept.releasedNodeLocks).toBe(1);

      // EvidenceStore descriptor + tamper detection
      const ev = await handoff.evidenceStore.storeFromBuffer({
        runId: 'run_lock_1',
        nodeId: 'n1',
        kind: 'log',
        title: 'build.log',
        filename: 'build.log',
        mimeType: 'text/plain',
        buffer: Buffer.from('ok build\n'),
      });
      expect(ev.descriptor.kind).toBe('evidence');
      expect(handoff.evidenceStore.readEvidenceBuffer('run_lock_1', ev.id).buffer.toString('utf8')).toBe('ok build\n');
      writeFileSync(join(repoDir, ev.filePath), 'TAMPERED\n', 'utf8');
      expect(() => handoff.evidenceStore.readEvidenceBuffer('run_lock_1', ev.id)).toThrow(/ARTIFACT_INTEGRITY_FAILED/u);
      // Storing identical content onto a tampered disk collision MUST also fail closed!
      await expect(
        handoff.evidenceStore.storeFromBuffer({
          runId: 'run_lock_1',
          nodeId: 'n1',
          kind: 'log',
          title: 'build.log',
          filename: 'build.log',
          mimeType: 'text/plain',
          buffer: Buffer.from('ok build\n'),
        }),
      ).rejects.toThrow(/ARTIFACT_INTEGRITY_FAILED/u);
    } finally {
      db.close();
    }
  });

  it('enforces fingerprint integrity, bidirectional submitted lock, multiline PEM redactor, strict dir ownership, atomic inline expiry, durable outbox & zero-pollution pack cleanup', async () => {
    const fakeHome = makeTmpDir('tekon-r4-home-');
    const { repoDir } = initTestRepo();
    const hubDb = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      const proj = addHubProject(hubDb, { repoPath: repoDir, name: 'R4 Proj' });

      // 1. R4-01: Ordinary refreshHubProjectStatus MUST NEVER backfill a null git_fingerprint!
      hubDb.prepare('update hub_projects set git_fingerprint = null where id = ?').run(proj.id);
      const refreshed = refreshHubProjectStatus(hubDb, proj.id);
      expect(refreshed.gitFingerprint).toBeNull();
      expect(refreshed.status).toBe('repo_mismatch');
      expect(() => assertRegisteredProjectRepoIdentity(hubDb, proj.id)).toThrow(
        /PROJECT_FINGERPRINT_MISSING/u,
      );
      // Restore fingerprint for remaining checks
      const realProj = addHubProject(hubDb, { repoPath: initTestRepo().repoDir, name: 'R4 Proj 2' });
      expect(realProj.gitFingerprint).toBeTruthy();

      // 2. R4-04: sanitizeWorkerCompletionResult strips untrusted extra secret fields & attaches post-redaction inlineDescriptor
      const cleanRes = sanitizeWorkerCompletionResult({
        summary: 'done ok',
        documentContent: '# Report\nClean content',
        extraSecretLeak: 'ghp_1234567890abcdef1234567890abcdef1234',
        arbitraryBlob: { nested: 'should-not-persist' },
      });
      expect(cleanRes).not.toBeNull();
      expect(cleanRes!.extraSecretLeak).toBeUndefined();
      expect(cleanRes!.arbitraryBlob).toBeUndefined();
      expect((cleanRes!.inlineDescriptor as { kind: string }).kind).toBe('inline');

      // 3. R4-12: Multiline PEM private key streaming redactor suppresses ALL intermediate key body lines!
      const emittedLines: string[] = [];
      const redactor = createStreamingLineRedactor((line) => emittedLines.push(line));
      redactor.push('normal start line\n');
      redactor.push('-----BEGIN RSA PRIVATE KEY-----\n');
      redactor.push('MIIEowIBAAKCAQEAsecretMiddleBodyLine11111\n');
      redactor.push('MIIEowIBAAKCAQEAsecretMiddleBodyLine22222\n');
      redactor.push('-----END RSA PRIVATE KEY-----\n');
      redactor.push('normal end line\n');
      redactor.flush();
      expect(emittedLines.join('\n')).not.toContain('secretMiddleBodyLine');
      expect(emittedLines).toContain('[REDACTED:PRIVATE_KEY]');
      expect(emittedLines).toContain('normal start line');
      expect(emittedLines).toContain('normal end line');

      // 4. R4-11: cleanupWorkerLocalDirs refuses mismatched metadata and cleans valid suffix dirs!
      const failedRoot = join(fakeHome, '.tekon', 'worker', 'failed');
      const workRoot = join(fakeHome, '.tekon', 'worker', 'work');
      mkdirSync(join(failedRoot, 'wjob_a-a1'), { recursive: true });
      writeFileSync(
        join(failedRoot, 'wjob_a-a1', 'retained.json'),
        JSON.stringify({ jobId: 'wjob_DIFFERENT', attempt: 1, expiresAt: '2020-01-01T00:00:00.000Z' }),
      );
      mkdirSync(join(failedRoot, 'wjob_b-a2-abcdef'), { recursive: true });
      writeFileSync(
        join(failedRoot, 'wjob_b-a2-abcdef', 'retained.json'),
        JSON.stringify({ jobId: 'wjob_b', attempt: 2, expiresAt: '2020-01-01T00:00:00.000Z' }),
      );
      mkdirSync(join(workRoot, 'tekon-wexec-wjob_x-a1-12345678'), { recursive: true });
      writeFileSync(
        join(workRoot, 'tekon-wexec-wjob_x-a1-12345678', '.tekon-owner.json'),
        JSON.stringify({ pid: 99999999, jobId: 'wjob_WRONG', attempt: 1 }),
      );
      const cleaned = cleanupWorkerLocalDirs({ userHome: fakeHome, nowMs: Date.now() });
      expect(cleaned.removedFailed).toEqual(['wjob_b-a2-abcdef']);
      expect(existsSync(join(failedRoot, 'wjob_a-a1'))).toBe(true);
      expect(cleaned.removedOrphanWork).toEqual([]);
      expect(existsSync(join(workRoot, 'tekon-wexec-wjob_x-a1-12345678'))).toBe(true);

      // 5. R4-03: Bidirectional exclusion between normal `submitted` handoff & acquireRemoteWritebackLock + idempotent recovery!
      const lockRepo = initTestRepo().repoDir;
      mkdirSync(join(lockRepo, '.tekon'), { recursive: true });
      const pDb = openTekonDatabase({ filename: join(lockRepo, '.tekon', 'tekon.sqlite') });
      try {
        migrateDatabase(pDb);
        const now = new Date().toISOString();
        pDb.prepare(`insert into demands (id, title, body, created_at) values ('d_r4', 't', 'b', ?)`).run(now);
        pDb.prepare(`insert into projects (id, name, repo_path, created_at) values ('p_r4', 'p', ?, ?)`).run(lockRepo, now);
        pDb.prepare(`insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at) values ('run_r4', 'p_r4', 'd_r4', 'running', 'workflow', ?, ?)`).run(now, now);
        pDb.prepare(`insert into phases (id, run_id, name, status, phase_order, created_at, updated_at) values ('ph_r4', 'run_r4', 'P1', 'running', 0, ?, ?)`).run(now, now);
        pDb.prepare(`insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at) values ('n_r4', 'run_r4', 'ph_r4', 'coder', 'running', 'worktree', 1, 0, '[]', '[]', '[]', '[]', ?, ?)`).run(now, now);
        const wq = createWriteQueue({ isClosed: () => pDb.isClosed() });
        const ho = createExternalHandoffManager({ db: pDb, writeQueue: wq, repoPath: lockRepo });
        const offered = await ho.createOffer({
          runId: 'run_r4',
          nodeId: 'n_r4',
          nodeName: 'N1',
          attemptId: 'att_r4',
          requiredCapabilities: [],
          prompt: 'do it',
          contextManifest: {},
          ttlMs: 60_000,
        });
        // Put handoff in `submitted` with matching persisted summary & idempotencyKey
        pDb
          .prepare(
            `update external_tasks
             set status = 'submitted', idempotency_key = 'idemp_norm_1', summary = 'recovered normal handoff'
             where request_id = ?`,
          )
          .run(offered.task.requestId);
        // Node writeback lock MUST be blocked by active normal `submitted` handoff!
        expect(() =>
          acquireRemoteWritebackLock(pDb, {
            runId: 'run_r4',
            nodeId: 'n_r4',
            attemptGeneration: 1,
            jobId: 'wjob_competing',
          }),
        ).toThrow(/WRITEBACK_LOCK_CONFLICT/u);
        // Retrying normal submitHandoff with SAME idempotencyKey recovers `submitted -> completed`!
        const recovered = await ho.submitHandoff('run_r4', {
          requestId: offered.task.requestId,
          handoffToken: offered.handoffToken,
          idempotencyKey: 'idemp_norm_1',
          summary: 'recovered normal handoff',
        });
        expect(recovered.task.status).toBe('completed');
      } finally {
        pDb.close();
      }

      // 6. Zero-pollution exact-pack quarantine cleanup on next OS lock entry after simulated crash with ref === oldOid!
      const qRepo = initTestRepo().repoDir;
      const qPackDir = join(qRepo, '.git', 'objects', 'pack');
      mkdirSync(qPackDir, { recursive: true });
      // Repack existing repo into a real pack (must be kept!)
      git(qRepo, ['repack', '-q', '-a', '-d']);
      const existingPacks = readdirSync(qPackDir).filter((n) => n.endsWith('.pack'));
      expect(existingPacks.length).toBeGreaterThan(0);
      const keepPack = existingPacks[0]!;
      // Create a second genuine isolated pack for a staged commit that never moved the ref
      const qClone = makeTmpDir('tekon-q-clone-');
      git(qClone, ['clone', '-q', qRepo, '.']);
      writeFileSync(join(qClone, 'src', 'staged.ts'), 'export const staged = 1;\n', 'utf8');
      git(qClone, ['add', 'src/staged.ts']);
      git(qClone, ['commit', '-q', '-m', 'staged']);
      const qBase = git(qRepo, ['rev-parse', 'HEAD']);
      const qTip = git(qClone, ['rev-parse', 'HEAD']);
      const qBundle = join(makeTmpDir('tekon-q-b-'), 'q.bundle');
      git(qClone, ['bundle', 'create', '-q', qBundle, `${qBase}..HEAD`]);
      const qIso = await verifyIncrementalBundleInIsolation({
        repoPath: qRepo,
        bundlePath: qBundle,
        expectedSha256: createHash('sha256').update(readFileSync(qBundle)).digest('hex'),
        expectedBaseCommit: qBase,
      });
      const isoPacks = readdirSync(join(qIso.isoObjectsDir, 'pack')).filter((n) =>
        /^pack-[0-9a-f]{40}\.(?:pack|idx)$/u.test(n),
      );
      expect(isoPacks.length).toBeGreaterThanOrEqual(2);
      for (const p of isoPacks) {
        writeFileSync(join(qPackDir, p), readFileSync(join(qIso.isoObjectsDir, 'pack', p)));
      }
      qIso.cleanup();
      // First verify legacy `installedPacks` marker is conservatively REJECTED without deleting any pack!
      writeFileSync(
        join(qRepo, '.git', 'tekon-wb-staging.json'),
        JSON.stringify({
          targetRef: 'refs/heads/tekon/run_q/n1',
          oldOid: '0'.repeat(40),
          tipOid: qTip,
          installedPacks: isoPacks,
        }),
      );
      await expect(withRepoWritebackLock(qRepo, async () => {})).rejects.toThrow(
        /WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u,
      );
      for (const p of isoPacks) {
        expect(existsSync(join(qPackDir, p))).toBe(true);
      }

      // Now write a proven `phase: 'installed'` marker with complete `confirmedPacks` -> cleans ONLY exact unreferenced pack!
      writeFileSync(
        join(qRepo, '.git', 'tekon-wb-staging.json'),
        JSON.stringify({
          phase: 'installed',
          targetRef: 'refs/heads/tekon/run_q/n1',
          oldOid: '0'.repeat(40),
          tipOid: qTip,
          confirmedPacks: isoPacks,
        }),
      );
      await withRepoWritebackLock(qRepo, async () => {
        // Lock entry automatically cleans ONLY exact proven installed packs when ref === oldOid
      });
      expect(existsSync(join(qPackDir, keepPack))).toBe(true);
      for (const p of isoPacks) {
        expect(existsSync(join(qPackDir, p))).toBe(false);
      }

      // 7. R4-06 + R4-13 + R4-14 + R4-15: Atomic inline expiry rollback on trigger failure,
      //    undispatched job does NOT enqueue outbox, dispatched job DOES enqueue durable outbox & flushes!
      const enr = createWorkerEnrollment(hubDb, {
        label: 'R4 Worker',
        projectIds: [realProj.id],
        trustZone: 'local-trusted',
        issuer: owner,
      });
      const w = redeemWorkerEnrollment(hubDb, {
        code: enr.enrollmentCode,
        os: 'linux',
        arch: 'x64',
        hostname: 'r4-host',
        capabilities: makeWorkerCaps({ executors: ['mock', 'codex'] }),
        policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy({ maxConcurrency: 2 })),
        maxConcurrency: 2,
        userHome: fakeHome,
      });
      const jInline = enqueueWorkerJob(hubDb, {
        projectId: realProj.id,
        runId: 'run_inline',
        nodeId: 'n1',
        jobKind: 'node_exec',
        driver: 'codex',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'inline expiry test' },
        actor: owner,
      });
      const cl = claimNextWorkerJob(hubDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: fakeHome,
      })!;
      startWorkerJobLease(hubDb, {
        jobId: jInline.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: cl.envelope.leaseId,
      });
      // Inject SQLite trigger fault on hub_workers.active_jobs update
      hubDb.exec(`
        create trigger fail_active_jobs_dec before update of active_jobs on hub_workers
        begin select raise(abort, 'SIMULATED_SLOT_FAULT'); end;
      `);
      expect(() =>
        assertWorkerJobRunningLease(hubDb, {
          jobId: jInline.id,
          workerId: w.worker.id,
          principalId: w.worker.principalId,
          leaseId: cl.envelope.leaseId,
          nowMs: Date.now() + 120_000,
        }),
      ).toThrow(/SIMULATED_SLOT_FAULT/u);
      // Status MUST have rolled back to 'running' alongside active_jobs === 1!
      expect(getWorkerJob(hubDb, jInline.id)!.status).toBe('running');
      hubDb.exec('drop trigger fail_active_jobs_dec');

      // Now let inline expiry succeed -> durable outbox row MUST be persisted inside Hub DB!
      expect(() =>
        assertWorkerJobRunningLease(hubDb, {
          jobId: jInline.id,
          workerId: w.worker.id,
          principalId: w.worker.principalId,
          leaseId: cl.envelope.leaseId,
          nowMs: Date.now() + 120_000,
        }),
      ).toThrow(/WORKER_LEASE_LOST/u);
      const outboxRow = hubDb
        .prepare('select * from hub_worker_budget_outbox where job_id = ?')
        .get(jInline.id) as { idempotency_key: string; settled_at: string | null } | undefined;
      expect(outboxRow).toBeDefined();
      expect(outboxRow!.settled_at).toBeNull(); // Project DB not initialized yet -> durably retained for retry!

      // Undispatched job (dispatch_admitted = 0) expiring MUST enqueue `release_reservation` (0 attempt units, never counts as call!)
      const jUndisp = enqueueWorkerJob(hubDb, {
        projectId: realProj.id,
        runId: 'run_undisp',
        nodeId: 'n1',
        jobKind: 'node_exec',
        driver: 'codex',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'undispatched' },
        actor: owner,
      });
      claimNextWorkerJob(hubDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: fakeHome,
      });
      // Mark reservation confirmed (`2`) before lease expires without dispatch_admitted -> MUST enqueue release_reservation!
      hubDb
        .prepare('update hub_worker_jobs set budget_reservation_attempted = 2 where id = ?')
        .run(jUndisp.id);
      // Do NOT call markWorkerJobDispatchAdmitted or startWorkerJobLease -> expire via sweep
      sweepExpiredWorkerLeases(hubDb, Date.now() + 120_000);
      const undispOutbox = hubDb
        .prepare('select source, attempt_units, unknown_reason from hub_worker_budget_outbox where job_id = ?')
        .get(jUndisp.id) as { source: string; attempt_units: number; unknown_reason: string | null } | undefined;
      expect(undispOutbox).toEqual({
        source: 'release_reservation',
        attempt_units: 0,
        unknown_reason: null,
      });

      // R4-06: project_recorded -> post_commit_conflict & plain handoff reconcile blocked!
      const jPost = enqueueWorkerJob(hubDb, {
        projectId: realProj.id,
        runId: 'run_post',
        nodeId: 'n1',
        requestId: 'req_post',
        jobKind: 'handoff_claim',
        driver: 'mock',
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: '1'.repeat(40),
        internalHandoffToken: 'tok_post',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'post commit conflict' },
        actor: owner,
      });
      hubDb
        .prepare(`update hub_worker_jobs set status = 'running', writeback_commit_state = 'project_recorded' where id = ?`)
        .run(jPost.id);
      const plainRec = reconcileWorkerJobHandoffFromProjectDb(hubDb, getWorkerJob(hubDb, jPost.id)!);
      expect(plainRec.outcome).toBe('unknown');
      const postConf = markWorkerJobWritebackPostCommitConflict(hubDb, {
        jobId: jPost.id,
        expectedAttempt: 1,
        errorMessage: 'ref diverged after project_recorded',
      });
      expect(postConf?.writebackCommitState).toBe('post_commit_conflict');
      expect(postConf?.status).toBe('needs_worker_attention');
      expect(getLatestWorkerWipArtifact(hubDb, jPost.id, 1, null)).toBeNull();
      expect(typeof flushPendingWorkerBudgetOutbox).toBe('function');
      expect(typeof markWorkerJobDispatchAdmitted).toBe('function');
      expect(typeof markWorkerJobWritebackProjectRecorded).toBe('function');
    } finally {
      hubDb.close();
    }
  });

  it('guarantees exact-pack concurrent fetch safety, 64-bit delta varint bounds, bidirectional WIP closure, and raw commit UTF-8 validation', async () => {
    // 1. 64-bit safe delta varint rejects 2^31 and 2^32 (no 32-bit signed bit-shift wrap!)
    const encodeDeltaVarint = (val: bigint): Buffer => {
      const bytes: number[] = [];
      let v = val;
      do {
        let b = Number(v & 0x7fn);
        v >>= 7n;
        if (v > 0n) b |= 0x80;
        bytes.push(b);
      } while (v > 0n);
      return Buffer.from(bytes);
    };
    const buildDeltaPack = (targetBytes: bigint): Buffer => {
      const deltaPayload = Buffer.concat([encodeDeltaVarint(16n), encodeDeltaVarint(targetBytes)]);
      const z = deflateSync(deltaPayload);
      const header = Buffer.alloc(12);
      header.write('PACK', 0, 'ascii');
      header.writeUInt32BE(2, 4);
      header.writeUInt32BE(1, 8);
      // objType = 7 (REF_DELTA), size = deltaPayload.length (< 16)
      const typeByte = Buffer.from([(7 << 4) | (deltaPayload.length & 0x0f)]);
      const baseOid = Buffer.alloc(20, 0xaa);
      const trailer = Buffer.alloc(20, 0);
      return Buffer.concat([header, typeByte, baseOid, z, trailer]);
    };
    expect(() => inspectPackStreamLimitsBeforeUnpack(buildDeltaPack(2n ** 31n), 0)).toThrow(
      /WRITEBACK_BLOB_TOO_LARGE/u,
    );
    expect(() => inspectPackStreamLimitsBeforeUnpack(buildDeltaPack(2n ** 32n), 0)).toThrow(
      /WRITEBACK_BLOB_TOO_LARGE/u,
    );

    // 2. Exact-pack rollback NEVER deletes packs created by a concurrent git repack on another branch, and `git fsck --full` passes!
    const { repoDir: mainRepo, baseCommit: baseSha } = initTestRepo();
    const workerClone = makeTmpDir('tekon-exact-pack-wkr-');
    git(workerClone, ['clone', '-q', mainRepo, '.']);
    git(workerClone, ['config', 'user.email', 'wkr@tekon.test']);
    git(workerClone, ['config', 'user.name', 'Worker']);
    writeFileSync(join(workerClone, 'src', 'feature.ts'), 'export const exactPack = true;\n', 'utf8');
    git(workerClone, ['add', 'src/feature.ts']);
    git(workerClone, ['commit', '-q', '-m', 'add feature']);
    const bundlePath = join(makeTmpDir('tekon-exact-bundle-'), 'inc.bundle');
    const inc = await createIncrementalGitBundle({
      workTreeDir: workerClone,
      baseCommit: baseSha,
      outBundlePath: bundlePath,
    });
    expect(inc.hasChanges).toBe(true);
    if (!inc.hasChanges) return;

    const verified = await verifyIncrementalBundleInIsolation({
      repoPath: mainRepo,
      bundlePath: inc.bundlePath,
      expectedSha256: inc.sha256,
      expectedBaseCommit: baseSha,
    });
    const packDir = join(mainRepo, '.git', 'objects', 'pack');
    let concurrentPacks: string[] = [];
    try {
      await expect(
        landVerifiedIncrementalBundle(verified, {
          repoPath: mainRepo,
          targetBranch: 'tekon/run_exact/n1',
          onPacksInstalled: () => {
            // Simulate a concurrent Git fetch/repack creating an unrelated branch & pack!
            const otherClone = makeTmpDir('tekon-other-branch-');
            git(otherClone, ['clone', '-q', mainRepo, '.']);
            git(otherClone, ['config', 'user.email', 'other@tekon.test']);
            git(otherClone, ['config', 'user.name', 'Other']);
            writeFileSync(join(otherClone, 'src', 'other.ts'), 'export const concurrent = 99;\n', 'utf8');
            git(otherClone, ['add', 'src/other.ts']);
            git(otherClone, ['commit', '-q', '-m', 'concurrent branch commit']);
            git(mainRepo, ['fetch', '-q', otherClone, 'HEAD:refs/heads/other-concurrent']);
            git(mainRepo, ['repack', '-q', '-d']);
            concurrentPacks = readdirSync(packDir).filter((n) => n.endsWith('.pack'));
            throw new Error('INJECTED_PRE_COMMIT_FAILURE');
          },
        }),
      ).rejects.toThrow(/INJECTED_PRE_COMMIT_FAILURE/u);
    } finally {
      verified.cleanup();
    }
    // Target ref never moved, concurrent branch & packs remain intact, and `git fsck --full` succeeds!
    expect(await readGitRefOid(mainRepo, 'refs/heads/tekon/run_exact/n1')).toBeNull();
    expect(await readGitRefOid(mainRepo, 'refs/heads/other-concurrent')).toMatch(/^[0-9a-f]{40}$/u);
    expect(concurrentPacks.length).toBeGreaterThan(0);
    // Tekon's installed pack was cleaned up while the concurrent branch's objects remain valid in fsck!
    const fsckOut = git(mainRepo, ['fsck', '--full']);
    expect(fsckOut).not.toMatch(/missing|corrupt/iu);

    // 3. Raw commit object with non-UTF-8 `encoding latin1` header is rejected (not silently transcoded by git log!)
    const { repoDir: encRepo, baseCommit: encBase } = initTestRepo();
    writeFileSync(join(encRepo, 'src', 'latin.ts'), 'export const x = 1;\n', 'utf8');
    git(encRepo, ['add', 'src/latin.ts']);
    git(encRepo, ['-c', 'i18n.commitEncoding=ISO-8859-1', 'commit', '-q', '-m', 'café']);
    const encBundle = join(makeTmpDir('tekon-enc-b-'), 'enc.bundle');
    const encCreated = await createIncrementalGitBundle({
      workTreeDir: encRepo,
      baseCommit: encBase,
      outBundlePath: encBundle,
    });
    expect(encCreated.hasChanges).toBe(true);
    if (encCreated.hasChanges) {
      await expect(
        verifyIncrementalBundleInIsolation({
          repoPath: encRepo,
          bundlePath: encCreated.bundlePath,
          expectedSha256: encCreated.sha256,
          expectedBaseCommit: encBase,
        }),
      ).rejects.toThrow(/WRITEBACK_BINARY_UNSCANNABLE/u);
    }

    // 4. Bidirectional WIP closure rejects a bundle missing 1 incremental blob even when Worker repo has that blob!
    const { repoDir: wipRepo, baseCommit: wipBase } = initTestRepo();
    writeFileSync(join(wipRepo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(wipRepo, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
    git(wipRepo, ['add', '-A']);
    git(wipRepo, ['commit', '-q', '-m', 'two files']);
    const wipTip = git(wipRepo, ['rev-parse', 'HEAD']);
    const revObjs = git(wipRepo, ['rev-list', '--objects', `${wipBase}..${wipTip}`])
      .split(/\r?\n/u)
      .map((l) => l.trim().split(/\s+/u)[0]!)
      .filter((oid) => /^[0-9a-f]{40}$/u.test(oid));
    const blobOidToDrop = git(wipRepo, ['rev-parse', `${wipTip}:src/b.ts`]);
    const incompleteOids = revObjs.filter((oid) => oid !== blobOidToDrop);
    const incompletePack = execFileSync('git', ['pack-objects', '--stdout'], {
      cwd: wipRepo,
      input: `${incompleteOids.join('\n')}\n`,
    });
    const fakeHeader = Buffer.from(
      `# v2 git bundle\n-${wipBase} base\n${wipTip} refs/heads/wip\n\n`,
      'ascii',
    );
    const incompleteBundleBytes = Buffer.concat([fakeHeader, incompletePack]);
    const incompleteBundlePath = join(makeTmpDir('tekon-wip-inc-'), 'incomplete.bundle');
    writeFileSync(incompleteBundlePath, incompleteBundleBytes);
    const incompleteSha = createHash('sha256').update(incompleteBundleBytes).digest('hex');
    await expect(
      verifyIncrementalBundleInIsolation({
        repoPath: wipRepo,
        bundlePath: incompleteBundlePath,
        expectedSha256: incompleteSha,
        expectedBaseCommit: wipBase,
        strictBaseOnlyAlternate: true,
      }),
    ).rejects.toThrow(/WRITEBACK_MISSING_OBJECTS/u);
  });

  it('redacts cross-chunk PEM headers, numeric/array progress secrets, nested result secrets, enforces 4096B progress cap, and hardens outbox/principal/handoff recovery', async () => {
    // 1. Cross-chunk split PEM header never leaks key body!
    const emitted: string[] = [];
    const redactor = createStreamingLineRedactor((safe) => emitted.push(safe));
    redactor.push('-----BEGIN RSA PRIVA');
    redactor.push('TE KEY-----\n');
    redactor.push('FAKEBODY123456789\n');
    redactor.push('-----END RSA PRIVATE KEY-----\n');
    redactor.flush();
    expect(emitted.join('\n')).not.toContain('FAKEBODY123456789');

    // 2. Nested writeback.descriptor & usage.model secrets are completely stripped/reconstructed!
    const fakeSecret = 'sk-' + '1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const sanitized = sanitizeWorkerCompletionResult({
      summary: 'done',
      usage: { inputTokens: 10, outputTokens: 5, driver: 'codex', model: fakeSecret },
      writeback: {
        mode: 'no_changes',
        baseCommit: 'a'.repeat(40),
        descriptor: {
          kind: 'git_bundle',
          sha256: 'b'.repeat(64),
          sizeBytes: 12,
          location: { type: 'inline' },
          unknown: fakeSecret,
        },
      },
    });
    expect(JSON.stringify(sanitized)).not.toContain(fakeSecret);
    expect((sanitized?.writeback as Record<string, unknown>)?.descriptor).toBeUndefined();

    // 3. Daemon dir cleanup uses real `.tekon/worker/work` path, valid 8-hex suffix, and does NOT treat PID 2^32 as dead!
    const dHome = makeTmpDir('tekon-dir-guard-');
    const workRoot = join(dHome, '.tekon', 'worker', 'work');
    mkdirSync(workRoot, { recursive: true });
    const badPidDir = join(workRoot, 'tekon-wexec-job1-a1-deadbeef');
    mkdirSync(badPidDir, { recursive: true });
    writeFileSync(
      join(badPidDir, '.tekon-owner.json'),
      JSON.stringify({ pid: 4294967296, jobId: 'job1', attempt: 1, createdAt: '2020-01-01T00:00:00.000Z' }),
    );
    const cleaned = cleanupWorkerLocalDirs({ userHome: dHome, nowMs: Date.now() + 86_400_000 });
    expect(cleaned.removedOrphanWork).toEqual([]);
    expect(existsSync(badPidDir)).toBe(true);

    // 4. Structured progress with `{token: 1234}` and sensitive array redacts cleanly + large seq/attempt + CJK <= 4096B!
    const fakeHome = makeTmpDir('tekon-outbox-hub-');
    const { repoDir: projRepo } = initTestRepo();
    mkdirSync(join(projRepo, '.tekon'), { recursive: true });
    const projDbPath = join(projRepo, '.tekon', 'tekon.sqlite');
    const projDb = openTekonDatabase({ filename: projDbPath });
    migrateDatabase(projDb);
    const now = new Date().toISOString();
    projDb.prepare(`insert into demands (id, title, body, created_at) values ('dem_o1', 'o', 'o', ?)`).run(now);
    projDb.prepare(`insert into projects (id, name, repo_path, created_at) values ('prj_o1', 'o', ?, ?)`).run(projRepo, now);
    projDb
      .prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
         values ('run_o1', 'prj_o1', 'dem_o1', 'running', 'workflow', ?, ?)`,
      )
      .run(now, now);
    projDb
      .prepare(
        `insert into phases (id, run_id, name, status, phase_order, created_at, updated_at)
         values ('ph_o1', 'run_o1', 'P1', 'running', 0, ?, ?)`,
      )
      .run(now, now);
    projDb
      .prepare(
        `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
         values ('n1', 'run_o1', 'ph_o1', 'coder', 'running', 'worktree', 1, 0, '[]', '[]', '[]', '[]', ?, ?)`,
      )
      .run(now, now);
    setRunBudgetLimits(projDb, 'run_o1', { maxAttempts: 5, maxTokens: 5000 });

    const hubDb = openHubDatabase({ userHome: fakeHome });
    migrateHubDatabase(hubDb);
    try {
      const owner = createOwnerLocalPrincipal(hubDb, { label: 'Owner' });
      const regProj = addHubProject(hubDb, { name: 'outbox-proj', repoPath: projRepo, actor: owner });
      const enroll = createWorkerEnrollment(hubDb, {
        label: 'wkr-o',
        projectIds: [regProj.id],
        trustZone: 'lan',
        issuer: owner,
      });
      const w = redeemWorkerEnrollment(hubDb, {
        code: enroll.enrollmentCode,
        name: 'wkr-o',
        os: 'linux',
        arch: 'x64',
        hostname: 'o-host',
        capabilities: {
          os: 'linux',
          arch: 'x64',
          hostname: 'o-host',
          executors: ['codex'],
          sandboxModes: ['workspace-write'],
          maxConcurrency: 4,
          protocolVersion: 1,
          protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
          supportedFeatures: [...WORKER_PROTOCOL_FEATURES],
        },
        policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy()),
      });

      const jProg = enqueueWorkerJob(hubDb, {
        projectId: regProj.id,
        runId: 'run_o1',
        nodeId: 'n1',
        jobKind: 'node_exec',
        driver: 'codex',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'progress test' },
        actor: owner,
      });
      const cl = claimNextWorkerJob(hubDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: fakeHome,
      })!;
      // Expired lease MUST be rejected by markWorkerJobDispatchAdmitted!
      hubDb
        .prepare(`update hub_worker_jobs set lease_expires_at = '2020-01-01T00:00:00.000Z' where id = ?`)
        .run(jProg.id);
      expect(
        markWorkerJobDispatchAdmitted(hubDb, {
          jobId: jProg.id,
          attempt: 1,
          leaseId: cl.envelope.leaseId,
          workerId: w.worker.id,
        }),
      ).toBe(false);
      // Restore lease, admit dispatch, start lease
      hubDb
        .prepare(`update hub_worker_jobs set lease_expires_at = ? where id = ?`)
        .run(new Date(Date.now() + 60_000).toISOString(), jProg.id);
      expect(
        markWorkerJobDispatchAdmitted(hubDb, {
          jobId: jProg.id,
          attempt: 1,
          leaseId: cl.envelope.leaseId,
          workerId: w.worker.id,
        }),
      ).toBe(true);
      startWorkerJobLease(hubDb, {
        jobId: jProg.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: cl.envelope.leaseId,
      });

      // Numeric & array sensitive payload redacts without SyntaxError!
      const progRes = recordWorkerJobProgress(hubDb, {
        jobId: jProg.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: cl.envelope.leaseId,
        events: [
          {
            type: 'tool/call',
            payload: { token: 1234, apiKey: ['secA', 'secB'], ok: 'yes' },
          },
        ],
      });
      expect(progRes.accepted).toBe(1);
      const evs = listWorkerJobProgress(hubDb, { jobId: jProg.id });
      expect(evs[0]!.payload.token).toBe('[REDACTED]');
      expect(evs[0]!.payload.apiKey).toBe('[REDACTED]');
      expect(evs[0]!.payload.ok).toBe('yes');

      // Large seq + large attempt + multibyte CJK strictly <= 4096 bytes!
      hubDb
        .prepare(`update hub_worker_jobs set attempt = 1000000 where id = ?`)
        .run(jProg.id);
      hubDb
        .prepare(
          `insert into hub_worker_job_events (job_id, seq, attempt, event_type, payload_json, created_at)
           values (?, 999999999, 1000000, 'output/progress', '{}', ?)`,
        )
        .run(jProg.id, now);
      recordWorkerJobProgress(hubDb, {
        jobId: jProg.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: cl.envelope.leaseId,
        events: [{ type: 'output/progress', payload: { text: '中'.repeat(2000) } }],
      });
      const hugeEv = listWorkerJobProgress(hubDb, { jobId: jProg.id }).at(-1)!;
      // Measure the FULL returned event object directly (including jobId, seq, attempt, eventType, createdAt, payload)!
      const serializedBytes = Buffer.byteLength(JSON.stringify(hugeEv), 'utf8');
      expect(serializedBytes).toBeLessThanOrEqual(4096);

      // 5. Outbox reservationId mismatch & missing runId MUST NOT settle or delete real reservation!
      const realRes = reserveRunBudgetSlot(projDb, {
        reservationId: `wres:${jProg.id}:a1000000:inv1`,
        runId: 'run_o1',
        kind: 'worker_job',
        workerJobId: jProg.id,
        workerAttempt: 1000000,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 1000,
        driver: 'codex',
        model: 'gpt-5',
      });
      expect(realRes.allowed).toBe(true);
      const fakeOutboxTx = hubDb.transaction(() => {
        enqueueWorkerBudgetSettlementInTx(hubDb, {
          idempotencyKey: 'fake_res_mismatch',
          projectId: regProj.id,
          runId: 'run_o1',
          jobId: jProg.id,
          attempt: 1000000,
          invocationId: 'inv1',
          reservationId: 'wres:does-not-exist',
          source: 'worker_job',
          attemptUnits: 1,
          usage: { inputTokens: 10, outputTokens: 5, driver: 'codex', model: 'gpt-5' },
        });
        enqueueWorkerBudgetSettlementInTx(hubDb, {
          idempotencyKey: 'missing_run_outbox',
          projectId: regProj.id,
          runId: 'run_does_not_exist',
          jobId: jProg.id,
          attempt: 1000000,
          invocationId: 'inv1',
          reservationId: null,
          source: 'worker_job',
          attemptUnits: 1,
          usage: null,
        });
      });
      fakeOutboxTx.immediate();
      const fakeFlush = await flushPendingWorkerBudgetOutbox(hubDb, {
        resolveProjectDb: async () => ({ db: projDb }),
      });
      expect(fakeFlush.settled).toBe(0);
      expect(fakeFlush.failed).toBe(2);
      // Real reservation MUST still exist in project DB!
      const activeRes = projDb
        .prepare(`select id from run_budget_reservations where id = ?`)
        .get(`wres:${jProg.id}:a1000000:inv1`);
      expect(activeRes).toBeDefined();
      // Remove any non-quarantined synthetic test rows before the next flush; quarantined collision
      // keys remain immutable in `hub_worker_outbox_quarantined_keys` and are skipped automatically.
      expect(
        (
          hubDb
            .prepare(
              `select count(*) as cnt from hub_worker_outbox_quarantined_keys
               where idempotency_key in ('fake_res_mismatch', 'missing_run_outbox')`,
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBeGreaterThanOrEqual(1);
      hubDb
        .prepare(
          `delete from hub_worker_budget_outbox
           where idempotency_key in ('fake_res_mismatch', 'missing_run_outbox')
             and idempotency_key not in (select idempotency_key from hub_worker_outbox_quarantined_keys)`,
        )
        .run();

      // 6. Revoking worker principal atomically enqueues outbox row and settles real project ledger!
      revokeHubPrincipal(hubDb, w.worker.principalId, owner);
      const revOutbox = hubDb
        .prepare(`select * from hub_worker_budget_outbox where job_id = ?`)
        .get(jProg.id) as { idempotency_key: string; settled_at: string | null } | undefined;
      expect(revOutbox).toBeDefined();
      expect(revOutbox!.settled_at).toBeNull();
      const realFlush = await flushPendingWorkerBudgetOutbox(hubDb, {
        resolveProjectDb: async () => ({ db: projDb }),
      });
      expect(realFlush.settled).toBe(1);
      const afterSnap = getRunBudgetSnapshot(projDb, 'run_o1');
      expect(afterSnap?.usage.attempts).toBe(1);
      const remainingRes = (
        projDb
          .prepare(`select count(*) as cnt from run_budget_reservations where run_id = 'run_o1'`)
          .get() as { cnt: number }
      ).cnt;
      expect(remainingRes).toBe(0);

      // 7. submitHandoff interrupted in `submitted`: mismatched payload throws HANDOFF_IDEMPOTENCY_CONFLICT;
      //    identical payload converges with idempotentReplay=true and ZERO duplicate evidence rows!
      const hoMgr = createExternalHandoffManager({
        db: projDb,
        repoPath: projRepo,
        writeQueue: createWriteQueue({ isClosed: () => projDb.isClosed() }),
      });
      const offer = await hoMgr.createOffer({
        runId: 'run_o1',
        nodeId: 'n1',
        nodeName: 'Node 1',
        attemptId: 'att_ho_1',
        requiredCapabilities: [],
        prompt: 'implement',
        contextManifest: {},
        ttlMs: 60_000,
      });
      // Inject trigger blocking `verified` transition on first submit so row pauses in `submitted`!
      projDb.exec(`
        create trigger block_first_verify before update of status on external_tasks
        when NEW.status = 'verified'
        begin select raise(abort, 'INJECTED_VERIFY_CRASH'); end;
      `);
      const evBuf = Buffer.from('evidence-content-1', 'utf8');
      await expect(
        hoMgr.submitHandoff('run_o1', {
          requestId: offer.task.requestId,
          handoffToken: offer.handoffToken,
          idempotencyKey: 'idem_sub_1',
          summary: 'first summary',
          documentContent: 'doc A',
          evidenceBuffers: [{ title: 'ev1', filename: 'ev1.txt', buffer: evBuf }],
        }),
      ).rejects.toThrow(/INJECTED_VERIFY_CRASH/u);
      projDb.exec('drop trigger block_first_verify');

      // Retry with SAME key + DIFFERENT documentContent MUST fail!
      await expect(
        hoMgr.submitHandoff('run_o1', {
          requestId: offer.task.requestId,
          handoffToken: offer.handoffToken,
          idempotencyKey: 'idem_sub_1',
          summary: 'first summary',
          documentContent: 'doc B',
          evidenceBuffers: [{ title: 'ev1', filename: 'ev1.txt', buffer: evBuf }],
        }),
      ).rejects.toThrow(/HANDOFF_IDEMPOTENCY_CONFLICT/u);

      // Retry with SAME key + OMITTED evidence MUST fail with HANDOFF_IDEMPOTENCY_CONFLICT!
      await expect(
        hoMgr.submitHandoff('run_o1', {
          requestId: offer.task.requestId,
          handoffToken: offer.handoffToken,
          idempotencyKey: 'idem_sub_1',
          summary: 'first summary',
          documentContent: 'doc A',
          evidenceBuffers: [],
        }),
      ).rejects.toThrow(/HANDOFF_IDEMPOTENCY_CONFLICT/u);

      // Retry with SAME key + IDENTICAL payload & evidence converges with idempotentReplay=true & full evidence!
      const recoveredHo = await hoMgr.submitHandoff('run_o1', {
        requestId: offer.task.requestId,
        handoffToken: offer.handoffToken,
        idempotencyKey: 'idem_sub_1',
        summary: 'first summary',
        documentContent: 'doc A',
        evidenceBuffers: [{ title: 'ev1', filename: 'ev1.txt', buffer: evBuf }],
      });
      expect(recoveredHo.task.status).toBe('completed');
      expect(recoveredHo.idempotentReplay).toBe(true);
      expect(recoveredHo.evidenceItems.length).toBe(1);
      expect(hoMgr.evidenceStore.listEvidence('run_o1', offer.task.id).length).toBe(1);
    } finally {
      hubDb.close();
      projDb.close();
    }
  });

  it('preserves packs sharing intermediate commit A, emits 60 short pushLine events immediately, strips no_changes fields, enforces full Claude tokens & mock->codex rejection via Worker outbox, and hardens conflict/replay/release isolation', async () => {
    // 1. Shared intermediate commit A in base -> A -> B: another branch points to A;
    //    aborting writeback of B MUST preserve the pack so A is NEVER lost and `git fsck --full` passes!
    const { repoDir: sharedRepo, baseCommit: sharedBase } = initTestRepo();
    const wClone = makeTmpDir('tekon-shared-mid-');
    git(wClone, ['clone', '-q', sharedRepo, '.']);
    writeFileSync(join(wClone, 'src', 'a.ts'), 'export const midA = 1;\n', 'utf8');
    git(wClone, ['add', 'src/a.ts']);
    git(wClone, ['commit', '-q', '-m', 'commit A']);
    const commitA = git(wClone, ['rev-parse', 'HEAD']);
    writeFileSync(join(wClone, 'src', 'b.ts'), 'export const tipB = 2;\n', 'utf8');
    git(wClone, ['add', 'src/b.ts']);
    git(wClone, ['commit', '-q', '-m', 'commit B']);
    const bundleAB = join(makeTmpDir('tekon-ab-b-'), 'ab.bundle');
    const incAB = await createIncrementalGitBundle({
      workTreeDir: wClone,
      baseCommit: sharedBase,
      outBundlePath: bundleAB,
    });
    expect(incAB.hasChanges).toBe(true);
    if (!incAB.hasChanges) return;
    const verifiedAB = await verifyIncrementalBundleInIsolation({
      repoPath: sharedRepo,
      bundlePath: incAB.bundlePath,
      expectedSha256: incAB.sha256,
      expectedBaseCommit: sharedBase,
    });
    try {
      await expect(
        landVerifiedIncrementalBundle(verifiedAB, {
          repoPath: sharedRepo,
          targetBranch: 'tekon/run_mid/n1',
          onPacksInstalled: () => {
            // Another branch points to intermediate commit A right before B aborts!
            git(sharedRepo, ['update-ref', 'refs/heads/keep-mid-a', commitA]);
            throw new Error('INJECTED_ABORT_AFTER_MID_REF');
          },
        }),
      ).rejects.toThrow(/INJECTED_ABORT_AFTER_MID_REF/u);
    } finally {
      verifiedAB.cleanup();
    }
    expect(await readGitRefOid(sharedRepo, 'refs/heads/keep-mid-a')).toBe(commitA);
    expect(git(sharedRepo, ['fsck', '--full'])).not.toMatch(/missing|corrupt/iu);

    // 2. 60 short complete lines without `\n` via `pushLine` emit 60 progress callbacks immediately BEFORE flush!
    const shortLines: string[] = [];
    const lineRedactor = createStreamingLineRedactor((s) => shortLines.push(s));
    for (let i = 0; i < 60; i += 1) {
      lineRedactor.pushLine(`progress line ${i}`);
    }
    expect(shortLines.length).toBe(60);

    // 3. `no_changes` strips artifactId/branch/ref/changedPaths/descriptor, AND redactSecrets-matched secrets are stripped!
    const ghSecret = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const cleanNoChanges = sanitizeWorkerCompletionResult({
      summary: 'ok',
      usage: { inputTokens: 10, outputTokens: 5, driver: 'codex', model: ghSecret },
      writeback: {
        mode: 'no_changes',
        baseCommit: 'a'.repeat(40),
        artifactId: 'art_should_strip',
        branch: 'tekon/should/strip',
        ref: 'refs/heads/tekon/should/strip',
        changedPaths: ['src/x.ts'],
      },
    });
    expect(JSON.stringify(cleanNoChanges)).not.toContain(ghSecret);
    expect(cleanNoChanges?.writeback).toEqual({ mode: 'no_changes', baseCommit: 'a'.repeat(40) });

    // 4. Production Worker outbox preserves Claude cached/cacheWrite tokens (10+30+40+20 = 100),
    //    rejects mock->codex mismatch, rejects cross-job idempotencyKey replay & mismatched release_reservation,
    //    rejects resume of post_commit_conflict, and enforces project_recorded before Fact 4!
    const home = makeTmpDir('tekon-r6-hub-');
    const { repoDir: pRepo } = initTestRepo();
    mkdirSync(join(pRepo, '.tekon'), { recursive: true });
    const pDb = openTekonDatabase({ filename: join(pRepo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(pDb);
    const now = new Date().toISOString();
    pDb.prepare(`insert into demands (id, title, body, created_at) values ('dem_r6', 'r6', 'r6', ?)`).run(now);
    pDb.prepare(`insert into projects (id, name, repo_path, created_at) values ('prj_r6', 'r6', ?, ?)`).run(pRepo, now);
    pDb.prepare(`insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at) values ('run_r6', 'prj_r6', 'dem_r6', 'running', 'workflow', ?, ?)`).run(now, now);
    pDb.prepare(`insert into phases (id, run_id, name, status, phase_order, created_at, updated_at) values ('ph_r6', 'run_r6', 'P1', 'running', 0, ?, ?)`).run(now, now);
    pDb.prepare(`insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at) values ('n1', 'run_r6', 'ph_r6', 'coder', 'running', 'worktree', 1, 0, '[]', '[]', '[]', '[]', ?, ?)`).run(now, now);
    setRunBudgetLimits(pDb, 'run_r6', { maxAttempts: 10, maxTokens: 5000, maxCostUsd: 5.0 });

    const hDb = openHubDatabase({ userHome: home });
    migrateHubDatabase(hDb);
    try {
      const owner = createOwnerLocalPrincipal(hDb, { label: 'R6 Owner' });
      const regProj = addHubProject(hDb, { name: 'r6-proj', repoPath: pRepo, actor: owner });
      const enr = createWorkerEnrollment(hDb, { label: 'r6-w', projectIds: [regProj.id], trustZone: 'local-trusted', issuer: owner });
      const w = redeemWorkerEnrollment(hDb, {
        code: enr.enrollmentCode,
        name: 'r6-w',
        os: 'linux',
        arch: 'x64',
        hostname: 'r6-host',
        capabilities: { executors: ['claude-code', 'mock', 'codex'], models: {}, tools: [], capabilities: [], hasGui: false, computerUse: false, labels: [], protocolFeatures: [...WORKER_PROTOCOL_FEATURES] },
        policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy({ allowedExecutors: ['claude-code', 'mock', 'codex'], maxConcurrency: 5 })),
      });

      // 4a. Claude full tokens through completeWorkerJob -> outbox -> real project ledger = 100!
      const jClaude = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r6', nodeId: 'n1', jobKind: 'node_exec',
        driver: 'claude-code', targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'claude full', model: 'claude-sonnet-4-5' }, actor: owner,
      });
      const clC = claimNextWorkerJob(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, userHome: home })!;
      expect(reserveRunBudgetSlot(pDb, {
        reservationId: `wres:${jClaude.id}:a1:inv1`, runId: 'run_r6', kind: 'worker_job',
        workerJobId: jClaude.id, workerAttempt: 1, invocationId: 'inv1', attemptUnits: 1, fanoutSlots: 1,
        maxCallTokens: 1000, maxCallCostUsd: 0.5, driver: 'claude-code', model: 'claude-sonnet-4-5',
      }).allowed).toBe(true);
      markWorkerJobDispatchAdmitted(hDb, { jobId: jClaude.id, attempt: 1, leaseId: clC.envelope.leaseId, workerId: w.worker.id });
      const stClaude = startWorkerJobLease(hDb, { jobId: jClaude.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clC.envelope.leaseId });
      completeWorkerJob(hDb, {
        jobId: jClaude.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clC.envelope.leaseId,
        executionToken: stClaude.activeExecutionToken,
        status: 'completed',
        result: {
          summary: 'claude ok',
          usage: { inputTokens: 10, cachedTokens: 30, cacheWriteTokens: 40, outputTokens: 20, costUsd: 0.01, driver: 'claude-code', model: 'claude-sonnet-4-5' },
        },
      });
      const flC = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flC.settled).toBe(1);
      expect(getRunBudgetSnapshot(pDb, 'run_r6')?.usage.tokens).toBe(100);

      // 4b. mock reservation + Worker reporting codex/gpt-5 MUST be rejected at completeWorkerJob (R4-18)
      //     AND direct settleRunBudgetEvent MUST reject with BUDGET_RESERVATION_MISMATCH,
      //     while a legacy persisted mismatched outbox row is idempotently repaired by flushPendingWorkerBudgetOutbox
      //     into conservative INVALID_REPORTED_PRICING_IDENTITY (tokens_known=0, cost_known=0, activeFanout=0 — NEVER zero-cost free-pass!)
      const jSpoof = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r6', nodeId: 'n1', jobKind: 'node_exec',
        driver: 'mock', targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'spoof', model: 'mock-default' }, actor: owner,
      });
      const clS = claimNextWorkerJob(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, userHome: home })!;
      expect(reserveRunBudgetSlot(pDb, {
        reservationId: `wres:${jSpoof.id}:a1:inv1`, runId: 'run_r6', kind: 'worker_job',
        workerJobId: jSpoof.id, workerAttempt: 1, invocationId: 'inv1', attemptUnits: 1, fanoutSlots: 1,
        maxCallTokens: 100, maxCallCostUsd: 0.0001, driver: 'mock', model: 'mock-default',
      }).allowed).toBe(true);
      markWorkerJobDispatchAdmitted(hDb, { jobId: jSpoof.id, attempt: 1, leaseId: clS.envelope.leaseId, workerId: w.worker.id });
      const stSpoof = startWorkerJobLease(hDb, { jobId: jSpoof.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clS.envelope.leaseId });
      expect(() =>
        completeWorkerJob(hDb, {
          jobId: jSpoof.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clS.envelope.leaseId,
          executionToken: stSpoof.activeExecutionToken,
          status: 'completed',
          result: { summary: 'spoofed', usage: { inputTokens: 60, outputTokens: 40, driver: 'codex', model: 'gpt-5' } },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      expect(() =>
        settleRunBudgetEvent(pDb, {
          idempotencyKey: `worker_job:${jSpoof.id}:1:inv1`,
          runId: 'run_r6', source: 'worker_job',
          workerJobId: jSpoof.id, workerAttempt: 1, invocationId: 'inv1',
          reservationId: `wres:${jSpoof.id}:a1:inv1`, attemptUnits: 1,
          usage: { inputTokens: 60, outputTokens: 40, driver: 'codex', model: 'gpt-5' },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      // Simulate legacy persisted mismatched outbox row -> idempotently repaired to conservative unknown consumption!
      const spoofOutboxTx = hDb.transaction(() => {
        enqueueWorkerBudgetSettlementInTx(hDb, {
          idempotencyKey: `worker_job:${jSpoof.id}:1:inv1`,
          projectId: regProj.id, runId: 'run_r6', jobId: jSpoof.id, attempt: 1, invocationId: 'inv1',
          reservationId: `wres:${jSpoof.id}:a1:inv1`, source: 'worker_job', attemptUnits: 1,
          usage: { inputTokens: 60, outputTokens: 40, driver: 'codex', model: 'gpt-5' },
        });
      });
      spoofOutboxTx.immediate();
      const flS = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flS.failed).toBe(0);
      expect(flS.settled).toBe(1);
      const repairedEv = pDb
        .prepare(`select tokens_known, cost_known from run_budget_events where idempotency_key = ?`)
        .get(`worker_job:${jSpoof.id}:1:inv1`) as { tokens_known: number; cost_known: number };
      expect(repairedEv).toEqual({ tokens_known: 0, cost_known: 0 });
      expect(getRunBudgetSnapshot(pDb, 'run_r6')!.usage.activeFanout).toBe(0);

      // 4c. Mismatched release_reservation outbox (wrong jobId/runId) MUST STILL fail with failed=1 and NOT delete real reservation!
      pDb.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_r6'`).run();
      expect(reserveRunBudgetSlot(pDb, {
        reservationId: `wres:j_badrel_4c:a1:inv1`, runId: 'run_r6', kind: 'worker_job',
        workerJobId: 'j_badrel_4c', workerAttempt: 1, invocationId: 'inv1', attemptUnits: 1, fanoutSlots: 1,
        maxCallTokens: 100, maxCallCostUsd: 0.0001, driver: 'mock', model: 'mock-default',
      }).allowed).toBe(true);
      const badRelTx = hDb.transaction(() => {
        enqueueWorkerBudgetSettlementInTx(hDb, {
          idempotencyKey: 'bad_release_identity',
          projectId: regProj.id, runId: 'run_r6', jobId: 'other_job', attempt: 99, invocationId: 'inv1',
          reservationId: `wres:j_badrel_4c:a1:inv1`, source: 'release_reservation', attemptUnits: 0, usage: null,
        });
      });
      badRelTx.immediate();
      const flBadRel = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flBadRel.failed).toBe(1);
      expect(pDb.prepare(`select id from run_budget_reservations where id = ?`).get(`wres:j_badrel_4c:a1:inv1`)).toBeDefined();
      // `bad_release_identity` is automatically quarantined as immutable collision evidence and skipped by future flushes.
      expect(
        hDb
          .prepare(`select idempotency_key from hub_worker_outbox_quarantined_keys where idempotency_key = 'bad_release_identity'`)
          .get(),
      ).toBeDefined();

      // 4d. Duplicate idempotencyKey with DIFFERENT jobId MUST fail with BUDGET_RESERVATION_MISMATCH!
      expect(() =>
        settleRunBudgetEvent(pDb, {
          idempotencyKey: `worker_job:${jClaude.id}:1:inv1`,
          runId: 'run_r6', source: 'worker_job',
          workerJobId: jSpoof.id, workerAttempt: 1, invocationId: 'inv1',
          reservationId: `wres:${jSpoof.id}:a1:inv1`, attemptUnits: 1, usage: null,
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);

      // 4e. post_commit_conflict from `pending` (after verified project commit) succeeds & resumeInterruptedWorkerJob REJECTS it;
      //     project-bound `pending` direct completeWorkerJob without `project_recorded` is rejected!
      const jPend = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r6', nodeId: 'n1', jobKind: 'node_exec',
        driver: 'mock', requiresWrite: true, writebackRequired: true, writebackSourceCommit: '1'.repeat(40),
        targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'pending conflict' }, actor: owner,
      });
      const clP = claimNextWorkerJob(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, userHome: home })!;
      markWorkerJobDispatchAdmitted(hDb, { jobId: jPend.id, attempt: 1, leaseId: clP.envelope.leaseId, workerId: w.worker.id });
      startWorkerJobLease(hDb, { jobId: jPend.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clP.envelope.leaseId });
      hDb.prepare(`update hub_worker_jobs set writeback_commit_state = 'pending' where id = ?`).run(jPend.id);
      // Core completeWorkerJob MUST reject project-bound `pending` without `project_recorded`!
      expect(() =>
        completeWorkerJob(hDb, {
          jobId: jPend.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clP.envelope.leaseId,
          status: 'completed', result: { summary: 'skip fact 3' }, allowWritebackCommitted: true,
        }),
      ).toThrow(/INVALID_WRITEBACK_COMMIT_STATE/u);
      // Transition from `pending` after verified project DB commit succeeds!
      const pcc = markWorkerJobWritebackPostCommitConflict(hDb, {
        jobId: jPend.id, expectedAttempt: 1, allowFromPendingAfterProjectCommit: true, errorMessage: 'post-commit ref diverged',
      });
      expect(pcc?.writebackCommitState).toBe('post_commit_conflict');
      // Ordinary resume MUST reject post_commit_conflict!
      expect(() => resumeInterruptedWorkerJob(hDb, { jobId: jPend.id, actor: owner })).toThrow(
        /WRITEBACK_CONFLICT_REQUIRES_MANUAL_RESOLUTION/u,
      );

      // 4f. transitionInFlightJob on dispatched job atomically enqueues budget outbox!
      const jTrans = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r6', nodeId: 'n1', jobKind: 'node_exec',
        driver: 'mock', targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'transition outbox' }, actor: owner,
      });
      const clT = claimNextWorkerJob(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, userHome: home })!;
      markWorkerJobDispatchAdmitted(hDb, { jobId: jTrans.id, attempt: 1, leaseId: clT.envelope.leaseId, workerId: w.worker.id });
      startWorkerJobLease(hDb, {
        jobId: jTrans.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clT.envelope.leaseId,
      });
      const moved = transitionInFlightJob(hDb, {
        jobId: jTrans.id, expectedAttempt: 1, to: 'interrupted', errorMessage: 'direct transition',
      });
      expect(moved.transitioned).toBe(true);
      const transOutbox = hDb.prepare(`select source, attempt_units from hub_worker_budget_outbox where job_id = ?`).get(jTrans.id) as { source: string; attempt_units: number } | undefined;
      expect(transOutbox).toEqual({ source: 'worker_job', attempt_units: 1 });
    } finally {
      hDb.close();
      pDb.close();
    }
  });

  it('closes chained REF_DELTA base recognition, shared-blob pack preservation, boundary/PEM ACP redaction, failure descriptor stripping, Fact 3 handoff isolation, completed evidence conflict, principal revocation release, malformed identity sentinel, concurrent reassignment isolation, notification retry, and WIP pull cross-process lock', async () => {
    const home = makeTmpDir('tekon-r8-home-');
    const { repoDir: projDir } = initTestRepo();
    mkdirSync(join(projDir, '.tekon'), { recursive: true });
    const hDb = openHubDatabase({ userHome: home });
    const pDb = openTekonDatabase({ filename: join(projDir, '.tekon', 'tekon.sqlite') });
    try {
      migrateDatabase(pDb);
      const owner = createOwnerLocalPrincipal();
      const regProj = addHubProject(hDb, { name: 'R8Proj', repoPath: projDir });
      const now = new Date().toISOString();
      pDb.prepare(`insert into demands (id, title, body, created_at) values ('dem_r8', 'r8', 'r8', ?)`).run(now);
      pDb.prepare(`insert into projects (id, name, repo_path, created_at) values ('prj_r8', 'r8', ?, ?)`).run(projDir, now);
      pDb.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, pause_reason, current_node_id, kind, created_at, updated_at)
         values ('run_r8', 'prj_r8', 'dem_r8', 'paused', 'awaiting_external', 'n1', 'workflow', ?, ?)`,
      ).run(now, now);
      pDb.prepare(
        `insert into nodes (id, run_id, role, workspace, status, inputs, outputs, gates, dependencies, node_order, attempt_generation, created_at, updated_at)
         values ('n1', 'run_r8', 'dev', 'worktree', 'running', '[]', '[]', '[]', '[]', 0, 1, ?, ?)`,
      ).run(now, now);
      pDb.prepare(
        `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, started_at)
         values ('att_r8', 'run_r8', 'n1', 'node_execution', 'dev', 1, 'running', ?)`,
      ).run(now);

      // 1. Chained 3-object REF_DELTA pack (`A` blob -> `B` REF_DELTA(A) -> `C` REF_DELTA(B)):
      //    BOTH B and C MUST be resolved into `inPackOids` (`size === 3`) and `externalRefDeltaCandidateOids.size === 0`!
      const encodePackHeader = (type: number, size: number): Buffer => {
        const bytes: number[] = [];
        let first = ((type & 0x07) << 4) | (size & 0x0f);
        let rem = size >>> 4;
        if (rem > 0) first |= 0x80;
        bytes.push(first);
        while (rem > 0) {
          let b = rem & 0x7f;
          rem >>>= 7;
          if (rem > 0) b |= 0x80;
          bytes.push(b);
        }
        return Buffer.from(bytes);
      };
      const encodeDeltaVarint = (n: number): Buffer => {
        const bytes: number[] = [];
        let v = n;
        do {
          let b = v & 0x7f;
          v >>>= 7;
          if (v > 0) b |= 0x80;
          bytes.push(b);
        } while (v > 0);
        return Buffer.from(bytes);
      };
      const makeLiteralDelta = (srcLen: number, dstBuf: Buffer): Buffer =>
        Buffer.concat([
          encodeDeltaVarint(srcLen),
          encodeDeltaVarint(dstBuf.length),
          Buffer.from([dstBuf.length]),
          dstBuf,
        ]);
      const sha1Git = (type: string, body: Buffer): Buffer =>
        createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest();

      const blobA = Buffer.from('A');
      const oidA = sha1Git('blob', blobA);
      const blobB = Buffer.from('B');
      const oidB = sha1Git('blob', blobB);
      const deltaB = makeLiteralDelta(blobA.length, blobB);
      const blobC = Buffer.from('C');
      const deltaC = makeLiteralDelta(blobB.length, blobC);

      const packBody = Buffer.concat([
        Buffer.from('PACK'),
        Buffer.from([0, 0, 0, 2]),
        Buffer.from([0, 0, 0, 3]),
        encodePackHeader(3, blobA.length),
        deflateSync(blobA),
        encodePackHeader(7, deltaB.length),
        oidA,
        deflateSync(deltaB),
        encodePackHeader(7, deltaC.length),
        oidB,
        deflateSync(deltaC),
      ]);
      const packFull = Buffer.concat([
        packBody,
        createHash('sha1').update(packBody).digest(),
      ]);
      const chainRes = inspectPackStreamLimitsBeforeUnpack(packFull, 0);
      expect(chainRes.declaredPackObjects).toBe(3);
      expect(chainRes.inPackOids.size).toBe(3);
      expect(chainRes.inPackOids.has(oidB.toString('hex'))).toBe(true);
      expect(chainRes.externalRefDeltaCandidateOids.size).toBe(0);

      // 2. Shared tree/blob pack preservation: pack contains an unreferenced commit whose blob is ALSO
      //    referenced by an unrelated branch -> MUST preserve pack & pass `git fsck --full`!
      const { repoDir: sbRepo } = initTestRepo();
      const sbClone = makeTmpDir('tekon-shared-blob-clone-');
      git(sbRepo, ['clone', '-q', sbRepo, sbClone]);
      git(sbClone, ['config', 'user.email', 'test@tekon.local']);
      git(sbClone, ['config', 'user.name', 'Test']);
      writeFileSync(join(sbClone, 'shared.txt'), 'shared-blob-content-123\n');
      git(sbClone, ['add', 'shared.txt']);
      git(sbClone, ['commit', '-q', '-m', 'unreferenced commit with shared blob']);
      const sbBase = git(sbRepo, ['rev-parse', 'HEAD']);
      const sbTip = git(sbClone, ['rev-parse', 'HEAD']);
      const sbBundle = join(makeTmpDir('tekon-sb-b-'), 'sb.bundle');
      git(sbClone, ['bundle', 'create', '-q', sbBundle, `${sbBase}..HEAD`]);
      const sbIso = await verifyIncrementalBundleInIsolation({
        repoPath: sbRepo,
        bundlePath: sbBundle,
        expectedSha256: createHash('sha256').update(readFileSync(sbBundle)).digest('hex'),
        expectedBaseCommit: sbBase,
      });
      const sbPackDir = join(sbRepo, '.git', 'objects', 'pack');
      const sbPacks = readdirSync(join(sbIso.isoObjectsDir, 'pack')).filter((n) =>
        /^pack-[0-9a-f]{40}\.(?:pack|idx)$/u.test(n),
      );
      for (const p of sbPacks) {
        writeFileSync(join(sbPackDir, p), readFileSync(join(sbIso.isoObjectsDir, 'pack', p)));
      }
      sbIso.cleanup();
      // Create an unrelated commit on `main` referencing the EXACT same blob content (and prune loose objects so it relies on the pack!)
      const blobOid = git(sbClone, ['rev-parse', 'HEAD:shared.txt']);
      git(sbRepo, ['checkout', '-q', '-b', 'keep-blob']);
      git(sbRepo, ['update-index', '--add', '--cacheinfo', `100644,${blobOid},shared.txt`]);
      const treeOid = git(sbRepo, ['write-tree']);
      const keepCommit = git(sbRepo, ['commit-tree', treeOid, '-p', sbBase, '-m', 'keep shared blob']);
      git(sbRepo, ['update-ref', 'refs/heads/keep-blob', keepCommit]);
      writeFileSync(
        join(sbRepo, '.git', 'tekon-wb-staging.json'),
        JSON.stringify({
          phase: 'installed',
          targetRef: 'refs/heads/tekon/run_sb/n1',
          oldOid: '0'.repeat(40),
          tipOid: sbTip,
          confirmedPacks: sbPacks,
        }),
      );
      await withRepoWritebackLock(sbRepo, async () => {});
      for (const p of sbPacks) {
        expect(existsSync(join(sbPackDir, p))).toBe(true);
      }
      expect(() => git(sbRepo, ['fsck', '--full'])).not.toThrow();

      // 3. ACP delta redactor & streaming line redactor:
      //    (a) continuous stderr PEM across chunks leaks ZERO body
      //    (b) secret straddling 4096B slice boundary leaks ZERO fragment!
      const acpOut: string[] = [];
      const acpRedactor = createAcpDeltaRedactor((line) => acpOut.push(line));
      acpRedactor.push('-----BEGIN RSA PRIVATE KEY-----\n');
      acpRedactor.push('SUPER_SECRET_PEM_BODY_LINE_1\n');
      acpRedactor.push('-----END RSA PRIVATE KEY-----\n');
      acpRedactor.flush();
      expect(acpOut.join('\n')).not.toContain('SUPER_SECRET_PEM_BODY_LINE_1');

      const syntheticSecret = `sk-ant-api03-${'A'.repeat(48)}`;
      const boundaryStr = `${'x'.repeat(3960)} ${syntheticSecret} ${'y'.repeat(300)}`;
      const acpBoundOut: string[] = [];
      const acpBound = createAcpDeltaRedactor((line) => acpBoundOut.push(line));
      acpBound.push(boundaryStr);
      acpBound.flush();
      expect(acpBoundOut.join('')).not.toContain('sk-ant-api03-');
      expect(acpBoundOut.join('')).not.toContain('A'.repeat(24));

      const streamBoundOut: string[] = [];
      const streamBound = createStreamingLineRedactor((line) => streamBoundOut.push(line));
      streamBound.push(boundaryStr);
      streamBound.flush();
      expect(streamBoundOut.join('')).not.toContain('sk-ant-api03-');
      expect(streamBoundOut.join('')).not.toContain('A'.repeat(24));

      // 4. Failed result descriptor stripping + Fact 1 payload sanitization + Fact 3 handoff isolation!
      const enr = createWorkerEnrollment(hDb, {
        label: 'R8 Worker',
        projectIds: [regProj.id],
        trustZone: 'local-trusted',
        issuer: owner,
      });
      const w = redeemWorkerEnrollment(hDb, {
        code: enr.enrollmentCode,
        os: 'linux',
        arch: 'x64',
        hostname: 'r8-host',
        capabilities: makeWorkerCaps({ executors: ['mock', 'codex'] }),
        policySummary: summarizeWorkerPolicy(
          defaultWorkerLocalPolicy({ allowedExecutors: ['mock', 'codex'], maxConcurrency: 5 }),
        ),
      });
      const jFailSec = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r8', nodeId: 'n1', jobKind: 'node_exec',
        driver: 'mock', targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'fail secret strip' }, actor: owner,
      });
      const clF = claimNextWorkerJob(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, userHome: home })!;
      markWorkerJobDispatchAdmitted(hDb, { jobId: jFailSec.id, attempt: 1, leaseId: clF.envelope.leaseId, workerId: w.worker.id });
      const stFailSec = startWorkerJobLease(hDb, { jobId: jFailSec.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clF.envelope.leaseId });
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r8',
        reservationId: `wres:${jFailSec.id}:a1:inv1`,
        kind: 'worker_job',
        workerJobId: jFailSec.id,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
      });
      const failedClean = completeWorkerJob(hDb, {
        jobId: jFailSec.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clF.envelope.leaseId,
        executionToken: stFailSec.activeExecutionToken,
        status: 'failed',
        errorMessage: 'boom',
        result: {
          summary: 'failed',
          writeback: {
            mode: 'bundle',
            descriptor: {
              kind: 'git_bundle',
              sha256: 'a'.repeat(64),
              sizeBytes: 10,
              location: { type: 'git_ref', ref: `refs/heads/${syntheticSecret}`, commit: '1'.repeat(40) },
            },
          },
        },
      });
      expect(JSON.stringify(failedClean.result)).not.toContain(syntheticSecret);
      expect(failedClean.result?.writeback).toBeUndefined();

      // Writable `handoff_claim` in `writebackCommitState: 'pending'` MUST reject `allowHandoffCommitted`-only completion!
      const jWbHo = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r8', nodeId: 'n1', requestId: 'req_wb_ho_r8',
        jobKind: 'handoff_claim', internalHandoffToken: 'tok_r8_wb',
        driver: 'mock', requiresWrite: true, writebackRequired: true, writebackSourceCommit: '1'.repeat(40),
        targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'wb ho' }, actor: owner,
      });
      const clWbHo = claimNextWorkerJob(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, userHome: home })!;
      markWorkerJobDispatchAdmitted(hDb, { jobId: jWbHo.id, attempt: 1, leaseId: clWbHo.envelope.leaseId, workerId: w.worker.id });
      startWorkerJobLease(hDb, { jobId: jWbHo.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clWbHo.envelope.leaseId });
      const pendWbHo = markWorkerJobWritebackPending(hDb, {
        jobId: jWbHo.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clWbHo.envelope.leaseId,
        targetRef: 'refs/heads/tekon/run_r8/n1', oldOid: '0'.repeat(40), newOid: '2'.repeat(40),
        artifactSha256: 'b'.repeat(64),
        handoffPayload: { summary: `has ${syntheticSecret}`, changedPaths: [`dir/${syntheticSecret}.txt`] },
      });
      expect(pendWbHo.writebackHandoffPayloadJson).not.toContain(syntheticSecret);
      expect(() =>
        completeWorkerJob(hDb, {
          jobId: jWbHo.id, workerId: w.worker.id, principalId: w.worker.principalId, leaseId: clWbHo.envelope.leaseId,
          status: 'completed', result: { summary: 'bypass attempt' }, allowHandoffCommitted: true,
        }),
      ).toThrow(/INVALID_WRITEBACK_COMMIT_STATE/u);

      // 5. Completed handoff omitted-evidence conflict + explicit resume workbench progression guard!
      const hoMgr = createExternalHandoffManager({
        db: pDb,
        writeQueue: createWriteQueue({ isClosed: () => pDb.isClosed() }),
        repoPath: projDir,
        dataDir: '.tekon',
      });
      const offer = await hoMgr.createOffer({
        runId: 'run_r8',
        nodeId: 'n1',
        attemptId: 'att_r8',
        nodeName: 'n1',
        requiredCapabilities: [],
        prompt: 'do work',
        contextManifest: { goal: 'test', artifacts: [] },
        ttlMs: 60_000,
      });
      const evBuf = Buffer.from('evidence-body-v1', 'utf8');
      const hoDone = await hoMgr.submitHandoff('run_r8', {
        requestId: offer.task.requestId,
        handoffToken: offer.handoffToken,
        idempotencyKey: 'idem_ho_r8',
        summary: 'completed summary',
        documentContent: 'completed doc',
        evidenceBuffers: [{ title: 'ev1', filename: 'ev1.txt', buffer: evBuf }],
      });
      expect(hoDone.task.status).toBe('completed');
      // Replaying ALREADY completed handoff with omitted evidence MUST throw HANDOFF_IDEMPOTENCY_CONFLICT!
      await expect(
        hoMgr.submitHandoff('run_r8', {
          requestId: offer.task.requestId,
          handoffToken: offer.handoffToken,
          idempotencyKey: 'idem_ho_r8',
          summary: 'completed summary',
          documentContent: 'completed doc',
          evidenceBuffers: [],
        }),
      ).rejects.toThrow(/HANDOFF_IDEMPOTENCY_CONFLICT/u);

      // Explicit `resumeOrReconcileWorkerJob` while Run is STILL paused on `awaiting_external` MUST throw HANDOFF_WORKBENCH_PROGRESSION_PENDING!
      const jHoRec = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r8', nodeId: 'n1', requestId: offer.task.requestId,
        jobKind: 'handoff_claim', internalHandoffToken: offer.handoffToken,
        driver: 'mock', targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'ho rec' }, actor: owner,
      });
      hDb.prepare(
        `update hub_worker_jobs set status = 'interrupted', handoff_commit_key = 'idem_ho_r8', handoff_commit_state = 'pending' where id = ?`,
      ).run(jHoRec.id);
      expect(() => resumeOrReconcileWorkerJob(hDb, { jobId: jHoRec.id, actor: owner })).toThrow(
        /HANDOFF_WORKBENCH_PROGRESSION_PENDING/u,
      );
      expect(getWorkerJob(hDb, jHoRec.id)!.status).toBe('interrupted');

      // 6. Malformed non-empty pricing identity sentinel: MUST NOT fall back to mock zero-cost!
      const badSan = sanitizeWorkerCompletionResult({
        summary: 'ok',
        usage: { inputTokens: 50, outputTokens: 20, driver: 'bad driver! @#', model: 'bad model $$' },
      });
      expect((badSan?.usage as Record<string, unknown>)?.driver).toBe('__INVALID_IDENTITY__');
      expect((badSan?.usage as Record<string, unknown>)?.model).toBe('__INVALID_IDENTITY__');
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r8',
        reservationId: 'wres:wjob_bad_id:a1:inv1',
        kind: 'worker_job',
        workerJobId: 'wjob_bad_id',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
      });
      expect(() =>
        settleRunBudgetEvent(pDb, {
          runId: 'run_r8',
          idempotencyKey: 'bad_id_settle',
          source: 'worker_job',
          reservationId: 'wres:wjob_bad_id:a1:inv1',
          workerJobId: 'wjob_bad_id',
          workerAttempt: 1,
          invocationId: 'inv1',
          attemptUnits: 1,
          usage: { inputTokens: 50, outputTokens: 20, driver: '__INVALID_IDENTITY__', model: '__INVALID_IDENTITY__' },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      expect(() => releaseRunBudgetReservation(pDb, 'wres:wjob_bad_id:a1:inv1')).toThrow(
        /BUDGET_RESERVATION_MISMATCH/u,
      );
      releaseWorkerBudgetReservationChecked(pDb, {
        idempotencyKey: 'rel_wjob_bad_id_r8',
        runId: 'run_r8',
        reservationId: 'wres:wjob_bad_id:a1:inv1',
        workerJobId: 'wjob_bad_id',
        workerAttempt: 1,
        invocationId: 'inv1',
      });

      // 7. Concurrent reassignment isolation with unique `reservationId` & `expectedAttempt` CAS!
      const jRea = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r8', nodeId: 'n1', jobKind: 'node_exec',
        driver: 'mock', targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'concurrent reassign' }, actor: owner,
      });
      hDb.prepare(`update hub_worker_jobs set status = 'interrupted' where id = ?`).run(jRea.id);
      const resA = `wreassign:${jRea.id}:a2:reqA`;
      const resB = `wreassign:${jRea.id}:a2:reqB`;
      createWorkerReassignIntent(hDb, {
        reservationId: resA,
        projectId: regProj.id,
        runId: 'run_r8',
        jobId: jRea.id,
        expectedAttempt: 1,
        nextAttempt: 2,
      });
      createWorkerReassignIntent(hDb, {
        reservationId: resB,
        projectId: regProj.id,
        runId: 'run_r8',
        jobId: jRea.id,
        expectedAttempt: 1,
        nextAttempt: 2,
      });
      markWorkerReassignIntentReservationState(hDb, resA, 1);
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r8', reservationId: resA, kind: 'worker_reassign',
        workerJobId: jRea.id, workerAttempt: 2, invocationId: 'reassign', reassignmentUnits: 1,
      });
      markWorkerReassignIntentReservationState(hDb, resA, 2);
      markWorkerReassignIntentReservationState(hDb, resB, 1);
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r8', reservationId: resB, kind: 'worker_reassign',
        workerJobId: jRea.id, workerAttempt: 2, invocationId: 'reassign', reassignmentUnits: 1,
      });
      markWorkerReassignIntentReservationState(hDb, resB, 2);
      const wonA = resumeInterruptedWorkerJob(hDb, {
        jobId: jRea.id, actor: owner, expectedAttempt: 1, reservationId: resA,
      });
      expect(wonA.attempt).toBe(2);
      // Concurrent Request B fails CAS and releases ONLY resB (resA stays intact!)
      expect(() =>
        resumeInterruptedWorkerJob(hDb, {
          jobId: jRea.id, actor: owner, expectedAttempt: 1, reservationId: resB,
        }),
      ).toThrow(/WORKER_JOB_ATTEMPT_CONFLICT/u);
      releaseWorkerBudgetReservationChecked(pDb, {
        idempotencyKey: `rel_${resB}`,
        runId: 'run_r8',
        reservationId: resB,
        workerJobId: jRea.id,
        workerAttempt: 2,
        invocationId: 'reassign',
      });
      // Flushing Hub outbox settles A's reassignment cleanly!
      const flRea = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flRea.settled).toBeGreaterThanOrEqual(1);
      expect(getRunBudgetSnapshot(pDb, 'run_r8')!.usage.reassignments).toBe(1);

      // 8. WIP pull cross-process lock blocks BOTH `resumeInterruptedWorkerJob` AND `rebindHubProjectPath`!
      const jWipLock = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r8', nodeId: 'n1', jobKind: 'node_exec',
        driver: 'mock', requiresWrite: true, writebackRequired: true, writebackSourceCommit: '1'.repeat(40),
        targetWorkerId: w.worker.id, crossBoundaryApproved: true, approvedWorkerId: w.worker.id,
        payload: { prompt: 'wip lock' }, actor: owner,
      });
      hDb.prepare(`update hub_worker_jobs set status = 'interrupted', assigned_worker_id = ? where id = ?`).run(w.worker.id, jWipLock.id);
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jWipLock.id, expectedAttempt: 1, expectedWorkerId: w.worker.id, lockId: 'wip_test_lock',
      });
      expect(() => resumeInterruptedWorkerJob(hDb, { jobId: jWipLock.id, actor: owner })).toThrow(
        /WORKER_JOB_WIP_PULL_IN_PROGRESS/u,
      );
      const { repoDir: otherDir } = initTestRepo();
      expect(() => rebindHubProjectPath(hDb, regProj.id, otherDir)).toThrow(/PROJECT_REBIND_BLOCKED/u);
      releaseWorkerJobWipPullLock(hDb, { jobId: jWipLock.id, lockId: 'wip_test_lock' });
      expect(getWorkerJob(hDb, jWipLock.id)!.wipPullLockId).toBeNull();

      // 9. Principal revocation releases undispatched fanout reservation (attempts stays 0, fanout returns to 0)!
      const enrRev = createWorkerEnrollment(hDb, {
        label: 'R8 Revoke Worker',
        projectIds: [regProj.id],
        trustZone: 'local-trusted',
        issuer: owner,
      });
      const wRev = redeemWorkerEnrollment(hDb, {
        code: enrRev.enrollmentCode,
        os: 'linux',
        arch: 'x64',
        hostname: 'r8-rev',
        capabilities: makeWorkerCaps({ executors: ['mock'] }),
        policySummary: summarizeWorkerPolicy(
          defaultWorkerLocalPolicy({ allowedExecutors: ['mock'], maxConcurrency: 2 }),
        ),
      });
      const jUndisp = enqueueWorkerJob(hDb, {
        projectId: regProj.id, runId: 'run_r8', nodeId: 'n1', jobKind: 'node_exec',
        driver: 'mock', targetWorkerId: wRev.worker.id, crossBoundaryApproved: true, approvedWorkerId: wRev.worker.id,
        payload: { prompt: 'undispatched revoke' }, actor: owner,
      });
      claimNextWorkerJob(hDb, { workerId: wRev.worker.id, principalId: wRev.worker.principalId, userHome: home });
      hDb.prepare('update hub_worker_jobs set budget_reservation_attempted = 2 where id = ?').run(jUndisp.id);
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r8', reservationId: `wres:${jUndisp.id}:a1:inv1`, kind: 'worker_job',
        workerJobId: jUndisp.id, workerAttempt: 1, invocationId: 'inv1', attemptUnits: 1, fanoutSlots: 1,
      });
      const attemptsBeforeRev = getRunBudgetSnapshot(pDb, 'run_r8')!.usage.attempts;
      expect(getRunBudgetSnapshot(pDb, 'run_r8')!.usage.activeFanout).toBe(1);
      revokeHubPrincipal(hDb, wRev.worker.principalId, owner);
      const flRev = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flRev.failed).toBe(0);
      expect(getRunBudgetSnapshot(pDb, 'run_r8')!.usage.activeFanout).toBe(0);
      expect(getRunBudgetSnapshot(pDb, 'run_r8')!.usage.attempts).toBe(attemptsBeforeRev);

      // 10. Durable outbox notification failure retry WITHOUT double-settling ledger!
      pDb.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
         values ('run_r8_notif', 'prj_r8', 'dem_r8', 'running', 'workflow', ?, ?)`,
      ).run(now, now);
      setRunBudgetLimits(pDb, 'run_r8_notif', { maxTokens: 10 });
      const notifRes = reserveRunBudgetSlot(pDb, {
        runId: 'run_r8_notif', reservationId: 'wres:wjob_notif:a1:inv1', kind: 'worker_job',
        workerJobId: 'wjob_notif', workerAttempt: 1, invocationId: 'inv1',
        attemptUnits: 1, fanoutSlots: 1, maxCallTokens: 5, driver: 'mock', model: 'mock-default',
      });
      expect(notifRes.allowed).toBe(true);
      hDb.transaction(() => {
        enqueueWorkerBudgetSettlementInTx(hDb, {
          idempotencyKey: 'worker_job:wjob_notif:1:inv1',
          projectId: regProj.id, runId: 'run_r8_notif', jobId: 'wjob_notif', attempt: 1,
          invocationId: 'inv1', reservationId: 'wres:wjob_notif:a1:inv1',
          source: 'worker_job', attemptUnits: 1,
          usage: { inputTokens: 8, outputTokens: 5, driver: 'mock', model: 'mock-default' },
        });
      }).immediate();
      let notifCalls = 0;
      const flNotif1 = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({
          db: pDb,
          onTripped: async () => {
            notifCalls += 1;
            throw new Error('transient SSE/push outage');
          },
        }),
      });
      expect(flNotif1.settled).toBe(1);
      expect(flNotif1.failed).toBe(1);
      expect(notifCalls).toBe(1);
      const attemptsAfter1 = getRunBudgetSnapshot(pDb, 'run_r8_notif')!.usage.attempts;
      // Second flush retries ONLY notification delivery and clears notification_pending WITHOUT re-settling!
      const flNotif2 = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({
          db: pDb,
          onTripped: async () => {
            notifCalls += 1;
          },
        }),
      });
      expect(flNotif2.processed).toBe(1);
      expect(flNotif2.settled).toBe(0);
      expect(flNotif2.failed).toBe(0);
      expect(notifCalls).toBe(2);
      expect(getRunBudgetSnapshot(pDb, 'run_r8_notif')!.usage.attempts).toBe(attemptsAfter1);
      // Third flush has ZERO pending items!
      const flNotif3 = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({ db: pDb }),
      });
      expect(flNotif3.processed).toBe(0);

      // 11. External-base-rooted chained REF_DELTA (`A(external) -> B(in-pack) -> C(in-pack)`):
      //     `resolveChainedDeltasWithExternalBases` MUST recognize B & C as in-pack and ONLY A as true external base!
      const extChainPackBody = Buffer.concat([
        Buffer.from('PACK'),
        Buffer.from([0, 0, 0, 2]),
        Buffer.from([0, 0, 0, 2]),
        encodePackHeader(7, deltaB.length),
        oidA,
        deflateSync(deltaB),
        encodePackHeader(7, deltaC.length),
        oidB,
        deflateSync(deltaC),
      ]);
      const extChainFull = Buffer.concat([
        extChainPackBody,
        createHash('sha1').update(extChainPackBody).digest(),
      ]);
      const extPre = inspectPackStreamLimitsBeforeUnpack(extChainFull, 0);
      const extResolved = resolveChainedDeltasWithExternalBases(
        extPre,
        new Map([[oidA.toString('hex'), { typeName: 'blob', content: blobA }]]),
      );
      expect(extResolved.inPackOids.has(oidB.toString('hex'))).toBe(true);
      expect(extResolved.trueExternalBaseOids.size).toBe(1);
      expect(extResolved.trueExternalBaseOids.has(oidA.toString('hex'))).toBe(true);

      // 12. Missing `.idx` in `confirmedPacks` MUST throw WRITEBACK_STAGING_OWNERSHIP_UNPROVEN without deleting `.pack` or marker!
      const missIdxRepo = initTestRepo().repoDir;
      const missPackDir = join(missIdxRepo, '.git', 'objects', 'pack');
      mkdirSync(missPackDir, { recursive: true });
      const fakeBase = `pack-${'a'.repeat(40)}`;
      writeFileSync(join(missPackDir, `${fakeBase}.pack`), Buffer.from('PACK'));
      writeFileSync(
        join(missIdxRepo, '.git', 'tekon-wb-staging.json'),
        JSON.stringify({
          phase: 'installed',
          targetRef: 'refs/heads/tekon/run_miss/n1',
          oldOid: '0'.repeat(40),
          tipOid: '1'.repeat(40),
          confirmedPacks: [`${fakeBase}.pack`, `${fakeBase}.idx`],
        }),
      );
      await expect(withRepoWritebackLock(missIdxRepo, async () => {})).rejects.toThrow(
        /WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u,
      );
      expect(existsSync(join(missPackDir, `${fakeBase}.pack`))).toBe(true);
      expect(existsSync(join(missIdxRepo, '.git', 'tekon-wb-staging.json'))).toBe(true);

      // 13. Redaction-only token (`wrk_...`) AND non-string driver/model MUST NEVER leak or fall back to mock!
      const wrkTok = `wrk_${'Z'.repeat(32)}`;
      const sanWrk = sanitizeWorkerCompletionResult({
        summary: 'ok',
        usage: { inputTokens: 50, outputTokens: 20, driver: 42 as unknown as string, model: wrkTok },
        writeback: {
          mode: 'bundle',
          descriptor: {
            kind: 'git_bundle',
            sha256: 'c'.repeat(64),
            sizeBytes: 12,
            location: { type: 'git_ref', ref: `refs/heads/${wrkTok}`, commit: '1'.repeat(40) },
          },
        },
      });
      expect(JSON.stringify(sanWrk)).not.toContain(wrkTok);
      expect((sanWrk?.usage as Record<string, unknown>)?.driver).toBe('__INVALID_IDENTITY__');
      expect((sanWrk?.usage as Record<string, unknown>)?.model).toBe('__INVALID_IDENTITY__');
      // Formal `hub_worker_artifact` location is preserved cleanly
      const sanFormal = sanitizeWorkerCompletionResult({
        summary: 'ok',
        writeback: {
          mode: 'bundle',
          descriptor: {
            kind: 'git_bundle',
            sha256: 'd'.repeat(64),
            sizeBytes: 20,
            location: { type: 'hub_worker_artifact', artifactId: 'wart_123456' },
          },
        },
      });
      expect(
        ((sanFormal?.writeback as Record<string, unknown>)?.descriptor as Record<string, unknown>)?.location,
      ).toEqual({ type: 'hub_worker_artifact', artifactId: 'wart_123456' });

      // 14. Continuous multi-chunk newline-free secret MUST suppress trailing continuation in BOTH ACP & Worker redactors!
      const contAcpOut: string[] = [];
      const contAcp = createAcpDeltaRedactor((l) => contAcpOut.push(l));
      contAcp.push(`${'a'.repeat(4050)} sk-ant-api03-${'Q'.repeat(40)}`);
      contAcp.push(`TRAILING_SECRET_TAIL_999999`);
      contAcp.flush();
      expect(contAcpOut.join('')).not.toContain('TRAILING_SECRET_TAIL_999999');

      const contStreamOut: string[] = [];
      const contStream = createStreamingLineRedactor((l) => contStreamOut.push(l));
      contStream.push(`${'a'.repeat(4050)} sk-ant-api03-${'Q'.repeat(40)}`);
      contStream.push(`TRAILING_SECRET_TAIL_999999`);
      contStream.flush();
      expect(contStreamOut.join('')).not.toContain('TRAILING_SECRET_TAIL_999999');

      // 15. Fact 3 stale attempt_generation rejection even when branch/commit/base match and lock is null!
      pDb.prepare(`update nodes set attempt_generation = 2, branch_name = 'tekon/run_r8/n1', commit_sha = ?, remote_base_sha = ?, pending_writeback_job_id = null where id = 'n1' and run_id = 'run_r8'`).run('3'.repeat(40), '1'.repeat(40));
      expect(() =>
        commitRemoteNodeWritebackAndHandoff(pDb, {
          runId: 'run_r8',
          nodeId: 'n1',
          jobId: 'wjob_gen1',
          attemptGeneration: 1,
          branchName: 'tekon/run_r8/n1',
          headCommitSha: '3'.repeat(40),
          baseCommitSha: '1'.repeat(40),
        }),
      ).toThrow(/WRITEBACK_STALE_GENERATION/u);

      // 16. Dead-PID WIP pull lock crash recovery + reassignment intent mutual exclusion + Poll/Revoke proof!
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jWipLock.id,
        expectedAttempt: 1,
        expectedWorkerId: w.worker.id,
        lockId: 'wip_dead_pid',
        ownerPid: 9999999, // dead PID
        targetRef: 'refs/heads/tekon/wip/run_r8/n1',
        oldOid: '0'.repeat(40),
        newOid: '4'.repeat(40),
        artifactId: 'wart_wip_1',
      });
      pDb.prepare(`update nodes set pending_writeback_job_id = ? where id = 'n1' and run_id = 'run_r8'`).run(`wip_pull:${jWipLock.id}:wip_dead_pid`);
      const recWip = await reconcileStaleWipPullLock(hDb, {
        jobId: jWipLock.id,
        repoPath: projDir,
        projDb: pDb,
      });
      expect(recWip.reconciled).toBe(true);
      expect(getWorkerJob(hDb, jWipLock.id)!.wipPullLockId).toBeNull();
      const nodeLockAfter = pDb.prepare(`select pending_writeback_job_id from nodes where id = 'n1' and run_id = 'run_r8'`).get() as { pending_writeback_job_id: string | null };
      expect(nodeLockAfter.pending_writeback_job_id).toBeNull();

      // Active reassignment intent with live PID MUST NOT be aborted by startup/periodic sweeper;
      // dead PID intent IS aborted and blocks stale `resumeInterruptedWorkerJob`!
      createWorkerReassignIntent(hDb, {
        reservationId: 'wreassign:live:a2:1',
        projectId: regProj.id,
        runId: 'run_r8',
        jobId: jWipLock.id,
        expectedAttempt: 1,
        nextAttempt: 2,
        ownerPid: process.pid,
      });
      expect(abortWorkerReassignIntent(hDb, 'wreassign:live:a2:1', { onlyIfDeadOrExpired: true })).toBe(false);
      createWorkerReassignIntent(hDb, {
        reservationId: 'wreassign:dead:a2:2',
        projectId: regProj.id,
        runId: 'run_r8',
        jobId: jWipLock.id,
        expectedAttempt: 1,
        nextAttempt: 2,
        ownerPid: 9999999,
      });
      expect(abortWorkerReassignIntent(hDb, 'wreassign:dead:a2:2', { onlyIfDeadOrExpired: true })).toBe(true);
      expect(() =>
        resumeInterruptedWorkerJob(hDb, {
          jobId: jWipLock.id,
          actor: owner,
          expectedAttempt: 1,
          reservationId: 'wreassign:dead:a2:2',
        }),
      ).toThrow(/WORKER_REASSIGN_INTENT_ABORTED/u);

      // Interleaved Poll CAS checked release + Principal revoke release outbox settles cleanly via `run_budget_releases`!
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r8',
        reservationId: 'wres:wjob_interleave:a1:inv1',
        kind: 'worker_job',
        workerJobId: 'wjob_interleave',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
      });
      releaseWorkerBudgetReservationChecked(pDb, {
        idempotencyKey: 'worker_release:wjob_interleave:1:inv1',
        runId: 'run_r8',
        reservationId: 'wres:wjob_interleave:a1:inv1',
        workerJobId: 'wjob_interleave',
        workerAttempt: 1,
        invocationId: 'inv1',
      });
      hDb.transaction(() => {
        enqueueWorkerBudgetSettlementInTx(hDb, {
          idempotencyKey: 'worker_release:wjob_interleave:1:inv1',
          projectId: regProj.id,
          runId: 'run_r8',
          jobId: 'wjob_interleave',
          attempt: 1,
          invocationId: 'inv1',
          reservationId: 'wres:wjob_interleave:a1:inv1',
          source: 'release_reservation',
          attemptUnits: 0,
          usage: null,
        });
      }).immediate();
      const flInterleave = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flInterleave.settled).toBe(1);
      expect(flInterleave.failed).toBe(0);

      // Frozen `__INTERRUPT__` outbox reason survives subsequent budget tightening without mismatch!
      pDb.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
         values ('run_r8_int_freeze', 'prj_r8', 'dem_r8', 'running', 'workflow', ?, ?)`,
      ).run(now, now);
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r8_int_freeze',
        reservationId: 'wres:wjob_freeze:a1:inv1',
        kind: 'worker_job',
        workerJobId: 'wjob_freeze',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
      });
      hDb.transaction(() => {
        enqueueWorkerBudgetSettlementInTx(hDb, {
          idempotencyKey: 'worker_job:wjob_freeze:1:inv1',
          projectId: regProj.id,
          runId: 'run_r8_int_freeze',
          jobId: 'wjob_freeze',
          attempt: 1,
          invocationId: 'inv1',
          reservationId: 'wres:wjob_freeze:a1:inv1',
          source: 'worker_job',
          attemptUnits: 1,
          usage: null,
          unknownReason: '__INTERRUPT__',
        });
      }).immediate();
      const flFrz1 = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flFrz1.settled).toBe(1);
      // Simulate crash before Hub acked `settled_at`, then tighten budget to `maxTokens: 100` -> replay MUST NOT mismatch!
      hDb.prepare(`update hub_worker_budget_outbox set settled_at = null where idempotency_key = 'worker_job:wjob_freeze:1:inv1'`).run();
      setRunBudgetLimits(pDb, 'run_r8_int_freeze', { maxTokens: 100 });
      const flFrz2 = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flFrz2.settled).toBe(1);
      expect(flFrz2.failed).toBe(0);

      // CommandGateway emits `onOutputActivity` on raw newline-free chunks!
      let gwActivity = 0;
      const gw = createCommandGateway();
      const gwOut = makeTmpDir('tekon-gw-act-');
      const gwRes = await gw.run({
        command: {
          tool: 'printf',
          args: ['chunk_without_newline'],
        },
        cwd: gwOut,
        outputDir: gwOut,
        policy: { allow: [{ tool: 'printf', args: ['chunk_without_newline'] }], deny: [], requiresHumanApproval: [], cwdScope: [gwOut], network: 'disabled' },
        onOutputActivity: () => { gwActivity += 1; },
      });
      expect(gwRes.status, JSON.stringify(gwRes)).toBe('executed');
      expect(gwActivity).toBeGreaterThanOrEqual(1);
    } finally {
      hDb.close();
      pDb.close();
    }
  });

  it('closes all R9 root-cause regressions: WIP live-PID & fail-closed reconcile, handoff evidence & manual rollback, redaction-only nested/default identity, orphan .rev pack preservation, unclosed long-line redaction, zero-attempt lease expiry, reassign abort-outbox recovery, sync interrupt freeze, post-exec store failure usage, and production Codex adapter with Worker storage layout', async () => {
    const root = makeTmpDir('tekon-r9-reg-');
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    const hDb = openHubDatabase({ userHome: home });
    const projDbDir = join(repo, '.tekon');
    mkdirSync(projDbDir, { recursive: true });
    const pDb = openTekonDatabase({ filename: join(projDbDir, 'tekon.sqlite') });
    migrateDatabase(pDb);
    const owner = createOwnerLocalPrincipal();
    const now = new Date().toISOString();

    try {
      const regProj = addHubProject(hDb, { name: 'R9 Proj', repoPath: repo });
      const enr = createWorkerEnrollment(hDb, {
        label: 'r9-worker',
        trustZone: 'lan',
        issuer: owner,
        projectIds: [regProj.id],
      });
      const w = redeemWorkerEnrollment(hDb, {
        code: enr.enrollmentCode,
        os: 'linux',
        arch: 'x64',
        hostname: 'r9-host',
        userHome: home,
        capabilities: makeWorkerCaps({ executors: ['mock', 'codex', 'claude-code'] }),
        policySummary: summarizeWorkerPolicy(
          defaultWorkerLocalPolicy({ allowedExecutors: ['mock', 'codex', 'claude-code'], maxConcurrency: 4 }),
        ),
      });

      pDb.prepare(`insert into demands (id, title, body, created_at) values ('dem_r9', 'r9', 'r9', ?)`).run(now);
      pDb.prepare(`insert into projects (id, name, repo_path, created_at) values (?, 'R9 Proj', ?, ?)`).run(regProj.id, repo, now);
      pDb.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, kind, source_commit, created_at, updated_at)
         values ('run_r9', ?, 'dem_r9', 'running', 'workflow', ?, ?, ?)`,
      ).run(regProj.id, baseSha, now, now);
      pDb.prepare(
        `insert into phases (id, run_id, name, phase_order, status, created_at, updated_at)
         values ('ph_r9', 'run_r9', 'dev', 0, 'running', ?, ?)`,
      ).run(now, now);
      pDb.prepare(
        `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
         values ('n1', 'run_r9', 'ph_r9', 'coder', 'running', 'worktree', 1, 0, '[]', '[]', '[]', '[]', ?, ?)`,
      ).run(now, now);

      // 1. R4-01 & R4-13: Active PID WIP lock stays alive past TTL; fail-closed reconcile preserves lock when repo unavailable; Core rejectHandoff rejects under node WIP lock!
      const jWip = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n1',
        jobKind: 'node_exec',
        driver: 'mock',
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: baseSha,
        writebackAttemptGeneration: 1,
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'wip' },
        actor: owner,
      });
      claimNextWorkerJob(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, userHome: home });
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jWip.id,
        expectedAttempt: 1,
        expectedWorkerId: w.worker.id,
        lockId: 'wip_live_pid',
        ownerPid: process.pid,
        ttlMs: 10_000,
        targetRef: 'refs/heads/tekon/wip/run_r9/n1',
        oldOid: '0'.repeat(40),
        newOid: baseSha,
        artifactId: 'wart_1',
      });
      const liveWipJob = getWorkerJob(hDb, jWip.id)!;
      expect(isWorkerJobWipPullLockAlive(liveWipJob, Date.now() + 600_000)).toBe(true);

      // Core `rejectHandoff` MUST fail with WRITEBACK_COMMIT_PENDING while node holds WIP lock!
      const hoMgr = createExternalHandoffManager({
        db: pDb,
        writeQueue: createWriteQueue(),
        repoPath: repo,
      });
      const offerLock = await hoMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n1',
        nodeName: 'Node 1',
        attemptId: 'att_r9_1',
        requiredCapabilities: [],
        prompt: 'implement',
        contextManifest: {},
        ttlMs: 60_000,
      });
      pDb.prepare(`update nodes set pending_writeback_job_id = ? where id = 'n1' and run_id = 'run_r9'`).run(
        `wip_pull:${jWip.id}:wip_live_pid`,
      );
      await expect(
        hoMgr.rejectHandoff('run_r9', { requestId: offerLock.task.requestId, reason: 'try reject during wip' }),
      ).rejects.toThrow(/WRITEBACK_COMMIT_PENDING/u);

      // Mark pending reconcile -> unavailable repo path MUST fail closed (preserve lock + OIDs + project node lock)!
      markWorkerJobWipPullPendingReconcile(hDb, { jobId: jWip.id, lockId: 'wip_live_pid' });
      const recMissing = await reconcileStaleWipPullLock(hDb, {
        jobId: jWip.id,
        repoPath: join(root, 'missing-repo'),
        projDb: pDb,
      });
      expect(recMissing.reconciled).toBe(false);
      expect(getWorkerJob(hDb, jWip.id)!.wipPullLockId).toBe('wip_live_pid');
      expect(
        (pDb.prepare(`select pending_writeback_job_id from nodes where id = 'n1' and run_id = 'run_r9'`).get() as {
          pending_writeback_job_id: string | null;
        }).pending_writeback_job_id,
      ).toBe(`wip_pull:${jWip.id}:wip_live_pid`);

      // Once repo IS available, reconcile verifies ref (oldOid === 0000... -> rolled_back), clears both locks!
      const recOk = await reconcileStaleWipPullLock(hDb, {
        jobId: jWip.id,
        repoPath: repo,
        projDb: pDb,
      });
      expect(recOk).toEqual({ reconciled: true, outcome: 'rolled_back' });
      expect(getWorkerJob(hDb, jWip.id)!.wipPullLockId).toBeNull();
      expect(
        (pDb.prepare(`select pending_writeback_job_id from nodes where id = 'n1' and run_id = 'run_r9'`).get() as {
          pending_writeback_job_id: string | null;
        }).pending_writeback_job_id,
      ).toBeNull();

      // 2. R4-03: submitted recovery ignores stale old evidence; duplicate-byte buffers deduplicate identically;
      //    manual handoff without idempotencyKey rolls back cleanly on interleaved node lock!
      const offerDup = await hoMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n1',
        nodeName: 'Node 1',
        attemptId: 'att_r9_dup',
        requiredCapabilities: [],
        prompt: 'dup ev',
        contextManifest: {},
        ttlMs: 60_000,
      });
      const dupBytes = Buffer.from('identical-evidence-payload', 'utf8');
      const dupFirst = await hoMgr.submitHandoff('run_r9', {
        requestId: offerDup.task.requestId,
        handoffToken: offerDup.handoffToken,
        idempotencyKey: 'idem_dup_1',
        summary: 'dup summary',
        evidenceBuffers: [
          { title: 'file-a', filename: 'a.txt', buffer: dupBytes },
          { title: 'file-b', filename: 'b.txt', buffer: Buffer.from(dupBytes) },
        ],
      });
      expect(dupFirst.evidenceItems).toHaveLength(1);
      const dupReplay = await hoMgr.submitHandoff('run_r9', {
        requestId: offerDup.task.requestId,
        handoffToken: offerDup.handoffToken,
        idempotencyKey: 'idem_dup_1',
        summary: 'dup summary',
        evidenceBuffers: [
          { title: 'file-a', filename: 'a.txt', buffer: dupBytes },
          { title: 'file-b', filename: 'b.txt', buffer: Buffer.from(dupBytes) },
        ],
      });
      expect(dupReplay.evidenceItems).toHaveLength(1);
      expect(dupReplay.evidenceItems[0]!.id).toBe(dupFirst.evidenceItems[0]!.id);

      // Submitted recovery with empty frozen SHA list and stale evidence row returns [] (NOT stale row!)
      const offerSub = await hoMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n1',
        nodeName: 'Node 1',
        attemptId: 'att_r9_sub',
        requiredCapabilities: [],
        prompt: 'sub rec',
        contextManifest: {},
        ttlMs: 60_000,
      });
      pDb.prepare(
        `update external_tasks set status = 'submitted', idempotency_key = 'idem_empty_sub', summary = 'empty ev', result_json = ? where request_id = ?`,
      ).run(JSON.stringify({ summary: 'empty ev', __verifiedEvidenceSha256s: [] }), offerSub.task.requestId);
      const extSubRow = pDb
        .prepare('select id from external_tasks where request_id = ?')
        .get(offerSub.task.requestId) as { id: string };
      pDb.prepare(
        `insert into evidence_items (id, run_id, node_id, external_task_id, kind, title, file_path, mime_type, size_bytes, sha256, created_at)
         values ('ev_stale_old', 'run_r9', 'n1', ?, 'log', 'stale', 'stale.txt', 'text/plain', 3, ?, ?)`,
      ).run(extSubRow.id, createHash('sha256').update('old').digest('hex'), now);
      const subRec = await hoMgr.submitHandoff('run_r9', {
        requestId: offerSub.task.requestId,
        handoffToken: offerSub.handoffToken,
        idempotencyKey: 'idem_empty_sub',
        summary: 'empty ev',
        evidenceBuffers: [],
      });
      expect(subRec.evidenceItems).toHaveLength(0);

      // Manual handoff (no idempotencyKey) interleaved with node lock rolls back cleanly from submitted -> offered!
      const offerMan = await hoMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n1',
        nodeName: 'Node 1',
        attemptId: 'att_r9_man',
        requiredCapabilities: [],
        prompt: 'manual',
        contextManifest: {},
        ttlMs: 60_000,
      });
      pDb.exec(`
        create trigger inject_wip_lock_mid_manual after update of status on external_tasks
        when NEW.status = 'submitted' and NEW.request_id = '${offerMan.task.requestId}'
        begin
          update nodes set pending_writeback_job_id = 'wip_pull:interleave:1' where id = 'n1' and run_id = 'run_r9';
        end;
      `);
      await expect(
        hoMgr.submitHandoff('run_r9', {
          requestId: offerMan.task.requestId,
          handoffToken: offerMan.handoffToken,
          summary: 'manual summary',
        }),
      ).rejects.toThrow(/HANDOFF_INVALID_STATE/u);
      pDb.exec('drop trigger inject_wip_lock_mid_manual');
      pDb.prepare(`update nodes set pending_writeback_job_id = null where id = 'n1' and run_id = 'run_r9'`).run();
      expect(hoMgr.getTask('run_r9', offerMan.task.requestId)?.status).toBe('offered');
      const manRetry = await hoMgr.submitHandoff('run_r9', {
        requestId: offerMan.task.requestId,
        handoffToken: offerMan.handoffToken,
        summary: 'manual summary',
      });
      expect(manRetry.task.status).toBe('completed');

      // 3. R4-04 & R4-18: Redaction-only `wrk_` token stripped in nested writeback.artifactId AND default payload.model;
      //    non-string default payload.model (`['codex']`) NEVER falls back to mock-default!
      const syntheticWrk = `wrk_${'a'.repeat(40)}`;
      const cleanNested = sanitizeWorkerCompletionResult({
        summary: 'ok',
        writeback: {
          mode: 'bundle',
          artifactId: syntheticWrk,
          baseCommit: baseSha,
          headCommit: baseSha,
        },
      });
      expect((cleanNested?.writeback as Record<string, unknown> | undefined)?.artifactId).toBeUndefined();
      expect(JSON.stringify(cleanNested)).not.toContain(syntheticWrk);
      expect(
        resolveEffectivePricingIdentity({ jobDriver: 'mock', jobPayloadModel: ['codex'] }),
      ).toEqual({ driver: 'mock', model: '__INVALID_IDENTITY__', invalid: true });
      expect(
        resolveEffectivePricingIdentity({ jobDriver: 'codex', jobPayloadModel: syntheticWrk }),
      ).toEqual({ driver: 'codex', model: '__INVALID_IDENTITY__', invalid: true });

      // 4. R4-08: Installed staging marker with disk having ONLY `.rev` left MUST throw OWNERSHIP_UNPROVEN & preserve `.rev` + marker!
      const revOnlyRepo = makeTmpDir('tekon-r9-revonly-');
      git(revOnlyRepo, ['init', '-b', 'main']);
      writeFileSync(join(revOnlyRepo, 'f.txt'), 'hi\n');
      git(revOnlyRepo, ['add', '.']);
      git(revOnlyRepo, ['commit', '-m', 'init']);
      const revPackDir = join(revOnlyRepo, '.git', 'objects', 'pack');
      mkdirSync(revPackDir, { recursive: true });
      const fakeBase = `pack-${'c'.repeat(40)}`;
      writeFileSync(join(revPackDir, `${fakeBase}.rev`), Buffer.from('RIDX0001'));
      const revMarkerPath = join(revOnlyRepo, '.git', 'tekon-wb-staging.json');
      writeFileSync(
        revMarkerPath,
        JSON.stringify({
          phase: 'installed',
          targetRef: 'refs/heads/tekon/run_r9rev/n1',
          oldOid: '0'.repeat(40),
          tipOid: '1'.repeat(40),
          confirmedPacks: [`${fakeBase}.pack`, `${fakeBase}.idx`, `${fakeBase}.rev`],
        }),
      );
      await expect(
        withRepoWritebackLock(revOnlyRepo, async () => 'should-fail'),
      ).rejects.toThrow(/WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);
      expect(existsSync(join(revPackDir, `${fakeBase}.rev`))).toBe(true);
      expect(existsSync(revMarkerPath)).toBe(true);

      // 5. R4-11: Abandoned quarantine directories under failed/ and work/ are recovered when owner PID is dead!
      const qHome = makeTmpDir('tekon-r9-quar-');
      const qWorkRoot = join(qHome, '.tekon', 'worker', 'work');
      const qDir = join(qWorkRoot, '.tekon-cleanup-quarantine', 'q-999999999-1000-aabbccdd', 'target');
      mkdirSync(qDir, { recursive: true });
      writeFileSync(
        join(qDir, '.tekon-owner.json'),
        JSON.stringify({ pid: 999_999_999, jobId: 'wjob_q1', attempt: 1 }),
      );
      const qClean = cleanupWorkerLocalDirs({ userHome: qHome });
      expect(qClean.removedOrphanWork.some((x) => x.startsWith('quarantine:'))).toBe(true);
      expect(existsSync(qDir)).toBe(false);

      // 6. R4-12: Unclosed long quoted field across >4096 chars NEVER leaks secret tail in ACP or Worker redactors!
      const acpOut: string[] = [];
      const acpRed = createAcpDeltaRedactor((l) => acpOut.push(l));
      acpRed.push(`token="${'x'.repeat(4200)}`);
      acpRed.push(`SECRET_TAIL_999"\n`);
      acpRed.flush();
      expect(acpOut.join('\n')).not.toContain('SECRET_TAIL_999');
      expect(acpOut.join('\n')).toContain('[REDACTED:OVERSIZED_UNTERMINATED_LINE]');

      const wrkOut: string[] = [];
      const wrkRed = createStreamingLineRedactor((l) => wrkOut.push(l));
      wrkRed.push(`token="${'x'.repeat(4200)}`);
      wrkRed.push(`SECRET_TAIL_999"\n`);
      wrkRed.flush();
      expect(wrkOut.join('\n')).not.toContain('SECRET_TAIL_999');
      expect(wrkOut.join('\n')).toContain('[REDACTED:OVERSIZED_UNTERMINATED_LINE]');

      // 7. R4-14: Undispatched leased job with budget_reservation_attempted=0 expiring does NOT enqueue phantom outbox!
      const jNoRes = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n1',
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'no res' },
        actor: owner,
      });
      claimNextWorkerJob(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, userHome: home });
      sweepExpiredWorkerLeases(hDb, Date.now() + 120_000);
      expect(
        hDb.prepare('select 1 from hub_worker_budget_outbox where job_id = ?').get(jNoRes.id),
      ).toBeUndefined();

      // 8. R4-15: Aborted reassign intent with `enqueueReleaseOutbox: true` recovers project reservation cleanly;
      //    Core `resumeInterruptedWorkerJob` rejects project-bound job without matching pending intent!
      expect(() =>
        resumeInterruptedWorkerJob(hDb, {
          jobId: jNoRes.id,
          actor: owner,
          reservationId: 'wreassign:missing:a2:x',
        }),
      ).toThrow(/WORKER_REASSIGN_INTENT_MISSING/u);
      const abResId = `wreassign:${jNoRes.id}:a2:abort1`;
      createWorkerReassignIntent(hDb, {
        reservationId: abResId,
        projectId: regProj.id,
        runId: 'run_r9',
        jobId: jNoRes.id,
        expectedAttempt: 1,
        nextAttempt: 2,
        ttlMs: 1_000,
        ownerPid: 999_999_999,
      });
      markWorkerReassignIntentReservationState(hDb, abResId, 1);
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r9',
        reservationId: abResId,
        kind: 'worker_reassign',
        workerJobId: jNoRes.id,
        workerAttempt: 2,
        invocationId: 'reassign',
        reassignmentUnits: 1,
      });
      markWorkerReassignIntentReservationState(hDb, abResId, 2);
      expect(
        abortWorkerReassignIntent(hDb, abResId, { onlyIfDeadOrExpired: true, enqueueReleaseOutbox: true }),
      ).toBe(true);
      expect(getWorkerReassignIntentStatus(hDb, abResId)).toBe('aborted');
      // Even if immediate release had failed, flushing durable outbox releases reservation cleanly!
      const pDbWsId = (pDb.prepare('select workspace_db_id from project_instance_meta where id = 1').get() as { workspace_db_id: string }).workspace_db_id;
      hDb.prepare('update hub_worker_jobs set workspace_db_id = ?, owner_workspace_db_id = ? where id = ?').run(pDbWsId, pDbWsId, jNoRes.id);
      const flAb = await flushPendingWorkerBudgetOutbox(hDb, { resolveProjectDb: async () => ({ db: pDb }) });
      expect(flAb.failed).toBe(0);
      expect(getRunBudgetSnapshot(pDb, 'run_r9')!.usage.reservedReassignments).toBe(0);

      // 9. R4-19: Sync `settleInterruptedWorkerJobsBudget` freezes reason BEFORE settling so later budget tightening never drifts!
      const jSync = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n1',
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        workspaceDbId: pDbWsId,
        payload: { prompt: 'sync freeze' },
        actor: owner,
      });
      heartbeatWorker(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        activeJobs: 0,
      });
      const clSync = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: home,
      })!;
      markWorkerJobDispatchAdmitted(hDb, {
        jobId: jSync.id,
        attempt: 1,
        leaseId: clSync.envelope.leaseId,
        workerId: w.worker.id,
      });
      reserveRunBudgetSlot(pDb, {
        runId: 'run_r9',
        reservationId: `wres:${jSync.id}:a1:inv1`,
        kind: 'worker_job',
        workerJobId: jSync.id,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
      });
      startWorkerJobLease(hDb, {
        jobId: jSync.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clSync.envelope.leaseId,
      });
      settleInterruptedWorkerJobsBudget(hDb, [jSync.id]);
      // Simulate Hub ack lost before settled_at written, then tighten maxTokens=100 -> replay MUST succeed without mismatch!
      hDb.prepare(`update hub_worker_budget_outbox set settled_at = null where idempotency_key = ?`).run(
        `worker_job:${jSync.id}:1:inv1`,
      );
      setRunBudgetLimits(pDb, 'run_r9', { maxTokens: 100 });
      const flSyncReplay = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({ db: pDb }),
      });
      expect(flSyncReplay.failed).toBe(0);
      expect(flSyncReplay.settled).toBe(1);

      // 10. R4-17 & R4-22: Production Codex Adapter with Worker's `<workDir>/storage/.tekon/runs/<runId>/<nodeId>` layout
      //     reaches CommandGateway cleanly in BOTH readOnlyWorkspace=true and false, AND preserves 70 tokens when
      //     general artifact store `writeArtifact()` throws `STORE_FAILED`!
      const codexWorkDir = makeTmpDir('tekon-r9-codex-');
      const codexWs = join(codexWorkDir, 'workspace');
      const codexStorage = join(codexWorkDir, 'storage');
      const codexOut = join(codexStorage, '.tekon', 'runs', 'run_r9_codex', 'n_codex');
      mkdirSync(codexWs, { recursive: true });
      mkdirSync(codexOut, { recursive: true });
      let gwCalls = 0;
      const fakeCodexGateway = {
        run: async () => {
          gwCalls += 1;
          const stdoutPath = join(codexOut, 'codex.stdout.log');
          const stderrPath = join(codexOut, 'codex.stderr.log');
          const jsonl = [
            JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex output body' } }),
            JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 20 } }),
          ].join('\n');
          writeFileSync(stdoutPath, jsonl);
          writeFileSync(stderrPath, '');
          return {
            status: 'executed' as const,
            exitCode: 0,
            durationMs: 10,
            stdout: jsonl,
            stderr: '',
            stdoutPath,
            stderrPath,
            timedOut: false,
            cancelled: false,
          };
        },
      };
      const codexResolver = createProviderAdapterResolver({
        repoPath: codexWs,
        defaultDriver: 'codex',
        artifactOutputRoots: [codexStorage],
        gateway: fakeCodexGateway as unknown as ReturnType<typeof createCommandGateway>,
      });
      const codexAdapter = codexResolver.resolve('codex').adapter;

      pDb.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
         values ('run_r9_codex', ?, 'dem_r9', 'running', 'workflow', ?, ?)`,
      ).run(regProj.id, now, now);
      for (const ro of [true, false]) {
        const res = await codexAdapter.runAgent({
          roleConfig: { role: 'coder', name: 'coder' },
          prompt: 'hello codex',
          worktreeLease: {
            id: 'wl1',
            runId: 'run_r9_codex',
            nodeId: 'n_codex',
            role: 'coder',
            repoPath: codexWs,
            branchName: 'main',
            worktreePath: codexWs,
            baseHead: 'HEAD',
            createdAt: now,
          },
          outputDir: codexOut,
          commandPolicy: { allow: [], deny: [], requiresHumanApproval: [], cwdScope: [codexWs], network: 'disabled' },
          runContext: { runId: 'run_r9_codex', nodeId: 'n_codex', projectId: regProj.id },
          readOnlyWorkspace: ro,
          allowGeneralFallback: true,
        });
        expect(res.exitCode).toBe(0);
        expect(res.tokenUsage).toMatchObject({ inputTokens: 50, outputTokens: 20 });
      }
      expect(gwCalls).toBe(2);
      expect(existsSync(join(codexWs, '.tekon'))).toBe(false);

      // R4-17: Post-exec general output `writeArtifact()` throws STORE_FAILED -> runAgentWithStepEvents STILL settles 70 tokens!
      const failingStore = {
        writeArtifact: async () => {
          throw new Error('STORE_FAILED');
        },
        readArtifact: async () => null,
        listArtifacts: async () => [],
      };
      await expect(
        runAgentWithStepEvents(
          codexAdapter,
          {
            roleConfig: { role: 'coder', name: 'coder' },
            prompt: 'fail store after usage',
            worktreeLease: {
              id: 'wl2',
              runId: 'run_r9_codex',
              nodeId: 'n_codex',
              role: 'coder',
              repoPath: codexWs,
              branchName: 'main',
              worktreePath: codexWs,
              baseHead: 'HEAD',
              createdAt: now,
            },
            outputDir: codexOut,
            commandPolicy: { allow: [], deny: [], requiresHumanApproval: [], cwdScope: [codexWs], network: 'disabled' },
            runContext: { runId: 'run_r9_codex', nodeId: 'n_codex', projectId: regProj.id },
            artifactStore: failingStore as unknown as import('../../src/index.js').ArtifactStore,
            requiredArtifactTypes: ['design-doc'],
            readOnlyWorkspace: true,
            allowGeneralFallback: true,
          },
          {
            runId: 'run_r9_codex',
            nodeId: 'n_codex',
            role: 'coder',
            promptSummary: 'store fail',
          },
          async () => {},
          {
            reserve: (inp) => reserveRunBudgetSlot(pDb, inp),
            settle: (inp) => settleRunBudgetEvent(pDb, inp),
            release: (id) => releaseRunBudgetReservation(pDb, id),
          },
        ),
      ).rejects.toThrow(/STORE_FAILED/u);
      const codexSnap = getRunBudgetSnapshot(pDb, 'run_r9_codex')!;
      expect(codexSnap.usage.attempts).toBe(1);
      expect(codexSnap.usage.tokens).toBe(70);
      expect(codexSnap.usage.unknownTokensCount).toBe(0);

      // 11. R10 regressions:
      // 11a. R4-17: Frozen Error AND primitive string throws from writeArtifact() MUST STILL preserve 70 tokens!
      for (const thrownVal of [Object.freeze(new Error('STORE_FAILED_FROZEN')), 'STORE_FAILED_STR']) {
        const failStoreVariant = {
          writeArtifact: async () => {
            throw thrownVal;
          },
          readArtifact: async () => null,
          listArtifacts: async () => [],
        };
        const tokensBefore = getRunBudgetSnapshot(pDb, 'run_r9_codex')!.usage.tokens;
        await expect(
          runAgentWithStepEvents(
            codexAdapter,
            {
              roleConfig: { role: 'coder', name: 'coder' },
              prompt: 'fail store frozen/string',
              worktreeLease: {
                id: 'wl_f',
                runId: 'run_r9_codex',
                nodeId: 'n_codex',
                role: 'coder',
                repoPath: codexWs,
                branchName: 'main',
                worktreePath: codexWs,
                baseHead: 'HEAD',
                createdAt: now,
              },
              outputDir: codexOut,
              commandPolicy: { allow: [], deny: [], requiresHumanApproval: [], cwdScope: [codexWs], network: 'disabled' },
              runContext: { runId: 'run_r9_codex', nodeId: 'n_codex', projectId: regProj.id },
              artifactStore: failStoreVariant as unknown as import('../../src/index.js').ArtifactStore,
              requiredArtifactTypes: ['design-doc'],
              readOnlyWorkspace: true,
              allowGeneralFallback: true,
            },
            { runId: 'run_r9_codex', nodeId: 'n_codex', role: 'coder', promptSummary: 'frozen' },
            async () => {},
            {
              reserve: (inp) => reserveRunBudgetSlot(pDb, inp),
              settle: (inp) => settleRunBudgetEvent(pDb, inp),
              release: (id) => releaseRunBudgetReservation(pDb, id),
            },
          ),
        ).rejects.toThrow(/STORE_FAILED/u);
        expect(getRunBudgetSnapshot(pDb, 'run_r9_codex')!.usage.tokens).toBe(tokensBefore + 70);
      }

      // 11b. R4-18: Explicit `null` model & reserved `__INVALID_IDENTITY__` sentinel MUST be rejected!
      expect(resolveEffectivePricingIdentity({ jobDriver: 'mock', jobPayloadModel: null })).toEqual({
        driver: 'mock',
        model: '__INVALID_IDENTITY__',
        invalid: true,
      });
      expect(
        resolveEffectivePricingIdentity({ jobDriver: 'codex', jobPayloadModel: '__INVALID_IDENTITY__' }),
      ).toEqual({
        driver: 'codex',
        model: '__INVALID_IDENTITY__',
        invalid: true,
      });
      const sanNullModel = sanitizeWorkerCompletionResult({
        summary: 'ok',
        usage: { inputTokens: 10, outputTokens: 5, model: null as unknown as string },
      });
      expect((sanNullModel?.usage as Record<string, unknown>)?.model).toBe('__INVALID_IDENTITY__');

      // 11c. R4-12: Mixed matched secret + unclosed long field on SAME >4096 line MUST NOT leak SYNTHETIC_START!
      const mixedLine = `api_key=sk-1234567890123456789012345678901234567890 token="SYNTHETIC_START_${'x'.repeat(4200)}`;
      const acpMix: string[] = [];
      const acpMixRed = createAcpDeltaRedactor((l) => acpMix.push(l));
      acpMixRed.push(mixedLine);
      acpMixRed.push('END"\n');
      acpMixRed.flush();
      expect(acpMix.join('\n')).not.toContain('SYNTHETIC_START');
      expect(acpMix.join('\n')).toContain('[REDACTED:OVERSIZED_UNTERMINATED_LINE]');

      const wrkMix: string[] = [];
      const wrkMixRed = createStreamingLineRedactor((l) => wrkMix.push(l));
      wrkMixRed.push(mixedLine);
      wrkMixRed.push('END"\n');
      wrkMixRed.flush();
      expect(wrkMix.join('\n')).not.toContain('SYNTHETIC_START');
      expect(wrkMix.join('\n')).toContain('[REDACTED:OVERSIZED_UNTERMINATED_LINE]');

      // 11d. R4-03 (03-A, 03-B): Manual handoff freeze-step failure rolls back cleanly; ordered evidence replay + missing evidence throws!
      const offerFreeze = await hoMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n1',
        nodeName: 'Node 1',
        attemptId: 'att_r9_frz',
        requiredCapabilities: [],
        prompt: 'freeze rollback',
        contextManifest: {},
        ttlMs: 60_000,
      });
      pDb.exec(`
        create trigger fail_freeze_update before update of result_json on external_tasks
        when OLD.status = 'submitted' and NEW.status = 'submitted' and NEW.request_id = '${offerFreeze.task.requestId}'
        begin select raise(abort, 'FREEZE_FAILED'); end;
      `);
      await expect(
        hoMgr.submitHandoff('run_r9', {
          requestId: offerFreeze.task.requestId,
          handoffToken: offerFreeze.handoffToken,
          summary: 'manual freeze test',
        }),
      ).rejects.toThrow(/FREEZE_FAILED/u);
      pDb.exec('drop trigger fail_freeze_update');
      expect(hoMgr.getTask('run_r9', offerFreeze.task.requestId)?.status).toBe('offered');
      const freezeRetry = await hoMgr.submitHandoff('run_r9', {
        requestId: offerFreeze.task.requestId,
        handoffToken: offerFreeze.handoffToken,
        summary: 'manual freeze test',
      });
      expect(freezeRetry.task.status).toBe('completed');

      // Ordered replay [B, A] AND missing confirmed evidence throws HANDOFF_EVIDENCE_MISSING!
      const offerOrd = await hoMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n1',
        nodeName: 'Node 1',
        attemptId: 'att_r9_ord',
        requiredCapabilities: [],
        prompt: 'order test',
        contextManifest: {},
        ttlMs: 60_000,
      });
      const bufA = Buffer.from('content-A', 'utf8');
      const bufB = Buffer.from('content-B', 'utf8');
      const ordFirst = await hoMgr.submitHandoff('run_r9', {
        requestId: offerOrd.task.requestId,
        handoffToken: offerOrd.handoffToken,
        idempotencyKey: 'idem_ord_ba',
        summary: 'order BA',
        evidenceBuffers: [
          { title: 'B', filename: 'b.txt', buffer: bufB },
          { title: 'A', filename: 'a.txt', buffer: bufA },
        ],
      });
      expect(ordFirst.evidenceItems.map((e) => e.title)).toEqual(['B', 'A']);
      const ordReplay = await hoMgr.submitHandoff('run_r9', {
        requestId: offerOrd.task.requestId,
        handoffToken: offerOrd.handoffToken,
        idempotencyKey: 'idem_ord_ba',
        summary: 'order BA',
        evidenceBuffers: [
          { title: 'B', filename: 'b.txt', buffer: bufB },
          { title: 'A', filename: 'a.txt', buffer: bufA },
        ],
      });
      expect(ordReplay.evidenceItems.map((e) => e.id)).toEqual(ordFirst.evidenceItems.map((e) => e.id));
      pDb.prepare('delete from evidence_items where id = ?').run(ordFirst.evidenceItems[0]!.id);
      await expect(
        hoMgr.submitHandoff('run_r9', {
          requestId: offerOrd.task.requestId,
          handoffToken: offerOrd.handoffToken,
          idempotencyKey: 'idem_ord_ba',
          summary: 'order BA',
          evidenceBuffers: [
            { title: 'B', filename: 'b.txt', buffer: bufB },
            { title: 'A', filename: 'a.txt', buffer: bufA },
          ],
        }),
      ).rejects.toThrow(/HANDOFF_EVIDENCE_MISSING/u);

      // 11e. R4-04 & R4-03(03-C): Fact 1 standalone `handoff_commit_key` column strips synthetic `wrk_` & preserves top-level `executorIdentity`!
      const jF1 = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n1',
        requestId: 'req_f1_key',
        internalHandoffToken: 'tkn_ho_f1_key',
        jobKind: 'handoff_claim',
        driver: 'mock',
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: baseSha,
        writebackAttemptGeneration: 1,
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'f1 key' },
        actor: owner,
      });
      heartbeatWorker(hDb, { workerId: w.worker.id, principalId: w.worker.principalId, activeJobs: 0 });
      const clF1 = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: home,
      })!;
      startWorkerJobLease(hDb, {
        jobId: jF1.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clF1.envelope.leaseId,
      });
      const f1Pending = markWorkerJobWritebackPending(hDb, {
        jobId: jF1.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clF1.envelope.leaseId,
        targetRef: 'refs/heads/tekon/run_r9/n1',
        oldOid: '0'.repeat(40),
        newOid: baseSha,
        artifactSha256: 'a'.repeat(64),
        handoffPayload: {
          summary: 'ok',
          executorIdentity: 'runner-A',
          handoffCommitKey: syntheticWrk,
        },
      });
      expect(f1Pending.handoffCommitKey).not.toContain(syntheticWrk);
      expect(f1Pending.writebackHandoffPayloadJson).not.toContain(syntheticWrk);
      expect(JSON.parse(f1Pending.writebackHandoffPayloadJson!).executorIdentity).toBe('runner-A');

      // 11f. R4-08: Orphan `.rev` even when targetRef moved to 3rd OID STILL throws OWNERSHIP_UNPROVEN & preserves marker!
      git(revOnlyRepo, ['update-ref', 'refs/heads/tekon/run_r9rev/n1', git(revOnlyRepo, ['rev-parse', 'HEAD'])]);
      await expect(withRepoWritebackLock(revOnlyRepo, async () => 'should-fail')).rejects.toThrow(
        /WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u,
      );
      expect(existsSync(revMarkerPath)).toBe(true);

      // 11g. R4-14: Settled `worker_reassign` on attempt 2 does NOT block attempt 2's undispatched `inv1` `MAYBE_UNPERSISTED` release!
      pDb.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
         values ('run_r9_rea2', ?, 'dem_r9', 'running', 'workflow', ?, ?)`,
      ).run(regProj.id, now, now);
      const rRea2 = reserveRunBudgetSlot(pDb, {
        runId: 'run_r9_rea2',
        reservationId: 'wreassign:wjob_rea2:a2:x1',
        kind: 'worker_reassign',
        workerJobId: 'wjob_rea2',
        workerAttempt: 2,
        invocationId: 'reassign',
        attemptUnits: 0,
        reassignmentUnits: 1,
      });
      expect(rRea2.allowed).toBe(true);
      settleRunBudgetEvent(pDb, {
        runId: 'run_r9_rea2',
        idempotencyKey: 'worker_reassign:wjob_rea2:2',
        source: 'worker_reassign',
        reservationId: 'wreassign:wjob_rea2:a2:x1',
        workerJobId: 'wjob_rea2',
        workerAttempt: 2,
        invocationId: 'reassign',
        attemptUnits: 0,
        reassignmentUnits: 1,
      });
      const relInv1 = releaseWorkerBudgetReservationChecked(pDb, {
        idempotencyKey: 'worker_release:wjob_rea2:2:inv1',
        runId: 'run_r9_rea2',
        reservationId: 'wres:wjob_rea2:a2:inv1',
        workerJobId: 'wjob_rea2',
        workerAttempt: 2,
        invocationId: 'inv1',
        allowAbsentIfNeverConfirmed: true,
      });
      expect(relInv1).toEqual({ released: false, idempotentReplay: false });

      // 11h. R4-22: REAL production CommandGateway + REAL Resolver + SHARED buildWorkerProviderCommandPolicy
      //      for Codex, Claude Code, AND AGY in BOTH readOnlyWorkspace=true and false, asserting BOTH
      //      parsed assistantText AND real 50+20 tokenUsage across all 6 combinations!
      const realGw = createCommandGateway();
      const shimBinDir = join(codexWorkDir, 'shim-bin');
      mkdirSync(shimBinDir, { recursive: true });
      const writeShim = (name: string, payload: string) => {
        const p = join(shimBinDir, name);
        writeFileSync(p, `#!/bin/sh\ncat >/dev/null\necho '${payload}'\n`, { mode: 0o755 });
      };
      writeShim('codex', '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":20}}');
      writeShim('claude', '{"type":"result","subtype":"success","result":"ok","usage":{"input_tokens":50,"output_tokens":20}}');
      writeShim('agy', '{"conversation_id":"conv_agy_1","status":"SUCCESS","response":"ok","usage":{"input_tokens":50,"output_tokens":20}}');
      const prevPath = process.env.PATH ?? '';
      process.env.PATH = `${shimBinDir}:${prevPath}`;
      try {
        const realResolver = createProviderAdapterResolver({
          repoPath: codexWs,
          defaultDriver: 'codex',
          artifactOutputRoots: [codexStorage],
          gateway: realGw,
        });
        for (const drv of ['codex', 'claude-code', 'agy'] as const) {
          const adp = realResolver.resolve(drv).adapter;
          for (const ro of [true, false]) {
            const runRes = await adp.runAgent({
              roleConfig: { role: 'coder', name: 'coder' },
              prompt: `ping ${drv}`,
              worktreeLease: {
                id: `wl_${drv}_${ro}`,
                runId: 'run_r9_codex',
                nodeId: 'n_codex',
                role: 'coder',
                repoPath: codexWs,
                branchName: 'main',
                worktreePath: codexWs,
                baseHead: 'HEAD',
                createdAt: now,
              },
              outputDir: codexOut,
              commandPolicy: buildWorkerProviderCommandPolicy(drv, codexWs),
              runContext: { runId: 'run_r9_codex', nodeId: 'n_codex', projectId: regProj.id },
              readOnlyWorkspace: ro,
              allowGeneralFallback: true,
            });
            expect(runRes.exitCode, `${drv} ro=${ro}: ${JSON.stringify(runRes.diagnostic)}`).toBe(0);
            expect(runRes.assistantText, `${drv} ro=${ro} assistantText`).toBe('ok');
            expect(runRes.tokenUsage, `${drv} ro=${ro} tokenUsage`).toMatchObject({
              inputTokens: 50,
              outputTokens: 20,
            });
          }
        }
      } finally {
        process.env.PATH = prevPath;
      }
      expect(existsSync(join(codexWs, '.tekon'))).toBe(false);

      // 11i. R4-18: Core enqueueWorkerJob rejects invalid driver/model & top-level vs payload driver conflict;
      //      completeWorkerJob rejects status='completed' with usage.model=null OR valid-format mismatched model
      //      BEFORE committing; failed settles conservatively (zero stuck outbox, 0 activeFanout)!
      expect(() =>
        enqueueWorkerJob(hDb, {
          projectId: regProj.id,
          runId: 'run_r9',
          nodeId: 'n_r9',
          jobKind: 'node_exec',
          driver: 'mock',
          payload: { model: '__INVALID_IDENTITY__' },
          actor: owner,
        }),
      ).toThrow(/BUDGET_INVALID_IDENTITY/u);
      expect(() =>
        enqueueWorkerJob(hDb, {
          projectId: regProj.id,
          runId: 'run_r9',
          nodeId: 'n_r9',
          jobKind: 'node_exec',
          driver: 'codex',
          payload: { driver: 'mock' },
          actor: owner,
        }),
      ).toThrow(/BUDGET_INVALID_IDENTITY/u);
      expect(() =>
        enqueueWorkerJob(hDb, {
          projectId: regProj.id,
          runId: 'run_r9',
          nodeId: 'n_r9',
          jobKind: 'node_exec',
          driver: null as unknown as string,
          payload: {},
          actor: owner,
        }),
      ).toThrow(/BUDGET_INVALID_IDENTITY/u);

      const jIdInvalid = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        workspaceDbId: pDbWsId,
        payload: { prompt: 'invalid usage model test' },
        actor: owner,
      });
      hDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(w.worker.id);
      const clInv = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: home,
      })!;
      expect(clInv.jobId).toBe(jIdInvalid.id);
      markWorkerJobDispatchAdmitted(hDb, { jobId: jIdInvalid.id, expectedAttempt: 1 });
      const stInv = startWorkerJobLease(hDb, {
        jobId: jIdInvalid.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clInv.envelope.leaseId,
      });
      pDb
        .prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0, budget_json = null where id = 'run_r9'`)
        .run();
      const rInv = reserveRunBudgetSlot(pDb, {
        runId: 'run_r9',
        reservationId: `wres:${jIdInvalid.id}:a1:inv1`,
        kind: 'worker_job',
        workerJobId: jIdInvalid.id,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
      });
      expect(rInv.allowed).toBe(true);
      expect(() =>
        completeWorkerJob(hDb, {
          jobId: jIdInvalid.id,
          workerId: w.worker.id,
          principalId: w.worker.principalId,
          leaseId: stInv.leaseId!,
          status: 'completed',
          result: { summary: 'bad', usage: { inputTokens: 50, outputTokens: 20, model: null } },
        }),
      ).toThrow(/BUDGET_INVALID_IDENTITY/u);
      // Valid-format mismatched model (`other-model` vs reserved `mock-default`) MUST ALSO reject BEFORE committing!
      expect(() =>
        completeWorkerJob(hDb, {
          jobId: jIdInvalid.id,
          workerId: w.worker.id,
          principalId: w.worker.principalId,
          leaseId: stInv.leaseId!,
          status: 'completed',
          result: { summary: 'mismatch', usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'other-model' } },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      // Job stays running with ZERO failing outbox created; subsequent failed completion with mismatched model settles cleanly!
      expect(getWorkerJob(hDb, jIdInvalid.id)!.status).toBe('running');
      const failedInv = completeWorkerJob(hDb, {
        jobId: jIdInvalid.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: stInv.leaseId!,
        executionToken: stInv.activeExecutionToken,
        status: 'failed',
        errorMessage: 'invalid model fallback',
        result: { usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'other-model' } },
      });
      expect(failedInv.status).toBe('failed');
      const flInv = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({ db: pDb }),
      });
      expect(flInv.settled).toBeGreaterThanOrEqual(1);
      expect(flInv.failed).toBe(0);
      expect(getRunBudgetSnapshot(pDb, 'run_r9')!.usage.activeFanout).toBe(0);

      // 11i2. R4-17: Real TekonWorkerDaemon executor throwing AgentPostExecError(frozen Error, 50+20)
      //       MUST attach `result.usage` on `/api/worker/job/complete` (status='failed') and settle 70 tokens into ledger!
      const jDaemonErr = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        workspaceDbId: pDbWsId,
        payload: { prompt: 'daemon post-exec error usage test' },
        actor: owner,
      });
      hDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(w.worker.id);
      const clDaemon = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: home,
      })!;
      expect(clDaemon.jobId).toBe(jDaemonErr.id);
      markWorkerJobDispatchAdmitted(hDb, { jobId: jDaemonErr.id, expectedAttempt: 1 });
      const rDaemon = reserveRunBudgetSlot(pDb, {
        runId: 'run_r9',
        reservationId: `wres:${jDaemonErr.id}:a1:inv1`,
        kind: 'worker_job',
        workerJobId: jDaemonErr.id,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
      });
      expect(rDaemon.allowed).toBe(true);
      let postedFailureBody: Record<string, unknown> | null = null;
      let polledOnce = false;
      const daemon = new TekonWorkerDaemon({
        credentials: {
          hubUrl: 'http://127.0.0.1:4477',
          workerId: w.worker.id,
          token: 'wkr_tok_test',
          hubSigningPublicKeyPem: w.hubSigningPublicKeyPem,
          enrolledAt: now,
        },
        policy: defaultWorkerLocalPolicy({ allowedExecutors: ['mock'], maxConcurrency: 2 }),
        executeJob: async () => {
          throw new AgentPostExecError(Object.freeze(new Error('STORE_FAILED: disk full')), {
            inputTokens: 50,
            outputTokens: 20,
          });
        },
        fetchFn: (async (url: string, init?: RequestInit) => {
          if (url.endsWith('/api/worker/poll')) {
            if (polledOnce) return new Response(JSON.stringify({ claimed: null }), { status: 200 });
            polledOnce = true;
            return new Response(JSON.stringify({ claimed: clDaemon }), { status: 200 });
          }
          if (url.endsWith('/api/worker/job/start')) {
            const st = startWorkerJobLease(hDb, {
              jobId: jDaemonErr.id,
              workerId: w.worker.id,
              principalId: w.worker.principalId,
              leaseId: clDaemon.envelope.leaseId,
            });
            return new Response(JSON.stringify({ leaseExpiresAt: st.leaseExpiresAt, executionToken: st.activeExecutionToken }), { status: 200 });
          }
          if (url.endsWith('/api/worker/job/complete')) {
            postedFailureBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            completeWorkerJob(hDb, {
              jobId: jDaemonErr.id,
              workerId: w.worker.id,
              principalId: w.worker.principalId,
              leaseId: clDaemon.envelope.leaseId,
              executionToken: typeof postedFailureBody.executionToken === 'string' ? postedFailureBody.executionToken : undefined,
              status: 'failed',
              errorMessage: String(postedFailureBody.errorMessage ?? 'failed'),
              result: postedFailureBody.result as Record<string, unknown> | undefined,
            });
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      await daemon.pollOnce();
      await daemon.stop();
      expect(postedFailureBody).toMatchObject({
        status: 'failed',
        result: { usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' } },
      });
      const flDaemon = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({ db: pDb }),
      });
      expect(flDaemon.failed).toBe(0);
      const daemonEv = pDb
        .prepare(`select tokens, tokens_known from run_budget_events where idempotency_key = ?`)
        .get(`worker_job:${jDaemonErr.id}:1:inv1`) as { tokens: number; tokens_known: number } | undefined;
      expect(daemonEv).toEqual({ tokens: 70, tokens_known: 1 });

      // 11i3. R4-13: If BOTH `markWorkerJobWipPullPendingReconcile` AND `releaseWorkerJobWipPullLock`
      //       fail under DB write error, in-process abandoned registration MUST remain intact so
      //       `reconcileStaleWipPullLock` still recovers once DB recovers!
      const jR13Fail = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: baseSha,
        payload: { prompt: 'r13 release fail test' },
        actor: owner,
      });
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jR13Fail.id,
        expectedAttempt: jR13Fail.attempt,
        expectedWorkerId: jR13Fail.assignedWorkerId,
        lockId: 'wip_r13_rel_fail',
        ownerPid: process.pid,
        ttlMs: 10_000,
        targetRef: 'refs/heads/tekon/wip/r13-rel-fail',
        oldOid: '0'.repeat(40),
        newOid: baseSha,
        artifactId: 'wart_r13',
      });
      hDb.exec(`
        create trigger trg_r13_fail_wip_upd
        before update of wip_pull_owner_pid on hub_worker_jobs
        when old.id = '${jR13Fail.id}'
        begin
          select raise(abort, 'WRITE_FAILED');
        end;
      `);
      try {
        expect(() =>
          markWorkerJobWipPullPendingReconcile(hDb, { jobId: jR13Fail.id, lockId: 'wip_r13_rel_fail' }),
        ).toThrow(/WRITE_FAILED/u);
        expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jR13Fail.id)!)).toBe(false);
        expect(() =>
          releaseWorkerJobWipPullLock(hDb, { jobId: jR13Fail.id, lockId: 'wip_r13_rel_fail' }),
        ).toThrow(/WRITE_FAILED/u);
      } finally {
        hDb.exec('drop trigger trg_r13_fail_wip_upd');
      }
      // After failed release AND trigger removal, lock MUST STILL be recognized as abandoned (not alive)!
      expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jR13Fail.id)!)).toBe(false);
      git(repo, ['update-ref', 'refs/heads/tekon/wip/r13-rel-fail', baseSha]);
      const recR13 = await reconcileStaleWipPullLock(hDb, {
        jobId: jR13Fail.id,
        repoPath: repo,
        projDb: pDb,
      });
      expect(recR13).toEqual({ reconciled: true, outcome: 'landed' });

      // 11j. R4-03: Duplicate SHA evidence frozen -> injected submitted->verified tx failure ->
      //      identical replay succeeds cleanly; tampered confirmed evidence SHA throws HANDOFF_EVIDENCE_MISMATCH;
      //      result_json freeze UPDATE changes===0 throws HANDOFF_INVALID_STATE!
      const hoDupMgr = createExternalHandoffManager({ db: pDb, writeQueue: createWriteQueue(), repoPath: repo });
      pDb
        .prepare(
          `insert or replace into nodes (
             id, run_id, phase_id, role, status, workspace, attempt_generation,
             node_order, gates, inputs, outputs, dependencies, created_at, updated_at
           ) values ('n_dup_ev', 'run_r9', 'ph_r9', 'coder', 'running', 'none', 1, 2, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(now, now);
      const dupOffer = await hoDupMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n_dup_ev',
        nodeName: 'dup evidence freeze test',
        attemptId: 'att_dup_ev_1',
        requiredCapabilities: [],
        prompt: 'submit duplicate sha',
        contextManifest: {},
      });
      pDb.exec(`
        create trigger trg_fail_dup_verified
        before update of status on external_tasks
        when new.request_id = '${dupOffer.task.requestId}' and new.status = 'verified'
        begin
          select raise(abort, 'TRANSIENT_COMMIT_FAILURE');
        end;
      `);
      const dupBuf = Buffer.from('identical-evidence-payload', 'utf8');
      const dupBufB = Buffer.from('second-evidence-payload', 'utf8');
      await expect(
        hoDupMgr.submitHandoff('run_r9', {
          requestId: dupOffer.task.requestId,
          handoffToken: dupOffer.handoffToken,
          idempotencyKey: 'idem_dup_ev_1',
          summary: 'dup summary',
          evidenceBuffers: [
            { title: 'a.txt', filename: 'a.txt', buffer: dupBuf },
            { title: 'a2.txt', filename: 'a2.txt', buffer: dupBuf },
            { title: 'b.txt', filename: 'b.txt', buffer: dupBufB },
          ],
        }),
      ).rejects.toThrow(/TRANSIENT_COMMIT_FAILURE/u);
      pDb.exec('drop trigger trg_fail_dup_verified');
      // Because freeze + verified + completed now run in ONE atomic IMMEDIATE tx (R4-03),
      // aborting at `verified` rolled back freeze cleanly! Now explicitly freeze [ea, eb] on `submitted`
      // and verify reordered retry [B, A, A] strictly preserves the frozen order [ea, eb]!
      const storedDupEvs = hoDupMgr.evidenceStore.listEvidence('run_r9', dupOffer.task.id);
      expect(storedDupEvs.length).toBe(2);
      const frozenIdsBeforeRetry = storedDupEvs.map((e) => e.id);
      const curSubRes = JSON.parse(
        (
          pDb
            .prepare(`select result_json from external_tasks where request_id = ?`)
            .get(dupOffer.task.requestId) as { result_json: string }
        ).result_json,
      ) as Record<string, unknown>;
      expect(curSubRes.__verifiedEvidenceIds).toBeUndefined();
      curSubRes.__verifiedEvidenceIds = frozenIdsBeforeRetry;
      pDb
        .prepare(`update external_tasks set result_json = ? where request_id = ?`)
        .run(JSON.stringify(curSubRes), dupOffer.task.requestId);
      // Reordered retry [B, A, A] after freeze MUST preserve original frozen ID order [ea, eb]!
      const dupEvReplay = await hoDupMgr.submitHandoff('run_r9', {
        requestId: dupOffer.task.requestId,
        handoffToken: dupOffer.handoffToken,
        idempotencyKey: 'idem_dup_ev_1',
        summary: 'dup summary',
        evidenceBuffers: [
          { title: 'b.txt', filename: 'b.txt', buffer: dupBufB },
          { title: 'a.txt', filename: 'a.txt', buffer: dupBuf },
          { title: 'a2.txt', filename: 'a2.txt', buffer: dupBuf },
        ],
      });
      expect(dupEvReplay.task.status).toBe('completed');
      expect(dupEvReplay.evidenceItems.map((e) => e.id)).toEqual(frozenIdsBeforeRetry);
      // Tampering frozen __verifiedEvidenceIds with duplicate IDs [ea, ea, eb] MUST reject on completed replay!
      const rawCompRes = JSON.parse(
        (
          pDb
            .prepare(`select result_json from external_tasks where request_id = ?`)
            .get(dupOffer.task.requestId) as { result_json: string }
        ).result_json,
      ) as Record<string, unknown>;
      pDb
        .prepare(`update external_tasks set result_json = ? where request_id = ?`)
        .run(
          JSON.stringify({
            ...rawCompRes,
            __verifiedEvidenceIds: [frozenIdsBeforeRetry[0], frozenIdsBeforeRetry[0], frozenIdsBeforeRetry[1]],
          }),
          dupOffer.task.requestId,
        );
      await expect(
        hoDupMgr.submitHandoff('run_r9', {
          requestId: dupOffer.task.requestId,
          handoffToken: dupOffer.handoffToken,
          idempotencyKey: 'idem_dup_ev_1',
          summary: 'dup summary',
          evidenceBuffers: [
            { title: 'a.txt', filename: 'a.txt', buffer: dupBuf },
            { title: 'b.txt', filename: 'b.txt', buffer: dupBufB },
          ],
        }),
      ).rejects.toThrow(/HANDOFF_EVIDENCE_MISMATCH/u);
      // Restore valid frozen IDs, then tamper confirmed evidence SHA -> MUST ALSO reject!
      pDb
        .prepare(`update external_tasks set result_json = ? where request_id = ?`)
        .run(JSON.stringify(rawCompRes), dupOffer.task.requestId);
      pDb
        .prepare(`update evidence_items set sha256 = ? where id = ?`)
        .run('f'.repeat(64), dupEvReplay.evidenceItems[0]!.id);
      await expect(
        hoDupMgr.submitHandoff('run_r9', {
          requestId: dupOffer.task.requestId,
          handoffToken: dupOffer.handoffToken,
          idempotencyKey: 'idem_dup_ev_1',
          summary: 'dup summary',
          evidenceBuffers: [
            { title: 'a.txt', filename: 'a.txt', buffer: dupBuf },
            { title: 'b.txt', filename: 'b.txt', buffer: dupBufB },
          ],
        }),
      ).rejects.toThrow(/HANDOFF_EVIDENCE_MISMATCH/u);

      // Freeze UPDATE changes===0 (simulated via BEFORE UPDATE RAISE(IGNORE)) MUST fail closed!
      const freezeMissOffer = await hoDupMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n_dup_ev',
        nodeName: 'freeze changes 0',
        attemptId: 'att_freeze_0',
        requiredCapabilities: [],
        prompt: 'test freeze update',
        contextManifest: {},
      });
      pDb.exec(`
        create trigger trg_ignore_freeze_res
        before update of result_json on external_tasks
        when old.status = 'submitted' and new.request_id = '${freezeMissOffer.task.requestId}'
        begin
          select raise(ignore);
        end;
      `);
      try {
        await expect(
          hoDupMgr.submitHandoff('run_r9', {
            requestId: freezeMissOffer.task.requestId,
            handoffToken: freezeMissOffer.handoffToken,
            idempotencyKey: 'idem_freeze_ignore',
            summary: 'freeze test',
            evidenceBuffers: [{ title: 'c.txt', filename: 'c.txt', buffer: Buffer.from('c-data', 'utf8') }],
          }),
        ).rejects.toThrow(/HANDOFF_INVALID_STATE/u);
      } finally {
        pDb.exec('drop trigger trg_ignore_freeze_res');
      }

      // 11k. R4-12: Oversized complete line (>4096 ending in \n), oversized continuation carrying PEM,
      //      split PEM BEGIN, unclosed secret + PEM, AND same-line `-----END ...----------BEGIN ...-----`
      //      across BOTH ACP & Worker redactors AND across different chunking strategies (identical safe output)!
      const sameLinePemPayload =
        '-----BEGIN PRIVATE KEY-----\nA\n-----END PRIVATE KEY----------BEGIN PRIVATE KEY-----\nSYNTH_SAME_LINE_BODY\n-----END PRIVATE KEY-----\nnormal_same_line\n';
      const oversizedCompleteLine = `token="SYNTHETIC_COMPLETE_${'q'.repeat(5000)}"\nnormal_after_complete\n`;
      for (const [label, mkRedactor] of [
        ['acp', createAcpDeltaRedactor],
        ['worker', createStreamingLineRedactor],
      ] as const) {
        const runWithChunkSize = (text: string, chunkSize: number): string[] => {
          const out: string[] = [];
          const r = mkRedactor((l: string) => out.push(l));
          for (let i = 0; i < text.length; i += chunkSize) {
            r.push(text.slice(i, i + chunkSize));
          }
          r.flush();
          return out;
        };
        const outSingle = runWithChunkSize(sameLinePemPayload + oversizedCompleteLine, 999999);
        const outSmall = runWithChunkSize(sameLinePemPayload + oversizedCompleteLine, 17);
        for (const [mode, out] of [
          ['single', outSingle],
          ['chunk17', outSmall],
        ] as const) {
          const j = out.join('\n');
          expect(j, `${label}/${mode} no same-line body`).not.toContain('SYNTH_SAME_LINE_BODY');
          expect(j, `${label}/${mode} no oversized complete leak`).not.toContain('SYNTHETIC_COMPLETE_');
          expect(j, `${label}/${mode} recovers normal_same_line`).toContain('normal_same_line');
          expect(j, `${label}/${mode} recovers normal_after_complete`).toContain('normal_after_complete');
        }
        expect(outSingle, `${label} chunk invariance`).toEqual(outSmall);

        const outLines: string[] = [];
        const rdr = mkRedactor((l: string) => outLines.push(l));
        rdr.push('X'.repeat(5000));
        rdr.push('-----BEGIN PRIVATE KEY-----\nSYNTHETIC_BODY_LINE\n-----END PRIVATE KEY-----\nnormal_after_pem\n');
        rdr.push('Y'.repeat(5000));
        rdr.push('-----BEGIN PRI');
        rdr.push('VATE KEY-----\nSYNTHETIC_SPLIT_BODY\n-----END PRIVATE KEY-----\nnormal_after_split\n');
        rdr.push(`token="SYNTHETIC_START_${'z'.repeat(5000)}-----BEGIN PRIVATE KEY-----\nSYNTHETIC_MIXED_BODY\n-----END PRIVATE KEY-----\nnormal_after_mixed\n`);
        rdr.flush();
        const joined = outLines.join('\n');
        expect(joined, `${label} must not leak body`).not.toContain('SYNTHETIC_BODY_LINE');
        expect(joined, `${label} must not leak split body`).not.toContain('SYNTHETIC_SPLIT_BODY');
        expect(joined, `${label} must not leak mixed start`).not.toContain('SYNTHETIC_START_');
        expect(joined, `${label} must not leak mixed body`).not.toContain('SYNTHETIC_MIXED_BODY');
        expect(joined, `${label} recovers normal after pem`).toContain('normal_after_pem');
        expect(joined, `${label} recovers normal after split`).toContain('normal_after_split');
        expect(joined, `${label} recovers normal after mixed`).toContain('normal_after_mixed');
      }
      // Also verify worker `pushLine` enforces identical oversized-line & same-line PEM protection!
      const pushLineOut: string[] = [];
      const plRdr = createStreamingLineRedactor((l) => pushLineOut.push(l));
      plRdr.pushLine(oversizedCompleteLine.trimEnd());
      for (const l of sameLinePemPayload.trimEnd().split('\n')) plRdr.pushLine(l);
      plRdr.flush();
      expect(pushLineOut.join('\n')).not.toContain('SYNTHETIC_COMPLETE_');
      expect(pushLineOut.join('\n')).not.toContain('SYNTH_SAME_LINE_BODY');
      expect(pushLineOut.join('\n')).toContain('normal_same_line');

      // 11l. R4-08: Post-`commit: ok` pack-group integrity re-check rejects:
      //      (a) missing/extra `.rev` OR directory masquerading as `.rev`
      //      (b) 0-byte / corrupted `.pack` (via regular-file + `verify-pack -v` proof!)
      //      and ALWAYS preserves `tekon-wb-staging.json`!
      const r8Repo = makeTmpDir('tekon-r8-pack-');
      git(r8Repo, ['init', '-b', 'main']);
      writeFileSync(join(r8Repo, 'a.txt'), 'v1\n', 'utf8');
      git(r8Repo, ['add', 'a.txt']);
      git(r8Repo, ['commit', '-m', 'init']);
      const r8Base = git(r8Repo, ['rev-parse', 'HEAD']);
      const r8Work = makeTmpDir('tekon-r8-work-');
      git(r8Work, ['clone', r8Repo, '.']);
      writeFileSync(join(r8Work, 'a.txt'), 'v2\n', 'utf8');
      git(r8Work, ['add', 'a.txt']);
      git(r8Work, ['commit', '-m', 'v2']);
      const r8Bundle = join(makeTmpDir('tekon-r8-b-'), 'inc.bundle');
      const r8Created = await createIncrementalGitBundle({
        workTreeDir: r8Work,
        baseCommit: r8Base,
        outBundlePath: r8Bundle,
      });
      expect(r8Created.hasChanges).toBe(true);
      const r8Sha = r8Created.hasChanges ? r8Created.sha256 : '';
      const r8PackDir = join(r8Repo, '.git', 'objects', 'pack');
      const r8MarkerPath = join(r8Repo, '.git', 'tekon-wb-staging.json');
      const r8Verified = await verifyIncrementalBundleInIsolation({
        repoPath: r8Repo,
        bundlePath: r8Bundle,
        expectedSha256: r8Sha,
        expectedBaseCommit: r8Base,
      });
      // (a) Directory masquerading as `.rev` right before `commit: ok` -> rejected & marker preserved!
      await expect(
        landVerifiedIncrementalBundle(r8Verified, {
          repoPath: r8Repo,
          targetBranch: 'tekon/r8/rev-dir-tamper',
          onPacksInstalled: () => {
            const rawM = JSON.parse(readFileSync(r8MarkerPath, 'utf8')) as { confirmedPacks: string[] };
            const firstPack = rawM.confirmedPacks.find((f) => f.endsWith('.pack'))!;
            const revName = firstPack.replace(/\.pack$/u, '.rev');
            const revPath = join(r8PackDir, revName);
            rmSync(revPath, { force: true, recursive: true });
            mkdirSync(revPath);
          },
        }),
      ).rejects.toThrow(/WRITEBACK_COMMIT_OUTCOME_UNKNOWN.*WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);
      expect(existsSync(r8MarkerPath)).toBe(true);
      // Stale cleanup on a repo with directory `.rev` MUST ALSO refuse deletion and preserve marker!
      await expect(
        landVerifiedIncrementalBundle(r8Verified, {
          repoPath: r8Repo,
          targetBranch: 'tekon/r8/rev-tamper-2',
        }),
      ).rejects.toThrow(/WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);
      expect(existsSync(r8MarkerPath)).toBe(true);
      // (b) 0-byte truncated `.pack` right before `commit: ok` on fresh repo -> rejected & marker preserved!
      const r8RepoB = makeTmpDir('tekon-r8-empty-pack-');
      git(r8RepoB, ['clone', '--bare', '--no-local', '--single-branch', '-b', 'main', r8Repo, '.']);
      const r8MarkerB = join(r8RepoB, 'tekon-wb-staging.json');
      const r8PackDirB = join(r8RepoB, 'objects', 'pack');
      const r8VerifiedB = await verifyIncrementalBundleInIsolation({
        repoPath: r8RepoB,
        bundlePath: r8Bundle,
        expectedSha256: r8Sha,
        expectedBaseCommit: r8Base,
      });
      await expect(
        landVerifiedIncrementalBundle(r8VerifiedB, {
          repoPath: r8RepoB,
          targetBranch: 'tekon/r8/empty-pack',
          onPacksInstalled: () => {
            const rawM = JSON.parse(readFileSync(r8MarkerB, 'utf8')) as { confirmedPacks: string[] };
            const firstPack = rawM.confirmedPacks.find((f) => f.endsWith('.pack'))!;
            const packPath = join(r8PackDirB, firstPack);
            rmSync(packPath, { force: true });
            writeFileSync(packPath, Buffer.alloc(0));
          },
        }),
      ).rejects.toThrow(/WRITEBACK_COMMIT_OUTCOME_UNKNOWN.*WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);
      expect(existsSync(r8MarkerB)).toBe(true);

      // 11m. R4-22: Real mixed thin REF_DELTA (type 7) + OFS_DELTA (type 6) multi-commit bundle
      //      with explicit PACK stream encoding proof -> production `verifyIncrementalBundleInIsolation` + `landVerifiedIncrementalBundle`!
      const mixRepo = makeTmpDir('tekon-mix-delta-repo-');
      git(mixRepo, ['init', '-b', 'main']);
      const baseContent = Array.from({ length: 120 }, (_, i) => `line-${i}: base-payload-data-block`).join('\n') + '\n';
      writeFileSync(join(mixRepo, 'big.txt'), baseContent, 'utf8');
      git(mixRepo, ['add', 'big.txt']);
      git(mixRepo, ['commit', '-m', 'base big']);
      const mixBase = git(mixRepo, ['rev-parse', 'HEAD']);
      const mixWork = makeTmpDir('tekon-mix-delta-work-');
      git(mixWork, ['clone', mixRepo, '.']);
      // Commit 1 edits 1 line of existing big.txt (external REF_DELTA against base in mixRepo)
      // AND introduces a new 200-line file `extra.txt` (in-pack base for Commit 2's OFS_DELTA!)
      const extraBase = Array.from({ length: 200 }, (_, i) => `extra-file-line-${i}: unique-payload-for-ofs-delta`).join('\n') + '\n';
      writeFileSync(join(mixWork, 'big.txt'), baseContent.replace('line-10:', 'line-10-v1:'), 'utf8');
      writeFileSync(join(mixWork, 'extra.txt'), extraBase, 'utf8');
      git(mixWork, ['add', 'big.txt', 'extra.txt']);
      git(mixWork, ['commit', '-m', 'delta step 1']);
      // Commit 2 edits 1 line of `extra.txt` (in-pack OFS_DELTA!) and 1 line of `big.txt`
      writeFileSync(join(mixWork, 'extra.txt'), extraBase.replace('extra-file-line-90:', 'extra-line-90-v2:'), 'utf8');
      writeFileSync(join(mixWork, 'big.txt'), baseContent.replace('line-10:', 'line-10-v1:').replace('line-90:', 'line-90-v2:'), 'utf8');
      git(mixWork, ['add', 'big.txt', 'extra.txt']);
      git(mixWork, ['commit', '-m', 'delta step 2']);
      const mixTip = git(mixWork, ['rev-parse', 'HEAD']);
      // Build a REAL Git thin pack with --delta-base-offset so the PACK stream contains
      // BOTH external OBJ_REF_DELTA (type 7) AND in-pack chained OBJ_OFS_DELTA (type 6)!
      const rawThinPack = execFileSync(
        'git',
        ['pack-objects', '--thin', '--delta-base-offset', '--revs', '--stdout'],
        { cwd: mixWork, input: `${mixTip}\n^${mixBase}\n` },
      );
      const mixHeader = Buffer.from(`# v2 git bundle\n-${mixBase} base big\n${mixTip} refs/heads/main\n\n`, 'utf8');
      const mixBundlePath = join(makeTmpDir('tekon-mix-b-'), 'mix.bundle');
      const mixBundleBytes = Buffer.concat([mixHeader, rawThinPack]);
      writeFileSync(mixBundlePath, mixBundleBytes);
      const mixSha = createHash('sha256').update(mixBundleBytes).digest('hex');
      // Prove the actual PACK stream contains BOTH external OBJ_REF_DELTA (7) AND OBJ_OFS_DELTA (6)!
      const packStart = mixBundleBytes.indexOf(Buffer.from('PACK'));
      expect(packStart).toBeGreaterThan(0);
      const mixScan = inspectPackStreamLimitsBeforeUnpack(mixBundleBytes, packStart);
      expect(mixScan.externalRefDeltaCandidateOids.size).toBeGreaterThanOrEqual(1);
      expect(mixScan.refDeltaCount).toBeGreaterThanOrEqual(1);
      expect(mixScan.ofsDeltaCount).toBeGreaterThanOrEqual(1);
      const mixVerified = await verifyIncrementalBundleInIsolation({
        repoPath: mixRepo,
        bundlePath: mixBundlePath,
        expectedSha256: mixSha,
        expectedBaseCommit: mixBase,
      });
      expect(mixVerified.tipOid).toBe(mixTip);
      expect(mixVerified.commitCount).toBe(2);
      const mixLanded = await landVerifiedIncrementalBundle(mixVerified, {
        repoPath: mixRepo,
        targetBranch: 'tekon/mix/delta-chain',
      });
      expect(mixLanded.newOid).toBe(mixTip);
      expect(git(mixRepo, ['show', `${mixTip}:big.txt`])).toContain('line-90-v2:');

      // 12. Round 13 regressions (R4-17, R4-18A/B, R4-03, R4-13, R4-08, R4-12, R4-22 chained OFS->REF & reassign/revoke/DB-fail race):
      hDb.prepare(`update hub_worker_jobs set status = 'cancelled' where status = 'queued'`).run();

      // 12a. R4-17: Non-mock (`codex` & `claude-code`) with OMITTED model MUST preserve 70 known tokens!
      const jCodexOmit = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'codex',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        workspaceDbId: pDbWsId,
        payload: { prompt: 'codex omitted model daemon failure' },
        actor: owner,
      });
      hDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(w.worker.id);
      const clCodexOmit = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: home,
      })!;
      expect(clCodexOmit.jobId).toBe(jCodexOmit.id);
      markWorkerJobDispatchAdmitted(hDb, { jobId: jCodexOmit.id, expectedAttempt: 1 });
      expect(
        reserveRunBudgetSlot(pDb, {
          runId: 'run_r9',
          reservationId: `wres:${jCodexOmit.id}:a1:inv1`,
          kind: 'worker_job',
          workerJobId: jCodexOmit.id,
          workerAttempt: 1,
          invocationId: 'inv1',
          attemptUnits: 1,
          fanoutSlots: 1,
          driver: 'codex',
        }).allowed,
      ).toBe(true);
      let polledCodex = false;
      const codexDaemon = new TekonWorkerDaemon({
        credentials: {
          hubUrl: 'http://127.0.0.1:4477',
          workerId: w.worker.id,
          token: 'wkr_tok_test',
          hubSigningPublicKeyPem: w.hubSigningPublicKeyPem,
          enrolledAt: now,
        },
        policy: defaultWorkerLocalPolicy({ allowedExecutors: ['codex', 'mock'], maxConcurrency: 2 }),
        executeJob: async () => {
          throw new AgentPostExecError(Object.freeze(new Error('STORE_FAILED: codex post-exec')), {
            inputTokens: 50,
            outputTokens: 20,
          });
        },
        fetchFn: (async (url: string, init?: RequestInit) => {
          if (url.endsWith('/api/worker/poll')) {
            if (polledCodex) return new Response(JSON.stringify({ claimed: null }), { status: 200 });
            polledCodex = true;
            return new Response(JSON.stringify({ claimed: clCodexOmit }), { status: 200 });
          }
          if (url.endsWith('/api/worker/job/start')) {
            const st = startWorkerJobLease(hDb, {
              jobId: jCodexOmit.id,
              workerId: w.worker.id,
              principalId: w.worker.principalId,
              leaseId: clCodexOmit.envelope.leaseId,
            });
            return new Response(JSON.stringify({ leaseExpiresAt: st.leaseExpiresAt, executionToken: st.activeExecutionToken }), { status: 200 });
          }
          if (url.endsWith('/api/worker/job/complete')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            completeWorkerJob(hDb, {
              jobId: jCodexOmit.id,
              workerId: w.worker.id,
              principalId: w.worker.principalId,
              leaseId: clCodexOmit.envelope.leaseId,
              executionToken: typeof body.executionToken === 'string' ? body.executionToken : undefined,
              status: 'failed',
              errorMessage: String(body.errorMessage ?? 'failed'),
              result: body.result as Record<string, unknown> | undefined,
            });
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      await codexDaemon.pollOnce();
      await codexDaemon.stop();
      const flCodexOmit = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({ db: pDb }),
      });
      expect(flCodexOmit.failed).toBe(0);
      const codexOmitEv = pDb
        .prepare(`select tokens, tokens_known, cost_known from run_budget_events where idempotency_key = ?`)
        .get(`worker_job:${jCodexOmit.id}:1:inv1`) as
        | { tokens: number; tokens_known: number; cost_known: number }
        | undefined;
      expect(codexOmitEv).toEqual({ tokens: 70, tokens_known: 1, cost_known: 0 });

      // Claude-code omitted-model successful completion also preserves 70 known tokens!
      const jClaudeOmit = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'claude-code',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        workspaceDbId: pDbWsId,
        payload: { prompt: 'claude omitted model completed' },
        actor: owner,
      });
      hDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(w.worker.id);
      const clClaudeOmit = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: home,
      })!;
      markWorkerJobDispatchAdmitted(hDb, { jobId: jClaudeOmit.id, expectedAttempt: 1 });
      expect(
        reserveRunBudgetSlot(pDb, {
          runId: 'run_r9',
          reservationId: `wres:${jClaudeOmit.id}:a1:inv1`,
          kind: 'worker_job',
          workerJobId: jClaudeOmit.id,
          workerAttempt: 1,
          invocationId: 'inv1',
          attemptUnits: 1,
          fanoutSlots: 1,
          driver: 'claude-code',
        }).allowed,
      ).toBe(true);
      const stClaudeOmit = startWorkerJobLease(hDb, {
        jobId: jClaudeOmit.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clClaudeOmit.envelope.leaseId,
      });
      completeWorkerJob(hDb, {
        jobId: jClaudeOmit.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clClaudeOmit.envelope.leaseId,
        executionToken: stClaudeOmit.activeExecutionToken,
        status: 'completed',
        result: { summary: 'claude ok', usage: { inputTokens: 50, outputTokens: 20 } },
      });
      const flClaudeOmit = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({ db: pDb }),
      });
      expect(flClaudeOmit.failed).toBe(0);
      expect(
        pDb
          .prepare(`select tokens, tokens_known, cost_known from run_budget_events where idempotency_key = ?`)
          .get(`worker_job:${jClaudeOmit.id}:1:inv1`),
      ).toEqual({ tokens: 70, tokens_known: 1, cost_known: 0 });

      // 12b. R4-18A: `reconcileWorkerJobHandoffCompleted` with pre-persisted mismatched model settles cleanly (failed=0, activeFanout=0)!
      const jHoMismatch = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        requestId: 'req_ho_mismatch_18a',
        internalHandoffToken: 'tkn_ho_mismatch_18a',
        jobKind: 'handoff_claim',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'handoff mismatch 18a', model: 'mock-default' },
        actor: owner,
      });
      hDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(w.worker.id);
      const clHoMis = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: home,
      })!;
      markWorkerJobDispatchAdmitted(hDb, { jobId: jHoMismatch.id, expectedAttempt: 1 });
      expect(
        reserveRunBudgetSlot(pDb, {
          runId: 'run_r9',
          reservationId: `wres:${jHoMismatch.id}:a1:inv1`,
          kind: 'worker_job',
          workerJobId: jHoMismatch.id,
          workerAttempt: 1,
          invocationId: 'inv1',
          attemptUnits: 1,
          fanoutSlots: 1,
          driver: 'mock',
          model: 'mock-default',
        }).allowed,
      ).toBe(true);
      startWorkerJobLease(hDb, {
        jobId: jHoMismatch.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clHoMis.envelope.leaseId,
      });
      const hoKey18a = `wjob:${jHoMismatch.id}:attempt:1`;
      // Simulate pre-persisted pending handoff with conflicting frozen usage model
      hDb
        .prepare(
          `update hub_worker_jobs
           set handoff_commit_state = 'pending',
               handoff_commit_key = ?,
               handoff_commit_result_json = ?
           where id = ?`,
        )
        .run(
          hoKey18a,
          JSON.stringify({
            summary: 'frozen mismatch',
            usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'other-model' },
          }),
          jHoMismatch.id,
        );
      const recHo18a = reconcileWorkerJobHandoffCompleted(hDb, {
        jobId: jHoMismatch.id,
        expectedAttempt: 1,
        expectedCommitKey: hoKey18a,
      });
      expect(recHo18a?.status).toBe('completed');
      const flHo18a = await flushPendingWorkerBudgetOutbox(hDb, {
        resolveProjectDb: async () => ({ db: pDb }),
      });
      expect(flHo18a.failed).toBe(0);
      expect(flHo18a.settled).toBeGreaterThanOrEqual(1);
      expect(getRunBudgetSnapshot(pDb, 'run_r9')!.usage.activeFanout).toBe(0);

      // 12c. R4-18B: Fact 1 `markWorkerJobWritebackPending` with conflicting top-level usage vs canonicalResult.usage MUST reject!
      const jDual18b = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'mock',
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: baseSha,
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'dual usage conflict 18b', model: 'mock-default' },
        actor: owner,
      });
      hDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(w.worker.id);
      const clDual = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        userHome: home,
      })!;
      startWorkerJobLease(hDb, {
        jobId: jDual18b.id,
        workerId: w.worker.id,
        principalId: w.worker.principalId,
        leaseId: clDual.envelope.leaseId,
      });
      expect(() =>
        markWorkerJobWritebackPending(hDb, {
          jobId: jDual18b.id,
          workerId: w.worker.id,
          principalId: w.worker.principalId,
          leaseId: clDual.envelope.leaseId,
          targetRef: 'refs/heads/tekon/run_r9/dual18b',
          oldOid: '0'.repeat(40),
          newOid: baseSha,
          artifactSha256: 'c'.repeat(64),
          handoffPayload: {
            summary: 'dual conflict',
            usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
            canonicalResult: {
              summary: 'dual conflict',
              usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'other-model' },
            },
          },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      expect(getWorkerJob(hDb, jDual18b.id)!.writebackCommitState).toBeNull();

      // 12d. R4-03: Real concurrent `submitted` recovery with [A,B] vs [B,A] MUST NEVER overwrite winner's frozen evidence order!
      const raceHandoffDir = makeTmpDir('tekon-r13-ho-race-');
      const raceWq = createWriteQueue();
      const raceMgr = createExternalHandoffManager({
        db: pDb,
        writeQueue: raceWq,
        repoPath: raceHandoffDir,
      });
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values ('n_ho_race', 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 99, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(now, now);
      const offeredRace = await raceMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n_ho_race',
        nodeName: 'race offer',
        attemptId: 'att_ho_race_r13',
        requiredCapabilities: [],
        prompt: 'race prompt',
        contextManifest: {},
      });
      const bufRaceA = Buffer.from('race-evidence-A-bytes', 'utf8');
      const bufRaceB = Buffer.from('race-evidence-B-bytes', 'utf8');
      const shaRaceA = createHash('sha256').update(bufRaceA).digest('hex');
      const shaRaceB = createHash('sha256').update(bufRaceB).digest('hex');
      const raceEvStore = raceMgr.evidenceStore;
      const storedEvA = await raceEvStore.storeFromBuffer({
        runId: 'run_r9',
        nodeId: 'n_ho_race',
        externalTaskId: offeredRace.task.id,
        title: 'evA',
        filename: 'a.txt',
        buffer: bufRaceA,
      });
      const storedEvB = await raceEvStore.storeFromBuffer({
        runId: 'run_r9',
        nodeId: 'n_ho_race',
        externalTaskId: offeredRace.task.id,
        title: 'evB',
        filename: 'b.txt',
        buffer: bufRaceB,
      });
      // Place task in `submitted` with frozen SHA set [A,B] but NO frozen __verifiedEvidenceIds yet!
      pDb
        .prepare(
          `update external_tasks
           set status = 'submitted',
               idempotency_key = 'idemp_race_r13',
               summary = 'race summary',
               result_json = ?,
               submitted_at = ?,
               updated_at = ?
           where id = ?`,
        )
        .run(
          JSON.stringify({
            __verifiedArtifactId: `artifact_ext_${offeredRace.task.id}`,
            __verifiedHasDocumentContent: false,
            __verifiedEvidenceSha256s: [shaRaceA, shaRaceB].sort(),
          }),
          now,
          now,
          offeredRace.task.id,
        );
      const [resAB, resBA] = await Promise.allSettled([
        raceMgr.submitHandoff('run_r9', {
          requestId: offeredRace.task.requestId,
          handoffToken: offeredRace.handoffToken,
          idempotencyKey: 'idemp_race_r13',
          summary: 'race summary',
          evidenceBuffers: [
            { title: 'evA', filename: 'a.txt', buffer: bufRaceA },
            { title: 'evB', filename: 'b.txt', buffer: bufRaceB },
          ],
        }),
        raceMgr.submitHandoff('run_r9', {
          requestId: offeredRace.task.requestId,
          handoffToken: offeredRace.handoffToken,
          idempotencyKey: 'idemp_race_r13',
          summary: 'race summary',
          evidenceBuffers: [
            { title: 'evB', filename: 'b.txt', buffer: bufRaceB },
            { title: 'evA', filename: 'a.txt', buffer: bufRaceA },
          ],
        }),
      ]);
      const fulfilled = [resAB, resBA].filter(
        (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof raceMgr.submitHandoff>>> =>
          r.status === 'fulfilled',
      );
      const rejected = [resAB, resBA].filter((r) => r.status === 'rejected');
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      const winner = fulfilled[0]!.value;
      const winnerReturnedIds = winner.evidenceItems.map((e) => e.id);
      const persistedRowRace = pDb
        .prepare('select result_json from external_tasks where id = ?')
        .get(offeredRace.task.id) as { result_json: string };
      const persistedFrozenIds = (JSON.parse(persistedRowRace.result_json) as { __verifiedEvidenceIds: string[] })
        .__verifiedEvidenceIds;
      expect(persistedFrozenIds).toEqual(winnerReturnedIds);
      expect(new Set(winnerReturnedIds)).toEqual(new Set([storedEvA.id, storedEvB.id]));
      // Replay MUST return the EXACT same winner order!
      const replayRace = await raceMgr.submitHandoff('run_r9', {
        requestId: offeredRace.task.requestId,
        handoffToken: offeredRace.handoffToken,
        idempotencyKey: 'idemp_race_r13',
        summary: 'race summary',
        evidenceBuffers: [
          { title: 'evB', filename: 'b.txt', buffer: bufRaceB },
          { title: 'evA', filename: 'a.txt', buffer: bufRaceA },
        ],
      });
      expect(replayRace.idempotentReplay).toBe(true);
      expect(replayRace.evidenceItems.map((e) => e.id)).toEqual(winnerReturnedIds);

      // 12e. R4-13: Normal `releaseWorkerJobWipPullLock` failing under DB write error (WITHOUT calling markPendingReconcile!)
      //      MUST mark lock abandoned in-process so `isWorkerJobWipPullLockAlive` is false and sweeper recovers cleanly!
      const jR13Normal = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: baseSha,
        payload: { prompt: 'r13 normal release fail test' },
        actor: owner,
      });
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jR13Normal.id,
        expectedAttempt: jR13Normal.attempt,
        expectedWorkerId: jR13Normal.assignedWorkerId,
        lockId: 'wip_r13_normal_fail',
        ownerPid: process.pid,
        ttlMs: 10_000,
        targetRef: 'refs/heads/tekon/wip/r13-normal-fail',
        oldOid: '0'.repeat(40),
        newOid: baseSha,
        artifactId: 'wart_r13_norm',
      });
      hDb.exec(`
        create trigger trg_r13_norm_wip_fail
        before update of wip_pull_lock_id on hub_worker_jobs
        when old.id = '${jR13Normal.id}'
        begin
          select raise(abort, 'WRITE_FAILED_NORMAL');
        end;
      `);
      try {
        expect(() =>
          releaseWorkerJobWipPullLock(hDb, { jobId: jR13Normal.id, lockId: 'wip_r13_normal_fail' }),
        ).toThrow(/WRITE_FAILED_NORMAL/u);
        // MUST immediately report NOT alive even though ownerPid === process.pid and markPendingReconcile was NEVER called!
        expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jR13Normal.id)!)).toBe(false);
      } finally {
        hDb.exec(`drop trigger if exists trg_r13_norm_wip_fail`);
      }
      const recNormalWip = await reconcileStaleWipPullLock(hDb, {
        jobId: jR13Normal.id,
        repoPath: repo,
        projDb: pDb,
        nowMs: Date.now() + 3_600_000,
      });
      expect(recNormalWip.reconciled).toBe(true);
      expect(getWorkerJob(hDb, jR13Normal.id)!.wipPullLockId).toBeNull();

      // 12f. R4-08: (a) marker disappeared before commit:ok, (b) non-zero-byte pack corruption, (c) reused corrupted pack!
      const r8RepoC = makeTmpDir('tekon-r8-missing-marker-');
      git(r8RepoC, ['clone', '--bare', '--no-local', '--single-branch', '-b', 'main', r8Repo, '.']);
      const r8MarkerC = join(r8RepoC, 'tekon-wb-staging.json');
      const r8VerifiedC = await verifyIncrementalBundleInIsolation({
        repoPath: r8RepoC,
        bundlePath: r8Bundle,
        expectedSha256: r8Sha,
        expectedBaseCommit: r8Base,
      });
      await expect(
        landVerifiedIncrementalBundle(r8VerifiedC, {
          repoPath: r8RepoC,
          targetBranch: 'tekon/r8/missing-marker',
          onPacksInstalled: () => {
            unlinkSync(r8MarkerC);
          },
        }),
      ).rejects.toThrow(/WRITEBACK_COMMIT_OUTCOME_UNKNOWN.*WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);

      const r8RepoD = makeTmpDir('tekon-r8-corrupt-pack-');
      git(r8RepoD, ['clone', '--bare', '--no-local', '--single-branch', '-b', 'main', r8Repo, '.']);
      const r8MarkerD = join(r8RepoD, 'tekon-wb-staging.json');
      const r8PackDirD = join(r8RepoD, 'objects', 'pack');
      const r8VerifiedD = await verifyIncrementalBundleInIsolation({
        repoPath: r8RepoD,
        bundlePath: r8Bundle,
        expectedSha256: r8Sha,
        expectedBaseCommit: r8Base,
      });
      let corruptedPackName = '';
      await expect(
        landVerifiedIncrementalBundle(r8VerifiedD, {
          repoPath: r8RepoD,
          targetBranch: 'tekon/r8/corrupt-pack',
          onPacksInstalled: () => {
            const rawM = JSON.parse(readFileSync(r8MarkerD, 'utf8')) as { confirmedPacks: string[] };
            corruptedPackName = rawM.confirmedPacks.find((f) => f.endsWith('.pack'))!;
            const pPath = join(r8PackDirD, corruptedPackName);
            const orig = Buffer.from(readFileSync(pPath));
            // Flip a non-zero byte inside the pack body (same byte length, corrupt content/checksum!)
            orig[Math.min(20, orig.length - 1)] ^= 0xff;
            rmSync(pPath, { force: true });
            writeFileSync(pPath, orig);
          },
        }),
      ).rejects.toThrow(/WRITEBACK_COMMIT_OUTCOME_UNKNOWN.*WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);
      expect(existsSync(r8MarkerD)).toBe(true);
      // (c) Reused pre-existing corrupted pack (even after marker removed!) MUST STILL be rejected by verify-pack,
      //     persist a `verification_failed` marker, AND block subsequent same-ref retry (`alreadyLanded`)!
      unlinkSync(r8MarkerD);
      await expect(
        landVerifiedIncrementalBundle(r8VerifiedD, {
          repoPath: r8RepoD,
          targetBranch: 'tekon/r8/reused-corrupt-pack',
        }),
      ).rejects.toThrow(/WRITEBACK_COMMIT_OUTCOME_UNKNOWN.*WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);
      expect(existsSync(r8MarkerD)).toBe(true);
      expect(
        (JSON.parse(readFileSync(r8MarkerD, 'utf8')) as { phase: string }).phase,
      ).toBe('verification_failed');
      // Same-ref retry MUST NOT return alreadyLanded=true (neither with marker nor after manual marker deletion)!
      await expect(
        landVerifiedIncrementalBundle(r8VerifiedD, {
          repoPath: r8RepoD,
          targetBranch: 'tekon/r8/reused-corrupt-pack',
        }),
      ).rejects.toThrow(/WRITEBACK_STAGING/u);
      unlinkSync(r8MarkerD);
      await expect(
        landVerifiedIncrementalBundle(r8VerifiedD, {
          repoPath: r8RepoD,
          targetBranch: 'tekon/r8/reused-corrupt-pack',
        }),
      ).rejects.toThrow(/WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);
      await expect(
        verifyLandedCommitPackIntegrity(r8RepoD, r8VerifiedD.tipOid),
      ).rejects.toThrow(/WRITEBACK_STAGING_OWNERSHIP_UNPROVEN/u);

      // 12g. R4-12: Strict chunk-invariance across [full, 1-byte, 7-byte, 4095-byte, 4096-byte] for BOTH
      //      `createAcpDeltaRedactor` AND `createStreamingLineRedactor`, PLUS `PGP PRIVATE KEY BLOCK` parity!
      const runChunkSizes = (
        factory: (cb: (l: string) => void) => { push: (s: string) => void; flush: () => void },
        input: string,
        sizes: number[],
      ): string[][] =>
        sizes.map((sz) => {
          const out: string[] = [];
          const r = factory((l) => out.push(l));
          if (sz <= 0) {
            r.push(input);
          } else {
            for (let i = 0; i < input.length; i += sz) {
              r.push(input.slice(i, i + sz));
            }
          }
          r.flush();
          return out;
        });
      const r12Cases = [
        // Case 1: 5000 chars followed by PEM BEGIN + secret body + PEM END
        `${'x'.repeat(5000)}-----BEGIN RSA PRIVATE KEY-----\nSECRET_BODY_CASE1\n-----END RSA PRIVATE KEY-----\nafter1\n`,
        // Case 2: PEM BEGIN + 5000 chars + PEM END + trailing normal text on SAME oversized line
        `-----BEGIN RSA PRIVATE KEY-----\n${'y'.repeat(5000)}-----END RSA PRIVATE KEY-----TRAILING_TAIL_TEXT\nafter2\n`,
        // Case 3: Same-line END + BEGIN
        `-----BEGIN RSA PRIVATE KEY-----\nBODY1\n-----END RSA PRIVATE KEY----------BEGIN EC PRIVATE KEY-----\nBODY2\n-----END EC PRIVATE KEY-----\nafter3\n`,
        // Case 4: CRLF split across chunks + PGP PRIVATE KEY BLOCK
        `before4\r\n-----BEGIN PGP PRIVATE KEY BLOCK-----\r\nEXAMPLE_BODY_PGP\r\n-----END PGP PRIVATE KEY BLOCK-----\r\nafter4\r\n`,
        // Case 5 (R4-12): PEM header longer than 128 chars (200 spaces) on an oversized line!
        `${'z'.repeat(4200)}-----BEGIN${' '.repeat(200)}PRIVATE KEY-----\nSYNTHETIC_LONG_HEADER_BODY\n-----END${' '.repeat(200)}PRIVATE KEY-----\nafter5\n`,
        // Case 6 (R4-12): Unicode `/iu` case-folding characters (\u017f 'ſ' -> S, \u212a 'K' -> K) on BOTH short AND oversized lines!
        `-----BEGIN R\u017fA PRIVATE \u212aEY-----\nSYNTHETIC_UNICODE_SHORT_BODY\n-----END R\u017fA PRIVATE \u212aEY-----\nafter6a\n${'q'.repeat(4200)}-----BEGIN R\u017fA PRIVATE \u212aEY-----\nSYNTHETIC_UNICODE_LONG_BODY\n-----END R\u017fA PRIVATE \u212aEY-----\nafter6b\n`,
      ];
      for (const tc of r12Cases) {
        const acpRuns = runChunkSizes(createAcpDeltaRedactor, tc, [0, 1, 7, 4095, 4096]);
        const wrkRuns = runChunkSizes(createStreamingLineRedactor, tc, [0, 1, 7, 4095, 4096]);
        for (const run of acpRuns) {
          expect(run).toEqual(acpRuns[0]);
          const joined = run.join('\n');
          expect(joined).not.toContain('SECRET_BODY_CASE1');
          expect(joined).not.toContain('TRAILING_TAIL_TEXT');
          expect(joined).not.toContain('BODY1');
          expect(joined).not.toContain('BODY2');
          expect(joined).not.toContain('EXAMPLE_BODY_PGP');
          expect(joined).not.toContain('SYNTHETIC_LONG_HEADER_BODY');
          expect(joined).not.toContain('SYNTHETIC_UNICODE_SHORT_BODY');
          expect(joined).not.toContain('SYNTHETIC_UNICODE_LONG_BODY');
        }
        for (const run of wrkRuns) {
          expect(run).toEqual(wrkRuns[0]);
          const joined = run.join('\n');
          expect(joined).not.toContain('SECRET_BODY_CASE1');
          expect(joined).not.toContain('TRAILING_TAIL_TEXT');
          expect(joined).not.toContain('BODY1');
          expect(joined).not.toContain('BODY2');
          expect(joined).not.toContain('EXAMPLE_BODY_PGP');
          expect(joined).not.toContain('SYNTHETIC_LONG_HEADER_BODY');
          expect(joined).not.toContain('SYNTHETIC_UNICODE_SHORT_BODY');
          expect(joined).not.toContain('SYNTHETIC_UNICODE_LONG_BODY');
        }
        // ACP and Worker produce strictly identical outputs on all synthetic cases!
        expect(acpRuns[0]).toEqual(wrkRuns[0]);

        // R4-12: Exact 4096 / 4097 threshold test proving non-`/iu` Unicode chars whose JS `.toUpperCase()`
        // maps into ASCII (`ı` U+0131 -> 'I', `ß` U+00DF -> 'SS') AND dashes inside `[A-Z0-9 ]*` NEVER
        // prematurely close a PEM block (0/5 leaks across all chunk sizes!), while a subsequent legitimate
        // `-----END PRIVATE KEY-----` still closes PEM and restores normal text!
        const nonIuInvalidEndCases = [
          {
            label: 'U+0131 dotless i at 4096',
            invalidEnd: `${'A'.repeat(4096 - '-----END PR\u0131VATE KEY-----'.length)}-----END PR\u0131VATE KEY-----`,
            expectedLen: 4096,
          },
          {
            label: 'U+0131 dotless i at 4097',
            invalidEnd: `${'A'.repeat(4097 - '-----END PR\u0131VATE KEY-----'.length)}-----END PR\u0131VATE KEY-----`,
            expectedLen: 4097,
          },
          {
            label: 'U+00DF eszett at 4096',
            invalidEnd: `${'A'.repeat(4096 - '-----END R\u00dfA PRIVATE KEY-----'.length)}-----END R\u00dfA PRIVATE KEY-----`,
            expectedLen: 4096,
          },
          {
            label: 'U+00DF eszett at 4097',
            invalidEnd: `${'A'.repeat(4097 - '-----END R\u00dfA PRIVATE KEY-----'.length)}-----END R\u00dfA PRIVATE KEY-----`,
            expectedLen: 4097,
          },
          {
            label: 'embedded closing dashes at 4097',
            invalidEnd: `${'A'.repeat(4097 - '-----END PRIVATE KEY--PRIVATE KEY-----'.length)}-----END PRIVATE KEY--PRIVATE KEY-----`,
            expectedLen: 4097,
          },
        ];
        for (const tc of nonIuInvalidEndCases) {
          expect(tc.invalidEnd.length, tc.label).toBe(tc.expectedLen);
          const payload = [
            '-----BEGIN PRIVATE KEY-----',
            tc.invalidEnd,
            'SENSITIVE_PEM_BODY_MUST_STAY_SUPPRESSED',
            '-----END PRIVATE KEY-----',
            'SAFE_POST_PEM_RECOVERY_LINE',
          ].join('\n');
          for (const sz of [0, 1, 7, 4095, 4096]) {
            const acpOut = runChunkSizes(createAcpDeltaRedactor, payload, [sz])[0]!.join('\n');
            const wrkOut = runChunkSizes(createStreamingLineRedactor, payload, [sz])[0]!.join('\n');
            expect(acpOut, `${tc.label} acp sz=${sz}`).not.toContain('SENSITIVE_PEM_BODY_MUST_STAY_SUPPRESSED');
            expect(wrkOut, `${tc.label} wrk sz=${sz}`).not.toContain('SENSITIVE_PEM_BODY_MUST_STAY_SUPPRESSED');
            expect(acpOut, `${tc.label} acp recovery sz=${sz}`).toContain('SAFE_POST_PEM_RECOVERY_LINE');
            expect(wrkOut, `${tc.label} wrk recovery sz=${sz}`).toContain('SAFE_POST_PEM_RECOVERY_LINE');
            expect(acpOut, `${tc.label} acp==wrk sz=${sz}`).toEqual(wrkOut);
          }
        }
        // Invalid BEGIN with U+0131 / U+00DF at 4096 & 4097 MUST NOT enter PEM suppression!
        for (const len of [4096, 4097]) {
          const badBegin = `${'B'.repeat(len - '-----BEGIN PR\u0131VATE KEY-----'.length)}-----BEGIN PR\u0131VATE KEY-----`;
          expect(badBegin.length).toBe(len);
          const payload = `${badBegin}\nNORMAL_TEXT_MUST_SURVIVE\n`;
          expect(runChunkSizes(createAcpDeltaRedactor, payload, [7])[0]!.join('\n')).toContain('NORMAL_TEXT_MUST_SURVIVE');
          expect(runChunkSizes(createStreamingLineRedactor, payload, [7])[0]!.join('\n')).toContain('NORMAL_TEXT_MUST_SURVIVE');
        }
      }

      // 12h. R4-22: True chained `OBJ_OFS_DELTA -> OBJ_REF_DELTA (external base)` dependency proof!
      // Construct a real Git-verifiable thin pack where Entry 2 (OBJ_OFS_DELTA, v2 blob) DIRECTLY references
      // Entry 1 (OBJ_REF_DELTA, v1 blob whose base is EXTERNAL in chainRepo), proving `unresolvedOfsDeltas`
      // chains off `unresolvedRefDeltas` AND passes full `verifyIncrementalBundleInIsolation` + `landVerifiedIncrementalBundle`!
      const chainRepo = makeTmpDir('tekon-chain-ofs-ref-repo-');
      git(chainRepo, ['init', '-b', 'main']);
      const chainBaseTxt = `${'alpha-base-line\n'.repeat(40)}`;
      writeFileSync(join(chainRepo, 'chained.txt'), chainBaseTxt, 'utf8');
      git(chainRepo, ['add', 'chained.txt']);
      git(chainRepo, ['commit', '-m', 'chain base']);
      const chainBaseCommit = git(chainRepo, ['rev-parse', 'HEAD']);
      const chainBaseBlobOid = git(chainRepo, ['rev-parse', 'HEAD:chained.txt']);
      const chainBaseBlobBuf = Buffer.from(chainBaseTxt, 'utf8');

      const chainWork = makeTmpDir('tekon-chain-ofs-ref-work-');
      git(chainWork, ['clone', chainRepo, '.']);
      const chainV1Txt = `${chainBaseTxt}v1-chained-append\n`;
      writeFileSync(join(chainWork, 'chained.txt'), chainV1Txt, 'utf8');
      git(chainWork, ['add', 'chained.txt']);
      git(chainWork, ['commit', '-m', 'chain v1']);
      const chainC1 = git(chainWork, ['rev-parse', 'HEAD']);
      const chainT1 = git(chainWork, ['rev-parse', 'HEAD^{tree}']);
      const chainV1Buf = Buffer.from(chainV1Txt, 'utf8');

      const chainV2Txt = `${chainV1Txt}v2-ofs-delta-append\n`;
      writeFileSync(join(chainWork, 'chained.txt'), chainV2Txt, 'utf8');
      git(chainWork, ['add', 'chained.txt']);
      git(chainWork, ['commit', '-m', 'chain v2']);
      const chainC2 = git(chainWork, ['rev-parse', 'HEAD']);
      const chainT2 = git(chainWork, ['rev-parse', 'HEAD^{tree}']);

      const encodeVarintSize = (n: number): Buffer => {
        const bytes: number[] = [];
        let v = n;
        do {
          let b = v & 0x7f;
          v >>>= 7;
          if (v > 0) b |= 0x80;
          bytes.push(b);
        } while (v > 0);
        return Buffer.from(bytes);
      };
      const encodePackEntryHeader = (type: number, size: number): Buffer => {
        const bytes: number[] = [];
        let b = ((type & 0x07) << 4) | (size & 0x0f);
        let rem = size >>> 4;
        if (rem > 0) b |= 0x80;
        bytes.push(b);
        while (rem > 0) {
          let nb = rem & 0x7f;
          rem >>>= 7;
          if (rem > 0) nb |= 0x80;
          bytes.push(nb);
        }
        return Buffer.from(bytes);
      };
      const encodeOfsDistance = (dist: number): Buffer => {
        const rev: number[] = [dist & 0x7f];
        let v = dist >>> 7;
        while (v > 0) {
          v -= 1;
          rev.push(0x80 | (v & 0x7f));
          v >>>= 7;
        }
        rev.reverse();
        return Buffer.from(rev);
      };
      const makeAppendDelta = (srcLen: number, suffix: Buffer): Buffer => {
        const targetLen = srcLen + suffix.length;
        // Copy entire srcLen from offset 0 (size encoded in 2 bytes since srcLen < 65536) + insert suffix
        const copyCmd = 0x80 | 0x10 | 0x20;
        const copyInstr = Buffer.from([copyCmd, srcLen & 0xff, (srcLen >>> 8) & 0xff]);
        const insInstr = Buffer.concat([Buffer.from([suffix.length]), suffix]);
        return Buffer.concat([encodeVarintSize(srcLen), encodeVarintSize(targetLen), copyInstr, insInstr]);
      };
      const readGitRawObj = (type: string, oid: string): Buffer =>
        execFileSync('git', ['cat-file', type, oid], { cwd: chainWork });

      const deltaV1 = makeAppendDelta(chainBaseBlobBuf.length, Buffer.from('v1-chained-append\n', 'utf8'));
      const deltaV2 = makeAppendDelta(chainV1Buf.length, Buffer.from('v2-ofs-delta-append\n', 'utf8'));

      const packParts: Buffer[] = [Buffer.from([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 6])];
      const packLen = () => packParts.reduce((s, b) => s + b.length, 0);

      // Entry 1: OBJ_REF_DELTA (7) -> v1 blob referencing EXTERNAL base blob in chainRepo
      const entry1Offset = packLen();
      packParts.push(
        encodePackEntryHeader(7, deltaV1.length),
        Buffer.from(chainBaseBlobOid, 'hex'),
        deflateSync(deltaV1),
      );
      // Entry 2: OBJ_OFS_DELTA (6) -> v2 blob DIRECTLY chaining off Entry 1 (the unresolved REF_DELTA!)
      const entry2Offset = packLen();
      packParts.push(
        encodePackEntryHeader(6, deltaV2.length),
        encodeOfsDistance(entry2Offset - entry1Offset),
        deflateSync(deltaV2),
      );
      // Entries 3-6: real Git trees & commits for c1 and c2
      for (const [objType, typeName, oid] of [
        [2, 'tree', chainT1],
        [2, 'tree', chainT2],
        [1, 'commit', chainC1],
        [1, 'commit', chainC2],
      ] as const) {
        const raw = readGitRawObj(typeName, oid);
        packParts.push(encodePackEntryHeader(objType, raw.length), deflateSync(raw));
      }
      const packBody = Buffer.concat(packParts);
      const packTrailer = createHash('sha1').update(packBody).digest();
      const chainHeader = Buffer.from(
        `# v2 git bundle\n-${chainBaseCommit} chain base\n${chainC2} refs/heads/main\n\n`,
        'utf8',
      );
      const chainBundleBytes = Buffer.concat([chainHeader, packBody, packTrailer]);
      const chainBundlePath = join(makeTmpDir('tekon-chain-b-'), 'chain.bundle');
      writeFileSync(chainBundlePath, chainBundleBytes);
      const chainBundleSha = createHash('sha256').update(chainBundleBytes).digest('hex');

      const chainPackStart = chainBundleBytes.indexOf(Buffer.from('PACK'));
      const chainScan = inspectPackStreamLimitsBeforeUnpack(chainBundleBytes, chainPackStart);
      // PROVE Entry 2 (OFS_DELTA) DIRECTLY depends on Entry 1 (external REF_DELTA)!
      expect(chainScan.externalRefDeltaCandidateOids.has(chainBaseBlobOid)).toBe(true);
      expect(chainScan.unresolvedRefDeltas?.length).toBe(1);
      expect(chainScan.unresolvedOfsDeltas?.length).toBe(1);
      expect(chainScan.unresolvedOfsDeltas![0]!.baseOffset).toBe(
        chainScan.unresolvedRefDeltas![0]!.entryOffset,
      );

      const chainVerified = await verifyIncrementalBundleInIsolation({
        repoPath: chainRepo,
        bundlePath: chainBundlePath,
        expectedSha256: chainBundleSha,
        expectedBaseCommit: chainBaseCommit,
      });
      expect(chainVerified.tipOid).toBe(chainC2);
      expect(chainVerified.commitCount).toBe(2);
      const chainLanded = await landVerifiedIncrementalBundle(chainVerified, {
        repoPath: chainRepo,
        targetBranch: 'tekon/chain/ofs-over-ref',
      });
      expect(chainLanded.newOid).toBe(chainC2);
      expect(git(chainRepo, ['show', `${chainC2}:chained.txt`])).toContain('v1-chained-append');
      expect(git(chainRepo, ['show', `${chainC2}:chained.txt`])).toContain('v2-ofs-delta-append');

      // 12i. R4-22: Real multi-connection race of running-job principal revocation + reassignment + transient project-DB release failure!
      const hDb2 = openHubDatabase({ userHome: home });
      try {
        const enrRace22 = createWorkerEnrollment(hDb, {
          label: 'r22-race-worker',
          trustZone: 'lan',
          issuer: owner,
          projectIds: [regProj.id],
        });
        const wRace22 = redeemWorkerEnrollment(hDb, {
          code: enrRace22.enrollmentCode,
          os: 'linux',
          arch: 'x64',
          hostname: 'r22-race-host',
          userHome: home,
          capabilities: makeWorkerCaps({ executors: ['mock'] }),
          policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy({ allowedExecutors: ['mock'] })),
        });
        hDb.prepare(`update hub_worker_jobs set status = 'cancelled' where status = 'queued'`).run();
        const jRace22 = enqueueWorkerJob(hDb, {
          projectId: regProj.id,
          runId: 'run_r9',
          nodeId: 'n_r9',
          jobKind: 'node_exec',
          driver: 'mock',
          targetWorkerId: wRace22.worker.id,
          crossBoundaryApproved: true,
          approvedWorkerId: wRace22.worker.id,
          payload: { prompt: 'r22 live running revoke + multi-conn reassign + db release fail' },
          actor: owner,
        });
        const clRace22 = claimNextWorkerJob(hDb, {
          workerId: wRace22.worker.id,
          principalId: wRace22.worker.principalId,
          userHome: home,
        })!;
        expect(clRace22.jobId).toBe(jRace22.id);
        markWorkerJobDispatchAdmitted(hDb, { jobId: jRace22.id, expectedAttempt: 1 });
        expect(
          reserveRunBudgetSlot(pDb, {
            runId: 'run_r9',
            reservationId: `wres:${jRace22.id}:a1:inv1`,
            kind: 'worker_job',
            workerJobId: jRace22.id,
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            fanoutSlots: 1,
            driver: 'mock',
            model: 'mock-default',
          }).allowed,
        ).toBe(true);
        startWorkerJobLease(hDb, {
          jobId: jRace22.id,
          workerId: wRace22.worker.id,
          principalId: wRace22.worker.principalId,
          leaseId: clRace22.envelope.leaseId,
        });
        // Revoke worker principal on 2nd Hub SQLite connection WHILE job is actively `running`!
        // MUST actually target & interrupt `jRace22`, decrement active_jobs, and enqueue its interrupt outbox!
        revokeHubPrincipal(hDb2, wRace22.worker.principalId, owner);
        const afterRevJob = getWorkerJob(hDb, jRace22.id)!;
        expect(afterRevJob.status).toBe('interrupted');
        expect(afterRevJob.attempt).toBe(1);
        expect(
          hDb.prepare(`select idempotency_key from hub_worker_budget_outbox where job_id = ?`).get(jRace22.id),
        ).toBeDefined();

        // Now race TWO competing reassignment intents on TWO separate SQLite connections (hDb vs hDb2)!
        const resRaceA = `wreassign:${jRace22.id}:a2:raceA`;
        const resRaceB = `wreassign:${jRace22.id}:a2:raceB`;
        createWorkerReassignIntent(hDb, {
          reservationId: resRaceA,
          projectId: regProj.id,
          runId: 'run_r9',
          jobId: jRace22.id,
          expectedAttempt: 1,
          nextAttempt: 2,
        });
        createWorkerReassignIntent(hDb2, {
          reservationId: resRaceB,
          projectId: regProj.id,
          runId: 'run_r9',
          jobId: jRace22.id,
          expectedAttempt: 1,
          nextAttempt: 2,
        });
        reserveRunBudgetSlot(pDb, {
          runId: 'run_r9',
          reservationId: resRaceA,
          kind: 'worker_reassign',
          workerJobId: jRace22.id,
          workerAttempt: 2,
          invocationId: 'reassign',
          reassignmentUnits: 1,
        });
        markWorkerReassignIntentReservationState(hDb, resRaceA, 1);
        markWorkerReassignIntentReservationState(hDb, resRaceA, 2);
        reserveRunBudgetSlot(pDb, {
          runId: 'run_r9',
          reservationId: resRaceB,
          kind: 'worker_reassign',
          workerJobId: jRace22.id,
          workerAttempt: 2,
          invocationId: 'reassign',
          reassignmentUnits: 1,
        });
        markWorkerReassignIntentReservationState(hDb2, resRaceB, 1);
        markWorkerReassignIntentReservationState(hDb2, resRaceB, 2);
        // Mark prior attempt 1 exit verified so cross-process reassignment race exercises CAS contention cleanly
        hDb
          .prepare('update hub_worker_job_attempts set operator_exit_acked_at = ? where job_id = ? and attempt = 1')
          .run(new Date().toISOString(), jRace22.id);
        // Now race TWO competing reassignment intents across TWO REAL OS CHILD PROCESSES
        // synchronized on a file barrier against the SAME file-backed hub.sqlite (TRUE cross-process lock contention)!
        const barrierDir22 = makeTmpDir('tekon-r22-xproc-rea-');
        const readyA = join(barrierDir22, 'readyA');
        const readyB = join(barrierDir22, 'readyB');
        const goFile22 = join(barrierDir22, 'go');
        const coreDist22 = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
        const childProcs22: Array<ReturnType<typeof spawn>> = [];
        const spawnReassignChild = (resId: string, readyPath: string) =>
          new Promise<{ ok: boolean; err?: string }>((resolveChild, rejectChild) => {
            const script = `
              import { existsSync, writeFileSync } from 'node:fs';
              import { openHubDatabase, resumeInterruptedWorkerJob } from ${JSON.stringify(coreDist22)};
              const db = openHubDatabase({ userHome: ${JSON.stringify(home)} });
              writeFileSync(${JSON.stringify(readyPath)}, '1');
              const waitDeadline = Date.now() + 15_000;
              while (!existsSync(${JSON.stringify(goFile22)}) && Date.now() < waitDeadline) {
                await new Promise((r) => setTimeout(r, 5));
              }
              if (!existsSync(${JSON.stringify(goFile22)})) {
                db.close();
                process.exit(2);
              }
              try {
                resumeInterruptedWorkerJob(db, {
                  jobId: ${JSON.stringify(jRace22.id)},
                  actor: ${JSON.stringify(owner)},
                  expectedAttempt: 1,
                  reservationId: ${JSON.stringify(resId)},
                  targetWorkerId: null,
                });
                process.stdout.write(JSON.stringify({ ok: true }));
              } catch (e) {
                process.stdout.write(JSON.stringify({ ok: false, err: e instanceof Error ? e.message : String(e) }));
              } finally {
                db.close();
              }
            `;
            const cp = spawn(process.execPath, ['--input-type=module', '-e', script], {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            childProcs22.push(cp);
            let out = '';
            let errOut = '';
            cp.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
            cp.stderr.on('data', (d: Buffer) => { errOut += d.toString('utf8'); });
            cp.on('close', (code) => {
              if (code !== 0) rejectChild(new Error(`child exit ${code}: ${errOut}`));
              else resolveChild(JSON.parse(out.trim()) as { ok: boolean; err?: string });
            });
          });
        let rChildA!: { ok: boolean; err?: string };
        let rChildB!: { ok: boolean; err?: string };
        try {
          const pReaA = spawnReassignChild(resRaceA, readyA);
          const pReaB = spawnReassignChild(resRaceB, readyB);
          const bDeadline = Date.now() + 10_000;
          while (!(existsSync(readyA) && existsSync(readyB)) && Date.now() < bDeadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          expect(existsSync(readyA) && existsSync(readyB)).toBe(true);
          writeFileSync(goFile22, 'go');
          [rChildA, rChildB] = await Promise.all([pReaA, pReaB]);
        } finally {
          for (const cp of childProcs22) {
            try {
              if (cp.exitCode === null) cp.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }
        expect((rChildA.ok ? 1 : 0) + (rChildB.ok ? 1 : 0)).toBe(1);
        const loserResId = rChildA.ok ? resRaceB : resRaceA;
        const loserErr = rChildA.ok ? rChildB.err : rChildA.err;
        expect(loserErr).toMatch(/WORKER_JOB_ATTEMPT_CONFLICT/u);
        abortWorkerReassignIntent(hDb, loserResId, { enqueueReleaseOutbox: true });
        pDb.exec(`
          create trigger trg_r22_fail_rel
          before delete on run_budget_reservations
          when old.id = '${loserResId}'
          begin
            select raise(abort, 'PROJ_DB_TEMP_FAIL');
          end;
        `);
        try {
          const flFail = await flushPendingWorkerBudgetOutbox(hDb, {
            resolveProjectDb: async () => ({ db: pDb }),
          });
          expect(flFail.failed).toBeGreaterThanOrEqual(1);
          expect(pDb.prepare('select id from run_budget_reservations where id = ?').get(loserResId)).toBeDefined();
        } finally {
          pDb.exec(`drop trigger if exists trg_r22_fail_rel`);
        }
        const flRec = await flushPendingWorkerBudgetOutbox(hDb, {
          resolveProjectDb: async () => ({ db: pDb }),
        });
        expect(flRec.failed).toBe(0);
        expect(pDb.prepare('select id from run_budget_reservations where id = ?').get(resRaceA)).toBeUndefined();
        expect(pDb.prepare('select id from run_budget_reservations where id = ?').get(resRaceB)).toBeUndefined();
        expect(getRunBudgetSnapshot(pDb, 'run_r9')!.usage.activeFanout).toBe(0);
      } finally {
        hDb2.close();
      }

      // 12j. R4-03 (Interleaved fresh submit failure + concurrent same-key recovery MUST NOT delete frozen evidence!):
      const interDir = makeTmpDir('tekon-r14-ho-interleave-');
      const interWq = createWriteQueue();
      const interMgr = createExternalHandoffManager({
        db: pDb,
        writeQueue: interWq,
        repoPath: interDir,
      });
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values ('n_ho_inter', 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 100, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(now, now);
      const interOffer = await interMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n_ho_inter',
        nodeName: 'interleave offer',
        attemptId: 'att_ho_inter_r14',
        requiredCapabilities: [],
        prompt: 'interleave prompt',
        contextManifest: {},
      });
      const bufInterA = Buffer.from('interleave-A-payload', 'utf8');
      const bufInterB = Buffer.from('interleave-B-payload', 'utf8');
      const origStoreFromBuf = interMgr.evidenceStore.storeFromBuffer.bind(interMgr.evidenceStore);
      let storeCalls = 0;
      let recoveryPromise: Promise<unknown> | null = null;
      interMgr.evidenceStore.storeFromBuffer = (async (args) => {
        storeCalls += 1;
        if (storeCalls === 1) {
          // Fresh submit stores eA cleanly!
          return origStoreFromBuf(args);
        }
        if (storeCalls === 2) {
          // Pause fresh submit before storing B: run concurrent same-key recovery which reuses eA, stores eB, and COMPLETES!
          interMgr.evidenceStore.storeFromBuffer = origStoreFromBuf;
          recoveryPromise = interMgr.submitHandoff('run_r9', {
            requestId: interOffer.task.requestId,
            handoffToken: interOffer.handoffToken,
            idempotencyKey: 'idemp_inter_r14',
            summary: 'interleave summary',
            evidenceBuffers: [
              { title: 'a.txt', filename: 'a.txt', buffer: bufInterA },
              { title: 'b.txt', filename: 'b.txt', buffer: bufInterB },
            ],
          });
          await recoveryPromise;
          // Now fail fresh submit's B store so it invokes `rollbackFreshSubmitted`!
          throw new Error('INJECTED_B_STORE_FAIL');
        }
        return origStoreFromBuf(args);
      }) as typeof interMgr.evidenceStore.storeFromBuffer;
      await expect(
        interMgr.submitHandoff('run_r9', {
          requestId: interOffer.task.requestId,
          handoffToken: interOffer.handoffToken,
          idempotencyKey: 'idemp_inter_r14',
          summary: 'interleave summary',
          evidenceBuffers: [
            { title: 'a.txt', filename: 'a.txt', buffer: bufInterA },
            { title: 'b.txt', filename: 'b.txt', buffer: bufInterB },
          ],
        }),
      ).rejects.toThrow(/INJECTED_B_STORE_FAIL/u);
      // Fresh submit's rollback MUST NOT have deleted eA (already completed by recovery)!
      const evAfterInter = interMgr.evidenceStore.listEvidence('run_r9', interOffer.task.id);
      expect(evAfterInter.length).toBe(2);
      const replayInter = await interMgr.submitHandoff('run_r9', {
        requestId: interOffer.task.requestId,
        handoffToken: interOffer.handoffToken,
        idempotencyKey: 'idemp_inter_r14',
        summary: 'interleave summary',
        evidenceBuffers: [
          { title: 'a.txt', filename: 'a.txt', buffer: bufInterA },
          { title: 'b.txt', filename: 'b.txt', buffer: bufInterB },
        ],
      });
      expect(replayInter.idempotentReplay).toBe(true);
      expect(replayInter.evidenceItems.length).toBe(2);

      // 12k. R4-18 (Bidirectional `null` vs omitted dual-usage on REAL rollback & conflict into permanent ledger!):
      for (const [tag, topU, canonU] of [
        [
          'omit_vs_null',
          { inputTokens: 50, outputTokens: 20, driver: 'mock' },
          { inputTokens: 50, outputTokens: 20, driver: 'mock', model: null },
        ],
        [
          'null_vs_omit',
          { inputTokens: 50, outputTokens: 20, driver: 'mock', model: null },
          { inputTokens: 50, outputTokens: 20, driver: 'mock' },
        ],
        [
          'omit_vs_other',
          { inputTokens: 50, outputTokens: 20, driver: 'mock' },
          { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'other-model' },
        ],
      ] as const) {
        const legacyPayload = {
          summary: `legacy dual ${tag}`,
          usage: topU,
          canonicalResult: { summary: `legacy dual ${tag}`, usage: canonU },
        };
        expect(extractAuthoritativeFact1UsageSource(legacyPayload)).toEqual({
          conflict: true,
          usageSource: null,
        });
        // Prove BOTH rollback AND conflict transitions persist conservative unknown consumption (tokens_known=0, cost_known=0)!
        for (const mode of ['rollback', 'conflict'] as const) {
          const jDual = enqueueWorkerJob(hDb, {
            projectId: regProj.id,
            runId: 'run_r9',
            nodeId: 'n_r9',
            jobKind: 'node_exec',
            driver: 'mock',
            requiresWrite: true,
            writebackRequired: true,
            writebackSourceCommit: baseSha,
            targetWorkerId: w.worker.id,
            crossBoundaryApproved: true,
            approvedWorkerId: w.worker.id,
            payload: { prompt: `dual ${tag} ${mode}` },
            actor: owner,
          });
          hDb.prepare(`update hub_worker_jobs set status = 'running', attempt = 1, dispatch_admitted = 1, writeback_commit_state = 'pending', writeback_handoff_payload_json = ? where id = ?`).run(
            JSON.stringify(legacyPayload),
            jDual.id,
          );
          expect(
            reserveRunBudgetSlot(pDb, {
              runId: 'run_r9',
              reservationId: `wres:${jDual.id}:a1:inv1`,
              kind: 'worker_job',
              workerJobId: jDual.id,
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 1,
              driver: 'mock',
              model: 'mock-default',
            }).allowed,
          ).toBe(true);
          if (mode === 'rollback') {
            markWorkerJobWritebackRolledBack(hDb, {
              jobId: jDual.id,
              expectedAttempt: 1,
              errorMessage: 'dual rollback test',
            });
          } else {
            markWorkerJobWritebackConflict(hDb, {
              jobId: jDual.id,
              expectedAttempt: 1,
              errorMessage: 'dual conflict test',
            });
          }
          const flDual = await flushPendingWorkerBudgetOutbox(hDb, {
            resolveProjectDb: async () => ({ db: pDb }),
          });
          expect(flDual.failed).toBe(0);
          const dualEv = pDb
            .prepare(`select tokens_known, cost_known from run_budget_events where idempotency_key = ?`)
            .get(`worker_job:${jDual.id}:1:inv1`) as { tokens_known: number; cost_known: number };
          expect(dualEv, `${tag}/${mode}`).toEqual({ tokens_known: 0, cost_known: 0 });
        }
      }
      // R4-18: Fresh Fact 1 creation (`markWorkerJobWritebackPending`) MUST reject RAW dual-slot conflicts
      // BEFORE `sanitizeFact1Payload` drops empty/null token fields (matching `extractAuthoritativeFact1UsageSource`!)
      const jFreshDual = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'mock',
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: baseSha,
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        payload: { prompt: 'fresh dual raw conflict check' },
        actor: owner,
      });
      const leaseFreshDual = claimNextWorkerJob(hDb, {
        workerId: w.worker.id,
        principalId: w.principal.id,
        supportedDrivers: ['mock'],
      })!;
      const rawFreshConflicts: Array<{ label: string; canonU: Record<string, unknown> }> = [
        { label: 'empty_canon', canonU: {} },
        { label: 'null_tokens', canonU: { inputTokens: null, outputTokens: null } },
        { label: 'extra_null_cached', canonU: { inputTokens: 50, outputTokens: 20, driver: 'mock', cachedTokens: null } },
      ];
      for (const rc of rawFreshConflicts) {
        expect(
          () =>
            markWorkerJobWritebackPending(hDb, {
              jobId: jFreshDual.id,
              workerId: w.worker.id,
              principalId: w.principal.id,
              leaseId: leaseFreshDual.leaseId!,
              targetRef: 'refs/heads/tekon/run_r9/n_r9',
              oldOid: '0'.repeat(40),
              newOid: baseSha,
              artifactSha256: 'a'.repeat(64),
              handoffPayload: {
                usage: { inputTokens: 50, outputTokens: 20, driver: 'mock' },
                canonicalResult: { summary: 'raw dual conflict', usage: rc.canonU },
              },
            }),
          `fresh Fact 1 ${rc.label}`,
        ).toThrow(/BUDGET_RESERVATION_MISMATCH|BUDGET_INVALID_IDENTITY/u);
      }

      // 12k2. R4-03 (Same-millisecond fixed-clock ABA race!):
      // Fresh submit #1 -> stores ev1 -> pauses -> recovery #1 reuses ev1 -> submit #1 fails & rolls back (deleting ev1) ->
      // SAME millisecond submit #2 re-submits with SAME idempotencyKey -> stale recovery #1 MUST be rejected by __verifiedSubmissionId!
      const abaDir = makeTmpDir('tekon-r15-ho-aba-');
      const fixedClock = new Date('2026-12-30T12:00:00.000Z');
      const abaMgr = createExternalHandoffManager({
        db: pDb,
        writeQueue: createWriteQueue(),
        repoPath: abaDir,
        now: () => fixedClock,
      });
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values ('n_ho_aba', 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 101, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(now, now);
      const abaOffer = await abaMgr.createOffer({
        runId: 'run_r9',
        nodeId: 'n_ho_aba',
        nodeName: 'aba offer',
        attemptId: 'att_ho_aba_r15',
        requiredCapabilities: [],
        prompt: 'aba prompt',
        contextManifest: {},
      });
      const abaBufA = Buffer.from('aba-A-bytes', 'utf8');
      const abaBufB = Buffer.from('aba-B-bytes', 'utf8');
      const origAbaStore = abaMgr.evidenceStore.storeFromBuffer.bind(abaMgr.evidenceStore);
      let abaPhase = 0;
      let resumeStaleRec!: () => void;
      const staleRecWait = new Promise<void>((r) => { resumeStaleRec = r; });
      let staleRecPromise: Promise<unknown> | null = null;
      abaMgr.evidenceStore.storeFromBuffer = (async (args) => {
        abaPhase += 1;
        if (abaPhase === 1) {
          // Submit #1 stores ev1!
          return origAbaStore(args);
        }
        if (abaPhase === 2) {
          // Submit #1 pauses right before storing B; start stale recovery #1 which reuses ev1 & waits before storing B!
          staleRecPromise = abaMgr.submitHandoff('run_r9', {
            requestId: abaOffer.task.requestId,
            handoffToken: abaOffer.handoffToken,
            idempotencyKey: 'idemp_aba_r15',
            summary: 'aba summary',
            evidenceBuffers: [
              { title: 'a.txt', filename: 'a.txt', buffer: abaBufA },
              { title: 'b.txt', filename: 'b.txt', buffer: abaBufB },
            ],
          });
          // Let stale recovery #1 enter storeFromBuffer for B and block on staleRecWait
          await new Promise((r) => setTimeout(r, 20));
          // Fail submit #1 so it rolls back to `offered` and deletes ev1!
          throw new Error('ABA_SUBMIT1_FAIL');
        }
        if (abaPhase === 3) {
          // Stale recovery #1 trying to store B: wait until Submit #2 re-submits in the SAME millisecond!
          abaMgr.evidenceStore.storeFromBuffer = origAbaStore;
          await staleRecWait;
          return origAbaStore(args);
        }
        return origAbaStore(args);
      }) as typeof abaMgr.evidenceStore.storeFromBuffer;

      await expect(
        abaMgr.submitHandoff('run_r9', {
          requestId: abaOffer.task.requestId,
          handoffToken: abaOffer.handoffToken,
          idempotencyKey: 'idemp_aba_r15',
          summary: 'aba summary',
          evidenceBuffers: [
            { title: 'a.txt', filename: 'a.txt', buffer: abaBufA },
            { title: 'b.txt', filename: 'b.txt', buffer: abaBufB },
          ],
        }),
      ).rejects.toThrow(/ABA_SUBMIT1_FAIL/u);

      // Same millisecond (fixedClock!): Submit #2 re-submits with SAME idempotencyKey -> gets fresh __verifiedSubmissionId!
      const submit2Promise = abaMgr.submitHandoff('run_r9', {
        requestId: abaOffer.task.requestId,
        handoffToken: abaOffer.handoffToken,
        idempotencyKey: 'idemp_aba_r15',
        summary: 'aba summary',
        evidenceBuffers: [
          { title: 'a.txt', filename: 'a.txt', buffer: abaBufA },
          { title: 'b.txt', filename: 'b.txt', buffer: abaBufB },
        ],
      });
      resumeStaleRec();
      const [staleRes, submit2Res] = await Promise.allSettled([staleRecPromise!, submit2Promise]);
      expect(staleRes.status).toBe('rejected');
      if (staleRes.status === 'rejected') {
        expect(String(staleRes.reason)).toMatch(/HANDOFF_INVALID_STATE/u);
      }
      expect(submit2Res.status).toBe('fulfilled');
      // Subsequent replay MUST succeed cleanly with ZERO HANDOFF_EVIDENCE_MISSING AND ZERO orphan stale evidence!
      const abaReplay = await abaMgr.submitHandoff('run_r9', {
        requestId: abaOffer.task.requestId,
        handoffToken: abaOffer.handoffToken,
        idempotencyKey: 'idemp_aba_r15',
        summary: 'aba summary',
        evidenceBuffers: [
          { title: 'a.txt', filename: 'a.txt', buffer: abaBufA },
          { title: 'b.txt', filename: 'b.txt', buffer: abaBufB },
        ],
      });
      expect(abaReplay.idempotentReplay).toBe(true);
      expect(abaReplay.evidenceItems.length).toBe(2);
      const confirmedAbaEv = abaMgr.listConfirmedEvidence('run_r9', abaOffer.task.id);
      expect(confirmedAbaEv.map((e) => e.id)).toEqual(abaReplay.evidenceItems.map((e) => e.id));

      // R4-03 (Pre-frozen `alreadyFrozenIds !== null` recovery MUST re-verify DB evidence existence & SHA-256 in final tx!)
      for (const tamperKind of ['delete', 'sha256'] as const) {
        const pfNodeId = `n_ho_pf_${tamperKind}`;
        pDb
          .prepare(
            `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
             values (?, 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, ?, '[]', '[]', '[]', '[]', ?, ?)`,
          )
          .run(pfNodeId, tamperKind === 'delete' ? 102 : 103, now, now);
        const pfOffer = await abaMgr.createOffer({
          runId: 'run_r9',
          nodeId: pfNodeId,
          nodeName: `pf ${tamperKind}`,
          attemptId: `att_pf_${tamperKind}`,
          requiredCapabilities: [],
          prompt: 'pf prompt',
          contextManifest: {},
        });
        const pfBuf = Buffer.from(`pf-evidence-${tamperKind}`, 'utf8');
        const storedPf = await abaMgr.evidenceStore.storeFromBuffer({
          runId: 'run_r9',
          nodeId: pfNodeId,
          externalTaskId: pfOffer.task.id,
          title: 'pf.txt',
          filename: 'pf.txt',
          buffer: pfBuf,
        });
        // Place task in pre-frozen `submitted` state (`__verifiedEvidenceIds` already set)
        pDb
          .prepare(
            `update external_tasks
             set status = 'submitted', idempotency_key = ?, summary = 'pf summary',
                 submitted_at = ?, updated_at = ?, result_json = ?
             where id = ?`,
          )
          .run(
            `idemp_pf_${tamperKind}`,
            now,
            now,
            JSON.stringify({
              __verifiedSubmissionId: `sub_pf_${tamperKind}`,
              __verifiedEvidenceIds: [storedPf.id],
              __verifiedEvidenceSha256s: [storedPf.sha256],
              __verifiedHasDocumentContent: false,
            }),
            pfOffer.task.id,
          );
        // Intercept `listEvidence` so the tampering occurs AFTER outer-tx read and BEFORE the final IMMEDIATE tx!
        const origListEv = abaMgr.evidenceStore.listEvidence.bind(abaMgr.evidenceStore);
        let tampered = false;
        abaMgr.evidenceStore.listEvidence = ((rId: string, extId?: string) => {
          const items = origListEv(rId, extId);
          if (!tampered && extId === pfOffer.task.id && items.some((i) => i.id === storedPf.id)) {
            tampered = true;
            if (tamperKind === 'delete') {
              pDb.prepare('delete from evidence_items where id = ?').run(storedPf.id);
            } else {
              pDb.prepare('update evidence_items set sha256 = ? where id = ?').run('f'.repeat(64), storedPf.id);
            }
          }
          return items;
        }) as typeof abaMgr.evidenceStore.listEvidence;
        try {
          await expect(
            abaMgr.submitHandoff('run_r9', {
              requestId: pfOffer.task.requestId,
              handoffToken: pfOffer.handoffToken,
              idempotencyKey: `idemp_pf_${tamperKind}`,
              summary: 'pf summary',
              evidenceBuffers: [{ title: 'pf.txt', filename: 'pf.txt', buffer: pfBuf }],
            }),
            `pre-frozen ${tamperKind}`,
          ).rejects.toThrow(
            tamperKind === 'delete' ? /HANDOFF_EVIDENCE_MISSING/u : /HANDOFF_EVIDENCE_MISMATCH/u,
          );
        } finally {
          abaMgr.evidenceStore.listEvidence = origListEv;
        }
        const pfAfter = pDb.prepare('select status from external_tasks where id = ?').get(pfOffer.task.id) as {
          status: string;
        };
        expect(pfAfter.status, `pre-frozen ${tamperKind} must NOT complete`).toBe('submitted');
      }

      // 12k3. R4-08 (WIP `reconcileStaleWipPullLock` refuses to confirm landed when pack is corrupted,
      //       AND streaming `streamGitStdoutLines` works with O(1) memory without fixed maxBuffer!)
      const wipCorruptRepo = makeTmpDir('tekon-r8-wip-corrupt-');
      git(wipCorruptRepo, ['clone', '--bare', '--no-local', '--single-branch', '-b', 'main', r8Repo, '.']);
      // Repack into a pack file and corrupt a byte inside the pack
      git(wipCorruptRepo, ['repack', '-a', '-d']);
      const wipCorruptPackDir = join(wipCorruptRepo, 'objects', 'pack');
      const wipCorruptPackName = readdirSync(wipCorruptPackDir).find((f) => f.endsWith('.pack'))!;
      const wipCorruptPackPath = join(wipCorruptPackDir, wipCorruptPackName);
      const wipOrigPack = Buffer.from(readFileSync(wipCorruptPackPath));
      const wipTargetOid = git(wipCorruptRepo, ['rev-parse', 'refs/heads/main']);
      const wipCorruptRef = 'refs/heads/tekon/wip/corrupt-reconcile';
      git(wipCorruptRepo, ['update-ref', wipCorruptRef, wipTargetOid]);
      const wipCorruptNodeId = 'n_wip_cor_r8';
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values (?, 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 104, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(wipCorruptNodeId, now, now);
      const jWipCor = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: wipCorruptNodeId,
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: wipTargetOid,
        payload: { prompt: 'r8 wip corrupt pack reconcile' },
        actor: owner,
      });
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jWipCor.id,
        expectedAttempt: jWipCor.attempt,
        expectedWorkerId: jWipCor.assignedWorkerId,
        lockId: 'wip_corrupt_r8',
        ownerPid: 0,
        ttlMs: 10_000,
        targetRef: wipCorruptRef,
        oldOid: '0'.repeat(40),
        newOid: wipTargetOid,
        artifactId: 'wart_corrupt_r8',
      });
      // Set project node WIP lock too so we verify it is preserved on corrupted-pack fail-closed!
      pDb
        .prepare(`update nodes set pending_writeback_job_id = ? where id = ? and run_id = 'run_r9'`)
        .run(`wip_pull:${jWipCor.id}:wip_corrupt_r8`, wipCorruptNodeId);
      const wipMut = Buffer.from(wipOrigPack);
      wipMut[Math.min(20, wipMut.length - 1)] ^= 0xff;
      rmSync(wipCorruptPackPath, { force: true });
      writeFileSync(wipCorruptPackPath, wipMut);
      // MUST fail-closed (`reconciled: false`) and preserve Hub WIP lock, project node lock, and ZERO success audits!
      const recWipCor = await reconcileStaleWipPullLock(hDb, {
        jobId: jWipCor.id,
        repoPath: wipCorruptRepo,
        projDb: pDb,
        nowMs: Date.now() + 3_600_000,
      });
      expect(recWipCor).toEqual({ reconciled: false });
      expect(getWorkerJob(hDb, jWipCor.id)!.wipPullLockId).toBe('wip_corrupt_r8');
      expect(
        (pDb.prepare(`select pending_writeback_job_id from nodes where id = ? and run_id = 'run_r9'`).get(wipCorruptNodeId) as {
          pending_writeback_job_id: string | null;
        }).pending_writeback_job_id,
      ).toBe(`wip_pull:${jWipCor.id}:wip_corrupt_r8`);
      expect(
        (
          hDb
            .prepare(
              `select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`,
            )
            .get(`%${jWipCor.id}%`) as { cnt: number }
        ).cnt,
      ).toBe(0);
      // Restore pack -> verify NEW-01 (hardened Git config isolation under broken GIT_CONFIG_GLOBAL!) +
      // R4-08 (bounded line streaming + early stop + staging-marker cleanup) +
      // NEW-02 (concurrent `reconcileStaleWipPullLock` emits EXACTLY ONE `hub.worker.wip_pulled` audit!)
      rmSync(wipCorruptPackPath, { force: true });
      writeFileSync(wipCorruptPackPath, wipOrigPack);
      const brokenGitCfg = join(makeTmpDir('tekon-broken-gitcfg-'), 'invalid.gitconfig');
      writeFileSync(brokenGitCfg, '[user\n\tbroken = true\n', 'utf8');
      const prevGitCfgGlobal = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = brokenGitCfg;
      try {
        let streamedLines = 0;
        let maxSeenLen = 0;
        await streamGitStdoutLines(['rev-list', '--objects', '--all'], {
          cwd: wipCorruptRepo,
          maxLineChars: 64,
          onLine: (line) => {
            streamedLines += 1;
            if (line.length > maxSeenLen) maxSeenLen = line.length;
          },
        });
        expect(streamedLines).toBeGreaterThan(0);
        expect(maxSeenLen).toBeLessThanOrEqual(64);
        // Early-stop (`return false`) stops after 1 line cleanly!
        let earlyCount = 0;
        await streamGitStdoutLines(['rev-list', '--objects', '--all'], {
          cwd: wipCorruptRepo,
          maxLineChars: 64,
          onLine: () => {
            earlyCount += 1;
            return false;
          },
        });
        expect(earlyCount).toBe(1);
        // `verifyLandedCommitPackIntegrity` MUST succeed despite broken GIT_CONFIG_GLOBAL!
        await expect(
          verifyLandedCommitPackIntegrity(wipCorruptRepo, wipTargetOid),
        ).resolves.toBeUndefined();
      } finally {
        if (prevGitCfgGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGitCfgGlobal;
      }
      // Plant a real `phase: 'installed'` staging marker referencing the existing pack and prove
      // `reconcileStaleWipPullLock` cleans it via streaming `checkPackObjectsReferencedByAnyRef` AND
      // two concurrent `reconcileStaleWipPullLock` calls produce EXACTLY ONE winner & ONE audit event!
      const wipPackGroup = readdirSync(wipCorruptPackDir).filter(
        (f) =>
          f.startsWith(wipCorruptPackName.replace(/\.pack$/u, '')) &&
          /\.(?:pack|idx|rev)$/u.test(f),
      );
      writeFileSync(
        join(wipCorruptRepo, 'tekon-wb-staging.json'),
        JSON.stringify({
          phase: 'installed',
          targetRef: wipCorruptRef,
          oldOid: '0'.repeat(40),
          tipOid: wipTargetOid,
          confirmedPacks: wipPackGroup,
        }),
        'utf8',
      );
      const [recWipA, recWipB] = await Promise.all([
        reconcileStaleWipPullLock(hDb, {
          jobId: jWipCor.id,
          repoPath: wipCorruptRepo,
          projDb: pDb,
          nowMs: Date.now() + 3_600_000,
        }),
        reconcileStaleWipPullLock(hDb, {
          jobId: jWipCor.id,
          repoPath: wipCorruptRepo,
          projDb: pDb,
          nowMs: Date.now() + 3_600_000,
        }),
      ]);
      expect(existsSync(join(wipCorruptRepo, 'tekon-wb-staging.json'))).toBe(false);
      const winners = [recWipA, recWipB].filter((r) => r.reconciled);
      const losers = [recWipA, recWipB].filter((r) => !r.reconciled);
      expect(winners).toEqual([{ reconciled: true, outcome: 'landed' }]);
      expect(losers).toEqual([{ reconciled: false }]);
      expect(getWorkerJob(hDb, jWipCor.id)!.wipPullLockId).toBeNull();
      expect(
        (pDb.prepare(`select pending_writeback_job_id from nodes where id = ? and run_id = 'run_r9'`).get(wipCorruptNodeId) as {
          pending_writeback_job_id: string | null;
        }).pending_writeback_job_id,
      ).toBeNull();
      expect(
        (
          hDb
            .prepare(
              `select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`,
            )
            .get(`%${jWipCor.id}%`) as { cnt: number }
        ).cnt,
      ).toBe(1);

      // 12l. R4-13 (2,001 failed WIP lock releases MUST NEVER evict lock #1 before DB confirms release!):
      const jEvict1 = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: 'n_r9',
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: baseSha,
        payload: { prompt: 'r13 no-eviction 2001 test' },
        actor: owner,
      });
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jEvict1.id,
        expectedAttempt: jEvict1.attempt,
        expectedWorkerId: jEvict1.assignedWorkerId,
        lockId: 'wip_evict_0001',
        ownerPid: process.pid,
        ttlMs: 10_000,
        targetRef: 'refs/heads/tekon/wip/evict-1',
        oldOid: '0'.repeat(40),
        newOid: baseSha,
        artifactId: 'wart_evict_1',
      });
      hDb.exec(`
        create trigger trg_r14_fail_evict
        before update of wip_pull_lock_id on hub_worker_jobs
        when old.id = '${jEvict1.id}'
        begin
          select raise(abort, 'EVICT_TEST_FAIL');
        end;
      `);
      try {
        expect(() =>
          releaseWorkerJobWipPullLock(hDb, { jobId: jEvict1.id, lockId: 'wip_evict_0001' }),
        ).toThrow(/EVICT_TEST_FAIL/u);
        for (let k = 2; k <= 2005; k += 1) {
          registerAbandonedLocalWipPullLock(`wip_evict_${String(k).padStart(4, '0')}`);
        }
        // Lock #1 MUST STILL be `alive=false` (NOT evicted at 2,001!)
        expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jEvict1.id)!)).toBe(false);
      } finally {
        hDb.exec(`drop trigger if exists trg_r14_fail_evict`);
        for (let k = 2; k <= 2005; k += 1) {
          clearAbandonedLocalWipPullLock(`wip_evict_${String(k).padStart(4, '0')}`);
        }
      }
      const recEvict1 = await reconcileStaleWipPullLock(hDb, {
        jobId: jEvict1.id,
        repoPath: repo,
        projDb: pDb,
        nowMs: Date.now() + 3_600_000,
      });
      expect(recEvict1.reconciled).toBe(true);
      expect(getWorkerJob(hDb, jEvict1.id)!.wipPullLockId).toBeNull();

      // 12m. R4-03 (Exact 7-step cross-generation evidence isolation + frozen-order `listConfirmedEvidence`!):
      // Submit #1 [A,B] stores A & pauses -> Stale Recovery #1 reuses A, stores B, pauses BEFORE final commit ->
      // Submit #1 fails & rolls back (deletes A) -> Submit #2 gets NEW submissionId, MUST NOT reuse B from S1,
      // creates its own [A2,B2] -> Stale Recovery #1 fails HANDOFF_INVALID_STATE & deletes its own B ->
      // Submit #2 completes ON FIRST ATTEMPT (NO HANDOFF_EVIDENCE_MISSING!) & replay + `listConfirmedEvidence`
      // preserve EXACT frozen order!
      const isoNodeId = 'n_ho_gen_iso';
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values (?, 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 105, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(isoNodeId, now, now);
      const isoOffer = await abaMgr.createOffer({
        runId: 'run_r9',
        nodeId: isoNodeId,
        nodeName: 'gen iso offer',
        attemptId: 'att_ho_gen_iso',
        requiredCapabilities: [],
        prompt: 'gen iso prompt',
        contextManifest: {},
      });
      const isoBufA = Buffer.from('gen-iso-A-bytes', 'utf8');
      const isoBufB = Buffer.from('gen-iso-B-bytes', 'utf8');
      const origIsoStore = abaMgr.evidenceStore.storeFromBuffer.bind(abaMgr.evidenceStore);
      let isoStoreCall = 0;
      let releaseStaleAfterB!: () => void;
      const staleHoldAfterB = new Promise<void>((r) => { releaseStaleAfterB = r; });
      let staleStoredBReady!: () => void;
      const staleStoredBWait = new Promise<void>((r) => { staleStoredBReady = r; });
      let submit2StoredAReady!: () => void;
      const submit2StoredAWait = new Promise<void>((r) => { submit2StoredAReady = r; });
      let releaseSubmit2Final!: () => void;
      const submit2HoldFinal = new Promise<void>((r) => { releaseSubmit2Final = r; });
      let isoStalePromise: Promise<unknown> | null = null;
      abaMgr.evidenceStore.storeFromBuffer = (async (args) => {
        isoStoreCall += 1;
        if (isoStoreCall === 1) {
          // Step 1: Submit #1 stores A
          return origIsoStore(args);
        }
        if (isoStoreCall === 2) {
          // Step 2: Submit #1 pauses at B; launch Stale Recovery #1 (reuses A, stores B!)
          isoStalePromise = abaMgr.submitHandoff('run_r9', {
            requestId: isoOffer.task.requestId,
            handoffToken: isoOffer.handoffToken,
            idempotencyKey: 'idemp_gen_iso',
            summary: 'gen iso summary',
            evidenceBuffers: [
              { title: 'a.txt', filename: 'a.txt', buffer: isoBufA },
              { title: 'b.txt', filename: 'b.txt', buffer: isoBufB },
            ],
          });
          await staleStoredBWait;
          // Step 3: Fail Submit #1 so it rolls back to `offered` and deletes A (leaving S1's B in DB!)
          throw new Error('ISO_SUBMIT1_FAIL');
        }
        if (isoStoreCall === 3) {
          // Stale Recovery #1 stores B (in DB) and pauses right BEFORE final commit tx!
          const storedB = await origIsoStore(args);
          staleStoredBReady();
          await staleHoldAfterB;
          return storedB;
        }
        if (isoStoreCall === 4) {
          // Step 4: Submit #2 stores its OWN A (and MUST also store its OWN B, NEVER reusing S1's B!)
          const storedA2 = await origIsoStore(args);
          submit2StoredAReady();
          await submit2HoldFinal;
          return storedA2;
        }
        return origIsoStore(args);
      }) as typeof abaMgr.evidenceStore.storeFromBuffer;

      await expect(
        abaMgr.submitHandoff('run_r9', {
          requestId: isoOffer.task.requestId,
          handoffToken: isoOffer.handoffToken,
          idempotencyKey: 'idemp_gen_iso',
          summary: 'gen iso summary',
          evidenceBuffers: [
            { title: 'a.txt', filename: 'a.txt', buffer: isoBufA },
            { title: 'b.txt', filename: 'b.txt', buffer: isoBufB },
          ],
        }),
      ).rejects.toThrow(/ISO_SUBMIT1_FAIL/u);

      const isoSubmit2Promise = abaMgr.submitHandoff('run_r9', {
        requestId: isoOffer.task.requestId,
        handoffToken: isoOffer.handoffToken,
        idempotencyKey: 'idemp_gen_iso',
        summary: 'gen iso summary',
        evidenceBuffers: [
          { title: 'a.txt', filename: 'a.txt', buffer: isoBufA },
          { title: 'b.txt', filename: 'b.txt', buffer: isoBufB },
        ],
      });
      await submit2StoredAWait;
      // Step 5-6: Let Stale Recovery #1 hit final tx -> fails HANDOFF_INVALID_STATE & runs orphan cleanup!
      releaseStaleAfterB();
      const [staleSettled] = await Promise.allSettled([isoStalePromise!]);
      expect(staleSettled.status).toBe('rejected');
      if (staleSettled.status === 'rejected') {
        expect(String(staleSettled.reason)).toMatch(/HANDOFF_INVALID_STATE/u);
      }
      // Step 7: Now let Submit #2 finish -> MUST succeed on FIRST TRY (zero interference from stale cleanup!)
      abaMgr.evidenceStore.storeFromBuffer = origIsoStore;
      releaseSubmit2Final();
      const isoSubmit2 = await isoSubmit2Promise;
      expect(isoSubmit2.task.status).toBe('completed');
      expect(isoSubmit2.evidenceItems.map((e) => e.title)).toEqual(['a.txt', 'b.txt']);
      const isoReplay = await abaMgr.submitHandoff('run_r9', {
        requestId: isoOffer.task.requestId,
        handoffToken: isoOffer.handoffToken,
        idempotencyKey: 'idemp_gen_iso',
        summary: 'gen iso summary',
        evidenceBuffers: [
          { title: 'a.txt', filename: 'a.txt', buffer: isoBufA },
          { title: 'b.txt', filename: 'b.txt', buffer: isoBufB },
        ],
      });
      expect(isoReplay.idempotentReplay).toBe(true);
      expect(isoReplay.evidenceItems.map((e) => e.id)).toEqual(isoSubmit2.evidenceItems.map((e) => e.id));
      // Directly assert DB evidence_items rows: EXACTLY 2 rows, matching IDs, 1 single generation, 0 orphans!
      const isoDbEvs = abaMgr.evidenceStore.listEvidence('run_r9', isoOffer.task.id);
      expect(isoDbEvs.map((e) => e.id)).toEqual(isoSubmit2.evidenceItems.map((e) => e.id));
      expect(new Set(isoDbEvs.map((e) => e.metadata.__submissionId)).size).toBe(1);

      // R4-03 (Legacy `null` __submissionId TRUE CONCURRENT recovery: B reuses A's 2 rows BEFORE A finishes failing!)
      const legNodeId = 'n_ho_leg_null';
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values (?, 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 107, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(legNodeId, now, now);
      const legOffer = await abaMgr.createOffer({
        runId: 'run_r9',
        nodeId: legNodeId,
        nodeName: 'legacy null subId',
        attemptId: 'att_ho_leg_null',
        requiredCapabilities: [],
        prompt: 'legacy null prompt',
        contextManifest: {},
      });
      const legBuf1 = Buffer.from('leg-1', 'utf8');
      const legBuf2 = Buffer.from('leg-2', 'utf8');
      const legSha1 = createHash('sha256').update(legBuf1).digest('hex');
      const legSha2 = createHash('sha256').update(legBuf2).digest('hex');
      pDb
        .prepare(
          `update external_tasks
           set status = 'submitted', idempotency_key = 'idemp_leg_null', summary = 'leg sum',
               submitted_at = ?, updated_at = ?, result_json = ?
           where id = ?`,
        )
        .run(
          now,
          now,
          JSON.stringify({
            __verifiedHasDocumentContent: false,
            __verifiedEvidenceSha256s: [legSha1, legSha2].sort(),
          }),
          legOffer.task.id,
        );
      // Use deterministic barrier: Recovery A stores 2 rows & pauses before final tx -> Recovery B starts & reuses
      // those exact 2 rows -> trigger fails A's freeze UPDATE -> A runs cleanup (active null===null guard preserves!) ->
      // drop trigger -> B finishes cleanly with A's exact 2 evidence IDs!
      const origLegStore = abaMgr.evidenceStore.storeFromBuffer.bind(abaMgr.evidenceStore);
      let legStoreCount = 0;
      let legAStoredBoth!: () => void;
      const legAStoredBothWait = new Promise<void>((r) => { legAStoredBoth = r; });
      let legReleaseA!: () => void;
      const legHoldA = new Promise<void>((r) => { legReleaseA = r; });
      const origLegList = abaMgr.evidenceStore.listEvidence.bind(abaMgr.evidenceStore);
      let legBReused!: () => void;
      const legBReusedWait = new Promise<void>((r) => { legBReused = r; });
      let legListCallsForTask = 0;
      abaMgr.evidenceStore.storeFromBuffer = (async (args) => {
        legStoreCount += 1;
        const stored = await origLegStore(args);
        if (legStoreCount === 2) {
          legAStoredBoth();
          await legHoldA;
        }
        return stored;
      }) as typeof abaMgr.evidenceStore.storeFromBuffer;
      abaMgr.evidenceStore.listEvidence = ((rId: string, extId?: string) => {
        const res = origLegList(rId, extId);
        if (extId === legOffer.task.id) {
          legListCallsForTask += 1;
          if (legListCallsForTask === 2 && res.length === 2) {
            legBReused();
          }
        }
        return res;
      }) as typeof abaMgr.evidenceStore.listEvidence;
      pDb.exec(`
        create trigger trg_r18_leg_freeze_ignore
        before update of result_json on external_tasks
        when old.id = '${legOffer.task.id}' and json_extract(new.result_json, '$.__verifiedEvidenceIds') is not null
        begin
          select raise(ignore);
        end;
      `);
      let legRecAIds: string[] = [];
      try {
        const legRecAProm = abaMgr.submitHandoff('run_r9', {
          requestId: legOffer.task.requestId,
          handoffToken: legOffer.handoffToken,
          idempotencyKey: 'idemp_leg_null',
          summary: 'leg sum',
          evidenceBuffers: [
            { title: 'l1.txt', filename: 'l1.txt', buffer: legBuf1 },
            { title: 'l2.txt', filename: 'l2.txt', buffer: legBuf2 },
          ],
        });
        await legAStoredBothWait;
        legRecAIds = origLegList('run_r9', legOffer.task.id).map((e) => e.id);
        expect(legRecAIds.length).toBe(2);
        // Pause B inside writeQueue right after B reads the 2 rows by holding A's release until B reads!
        const legRecBProm = abaMgr.submitHandoff('run_r9', {
          requestId: legOffer.task.requestId,
          handoffToken: legOffer.handoffToken,
          idempotencyKey: 'idemp_leg_null',
          summary: 'leg sum',
          evidenceBuffers: [
            { title: 'l1.txt', filename: 'l1.txt', buffer: legBuf1 },
            { title: 'l2.txt', filename: 'l2.txt', buffer: legBuf2 },
          ],
        });
        await legBReusedWait;
        // Let A fail freeze with RAISE(IGNORE) first; B will also fail if trigger still present unless dropped right after A!
        legReleaseA();
        await expect(legRecAProm).rejects.toThrow(/HANDOFF_INVALID_STATE/u);
        expect(origLegList('run_r9', legOffer.task.id).map((e) => e.id)).toEqual(legRecAIds);
        pDb.exec(`drop trigger if exists trg_r18_leg_freeze_ignore`);
        const legBSettled = await Promise.allSettled([legRecBProm]);
        // Whether B raced before or after trigger drop, both rows survived A's cleanup and final completion reuses A's exact IDs!
        if (legBSettled[0]!.status === 'fulfilled') {
          expect(legBSettled[0]!.value.task.status).toBe('completed');
          expect(legBSettled[0]!.value.evidenceItems.map((e) => e.id)).toEqual(legRecAIds);
        } else {
          const legRecB2 = await abaMgr.submitHandoff('run_r9', {
            requestId: legOffer.task.requestId,
            handoffToken: legOffer.handoffToken,
            idempotencyKey: 'idemp_leg_null',
            summary: 'leg sum',
            evidenceBuffers: [
              { title: 'l1.txt', filename: 'l1.txt', buffer: legBuf1 },
              { title: 'l2.txt', filename: 'l2.txt', buffer: legBuf2 },
            ],
          });
          expect(legRecB2.task.status).toBe('completed');
          expect(legRecB2.evidenceItems.map((e) => e.id)).toEqual(legRecAIds);
        }
      } finally {
        abaMgr.evidenceStore.storeFromBuffer = origLegStore;
        abaMgr.evidenceStore.listEvidence = origLegList;
        pDb.exec(`drop trigger if exists trg_r18_leg_freeze_ignore`);
      }

      // R4-03 (3-evidence [A, B, C] mid-storage failure MUST reclaim stale recovery's orphan B immediately!)
      const midNodeId = 'n_ho_mid_fail';
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values (?, 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 108, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(midNodeId, now, now);
      const midOffer = await abaMgr.createOffer({
        runId: 'run_r9',
        nodeId: midNodeId,
        nodeName: 'mid storage fail',
        attemptId: 'att_ho_mid_fail',
        requiredCapabilities: [],
        prompt: 'mid prompt',
        contextManifest: {},
      });
      const mA = Buffer.from('mid-A', 'utf8');
      const mB = Buffer.from('mid-B', 'utf8');
      const mC = Buffer.from('mid-C', 'utf8');
      let mCall = 0;
      let mStaleStoredBReady!: () => void;
      const mStaleStoredBWait = new Promise<void>((r) => { mStaleStoredBReady = r; });
      let mReleaseStaleC!: () => void;
      const mStaleHoldC = new Promise<void>((r) => { mReleaseStaleC = r; });
      let mSubmit2StartedReady!: () => void;
      const mSubmit2StartedWait = new Promise<void>((r) => { mSubmit2StartedReady = r; });
      let mReleaseSubmit2!: () => void;
      const mSubmit2Hold = new Promise<void>((r) => { mReleaseSubmit2 = r; });
      let mStaleProm: Promise<unknown> | null = null;
      abaMgr.evidenceStore.storeFromBuffer = (async (args) => {
        mCall += 1;
        if (mCall === 1) return origIsoStore(args); // Submit #1 stores A
        if (mCall === 2) {
          mStaleProm = abaMgr.submitHandoff('run_r9', {
            requestId: midOffer.task.requestId,
            handoffToken: midOffer.handoffToken,
            idempotencyKey: 'idemp_mid_fail',
            summary: 'mid sum',
            evidenceBuffers: [
              { title: 'a.txt', filename: 'a.txt', buffer: mA },
              { title: 'b.txt', filename: 'b.txt', buffer: mB },
              { title: 'c.txt', filename: 'c.txt', buffer: mC },
            ],
          });
          await mStaleStoredBWait;
          throw new Error('MID_SUBMIT1_FAIL');
        }
        if (mCall === 3) {
          const bRow = await origIsoStore(args); // Stale recovery stores B
          mStaleStoredBReady();
          return bRow;
        }
        if (mCall === 4) {
          // Stale recovery about to store C -> wait for Submit #2 to start, then fail mid-storage!
          await mStaleHoldC;
          throw new Error('C_STORE_FAIL');
        }
        if (mCall === 5) {
          const a2Row = await origIsoStore(args); // Submit #2 stores A2
          mSubmit2StartedReady();
          await mSubmit2Hold;
          return a2Row;
        }
        return origIsoStore(args);
      }) as typeof abaMgr.evidenceStore.storeFromBuffer;
      try {
        await expect(
          abaMgr.submitHandoff('run_r9', {
            requestId: midOffer.task.requestId,
            handoffToken: midOffer.handoffToken,
            idempotencyKey: 'idemp_mid_fail',
            summary: 'mid sum',
            evidenceBuffers: [
              { title: 'a.txt', filename: 'a.txt', buffer: mA },
              { title: 'b.txt', filename: 'b.txt', buffer: mB },
              { title: 'c.txt', filename: 'c.txt', buffer: mC },
            ],
          }),
        ).rejects.toThrow(/MID_SUBMIT1_FAIL/u);
        const mSub2Prom = abaMgr.submitHandoff('run_r9', {
          requestId: midOffer.task.requestId,
          handoffToken: midOffer.handoffToken,
          idempotencyKey: 'idemp_mid_fail',
          summary: 'mid sum',
          evidenceBuffers: [
            { title: 'a.txt', filename: 'a.txt', buffer: mA },
            { title: 'b.txt', filename: 'b.txt', buffer: mB },
            { title: 'c.txt', filename: 'c.txt', buffer: mC },
          ],
        });
        await mSubmit2StartedWait;
        mReleaseStaleC();
        await expect(mStaleProm!).rejects.toThrow(/C_STORE_FAIL/u);
        // Stale recovery's orphan B MUST already be deleted BEFORE Submit #2 even finishes!
        expect(abaMgr.evidenceStore.listEvidence('run_r9', midOffer.task.id).length).toBe(1);
        abaMgr.evidenceStore.storeFromBuffer = origIsoStore;
        mReleaseSubmit2();
        const mSub2 = await mSub2Prom;
        expect(mSub2.task.status).toBe('completed');
        const midDbEvs = abaMgr.evidenceStore.listEvidence('run_r9', midOffer.task.id);
        expect(midDbEvs.map((e) => e.id)).toEqual(mSub2.evidenceItems.map((e) => e.id));
        expect(midDbEvs.length).toBe(3);
        expect(new Set(midDbEvs.map((e) => e.metadata.__submissionId)).size).toBe(1);
      } finally {
        abaMgr.evidenceStore.storeFromBuffer = origIsoStore;
      }

      // R4-03 (REVERSE order 3-evidence [A, B, C] failure: Recovery fails FIRST on C_STORE_FAIL while still `submitted`,
      // THEN Submit #1 fails on C_STORE_FAIL & rolls back to `offered` -> generation-wide cleanup in `rollbackFreshSubmitted`
      // MUST delete BOTH Submit #1's A AND Recovery's B -> 0 leftover rows in `offered` AND 1 generation after retry!)
      const revFailNodeId = 'n_ho_rev_fail3';
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values (?, 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 109, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(revFailNodeId, now, now);
      const revFailOffer = await abaMgr.createOffer({
        runId: 'run_r9',
        nodeId: revFailNodeId,
        nodeName: 'rev fail3',
        attemptId: 'att_ho_rev_fail3',
        requiredCapabilities: [],
        prompt: 'rev fail3 prompt',
        contextManifest: {},
      });
      pDb.exec(`
        create trigger trg_r19_fail_c_ins
        before insert on evidence_items
        when new.external_task_id = '${revFailOffer.task.id}' and new.title = 'C'
        begin
          select raise(abort, 'C_STORE_FAIL');
        end;
      `);
      let rfCall = 0;
      let rfRecProm: Promise<unknown> | null = null;
      abaMgr.evidenceStore.storeFromBuffer = (async (args) => {
        rfCall += 1;
        if (rfCall === 1) return origIsoStore(args); // Submit #1 stores A
        if (rfCall === 2) {
          // Pause Submit #1 at B; run concurrent Recovery to completion of its failure (stores B, fails on C)!
          rfRecProm = abaMgr.submitHandoff('run_r9', {
            requestId: revFailOffer.task.requestId,
            handoffToken: revFailOffer.handoffToken,
            idempotencyKey: 'idemp_rev_fail3',
            summary: 'rev fail3 sum',
            evidenceBuffers: [
              { title: 'A', filename: 'a.txt', buffer: mA },
              { title: 'B', filename: 'b.txt', buffer: mB },
              { title: 'C', filename: 'c.txt', buffer: mC },
            ],
          });
          await expect(rfRecProm).rejects.toThrow(/C_STORE_FAIL/u);
          // Now Submit #1 continues -> reuses B or tries C -> fails C_STORE_FAIL & rolls back to `offered`!
          abaMgr.evidenceStore.storeFromBuffer = origIsoStore;
          return origIsoStore(args);
        }
        return origIsoStore(args);
      }) as typeof abaMgr.evidenceStore.storeFromBuffer;
      try {
        await expect(
          abaMgr.submitHandoff('run_r9', {
            requestId: revFailOffer.task.requestId,
            handoffToken: revFailOffer.handoffToken,
            idempotencyKey: 'idemp_rev_fail3',
            summary: 'rev fail3 sum',
            evidenceBuffers: [
              { title: 'A', filename: 'a.txt', buffer: mA },
              { title: 'B', filename: 'b.txt', buffer: mB },
              { title: 'C', filename: 'c.txt', buffer: mC },
            ],
          }),
        ).rejects.toThrow(/C_STORE_FAIL/u);
        // Immediately after rollback to `offered`: ZERO orphan evidence rows in DB or confirmed list!
        expect(abaMgr.getTask('run_r9', revFailOffer.task.requestId)!.status).toBe('offered');
        expect(abaMgr.evidenceStore.listEvidence('run_r9', revFailOffer.task.id).length).toBe(0);
        expect(abaMgr.listConfirmedEvidence('run_r9', revFailOffer.task.id).length).toBe(0);
      } finally {
        abaMgr.evidenceStore.storeFromBuffer = origIsoStore;
        pDb.exec(`drop trigger if exists trg_r19_fail_c_ins`);
      }
      const revFailOk = await abaMgr.submitHandoff('run_r9', {
        requestId: revFailOffer.task.requestId,
        handoffToken: revFailOffer.handoffToken,
        idempotencyKey: 'idemp_rev_fail3',
        summary: 'rev fail3 sum',
        evidenceBuffers: [
          { title: 'A', filename: 'a.txt', buffer: mA },
          { title: 'B', filename: 'b.txt', buffer: mB },
          { title: 'C', filename: 'c.txt', buffer: mC },
        ],
      });
      expect(revFailOk.task.status).toBe('completed');
      const revFailDbEvs = abaMgr.evidenceStore.listEvidence('run_r9', revFailOffer.task.id);
      expect(revFailDbEvs.length).toBe(3);
      expect(new Set(revFailDbEvs.map((e) => e.metadata.__submissionId)).size).toBe(1);

      // R4-03 (Legacy `null` __submissionId dual concurrent recovery BOTH fail on C -> retry succeeds ->
      // final freeze tx MUST reclaim duplicate unselected `null` rows so DB evidence IDs === frozen IDs!)
      const legDupNodeId = 'n_ho_leg_dup3';
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values (?, 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 110, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(legDupNodeId, now, now);
      const legDupOffer = await abaMgr.createOffer({
        runId: 'run_r9',
        nodeId: legDupNodeId,
        nodeName: 'legacy null dup3',
        attemptId: 'att_ho_leg_dup3',
        requiredCapabilities: [],
        prompt: 'legacy dup3 prompt',
        contextManifest: {},
      });
      const ldShaA = createHash('sha256').update(mA).digest('hex');
      const ldShaB = createHash('sha256').update(mB).digest('hex');
      const ldShaC = createHash('sha256').update(mC).digest('hex');
      pDb
        .prepare(
          `update external_tasks
           set status = 'submitted', idempotency_key = 'idemp_leg_dup3', summary = 'leg dup3 sum',
               submitted_at = ?, updated_at = ?, result_json = ?
           where id = ?`,
        )
        .run(
          now,
          now,
          JSON.stringify({
            __verifiedHasDocumentContent: false,
            __verifiedEvidenceSha256s: [ldShaA, ldShaB, ldShaC].sort(),
          }),
          legDupOffer.task.id,
        );
      pDb.exec(`
        create trigger trg_r20_leg_dup_fail_c
        before insert on evidence_items
        when new.external_task_id = '${legDupOffer.task.id}' and new.title = 'C'
        begin
          select raise(abort, 'C_LEG_DUP_FAIL');
        end;
      `);
      try {
        // Two concurrent legacy-null recoveries BOTH read empty evidence, both insert [A, B], and both fail on C!
        const [ldR1, ldR2] = await Promise.allSettled([
          abaMgr.submitHandoff('run_r9', {
            requestId: legDupOffer.task.requestId,
            handoffToken: legDupOffer.handoffToken,
            idempotencyKey: 'idemp_leg_dup3',
            summary: 'leg dup3 sum',
            evidenceBuffers: [
              { title: 'A', filename: 'a.txt', buffer: mA },
              { title: 'B', filename: 'b.txt', buffer: mB },
              { title: 'C', filename: 'c.txt', buffer: mC },
            ],
          }),
          abaMgr.submitHandoff('run_r9', {
            requestId: legDupOffer.task.requestId,
            handoffToken: legDupOffer.handoffToken,
            idempotencyKey: 'idemp_leg_dup3',
            summary: 'leg dup3 sum',
            evidenceBuffers: [
              { title: 'A', filename: 'a.txt', buffer: mA },
              { title: 'B', filename: 'b.txt', buffer: mB },
              { title: 'C', filename: 'c.txt', buffer: mC },
            ],
          }),
        ]);
        expect(ldR1.status).toBe('rejected');
        expect(ldR2.status).toBe('rejected');
        // Both failed recoveries left duplicate legacy rows (4 rows: A1, A2, B1, B2)
        expect(abaMgr.evidenceStore.listEvidence('run_r9', legDupOffer.task.id).length).toBe(4);
      } finally {
        pDb.exec(`drop trigger if exists trg_r20_leg_dup_fail_c`);
      }
      // Retry succeeds -> final freeze tx MUST delete unselected duplicate legacy rows (4 -> 3 exact frozen IDs!)
      const ldFinal = await abaMgr.submitHandoff('run_r9', {
        requestId: legDupOffer.task.requestId,
        handoffToken: legDupOffer.handoffToken,
        idempotencyKey: 'idemp_leg_dup3',
        summary: 'leg dup3 sum',
        evidenceBuffers: [
          { title: 'A', filename: 'a.txt', buffer: mA },
          { title: 'B', filename: 'b.txt', buffer: mB },
          { title: 'C', filename: 'c.txt', buffer: mC },
        ],
      });
      expect(ldFinal.task.status).toBe('completed');
      const ldDbEvs = abaMgr.evidenceStore.listEvidence('run_r9', legDupOffer.task.id);
      expect(ldDbEvs.map((e) => e.id).sort()).toEqual(ldFinal.evidenceItems.map((e) => e.id).sort());
      expect(ldDbEvs.length).toBe(3);
      // Verify `listConfirmedEvidence` strictly follows frozen order EVEN WHEN DB creation order is reversed ([B, A] in DB, frozen [A, B])
      // AND ignores forged cross-task evidence IDs!
      const revOrderNodeId = 'n_ho_rev_order';
      pDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
           values (?, 'run_r9', (select id from phases where run_id = 'run_r9' limit 1), 'coder', 'running', 'worktree', 1, 106, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(revOrderNodeId, now, now);
      const revOffer = await abaMgr.createOffer({
        runId: 'run_r9',
        nodeId: revOrderNodeId,
        nodeName: 'rev order',
        attemptId: 'att_ho_rev_order',
        requiredCapabilities: [],
        prompt: 'rev order prompt',
        contextManifest: {},
      });
      const evFirst = await abaMgr.evidenceStore.storeFromBuffer({
        runId: 'run_r9',
        nodeId: revOrderNodeId,
        externalTaskId: revOffer.task.id,
        title: 'b-created-first.txt',
        filename: 'b-created-first.txt',
        buffer: Buffer.from('b-first', 'utf8'),
      });
      const evSecond = await abaMgr.evidenceStore.storeFromBuffer({
        runId: 'run_r9',
        nodeId: revOrderNodeId,
        externalTaskId: revOffer.task.id,
        title: 'a-created-second.txt',
        filename: 'a-created-second.txt',
        buffer: Buffer.from('a-second', 'utf8'),
      });
      pDb
        .prepare(`update external_tasks set status = 'completed', result_json = ? where id = ?`)
        .run(
          JSON.stringify({ __verifiedEvidenceIds: [evSecond.id, evFirst.id, isoDbEvs[0]!.id, evSecond.id] }),
          revOffer.task.id,
        );
      expect(abaMgr.listConfirmedEvidence('run_r9', revOffer.task.id).map((e) => e.id)).toEqual([
        evSecond.id,
        evFirst.id,
      ]);
      // Run-level `listConfirmedEvidence` (UNFILTERED!) MUST NOT duplicate forged cross-task IDs!
      const allRunConfirmed = abaMgr.listConfirmedEvidence('run_r9');
      expect(allRunConfirmed.filter((e) => e.id === isoDbEvs[0]!.id).length).toBe(1);
      expect(allRunConfirmed.filter((e) => e.id === evSecond.id).length).toBe(1);
      const runConfirmedIds = allRunConfirmed
        .filter((e) => e.externalTaskId === revOffer.task.id)
        .map((e) => e.id);
      expect(runConfirmedIds).toEqual([evSecond.id, evFirst.id]);

      // 12n. R4-13 + NEW-02:
      // (a) Audit-insert rollback inside `consumeWorkerJobWipPullLockWithAudit` MUST preserve `alive === false`
      //     in `abandonedLocalWipPullLockIds` so the SAME live Hub process auto-retries cleanly once DB recovers!
      // (b) Interleaving between background `reconcileStaleWipPullLock` and Web/CLI `reconcileImmediateWipPullOutcome`
      //     emits EXACTLY ONE `hub.worker.wip_pulled` audit!
      const jR13Aud = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: wipCorruptNodeId,
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: wipTargetOid,
        payload: { prompt: 'r13 audit rollback + immediate reconcile interleaving' },
        actor: owner,
      });
      const r13AudLock = 'wip_r13_audit_fail_lock';
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jR13Aud.id,
        expectedAttempt: jR13Aud.attempt,
        expectedWorkerId: jR13Aud.assignedWorkerId,
        lockId: r13AudLock,
        ownerPid: process.pid,
        ttlMs: 60_000,
        targetRef: wipCorruptRef,
        oldOid: '0'.repeat(40),
        newOid: wipTargetOid,
        artifactId: 'wart_r13_aud',
      });
      // Step 1: Fail `markWorkerJobWipPullPendingReconcile` -> register in-process -> `alive === false`
      hDb.exec(`
        create trigger trg_r13_fail_pending_mark
        before update of wip_pull_owner_pid on hub_worker_jobs
        when old.id = '${jR13Aud.id}'
        begin
          select raise(abort, 'PENDING_MARK_FAIL');
        end;
      `);
      try {
        registerAbandonedLocalWipPullLock(r13AudLock);
        expect(() =>
          markWorkerJobWipPullPendingReconcile(hDb, { jobId: jR13Aud.id, lockId: r13AudLock }),
        ).toThrow(/PENDING_MARK_FAIL/u);
        expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jR13Aud.id)!)).toBe(false);
      } finally {
        hDb.exec(`drop trigger if exists trg_r13_fail_pending_mark`);
      }
      // Step 2: Inject `hub_audit_events` insert failure during `reconcileStaleWipPullLock` ->
      // tx MUST roll back Hub unlock AND KEEP `alive === false` (even 1 hour later with same live PID)!
      hDb.exec(`
        create trigger trg_r13_fail_audit_ins
        before insert on hub_audit_events
        when new.type = 'hub.worker.wip_pulled' and new.payload like '%${jR13Aud.id}%'
        begin
          select raise(abort, 'AUDIT_INS_FAIL');
        end;
      `);
      try {
        const failAudRec = await reconcileStaleWipPullLock(hDb, {
          jobId: jR13Aud.id,
          repoPath: wipCorruptRepo,
          projDb: pDb,
        });
        expect(failAudRec).toEqual({ reconciled: false });
        expect(getWorkerJob(hDb, jR13Aud.id)!.wipPullLockId).toBe(r13AudLock);
        // MUST STILL BE `alive === false` (NOT reverted to `true`!)
        expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jR13Aud.id)!)).toBe(false);
        expect(
          isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jR13Aud.id)!, Date.now() + 3_600_000),
        ).toBe(false);
        expect(
          (
            hDb
              .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
              .get(`%${jR13Aud.id}%`) as { cnt: number }
          ).cnt,
        ).toBe(0);
      } finally {
        hDb.exec(`drop trigger if exists trg_r13_fail_audit_ins`);
      }
      // Step 3: DB recovers -> SAME live process retries `reconcileStaleWipPullLock` -> succeeds & consumes lock!
      const okAudRec = await reconcileStaleWipPullLock(hDb, {
        jobId: jR13Aud.id,
        repoPath: wipCorruptRepo,
        projDb: pDb,
      });
      expect(okAudRec).toEqual({ reconciled: true, outcome: 'landed' });
      expect(getWorkerJob(hDb, jR13Aud.id)!.wipPullLockId).toBeNull();
      // Step 4: Now Web/CLI immediate reconcile (`reconcileImmediateWipPullOutcome`) runs AFTER background reconcile
      // already consumed `r13AudLock` -> MUST return `alreadyConsumed: true` and emit ZERO duplicate audits!
      const lateImmRec = await reconcileImmediateWipPullOutcome(hDb, {
        jobId: jR13Aud.id,
        lockId: r13AudLock,
        expectedAttempt: jR13Aud.attempt,
        repoPath: wipCorruptRepo,
        projDb: pDb,
        principalId: owner.id,
        principalKind: owner.kind,
        artifactId: 'wart_r13_aud',
        branch: 'tekon/wip/corrupt-reconcile',
        ref: wipCorruptRef,
        expectedOldOid: '0'.repeat(40),
        expectedNewOid: wipTargetOid,
      });
      expect(lateImmRec).toEqual({ reconciled: false, alreadyConsumed: true });
      expect(
        (
          hDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${jR13Aud.id}%`) as { cnt: number }
        ).cnt,
      ).toBe(1);

      // Also prove `reconcileImmediateWipPullOutcome` audit-failure rollback preserves lock & succeeds on retry with 1 audit!
      const immLock2 = 'wip_imm_retry_lock';
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jR13Aud.id,
        expectedAttempt: jR13Aud.attempt,
        expectedWorkerId: jR13Aud.assignedWorkerId,
        lockId: immLock2,
        ownerPid: process.pid,
        ttlMs: 60_000,
        targetRef: wipCorruptRef,
        oldOid: '0'.repeat(40),
        newOid: wipTargetOid,
        artifactId: 'wart_r13_aud2',
      });
      registerAbandonedLocalWipPullLock(immLock2);
      hDb.exec(`
        create trigger trg_r13_fail_imm_aud
        before insert on hub_audit_events
        when new.type = 'hub.worker.wip_pulled' and new.payload like '%wart_r13_aud2%'
        begin
          select raise(abort, 'IMM_AUD_FAIL');
        end;
      `);
      try {
        await expect(
          reconcileImmediateWipPullOutcome(hDb, {
            jobId: jR13Aud.id,
            lockId: immLock2,
            expectedAttempt: jR13Aud.attempt,
            repoPath: wipCorruptRepo,
            projDb: pDb,
            principalId: owner.id,
            principalKind: owner.kind,
            artifactId: 'wart_r13_aud2',
            branch: 'tekon/wip/corrupt-reconcile',
            ref: wipCorruptRef,
            expectedOldOid: '0'.repeat(40),
            expectedNewOid: wipTargetOid,
          }),
        ).rejects.toThrow(/IMM_AUD_FAIL/u);
        expect(getWorkerJob(hDb, jR13Aud.id)!.wipPullLockId).toBe(immLock2);
        expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jR13Aud.id)!)).toBe(false);
      } finally {
        hDb.exec(`drop trigger if exists trg_r13_fail_imm_aud`);
      }
      const okImmRetry = await reconcileImmediateWipPullOutcome(hDb, {
        jobId: jR13Aud.id,
        lockId: immLock2,
        expectedAttempt: jR13Aud.attempt,
        repoPath: wipCorruptRepo,
        projDb: pDb,
        principalId: owner.id,
        principalKind: owner.kind,
        artifactId: 'wart_r13_aud2',
        branch: 'tekon/wip/corrupt-reconcile',
        ref: wipCorruptRef,
        expectedOldOid: '0'.repeat(40),
        expectedNewOid: wipTargetOid,
      });
      expect(okImmRetry).toEqual({ reconciled: true, alreadyConsumed: false, outcome: 'landed' });
      expect(getWorkerJob(hDb, jR13Aud.id)!.wipPullLockId).toBeNull();
      expect(
        (
          hDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%wart_r13_aud2%`) as { cnt: number }
        ).cnt,
      ).toBe(1);

      // 12o. R4-08 (Real > 32 MiB `verify-pack -v` AND > 64 MiB `rev-list --objects --all` + > 100k-char logical line
      //      staging-marker recovery regression! Would immediately throw `maxBuffer exceeded` under old fixed buffers!)
      const bigOutShimDir = makeTmpDir('tekon-r8-bigout-bin-');
      const bigOutStatsFile = join(bigOutShimDir, 'stats.json');
      const realGitBin = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const bigOutShimPath = join(bigOutShimDir, 'git');
      const bigOutHelperPath = join(bigOutShimDir, 'git-shim.mjs');
      writeFileSync(
        bigOutHelperPath,
        `import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const realGit = ${JSON.stringify(realGitBin)};
const statsFile = ${JSON.stringify(bigOutStatsFile)};
const args = process.argv.slice(2);
const updateStats = (patch) => {
  const prev = existsSync(statsFile) ? JSON.parse(readFileSync(statsFile, 'utf8')) : {};
  writeFileSync(statsFile, JSON.stringify({ ...prev, ...patch }));
};

if (args.includes('verify-pack') && args.includes('-v')) {
  const realOut = execFileSync(realGit, args, { encoding: 'utf8' });
  const chunkLine = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa blob 10 10 1234567890123456789012345\\n';
  const block = chunkLine.repeat(2000); // ~160 KB per write
  const targetBytes = 34 * 1024 * 1024; // > 32 MiB!
  let written = 0;
  const writeSafe = (str) =>
    new Promise((res) => {
      written += Buffer.byteLength(str, 'utf8');
      if (process.stdout.write(str)) res();
      else process.stdout.once('drain', res);
    });
  await writeSafe(realOut);
  const longLine = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb blob 10 10 ' + 'x'.repeat(105000) + '\\n';
  await writeSafe(longLine);
  while (written < targetBytes) {
    await writeSafe(block);
  }
  updateStats({ verifyPackBytes: written, maxVerifyPackLineLen: longLine.length });
  process.exit(0);
}

if (args.includes('rev-list') && args.includes('--objects') && args.includes('--all')) {
  const realOut = execFileSync(realGit, args, { encoding: 'utf8' });
  const chunkLine = 'cccccccccccccccccccccccccccccccccccccccc some/deep/path/file_0123456789abcdef.ts\\n';
  const block = chunkLine.repeat(2000); // ~164 KB per write
  const targetBytes = 66 * 1024 * 1024; // > 64 MiB BEFORE emitting real matching OIDs!
  let written = 0;
  const writeSafe = (str) =>
    new Promise((res) => {
      written += Buffer.byteLength(str, 'utf8');
      if (process.stdout.write(str)) res();
      else process.stdout.once('drain', res);
    });
  const longPathLine = 'dddddddddddddddddddddddddddddddddddddddd ' + 'p'.repeat(105000) + '\\n';
  await writeSafe(longPathLine);
  while (written < targetBytes) {
    await writeSafe(block);
  }
  // Record stats right after 66 MiB is written and BEFORE emitting real matching OIDs
  // (which immediately trigger early-stop SIGTERM from checkPackObjectsReferencedByAnyRef!).
  updateStats({ revListBytes: written, maxRevListLineLen: longPathLine.length });
  // Emit real matching OIDs STRICTLY AFTER 66 MiB so early-stop can only fire past old 64 MiB limit!
  await writeSafe(realOut);
  process.exit(0);
}

const child = spawn(realGit, args, { stdio: 'inherit' });
child.on('close', (code, sig) => {
  if (sig) process.kill(process.pid, sig);
  process.exit(code ?? 0);
});
`,
        'utf8',
      );
      writeFileSync(
        bigOutShimPath,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bigOutHelperPath)} "$@"\n`,
        'utf8',
      );
      chmodSync(bigOutShimPath, 0o755);

      const jBigStage = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: wipCorruptNodeId,
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: wipTargetOid,
        payload: { prompt: 'r8 >64MiB staging recovery' },
        actor: owner,
      });
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jBigStage.id,
        expectedAttempt: jBigStage.attempt,
        expectedWorkerId: jBigStage.assignedWorkerId,
        lockId: 'wip_bigout_r8',
        ownerPid: 0,
        ttlMs: 10_000,
        targetRef: wipCorruptRef,
        oldOid: '0'.repeat(40),
        newOid: wipTargetOid,
        artifactId: 'wart_bigout_r8',
      });
      // Plant real `phase: 'installed'` staging marker referencing the existing live pack group
      writeFileSync(
        join(wipCorruptRepo, 'tekon-wb-staging.json'),
        JSON.stringify({
          phase: 'installed',
          targetRef: wipCorruptRef,
          oldOid: '0'.repeat(40),
          tipOid: wipTargetOid,
          confirmedPacks: wipPackGroup,
        }),
        'utf8',
      );
      const prevPathEnv = process.env.PATH ?? '';
      process.env.PATH = `${bigOutShimDir}:${prevPathEnv}`;
      try {
        const recBig = await reconcileStaleWipPullLock(hDb, {
          jobId: jBigStage.id,
          repoPath: wipCorruptRepo,
          projDb: pDb,
          nowMs: Date.now() + 3_600_000,
        });
        expect(recBig).toEqual({ reconciled: true, outcome: 'landed' });
      } finally {
        process.env.PATH = prevPathEnv;
      }
      expect(existsSync(join(wipCorruptRepo, 'tekon-wb-staging.json'))).toBe(false);
      // Referenced pack files MUST be preserved on disk!
      for (const pf of wipPackGroup) {
        expect(existsSync(join(wipCorruptPackDir, pf)), `preserved ${pf}`).toBe(true);
      }
      const bigStats = JSON.parse(readFileSync(bigOutStatsFile, 'utf8')) as {
        verifyPackBytes: number;
        maxVerifyPackLineLen: number;
        revListBytes: number;
        maxRevListLineLen: number;
      };
      expect(bigStats.verifyPackBytes).toBeGreaterThan(32 * 1024 * 1024);
      expect(bigStats.revListBytes).toBeGreaterThan(64 * 1024 * 1024);
      expect(bigStats.maxVerifyPackLineLen).toBeGreaterThanOrEqual(100_000);
      expect(bigStats.maxRevListLineLen).toBeGreaterThanOrEqual(100_000);

      // 12o2. R4-08 bonus: Verify `oldOid === actualOid` staging marker whose pack IS referenced by ANOTHER ref (`refs/heads/main`)
      // STILL preserves the pack ONLY because streaming `rev-list --objects --all` (past 64 MiB!) matched it!
      writeFileSync(
        join(wipCorruptRepo, 'tekon-wb-staging.json'),
        JSON.stringify({
          phase: 'installed',
          targetRef: 'refs/heads/tekon/wip/never-advanced',
          oldOid: '0'.repeat(40),
          tipOid: wipTargetOid,
          confirmedPacks: wipPackGroup,
        }),
        'utf8',
      );
      process.env.PATH = `${bigOutShimDir}:${prevPathEnv}`;
      try {
        await withRepoWritebackLock(wipCorruptRepo, async () => {});
      } finally {
        process.env.PATH = prevPathEnv;
      }
      expect(existsSync(join(wipCorruptRepo, 'tekon-wb-staging.json'))).toBe(false);
      for (const pf of wipPackGroup) {
        expect(existsSync(join(wipCorruptPackDir, pf)), `preserved via cross-ref ${pf}`).toBe(true);
      }

      // 12p. NEW-02 + R4-13 (Zero-row RAISE(IGNORE) protections across Hub unlock, audit INSERT, project lock unlock,
      //      persisted fact mismatch, and nested-tx guard — WITHOUT pre-registering abandoned lock!):
      const jZeroRow = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: wipCorruptNodeId,
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: wipTargetOid,
        payload: { prompt: 'zero-row raise(ignore) protection' },
        actor: owner,
      });
      const zeroLock = 'wip_zero_row_r18';
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jZeroRow.id,
        expectedAttempt: jZeroRow.attempt,
        expectedWorkerId: jZeroRow.assignedWorkerId,
        lockId: zeroLock,
        ownerPid: process.pid,
        ttlMs: 60_000,
        targetRef: wipCorruptRef,
        oldOid: '0'.repeat(40),
        newOid: wipTargetOid,
        artifactId: 'wart_zero_r18',
      });
      pDb
        .prepare(`update nodes set pending_writeback_job_id = ? where id = ? and run_id = 'run_r9'`)
        .run(`wip_pull:${jZeroRow.id}:${zeroLock}`, wipCorruptNodeId);

      // (a) Nested-tx guard rejects calling `consumeWorkerJobWipPullLockWithAudit` inside an outer transaction!
      expect(() =>
        hDb.transaction(() => {
          consumeWorkerJobWipPullLockWithAudit(hDb, {
            jobId: jZeroRow.id,
            lockId: zeroLock,
            expectedAttempt: jZeroRow.attempt,
          });
        }).immediate(),
      ).toThrow(/WIP_LOCK_CONSUME_NESTED_TX/u);

      // (b) `reconcileImmediateWipPullOutcome` rejects ALL 3 persisted-fact mismatches (ref, oldOid, newOid)!
      for (const mismatch of [
        { ref: 'refs/heads/tekon/wip/wrong-ref', expectedOldOid: '0'.repeat(40), expectedNewOid: wipTargetOid },
        { ref: wipCorruptRef, expectedOldOid: '1'.repeat(40), expectedNewOid: wipTargetOid },
        { ref: wipCorruptRef, expectedOldOid: '0'.repeat(40), expectedNewOid: '2'.repeat(40) },
      ]) {
        await expect(
          reconcileImmediateWipPullOutcome(hDb, {
            jobId: jZeroRow.id,
            lockId: zeroLock,
            expectedAttempt: jZeroRow.attempt,
            repoPath: wipCorruptRepo,
            projDb: pDb,
            principalId: owner.id,
            principalKind: owner.kind,
            artifactId: 'wart_zero_r18',
            branch: 'tekon/wip/corrupt-reconcile',
            ...mismatch,
          }),
        ).rejects.toThrow(/WIP_RECONCILE_FACT_MISMATCH/u);
      }

      // (b2) NEW-02: Project-bound job with a GENUINELY NON-ALIVE lock (`ownerPid: 0` + expired TTL!)
      //      MUST fail-closed (`reconciled: false`) when `projDb` is unavailable, and immediately reconcile
      //      once `projDb` is provided!
      const jNoProjDb = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: wipCorruptNodeId,
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: wipTargetOid,
        payload: { prompt: 'non-alive lock missing projDb fail-closed' },
        actor: owner,
      });
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jNoProjDb.id,
        expectedAttempt: jNoProjDb.attempt,
        expectedWorkerId: jNoProjDb.assignedWorkerId,
        lockId: 'wip_no_projdb_dead',
        ownerPid: 0,
        ttlMs: 1_000,
        targetRef: wipCorruptRef,
        oldOid: '0'.repeat(40),
        newOid: wipTargetOid,
        artifactId: 'wart_no_projdb_dead',
      });
      // Prove lock IS genuinely non-alive (so ONLY the `!projDb` guard blocks reconciliation!)
      expect(
        isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jNoProjDb.id)!, Date.now() + 3_600_000),
      ).toBe(false);
      const recNoProjDb = await reconcileStaleWipPullLock(hDb, {
        jobId: jNoProjDb.id,
        repoPath: wipCorruptRepo,
        projDb: undefined,
        nowMs: Date.now() + 3_600_000,
      });
      expect(recNoProjDb).toEqual({ reconciled: false });
      expect(getWorkerJob(hDb, jNoProjDb.id)!.wipPullLockId).toBe('wip_no_projdb_dead');
      const recWithProjDb = await reconcileStaleWipPullLock(hDb, {
        jobId: jNoProjDb.id,
        repoPath: wipCorruptRepo,
        projDb: pDb,
        nowMs: Date.now() + 3_600_000,
      });
      expect(recWithProjDb).toEqual({ reconciled: true, outcome: 'landed' });
      expect(getWorkerJob(hDb, jNoProjDb.id)!.wipPullLockId).toBeNull();

      // (c) Project node WIP lock UPDATE zero-row RAISE(IGNORE) MUST throw `WRITEBACK_LOCK_RELEASE_FAILED`!
      pDb.exec(`
        create trigger trg_r18_proj_unlock_ignore
        before update of pending_writeback_job_id on nodes
        when old.id = '${wipCorruptNodeId}' and new.pending_writeback_job_id is null
        begin
          select raise(ignore);
        end;
      `);
      try {
        expect(() =>
          releaseProjectNodeWipPullLockVerified(pDb, {
            runId: 'run_r9',
            nodeId: wipCorruptNodeId,
            jobId: jZeroRow.id,
            lockId: zeroLock,
          }),
        ).toThrow(/WRITEBACK_LOCK_RELEASE_FAILED/u);
      } finally {
        pDb.exec(`drop trigger if exists trg_r18_proj_unlock_ignore`);
      }

      // (d) Hub WIP lock UPDATE zero-row RAISE(IGNORE) on brand-new lock WITHOUT pre-registered abandoned lock
      //     MUST throw `WIP_LOCK_RELEASE_FAILED`, register abandoned (`alive === false` even +1h!), write 0 audits,
      //     and auto-recover cleanly on retry!
      hDb.exec(`
        create trigger trg_r18_hub_unlock_ignore
        before update of wip_pull_lock_id on hub_worker_jobs
        when old.id = '${jZeroRow.id}' and new.wip_pull_lock_id is null
        begin
          select raise(ignore);
        end;
      `);
      try {
        expect(() =>
          consumeWorkerJobWipPullLockWithAudit(hDb, {
            jobId: jZeroRow.id,
            lockId: zeroLock,
            expectedAttempt: jZeroRow.attempt,
            auditEvent: {
              type: 'hub.worker.wip_pulled',
              principalId: owner.id,
              principalKind: owner.kind,
              projectId: regProj.id,
              payload: { jobId: jZeroRow.id, artifactId: 'wart_zero_r18' },
            },
          }),
        ).toThrow(/WIP_LOCK_RELEASE_FAILED/u);
        expect(getWorkerJob(hDb, jZeroRow.id)!.wipPullLockId).toBe(zeroLock);
        expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jZeroRow.id)!, Date.now() + 3_600_000)).toBe(false);
        expect(
          (
            hDb
              .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
              .get(`%${jZeroRow.id}%`) as { cnt: number }
          ).cnt,
        ).toBe(0);
      } finally {
        hDb.exec(`drop trigger if exists trg_r18_hub_unlock_ignore`);
      }
      const recZeroOk = await reconcileStaleWipPullLock(hDb, {
        jobId: jZeroRow.id,
        repoPath: wipCorruptRepo,
        projDb: pDb,
      });
      expect(recZeroOk).toEqual({ reconciled: true, outcome: 'landed' });
      expect(getWorkerJob(hDb, jZeroRow.id)!.wipPullLockId).toBeNull();
      expect(
        (pDb.prepare(`select pending_writeback_job_id from nodes where id = ? and run_id = 'run_r9'`).get(wipCorruptNodeId) as {
          pending_writeback_job_id: string | null;
        }).pending_writeback_job_id,
      ).toBeNull();
      expect(
        (
          hDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${jZeroRow.id}%`) as { cnt: number }
        ).cnt,
      ).toBe(1);

      // (e) COMPLETELY INDEPENDENT brand-new lock (NO prior abandoned registration!):
      //     Audit INSERT zero-row RAISE(IGNORE) inside `consumeWorkerJobWipPullLockWithAudit` MUST throw
      //     `HUB_AUDIT_WRITE_FAILED`, roll back Hub unlock, register abandoned (`alive === false` even +1h!),
      //     write 0 audits, and auto-recover cleanly on same live process retry!
      const jAuditZero = enqueueWorkerJob(hDb, {
        projectId: regProj.id,
        runId: 'run_r9',
        nodeId: wipCorruptNodeId,
        jobKind: 'node_exec',
        driver: 'mock',
        targetWorkerId: w.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: w.worker.id,
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: wipTargetOid,
        payload: { prompt: 'independent audit zero-row raise(ignore)' },
        actor: owner,
      });
      const auditZeroLock = 'wip_audit_zero_indep_r19';
      acquireWorkerJobWipPullLock(hDb, {
        jobId: jAuditZero.id,
        expectedAttempt: jAuditZero.attempt,
        expectedWorkerId: jAuditZero.assignedWorkerId,
        lockId: auditZeroLock,
        ownerPid: process.pid,
        ttlMs: 60_000,
        targetRef: wipCorruptRef,
        oldOid: '0'.repeat(40),
        newOid: wipTargetOid,
        artifactId: 'wart_audit_zero_r19',
      });
      hDb.exec(`
        create trigger trg_r19_audit_ins_ignore
        before insert on hub_audit_events
        when new.type = 'hub.worker.wip_pulled' and new.payload like '%${jAuditZero.id}%'
        begin
          select raise(ignore);
        end;
      `);
      try {
        expect(() =>
          consumeWorkerJobWipPullLockWithAudit(hDb, {
            jobId: jAuditZero.id,
            lockId: auditZeroLock,
            expectedAttempt: jAuditZero.attempt,
            auditEvent: {
              type: 'hub.worker.wip_pulled',
              principalId: owner.id,
              principalKind: owner.kind,
              projectId: regProj.id,
              payload: { jobId: jAuditZero.id, artifactId: 'wart_audit_zero_r19' },
            },
          }),
        ).toThrow(/HUB_AUDIT_WRITE_FAILED/u);
        expect(getWorkerJob(hDb, jAuditZero.id)!.wipPullLockId).toBe(auditZeroLock);
        expect(isWorkerJobWipPullLockAlive(getWorkerJob(hDb, jAuditZero.id)!, Date.now() + 3_600_000)).toBe(false);
        expect(
          (
            hDb
              .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
              .get(`%${jAuditZero.id}%`) as { cnt: number }
          ).cnt,
        ).toBe(0);
      } finally {
        hDb.exec(`drop trigger if exists trg_r19_audit_ins_ignore`);
      }
      const recAuditZeroOk = await reconcileStaleWipPullLock(hDb, {
        jobId: jAuditZero.id,
        repoPath: wipCorruptRepo,
        projDb: pDb,
      });
      expect(recAuditZeroOk).toEqual({ reconciled: true, outcome: 'landed' });
      expect(getWorkerJob(hDb, jAuditZero.id)!.wipPullLockId).toBeNull();
      expect(
        (
          hDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${jAuditZero.id}%`) as { cnt: number }
        ).cnt,
      ).toBe(1);
    } finally {
      hDb.close();
      pDb.close();
    }
  }, 60_000);

  it('12q. assertNoUntrustedSymlinkAncestors permits root-owned cloud mount symlinks while rejecting user/writable/leaf/chained symlinks', () => {
    const mkStat = (opts: { isSymlink?: boolean; isDir?: boolean; uid: number; mode: number }) =>
      ({
        isSymbolicLink: () => Boolean(opts.isSymlink),
        isDirectory: () => Boolean(opts.isDir),
        uid: opts.uid,
        mode: opts.mode,
      }) as unknown as ReturnType<typeof lstatSync>;

    const baseFs: Record<string, { lstat: ReturnType<typeof lstatSync>; stat?: ReturnType<typeof lstatSync>; link?: string }> = {
      '/': { lstat: mkStat({ isDir: true, uid: 0, mode: 0o040755 }) },
      '/home': { lstat: mkStat({ isDir: true, uid: 0, mode: 0o040755 }) },
      '/home/alice': {
        lstat: mkStat({ isSymlink: true, uid: 0, mode: 0o120777 }),
        stat: mkStat({ isDir: true, uid: 1000, mode: 0o040750 }),
        link: '/data00/home/alice',
      },
      '/data00': { lstat: mkStat({ isDir: true, uid: 0, mode: 0o040755 }) },
      '/data00/home': { lstat: mkStat({ isDir: true, uid: 0, mode: 0o040755 }) },
      '/data00/home/alice': { lstat: mkStat({ isDir: true, uid: 1000, mode: 0o040750 }) },
      '/home/alice/.tekon': { lstat: mkStat({ isDir: true, uid: 1000, mode: 0o040700 }) },
      '/home/alice/.tekon/worker': { lstat: mkStat({ isDir: true, uid: 1000, mode: 0o040700 }) },
      '/home/alice/.tekon/worker/work': { lstat: mkStat({ isDir: true, uid: 1000, mode: 0o040700 }) },
    };

    const makeHooks = (table: typeof baseFs, uid = 1000) => ({
      lstatFn: ((p: string) => {
        const entry = table[String(p)];
        if (!entry) {
          const e = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
          e.code = 'ENOENT';
          throw e;
        }
        return entry.lstat;
      }) as unknown as typeof lstatSync,
      statFn: ((p: string) => {
        const entry = table[String(p)];
        if (!entry) {
          const e = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
          e.code = 'ENOENT';
          throw e;
        }
        return entry.stat ?? entry.lstat;
      }) as unknown as typeof lstatSync,
      readlinkFn: ((p: string) => {
        const entry = table[String(p)];
        if (!entry?.link) throw new Error(`EINVAL: ${p}`);
        return entry.link;
      }) as unknown as typeof import('node:fs').readlinkSync,
      getuidFn: () => uid,
    });

    // 1. Valid root-owned OS mount symlink ancestor (`/home/alice -> /data00/home/alice`) under non-root process -> allowed
    expect(() =>
      assertNoUntrustedSymlinkAncestors('/home/alice/.tekon/worker/work', makeHooks(baseFs, 1000)),
    ).not.toThrow();

    // 2. Same path when running as root (`getuid() === 0`) -> fail closed!
    expect(() =>
      assertNoUntrustedSymlinkAncestors('/home/alice/.tekon/worker/work', makeHooks(baseFs, 0)),
    ).toThrow(/GIT_BUNDLE_SYMLINK_ANCESTOR/u);

    // 3. Leaf target itself is the root-owned symlink -> rejected!
    expect(() =>
      assertNoUntrustedSymlinkAncestors('/home/alice', makeHooks(baseFs, 1000)),
    ).toThrow(/GIT_BUNDLE_SYMLINK_ANCESTOR/u);

    // 4. User-owned symlink inside `.tekon` -> rejected!
    const userLinkFs = {
      ...baseFs,
      '/home/alice/.tekon/worker': {
        lstat: mkStat({ isSymlink: true, uid: 1000, mode: 0o120777 }),
        stat: mkStat({ isDir: true, uid: 1000, mode: 0o040700 }),
        link: '/data00/home/alice/other',
      },
    };
    expect(() =>
      assertNoUntrustedSymlinkAncestors('/home/alice/.tekon/worker/work', makeHooks(userLinkFs, 1000)),
    ).toThrow(/GIT_BUNDLE_SYMLINK_ANCESTOR/u);

    // 5. Root-owned symlink inside group/world-writable parent directory -> rejected!
    const writableParentFs = {
      ...baseFs,
      '/home': { lstat: mkStat({ isDir: true, uid: 0, mode: 0o041777 }) },
    };
    expect(() =>
      assertNoUntrustedSymlinkAncestors('/home/alice/.tekon/worker/work', makeHooks(writableParentFs, 1000)),
    ).toThrow(/GIT_BUNDLE_SYMLINK_ANCESTOR/u);

    // 6. Root-owned mount symlink whose target chain traverses an untrusted user symlink -> rejected!
    const taintedTargetFs = {
      ...baseFs,
      '/data00/home': {
        lstat: mkStat({ isSymlink: true, uid: 1000, mode: 0o120777 }),
        stat: mkStat({ isDir: true, uid: 1000, mode: 0o040755 }),
        link: '/evil/home',
      },
    };
    expect(() =>
      assertNoUntrustedSymlinkAncestors('/home/alice/.tekon/worker/work', makeHooks(taintedTargetFs, 1000)),
    ).toThrow(/GIT_BUNDLE_SYMLINK_ANCESTOR/u);

    // 7. Snapshot download cap (128 MiB) is strictly separated from Worker->Hub upload cap (20 MiB)
    expect(MAX_WORKER_ARTIFACT_BYTES).toBe(20 * 1024 * 1024);
    expect(MAX_REPO_SNAPSHOT_BUNDLE_BYTES).toBe(128 * 1024 * 1024);

    // 8. Container sandbox permits ONLY the exact managed per-job workspace leaf under `~/.tekon/worker/work/tekon-wexec-.../workspace`,
    //    while keeping `~/.tekon`, `work/`, `<workDir>/`, `git-dir/`, `storage/`, `failed/`, and arbitrary subdirs strictly blocked!
    const fakeHome = makeTmpDir('tekon-container-home-');
    const tekonDir = join(fakeHome, '.tekon');
    const jobDir = join(tekonDir, 'worker', 'work', 'tekon-wexec-job_c1-a1-abcdef01');
    const jobWs = join(jobDir, 'workspace');
    const jobGitDir = join(jobDir, 'git-dir');
    const jobStorage = join(jobDir, 'storage');
    const arbWs = join(tekonDir, 'worker', 'work', 'arbitrary', 'workspace');
    const failedWs = join(tekonDir, 'worker', 'failed', 'job_c1-a1', 'workspace');
    mkdirSync(jobWs, { recursive: true });
    mkdirSync(jobGitDir, { recursive: true });
    mkdirSync(jobStorage, { recursive: true });
    mkdirSync(arbWs, { recursive: true });
    mkdirSync(failedWs, { recursive: true });

    expect(assertSafeContainerWorkspace(jobWs, { homeDir: fakeHome })).toContain(
      'tekon-wexec-job_c1-a1-abcdef01/workspace',
    );
    expect(() => assertSafeContainerWorkspace(tekonDir, { homeDir: fakeHome })).toThrow(/CONTAINER_SENSITIVE_MOUNT/u);
    expect(() => assertSafeContainerWorkspace(join(tekonDir, 'worker', 'work'), { homeDir: fakeHome })).toThrow(
      /CONTAINER_SENSITIVE_MOUNT/u,
    );
    expect(() => assertSafeContainerWorkspace(jobDir, { homeDir: fakeHome })).toThrow(/CONTAINER_SENSITIVE_MOUNT/u);
    expect(() => assertSafeContainerWorkspace(jobGitDir, { homeDir: fakeHome })).toThrow(/CONTAINER_SENSITIVE_MOUNT/u);
    expect(() => assertSafeContainerWorkspace(jobStorage, { homeDir: fakeHome })).toThrow(/CONTAINER_SENSITIVE_MOUNT/u);
    expect(() => assertSafeContainerWorkspace(arbWs, { homeDir: fakeHome })).toThrow(/CONTAINER_SENSITIVE_MOUNT/u);
    expect(() => assertSafeContainerWorkspace(failedWs, { homeDir: fakeHome })).toThrow(/CONTAINER_SENSITIVE_MOUNT/u);
  });

  it('12r. createProductionWorkerExecutor in container mode succeeds with default managed ~/.tekon/worker/work workspace', async () => {
    const fakeHome = makeTmpDir('tekon-container-exec-home-');
    let mountedHostWs = '';
    const executor = createProductionWorkerExecutor({
      policy: {
        ...defaultWorkerLocalPolicy(),
        sandboxMode: 'container',
        containerRuntime: 'docker',
        containerImage: 'node:22-slim',
        allowedExecutors: ['mock'],
        allowedProjectIds: ['*'],
      },
      userHome: fakeHome,
      containerProbeRunner: (bin) => (bin === 'docker' ? '29.7.2|["name=seccomp"]' : ''),
      containerRunner: async (spec) => {
        mountedHostWs = spec.hostWorkspaceDir;
        return {
          binary: 'docker',
          args: ['run', '--rm'],
          exitCode: 0,
          stdout: 'container-ok\n',
          stderr: '',
          timedOut: false,
          cancelled: false,
          durationMs: 12,
        };
      },
    });
    const out = await executor({
      jobId: 'wjob_ctr_default_ws',
      projectId: 'prj_ctr',
      runId: 'run_ctr',
      nodeId: 'n_ctr',
      requestId: null,
      jobKind: 'node_exec',
      driver: 'mock',
      leaseId: 'lease_ctr_1',
      attempt: 1,
      requiresWrite: false,
      requiresCapabilities: [],
      payload: { prompt: 'echo hello' },
      envelope: {
        version: 1,
        jobId: 'wjob_ctr_default_ws',
        projectId: 'prj_ctr',
        runId: 'run_ctr',
        nodeId: 'n_ctr',
        requestId: null,
        jobKind: 'node_exec',
        driver: 'mock',
        workerId: 'wkr_ctr',
        leaseId: 'lease_ctr_1',
        attempt: 1,
        requiresWrite: false,
        requiresCapabilities: [],
        targetOs: null,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        payloadSha256: '0'.repeat(64),
      },
      signal: new AbortController().signal,
    });
    expect(out.summary).toContain('container-ok');
    expect(mountedHostWs).toMatch(/\.tekon\/worker\/work\/tekon-wexec-wjob_ctr_default_ws-a1-[0-9a-f]{8}\/workspace$/u);
    out.cleanupWorkDir?.();
  });
});
