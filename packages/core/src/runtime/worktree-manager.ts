import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import type { Role } from '../types/domain.js';
import type { WorktreeLease } from '../types/config.js';
import type { TekonDatabase } from '../db/connection.js';
import type { TekonRepositories } from '../db/repositories.js';
import {
  executeGitUpdateRefCasInteractiveLocked,
  withRepoWritebackLock,
} from '../worker/git-bundle-sync.js';
import type { CommandGateway } from './command-gateway.js';

export interface CreateLeaseInput {
  repoPath: string;
  runId: string;
  nodeId: string;
  role: Role;
  baseRef: string;
  allowDirtyBase?: boolean;
}

export interface WorktreeManager {
  ensureRunBranch(input: {
    repoPath: string;
    runId: string;
    baseRef: string;
  }): Promise<string>;
  createLease(input: CreateLeaseInput): Promise<WorktreeLease>;
  commitLeaseChanges(
    leaseId: string,
    input: { message: string },
  ): Promise<boolean>;
  inspectLeaseSourceChanges(leaseId: string): Promise<{
    changedPaths: string[];
    headChanged: boolean;
    baseHead?: string | null;
    currentHead: string;
  }>;
  listLeaseSourceChanges(leaseId: string): Promise<string[]>;
  getLeaseHead(leaseId: string): Promise<string>;
  promoteLeaseToRunBranch(input: {
    leaseId: string;
    branchName?: string;
    /** Optional verified immutable commit OID from runtime writeScope check (B3-MF-31). */
    expectedHeadOid?: string;
  }): Promise<string>;
  releaseLease(
    leaseId: string,
    options?: { force?: boolean },
  ): Promise<void>;
  /**
   * Creates a temporary detached read-only worktree checked out at `commitSha`
   * under `.tekon/worktrees/<runId>/ro-*`, so downstream `workspace: none` nodes
   * inspect the exact promoted delivery commit instead of a dirty primary tree.
   */
  createReadOnlySnapshot?(input: {
    repoPath: string;
    runId: string;
    nodeId: string;
    commitSha: string;
  }): Promise<{ worktreePath: string; release: () => Promise<void> }>;
  pruneStaleLeases(repoPath: string): Promise<void>;
  listLeases(runId: string): Promise<WorktreeLease[]>;
  /**
   * Node branches (`tekon/<runId>/…`) of this run that still exist. A read
   * only query: it leaves no command output in the run's directory.
   */
  listRunBranches(runId: string, repoPath: string): Promise<string[]>;
  /**
   * Removes a finished run's leftover worktrees and node branches. Each step
   * is idempotent and a failure never stops the next one. Never touches the
   * delivery branch, evidence, or directories without a lease.
   */
  cleanupRun(runId: string, repoPath: string): Promise<RunCleanupResult>;
}

export interface RunCleanupResult {
  removedWorktrees: string[];
  /** Lease directories that were already gone; the lease is released anyway. */
  missingWorktrees: string[];
  deletedBranches: string[];
  missingBranches: string[];
  failures: Array<{ step: 'worktree' | 'prune' | 'branch-list' | 'branch'; target: string; message: string }>;
}

/**
 * MF-13: Shared fail-closed dirty worktree detector used by BOTH `releaseLease` and `cleanupRun`.
 * Explicitly passes `--porcelain=v1 -uall -z` so `status.showUntrackedFiles=no` cannot hide
 * untracked human files, and parses NUL tokens without `.trim()` so XY status columns never shift.
 */
