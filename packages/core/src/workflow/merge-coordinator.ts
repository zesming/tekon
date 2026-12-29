import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export interface FanInBranchInput {
  nodeId: string;
  branchName: string;
  commitSha: string;
}

export interface PersistedMergeState {
  mergeNodeId: string;
  deliveryRef: string;
  baseSha: string;
  tempHeadSha: string;
  worktreePath: string;
  completedBranches: FanInBranchInput[];
  conflictingBranch: FanInBranchInput | null;
  remainingBranches: FanInBranchInput[];
  conflictFiles: string[];
  decisionVersion: number;
}

export type FanInMergeOutcome =
  | {
      status: 'merged';
      finalSha: string;
      deliveryRef: string;
      completedBranches: FanInBranchInput[];
    }
  | {
      status: 'conflict';
      state: PersistedMergeState;
    };

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function listUnmergedFiles(worktreePath: string): string[] {
  const out = runGit(worktreePath, ['diff', '--name-only', '--diff-filter=U']);
  return out
    ? out
        .split(/\r?\n/u)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}

function cleanupTempMergeWorktree(repoPath: string, worktreePath: string): void {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', worktreePath], {
      cwd: repoPath,
      stdio: 'ignore',
    });
  } catch {
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
  }
  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: repoPath, stdio: 'ignore' });
  } catch {
    // Ignore
  }
}

function advanceDeliveryRefCas(
  repoPath: string,
  deliveryRef: string,
  finalSha: string,
  expectedBaseSha: string,
): void {
  // Single atomic CAS ref update: fails if delivery branch moved concurrently (C-05).
  runGit(repoPath, ['update-ref', deliveryRef, finalSha, expectedBaseSha]);
}

