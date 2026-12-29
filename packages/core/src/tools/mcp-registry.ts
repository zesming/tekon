import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeFileAtomically } from '../artifact/store.js';
import { passthroughEnvSchema } from '../config/tekon-config.js';
import { ensurePrivateDir, ensurePrivateFileMode } from '../hub/hub-db.js';
import { identifierSchema } from '../types/domain.js';
import { readToolsLock, resolveToolsDir, writeToolsLock } from './tools-lock.js';

export interface TrustedMcpEntry {
  id: string;
  name: string;
  transport: 'stdio';
  command: string;
  args: string[];
  /** Variable names only — NEVER secret values! */
  envNames: string[];
  /** User-declared flag indicating whether safe for workspace: none read-only nodes. */
  readOnlySafe: boolean;
  /** Canonical SHA-256 recomputed from normalized fields (never trusted blindly from disk). */
  configSha256: string;
  trustedAt: string;
}

export interface RoleMcpRef {
  id: string;
  required: boolean;
}

export interface ResolvedMcpPlan {
  mounted: TrustedMcpEntry[];
  skipped: Array<{ id: string; reason: string }>;
  warnings: string[];
}

const SHELL_METACHARS = /[;&|`$<>()\r\n]/u;

export function resolveMcpRegistryPath(userHome?: string): string {
  return join(resolveToolsDir(userHome), 'mcp-registry.json');
}

export function computeMcpConfigSha256(entry: {
  id: string;
  transport: 'stdio';
  command: string;
  args: string[];
  envNames: string[];
  readOnlySafe: boolean;
}): string {
  const canonical = {
    id: entry.id,
    transport: entry.transport,
    command: entry.command,
    args: entry.args,
    envNames: [...entry.envNames].sort(),
    readOnlySafe: Boolean(entry.readOnlySafe),
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function validateMcpInput(input: {
  id: string;
  name?: string;
  command: string;
  args?: string[];
  envNames?: string[];
  readOnlySafe?: boolean;
}): Omit<TrustedMcpEntry, 'configSha256' | 'trustedAt'> {
  const parsedId = identifierSchema.safeParse(input.id);
  if (!parsedId.success) {
    throw new Error(`MCP_ID_INVALID: MCP ID '${input.id}' 必须为 kebab-case。`);
  }
  const command = input.command.trim();
  if (!command || SHELL_METACHARS.test(command)) {
    throw new Error(
      `MCP_COMMAND_INVALID: MCP 命令不能为空且不得包含 shell 元字符：'${input.command}'`,
    );
  }
  const args = (input.args ?? []).map((a) => String(a));
  const rawEnvs = [...new Set((input.envNames ?? []).map((e) => e.trim()).filter(Boolean))];
  if (rawEnvs.length > 0) {
    const envCheck = passthroughEnvSchema.safeParse(rawEnvs);
    if (!envCheck.success) {
      throw new Error(
        `MCP_ENV_INVALID: MCP 环境变量白名单非法或命中禁止保留变量：${envCheck.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
  }
  return {
    id: parsedId.data,
    name: input.name?.trim() || parsedId.data,
    transport: 'stdio',
    command,
    args,
    envNames: rawEnvs.sort(),
    readOnlySafe: Boolean(input.readOnlySafe),
  };
}

interface RawRegistryFile {
  version: 1;
  servers: Record<string, TrustedMcpEntry>;
}

