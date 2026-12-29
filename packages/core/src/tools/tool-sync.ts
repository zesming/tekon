import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import semver from 'semver';

import {
  isValidVersionConstraint,
  readToolsLock,
  sanitizeToolsLockForTransport,
  writeToolsLock,
  type CliToolPackageManager,
  type LockedCliToolEntry,
  type ToolsLockFile,
  type TransportToolsLockFile,
} from './tools-lock.js';

const execFileAsync = promisify(execFile);

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/u;
const SAFE_BIN_RE = /^[a-zA-Z0-9._-]{1,64}$/u;

/**
 * P1-17: Per-package-manager strict registry package name patterns.
 * Rejects local directory paths (`./`, `../`, `/`), URLs (`http:`, `https:`, `file:`, `git+`),
 * tarballs, flags (`-`), and shell metacharacters!
 */
const PM_PACKAGE_SPEC_PATTERNS: Record<CliToolPackageManager, RegExp> = {
  brew: /^[a-z0-9][a-z0-9._+-]{0,63}$/u,
  apt: /^[a-z0-9][a-z0-9.+-]{0,63}$/u,
  winget: /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}\.[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u,
  npm: /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/u,
  cargo: /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u,
  manual: /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u,
};

export type CliToolSyncStatus =
  | 'satisfied'
  | 'missing'
  | 'upgrade_required'
  | 'version_unknown'
  | 'unauthorized';

export interface CliToolProbeResult {
  id: string;
  binary: string;
  installed: boolean;
  version: string | null;
  status: CliToolSyncStatus;
  versionConstraint?: string;
  packageManager: CliToolPackageManager;
  packageName: string;
  installCommand: string[];
  /** P1-18: Whether the exact 4-tuple `(id, binary, packageManager, packageName)` is locally authorized for `--apply` install. */
  installAuthorized: boolean;
}

export interface ToolsSyncPlan {
  scope: 'cross-device' | 'local-host';
  missingSkills: string[];
  outdatedSkills: string[];
  missingMcps: string[];
  outdatedMcps: string[];
  missingCliTools: CliToolProbeResult[];
  upgradeRequiredCliTools: CliToolProbeResult[];
  versionUnknownCliTools: CliToolProbeResult[];
  unauthorizedCliTools: CliToolProbeResult[];
  installedCliTools: CliToolProbeResult[];
  inSync: boolean;
}

export function assertSafeCliToolSpec(input: {
  id: string;
  binary: string;
  packageManager: CliToolPackageManager;
  packageName: string;
}): void {
  if (!SAFE_ID_RE.test(input.id)) {
    throw new Error(`INVALID_TOOL_ID: 非法工具 ID '${input.id}'。`);
  }
  if (
    !SAFE_BIN_RE.test(input.binary) ||
    input.binary.includes('..') ||
    input.binary.startsWith('-')
  ) {
    throw new Error(`INVALID_TOOL_BINARY: 非法可执行文件名 '${input.binary}'。`);
  }
  const pattern = PM_PACKAGE_SPEC_PATTERNS[input.packageManager];
  if (!pattern) {
    throw new Error(`INVALID_TOOL_PM: 不支持的包管理器 '${String(input.packageManager)}'。`);
  }
  if (
    !pattern.test(input.packageName) ||
    input.packageName.includes('..') ||
    input.packageName.startsWith('-') ||
    input.packageName.startsWith('.')
  ) {
    throw new Error(
      `INVALID_TOOL_PACKAGE: 包名 '${input.packageName}' 不符合 ${input.packageManager} 严格包规格（禁止路径、URL 或非官方来源）。`,
    );
  }
}