function listWorktreeDirtyEntries(worktreePath: string): string[] {
  const out = execFileSync('git', ['status', '--porcelain=v1', '-uall', '-z'], {
    cwd: worktreePath,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out
    .split('\0')
    .filter((t) => Boolean(t) && !t.slice(3).startsWith('.tekon/'));
}

function isAncestorInRepo(cwd: string, ancestorSha: string, descendantSha: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestorSha, descendantSha], {
      cwd,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function continueSequentialMerges(options: {
  repoPath: string;
  state: PersistedMergeState;
  humanTouched?: boolean;
}): FanInMergeOutcome {
  const { repoPath, state } = options;
  const completed = [...state.completedBranches];
  const queue = [...state.remainingBranches];
  let tempHeadSha = state.tempHeadSha;

  while (queue.length > 0) {
    const nextBranch = queue.shift()!;
    try {
      runGit(state.worktreePath, [
        'merge',
        '--no-ff',
        '--no-edit',
        nextBranch.commitSha,
        '-m',
        `Merge branch ${nextBranch.branchName} (${nextBranch.nodeId}) into ${state.mergeNodeId}`,
      ]);
      tempHeadSha = runGit(state.worktreePath, ['rev-parse', 'HEAD']);
      completed.push(nextBranch);
    } catch (err) {
      const conflictFiles = listUnmergedFiles(state.worktreePath);
      if (conflictFiles.length > 0) {
        return {
          status: 'conflict',
          state: {
            ...state,
            tempHeadSha,
            completedBranches: completed,
            conflictingBranch: nextBranch,
            remainingBranches: queue,
            conflictFiles,
          },
        };
      }
      // Distinguish non-conflict Git errors from merge conflicts (C-05 / MF-17):
      // Preserve temp worktree if earlier branches (including human resolutions) were already committed!
      if (completed.length === 0 && !options.humanTouched) {
        cleanupTempMergeWorktree(repoPath, state.worktreePath);
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `MERGE_GIT_ERROR: 合并分支 ${nextBranch.branchName} 发生非冲突 Git 错误：${detail}`,
      );
    }
  }

  // All upstream branches merged cleanly in isolated detached worktree -> single CAS ref update!
  advanceDeliveryRefCas(repoPath, state.deliveryRef, tempHeadSha, state.baseSha);
  // MF-17: Never delete a human-touched merge worktree if any unarchived/dirty files remain!
  if (!options.humanTouched || listWorktreeDirtyEntries(state.worktreePath).length === 0) {
    cleanupTempMergeWorktree(repoPath, state.worktreePath);
  }
  return {
    status: 'merged',
    finalSha: tempHeadSha,
    deliveryRef: state.deliveryRef,
    completedBranches: completed,
  };
}

/**
 * Deterministic multi-branch Fan-in merger (C-05):
 * - Always merges inside a dedicated detached temporary worktree (NEVER checks out deliveryRef directly).
 * - Freezes upstream commit SHAs and deterministic order.
 * - On mid-sequence conflict (e.g. branch B of A, B, C), preserves full queue state so
 *   `resumeFanInMergeAfterResolution` continues merging remaining branch C before advancing deliveryRef!
 */
export function startFanInMerge(options: {
  repoPath: string;
  runId: string;
  mergeNodeId: string;
  deliveryRef: string;
  baseSha: string;
  branches: FanInBranchInput[];
  decisionVersion: number;
}): FanInMergeOutcome {
  if (options.branches.length === 0) {
    return {
      status: 'merged',
      finalSha: options.baseSha,
      deliveryRef: options.deliveryRef,
      completedBranches: [],
    };
  }

  const worktreeRoot = join(options.repoPath, '.tekon', 'worktrees', options.runId);
  mkdirSync(worktreeRoot, { recursive: true });
  const worktreePath = join(worktreeRoot, `merge-${options.mergeNodeId}`);
  if (existsSync(worktreePath)) {
    // MF-17: Never unconditionally wipe an existing merge worktree — it may hold human conflict edits!
    throw new Error(
      `MERGE_WORKTREE_EXISTS: 合并工作树已存在（${worktreePath}），可能包含未完成的人工冲突解决现场；已保留现场，请通过冲突恢复入口继续合并。`,
    );
  }

  // Detached worktree at frozen baseSha so deliveryRef is NEVER mutated mid-merge!
  runGit(options.repoPath, ['worktree', 'add', '--detach', worktreePath, options.baseSha]);

  const initialState: PersistedMergeState = {
    mergeNodeId: options.mergeNodeId,
    deliveryRef: options.deliveryRef,
    baseSha: options.baseSha,
    tempHeadSha: options.baseSha,
    worktreePath,
    completedBranches: [],
    conflictingBranch: null,
    remainingBranches: [...options.branches],
    conflictFiles: [],
    decisionVersion: options.decisionVersion,
  };

  return continueSequentialMerges({
    repoPath: options.repoPath,
    state: initialState,
  });
}

/**
 * Resumes a paused Fan-in merge after the human resolves conflict markers and stages files (C-05):
 * 1. Verifies zero remaining unmerged paths (`git diff --name-only --diff-filter=U`).
 * 2. Commits the human resolution for `conflictingBranch` (if MERGE_HEAD is still open).
 * 3. Continues merging ALL `remainingBranches` before final CAS delivery ref update!
 */
export function resumeFanInMergeAfterResolution(options: {
  repoPath: string;
  state: PersistedMergeState;
}): FanInMergeOutcome {
  const { repoPath, state } = options;

  // MF-17: Idempotent crash recovery — if a prior resolution already updated deliveryRef
  // (merging tempHeadSha, conflictingBranch, and all remainingBranches) right before a crash
  // prior to DB commit, return the already-landed merged result cleanly!
  try {
    const currentDeliverySha = runGit(repoPath, ['rev-parse', '--verify', state.deliveryRef]);
    if (currentDeliverySha && currentDeliverySha !== state.baseSha) {
      const requiredShas = [
        state.tempHeadSha,
        ...(state.conflictingBranch ? [state.conflictingBranch.commitSha] : []),
        ...state.remainingBranches.map((b) => b.commitSha),
      ].filter(Boolean);
      if (
        requiredShas.length > 0 &&
        requiredShas.every((sha) => isAncestorInRepo(repoPath, sha, currentDeliverySha))
      ) {
        if (existsSync(state.worktreePath) && listWorktreeDirtyEntries(state.worktreePath).length === 0) {
          cleanupTempMergeWorktree(repoPath, state.worktreePath);
        }
        const allCompleted = [
          ...state.completedBranches,
          ...(state.conflictingBranch ? [state.conflictingBranch] : []),
          ...state.remainingBranches,
        ];
        return {
          status: 'merged',
          finalSha: currentDeliverySha,
          deliveryRef: state.deliveryRef,
          completedBranches: allCompleted,
        };
      }
    }
  } catch {
    // Delivery ref check failed; proceed with normal worktree resolution
  }

  if (!existsSync(state.worktreePath)) {
    throw new Error(`MERGE_WORKTREE_MISSING: 合并工作树不存在：${state.worktreePath}`);
  }
  const unmerged = listUnmergedFiles(state.worktreePath);
  if (unmerged.length > 0) {
    throw new Error(
      `MERGE_CONFLICT_UNRESOLVED: 仍有未解决的冲突文件：${unmerged.join(', ')}`,
    );
  }

  // Commit staged merge resolution if MERGE_HEAD is still pending
  let hasMergeHead = false;
  try {
    runGit(state.worktreePath, ['rev-parse', '--verify', 'MERGE_HEAD']);
    hasMergeHead = true;
  } catch {
    hasMergeHead = false;
  }
  if (hasMergeHead) {
    runGit(state.worktreePath, ['commit', '--no-edit']);
  }

  // MF-17: Refuse to proceed and wipe the merge worktree if the human left unstaged edits or untracked files!
  const remainingDirty = listWorktreeDirtyEntries(state.worktreePath);
  if (remainingDirty.length > 0) {
    throw new Error(
      `MERGE_WORKTREE_DIRTY: 合并工作树仍有 ${remainingDirty.length} 项未暂存修改或未跟踪文件，已保留工作树以防丢失人工修改；请全部 git add 提交或清理后再继续合并。`,
    );
  }

  const resolvedHeadSha = runGit(state.worktreePath, ['rev-parse', 'HEAD']);

  // MF-17: Verify that both tempHeadSha AND conflictingBranch.commitSha are actual ancestors
  // of resolvedHeadSha (prevents false completion if user ran `git merge --abort`!).
  if (state.tempHeadSha && !isAncestorInRepo(state.worktreePath, state.tempHeadSha, resolvedHeadSha)) {
    throw new Error(
      `MERGE_HISTORY_INVALID: 当前合并工作树 HEAD (${resolvedHeadSha.slice(0, 8)}) 未包含已合并基线 (${state.tempHeadSha.slice(0, 8)})。`,
    );
  }
  if (
    state.conflictingBranch &&
    !isAncestorInRepo(state.worktreePath, state.conflictingBranch.commitSha, resolvedHeadSha)
  ) {
    throw new Error(
      `MERGE_BRANCH_NOT_MERGED: 冲突分支 '${state.conflictingBranch.branchName}' (${state.conflictingBranch.commitSha.slice(0, 8)}) 尚未并入当前合并 HEAD（请勿执行 git merge --abort，需完成解决并提交）。`,
    );
  }

  const completed = state.conflictingBranch
    ? [...state.completedBranches, state.conflictingBranch]
    : [...state.completedBranches];

  return continueSequentialMerges({
    repoPath,
    state: {
      ...state,
      tempHeadSha: resolvedHeadSha,
      completedBranches: completed,
      conflictingBranch: null,
      conflictFiles: [],
    },
    humanTouched: true,
  });
}
