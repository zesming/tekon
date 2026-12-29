import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import type { HubSettings } from '../hub/hub-settings.js';

export type EscapeTargetApp = 'ide' | 'terminal';

export interface EscapeLinksResult {
  worktreePath: string;
  cdCommand: string;
  vscodeRemoteUri?: string;
  cursorRemoteUri?: string;
  sshCommand?: string;
}

const BUILTIN_IDE_COMMANDS: Record<
  Exclude<HubSettings['idePreset'], 'custom'>,
  { command: string; args: string[] }
> = {
  vscode: { command: 'code', args: [] },
  cursor: { command: 'cursor', args: [] },
  zed: { command: 'zed', args: [] },
  antigravity: { command: 'agy', args: [] },
};

function resolveBuiltinTerminalCommand(
  preset: Exclude<HubSettings['terminalPreset'], 'custom'>,
): { command: string; args: string[] } {
  if (process.platform === 'darwin') {
    if (preset === 'iterm') return { command: 'open', args: ['-a', 'iTerm'] };
    if (preset === 'warp') return { command: 'open', args: ['-a', 'Warp'] };
    return { command: 'open', args: ['-a', 'Terminal'] };
  }
  return { command: 'x-terminal-emulator', args: ['--working-directory'] };
}

function shellQuoteSingle(input: string): string {
  return `'${input.replace(/'/gu, "'\\''")}'`;
}

/**
 * Full-content worktree digest (C-03):
 * Covers HEAD commit, staged index, unstaged changes, AND the actual file
 * contents of EVERY untracked file (via `git status --porcelain=v1 -uall -z`)
 * so editing an existing untracked file is ALWAYS detected as human modification!
 */