function isWorktreeDirtyForCleanup(worktreePath: string): boolean {
  try {
    const statusBuf = execFileSync('git', ['status', '--porcelain=v1', '-uall', '-z'], {
      cwd: worktreePath,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const entries = statusBuf.toString('utf8').split('\0');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const xy = entry.slice(0, 2);
      const pathPart = entry.slice(3);
      if (xy[0] === 'R' || xy[0] === 'C') {
        i += 1;
      }
      if (pathPart && pathPart !== '.tekon' && !pathPart.startsWith('.tekon/')) {
        return true;
      }
    }
    return false;
  } catch {
    // Fail-closed: cannot prove worktree is clean -> preserve it!
    return true;
  }
}

export function createWorktreeManager(options: {
  repositories: TekonRepositories;
  gateway: CommandGateway;
  db?: TekonDatabase;
}): WorktreeManager {
  const isRunQuarantined = (runId: string): boolean => {
    if (!options.db) return false;
    try {
      const row = options.db
        .prepare('select quarantine_reason from workflow_instances where id = ?')
        .get(runId) as { quarantine_reason: string | null } | undefined;
      return Boolean(row?.quarantine_reason);
    } catch {
      // Fail-closed: if quarantine state cannot be read, treat as protected!
      return true;
    }
  };
  return {
    async ensureRunBranch(input) {
      const repoPath = resolve(input.repoPath);
      const runSegment = assertSafePathSegment(input.runId);
      const branchName = deliveryBranchName(runSegment);
      const existing = await runGit(options.gateway, {
        repoPath,
        runId: runSegment,
        args: ['branch', '--list', branchName],
      });
      if (existing.trim().length === 0) {
        try {
          await runGit(options.gateway, {
            repoPath,
            runId: runSegment,
            args: ['branch', branchName, input.baseRef],
          });
        } catch (err) {
          // Concurrent parallel wave nodes may race to create the same delivery branch;
          // re-check existence and return idempotently if created by a sibling!
          const recheck = await runGit(options.gateway, {
            repoPath,
            runId: runSegment,
            args: ['branch', '--list', branchName],
          });
          if (recheck.trim().length === 0) {
            throw err;
          }
        }
      }
      return branchName;
    },

    async createLease(input) {
      const repoPath = resolve(input.repoPath);
      const runSegment = assertSafePathSegment(input.runId);
      const nodeSegment = assertSafePathSegment(input.nodeId);
      const roleSegment = assertSafePathSegment(input.role);
      const dirtyStatus = await runGit(options.gateway, {
        repoPath,
        runId: runSegment,
        args: ['status', '--porcelain=v1', '-z'],
      });
      const meaningfulDirtyLines = meaningfulDirtyStatusLines(dirtyStatus);

      if (meaningfulDirtyLines.length > 0 && !input.allowDirtyBase) {
        throw new Error('dirty base worktree requires allowDirtyBase');
      }

      const leaseSegment = `lease-${randomUUID()}`;
      const suffix = `${nodeSegment}-${roleSegment}-${leaseSegment}`;
      const worktreePath = join(
        repoPath,
        '.tekon',
        'worktrees',
        runSegment,
        suffix,
      );
      const branchName = `tekon/${runSegment}/${suffix}`;
      const baseHead = (
        await runGit(options.gateway, {
          repoPath,
          runId: runSegment,
          args: ['rev-parse', input.baseRef],
        })
      ).trim();

      // Create the lease from the immutable OID we persist, not from the
      // movable branch name. Otherwise another promotion between rev-parse and
      // worktree add can make the lease's actual base differ from baseHead,
      // causing the later expected-old-OID CAS to use the wrong generation.
      await runGit(options.gateway, {
        repoPath,
        runId: runSegment,
        args: ['worktree', 'add', '-b', branchName, worktreePath, baseHead],
      });

      const lease: WorktreeLease = {
        id: `lease_${randomUUID()}`,
        runId: input.runId,
        nodeId: input.nodeId,
        role: input.role,
        repoPath,
        worktreePath,
        branchName,
        baseHead,
        createdAt: new Date().toISOString(),
      };

      return options.repositories.recordWorktreeLease(lease);
    },

    async commitLeaseChanges(leaseId, input) {
      const lease = await options.repositories.getWorktreeLease(leaseId);
      if (!lease) {
        throw new Error(`unknown worktree lease: ${leaseId}`);
      }
      assertManagedWorktreePath(lease.repoPath, lease.worktreePath);
      await resetTekonRuntimeIndex(options.gateway, lease);
      const meaningfulDirtyLines = await meaningfulLeaseDirtyLines(lease);

      if (meaningfulDirtyLines.length === 0) {
        return false;
      }
      const pathspecs = dirtyPathspecsFromStatusLines(meaningfulDirtyLines);

      if (pathspecs.length > 0) {
        await runGit(options.gateway, {
          repoPath: lease.worktreePath,
          runId: lease.runId,
          args: ['add', '--all', '--', ...pathspecs],
        });
      }
      await resetTekonRuntimeIndex(options.gateway, lease);
      await runGit(options.gateway, {
        repoPath: lease.worktreePath,
        runId: lease.runId,
        args: ['commit', '-m', input.message],
      });
      return true;
    },

    async inspectLeaseSourceChanges(leaseId) {
      return inspectLeaseSourceChanges(leaseId);
    },

    async listLeaseSourceChanges(leaseId) {
      return (await inspectLeaseSourceChanges(leaseId)).changedPaths;
    },

    async getLeaseHead(leaseId) {
      const lease = await options.repositories.getWorktreeLease(leaseId);
      if (!lease) {
        throw new Error(`unknown worktree lease: ${leaseId}`);
      }
      assertManagedWorktreePath(lease.repoPath, lease.worktreePath);
      return (
        await runGit(options.gateway, {
          repoPath: lease.worktreePath,
          runId: lease.runId,
          args: ['rev-parse', 'HEAD'],
        })
      ).trim();
    },

    async promoteLeaseToRunBranch(input) {
      const lease = await options.repositories.getWorktreeLease(input.leaseId);
      if (!lease) {
        throw new Error(`unknown worktree lease: ${input.leaseId}`);
      }
      assertManagedWorktreePath(lease.repoPath, lease.worktreePath);
      const branchName =
        input.branchName ??
        deliveryBranchName(assertSafePathSegment(lease.runId));
      const targetRef = assertSafeBranchRef(branchName);
      if (!lease.baseHead) {
        throw new Error(
          `worktree lease ${lease.id} is missing baseHead; refusing unsafe promotion`,
        );
      }
      const leaseHeadOid = (
        await runGit(options.gateway, {
          repoPath: lease.repoPath,
          runId: lease.runId,
          args: ['rev-parse', '--verify', lease.branchName],
        })
      ).trim();
      if (input.expectedHeadOid && leaseHeadOid !== input.expectedHeadOid) {
        throw new Error(
          `WORKTREE_HEAD_DRIFTED: 分支 '${lease.branchName}' 当前提交 (${leaseHeadOid.slice(0, 8)}) 与已校验提交 (${input.expectedHeadOid.slice(0, 8)}) 不一致，拒绝提升。`,
        );
      }

      // Fence against the ref value this lease was actually created from AND verify source branch OID
      // atomically inside the same interactive `--no-deref` Git ref transaction under Layer 2 repo lock! (B3-MF-31)
      const promoteOid = input.expectedHeadOid ?? leaseHeadOid;
      const sourceBranchRef = `refs/heads/${lease.branchName}`;
      await withRepoWritebackLock(lease.repoPath, async () => {
        await executeGitUpdateRefCasInteractiveLocked(lease.repoPath, {
          ref: targetRef,
          newOid: promoteOid,
          expectedOldOid: lease.baseHead ?? null,
          verifySourceRef: { ref: sourceBranchRef, expectedOid: promoteOid },
        });
      });
      return branchName;
    },

    async releaseLease(leaseId, releaseOpts) {
      const lease = await options.repositories.getWorktreeLease(leaseId);
      if (!lease) {
        throw new Error(`unknown worktree lease: ${leaseId}`);
      }
      if (isRunQuarantined(lease.runId)) {
        throw new Error(
          `RUN_QUARANTINED: 运行 '${lease.runId}' 处于取证隔离状态，禁止销毁其工作树租约 '${leaseId}'。`,
        );
      }
      assertManagedWorktreePath(lease.repoPath, lease.worktreePath);
      // MF-13: Protect dirty worktrees by DEFAULT using shared `-uall -z` detector!
      if (!releaseOpts?.force && existsSync(lease.worktreePath)) {
        if (isWorktreeDirtyForCleanup(lease.worktreePath)) {
          return;
        }
      }
      await runGit(options.gateway, {
        repoPath: lease.repoPath,
        runId: lease.runId,
        args: ['worktree', 'remove', '--force', lease.worktreePath],
      });
      await options.repositories.releaseWorktreeLease(
        leaseId,
        new Date().toISOString(),
      );
    },

    async createReadOnlySnapshot(input) {
      const repoPath = resolve(input.repoPath);
      const runSegment = assertSafePathSegment(input.runId);
      const nodeSegment = assertSafePathSegment(input.nodeId);
      if (!/^[0-9a-f]{7,64}$/iu.test(input.commitSha.trim())) {
        throw new Error(`unsafe commit SHA for read-only snapshot: ${input.commitSha}`);
      }
      const suffix = `ro-${nodeSegment}-${randomUUID().slice(0, 8)}`;
      const worktreePath = join(
        repoPath,
        '.tekon',
        'worktrees',
        runSegment,
        suffix,
      );
      assertManagedWorktreePath(repoPath, worktreePath);
      await runGit(options.gateway, {
        repoPath,
        runId: runSegment,
        args: ['worktree', 'add', '--detach', worktreePath, input.commitSha.trim()],
      });
      return {
        worktreePath,
        async release() {
          try {
            if (existsSync(worktreePath)) {
              await runGit(options.gateway, {
                repoPath,
                runId: runSegment,
                args: ['worktree', 'remove', '--force', worktreePath],
              });
            }
          } finally {
            await runGit(options.gateway, {
              repoPath,
              runId: runSegment,
              args: ['worktree', 'prune'],
            }).catch(() => {});
          }
        },
      };
    },

    async pruneStaleLeases(repoPath) {
      await runGit(options.gateway, {
        repoPath: resolve(repoPath),
        runId: 'worktree-prune',
        args: ['worktree', 'prune'],
      });
    },

    async listLeases(runId) {
      return options.repositories.listWorktreeLeases(runId);
    },

    listRunBranches,

    async cleanupRun(runId, repoPath) {
      const runSegment = assertSafePathSegment(runId);
      const root = resolve(repoPath);
      const result: RunCleanupResult = {
        removedWorktrees: [], missingWorktrees: [], deletedBranches: [],
        missingBranches: [], failures: [],
      };
      if (isRunQuarantined(runId)) {
        result.failures.push({
          step: 'worktree',
          target: runId,
          message: `RUN_QUARANTINED: 运行 '${runId}' 处于取证隔离状态，已跳过全部工作树与分支销毁。`,
        });
        return result;
      }
      const message = (error: unknown) => error instanceof Error ? error.message : String(error);
      // Leases recorded for another repository path are left alone.
      const leases = (await options.repositories.listWorktreeLeases(runId))
        .filter((lease) => isLeaseOfRepo(lease, root));
      // A branch stays while a worktree that checks it out could not be removed.
      const keptBranches = new Set<string>();

      const deliveryRef = `refs/heads/${deliveryBranchName(runSegment)}`;
      for (const lease of leases.filter((item) => !item.releasedAt)) {
        try {
          assertManagedWorktreePath(lease.repoPath, lease.worktreePath);
          if (existsSync(lease.worktreePath)) {
            // MF-13: Reuse the exact same `-uall -z` dirty detector as releaseLease so
            // `status.showUntrackedFiles=no` can NEVER hide human edits from cleanupRun!
            if (isWorktreeDirtyForCleanup(lease.worktreePath)) {
              keptBranches.add(lease.branchName);
              continue;
            }
            await runGit(options.gateway, {
              repoPath: root,
              runId: runSegment,
              args: ['worktree', 'remove', '--force', lease.worktreePath],
            });
            result.removedWorktrees.push(lease.worktreePath);
          } else {
            result.missingWorktrees.push(lease.worktreePath);
          }
          await options.repositories.releaseWorktreeLease(lease.id, new Date().toISOString());
        } catch (error) {
          keptBranches.add(lease.branchName);
          result.failures.push({ step: 'worktree', target: lease.worktreePath, message: message(error) });
        }
      }

      // Drops records of removed directories so their branches can be deleted.
      try {
        await runGit(options.gateway, { repoPath: root, runId: runSegment, args: ['worktree', 'prune'] });
      } catch (error) {
        result.failures.push({ step: 'prune', target: root, message: message(error) });
      }

      let existing: Set<string>;
      try {
        existing = new Set(await listRunBranches(runId, root));
      } catch (error) {
        result.failures.push({ step: 'branch-list', target: root, message: message(error) });
        return result;
      }
      const prefix = `tekon/${runSegment}/`;
      const leaseByBranch = new Map(leases.map((l) => [l.branchName, l]));
      let deliveryRefExists = false;
      try {
        await runGit(options.gateway, {
          repoPath: root,
          runId: runSegment,
          args: ['rev-parse', '--verify', deliveryRef],
        });
        deliveryRefExists = true;
      } catch {
        deliveryRefExists = false;
      }

      for (const branchName of [...new Set(leases.map((lease) => lease.branchName))]) {
        if (keptBranches.has(branchName)) continue;
        try {
          if (!branchName.startsWith(prefix)) {
            throw new Error(`not a node branch of ${runId}`);
          }
          assertSafeBranchRef(branchName);
          if (!existing.has(branchName)) {
            result.missingBranches.push(branchName);
            continue;
          }
          // Freeze source OID and delivery OID FIRST, prove reachability on FROZEN OIDs,
          // and delete with CAS against the EXACT SAME frozen source OID! (Closes B3-MF-32!)
          const branchFullRef = `refs/heads/${branchName}`;
          const frozenBranchOid = (
            await runGit(options.gateway, {
              repoPath: root,
              runId: runSegment,
              args: ['rev-parse', '--verify', branchFullRef],
            })
          ).trim();
          let compareBaseOid: string | null = null;
          if (deliveryRefExists) {
            try {
              compareBaseOid = (
                await runGit(options.gateway, {
                  repoPath: root,
                  runId: runSegment,
                  args: ['rev-parse', '--verify', deliveryRef],
                })
              ).trim();
            } catch {
              compareBaseOid = null;
            }
          } else {
            compareBaseOid = leaseByBranch.get(branchName)?.baseHead ?? null;
          }
          let safeToDeleteBranch = false;
          if (compareBaseOid && frozenBranchOid) {
            try {
              const aheadCount = (
                await runGit(options.gateway, {
                  repoPath: root,
                  runId: runSegment,
                  args: ['rev-list', '--count', `${compareBaseOid}..${frozenBranchOid}`],
                })
              ).trim();
              if (/^\d+$/u.test(aheadCount) && Number(aheadCount) === 0) {
                safeToDeleteBranch = true;
              }
            } catch {
              safeToDeleteBranch = false;
            }
          }
          if (!safeToDeleteBranch) {
            continue;
          }
          await runGit(options.gateway, {
            repoPath: root,
            runId: runSegment,
            args: ['update-ref', '-d', '--no-deref', branchFullRef, frozenBranchOid],
          });
          result.deletedBranches.push(branchName);
        } catch (error) {
          result.failures.push({ step: 'branch', target: branchName, message: message(error) });
        }
      }
      return result;
    },
  };

  async function listRunBranches(runId: string, repoPath: string): Promise<string[]> {
    const runSegment = assertSafePathSegment(runId);
    const outputDir = mkdtempSync(join(tmpdir(), 'tekon-git-read-'));
    try {
      const output = await runGit(options.gateway, {
        repoPath: resolve(repoPath),
        runId: runSegment,
        outputDir,
        args: [
          'for-each-ref',
          '--format=%(refname:short)',
          `refs/heads/tekon/${runSegment}/`,
          `refs/heads/tekon-gen/${runSegment}/`,
        ],
      });
      return output.split('\n').map((line) => line.trim()).filter(Boolean);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  }

  async function meaningfulLeaseDirtyLines(
    lease: WorktreeLease,
  ): Promise<PorcelainStatusEntry[]> {
    const dirtyStatus = await runGit(options.gateway, {
      repoPath: lease.worktreePath,
      runId: lease.runId,
      args: ['status', '--porcelain=v1', '-z'],
    });
    return meaningfulDirtyStatusLines(dirtyStatus);
  }

  async function inspectLeaseSourceChanges(leaseId: string): Promise<{
    changedPaths: string[];
    headChanged: boolean;
    baseHead?: string | null;
    currentHead: string;
  }> {
    const lease = await options.repositories.getWorktreeLease(leaseId);
    if (!lease) {
      throw new Error(`unknown worktree lease: ${leaseId}`);
    }
    assertManagedWorktreePath(lease.repoPath, lease.worktreePath);
    await resetTekonRuntimeIndex(options.gateway, lease);
    const paths = new Set<string>();
    for (const entry of await meaningfulLeaseDirtyLines(lease)) {
      for (const path of statusEntryPaths(entry)) {
        if (!isTekonRuntimePath(path)) {
          paths.add(path);
        }
      }
    }
    const currentHead = (
      await runGit(options.gateway, {
        repoPath: lease.worktreePath,
        runId: lease.runId,
        args: ['rev-parse', 'HEAD'],
      })
    ).trim();
    if (lease.baseHead) {
      const committedDiff = await runGit(options.gateway, {
        repoPath: lease.worktreePath,
        runId: lease.runId,
        args: ['diff', '--name-only', '-z', lease.baseHead, currentHead, '--'],
      });
      for (const path of committedDiff
        .split('\0')
        .filter((item) => item.length > 0)) {
        if (!isTekonRuntimePath(path)) {
          paths.add(path);
        }
      }
    }
    return {
      changedPaths: [...paths].sort(),
      headChanged: Boolean(lease.baseHead) && currentHead !== lease.baseHead,
      baseHead: lease.baseHead,
      currentHead,
    };
  }
}

async function resetTekonRuntimeIndex(
  gateway: CommandGateway,
  lease: WorktreeLease,
): Promise<void> {
  await runGit(gateway, {
    repoPath: lease.worktreePath,
    runId: lease.runId,
    args: ['restore', '--staged', '--ignore-unmerged', '--', '.tekon'],
    allowFailure: true,
  });
}

type PorcelainStatusEntry = {
  code: string;
  path: string;
  sourcePath?: string;
};

function meaningfulDirtyStatusLines(status: string): PorcelainStatusEntry[] {
  return parsePorcelainStatus(status).filter((entry) =>
    statusEntryPaths(entry).some((path) => !isTekonRuntimePath(path)),
  );
}

function dirtyPathspecsFromStatusLines(
  lines: PorcelainStatusEntry[],
): string[] {
  const pathspecs = new Set<string>();
  for (const entry of lines) {
    if (shouldStagePath(entry) && !isTekonRuntimePath(entry.path)) {
      pathspecs.add(entry.path);
    }
  }
  return [...pathspecs];
}

function shouldStagePath(entry: PorcelainStatusEntry): boolean {
  if (entry.code === '??') {
    return true;
  }
  const indexStatus = entry.code[0];
  const worktreeStatus = entry.code[1];
  if (worktreeStatus && worktreeStatus !== ' ') {
    return true;
  }
  return indexStatus !== 'D';
}

function parsePorcelainStatus(status: string): PorcelainStatusEntry[] {
  const fields = status.split('\0').filter((field) => field.length > 0);
  const entries: PorcelainStatusEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    const code = field.slice(0, 2);
    const firstPath = field.slice(3);
    if (!firstPath) {
      continue;
    }
    if (code[0] === 'R' || code[0] === 'C') {
      const sourcePath = fields[index + 1];
      index += sourcePath ? 1 : 0;
      entries.push({
        code,
        path: firstPath,
        ...(sourcePath ? { sourcePath } : {}),
      });
      continue;
    }
    entries.push({ code, path: firstPath });
  }
  return entries;
}

function statusEntryPaths(entry: PorcelainStatusEntry): string[] {
  return entry.sourcePath ? [entry.path, entry.sourcePath] : [entry.path];
}

function isTekonRuntimePath(path: string): boolean {
  return path === '.tekon' || path.startsWith('.tekon/');
}

async function runGit(
  gateway: CommandGateway,
  input: {
    repoPath: string;
    runId: string;
    args: string[];
    allowFailure?: boolean;
    /** Defaults to the run's command log directory. */
    outputDir?: string;
  },
): Promise<string> {
  const result = await gateway.run({
    command: { tool: 'git', args: input.args },
    cwd: input.repoPath,
    outputDir: input.outputDir ?? join(input.repoPath, '.tekon', 'runs', input.runId, 'commands'),
    policy: {
      allow: [{ tool: 'git', args: [] }],
      deny: [
        { tool: 'git', args: ['push'] },
        { tool: 'git', args: ['push', '--force'] },
      ],
      requiresHumanApproval: [],
      cwdScope: [input.repoPath],
      network: 'disabled',
    },
  });

  if (result.status !== 'executed') {
    throw new Error(`git command rejected: ${result.status}`);
  }

  const stdout = readFileSync(result.stdoutPath, 'utf8');
  const stderr = readFileSync(result.stderrPath, 'utf8');
  if (result.exitCode !== 0 && !input.allowFailure) {
    throw new Error(`git command failed: ${stderr || stdout}`);
  }
  return stdout;
}

/**
 * Three-state Git repository probe distinguishing genuine non-Git directories from
 * transient/policy/tooling errors so snapshot-dependent paths can fail closed! (B3-MF-02)
 */
export async function probeGitRepositoryState(
  gateway: CommandGateway,
  repoPath: string,
): Promise<'git' | 'not_git' | 'error'> {
  try {
    const result = await gateway.run({
      command: { tool: 'git', args: ['rev-parse', '--show-toplevel'] },
      cwd: repoPath,
      outputDir: join(repoPath, '.tekon', 'tmp', 'git-probe'),
      policy: {
        allow: [{ tool: 'git', args: [] }],
        deny: [],
        requiresHumanApproval: [],
        cwdScope: [repoPath],
        network: 'disabled',
      },
    });
    if (result.status !== 'executed') {
      return 'error';
    }
    if (result.exitCode === 0) {
      return 'git';
    }
    const stderrText =
      result.stderrPath && existsSync(result.stderrPath)
        ? readFileSync(result.stderrPath, 'utf8')
        : '';
    if (/not a git repository/iu.test(stderrText)) {
      return 'not_git';
    }
    return 'error';
  } catch {
    return 'error';
  }
}

/**
 * CD-09：探测目录是否位于 git 工作树内。
 */
export async function isGitRepository(
  gateway: CommandGateway,
  repoPath: string,
): Promise<boolean> {
  return (await probeGitRepositoryState(gateway, repoPath)) === 'git';
}

/** Whether a lease was recorded for this repository, after resolving links. */
export function isLeaseOfRepo(lease: Pick<WorktreeLease, 'repoPath'>, repoPath: string): boolean {
  return canonicalPath(lease.repoPath) === canonicalPath(repoPath);
}

/**
 * The same directory reached through a symlink (e.g. /var on macOS) or with
 * different letter case on a case-insensitive file system compares equal.
 */
function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function assertSafePathSegment(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/u.test(value)) {
    throw new Error(`unsafe path segment: ${value}`);
  }
  return value;
}

