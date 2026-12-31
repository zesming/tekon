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
      worktreePath?: string;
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

export function cleanupTempMergeWorktree(repoPath: string, worktreePath: string): void {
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
  // 4-state symref guard + atomic non-dereferencing start/update/prepare/commit CAS (closes B-MF-17!).
  try {
    const symTarget = execFileSync('git', ['symbolic-ref', '-q', deliveryRef], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (symTarget) {
      throw new Error(
        `DIRECT_REF_IS_SYMREF: 交付引用 '${deliveryRef}' 为符号引用 (-> ${symTarget})，拒绝更新。`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('DIRECT_REF_IS_SYMREF')) throw err;
    const execErr = err as { status?: number | null; code?: number | string };
    if (execErr.status !== 1 && execErr.code !== 1) {
      throw new Error(
        `GIT_REF_READ_FAILED: 检查交付引用 '${deliveryRef}' 失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  execFileSync('git', ['update-ref', '--no-deref', '--stdin'], {
    cwd: repoPath,
    input: `start\nupdate ${deliveryRef} ${finalSha} ${expectedBaseSha}\nprepare\ncommit\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Verifies that `headSha` contains the EXACT deterministic ordered merge prefix of `orderedBranchShas`
 * starting from `baseSha` — rejecting BOTH out-of-order merges AND unexpected extra trailing commits! (Closes B-MF-21!)
 */
export function verifyOrderedMergePrefix(
  repoPath: string,
  input: {
    baseSha: string;
    headSha: string;
    orderedBranchShas: string[];
  },
): { ok: boolean; reason?: string } {
  if (!isAncestorInRepo(repoPath, input.baseSha, input.headSha)) {
    return { ok: false, reason: `baseSha (${input.baseSha}) is not an ancestor of headSha (${input.headSha})` };
  }
  // Walk first-parent spine from baseSha..headSha and verify exact ordered merge sequence with ZERO extra trailing commits!
  let lines: string[] = [];
  try {
    const out = execFileSync(
      'git',
      ['rev-list', '--first-parent', '--reverse', '--parents', `${input.baseSha}..${input.headSha}`],
      { cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    lines = out ? out.split('\n').filter(Boolean) : [];
  } catch (err) {
    return {
      ok: false,
      reason: `无法遍历 first-parent 合并历史 (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (input.orderedBranchShas.length === 0) {
    if (lines.length > 0) {
      return {
        ok: false,
        reason: `存在 ${lines.length} 个未在合并计划中的额外提交 (${lines[0]?.split(' ')[0]?.slice(0, 8)})。`,
      };
    }
    return { ok: true };
  }
  let matchIdx = 0;
  // Walk EVERY commit on the first-parent spine from baseSha..headSha with ZERO unplanned commits allowed! (B3-MF-18)
  // First advance past any expected branches that are already ancestors of baseSha (no-op fast-forward).
  while (
    matchIdx < input.orderedBranchShas.length &&
    isAncestorInRepo(repoPath, input.orderedBranchShas[matchIdx]!, input.baseSha)
  ) {
    matchIdx += 1;
  }
  let currentHead = input.baseSha;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!;
    const parts = line.trim().split(/\s+/u);
    const commitSha = parts[0] ?? '';
    const firstParent = parts[1] ?? '';
    const mergedParents = parts.slice(2);
    if (firstParent !== currentHead) {
      return {
        ok: false,
        reason: `合并主链断裂：提交 ${commitSha.slice(0, 8)} 的第一父节点 (${firstParent.slice(0, 8)}) 不等于期望前驱 (${currentHead.slice(0, 8)})。`,
      };
    }
    if (matchIdx >= input.orderedBranchShas.length) {
      return {
        ok: false,
        reason: `合并结果包含计划外的额外提交 ${commitSha.slice(0, 8)}，拒绝认证。`,
      };
    }
    const expected = input.orderedBranchShas[matchIdx]!;
    if (mergedParents.length === 1 && mergedParents[0] === expected) {
      // Exact 2-parent merge commit of expected branch!
      matchIdx += 1;
      currentHead = commitSha;
      while (
        matchIdx < input.orderedBranchShas.length &&
        isAncestorInRepo(repoPath, input.orderedBranchShas[matchIdx]!, currentHead)
      ) {
        matchIdx += 1;
      }
      continue;
    }
    return {
      ok: false,
      reason: `合并提交 ${commitSha.slice(0, 8)} 非预期双父合并提交 (mergedParents=${mergedParents.map((s) => s.slice(0, 8)).join(',') || 'none'}，期望 ${expected.slice(0, 8)})。`,
    };
  }
  if (matchIdx < input.orderedBranchShas.length) {
    return {
      ok: false,
      reason: `未按预期顺序合并分支 ${input.orderedBranchShas[matchIdx]!.slice(0, 8)}（期望顺序第 ${matchIdx + 1}/${input.orderedBranchShas.length}）。`,
    };
  }
  return { ok: true };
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
  deferCleanup?: boolean;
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

  // Verify exact ordered merge prefix (with ZERO extra trailing commits!) BEFORE promoting deliveryRef! (Closes B-MF-21!)
  const prefixCheck = verifyOrderedMergePrefix(repoPath, {
    baseSha: state.baseSha,
    headSha: tempHeadSha,
    orderedBranchShas: completed.map((b) => b.commitSha),
  });
  if (!prefixCheck.ok) {
    throw new Error(`MERGE_PREFIX_INVALID: ${prefixCheck.reason ?? '合并前缀校验失败'}`);
  }

  // All upstream branches merged cleanly in isolated detached worktree -> single CAS ref update!
  advanceDeliveryRefCas(repoPath, state.deliveryRef, tempHeadSha, state.baseSha);
  // 5-phase recovery: when deferCleanup=true, caller commits DB first and cleans up worktree LAST! (Closes B-MF-21!)
  if (
    !options.deferCleanup &&
    (!options.humanTouched || listWorktreeDirtyEntries(state.worktreePath).length === 0)
  ) {
    cleanupTempMergeWorktree(repoPath, state.worktreePath);
  }
  return {
    status: 'merged',
    finalSha: tempHeadSha,
    deliveryRef: state.deliveryRef,
    completedBranches: completed,
    worktreePath: state.worktreePath,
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
  /** Optional independent prepareId so merge worktree uses isolated `merge-<node>-<prepareId>`. */
  prepareId?: string;
  /** Defer temp merge worktree removal until caller commits Project DB (5-phase recovery, B-MF-21). */
  deferCleanup?: boolean;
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
  const mergeDirName = options.prepareId
    ? `merge-${options.mergeNodeId}-${options.prepareId}`
    : `merge-${options.mergeNodeId}`;
  const worktreePath = join(worktreeRoot, mergeDirName);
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
    deferCleanup: options.deferCleanup,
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
  deferCleanup?: boolean;
}): FanInMergeOutcome {
  const { repoPath, state } = options;

  // MF-17 + B-MF-21: Idempotent crash recovery MUST verify EXACT ordered merge prefix (rejecting extra commits!)
  try {
    const currentDeliverySha = runGit(repoPath, ['rev-parse', '--verify', state.deliveryRef]);
    if (currentDeliverySha && currentDeliverySha !== state.baseSha) {
      const allCompleted = [
        ...state.completedBranches,
        ...(state.conflictingBranch ? [state.conflictingBranch] : []),
        ...state.remainingBranches,
      ];
      const prefixCheck = verifyOrderedMergePrefix(repoPath, {
        baseSha: state.baseSha,
        headSha: currentDeliverySha,
        orderedBranchShas: allCompleted.map((b) => b.commitSha),
      });
      if (prefixCheck.ok) {
        if (
          !options.deferCleanup &&
          existsSync(state.worktreePath) &&
          listWorktreeDirtyEntries(state.worktreePath).length === 0
        ) {
          cleanupTempMergeWorktree(repoPath, state.worktreePath);
        }
        return {
          status: 'merged',
          finalSha: currentDeliverySha,
          deliveryRef: state.deliveryRef,
          completedBranches: allCompleted,
          worktreePath: state.worktreePath,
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

  // Commit staged merge resolution if MERGE_HEAD is still pending — verifying MERGE_HEAD matches frozen conflictingBranch! (B4-MF-16)
  let mergeHeadOid: string | null = null;
  try {
    mergeHeadOid = runGit(state.worktreePath, ['rev-parse', '--verify', 'MERGE_HEAD']);
  } catch {
    mergeHeadOid = null;
  }
  if (mergeHeadOid) {
    if (state.conflictingBranch && mergeHeadOid !== state.conflictingBranch.commitSha) {
      throw new Error(
        `MERGE_HEAD_MISMATCH: MERGE_HEAD (${mergeHeadOid.slice(0, 8)}) 与冻结冲突来源 (${state.conflictingBranch.commitSha.slice(0, 8)}) 不一致，拒绝提交合并。`,
      );
    }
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
    deferCleanup: options.deferCleanup,
  });
}
