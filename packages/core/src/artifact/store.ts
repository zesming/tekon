import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { artifactSchema, type Artifact, type ArtifactType } from '../types/domain.js';
import type { TekonDatabase } from '../db/connection.js';
import type { TekonRepositories } from '../db/repositories.js';
import { scanTextForSecrets } from '../security/secrets.js';

export interface CreateArtifactStoreOptions {
  repoPath: string;
  repositories: TekonRepositories;
  /** Optional authoritative Project DB for atomic v13 HWM + document-version ledger allocation. */
  db?: TekonDatabase;
  maxPromptChars?: number;
}

/**
 * Single canonical artifact relative path builder shared by write & repair verification.
 */
export function buildCanonicalArtifactRelativePath(
  runId: string,
  nodeId: string,
  type: string,
  version: number,
): string {
  const runSegment = assertSafePathSegment(runId);
  const nodeSegment = assertSafePathSegment(nodeId);
  const typeSegment = assertSafePathSegment(type);
  return `.tekon/runs/${runSegment}/artifacts/${nodeSegment}/${typeSegment}.v${version}.md`;
}

export interface WriteArtifactInput {
  /** Optional caller-allocated deterministic artifact ID for idempotent crash-recovery writes. */
  id?: string;
  runId: string;
  nodeId: string;
  type: ArtifactType;
  content: string;
  summary?: string;
  docKey?: string;
  title?: string;
  pinned?: boolean;
  originKind?: 'local' | 'remote_worker' | 'external_handoff' | 'unknown_legacy';
  originWorkerId?: string | null;
  originJobId?: string | null;
}

export interface ArtifactStore {
  writeArtifact(input: WriteArtifactInput): Promise<Artifact>;
  readArtifact(artifact: Artifact): Promise<string>;
  readArtifactForPrompt(artifact: Artifact): Promise<string>;
}

let tempWriteSeq = 0;

/**
 * Atomic file write inside a verified managed directory: writes to a hidden
 * sibling temp file, fsyncs, and atomically renames into place.
 */
export function writeFileAtomically(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${tempWriteSeq++}`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'wx', 0o600);
    writeSync(fd, content, undefined, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort close
      }
    }
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
}

/**
 * Resolves a path strictly within `<repoPath>/.tekon` and rejects any symlink
 * along the existing prefix or target itself.
 */
export function resolveSafeTekonPath(
  repoPath: string,
  relativePath: string,
): string {
  if (
    relativePath.startsWith('/') ||
    relativePath.includes('\0') ||
    relativePath.split(/[\\/]/u).some((segment) => segment === '..')
  ) {
    throw new Error(`artifact path escapes .tekon: ${relativePath}`);
  }
  const repoReal = existsSync(repoPath)
    ? realpathSync(repoPath)
    : resolve(repoPath);
  const root = resolve(repoReal, '.tekon');
  const target = resolve(repoReal, relativePath);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new Error(`artifact path escapes .tekon: ${relativePath}`);
  }

  // Reject symlinks on .tekon itself and every existing component down to target.
  const relFromRepo = relative(repoReal, target);
  const parts = relFromRepo.split(sep).filter(Boolean);
  let cursor = repoReal;
  for (const part of parts) {
    cursor = join(cursor, part);
    if (!existsSync(cursor)) {
      // Check dangling symlink via lstatSync before breaking.
      try {
        if (lstatSync(cursor).isSymbolicLink()) {
          throw new Error(`artifact path contains symlink: ${relativePath}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
      break;
    }
    const lst = lstatSync(cursor);
    if (lst.isSymbolicLink()) {
      throw new Error(`artifact path contains symlink: ${relativePath}`);
    }
    const realCursor = realpathSync(cursor);
    if (
      cursor.startsWith(root) &&
      realCursor !== root &&
      !realCursor.startsWith(`${root}${sep}`)
    ) {
      throw new Error(`artifact path escapes .tekon: ${relativePath}`);
    }
  }

  return target;
}

