import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import Database from 'better-sqlite3';

import { TekonDomainError } from '../workflow/errors.js';

export const PROJECT_WRITER_PROTOCOL_VERSION = 14;
export const HUB_WRITER_PROTOCOL_VERSION = 8;

export type TekonDatabaseRole = 'project' | 'hub';

export type TekonDatabase = Database.Database & {
  markClosed: () => void;
  isClosed: () => boolean;
  readonly filenamePath: string;
  readonly isReadOnlyConnection: boolean;
  readonly dbRole: TekonDatabaseRole;
  readonly snapshotLockDomainId: string | null;
  readonly snapshotLockDomainPath: string | null;
  /** Execute a callback with raw `PRAGMA` / write protection shell for internal migrations. */
  withWriteSnapshotProtection: <T>(fn: () => T) => T;
};

export interface OpenTekonDatabaseOptions {
  filename: string;
  /** When true, passes SQLite `fileMustExist: true` (no O_CREAT) so background readers NEVER create empty DBs. */
  fileMustExist?: boolean;
  /** When true, opens read-only without registering writer protocol scalar functions. */
  readonly?: boolean;
  /** Logical role determining which writer protocol scalar function is registered ('project' -> 13, 'hub' -> 6). */
  role?: TekonDatabaseRole;
  /** Optional explicit snapshot lock directory override (defaults to `<dirname(db)>/locks`). */
  snapshotLockDir?: string;
}

// ---------------------------------------------------------------------------
// Pre-prepare() syntactic SQL classifier & strict positive read-only allowlist
// ---------------------------------------------------------------------------

export type SqlClassification =
  | { kind: 'readonly_query' }
  | { kind: 'readonly_pragma'; pragmaName: string }
  | { kind: 'dml_or_ddl' }
  | { kind: 'forbidden_in_prepare'; reason: string };

const METADATA_INTROSPECTION_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'foreign_key_list',
]);

const TX_CONTROL_KEYWORDS = new Set([
  'begin',
  'commit',
  'end',
  'rollback',
  'savepoint',
  'release',
]);

const PURE_QUERY_KEYWORDS = new Set(['select', 'with', 'values']);

function stripLeadingCommentsAndSpace(sql: string): string {
  let i = 0;
  const len = sql.length;
  while (i < len) {
    while (i < len && /\s/u.test(sql[i]!)) i++;
    if (i + 1 < len && sql[i] === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }
    if (i + 1 < len && sql[i] === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i + 1 < len && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      continue;
    }
    break;
  }
  return sql.slice(i);
}

function readNextWord(sql: string): { word: string; rest: string } {
  const s = stripLeadingCommentsAndSpace(sql);
  const m = s.match(/^([A-Za-z_][A-Za-z0-9_]*)/u);
  if (!m) return { word: '', rest: s };
  return { word: m[1]!.toLowerCase(), rest: s.slice(m[0].length) };
}

/**
 * Classifies SQL BEFORE calling `rawDb.prepare()` so transaction control,
 * non-allowlisted PRAGMAs (e.g., `PRAGMA user_version(43)`, `PRAGMA optimize`),
 * and `EXPLAIN [QUERY PLAN]` wrappers around non-query statements are rejected
 * before SQLite even compiles the statement.
 */
export function classifySqlBeforePrepare(sql: string): SqlClassification {
  let cur = stripLeadingCommentsAndSpace(sql);
  let wrappedInExplain = false;

  // Recursively unwrap EXPLAIN [QUERY PLAN]
  while (true) {
    const first = readNextWord(cur);
    if (first.word !== 'explain') break;
    wrappedInExplain = true;
    cur = stripLeadingCommentsAndSpace(first.rest);
    const second = readNextWord(cur);
    if (second.word === 'query') {
      const third = readNextWord(second.rest);
      if (third.word === 'plan') {
        cur = stripLeadingCommentsAndSpace(third.rest);
      }
    }
  }

  const head = readNextWord(cur);
  if (!head.word) {
    return { kind: 'forbidden_in_prepare', reason: 'EMPTY_SQL_STATEMENT' };
  }

  if (TX_CONTROL_KEYWORDS.has(head.word)) {
    return {
      kind: 'forbidden_in_prepare',
      reason: `RAW_TRANSACTION_CONTROL_FORBIDDEN: '${head.word.toUpperCase()}' must use db.transaction()`,
    };
  }

  if (head.word === 'pragma') {
    if (wrappedInExplain) {
      return {
        kind: 'forbidden_in_prepare',
        reason: 'EXPLAIN_PRAGMA_FORBIDDEN: EXPLAIN wrapping PRAGMA is forbidden in prepare()',
      };
    }
    const afterPragma = stripLeadingCommentsAndSpace(head.rest);
    // Optional schema prefix: schema.pragma_name
    const nameMatch = afterPragma.match(
      /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)/u,
    );
    if (!nameMatch) {
      return {
        kind: 'forbidden_in_prepare',
        reason: 'MALFORMED_PRAGMA_IN_PREPARE',
      };
    }
    const pragmaName = nameMatch[1]!.toLowerCase();
    const tail = stripLeadingCommentsAndSpace(afterPragma.slice(nameMatch[0].length))
      .replace(/;+\s*$/u, '')
      .trim();

    // Pure metadata introspection PRAGMAs (table_info, table_xinfo, index_list, index_info, foreign_key_list)
    if (METADATA_INTROSPECTION_PRAGMAS.has(pragmaName)) {
      if (tail.includes('=')) {
        return {
          kind: 'forbidden_in_prepare',
          reason: `WRITE_PRAGMA_FORBIDDEN_IN_PREPARE: PRAGMA ${pragmaName}=... must use db.pragma()`,
        };
      }
      return { kind: 'readonly_pragma', pragmaName };
    }

    // Parameterless read-only PRAGMA (no '=' and no '(' arguments; explicitly reject side-effectful PRAGMA optimize)
    if (pragmaName === 'optimize' || pragmaName === 'wal_checkpoint' || pragmaName === 'incremental_vacuum' || pragmaName === 'shrink_memory') {
      return {
        kind: 'forbidden_in_prepare',
        reason: `SIDE_EFFECT_PRAGMA_FORBIDDEN_IN_PREPARE: PRAGMA ${pragmaName} must use db.pragma()`,
      };
    }
    if (tail.length === 0) {
      return { kind: 'readonly_pragma', pragmaName };
    }
    return {
      kind: 'forbidden_in_prepare',
      reason: `PARAMETERIZED_PRAGMA_FORBIDDEN_IN_PREPARE: PRAGMA ${pragmaName} with arguments must use db.pragma()`,
    };
  }

  if (PURE_QUERY_KEYWORDS.has(head.word)) {
    return { kind: 'readonly_query' };
  }

  if (wrappedInExplain) {
    return {
      kind: 'forbidden_in_prepare',
      reason: `EXPLAIN_NON_QUERY_FORBIDDEN: EXPLAIN wrapping '${head.word.toUpperCase()}' is forbidden in prepare()`,
    };
  }

  return { kind: 'dml_or_ddl' };
}

function classifyPragmaWrite(pragmaExpr: string): boolean {
  const cleaned = stripLeadingCommentsAndSpace(pragmaExpr)
    .replace(/^pragma\s+/iu, '')
    .replace(/;+\s*$/u, '')
    .trim();
  const nameMatch = cleaned.match(
    /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)/u,
  );
  if (!nameMatch) return true;
  const pragmaName = nameMatch[1]!.toLowerCase();
  const tail = cleaned.slice(nameMatch[0].length).trim();
  if (METADATA_INTROSPECTION_PRAGMAS.has(pragmaName) && !tail.includes('=')) {
    return false;
  }
  if (
    pragmaName === 'optimize' ||
    pragmaName === 'wal_checkpoint' ||
    pragmaName === 'incremental_vacuum' ||
    pragmaName === 'shrink_memory'
  ) {
    return true;
  }
  return tail.includes('=') || tail.includes('(');
}

// ---------------------------------------------------------------------------
// Layer 1: Project Lifecycle Lock (OS-kernel SQLite BEGIN EXCLUSIVE + ALS)
// ---------------------------------------------------------------------------

const inProcessLifecycleMutexes = new Map<string, Promise<void>>();
const heldLifecycleLocksAls = new AsyncLocalStorage<Set<string>>();

const OS_TRUSTED_MOUNT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

function assertNoSymlinkPathChain(targetPath: string, code: string): void {
  const abs = resolve(targetPath);
  const segments: string[] = [];
  let cur = abs;
  for (;;) {
    segments.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  segments.reverse();
  for (const seg of segments) {
    if (OS_TRUSTED_MOUNT_SYMLINKS.has(seg)) continue;
    try {
      const st = lstatSync(seg);
      if (st.isSymbolicLink()) {
        throw new TekonDomainError(
          code,
          `${code}: 拒绝包含符号链接的锁路径 '${seg}' (target='${abs}')。`,
          409,
          { path: seg, targetPath: abs },
        );
      }
    } catch (err) {
      if (err instanceof TekonDomainError) throw err;
      const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
      if (errCode === 'ENOENT') continue;
      throw new TekonDomainError(
        code,
        `${code}: 无法校验锁路径 '${seg}' (${err instanceof Error ? err.message : String(err)})。`,
        500,
        { path: seg },
      );
    }
  }
}

function ensureSafeLockDir(dirPath: string): void {
  // Verify EVERY ancestor & target segment for symlinks BEFORE creating or chmodding
  assertNoSymlinkPathChain(dirPath, 'LOCK_DIR_SYMLINK_FORBIDDEN');
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  assertNoSymlinkPathChain(dirPath, 'LOCK_DIR_SYMLINK_FORBIDDEN');
  const st = lstatSync(dirPath);
  if (!st.isDirectory()) {
    throw new TekonDomainError(
      'LOCK_DIR_NOT_DIRECTORY',
      `LOCK_DIR_NOT_DIRECTORY: 锁目录 '${dirPath}' 不是目录。`,
      409,
      { path: dirPath },
    );
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(dirPath, 0o700);
    } catch (err) {
      throw new TekonDomainError(
        'LOCK_DIR_PERMISSION_FAILED',
        `LOCK_DIR_PERMISSION_FAILED: 无法将锁目录 '${dirPath}' 权限设为 0700 (${err instanceof Error ? err.message : String(err)})。`,
        500,
        { path: dirPath },
      );
    }
  }
}