export function buildDelegatedInstallCommand(
  entry: Pick<LockedCliToolEntry, 'packageManager' | 'packageName'>,
): string[] {
  switch (entry.packageManager) {
    case 'brew':
      return ['brew', 'install', entry.packageName];
    case 'apt':
      return ['apt-get', 'install', '-y', entry.packageName];
    case 'winget':
      return ['winget', 'install', '--id', entry.packageName, '--silent'];
    case 'npm':
      return ['npm', 'install', '-g', entry.packageName];
    case 'cargo':
      return ['cargo', 'install', entry.packageName];
    case 'manual':
      return [];
  }
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/**
 * P1-19: Extracts the first COMPLETE valid SemVer token from CLI `--version` output
 * (tokenizing by whitespace/delimiters so malformed tokens like `1.2.3rc1`, `1.2.3.4`, `1.2.3-`
 * are NEVER prefix-truncated into valid `1.2.3`!).
 */
export function extractDetectedSemverString(raw: string | null): string | null {
  if (!raw) return null;
  const tokens = raw.split(/[\s,;()\[\]"'=]+/u).filter(Boolean);
  for (const rawTok of tokens) {
    // Strip trailing punctuation like trailing period at end of sentence ONLY if not part of digits (e.g. `1.2.3.4` stays intact!)
    const tok = rawTok.replace(/^v(?=\d)/iu, '');
    const exact = semver.valid(tok);
    if (exact) return exact;
    // Allow clean 2-part CLI versions like `2.45` (strictly digits.digits with zero trailing junk)
    if (/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(tok)) {
      const padded = semver.valid(`${tok}.0`);
      if (padded) return padded;
    }
  }
  return null;
}

export function parseSemver(raw: string | null): ParsedSemver | null {
  const validStr = extractDetectedSemverString(raw);
  if (!validStr) return null;
  const parsed = semver.parse(validStr);
  if (!parsed) return null;
  return {
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
    prerelease: parsed.prerelease.map(String),
  };
}

export function extractSemverTuple(raw: string | null): [number, number, number] | null {
  const parsed = parseSemver(raw);
  return parsed ? [parsed.major, parsed.minor, parsed.patch] : null;
}

export function compareParsedSemver(a: ParsedSemver, b: ParsedSemver): number {
  const aStr = `${a.major}.${a.minor}.${a.patch}${a.prerelease.length ? `-${a.prerelease.join('.')}` : ''}`;
  const bStr = `${b.major}.${b.minor}.${b.patch}${b.prerelease.length ? `-${b.prerelease.join('.')}` : ''}`;
  return semver.compare(aStr, bStr);
}

/**
 * P1-19: Official `node-semver` range evaluator (`validRange` + `satisfies`), sharing
 * `isValidVersionConstraint` with transport lock sanitization so transport & execution agree 100%!
 */
export function evaluateVersionConstraint(
  detectedRaw: string | null,
  constraint?: string,
): 'satisfied' | 'upgrade_required' | 'version_unknown' {
  if (constraint === undefined) return 'satisfied';
  if (!isValidVersionConstraint(constraint)) return 'version_unknown';
  const detected = extractDetectedSemverString(detectedRaw);
  if (!detected) return 'version_unknown';
  return semver.satisfies(detected, constraint.trim()) ? 'satisfied' : 'upgrade_required';
}

export function listLockedCliTools(userHome?: string): LockedCliToolEntry[] {
  const lock = readToolsLock(userHome);
  return Object.values(lock.cliTools ?? {}).sort((a, b) => a.id.localeCompare(b.id));
}

export function addLockedCliTool(
  input: {
    id: string;
    binary: string;
    packageManager: CliToolPackageManager;
    packageName: string;
    versionConstraint?: string;
    description?: string;
  },
  userHome?: string,
): LockedCliToolEntry {
  assertSafeCliToolSpec(input);
  const lock = readToolsLock(userHome);
  const entry: LockedCliToolEntry = {
    id: input.id,
    binary: input.binary,
    packageManager: input.packageManager,
    packageName: input.packageName,
    versionConstraint: input.versionConstraint?.trim() || undefined,
    description: input.description?.trim() || undefined,
    updatedAt: new Date().toISOString(),
  };
  lock.cliTools = { ...(lock.cliTools ?? {}), [entry.id]: entry };
  writeToolsLock(lock, userHome);
  return entry;
}

export function removeLockedCliTool(id: string, userHome?: string): boolean {
  const lock = readToolsLock(userHome);
  if (!lock.cliTools || !(id in lock.cliTools)) return false;
  delete lock.cliTools[id];
  writeToolsLock(lock, userHome);
  return true;
}

function finalizeProbeResult(
  entry: Pick<
    LockedCliToolEntry,
    'id' | 'binary' | 'packageManager' | 'packageName' | 'versionConstraint'
  >,
  installed: boolean,
  version: string | null,
  installAuthorized = false,
): CliToolProbeResult {
  const status: CliToolSyncStatus = !installed
    ? 'missing'
    : evaluateVersionConstraint(version, entry.versionConstraint);
  return {
    id: entry.id,
    binary: entry.binary,
    installed,
    version,
    status,
    versionConstraint: entry.versionConstraint,
    packageManager: entry.packageManager,
    packageName: entry.packageName,
    installCommand: buildDelegatedInstallCommand(entry),
    installAuthorized,
  };
}

export function probeCliTool(
  entry: Pick<
    LockedCliToolEntry,
    'id' | 'binary' | 'packageManager' | 'packageName' | 'versionConstraint'
  >,
  probeFn?: (binary: string) => { installed: boolean; version: string | null },
): CliToolProbeResult {
  assertSafeCliToolSpec(entry);
  let installed = false;
  let version: string | null = null;
  if (probeFn) {
    const r = probeFn(entry.binary);
    installed = r.installed;
    version = r.version;
  } else {
    try {
      const out = execFileSync(entry.binary, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 2_000,
      });
      installed = true;
      version = out.trim().split(/\r?\n/u)[0]?.slice(0, 80) ?? null;
    } catch {
      installed = false;
      version = null;
    }
  }
  return finalizeProbeResult(entry, installed, version);
}

/**
 * P1-18: Non-blocking async probe for server-side Hub RPCs with bounded timeout.
 */
export async function probeCliToolAsync(
  entry: Pick<
    LockedCliToolEntry,
    'id' | 'binary' | 'packageManager' | 'packageName' | 'versionConstraint'
  >,
): Promise<CliToolProbeResult> {
  assertSafeCliToolSpec(entry);
  try {
    const { stdout } = await execFileAsync(entry.binary, ['--version'], {
      encoding: 'utf8',
      timeout: 2_000,
    });
    const version = stdout.trim().split(/\r?\n/u)[0]?.slice(0, 80) ?? null;
    return finalizeProbeResult(entry, true, version);
  } catch {
    return finalizeProbeResult(entry, false, null);
  }
}

/**
 * P1-18: Strictly binds BOTH tool ID and binary name for local probing!
 * - `allowedTools: ['git']` ONLY authorizes `{ id: 'git', binary: 'git' }` — NEVER `{ id: 'git', binary: 'node' }`!
 * - For tools where `id !== binary` (e.g. `id: 'ripgrep', binary: 'rg'`), operator must authorize
 *   either `'ripgrep:rg'` or both `'ripgrep'` AND `'rg'` (or wildcard `'*'`).
 */
function isToolAuthorizedLocally(
  entry: { id: string; binary: string },
  allowedTools?: string[],
): boolean {
  if (!allowedTools) return true;
  if (allowedTools.includes('*')) return true;
  if (allowedTools.includes(`${entry.id}:${entry.binary}`)) return true;
  return allowedTools.includes(entry.id) && allowedTools.includes(entry.binary);
}

/**
 * P1-18: Strictly binds package installation (`--apply`) to the full 4-tuple
 * `(id, binary, packageManager, packageName)` so a remote Hub can NEVER swap `{ id: 'git', binary: 'git' }`
 * to install `npm install -g unrelated-package`!
 */
export function isInstallSpecAuthorizedLocally(
  entry: Pick<LockedCliToolEntry, 'id' | 'binary' | 'packageManager' | 'packageName'>,
  localLock: ToolsLockFile,
  allowedInstallSpecs?: string[],
): boolean {
  if (allowedInstallSpecs?.includes('*')) return true;
  const spec = `${entry.id}:${entry.binary}:${entry.packageManager}:${entry.packageName}`;
  if (allowedInstallSpecs?.includes(spec)) return true;
  const localEntry = localLock.cliTools?.[entry.id];
  if (
    localEntry &&
    localEntry.id === entry.id &&
    localEntry.binary === entry.binary &&
    localEntry.packageManager === entry.packageManager &&
    localEntry.packageName === entry.packageName
  ) {
    return true;
  }
  return false;
}

/**
 * P1-18 + P1-19 + P1-20: Computes L1 (Skills/MCP) + L2 (CLI tools) drift.
 * - Sanitizes remote lock via `sanitizeToolsLockForTransport`
 * - NEVER spawns a binary that is NOT authorized in `allowedTools` (marks `'unauthorized'`)
 * - Computes `installAuthorized` strictly bound to `(id, binary, packageManager, packageName)`
 * - Enforces real npm Semver `versionConstraint` (`upgrade_required` / `version_unknown`)
 */
export function computeToolsSyncPlan(
  desiredLockRaw: ToolsLockFile | TransportToolsLockFile,
  localLock: ToolsLockFile,
  options: {
    scope?: 'cross-device' | 'local-host';
    allowedTools?: string[];
    allowedInstallSpecs?: string[];
    probeFn?: (binary: string) => { installed: boolean; version: string | null };
  } = {},
): ToolsSyncPlan {
  const desiredLock = sanitizeToolsLockForTransport(desiredLockRaw);
  const missingSkills: string[] = [];
  const outdatedSkills: string[] = [];
  for (const [id, want] of Object.entries(desiredLock.skills)) {
    const have = localLock.skills?.[id];
    if (!have) missingSkills.push(id);
    else if (have.contentSha256 !== want.contentSha256) outdatedSkills.push(id);
  }

  const missingMcps: string[] = [];
  const outdatedMcps: string[] = [];
  for (const [id, want] of Object.entries(desiredLock.mcps)) {
    const have = localLock.mcps?.[id];
    if (!have) missingMcps.push(id);
    else if (have.configSha256 !== want.configSha256) outdatedMcps.push(id);
  }

  const missingCliTools: CliToolProbeResult[] = [];
  const upgradeRequiredCliTools: CliToolProbeResult[] = [];
  const versionUnknownCliTools: CliToolProbeResult[] = [];
  const unauthorizedCliTools: CliToolProbeResult[] = [];
  const installedCliTools: CliToolProbeResult[] = [];

  for (const entry of Object.values(desiredLock.cliTools)) {
    assertSafeCliToolSpec(entry);
    // P1-18: Unauthorized remote tool declarations MUST NOT trigger local binary execution!
    if (!isToolAuthorizedLocally(entry, options.allowedTools)) {
      unauthorizedCliTools.push({
        id: entry.id,
        binary: entry.binary,
        installed: false,
        version: null,
        status: 'unauthorized',
        versionConstraint: entry.versionConstraint,
        packageManager: entry.packageManager,
        packageName: entry.packageName,
        installCommand: buildDelegatedInstallCommand(entry),
        installAuthorized: false,
      });
      continue;
    }
    const installAuthorized = isInstallSpecAuthorizedLocally(
      entry,
      localLock,
      options.allowedInstallSpecs,
    );
    const probed = { ...probeCliTool(entry, options.probeFn), installAuthorized };
    if (probed.status === 'satisfied') installedCliTools.push(probed);
    else if (probed.status === 'missing') missingCliTools.push(probed);
    else if (probed.status === 'upgrade_required') upgradeRequiredCliTools.push(probed);
    else versionUnknownCliTools.push(probed);
  }

  const inSync =
    missingSkills.length === 0 &&
    outdatedSkills.length === 0 &&
    missingMcps.length === 0 &&
    outdatedMcps.length === 0 &&
    missingCliTools.length === 0 &&
    upgradeRequiredCliTools.length === 0 &&
    versionUnknownCliTools.length === 0 &&
    unauthorizedCliTools.length === 0;

  return {
    scope: options.scope ?? 'cross-device',
    missingSkills,
    outdatedSkills,
    missingMcps,
    outdatedMcps,
    missingCliTools,
    upgradeRequiredCliTools,
    versionUnknownCliTools,
    unauthorizedCliTools,
    installedCliTools,
    inSync,
  };
}

/**
 * P1-18: Async local-host sync plan for Hub Web RPC (never blocks Node event loop).
 */
export async function computeLocalHostToolsSyncPlanAsync(
  localLock: ToolsLockFile,
): Promise<ToolsSyncPlan> {
  const missingCliTools: CliToolProbeResult[] = [];
  const upgradeRequiredCliTools: CliToolProbeResult[] = [];
  const versionUnknownCliTools: CliToolProbeResult[] = [];
  const installedCliTools: CliToolProbeResult[] = [];

  const entries = Object.values(localLock.cliTools ?? {}).slice(0, 32);
  const probedList = await Promise.all(entries.map((e) => probeCliToolAsync(e)));
  for (const probed of probedList) {
    if (probed.status === 'satisfied') installedCliTools.push(probed);
    else if (probed.status === 'missing') missingCliTools.push(probed);
    else if (probed.status === 'upgrade_required') upgradeRequiredCliTools.push(probed);
    else versionUnknownCliTools.push(probed);
  }

  return {
    scope: 'local-host',
    missingSkills: [],
    outdatedSkills: [],
    missingMcps: [],
    outdatedMcps: [],
    missingCliTools,
    upgradeRequiredCliTools,
    versionUnknownCliTools,
    unauthorizedCliTools: [],
    installedCliTools,
    inSync:
      missingCliTools.length === 0 &&
      upgradeRequiredCliTools.length === 0 &&
      versionUnknownCliTools.length === 0,
  };
}

/**
 * Delegates installation of a locked L2 CLI tool to the system package manager.
 * P1-17 + P1-19: Strict per-PM spec check + post-install re-probe verification!
 */
/**
 * Delegates installation of a locked L2 CLI tool to the system package manager.
 * P1-17 + P1-18 + P1-19:
 * - Strict per-PM spec check
 * - FAIL-CLOSED install authorization: reads `options.installAuthorized ?? entry.installAuthorized`
 *   and REQUIRES `=== true` before executing! Missing or `false` authorization stays preview-only!
 * - Post-install re-probe verification
 */
export function executeDelegatedCliToolInstall(
  entry: Pick<
    LockedCliToolEntry,
    'id' | 'binary' | 'packageManager' | 'packageName' | 'versionConstraint'
  > & { installAuthorized?: boolean },
  options: {
    apply?: boolean;
    /** P1-18: Optional override; defaults to `entry.installAuthorized`. MUST be explicitly `true` to execute! */
    installAuthorized?: boolean;
    runner?: (cmd: string, args: string[]) => void;
    probeFn?: (binary: string) => { installed: boolean; version: string | null };
  } = {},
): {
  executed: boolean;
  command: string[];
  verifiedStatus?: CliToolSyncStatus;
  detectedVersion?: string | null;
  message: string;
} {
  assertSafeCliToolSpec(entry);
  const cmd = buildDelegatedInstallCommand(entry);
  if (cmd.length === 0) {
    return {
      executed: false,
      command: [],
      message: `工具 '${entry.id}' 声明为 manual 安装，请按本机文档手动安装。`,
    };
  }
  const effectiveAuthorized =
    options.installAuthorized !== undefined
      ? options.installAuthorized === true
      : entry.installAuthorized === true;
  if (!effectiveAuthorized) {
    return {
      executed: false,
      command: cmd,
      message: `[仅预览/未授权安装] 安装包规格 (${entry.id}:${entry.binary}:${entry.packageManager}:${entry.packageName}) 缺少本机显式安装授权，拒绝自动执行：${cmd.join(' ')}`,
    };
  }
  if (!options.apply) {
    return {
      executed: false,
      command: cmd,
      message: `[预览] 将执行：${cmd.join(' ')}（传 --apply 确认执行）`,
    };
  }
  const [bin, ...args] = cmd;
  if (options.runner) {
    options.runner(bin!, args);
  } else {
    execFileSync(bin!, args, { stdio: 'inherit', timeout: 180_000 });
  }
  const after = probeCliTool(entry, options.probeFn);
  return {
    executed: true,
    command: cmd,
    verifiedStatus: after.status,
    detectedVersion: after.version,
    message: `已通过 ${entry.packageManager} 安装工具 '${entry.id}' (${entry.packageName})，校验状态=${after.status}${after.version ? ` (${after.version})` : ''}`,
  };
}