export function createArtifactStore(
  options: CreateArtifactStoreOptions,
): ArtifactStore {
  const maxPromptChars = options.maxPromptChars ?? 16_000;

  return {
    async writeArtifact(input) {
      const runSegment = assertSafePathSegment(input.runId);
      const nodeSegment = assertSafePathSegment(input.nodeId);
      const docKey = input.docKey ? assertSafePathSegment(input.docKey) : undefined;
      const secretFindings = scanTextForSecrets(
        input.content,
        `${input.runId}/${input.nodeId}/${input.type}`,
      );
      if (secretFindings.length > 0) {
        throw new Error(
          `artifact contains sensitive content: ${secretFindings
            .map((finding) => finding.ruleId)
            .join(',')}`,
        );
      }

      const docFamily = docKey ?? input.type;
      const contentSha256 = createHash('sha256').update(input.content).digest('hex');
      const artifactId = input.id?.trim() || `artifact_${randomUUID()}`;
      const createdAt = new Date().toISOString();

      // Atomic v13 6-bound HWM + immutable ledger allocation when Project DB is provided
      if (options.db) {
        const db = options.db;
        const alloc = db.transaction(() => {
          const wf = db
            .prepare('select quarantine_reason from workflow_instances where id = ?')
            .get(input.runId) as { quarantine_reason: string | null } | undefined;
          if (wf?.quarantine_reason) {
            throw new Error(
              `RUN_QUARANTINED: 运行 '${input.runId}' 已处于隔离状态 (${wf.quarantine_reason})，禁止写入新产物。`,
            );
          }

          // Deterministic ID idempotent replay BEFORE allocating a new version or writing orphan files! (Closes B-MF-23!)
          if (input.id?.trim()) {
            const existingRow = db
              .prepare(
                `select id, run_id, node_id, type, version, path, sha256, size_bytes, summary,
                        doc_key, title, pinned, archived, created_at
                 from artifacts where id = ? and run_id = ?`,
              )
              .get(artifactId, input.runId) as
              | {
                  id: string;
                  run_id: string;
                  node_id: string;
                  type: string;
                  version: number;
                  path: string;
                  sha256: string;
                  size_bytes: number;
                  summary: string | null;
                  doc_key: string | null;
                  title: string | null;
                  pinned: number;
                  archived: number;
                  created_at: string;
                }
              | undefined;
            if (existingRow) {
              if (
                existingRow.sha256 !== contentSha256 ||
                existingRow.node_id !== input.nodeId ||
                existingRow.type !== input.type
              ) {
                throw new Error(
                  `ARTIFACT_ID_CONFLICT: 确定性产物 ID '${artifactId}' 已存在但内容或归属不匹配，拒绝覆盖。`,
                );
              }
              // Repair missing file on disk atomically if needed
              const existingAbs = resolveSafeTekonPath(options.repoPath, existingRow.path);
              if (!existsSync(existingAbs)) {
                writeFileAtomically(existingAbs, input.content);
              }
              return artifactSchema.parse({
                id: existingRow.id,
                runId: existingRow.run_id,
                nodeId: existingRow.node_id,
                type: existingRow.type,
                version: existingRow.version,
                path: existingRow.path,
                sha256: existingRow.sha256,
                sizeBytes: existingRow.size_bytes,
                summary: existingRow.summary ?? undefined,
                docKey: existingRow.doc_key ?? undefined,
                title: existingRow.title ?? undefined,
                pinned: Boolean(existingRow.pinned),
                archived: Boolean(existingRow.archived),
                createdAt: existingRow.created_at,
              });
            }
          }

          const familyMax = Number(
            (
              db
                .prepare(
                  'select coalesce(max(version), 0) as m from artifacts where run_id = ? and coalesce(doc_key, type) = ?',
                )
                .get(input.runId, docFamily) as { m: number }
            ).m,
          );
          const hwmMax = Number(
            (
              db
                .prepare(
                  'select coalesce(max_version, 0) as m from run_document_version_hwm where run_id = ? and doc_family = ?',
                )
                .get(input.runId, docFamily) as { m: number } | undefined
            )?.m ?? 0,
          );
          const ledgerFamilyMax = Number(
            (
              db
                .prepare(
                  'select coalesce(max(version), 0) as m from run_document_version_ledger where run_id = ? and doc_family = ?',
                )
                .get(input.runId, docFamily) as { m: number }
            ).m,
          );
          const attachmentMax = db
            .prepare('select 1 from task_attachments where run_id = ? and doc_key = ? limit 1')
            .get(input.runId, docFamily)
            ? 1
            : 0;
          const nodeTypeMax = Number(
            (
              db
                .prepare(
                  'select coalesce(max(version), 0) as m from artifacts where run_id = ? and node_id = ? and type = ?',
                )
                .get(input.runId, input.nodeId, input.type) as { m: number }
            ).m,
          );
          const ledgerNodeTypeMax = Number(
            (
              db
                .prepare(
                  `select coalesce(max(version), 0) as m from run_document_version_ledger
                   where run_id = ? and source_kind = 'artifact' and node_id = ? and type = ?`,
                )
                .get(input.runId, input.nodeId, input.type) as { m: number }
            ).m,
          );

          const nextVersion =
            Math.max(
              familyMax,
              hwmMax,
              ledgerFamilyMax,
              attachmentMax,
              nodeTypeMax,
              ledgerNodeTypeMax,
            ) + 1;
          const relPath = buildCanonicalArtifactRelativePath(
            input.runId,
            input.nodeId,
            input.type,
            nextVersion,
          );
          const absPath = resolveSafeTekonPath(options.repoPath, relPath);
          writeFileAtomically(absPath, input.content);

          const sizeBytes = statSync(absPath).size;
          const summary = input.summary ?? deriveSummary(input.content);
          const parsedArtifact = artifactSchema.parse({
            id: artifactId,
            runId: input.runId,
            nodeId: input.nodeId,
            type: input.type,
            version: nextVersion,
            path: relPath,
            sha256: contentSha256,
            sizeBytes,
            summary,
            ...(docKey ? { docKey } : {}),
            ...(input.title ? { title: input.title } : {}),
            ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
            createdAt,
          });

          db.prepare(
            `insert into artifacts (
               id, run_id, node_id, type, version, path, sha256, size_bytes, summary,
               doc_key, title, pinned, archived, origin_kind, origin_worker_id, origin_job_id, created_at
             ) values (
               @id, @runId, @nodeId, @type, @version, @path, @sha256, @sizeBytes, @summary,
               @docKey, @title, @pinned, @archived, @originKind, @originWorkerId, @originJobId, @createdAt
             )`,
          ).run({
            ...parsedArtifact,
            summary: parsedArtifact.summary ?? null,
            docKey: parsedArtifact.docKey ?? null,
            title: parsedArtifact.title ?? null,
            pinned: parsedArtifact.pinned ? 1 : 0,
            archived: parsedArtifact.archived ? 1 : 0,
            originKind: input.originKind ?? 'local',
            originWorkerId: input.originWorkerId ?? null,
            originJobId: input.originJobId ?? null,
          });

          db.prepare(
            `insert into run_document_version_hwm (run_id, doc_family, max_version)
             values (?, ?, ?)
             on conflict(run_id, doc_family) do update set max_version = max(max_version, excluded.max_version)`,
          ).run(input.runId, docFamily, nextVersion);

          db.prepare(
            `insert into run_document_version_ledger (
               run_id, doc_family, version, source_kind, source_id, node_id, type, path, sha256
             ) values (?, ?, ?, 'artifact', ?, ?, ?, ?, ?)`,
          ).run(
            input.runId,
            docFamily,
            nextVersion,
            artifactId,
            input.nodeId,
            input.type,
            relPath,
            contentSha256,
          );

          return parsedArtifact;
        }).immediate();

        return alloc;
      }

      // Legacy fallback when caller only supplies mock repositories without Project DB
      let version: number;
      if (docKey) {
        const allRunArtifacts = await options.repositories.listArtifacts(
          input.runId,
        );
        const sameFamily = allRunArtifacts.filter(
          (a) => (a.docKey ?? a.type) === docKey,
        );
        version =
          sameFamily.reduce(
            (highest, artifact) => Math.max(highest, artifact.version),
            0,
          ) + 1;
      } else {
        const existing = await options.repositories.listArtifacts(
          input.runId,
          input.nodeId,
          input.type,
        );
        version =
          existing.reduce(
            (highest, artifact) => Math.max(highest, artifact.version),
            0,
          ) + 1;
      }

      const relativePath = buildCanonicalArtifactRelativePath(
        runSegment,
        nodeSegment,
        input.type,
        version,
      );
      const absolutePath = resolveSafeTekonPath(options.repoPath, relativePath);
      writeFileAtomically(absolutePath, input.content);

      const artifact: Artifact = {
        id: artifactId,
        runId: input.runId,
        nodeId: input.nodeId,
        type: input.type,
        version,
        path: relativePath,
        sha256: contentSha256,
        sizeBytes: statSync(absolutePath).size,
        summary: input.summary ?? deriveSummary(input.content),
        ...(docKey ? { docKey } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        createdAt,
      };

      return options.repositories.recordArtifact(artifact);
    },

    async readArtifact(artifact) {
      const absolutePath = resolveSafeTekonPath(options.repoPath, artifact.path);
      if (!existsSync(absolutePath)) {
        throw new Error(`missing artifact file: ${artifact.path}`);
      }
      return readFileSync(absolutePath, 'utf8');
    },

    async readArtifactForPrompt(artifact) {
      const content = await this.readArtifact(artifact);
      if (content.length <= maxPromptChars) {
        return content;
      }

      return `${content.slice(0, maxPromptChars)}\n\n[truncated artifact: ${content.length - maxPromptChars} chars omitted]`;
    },
  };
}

function deriveSummary(content: string): string {
  const firstNonEmptyLine = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return (firstNonEmptyLine ?? content.slice(0, 120)).slice(0, 240);
}

function assertSafePathSegment(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/u.test(value)) {
    throw new Error(`unsafe path segment: ${value}`);
  }
  return value;
}