function assertSafeBranchRef(branchName: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u.test(branchName)) {
    throw new Error(`unsafe branch name: ${branchName}`);
  }
  if (
    branchName.includes('..') ||
    branchName.includes('//') ||
    branchName.endsWith('/') ||
    branchName.endsWith('.') ||
    branchName.endsWith('.lock')
  ) {
    throw new Error(`unsafe branch name: ${branchName}`);
  }
  return `refs/heads/${branchName}`;
}

function deliveryBranchName(runSegment: string): string {
  return `tekon-delivery/${runSegment}`;
}

function assertManagedWorktreePath(
  repoPath: string,
  worktreePath: string,
): void {
  const root = resolve(repoPath, '.tekon', 'worktrees');
  const target = resolve(worktreePath);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new Error(
      `refusing to remove unmanaged worktree path: ${worktreePath}`,
    );
  }
}

export interface ArchiveAndResetResult {
  wasDirty: boolean;
  archivedDiffPath?: string;
  archivedDiffSha256?: string;
  truncated?: boolean;
}

const MAX_FAILURE_DIFF_ARCHIVE_BYTES = 2 * 1024 * 1024;

/**
 * Fail-closed dirty worktree archive + clean reset for M1a model failover (C-03):
 * 1. Verifies managed worktree path & checks human-edit digest protection.
 * 2. Captures tracked + staged + untracked files, redacts secrets, and writes
 *    atomically BEFORE any destructive Git reset.
 * 3. Refuses reset if archive write fails, human edits exist, or untracked binary
 *    cannot be safely archived without data loss.
 * 4. Executes `git reset --hard <baseHead>` + `git clean -fd --exclude=.tekon`
 *    (preserving gitignored dependency caches like node_modules) and re-verifies clean state.
 */