function assertPreOpenRegularFileIfExists(filePath: string, code: string): void {
  assertNoSymlinkPathChain(filePath, code);
  if (existsSync(filePath)) {
    const st = lstatSync(filePath);
    if (!st.isFile()) {
      throw new TekonDomainError(
        'LOCK_FILE_NOT_REGULAR',
        `LOCK_FILE_NOT_REGULAR: 文件 '${filePath}' 不是普通文件。`,
        409,
        { path: filePath },
      );
    }
  }
}

function ensurePrivateFile(filePath: string): void {
  assertPreOpenRegularFileIfExists(filePath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
  if (existsSync(filePath) && process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600);
    } catch (err) {
      throw new TekonDomainError(
        'LOCK_FILE_PERMISSION_FAILED',
        `LOCK_FILE_PERMISSION_FAILED: 无法将锁文件 '${filePath}' 权限设为 0600 (${err instanceof Error ? err.message : String(err)})。`,
        500,
        { path: filePath },
      );
    }
  }
}

function assertNotSymlink(targetPath: string, code: string): void {
  assertNoSymlinkPathChain(targetPath, code);
}

export async function withProjectLifecycleLock<T>(
  repoPath: string,
  fn: () => Promise<T>,
  options: { busyTimeoutMs?: number } = {},
): Promise<T> {
  const absRepo = resolve(repoPath);
  const canonicalRepo = existsSync(absRepo) ? realpathSync(absRepo) : absRepo;
  const held = heldLifecycleLocksAls.getStore();
  if (held?.has(canonicalRepo)) {
    throw new TekonDomainError(
      'LIFECYCLE_LOCK_REENTRANT',
      `LIFECYCLE_LOCK_REENTRANT: 检测到对 '${canonicalRepo}' 的层 1 生命周期锁重入，请调用对应的 *Locked 内部函数。`,
      500,
      { repoPath: canonicalRepo },
    );
  }

  const lockDir = join(canonicalRepo, '.tekon', 'locks');
  ensureSafeLockDir(lockDir);
  assertNotSymlink(lockDir, 'LIFECYCLE_LOCK_SYMLINK');
  const lockDbPath = join(lockDir, 'lifecycle.lock.sqlite');
  assertNotSymlink(lockDbPath, 'LIFECYCLE_LOCK_SYMLINK');

  const prev = inProcessLifecycleMutexes.get(canonicalRepo) ?? Promise.resolve();
  let releaseInProc!: () => void;
  const current = new Promise<void>((r) => {
    releaseInProc = r;
  });
  const chained = prev.then(() => current);
  inProcessLifecycleMutexes.set(canonicalRepo, chained);

  await prev;
  let lockDb: Database.Database | null = null;
  try {
    assertPreOpenRegularFileIfExists(lockDbPath, 'LIFECYCLE_LOCK_SYMLINK');
    lockDb = new Database(lockDbPath);
    ensurePrivateFile(lockDbPath);
    const busyMs = Math.max(500, Math.min(60_000, options.busyTimeoutMs ?? 30_000));
    lockDb.pragma(`busy_timeout = ${busyMs}`);
    lockDb.exec('BEGIN EXCLUSIVE');
    const nextHeld = new Set(held ?? []);
    nextHeld.add(canonicalRepo);
    try {
      return await heldLifecycleLocksAls.run(nextHeld, fn);
    } finally {
      try {
        lockDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
  } finally {
    if (lockDb) {
      try {
        lockDb.close();
      } catch {
        // ignore
      }
    }
    releaseInProc();
    if (inProcessLifecycleMutexes.get(canonicalRepo) === chained) {
      inProcessLifecycleMutexes.delete(canonicalRepo);
    }
  }
}

const heldOrchestratorAuthLocksAls = new AsyncLocalStorage<Set<string>>();
const inProcessOrchestratorAuthMutexes = new Map<string, Promise<void>>();
const syncHeldOrchestratorAuthLocks = new Set<string>();

function resolveOrchestratorAuthLockPath(
  userHome?: string,
  hubDbPath?: string,
): { lockDir: string; lockDbPath: string; key: string } | null {
  if (hubDbPath && (hubDbPath === ':memory:' || hubDbPath.startsWith('file::memory:'))) {
    return null;
  }
  let hubDir: string;
  if (hubDbPath && !userHome) {
    hubDir = dirname(resolve(hubDbPath));
  } else {
    const baseHome = resolve(userHome ?? process.env.TEKON_USER_HOME ?? homedir());
    const canonicalHome = existsSync(baseHome) ? realpathSync(baseHome) : baseHome;
    hubDir = join(canonicalHome, '.tekon', 'hub');
  }
  const canonicalHubDir = existsSync(hubDir) ? realpathSync(hubDir) : hubDir;
  const lockDir = join(canonicalHubDir, 'locks');
  ensureSafeLockDir(lockDir);
  assertNotSymlink(lockDir, 'ORCHESTRATOR_AUTH_LOCK_SYMLINK');
  const lockDbPath = join(lockDir, 'orchestrator-auth.lock.sqlite');
  assertNotSymlink(lockDbPath, 'ORCHESTRATOR_AUTH_LOCK_SYMLINK');
  return { lockDir, lockDbPath, key: lockDbPath };
}

/**
 * Layer 2 cross-process serialization lock shared by:
 * - `orchestrator.*` final auth-check + Project DB commit window
 * - `revokeHubPrincipal` (when revoking an `orchestrator` principal)
 * - `rebindHubProjectPath` / `removeHubProject`
 * Global lock ordering: Layer 1 (`withProjectLifecycleLock`) -> Layer 2 (`withOrchestratorAuthLock`) -> Layer 3 (`writeQueue` / Project TX).
 * Hub admin writes NEVER acquire Layer 1, guaranteeing deadlock freedom.
 */
export function withOrchestratorAuthLockSync<T>(
  userHome: string | undefined,
  fn: () => T,
  options: { busyTimeoutMs?: number; hubDbPath?: string } = {},
): T {
  const resolved = resolveOrchestratorAuthLockPath(userHome, options.hubDbPath);
  if (!resolved) {
    return fn();
  }
  const { lockDbPath, key } = resolved;
  const heldAsync = heldOrchestratorAuthLocksAls.getStore();
  if (heldAsync?.has(key) || syncHeldOrchestratorAuthLocks.has(key)) {
    throw new TekonDomainError(
      'ORCHESTRATOR_AUTH_LOCK_REENTRANT',
      `ORCHESTRATOR_AUTH_LOCK_REENTRANT: 检测到对 '${key}' 的层 2 同步主控鉴权锁重入。`,
      500,
    );
  }
  let lockDb: Database.Database | null = null;
  try {
    assertPreOpenRegularFileIfExists(lockDbPath, 'ORCHESTRATOR_AUTH_LOCK_SYMLINK');
    lockDb = new Database(lockDbPath);
    ensurePrivateFile(lockDbPath);
    const busyMs = Math.max(500, Math.min(60_000, options.busyTimeoutMs ?? 30_000));
    lockDb.pragma(`busy_timeout = ${busyMs}`);
    lockDb.exec('BEGIN EXCLUSIVE');
    syncHeldOrchestratorAuthLocks.add(key);
    try {
      return fn();
    } finally {
      syncHeldOrchestratorAuthLocks.delete(key);
      try {
        lockDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
  } finally {
    if (lockDb) {
      try {
        lockDb.close();
      } catch {
        // ignore
      }
    }
  }
}

export async function withOrchestratorAuthLock<T>(
  userHome: string | undefined,
  fn: () => Promise<T> | T,
  options: { busyTimeoutMs?: number; hubDbPath?: string } = {},
): Promise<T> {
  const resolved = resolveOrchestratorAuthLockPath(userHome, options.hubDbPath);
  if (!resolved) {
    return await fn();
  }
  const { lockDbPath, key } = resolved;
  const held = heldOrchestratorAuthLocksAls.getStore();
  if (held?.has(key)) {
    throw new TekonDomainError(
      'ORCHESTRATOR_AUTH_LOCK_REENTRANT',
      `ORCHESTRATOR_AUTH_LOCK_REENTRANT: 检测到对 '${key}' 的层 2 主控鉴权锁重入。`,
      500,
    );
  }
  const prev = inProcessOrchestratorAuthMutexes.get(key) ?? Promise.resolve();
  let releaseInProc!: () => void;
  const current = new Promise<void>((r) => {
    releaseInProc = r;
  });
  const chained = prev.then(() => current);
  inProcessOrchestratorAuthMutexes.set(key, chained);

  await prev;
  let lockDb: Database.Database | null = null;
  try {
    assertPreOpenRegularFileIfExists(lockDbPath, 'ORCHESTRATOR_AUTH_LOCK_SYMLINK');
    lockDb = new Database(lockDbPath);
    ensurePrivateFile(lockDbPath);
    const busyMs = Math.max(500, Math.min(60_000, options.busyTimeoutMs ?? 30_000));
    lockDb.pragma(`busy_timeout = ${busyMs}`);
    lockDb.exec('BEGIN EXCLUSIVE');
    const nextHeld = new Set(held ?? []);
    nextHeld.add(key);
    try {
      return await heldOrchestratorAuthLocksAls.run(nextHeld, fn);
    } finally {
      try {
        lockDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
  } finally {
    if (lockDb) {
      try {
        lockDb.close();
      } catch {
        // ignore
      }
    }
    releaseInProc();
    if (inProcessOrchestratorAuthMutexes.get(key) === chained) {
      inProcessOrchestratorAuthMutexes.delete(key);
    }
  }
}

export function isHoldingProjectLifecycleLock(repoPath: string): boolean {
  const absRepo = resolve(repoPath);
  const canonicalRepo = existsSync(absRepo) ? realpathSync(absRepo) : absRepo;
  return heldLifecycleLocksAls.getStore()?.has(canonicalRepo) ?? false;
}

// ---------------------------------------------------------------------------
// Layer 3a: Dual-file cross-process snapshot lock (<hash>.mutex.sqlite + <hash>.state.sqlite)
// ---------------------------------------------------------------------------

export type SnapshotWriteState = 'clean' | 'committing' | 'dirty_unrecovered';

export interface SnapshotLockDomainInfo {
  domainId: string;
  canonicalDbPath: string;
  lockDir: string;
  mutexPath: string;
  statePath: string;
  mirrorPath: string;
  /** True when domainId was explicitly loaded from an existing mirror/state binding */
  hasPersistedBinding?: boolean;
}

function isMemoryDbPath(filename: string): boolean {
  return filename === ':memory:' || filename.trim() === '' || filename.startsWith('file::memory:');
}

export function resolveSnapshotLockDomain(
  dbPath: string,
  explicitLockDir?: string,
  options?: { createLockDir?: boolean },
): SnapshotLockDomainInfo {
  const absDb = resolve(dbPath);
  const dbDir = dirname(absDb);
  const canonicalDbDir = existsSync(dbDir) ? realpathSync(dbDir) : dbDir;
  const canonicalDbPath = join(canonicalDbDir, absDb.slice(dbDir.length + 1));
  const defaultLockDir = join(canonicalDbDir, 'locks');
  const lockDir = explicitLockDir ? resolve(explicitLockDir) : defaultLockDir;

  const hash = createHash('sha256').update(canonicalDbPath).digest('hex').slice(0, 24);
  const perDbMirrorName = `${hash}.domain.json`;
  const defaultPerDbMirrorPath = join(defaultLockDir, perDbMirrorName);
  const defaultLegacyMirrorPath = join(defaultLockDir, 'snapshot-domain.json');
  const defaultStatePath = join(defaultLockDir, `${hash}.state.sqlite`);

  // Enforce unique lock domain per canonical DB path (reject split explicit lockDir even if default only has state DB!)
  if (explicitLockDir && resolve(explicitLockDir) !== defaultLockDir) {
    for (const defMirror of [defaultPerDbMirrorPath, defaultLegacyMirrorPath]) {
      if (!existsSync(defMirror)) continue;
      const defParsed = JSON.parse(readFileSync(defMirror, 'utf8')) as {
        lockDir?: unknown;
        canonicalDbPath?: unknown;
      };
      if (
        defParsed.canonicalDbPath === canonicalDbPath &&
        typeof defParsed.lockDir === 'string' &&
        resolve(defParsed.lockDir) !== lockDir
      ) {
        throw new TekonDomainError(
          'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
          `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 数据库 '${canonicalDbPath}' 已绑定锁目录 '${defParsed.lockDir}'，拒绝使用不同锁目录 '${lockDir}'。`,
          409,
        );
      }
    }
    if (existsSync(defaultStatePath)) {
      throw new TekonDomainError(
        'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
        `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 数据库 '${canonicalDbPath}' 已在默认锁目录 '${defaultLockDir}' 建立状态库，拒绝切换至 '${lockDir}'。`,
        409,
      );
    }
  }

  if (options?.createLockDir !== false) {
    ensureSafeLockDir(lockDir);
  }
  assertNotSymlink(lockDir, 'SNAPSHOT_LOCK_SYMLINK');

  const mutexPath = join(lockDir, `${hash}.mutex.sqlite`);
  const statePath = join(lockDir, `${hash}.state.sqlite`);
  const mirrorPath = join(lockDir, perDbMirrorName);
  const legacyMirrorPath = join(lockDir, 'snapshot-domain.json');
  assertNotSymlink(mutexPath, 'SNAPSHOT_LOCK_SYMLINK');
  assertNotSymlink(statePath, 'SNAPSHOT_LOCK_SYMLINK');
  assertNotSymlink(mirrorPath, 'SNAPSHOT_LOCK_SYMLINK');

  let domainId: string | null = null;
  let hasPersistedBinding = false;
  for (const candidateMirror of [mirrorPath, legacyMirrorPath]) {
    if (!existsSync(candidateMirror)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidateMirror, 'utf8')) as {
        domainId?: unknown;
        canonicalDbPath?: unknown;
        lockDir?: unknown;
      };
      if (
        typeof parsed.domainId === 'string' &&
        parsed.domainId.length > 0 &&
        parsed.canonicalDbPath === canonicalDbPath
      ) {
        if (typeof parsed.lockDir === 'string' && resolve(parsed.lockDir) !== lockDir) {
          throw new TekonDomainError(
            'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
            `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 镜像绑定锁目录 '${parsed.lockDir}' 与 '${lockDir}' 不一致。`,
            409,
          );
        }
        domainId = parsed.domainId;
        hasPersistedBinding = true;
        break;
      }
    } catch (err) {
      if (err instanceof TekonDomainError) throw err;
    }
  }
  if (!domainId && existsSync(statePath)) {
    assertPreOpenRegularFileIfExists(statePath, 'SNAPSHOT_LOCK_SYMLINK');
    const probeDb = new Database(statePath, { readonly: true, fileMustExist: true });
    try {
      const metaRow = probeDb
        .prepare('select domain_id from lock_domain_meta where id = 1')
        .get() as { domain_id?: string } | undefined;
      if (metaRow?.domain_id) {
        domainId = metaRow.domain_id;
        hasPersistedBinding = true;
      }
    } finally {
      probeDb.close();
    }
  }
  // Generate an immutable UUID-based domainId when creating a brand-new lock domain (preserved across relocation!)
  const effectiveDomainId = domainId ?? `snapdom_${randomUUID()}`;

  return {
    domainId: effectiveDomainId,
    canonicalDbPath,
    lockDir,
    mutexPath,
    statePath,
    mirrorPath,
    hasPersistedBinding,
  };
}

function initSnapshotStateDb(stateDb: Database.Database, domain: SnapshotLockDomainInfo): void {
  stateDb.pragma('busy_timeout = 10000');
  stateDb.pragma('journal_mode = WAL');
  stateDb.pragma('synchronous = NORMAL');
  stateDb.exec(`
    create table if not exists lock_domain_meta (
      id integer primary key check (id = 1),
      domain_id text not null,
      canonical_db_path text not null,
      workspace_db_id text,
      created_at text not null
    );
    create table if not exists lock_domain_relocation (
      id integer primary key check (id = 1),
      new_domain_id text not null,
      new_canonical_db_path text not null,
      workspace_db_id text,
      status text not null default 'completed',
      relocated_at text not null
    );
    create table if not exists snapshot_write_state (
      id integer primary key check (id = 1),
      state text not null check (state in ('clean', 'committing', 'dirty_unrecovered')),
      updated_at text not null
    );
  `);
  const metaCols = stateDb.pragma('table_info(lock_domain_meta)') as Array<{ name: string }>;
  if (!metaCols.some((c) => c.name === 'workspace_db_id')) {
    stateDb.exec(`alter table lock_domain_meta add column workspace_db_id text`);
  }
  const relocCols = stateDb.pragma('table_info(lock_domain_relocation)') as Array<{ name: string }>;
  if (!relocCols.some((c) => c.name === 'status')) {
    stateDb.exec(`alter table lock_domain_relocation add column status text not null default 'completed'`);
  }
  if (!relocCols.some((c) => c.name === 'workspace_db_id')) {
    stateDb.exec(`alter table lock_domain_relocation add column workspace_db_id text`);
  }
  const now = new Date().toISOString();
  const existingMeta = stateDb
    .prepare('select domain_id, canonical_db_path from lock_domain_meta where id = 1')
    .get() as { domain_id: string; canonical_db_path: string } | undefined;
  if (existingMeta) {
    if (existingMeta.canonical_db_path !== domain.canonicalDbPath) {
      throw new TekonDomainError(
        'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
        `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 状态库绑定的路径 '${existingMeta.canonical_db_path}' 与 '${domain.canonicalDbPath}' 不一致。`,
        409,
      );
    }
    if (domain.hasPersistedBinding && existingMeta.domain_id !== domain.domainId) {
      throw new TekonDomainError(
        'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
        `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 状态库绑定的 domainId '${existingMeta.domain_id}' 与镜像 '${domain.domainId}' 不一致。`,
        409,
      );
    }
    domain.domainId = existingMeta.domain_id;
    domain.hasPersistedBinding = true;
  } else {
    stateDb
      .prepare(
        `insert into lock_domain_meta (id, domain_id, canonical_db_path, created_at)
         values (1, ?, ?, ?)`,
      )
      .run(domain.domainId, domain.canonicalDbPath, now);
    domain.hasPersistedBinding = true;
  }
  stateDb
    .prepare(
      `insert or ignore into snapshot_write_state (id, state, updated_at)
       values (1, 'clean', ?)`,
    )
    .run(now);
}

function writeSnapshotDomainMirror(domain: SnapshotLockDomainInfo): void {
  assertPreOpenRegularFileIfExists(domain.mirrorPath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
  const payload =
    JSON.stringify(
      {
        domainId: domain.domainId,
        canonicalDbPath: domain.canonicalDbPath,
        lockDir: domain.lockDir,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n';
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let fd: number | null = null;
  try {
    // Open WITHOUT O_TRUNC first; verify fstat is regular file BEFORE truncating or writing!
    fd = openSync(
      domain.mirrorPath,
      fsConstants.O_CREAT | fsConstants.O_WRONLY | noFollowFlag,
      0o600,
    );
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new TekonDomainError(
        'LOCK_FILE_NOT_REGULAR',
        `LOCK_FILE_NOT_REGULAR: 锁域镜像 '${domain.mirrorPath}' 不是普通文件。`,
        409,
      );
    }
    ftruncateSync(fd, 0);
    writeFileSync(fd, payload, 'utf8');
  } finally {
    if (fd !== null) closeSync(fd);
  }
  ensurePrivateFile(domain.mirrorPath);
}

export function withDbSnapshotLock<T>(
  dbPath: string,
  fn: (ctx: {
    domain: SnapshotLockDomainInfo;
    getState: () => SnapshotWriteState;
    setState: (state: SnapshotWriteState) => void;
    getRelocation: () => {
      newDomainId: string;
      newCanonicalDbPath: string;
      status: string;
      workspaceDbId: string | null;
    } | null;
  }) => T,
  options: { busyTimeoutMs?: number; snapshotLockDir?: string } = {},
): T {
  const domain = resolveSnapshotLockDomain(dbPath, options.snapshotLockDir);
  assertPreOpenRegularFileIfExists(domain.mutexPath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
  assertPreOpenRegularFileIfExists(domain.statePath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
  const mutexDb = new Database(domain.mutexPath);
  ensurePrivateFile(domain.mutexPath);
  const stateDb = new Database(domain.statePath);
  ensurePrivateFile(domain.statePath);
  try {
    const busyMs = Math.max(500, Math.min(30_000, options.busyTimeoutMs ?? 15_000));
    mutexDb.pragma(`busy_timeout = ${busyMs}`);
    mutexDb.exec('BEGIN EXCLUSIVE');
    try {
      initSnapshotStateDb(stateDb, domain);
      const getState = (): SnapshotWriteState => {
        const row = stateDb
          .prepare('select state from snapshot_write_state where id = 1')
          .get() as { state: SnapshotWriteState } | undefined;
        return row?.state ?? 'clean';
      };
      const setState = (next: SnapshotWriteState): void => {
        stateDb
          .prepare(
            'update snapshot_write_state set state = ?, updated_at = ? where id = 1',
          )
          .run(next, new Date().toISOString());
      };
      const getRelocation = (): {
        newDomainId: string;
        newCanonicalDbPath: string;
        status: string;
        workspaceDbId: string | null;
      } | null => {
        const row = stateDb
          .prepare(
            'select new_domain_id, new_canonical_db_path, status, workspace_db_id from lock_domain_relocation where id = 1',
          )
          .get() as
          | {
              new_domain_id: string;
              new_canonical_db_path: string;
              status?: string;
              workspace_db_id?: string | null;
            }
          | undefined;
        return row
          ? {
              newDomainId: row.new_domain_id,
              newCanonicalDbPath: row.new_canonical_db_path,
              status: row.status ?? 'completed',
              workspaceDbId: row.workspace_db_id ?? null,
            }
          : null;
      };
      return fn({ domain, getState, setState, getRelocation });
    } finally {
      try {
        mutexDb.exec('ROLLBACK');
      } catch {
        // never commit mutexDb; always rollback
      }
    }
  } finally {
    try {
      stateDb.close();
    } catch {
      // ignore
    }
    try {
      mutexDb.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Ensures snapshot write state is clean BEFORE opening a long-lived writable SQLite connection.
 * If a prior writer crashed mid-commit (`committing` or `dirty_unrecovered`), runs a clean WAL
 * recovery open + `PRAGMA wal_checkpoint(TRUNCATE)` + `PRAGMA integrity_check` while holding
 * the Layer 3a mutex, then resets state back to `clean`.
 */
export function ensureSnapshotWriteStateCleanBeforeOpen(
  dbPath: string,
  options: { snapshotLockDir?: string } = {},
): SnapshotLockDomainInfo {
  const domain = resolveSnapshotLockDomain(dbPath, options.snapshotLockDir);
  return withDbSnapshotLock(
    dbPath,
    ({ domain: lockedDomain, getState, setState, getRelocation }) => {
      const reloc = getRelocation();
      if (reloc && reloc.newCanonicalDbPath !== lockedDomain.canonicalDbPath) {
        throw new TekonDomainError(
          'SNAPSHOT_LOCK_DOMAIN_RELOCATED',
          `SNAPSHOT_LOCK_DOMAIN_RELOCATED: 数据库锁域已迁移至 '${reloc.newCanonicalDbPath}'。`,
          409,
          { relocation: reloc },
        );
      }
      const state = getState();
      if (state !== 'clean') {
        if (!existsSync(lockedDomain.canonicalDbPath)) {
          setState('dirty_unrecovered');
          throw new TekonDomainError(
            'SNAPSHOT_RECOVERY_DB_MISSING',
            `SNAPSHOT_RECOVERY_DB_MISSING: 数据库 '${lockedDomain.canonicalDbPath}' 处于未恢复状态 (${state}) 且文件不存在，拒绝清除脏状态。`,
            409,
          );
        }
        assertPreOpenRegularFileIfExists(lockedDomain.canonicalDbPath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
        const recoveryDb = new Database(lockedDomain.canonicalDbPath);
        try {
          recoveryDb.pragma('busy_timeout = 10000');
          // Acquire exclusive SQLite ownership BEFORE checkpointing WAL or clearing dirty state! (A4-MF-25)
          recoveryDb.pragma('locking_mode = EXCLUSIVE');
          recoveryDb.exec('BEGIN EXCLUSIVE');
          recoveryDb.exec('ROLLBACK');
          const ckptRows = recoveryDb.pragma('wal_checkpoint(TRUNCATE)') as Array<{
            busy?: number;
            log?: number;
            checkpointed?: number;
          }>;
          const ckptBusy = ckptRows.some((r) => Number(r.busy ?? 0) !== 0);
          if (ckptBusy) {
            setState('dirty_unrecovered');
            throw new TekonDomainError(
              'SNAPSHOT_RECOVERY_CHECKPOINT_BUSY',
              `SNAPSHOT_RECOVERY_CHECKPOINT_BUSY: 数据库 '${lockedDomain.canonicalDbPath}' WAL 截断检查点被其他连接占用，拒绝清除脏状态。`,
              409,
            );
          }
          const checkRows = recoveryDb.pragma('integrity_check') as Array<Record<string, unknown>>;
          const failed = checkRows.some((r) => String(r.integrity_check ?? '') !== 'ok');
          if (failed) {
            setState('dirty_unrecovered');
            throw new TekonDomainError(
              'SNAPSHOT_RECOVERY_INTEGRITY_FAILED',
              `SNAPSHOT_RECOVERY_INTEGRITY_FAILED: 数据库 '${lockedDomain.canonicalDbPath}' 崩溃恢复完整性校验失败。`,
              500,
            );
          }
        } finally {
          recoveryDb.close();
        }
        setState('clean');
      }
      writeSnapshotDomainMirror(lockedDomain);
      return lockedDomain;
    },
    options,
  );
}

export function relocateDbSnapshotLockDomain(
  oldDbPath: string,
  newDbPath: string,
): { oldDomainId: string; newDomainId: string; newCanonicalDbPath: string } {
  const oldDomainPreview = resolveSnapshotLockDomain(oldDbPath, undefined, { createLockDir: false });
  const newDomainPreview = resolveSnapshotLockDomain(newDbPath, undefined, { createLockDir: false });
  const oldHadPersistedBinding = oldDomainPreview.hasPersistedBinding === true;
  if (oldDomainPreview.canonicalDbPath === newDomainPreview.canonicalDbPath) {
    throw new TekonDomainError(
      'LOCK_DOMAIN_SELF_RELOCATION',
      `LOCK_DOMAIN_SELF_RELOCATION: 源路径与目标路径解析到同一规范路径 '${oldDomainPreview.canonicalDbPath}'，拒绝自迁移。`,
      400,
    );
  }
  if (existsSync(oldDomainPreview.canonicalDbPath)) {
    throw new TekonDomainError(
      'LOCK_DOMAIN_OLD_DB_STILL_EXISTS',
      `LOCK_DOMAIN_OLD_DB_STILL_EXISTS: 源数据库文件 '${oldDomainPreview.canonicalDbPath}' 仍存在于旧路径，请先完成物理迁移后再迁移锁域。`,
      409,
    );
  }
  if (!existsSync(newDomainPreview.canonicalDbPath)) {
    throw new TekonDomainError(
      'LOCK_DOMAIN_NEW_DB_NOT_FOUND',
      `LOCK_DOMAIN_NEW_DB_NOT_FOUND: 目标数据库文件 '${newDomainPreview.canonicalDbPath}' 不存在。`,
      404,
    );
  }

  const now = new Date().toISOString();
  // Lock in canonical lexicographical path order to eliminate A->B / B->A deadlock
  const firstIsOld = oldDomainPreview.canonicalDbPath < newDomainPreview.canonicalDbPath;
  const firstPath = firstIsOld ? oldDbPath : newDbPath;
  const secondPath = firstIsOld ? newDbPath : oldDbPath;

  return withDbSnapshotLock(firstPath, (firstCtx) =>
    withDbSnapshotLock(secondPath, (secondCtx) => {
      const oldCtx = firstIsOld ? firstCtx : secondCtx;
      const newCtx = firstIsOld ? secondCtx : firstCtx;
      const oldDomain = oldCtx.domain;
      const newDomain = newCtx.domain;

      // Step 1: Validate ALL preconditions BEFORE mutating either lock domain (closes A-MF-27 / C-MF-19!)
      if (existsSync(oldDomain.canonicalDbPath)) {
        throw new TekonDomainError(
          'LOCK_DOMAIN_OLD_DB_STILL_EXISTS',
          `LOCK_DOMAIN_OLD_DB_STILL_EXISTS: 源数据库文件 '${oldDomain.canonicalDbPath}' 仍存在于旧路径。`,
          409,
        );
      }
      if (!existsSync(newDomain.canonicalDbPath)) {
        throw new TekonDomainError(
          'LOCK_DOMAIN_NEW_DB_NOT_FOUND',
          `LOCK_DOMAIN_NEW_DB_NOT_FOUND: 目标数据库文件 '${newDomain.canonicalDbPath}' 不存在。`,
          404,
        );
      }
      if (oldCtx.getState() !== 'clean') {
        throw new TekonDomainError(
          'SNAPSHOT_SOURCE_DIRTY',
          `SNAPSHOT_SOURCE_DIRTY: 源锁域 '${oldDomain.canonicalDbPath}' 处于未恢复状态，拒绝迁移。`,
          409,
        );
      }
      if (newCtx.getState() !== 'clean') {
        throw new TekonDomainError(
          'SNAPSHOT_SOURCE_DIRTY',
          `SNAPSHOT_SOURCE_DIRTY: 目标锁域 '${newDomain.canonicalDbPath}' 处于未恢复状态，拒绝迁移。`,
          409,
        );
      }
      if (newCtx.getRelocation() !== null) {
        throw new TekonDomainError(
          'LOCK_DOMAIN_RELOCATION_IMMUTABLE',
          `LOCK_DOMAIN_RELOCATION_IMMUTABLE: 目标锁域 '${newDomain.canonicalDbPath}' 本身已存在不可逆迁移记录。`,
          409,
        );
      }

      const existingReloc = oldCtx.getRelocation();
      if (existingReloc && existingReloc.newCanonicalDbPath !== newDomain.canonicalDbPath) {
        throw new TekonDomainError(
          'LOCK_DOMAIN_RELOCATION_IMMUTABLE',
          `LOCK_DOMAIN_RELOCATION_IMMUTABLE: 锁域 '${oldDomain.domainId}' 已不可逆迁移至 '${existingReloc.newCanonicalDbPath}'，禁止改写目标。`,
          409,
        );
      }

      // ALWAYS probe target DB identity (including on completed replay!) and NEVER swallow probe errors
      let preservedDomainId = oldDomain.domainId;
      let targetWorkspaceDbId: string | null = null;
      assertPreOpenRegularFileIfExists(newDomain.canonicalDbPath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
      let probeNewDb: Database.Database | null = null;
      try {
        probeNewDb = new Database(newDomain.canonicalDbPath, { readonly: true, fileMustExist: true });
        const hasMeta = probeNewDb
          .prepare("select 1 from sqlite_master where type = 'table' and name = 'project_instance_meta'")
          .get();
        const hasHubMeta = probeNewDb
          .prepare("select 1 from sqlite_master where type = 'table' and name = 'hub_meta'")
          .get();
        if (!hasMeta && !hasHubMeta) {
          throw new TekonDomainError(
            'LOCK_DOMAIN_TARGET_META_INVALID',
            `LOCK_DOMAIN_TARGET_META_INVALID: 目标库 '${newDomain.canonicalDbPath}' 既不包含 project_instance_meta 也不包含 hub_meta，拒绝迁移锁域。`,
            409,
          );
        }
        if (hasMeta) {
          const meta = probeNewDb
            .prepare('select snapshot_lock_domain_id, workspace_db_id from project_instance_meta where id = 1')
            .get() as { snapshot_lock_domain_id?: string | null; workspace_db_id?: string | null } | undefined;
          if (!meta || !meta.workspace_db_id || typeof meta.workspace_db_id !== 'string') {
            throw new TekonDomainError(
              'LOCK_DOMAIN_TARGET_META_INVALID',
              `LOCK_DOMAIN_TARGET_META_INVALID: 目标项目库 '${newDomain.canonicalDbPath}' 缺少有效 workspace_db_id。`,
              409,
            );
          }
          targetWorkspaceDbId = meta.workspace_db_id;
          if (meta.snapshot_lock_domain_id) {
            if (
              oldHadPersistedBinding &&
              meta.snapshot_lock_domain_id !== oldDomain.domainId
            ) {
              throw new TekonDomainError(
                'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
                `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 目标库绑定的锁域 ID (${meta.snapshot_lock_domain_id}) 与源锁域 (${oldDomain.domainId}) 不一致。`,
                409,
              );
            }
            preservedDomainId = meta.snapshot_lock_domain_id;
          }
        } else if (hasHubMeta) {
          const hmeta = probeNewDb
            .prepare('select snapshot_lock_domain_id from hub_meta where id = 1')
            .get() as { snapshot_lock_domain_id?: string | null } | undefined;
          if (!hmeta?.snapshot_lock_domain_id) {
            throw new TekonDomainError(
              'LOCK_DOMAIN_TARGET_META_INVALID',
              `LOCK_DOMAIN_TARGET_META_INVALID: 目标 Hub 库 '${newDomain.canonicalDbPath}' 缺少有效 snapshot_lock_domain_id。`,
              409,
            );
          }
          if (
            oldHadPersistedBinding &&
            hmeta.snapshot_lock_domain_id !== oldDomain.domainId
          ) {
            throw new TekonDomainError(
              'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
              `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 目标 Hub 库绑定的锁域 ID (${hmeta.snapshot_lock_domain_id}) 与源锁域 (${oldDomain.domainId}) 不一致。`,
              409,
            );
          }
          preservedDomainId = hmeta.snapshot_lock_domain_id;
        }
      } catch (err) {
        if (err instanceof TekonDomainError) throw err;
        throw new TekonDomainError(
          'LOCK_DOMAIN_TARGET_DB_UNREADABLE',
          `LOCK_DOMAIN_TARGET_DB_UNREADABLE: 无法核验目标数据库 '${newDomain.canonicalDbPath}' 身份 (${err instanceof Error ? err.message : String(err)})。`,
          409,
        );
      } finally {
        if (probeNewDb) {
          try {
            probeNewDb.close();
          } catch {
            // ignore
          }
        }
      }

      // Check existing old/new state DB workspace_db_id continuity
      const readStateMetaWsId = (statePath: string): string | null => {
        const sdb = new Database(statePath, { readonly: true, fileMustExist: true });
        try {
          const r = sdb
            .prepare('select workspace_db_id from lock_domain_meta where id = 1')
            .get() as { workspace_db_id?: string | null } | undefined;
          return r?.workspace_db_id ?? null;
        } finally {
          sdb.close();
        }
      };
      const oldWsId = readStateMetaWsId(oldDomain.statePath);
      if (oldWsId && targetWorkspaceDbId && oldWsId !== targetWorkspaceDbId) {
        throw new TekonDomainError(
          'LOCK_DOMAIN_WORKSPACE_MISMATCH',
          `LOCK_DOMAIN_WORKSPACE_MISMATCH: 源锁域绑定工作区 '${oldWsId}' 与目标库 '${targetWorkspaceDbId}' 不一致。`,
          409,
        );
      }
      if (existingReloc?.workspaceDbId && targetWorkspaceDbId && existingReloc.workspaceDbId !== targetWorkspaceDbId) {
        throw new TekonDomainError(
          'LOCK_DOMAIN_WORKSPACE_MISMATCH',
          `LOCK_DOMAIN_WORKSPACE_MISMATCH: 既有迁移记录工作区 '${existingReloc.workspaceDbId}' 与目标库 '${targetWorkspaceDbId}' 不一致。`,
          409,
        );
      }
      if (existingReloc?.status === 'completed') {
        if (existingReloc.newDomainId !== preservedDomainId || newDomain.domainId !== existingReloc.newDomainId) {
          throw new TekonDomainError(
            'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
            `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 重放迁移检测到目标锁域 ID (${newDomain.domainId}) 与已完成记录 (${existingReloc.newDomainId}) 不一致。`,
            409,
          );
        }
        return {
          oldDomainId: existingReloc.newDomainId,
          newDomainId: existingReloc.newDomainId,
          newCanonicalDbPath: newDomain.canonicalDbPath,
        };
      }

      // Step 2: Persist in_progress tombstone on old domain, bind preservedDomainId + workspace_db_id on new domain, then commit completed!
      const oldStateDb = new Database(oldDomain.statePath);
      try {
        initSnapshotStateDb(oldStateDb, oldDomain);
        if (!oldHadPersistedBinding && preservedDomainId !== oldDomain.domainId) {
          oldStateDb
            .prepare('update lock_domain_meta set domain_id = ? where id = 1')
            .run(preservedDomainId);
          oldDomain.domainId = preservedDomainId;
          oldDomain.hasPersistedBinding = true;
        }
        if (!existingReloc) {
          oldStateDb
            .prepare(
              `insert into lock_domain_relocation (id, new_domain_id, new_canonical_db_path, workspace_db_id, status, relocated_at)
               values (1, ?, ?, ?, 'in_progress', ?)`,
            )
            .run(preservedDomainId, newDomain.canonicalDbPath, targetWorkspaceDbId, now);
        }
        if (targetWorkspaceDbId) {
          oldStateDb
            .prepare('update lock_domain_meta set workspace_db_id = coalesce(workspace_db_id, ?) where id = 1')
            .run(targetWorkspaceDbId);
        }
      } finally {
        oldStateDb.close();
      }
      writeSnapshotDomainMirror(oldDomain);

      const newStateDb = new Database(newDomain.statePath);
      try {
        initSnapshotStateDb(newStateDb, newDomain);
        newStateDb
          .prepare('update lock_domain_meta set domain_id = ?, canonical_db_path = ?, workspace_db_id = coalesce(?, workspace_db_id) where id = 1')
          .run(preservedDomainId, newDomain.canonicalDbPath, targetWorkspaceDbId);
        newDomain.domainId = preservedDomainId;
        newDomain.hasPersistedBinding = true;
      } finally {
        newStateDb.close();
      }
      writeSnapshotDomainMirror(newDomain);

      const oldStateDbFinish = new Database(oldDomain.statePath);
      try {
        oldStateDbFinish
          .prepare(`update lock_domain_relocation set status = 'completed', workspace_db_id = coalesce(?, workspace_db_id), relocated_at = ? where id = 1`)
          .run(targetWorkspaceDbId, now);
      } finally {
        oldStateDbFinish.close();
      }

      return {
        oldDomainId: preservedDomainId,
        newDomainId: preservedDomainId,
        newCanonicalDbPath: newDomain.canonicalDbPath,
      };
    }),
  );
}

/**
 * Captures a consistent private point-in-time SQLite snapshot under Layer 3a mutex
 * (NEVER touching Layer 1/2 locks so deadlock is impossible), executes `fn(snapshotDbPath)`,
 * and cleans up the temporary directory afterwards.
 */
export async function withConsistentSqlitePrivateSnapshot<T>(
  dbPath: string,
  fn: (snapshotDbPath: string) => Promise<T> | T,
  options: { snapshotLockDir?: string } = {},
): Promise<T> {
  const tempDir = mkdtempSync(join(tmpdir(), 'tekon-snap-'));
  const snapshotDbPath = join(tempDir, 'snapshot.sqlite');
  try {
    withDbSnapshotLock(
      dbPath,
      ({ domain, getState, getRelocation }) => {
        const reloc = getRelocation();
        if (reloc && reloc.newCanonicalDbPath !== domain.canonicalDbPath) {
          throw new TekonDomainError(
            'SNAPSHOT_LOCK_DOMAIN_RELOCATED',
            `SNAPSHOT_LOCK_DOMAIN_RELOCATED: 数据库锁域已迁移至 '${reloc.newCanonicalDbPath}'，拒绝从旧域创建快照。`,
            409,
            { relocation: reloc },
          );
        }
        if (getState() !== 'clean') {
          throw new TekonDomainError(
            'SNAPSHOT_SOURCE_DIRTY',
            `SNAPSHOT_SOURCE_DIRTY: 数据库 '${domain.canonicalDbPath}' 处于未恢复写状态，拒绝创建只读快照。`,
            409,
          );
        }
        if (!existsSync(domain.canonicalDbPath)) {
          throw new TekonDomainError(
            'SNAPSHOT_SOURCE_MISSING',
            `SNAPSHOT_SOURCE_MISSING: 数据库文件不存在 '${domain.canonicalDbPath}'。`,
            404,
          );
        }
        // Verify source DB's persisted snapshot_lock_domain_id matches this lock domain BEFORE snapshotting! (A5-MF-19)
        assertPreOpenRegularFileIfExists(domain.canonicalDbPath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
        const snapProbe = new Database(domain.canonicalDbPath, { readonly: true, fileMustExist: true });
        try {
          const hasPm = snapProbe
            .prepare("select 1 from sqlite_master where type = 'table' and name = 'project_instance_meta'")
            .get();
          if (hasPm) {
            const pm = snapProbe
              .prepare('select snapshot_lock_domain_id from project_instance_meta where id = 1')
              .get() as { snapshot_lock_domain_id?: string | null } | undefined;
            if (pm?.snapshot_lock_domain_id && pm.snapshot_lock_domain_id !== domain.domainId) {
              throw new TekonDomainError(
                'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
                `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 数据库绑定的锁域 (${pm.snapshot_lock_domain_id}) 与快照锁域 (${domain.domainId}) 不一致。`,
                409,
              );
            }
          } else {
            const hasHm = snapProbe
              .prepare("select 1 from sqlite_master where type = 'table' and name = 'hub_meta'")
              .get();
            if (hasHm) {
              const hm = snapProbe
                .prepare('select snapshot_lock_domain_id from hub_meta where id = 1')
                .get() as { snapshot_lock_domain_id?: string | null } | undefined;
              if (hm?.snapshot_lock_domain_id && hm.snapshot_lock_domain_id !== domain.domainId) {
                throw new TekonDomainError(
                  'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
                  `SNAPSHOT_LOCK_DOMAIN_MISMATCH: Hub 数据库绑定的锁域 (${hm.snapshot_lock_domain_id}) 与快照锁域 (${domain.domainId}) 不一致。`,
                  409,
                );
              }
            }
          }
        } finally {
          snapProbe.close();
        }
        copyFileSync(domain.canonicalDbPath, snapshotDbPath);
        for (const suffix of ['-wal', '-shm']) {
          const src = `${domain.canonicalDbPath}${suffix}`;
          if (existsSync(src)) {
            copyFileSync(src, `${snapshotDbPath}${suffix}`);
          }
        }
      },
      options,
    );
    return await fn(snapshotDbPath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// openTekonDatabase — hardened connection wrapper
// ---------------------------------------------------------------------------

export function openTekonDatabase(
  filenameOrOptions: string | OpenTekonDatabaseOptions,
): TekonDatabase {
  const options: OpenTekonDatabaseOptions =
    typeof filenameOrOptions === 'string'
      ? { filename: filenameOrOptions }
      : filenameOrOptions;
  const filename = options.filename ?? ':memory:';
  const isMemory = isMemoryDbPath(filename);
  const isReadOnly = options.readonly === true;
  const role: TekonDatabaseRole = options.role ?? 'project';

  if (!isMemory && !isReadOnly && !options.fileMustExist) {
    mkdirSync(dirname(resolve(filename)), { recursive: true });
  }

  let domainInfo: SnapshotLockDomainInfo | null = null;
  if (!isMemory && !isReadOnly) {
    domainInfo = ensureSnapshotWriteStateCleanBeforeOpen(filename, {
      snapshotLockDir: options.snapshotLockDir,
    });
  }

  const sqliteOpts: Database.Options = {};
  if (options.fileMustExist) sqliteOpts.fileMustExist = true;
  if (isReadOnly) sqliteOpts.readonly = true;

  const rawDb = new Database(filename, sqliteOpts);
  const db = rawDb as TekonDatabase;

  let logicalClosed = false;
  let sqliteClosed = false;
  let txDepth = 0;
  let outerTxAborted = false;
  let commitAttempted = false;
  let savepointSeq = 0;
  let inSnapshotWriteShell = false;
  let asyncTxPoisoned = false;

  // Cached per-connection snapshot lock handles so high-frequency writes reuse open mutex/state
  // SQLite handles instead of re-opening, re-migrating, and closing 2 DB files on every statement!
  let cachedMutexDb: Database.Database | null = null;
  let cachedStateDb: Database.Database | null = null;
  let cachedGetStateStmt: Database.Statement | null = null;
  let cachedSetStateStmt: Database.Statement | null = null;
  let cachedGetRelocStmt: Database.Statement | null = null;

  const closeCachedSnapshotLockHandles = (): void => {
    cachedGetStateStmt = null;
    cachedSetStateStmt = null;
    cachedGetRelocStmt = null;
    if (cachedStateDb) {
      try {
        cachedStateDb.close();
      } catch {
        // ignore
      }
      cachedStateDb = null;
    }
    if (cachedMutexDb) {
      try {
        cachedMutexDb.close();
      } catch {
        // ignore
      }
      cachedMutexDb = null;
    }
  };

  const ensureCachedSnapshotLockHandles = (domain: SnapshotLockDomainInfo): {
    mutexDb: Database.Database;
    getState: () => SnapshotWriteState;
    setState: (next: SnapshotWriteState) => void;
    getRelocation: () => {
      newDomainId: string;
      newCanonicalDbPath: string;
      status: string;
      workspaceDbId: string | null;
    } | null;
  } => {
    if (!cachedMutexDb || !cachedStateDb) {
      assertPreOpenRegularFileIfExists(domain.mutexPath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
      assertPreOpenRegularFileIfExists(domain.statePath, 'LOCK_FILE_SYMLINK_FORBIDDEN');
      const mDb = new Database(domain.mutexPath);
      ensurePrivateFile(domain.mutexPath);
      mDb.pragma('busy_timeout = 15000');
      const sDb = new Database(domain.statePath);
      ensurePrivateFile(domain.statePath);
      mDb.exec('BEGIN EXCLUSIVE');
      try {
        initSnapshotStateDb(sDb, domain);
      } finally {
        try {
          mDb.exec('COMMIT');
        } catch {
          try {
            mDb.exec('ROLLBACK');
          } catch {
            // ignore
          }
        }
      }
      cachedMutexDb = mDb;
      cachedStateDb = sDb;
      cachedGetStateStmt = sDb.prepare('select state from snapshot_write_state where id = 1');
      cachedSetStateStmt = sDb.prepare(
        'update snapshot_write_state set state = ?, updated_at = ? where id = 1',
      );
      cachedGetRelocStmt = sDb.prepare(
        'select new_domain_id, new_canonical_db_path, status, workspace_db_id from lock_domain_relocation where id = 1',
      );
    }
    return {
      mutexDb: cachedMutexDb,
      getState: (): SnapshotWriteState => {
        const row = cachedGetStateStmt!.get() as { state: SnapshotWriteState } | undefined;
        return row?.state ?? 'clean';
      },
      setState: (next: SnapshotWriteState): void => {
        cachedSetStateStmt!.run(next, new Date().toISOString());
      },
      getRelocation: () => {
        const row = cachedGetRelocStmt!.get() as
          | {
              new_domain_id: string;
              new_canonical_db_path: string;
              status: string;
              workspace_db_id: string | null;
            }
          | undefined;
        return row
          ? {
              newDomainId: row.new_domain_id,
              newCanonicalDbPath: row.new_canonical_db_path,
              status: row.status,
              workspaceDbId: row.workspace_db_id ?? null,
            }
          : null;
      },
    };
  };

  const isThenableValue = (val: unknown): boolean =>
    val !== null &&
    (typeof val === 'object' || typeof val === 'function') &&
    typeof (val as { then?: unknown }).then === 'function';

  const assertOuterTxHealthy = (): void => {
    if (txDepth > 0 && (outerTxAborted || !rawDb.inTransaction)) {
      outerTxAborted = true;
      throw new TekonDomainError(
        'SQLITE_TX_ABORTED',
        'SQLITE_TX_ABORTED: SQLite 已自动回滚当前外层事务，禁止继续执行后续 SQL 语句。',
        500,
      );
    }
  };

  const trackPostStatementTxHealth = (): void => {
    if (txDepth > 0 && !rawDb.inTransaction) {
      outerTxAborted = true;
    }
  };

  const origPrepare = rawDb.prepare.bind(rawDb);
  const origExec = rawDb.exec.bind(rawDb);
  const origPragma = rawDb.pragma.bind(rawDb);
  const origClose = rawDb.close.bind(rawDb);

  // Enforce unique lock-domain binding against persisted DB metadata on every open (prevents split lock dirs! A4-MF-10)
  if (!isMemory && domainInfo) {
    try {
      const hasProjMeta = origPrepare(
        "select 1 from sqlite_master where type = 'table' and name = 'project_instance_meta'",
      ).get();
      if (hasProjMeta) {
        const pm = origPrepare(
          'select snapshot_lock_domain_id from project_instance_meta where id = 1',
        ).get() as { snapshot_lock_domain_id?: string | null } | undefined;
        if (pm?.snapshot_lock_domain_id && pm.snapshot_lock_domain_id !== domainInfo.domainId) {
          origClose();
          throw new TekonDomainError(
            'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
            `SNAPSHOT_LOCK_DOMAIN_MISMATCH: 数据库已绑定锁域 (${pm.snapshot_lock_domain_id})，与当前锁域 (${domainInfo.domainId}) 不一致，禁止分裂锁目录打开。`,
            409,
          );
        }
      } else {
        const hasHubMeta = origPrepare(
          "select 1 from sqlite_master where type = 'table' and name = 'hub_meta'",
        ).get();
        if (hasHubMeta) {
          const hm = origPrepare(
            'select snapshot_lock_domain_id from hub_meta where id = 1',
          ).get() as { snapshot_lock_domain_id?: string | null } | undefined;
          if (hm?.snapshot_lock_domain_id && hm.snapshot_lock_domain_id !== domainInfo.domainId) {
            origClose();
            throw new TekonDomainError(
              'SNAPSHOT_LOCK_DOMAIN_MISMATCH',
              `SNAPSHOT_LOCK_DOMAIN_MISMATCH: Hub 数据库已绑定锁域 (${hm.snapshot_lock_domain_id})，与当前锁域 (${domainInfo.domainId}) 不一致，禁止分裂锁目录打开。`,
              409,
            );
          }
        }
      }
    } catch (metaErr) {
      if (metaErr instanceof TekonDomainError) throw metaErr;
    }
  }

  // Configure connection pragmas via raw origPragma before installing guarded wrappers
  origPragma('busy_timeout = 5000');
  if (!isReadOnly) {
    origPragma('journal_mode = WAL');
    origPragma('foreign_keys = ON');
    origPragma('recursive_triggers = ON');
    const rtCheck = origPragma('recursive_triggers', { simple: true });
    if (rtCheck !== 1) {
      origClose();
      throw new TekonDomainError(
        'SQLITE_RECURSIVE_TRIGGERS_FAILED',
        `SQLITE_RECURSIVE_TRIGGERS_FAILED: 无法开启 PRAGMA recursive_triggers = ON (got ${String(rtCheck)})。`,
        500,
      );
    }
    // Register writer protocol scalar function ONLY on writable connections
    if (role === 'hub') {
      rawDb.function('tekon_hub_writer_protocol_version', () => HUB_WRITER_PROTOCOL_VERSION);
    } else {
      rawDb.function('tekon_project_writer_protocol_version', () => PROJECT_WRITER_PROTOCOL_VERSION);
    }
  } else {
    origPragma('foreign_keys = ON');
  }

  const runWithSnapshotWriteShell = <T>(fn: () => T): T => {
    if (logicalClosed || sqliteClosed) {
      throw new Error('Database is closed for writes (shutdown fence active)');
    }
    if (asyncTxPoisoned) {
      throw new TekonDomainError(
        'ASYNC_TRANSACTION_POISONED',
        'ASYNC_TRANSACTION_POISONED: 该连接此前因同步事务返回 Promise/thenable 被隔离，禁止继续写入以防异步微任务越界修改数据。',
        500,
      );
    }
    if (isReadOnly) {
      throw new TekonDomainError(
        'DATABASE_READONLY',
        'DATABASE_READONLY: 禁止在只读连接上执行写操作。',
        409,
      );
    }
    if (isMemory || !domainInfo || inSnapshotWriteShell) {
      return fn();
    }
    const handles = ensureCachedSnapshotLockHandles(domainInfo);
    handles.mutexDb.exec('BEGIN EXCLUSIVE');
    try {
      const reloc = handles.getRelocation();
      if (reloc && reloc.newCanonicalDbPath !== domainInfo.canonicalDbPath) {
        throw new TekonDomainError(
          'SNAPSHOT_LOCK_DOMAIN_RELOCATED',
          `SNAPSHOT_LOCK_DOMAIN_RELOCATED: 数据库锁域已迁移至 '${reloc.newCanonicalDbPath}'，禁止继续向旧域写入。`,
          409,
          { relocation: reloc },
        );
      }
      const currentState = handles.getState();
      if (currentState !== 'clean') {
        throw new TekonDomainError(
          'SNAPSHOT_SOURCE_DIRTY',
          `SNAPSHOT_SOURCE_DIRTY: 数据库 '${domainInfo.canonicalDbPath}' 处于未恢复写状态 (${currentState})，请经独占崩溃恢复后再写入。`,
          409,
        );
      }
      handles.setState('committing');
      inSnapshotWriteShell = true;
      try {
        const result = fn();
        handles.setState('clean');
        return result;
      } catch (err) {
        const errCode = String((err as { code?: string } | undefined)?.code ?? '');
        const isAmbiguousIo =
          errCode.startsWith('SQLITE_IOERR') ||
          errCode.startsWith('SQLITE_FULL') ||
          errCode.startsWith('SQLITE_CORRUPT') ||
          errCode.startsWith('SQLITE_PROTOCOL') ||
          errCode.startsWith('SQLITE_CANTOPEN') ||
          errCode.startsWith('SQLITE_READONLY') ||
          errCode.startsWith('SQLITE_NOMEM') ||
          errCode.startsWith('SQLITE_BUSY');
        // Only restore clean when rollback is deterministically confirmed, commit was NOT attempted, and no ambiguous I/O error occurred
        if (!rawDb.inTransaction && !isAmbiguousIo && !commitAttempted && !outerTxAborted) {
          handles.setState('clean');
        } else {
          handles.setState('dirty_unrecovered');
        }
        throw err;
      } finally {
        inSnapshotWriteShell = false;
      }
    } finally {
      try {
        handles.mutexDb.exec('COMMIT');
      } catch {
        try {
          handles.mutexDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
      }
    }
  };

  db.markClosed = () => {
    logicalClosed = true;
  };
  db.isClosed = () => logicalClosed || sqliteClosed;
  Object.defineProperty(db, 'filenamePath', { value: filename, enumerable: true });
  Object.defineProperty(db, 'isReadOnlyConnection', { value: isReadOnly, enumerable: true });
  Object.defineProperty(db, 'dbRole', { value: role, enumerable: true });
  Object.defineProperty(db, 'snapshotLockDomainId', {
    value: domainInfo?.domainId ?? null,
    enumerable: true,
  });
  Object.defineProperty(db, 'snapshotLockDomainPath', {
    value: domainInfo?.canonicalDbPath ?? null,
    enumerable: true,
  });
  db.withWriteSnapshotProtection = runWithSnapshotWriteShell;

  // @ts-expect-error - wrapping prepare with pre-prepare syntactic guard + write fence + snapshot shell
  db.prepare = function (source: string) {
    const classification = classifySqlBeforePrepare(source);
    if (classification.kind === 'forbidden_in_prepare') {
      throw new TekonDomainError(
        'SQL_FORBIDDEN_IN_PREPARE',
        classification.reason,
        500,
        { sql: source.slice(0, 120) },
      );
    }

    const stmt = origPrepare(source);
    if (
      classification.kind === 'readonly_query' &&
      !stmt.readonly
    ) {
      throw new TekonDomainError(
        'SQL_READONLY_MISMATCH',
        'SQL_READONLY_MISMATCH: 语句被分类为只读查询但 SQLite 报告非只读。',
        500,
      );
    }

    if (
      classification.kind === 'readonly_query' ||
      classification.kind === 'readonly_pragma'
    ) {
      const origRoGet = stmt.get.bind(stmt);
      const origRoAll = stmt.all.bind(stmt);
      const origRoIterate = stmt.iterate.bind(stmt);
      stmt.get = function (...args: unknown[]) {
        assertOuterTxHealthy();
        try {
          return origRoGet(...args);
        } finally {
          trackPostStatementTxHealth();
        }
      };
      stmt.all = function (...args: unknown[]) {
        assertOuterTxHealthy();
        try {
          return origRoAll(...args);
        } finally {
          trackPostStatementTxHealth();
        }
      };
      stmt.iterate = function (...args: unknown[]) {
        assertOuterTxHealthy();
        return origRoIterate(...args);
      };
      return stmt;
    }

    const origRun = stmt.run.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    const origAll = stmt.all.bind(stmt);

    stmt.run = function (...args: unknown[]) {
      assertOuterTxHealthy();
      return runWithSnapshotWriteShell(() => {
        try {
          return origRun(...args);
        } finally {
          trackPostStatementTxHealth();
        }
      });
    };
    stmt.get = function (...args: unknown[]) {
      assertOuterTxHealthy();
      return runWithSnapshotWriteShell(() => {
        try {
          return origGet(...args);
        } finally {
          trackPostStatementTxHealth();
        }
      });
    };
    stmt.all = function (...args: unknown[]) {
      assertOuterTxHealthy();
      return runWithSnapshotWriteShell(() => {
        try {
          return origAll(...args);
        } finally {
          trackPostStatementTxHealth();
        }
      });
    };
    stmt.iterate = function () {
      throw new TekonDomainError(
        'SQL_FORBIDDEN_WRITE_ITERATE',
        'SQL_FORBIDDEN_WRITE_ITERATE: 禁止对写语句使用 stmt.iterate()，请使用 stmt.run()/get()/all()。',
        500,
      );
    };
    return stmt;
  };

  const assertNoForbiddenSqlInExec = (sql: string): void => {
    // Strip single-quoted strings, double-quoted/backtick/bracket identifiers, line comments, and block comments
    let stripped = '';
    let i = 0;
    while (i < sql.length) {
      const ch = sql[i]!;
      const next = sql[i + 1] ?? '';
      if (ch === '-' && next === '-') {
        while (i < sql.length && sql[i] !== '\n') i += 1;
        stripped += ' ';
      } else if (ch === '/' && next === '*') {
        i += 2;
        while (i + 1 < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
        i += 2;
        stripped += ' ';
      } else if (ch === "'" || ch === '"' || ch === '`') {
        const quote = ch;
        i += 1;
        while (i < sql.length) {
          if (sql[i] === quote) {
            if (sql[i + 1] === quote) {
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          i += 1;
        }
        stripped += ' ';
      } else if (ch === '[') {
        i += 1;
        while (i < sql.length && sql[i] !== ']') i += 1;
        if (i < sql.length) i += 1;
        stripped += ' ';
      } else {
        stripped += ch;
        i += 1;
      }
    }

    // Split into top-level SQL statements while respecting CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END; blocks
    const statements: string[] = [];
    let stmtStart = 0;
    let inTriggerHeader = false;
    let inTriggerBody = false;
    let caseDepth = 0;
    let stmtWords: string[] = [];
    let pos = 0;
    while (pos < stripped.length) {
      const ch = stripped[pos]!;
      if (ch === ';') {
        if (!inTriggerBody) {
          statements.push(stripped.slice(stmtStart, pos));
          stmtStart = pos + 1;
          inTriggerHeader = false;
          stmtWords = [];
        }
        pos += 1;
        continue;
      }
      if (/[A-Za-z_$]/u.test(ch)) {
        const wordStart = pos;
        while (pos < stripped.length && /[A-Za-z0-9_$]/u.test(stripped[pos]!)) pos += 1;
        const w = stripped.slice(wordStart, pos).toLowerCase();
        if (stmtWords.length < 3) {
          stmtWords.push(w);
          if (
            stmtWords[0] === 'create' &&
            (stmtWords[1] === 'trigger' ||
              ((stmtWords[1] === 'temp' || stmtWords[1] === 'temporary') && stmtWords[2] === 'trigger'))
          ) {
            inTriggerHeader = true;
          }
        }
        if (inTriggerHeader && w === 'begin') {
          inTriggerHeader = false;
          inTriggerBody = true;
          caseDepth = 0;
        } else if (inTriggerBody) {
          if (w === 'case') {
            caseDepth += 1;
          } else if (w === 'end') {
            if (caseDepth > 0) {
              caseDepth -= 1;
            } else {
              inTriggerBody = false;
            }
          }
        }
        continue;
      }
      pos += 1;
    }
    if (stmtStart < stripped.length) {
      statements.push(stripped.slice(stmtStart));
    }

    for (const part of statements) {
      const head = readNextWord(part);
      if (!head.word) continue;
      if (TX_CONTROL_KEYWORDS.has(head.word)) {
        throw new TekonDomainError(
          'SQL_FORBIDDEN_IN_EXEC',
          `RAW_TRANSACTION_CONTROL_FORBIDDEN: '${head.word.toUpperCase()}' in exec() must use db.transaction()`,
          500,
        );
      }
      if (head.word === 'pragma') {
        const rest = head.rest.trim().toLowerCase();
        if (
          /^(?:[a-z_]+\.)?(recursive_triggers|foreign_keys|ignore_check_constraints)\b/u.test(rest) &&
          (rest.includes('=') || rest.includes('('))
        ) {
          throw new TekonDomainError(
            'SQL_FORBIDDEN_PROTOCOL_PRAGMA',
            `SQL_FORBIDDEN_PROTOCOL_PRAGMA: 禁止在运行期修改协议安全 PRAGMA (${rest.slice(0, 48)})。`,
            500,
          );
        }
      }
    }
  };

  db.exec = function (source: string) {
    assertNoForbiddenSqlInExec(source);
    assertOuterTxHealthy();
    const wasInTx = rawDb.inTransaction;
    runWithSnapshotWriteShell(() => {
      try {
        origExec(source);
      } finally {
        if (wasInTx && !rawDb.inTransaction) {
          outerTxAborted = true;
        }
      }
      if (rawDb.inTransaction !== wasInTx) {
        if (!wasInTx && rawDb.inTransaction) {
          try {
            origExec('ROLLBACK');
          } catch {
            // ignore
          }
        }
        throw new TekonDomainError(
          'SQL_FORBIDDEN_IN_EXEC',
          'RAW_TRANSACTION_CONTROL_FORBIDDEN: exec() 不允许变更事务状态，请使用 db.transaction()。',
          500,
        );
      }
    });
    return db;
  };

  const ALLOWED_PUBLIC_PRAGMAS = new Set([
    'busy_timeout',
    'journal_mode',
    'synchronous',
    'temp_store',
    'cache_size',
    'mmap_size',
    'locking_mode',
    'wal_checkpoint',
    'optimize',
    'integrity_check',
    'quick_check',
    'table_info',
    'table_xinfo',
    'index_list',
    'index_info',
    'foreign_key_list',
    'foreign_key_check',
    'database_list',
    'user_version',
    'schema_version',
    'page_size',
    'page_count',
    'freelist_count',
    'journal_size_limit',
    'wal_autocheckpoint',
    'defer_foreign_keys',
    'recursive_triggers',
    'foreign_keys',
    'compile_options',
  ]);

  db.pragma = function (source: string, pragmaOptions?: Database.PragmaOptions) {
    assertOuterTxHealthy();
    const normalized = source.trim().toLowerCase();
    const nameMatch = /^(?:[a-z_]+\.)?([a-z_]+)/u.exec(normalized);
    const pragmaName = nameMatch?.[1] ?? '';
    const isMutating = normalized.includes('=') || normalized.includes('(');
    if (
      (pragmaName === 'recursive_triggers' ||
        pragmaName === 'foreign_keys' ||
        pragmaName === 'ignore_check_constraints') &&
      isMutating
    ) {
      throw new TekonDomainError(
        'SQL_FORBIDDEN_PROTOCOL_PRAGMA',
        `SQL_FORBIDDEN_PROTOCOL_PRAGMA: 禁止在运行期通过 pragma() 修改协议安全设置 (${source.slice(0, 48)})。`,
        500,
      );
    }
    if (!ALLOWED_PUBLIC_PRAGMAS.has(pragmaName)) {
      throw new TekonDomainError(
        'SQL_FORBIDDEN_PROTOCOL_PRAGMA',
        `SQL_FORBIDDEN_PROTOCOL_PRAGMA: 不在允许列表中的 PRAGMA '${pragmaName || source.slice(0, 32)}'。`,
        500,
      );
    }
    if (!classifyPragmaWrite(source)) {
      try {
        return origPragma(source, pragmaOptions);
      } finally {
        trackPostStatementTxHealth();
      }
    }
    return runWithSnapshotWriteShell(() => {
      try {
        return origPragma(source, pragmaOptions);
      } finally {
        trackPostStatementTxHealth();
      }
    });
  };

  // Custom transaction wrapper supporting:
  // - true readonly deferred consistent reads (bypassing write shell while blocking writes)
  // - SAVEPOINT nesting when txDepth > 0
  // - strict synchronous callback enforcement (rejects Promise/thenable BEFORE COMMIT/RELEASE!)
  // - SQLite auto-rollback poisoning detection (no leaked outer writes!)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const makeTransaction = <F extends (...args: any[]) => any>(
    fn: F,
    mode: 'deferred' | 'immediate' | 'exclusive',
  ): F => {
    return ((...args: Parameters<F>): ReturnType<F> => {
      if (logicalClosed || sqliteClosed) {
        throw new Error('Database is closed');
      }
      if (isReadOnly && mode !== 'deferred') {
        throw new TekonDomainError(
          'DATABASE_READONLY',
          'DATABASE_READONLY: 只读连接仅支持 deferred 一致读事务。',
          409,
        );
      }
      if (fn.constructor?.name === 'AsyncFunction') {
        throw new TekonDomainError(
          'ASYNC_TRANSACTION_FORBIDDEN',
          'ASYNC_TRANSACTION_FORBIDDEN: SQLite 事务回调必须是同步函数，禁止传入 async 函数。',
          500,
        );
      }
      if (txDepth > 0) {
        assertOuterTxHealthy();
        const spName = `tekon_sp_${++savepointSeq}`;
        origExec(`SAVEPOINT ${spName}`);
        txDepth += 1;
        try {
          const result = fn(...args) as ReturnType<F>;
          if (isThenableValue(result)) {
            asyncTxPoisoned = true;
            throw new TekonDomainError(
              'ASYNC_TRANSACTION_FORBIDDEN',
              'ASYNC_TRANSACTION_FORBIDDEN: SQLite 嵌套事务回调必须是同步函数，禁止返回 Promise/thenable。',
              500,
            );
          }
          assertOuterTxHealthy();
          origExec(`RELEASE SAVEPOINT ${spName}`);
          return result;
        } catch (err) {
          if (rawDb.inTransaction) {
            try {
              origExec(`ROLLBACK TO SAVEPOINT ${spName}`);
              origExec(`RELEASE SAVEPOINT ${spName}`);
            } catch {
              outerTxAborted = true;
            }
          } else {
            outerTxAborted = true;
          }
          throw err;
        } finally {
          txDepth -= 1;
        }
      }

      const executeOuterTx = (): ReturnType<F> => {
        if (rawDb.inTransaction) {
          throw new TekonDomainError(
            'UNTRACKED_OPEN_TRANSACTION',
            'UNTRACKED_OPEN_TRANSACTION: rawDb.inTransaction 为 true 但 txDepth === 0。',
            500,
          );
        }
        const beginSql =
          mode === 'immediate'
            ? 'BEGIN IMMEDIATE'
            : mode === 'exclusive'
              ? 'BEGIN EXCLUSIVE'
              : 'BEGIN DEFERRED';
        origExec(beginSql);
        txDepth = 1;
        outerTxAborted = false;
        commitAttempted = false;
        try {
          const result = fn(...args) as ReturnType<F>;
          if (isThenableValue(result)) {
            asyncTxPoisoned = true;
            throw new TekonDomainError(
              'ASYNC_TRANSACTION_FORBIDDEN',
              'ASYNC_TRANSACTION_FORBIDDEN: SQLite 事务回调必须是同步函数，禁止返回 Promise/thenable。',
              500,
            );
          }
          if (outerTxAborted || !rawDb.inTransaction) {
            throw new TekonDomainError(
              'SQLITE_TX_ABORTED',
              'SQLITE_TX_ABORTED: 外层事务在提交前已被 SQLite 自动回滚。',
              500,
            );
          }
          commitAttempted = true;
          origExec('COMMIT');
          commitAttempted = false;
          return result;
        } catch (err) {
          try {
            if (rawDb.inTransaction) {
              origExec('ROLLBACK');
            }
          } catch {
            // ignore
          }
          throw err;
        } finally {
          txDepth = 0;
          outerTxAborted = false;
        }
      };

      if (isReadOnly) {
        return executeOuterTx();
      }
      return runWithSnapshotWriteShell(executeOuterTx);
    }) as F;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db.transaction = function <F extends (...args: any[]) => any>(fn: F): Database.Transaction<F> {
    const deferred = makeTransaction(fn, 'deferred') as unknown as Database.Transaction<F>;
    deferred.default = makeTransaction(fn, 'deferred') as unknown as Database.Transaction<F>['default'];
    deferred.deferred = makeTransaction(fn, 'deferred') as unknown as Database.Transaction<F>['deferred'];
    deferred.immediate = makeTransaction(fn, 'immediate') as unknown as Database.Transaction<F>['immediate'];
    deferred.exclusive = makeTransaction(fn, 'exclusive') as unknown as Database.Transaction<F>['exclusive'];
    return deferred;
  };

  db.close = function () {
    if (sqliteClosed) return db;
    logicalClosed = true;
    try {
      if (!isReadOnly && !isMemory && domainInfo && !inSnapshotWriteShell) {
        if (cachedMutexDb) {
          cachedMutexDb.exec('BEGIN EXCLUSIVE');
          try {
            origClose();
            sqliteClosed = true;
          } finally {
            try {
              cachedMutexDb.exec('COMMIT');
            } catch {
              try {
                cachedMutexDb.exec('ROLLBACK');
              } catch {
                // ignore
              }
            }
          }
          return db;
        }
        if (existsSync(domainInfo.canonicalDbPath) || existsSync(domainInfo.lockDir)) {
          withDbSnapshotLock(
            domainInfo.canonicalDbPath,
            () => {
              origClose();
              sqliteClosed = true;
            },
            { snapshotLockDir: options.snapshotLockDir },
          );
          return db;
        }
      }
      origClose();
      sqliteClosed = true;
      return db;
    } finally {
      closeCachedSnapshotLockHandles();
    }
  };

  return db;
}