export function computeWorktreeContentDigest(worktreePath: string): string {
  const hash = createHash('sha256');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: worktreePath,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  hash.update(`HEAD:${head}\n`);

  const stagedDiff = execFileSync('git', ['diff', '--cached'], {
    cwd: worktreePath,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hash.update(`STAGED:${createHash('sha256').update(stagedDiff).digest('hex')}\n`);

  const unstagedDiff = execFileSync('git', ['diff'], {
    cwd: worktreePath,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hash.update(`UNSTAGED:${createHash('sha256').update(unstagedDiff).digest('hex')}\n`);

  const statusZ = execFileSync('git', ['status', '--porcelain=v1', '-uall', '-z'], {
    cwd: worktreePath,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const rootReal = realpathSync(worktreePath);
  for (const token of statusZ.split('\0')) {
    if (!token) continue;
    hash.update(`STAT:${token}\n`);
    if (token.startsWith('?? ')) {
      const rel = token.slice(3);
      if (!rel || rel === '.tekon' || rel.startsWith('.tekon/')) continue;
      try {
        const abs = resolve(rootReal, rel);
        const inside = relative(rootReal, abs);
        if (!inside || inside.startsWith('..') || lstatSync(abs).isSymbolicLink()) {
          hash.update(`UNTRACKED:${rel}:symlink-or-outside\n`);
          continue;
        }
        const buf = readFileSync(abs);
        hash.update(
          `UNTRACKED:${rel}:${buf.byteLength}:${createHash('sha256').update(buf).digest('hex')}\n`,
        );
      } catch {
        hash.update(`UNTRACKED:${rel}:unreadable\n`);
      }
    }
  }

  return hash.digest('hex');
}

export function assertManagedEscapeWorktreePath(
  repoPath: string,
  worktreePath: string,
): string {
  const managedRoot = realpathSync(join(repoPath, '.tekon', 'worktrees'));
  if (!existsSync(worktreePath)) {
    throw new Error(`ESCAPE_WORKTREE_MISSING: 工作树目录不存在：${worktreePath}`);
  }
  const realTarget = realpathSync(worktreePath);
  const rel = relative(managedRoot, realTarget);
  if (!rel || rel.startsWith('..') || rel.startsWith('/')) {
    throw new Error(
      `ESCAPE_PATH_OUT_OF_BOUNDS: 目标路径不在受管 .tekon/worktrees 目录内：${worktreePath}`,
    );
  }
  return realTarget;
}

export function buildRemoteEscapeLinks(
  worktreePath: string,
  settings: Pick<HubSettings, 'sshHostAlias'>,
): EscapeLinksResult {
  const base: EscapeLinksResult = {
    worktreePath,
    cdCommand: `cd ${shellQuoteSingle(worktreePath)}`,
  };
  if (settings.sshHostAlias?.trim()) {
    const alias = settings.sshHostAlias.trim();
    const encodedPath = worktreePath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    base.vscodeRemoteUri = `vscode://vscode-remote/ssh-remote+${encodeURIComponent(alias)}${encodedPath}`;
    base.cursorRemoteUri = `cursor://vscode-remote/ssh-remote+${encodeURIComponent(alias)}${encodedPath}`;
    base.sshCommand = `ssh -t ${shellQuoteSingle(alias)} ${shellQuoteSingle(`cd ${shellQuoteSingle(worktreePath)} && exec $SHELL -l`)}`;
  }
  return base;
}

/**
 * Launches the configured local IDE or terminal on the Hub host (owner-session only, shell: false).
 * Awaits the ChildProcess 'spawn' event and handles 'error' so missing binaries fail cleanly
 * as an RPC error instead of crashing the Hub process with an unhandled 'error' event (MF-11).
 */
export async function launchHostEscapeApp(options: {
  repoPath: string;
  worktreePath: string;
  target: EscapeTargetApp;
  settings: HubSettings;
}): Promise<{ command: string; args: string[]; worktreePath: string; digest: string }> {
  const safePath = assertManagedEscapeWorktreePath(
    options.repoPath,
    options.worktreePath,
  );
  const digest = computeWorktreeContentDigest(safePath);

  let command: string;
  let args: string[];

  if (options.target === 'ide') {
    if (options.settings.idePreset === 'custom') {
      if (!options.settings.customIdeCommand?.trim()) {
        throw new Error('ESCAPE_IDE_NOT_CONFIGURED: 未配置自定义 IDE 命令。');
      }
      command = options.settings.customIdeCommand.trim();
      args = [...(options.settings.customIdeArgs ?? []), safePath];
    } else {
      const preset = BUILTIN_IDE_COMMANDS[options.settings.idePreset];
      command = preset.command;
      args = [...preset.args, safePath];
    }
  } else if (options.settings.terminalPreset === 'custom') {
    if (!options.settings.customTerminalCommand?.trim()) {
      throw new Error('ESCAPE_TERMINAL_NOT_CONFIGURED: 未配置自定义终端命令。');
    }
    command = options.settings.customTerminalCommand.trim();
    args = [...(options.settings.customTerminalArgs ?? []), safePath];
  } else {
    const preset = resolveBuiltinTerminalCommand(options.settings.terminalPreset);
    command = preset.command;
    args = [...preset.args, safePath];
  }

  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    const child = spawn(command, args, {
      shell: false,
      detached: true,
      stdio: 'ignore',
    });
    child.once('error', (err) => {
      rejectSpawn(
        new Error(
          `ESCAPE_LAUNCH_FAILED: 启动逃生舱命令 '${command}' 失败：${err.message}`,
        ),
      );
    });
    child.once('spawn', () => {
      child.unref();
      resolveSpawn();
    });
  });

  return { command, args, worktreePath: safePath, digest };
}

/**
 * Checks whether a takeover branch has unique commits ahead of its base ref (I-07)
 * so automatic cleanup never deletes user commits on a clean takeover directory!
 */
export function takeoverBranchHasUniqueCommits(
  repoPath: string,
  branchName: string,
  baseRef: string,
): boolean {
  try {
    const out = execFileSync(
      'git',
      ['rev-list', '--count', `${baseRef}..${branchName}`],
      {
        cwd: repoPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    return Number(out) > 0;
  } catch {
    // Fail closed: if we can't verify, assume unique commits exist.
    return true;
  }
}