export function archiveAndResetDirtyWorktree(options: {
  repoPath: string;
  worktreePath: string;
  baseHead: string;
  archiveOutputPath: string;
  openedTreeDigest?: string | null;
  humanTouched?: boolean;
  computeDigest: (wtPath: string) => string;
  redact: (text: string) => string;
  writeAtomic: (path: string, content: string) => void;
  sha256: (text: string) => string;
  execGit: (cwd: string, args: string[]) => string;
  readFileBuf: (absPath: string) => Buffer;
}): ArchiveAndResetResult {
  assertManagedWorktreePath(options.repoPath, options.worktreePath);

  if (options.humanTouched) {
    throw new Error(
      'HUMAN_EDITS_PRESENT: 检测到人工接管修改，已禁止容灾自动重置并保留工作树现场。',
    );
  }
  if (options.openedTreeDigest) {
    const currentDigest = options.computeDigest(options.worktreePath);
    if (currentDigest !== options.openedTreeDigest) {
      throw new Error(
        'HUMAN_EDITS_PRESENT: 逃生舱打开后工作区内容发生变化，已禁止容灾自动重置并保留现场。',
      );
    }
  }

  const headSha = options.execGit(options.worktreePath, ['rev-parse', 'HEAD']).trim();
  // MF-12: Strict UTF-8 decoder with ignoreBOM: true for BOTH status path bytes AND diff/file contents
  // so non-UTF-8 POSIX filenames (e.g. 0xFF + ".txt") fail closed instead of colliding via U+FFFD!
  const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decodeStrictStatusTokens = (): string[] => {
    const rawBuf = execFileSync('git', ['status', '--porcelain=v1', '-uall', '-z'], {
      cwd: options.worktreePath,
      maxBuffer: MAX_FAILURE_DIFF_ARCHIVE_BYTES * 2,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: string[] = [];
    let start = 0;
    for (let i = 0; i <= rawBuf.length; i++) {
      if (i === rawBuf.length || rawBuf[i] === 0) {
        if (i > start) {
          const slice = rawBuf.subarray(start, i);
          let token: string;
          try {
            token = strictUtf8Decoder.decode(slice);
          } catch {
            throw new Error(
              'FAILURE_DIFF_BINARY_PRESENT: 工作区包含非 UTF-8 编码文件路径，无法无损归档，已禁止自动重置并保留现场。',
            );
          }
          const pathPart = token.slice(3);
          if (pathPart !== '.tekon' && !pathPart.startsWith('.tekon/')) {
            out.push(token);
          }
        }
        start = i + 1;
      }
    }
    return out;
  };
  const tokens = decodeStrictStatusTokens();

  const isDirty = headSha !== options.baseHead || tokens.length > 0;
  if (!isDirty) {
    return { wasDirty: false };
  }

  // Build redacted diff archive BEFORE any reset
  const parts: string[] = [
    `# Tekon Failover Pre-Reset Diff Snapshot`,
    `# baseHead: ${options.baseHead}`,
    `# headBeforeReset: ${headSha}`,
    '',
  ];

  const readStrictGitDiff = (diffArgs: string[], label: string): string => {
    let rawBuf: Buffer;
    try {
      rawBuf = execFileSync('git', diffArgs, {
        cwd: options.worktreePath,
        maxBuffer: MAX_FAILURE_DIFF_ARCHIVE_BYTES * 2,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      throw new Error(
        `FAILURE_DIFF_ARCHIVE_EXCEEDED: 读取 ${label} 失败或超出归档上限，已禁止自动重置：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (rawBuf.includes(0)) {
      throw new Error(
        `FAILURE_DIFF_BINARY_PRESENT: ${label} 包含二进制字节，无法无损归档，已禁止自动重置并保留现场。`,
      );
    }
    try {
      return strictUtf8Decoder.decode(rawBuf);
    } catch {
      throw new Error(
        `FAILURE_DIFF_BINARY_PRESENT: ${label} 包含非 UTF-8 字节序列，无法无损归档，已禁止自动重置并保留现场。`,
      );
    }
  };

  if (headSha !== options.baseHead) {
    const committedNumstat = options.execGit(options.worktreePath, [
      'diff',
      '--numstat',
      `${options.baseHead}..HEAD`,
    ]);
    if (/^-\t-\t/mu.test(committedNumstat)) {
      throw new Error(
        'FAILURE_DIFF_BINARY_PRESENT: 已提交失败现场包含二进制变更，无法无损归档为文本补丁，已禁止自动重置并保留工作树。',
      );
    }
    const committedDiff = readStrictGitDiff(
      ['diff', `${options.baseHead}..HEAD`],
      '已提交变更 (baseHead..HEAD)',
    );
    if (committedDiff.trim()) {
      parts.push('## Committed Changes (baseHead..HEAD)', committedDiff);
    }
  }

  // MF-12: Capture staged (--cached) and unstaged diffs separately & fail closed on ANY binary or non-UTF-8 file!
  const stagedNumstat = options.execGit(options.worktreePath, ['diff', '--cached', '--numstat']);
  const unstagedNumstat = options.execGit(options.worktreePath, ['diff', '--numstat']);
  if (/^-\t-\t/mu.test(stagedNumstat) || /^-\t-\t/mu.test(unstagedNumstat)) {
    throw new Error(
      'FAILURE_DIFF_BINARY_PRESENT: 工作区或暂存区包含二进制文件变更，无法无损归档，已禁止自动重置并保留现场。',
    );
  }
  const stagedDiff = readStrictGitDiff(['diff', '--cached'], '暂存区变更 (--cached)');
  if (stagedDiff.trim()) {
    parts.push('## Staged Changes (Index)', stagedDiff);
  }
  const unstagedDiff = readStrictGitDiff(['diff'], '工作区未暂存变更');
  if (unstagedDiff.trim()) {
    parts.push('## Unstaged Working Tree Changes', unstagedDiff);
  }

  const untracked = tokens
    .filter((t) => t.startsWith('?? '))
    .map((t) => t.slice(3))
    .filter(Boolean);

  const losslessUntracked: Array<{ path: string; mode: string; base64: string }> = [];
  if (untracked.length > 0) {
    parts.push('## Untracked Files');
    for (const rel of untracked) {
      const abs = resolve(options.worktreePath, rel);
      // MF-12: Reject symlinks, non-regular files, binary files, and non-UTF-8 content fail-closed!
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(
          `FAILURE_DIFF_BINARY_PRESENT: 未跟踪特殊文件/符号链接 '${rel}' 无法无损归档，已禁止自动重置并保留现场。`,
        );
      }
      const buf = options.readFileBuf(abs);
      if (buf.includes(0)) {
        throw new Error(
          `FAILURE_DIFF_BINARY_PRESENT: 未跟踪二进制文件 '${rel}' (${buf.byteLength} 字节) 无法无损归档，已禁止自动重置并保留现场。`,
        );
      }
      let decoded: string;
      try {
        decoded = strictUtf8Decoder.decode(buf);
      } catch {
        throw new Error(
          `FAILURE_DIFF_BINARY_PRESENT: 未跟踪非 UTF-8 文件 '${rel}' 无法无损归档，已禁止自动重置并保留现场。`,
        );
      }
      const modeStr = (st.mode & 0o777).toString(8).padStart(4, '0');
      losslessUntracked.push({ path: rel, mode: modeStr, base64: buf.toString('base64') });
      parts.push(`--- /dev/null\n+++ b/${rel} (mode ${modeStr})\n${decoded}`);
    }
  }

  const rawPatch = parts.join('\n');
  const redacted = options.redact(rawPatch);
  const totalBytes = Buffer.byteLength(redacted, 'utf8');
  if (totalBytes > MAX_FAILURE_DIFF_ARCHIVE_BYTES) {
    // Fail-closed per C-03: never silently discard unarchivable state over 2 MiB
    throw new Error(
      `FAILURE_DIFF_ARCHIVE_EXCEEDED: 失败现场大小（${totalBytes} 字节）超出 2 MiB 归档上限，为防数据丢失已暂停自动重置，请人工检查工作树。`,
    );
  }

  // MF-12: Persist lossless local recovery bundle (0o600, exact bytes + POSIX modes + unredacted patch)
  // before any destructive reset whenever secrets were redacted or untracked files exist!
  if (redacted !== rawPatch || losslessUntracked.length > 0) {
    const rawRecoveryPath = options.archiveOutputPath.replace(
      /\.redacted\.patch$/u,
      '.recovery.local.json',
    );
    const targetRecoveryPath =
      rawRecoveryPath !== options.archiveOutputPath
        ? rawRecoveryPath
        : `${options.archiveOutputPath}.recovery.local.json`;
    options.writeAtomic(
      targetRecoveryPath,
      JSON.stringify(
        {
          baseHead: options.baseHead,
          headBeforeReset: headSha,
          rawPatch,
          untrackedFiles: losslessUntracked,
        },
        null,
        2,
      ),
    );
    try {
      chmodSync(targetRecoveryPath, 0o600);
    } catch {
      // best-effort permission tighten
    }
  }

  // Atomic write — if this throws, reset NEVER runs!
  options.writeAtomic(options.archiveOutputPath, redacted);
  const digest = options.sha256(redacted);

  // Safe clean reset preserving gitignored caches (no -x)
  options.execGit(options.worktreePath, ['reset', '--hard', options.baseHead]);
  options.execGit(options.worktreePath, [
    'clean',
    '-fd',
    '--exclude=.tekon',
  ]);

  // Post-reset verification
  const afterHead = options.execGit(options.worktreePath, ['rev-parse', 'HEAD']).trim();
  const afterStatus = options
    .execGit(options.worktreePath, ['status', '--porcelain=v1', '-uall', '-z'])
    .split('\0')
    .filter((t) => Boolean(t) && !t.slice(3).startsWith('.tekon/'));
  if (afterHead !== options.baseHead || afterStatus.length > 0) {
    throw new Error(
      `WORKTREE_RESET_VERIFICATION_FAILED: 重置后工作树状态未回到预期基点 ${options.baseHead}。`,
    );
  }

  return {
    wasDirty: true,
    archivedDiffPath: options.archiveOutputPath,
    archivedDiffSha256: digest,
    truncated: false,
  };
}