function readRawRegistry(userHome?: string): RawRegistryFile {
  const filePath = resolveMcpRegistryPath(userHome);
  if (!existsSync(filePath)) {
    return { version: 1, servers: {} };
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<RawRegistryFile>;
  const servers: Record<string, TrustedMcpEntry> = {};
  if (parsed.servers && typeof parsed.servers === 'object') {
    for (const [key, raw] of Object.entries(parsed.servers)) {
      if (!raw || typeof raw !== 'object') continue;
      // Always recompute canonical configSha256 from normalized content (C-02)!
      const validated = validateMcpInput({
        id: raw.id ?? key,
        name: raw.name,
        command: raw.command,
        args: raw.args,
        envNames: raw.envNames,
        readOnlySafe: raw.readOnlySafe,
      });
      servers[validated.id] = {
        ...validated,
        configSha256: computeMcpConfigSha256(validated),
        trustedAt:
          typeof raw.trustedAt === 'string'
            ? raw.trustedAt
            : new Date().toISOString(),
      };
    }
  }
  return { version: 1, servers };
}

function writeRawRegistry(reg: RawRegistryFile, userHome?: string): void {
  ensurePrivateDir(resolveToolsDir(userHome));
  const filePath = resolveMcpRegistryPath(userHome);
  writeFileAtomically(filePath, `${JSON.stringify(reg, null, 2)}\n`);
  ensurePrivateFileMode(filePath);
}

export function addTrustedMcpServer(
  input: {
    id: string;
    name?: string;
    command: string;
    args?: string[];
    envNames?: string[];
    readOnlySafe?: boolean;
  },
  userHome?: string,
): TrustedMcpEntry {
  const validated = validateMcpInput(input);
  const configSha256 = computeMcpConfigSha256(validated);
  const trustedAt = new Date().toISOString();
  const entry: TrustedMcpEntry = {
    ...validated,
    configSha256,
    trustedAt,
  };
  const reg = readRawRegistry(userHome);
  reg.servers[entry.id] = entry;
  writeRawRegistry(reg, userHome);

  const lock = readToolsLock(userHome);
  lock.mcps[entry.id] = {
    id: entry.id,
    configSha256,
    trustedAt,
  };
  writeToolsLock(lock, userHome);
  return entry;
}

export function listTrustedMcpServers(userHome?: string): TrustedMcpEntry[] {
  const reg = readRawRegistry(userHome);
  return Object.values(reg.servers).sort((a, b) => a.id.localeCompare(b.id));
}

export function getTrustedMcpServer(
  id: string,
  userHome?: string,
): TrustedMcpEntry | null {
  const reg = readRawRegistry(userHome);
  return reg.servers[id] ?? null;
}

export function removeTrustedMcpServer(id: string, userHome?: string): boolean {
  const reg = readRawRegistry(userHome);
  const existed = Boolean(reg.servers[id]);
  if (existed) {
    delete reg.servers[id];
    writeRawRegistry(reg, userHome);
  }
  const lock = readToolsLock(userHome);
  if (lock.mcps[id]) {
    delete lock.mcps[id];
    writeToolsLock(lock, userHome);
  }
  return existed;
}

export function doctorMcpServers(
  userHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): Array<{
  id: string;
  name: string;
  readOnlySafe: boolean;
  configSha256: string;
  lockMatches: boolean;
  missingEnvNames: string[];
}> {
  const servers = listTrustedMcpServers(userHome);
  const lock = readToolsLock(userHome);
  return servers.map((s) => ({
    id: s.id,
    name: s.name,
    readOnlySafe: s.readOnlySafe,
    configSha256: s.configSha256,
    lockMatches: lock.mcps[s.id]?.configSha256 === s.configSha256,
    missingEnvNames: s.envNames.filter((name) => !env[name]),
  }));
}

/**
 * Resolves role MCP references against the user-level trusted registry (C-02):
 * - Unregistered MCP -> throws MCP_NOT_TRUSTED (fail-closed)
 * - Read-only node referencing non-readOnlySafe MCP:
 *   - required=true -> throws MCP_READONLY_VIOLATION
 *   - required=false -> skipped with warning
 * - Driver lacking dynamic MCP isolation:
 *   - required=true -> throws DRIVER_MCP_UNSUPPORTED
 *   - required=false -> skipped with warning
 * - Frozen fingerprint mismatch at execution time -> throws MCP_FINGERPRINT_MISMATCH
 */
export function resolveRoleMcpPlan(options: {
  refs: RoleMcpRef[];
  readOnlyWorkspace: boolean;
  driverSupportsDynamicMcp: boolean;
  driverName: string;
  frozenFingerprints?: Record<string, string>;
  /** When set (e.g. during failover), restricts mounting strictly to IDs allowed at admission (MF-07). */
  allowedIds?: readonly string[];
  userHome?: string;
}): ResolvedMcpPlan {
  const mounted: TrustedMcpEntry[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const warnings: string[] = [];

  if (!options.refs || options.refs.length === 0) {
    return { mounted, skipped, warnings };
  }

  const reg = readRawRegistry(options.userHome);
  const lock = readToolsLock(options.userHome);
  const allowedSet = options.allowedIds ? new Set(options.allowedIds) : null;

  for (const ref of options.refs) {
    const entry = reg.servers[ref.id];
    if (!entry) {
      throw new Error(
        `MCP_NOT_TRUSTED: 角色引用的 MCP '${ref.id}' 未在用户受信注册表（~/.tekon/tools/mcp-registry.json）中注册。`,
      );
    }

    // MF-07: Enforce tools.lock.json baseline at runtime admission & execution!
    const locked = lock.mcps[ref.id];
    if (!locked || locked.configSha256 !== entry.configSha256) {
      throw new Error(
        `MCP_LOCK_MISMATCH: 受信 MCP '${ref.id}' 缺少锁记录或配置哈希已漂移，请重新执行 tekon mcp add / doctor 确认信任基线。`,
      );
    }

    const expectedFp = options.frozenFingerprints?.[ref.id];
    if (expectedFp && expectedFp !== entry.configSha256) {
      throw new Error(
        `MCP_FINGERPRINT_MISMATCH: 受信 MCP '${ref.id}' 配置已在运行期间变更（预期 ${expectedFp.slice(0, 12)}，实际 ${entry.configSha256.slice(0, 12)}），请发起新运行。`,
      );
    }

    if (allowedSet && !allowedSet.has(ref.id)) {
      skipped.push({ id: ref.id, reason: 'not_in_admission_set' });
      warnings.push(`容灾切换不扩大准入集合，跳过未在初始准入挂载的 MCP '${ref.id}'。`);
      continue;
    }

    if (options.readOnlyWorkspace && !entry.readOnlySafe) {
      if (ref.required) {
        throw new Error(
          `MCP_READONLY_VIOLATION: 只读节点禁止挂载未声明 readOnlySafe 的必需 MCP '${ref.id}'。`,
        );
      }
      skipped.push({ id: ref.id, reason: 'readonly_unsafe' });
      warnings.push(`只读节点已跳过非 readOnlySafe 的可选 MCP '${ref.id}'。`);
      continue;
    }

    if (!options.driverSupportsDynamicMcp) {
      if (ref.required) {
        throw new Error(
          `DRIVER_MCP_UNSUPPORTED: 驱动 '${options.driverName}' 当前不支持受控动态挂载必需 MCP '${ref.id}'。`,
        );
      }
      skipped.push({ id: ref.id, reason: 'driver_unsupported' });
      warnings.push(`驱动 '${options.driverName}' 不支持动态隔离挂载，已跳过可选 MCP '${ref.id}'。`);
      continue;
    }

    mounted.push(entry);
  }

  return { mounted, skipped, warnings };
}
