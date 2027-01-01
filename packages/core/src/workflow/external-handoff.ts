import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

import {
  resolveSafeTekonPath,
  writeFileAtomically,
} from '../artifact/store.js';
import {
  assertArtifactDescriptorMatches,
  describeArtifactBytes,
  toEvidenceArtifactDescriptor,
  type ArtifactDescriptor,
} from '../artifact/transport.js';
import type { TekonDatabase } from '../db/connection.js';
import type { WriteQueue } from '../db/write-queue.js';
import { redactSecrets, scanTextForSecrets } from '../security/secrets.js';
import type { NodeExecutionTarget } from '../types/domain.js';

export const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_EVIDENCE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;

export type ExternalTaskStatus =
  | 'offered'
  | 'submitted'
  | 'verified'
  | 'completed'
  | 'rejected'
  | 'expired'
  | 'cancelled';

export type EvidenceKind = 'screenshot' | 'recording' | 'log' | 'json' | 'file';

export interface EvidenceItemRecord {
  id: string;
  runId: string;
  nodeId: string | null;
  externalTaskId: string | null;
  kind: EvidenceKind;
  title: string;
  mimeType: string;
  filePath: string;
  sha256: string;
  sizeBytes: number;
  descriptor: ArtifactDescriptor;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ExternalTaskRecord {
  id: string;
  runId: string;
  nodeId: string;
  attemptId: string;
  requestId: string;
  status: ExternalTaskStatus;
  targetAgent: string | null;
  requiredCapabilities: string[];
  bundleDir: string;
  inputDigest: string;
  sourceCommit: string | null;
  idempotencyKey: string | null;
  executorIdentity: string | null;
  summary: string | null;
  result: Record<string, unknown> | null;
  rejectionReason: string | null;
  expiresAt: string;
  createdAt: string;
  submittedAt: string | null;
  verifiedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface ExternalHandoffView {
  task: ExternalTaskRecord;
  copyablePrompt: string;
  /** P0-06: Sanitized execution prompt strictly WITHOUT `handoffToken` or CLI submission commands, safe to dispatch to remote Workers. */
  executionPrompt?: string;
  bundleDir: string;
  /** Token is only shown from local bundle file (0o600) so authorized local user/CLI can copy it. */
  handoffToken?: string;
  evidenceItems: EvidenceItemRecord[];
}

export interface HandoffBundleExport {
  task: ExternalTaskRecord;
  bundleDir: string;
  copyablePrompt: string;
  requestJson: Record<string, unknown>;
  manifestJson: Record<string, unknown>;
  exportedTo?: string;
}

export interface NodeExecutionRoute {
  target: NodeExecutionTarget;
  reason:
    | 'explicit_target'
    | 'deterministic_cli_preferred'
    | 'local_capable'
    | 'missing_local_capabilities';
  satisfiedByDeterministicCli: string[];
  missingCapabilities: string[];
}

/**
 * Capability routing priority (tripartite consensus P1-A):
 * 1. Explicit `executionTarget` ('external' | 'human') always routes accordingly.
 * 2. Deterministic simulator/device CLI/MCP tools (`xcrun`/`idb`/`adb`/`hdc`)
 *    take precedence over GUI Computer Use when local agent has `shell` capability.
 * 3. Local agent declared capabilities.
 * 4. Missing required capabilities route automatically to External Handoff.
 */
const DETERMINISTIC_CLI_EQUIVALENTS: Record<string, readonly string[]> = {
  ios_sim: ['ios_sim_cli', 'ios_idb_cli'],
  android_emu: ['android_adb_cli'],
  harmony_emu: ['harmony_hdc_cli'],
};

export function resolveNodeExecutionRoute(input: {
  executionTarget?: NodeExecutionTarget;
  requiresCapabilities?: readonly string[];
  agentCapabilities?: readonly string[];
  localSimulatorCapabilities?: readonly string[];
}): NodeExecutionRoute {
  if (input.executionTarget === 'external' || input.executionTarget === 'human') {
    return {
      target: input.executionTarget,
      reason: 'explicit_target',
      satisfiedByDeterministicCli: [],
      missingCapabilities: [],
    };
  }

  const required = (input.requiresCapabilities ?? [])
    .map((c) => c.trim())
    .filter(Boolean);
  if (required.length === 0) {
    return {
      target: 'local',
      reason: 'local_capable',
      satisfiedByDeterministicCli: [],
      missingCapabilities: [],
    };
  }

  const agentCaps = new Set(input.agentCapabilities ?? []);
  const simCaps = new Set(input.localSimulatorCapabilities ?? []);
  const agentHasShell = agentCaps.has('shell');

  const satisfiedByDeterministicCli: string[] = [];
  const missingCapabilities: string[] = [];

  for (const req of required) {
    const cliAlts = DETERMINISTIC_CLI_EQUIVALENTS[req];
    if (agentHasShell && cliAlts?.some((alt) => simCaps.has(alt))) {
      satisfiedByDeterministicCli.push(req);
      continue;
    }
    if (agentCaps.has(req)) {
      continue;
    }
    missingCapabilities.push(req);
  }

  if (missingCapabilities.length > 0) {
    return {
      target: 'external',
      reason: 'missing_local_capabilities',
      satisfiedByDeterministicCli,
      missingCapabilities,
    };
  }

  return {
    target: 'local',
    reason:
      satisfiedByDeterministicCli.length > 0
        ? 'deterministic_cli_preferred'
        : 'local_capable',
    satisfiedByDeterministicCli,
    missingCapabilities: [],
  };
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function safeSegment(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/u.test(value)) {
    throw new Error(`unsafe identifier segment: ${value}`);
  }
  return value;
}

function guessMimeAndKind(
  filename: string,
  explicitMime?: string,
  explicitKind?: EvidenceKind,
): { mimeType: string; kind: EvidenceKind; ext: string } {
  const ext = extname(filename).toLowerCase() || '.bin';
  const map: Record<string, { mime: string; kind: EvidenceKind }> = {
    '.png': { mime: 'image/png', kind: 'screenshot' },
    '.jpg': { mime: 'image/jpeg', kind: 'screenshot' },
    '.jpeg': { mime: 'image/jpeg', kind: 'screenshot' },
    '.webp': { mime: 'image/webp', kind: 'screenshot' },
    '.mp4': { mime: 'video/mp4', kind: 'recording' },
    '.mov': { mime: 'video/quicktime', kind: 'recording' },
    '.webm': { mime: 'video/webm', kind: 'recording' },
    '.log': { mime: 'text/plain', kind: 'log' },
    '.txt': { mime: 'text/plain', kind: 'log' },
    '.md': { mime: 'text/markdown', kind: 'log' },
    '.json': { mime: 'application/json', kind: 'json' },
  };
  const inferred = map[ext] ?? { mime: 'application/octet-stream', kind: 'file' as EvidenceKind };
  return {
    mimeType: explicitMime?.trim() || inferred.mime,
    kind: explicitKind ?? inferred.kind,
    ext: /^\.[a-z0-9]{1,8}$/u.test(ext) ? ext : '.bin',
  };
}

function writeBinaryAtomically(targetPath: string, data: Buffer): void {
  mkdirSync(resolve(targetPath, '..'), { recursive: true });
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600 });
    renameSync(tmpPath, targetPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export interface EvidenceStore {
  storeFromBuffer(input: {
    runId: string;
    nodeId?: string | null;
    externalTaskId?: string | null;
    kind?: EvidenceKind;
    title: string;
    filename?: string;
    mimeType?: string;
    buffer: Buffer;
    metadata?: Record<string, unknown>;
  }): Promise<EvidenceItemRecord>;
  storeFromFile(input: {
    runId: string;
    nodeId?: string | null;
    externalTaskId?: string | null;
    kind?: EvidenceKind;
    title?: string;
    sourcePath: string;
    metadata?: Record<string, unknown>;
  }): Promise<EvidenceItemRecord>;
  listEvidence(runId: string, externalTaskId?: string): EvidenceItemRecord[];
  readEvidenceBuffer(runId: string, evidenceId: string): { item: EvidenceItemRecord; buffer: Buffer };
}

export function createEvidenceStore(options: {
  db: TekonDatabase;
  writeQueue: WriteQueue;
  repoPath: string;
}): EvidenceStore {
  const { db, writeQueue, repoPath } = options;

  function listEvidence(runId: string, externalTaskId?: string): EvidenceItemRecord[] {
    const rows = (
      externalTaskId
        ? db
            .prepare(
              `select id, run_id, node_id, external_task_id, kind, title, mime_type,
                      file_path, sha256, size_bytes, metadata_json, created_at
               from evidence_items
               where run_id = ? and external_task_id = ?
               order by created_at asc, rowid asc`,
            )
            .all(runId, externalTaskId)
        : db
            .prepare(
              `select id, run_id, node_id, external_task_id, kind, title, mime_type,
                      file_path, sha256, size_bytes, metadata_json, created_at
               from evidence_items
               where run_id = ?
               order by created_at asc, rowid asc`,
            )
            .all(runId)
    ) as Array<{
      id: string;
      run_id: string;
      node_id: string | null;
      external_task_id: string | null;
      kind: EvidenceKind;
      title: string;
      mime_type: string;
      file_path: string;
      sha256: string;
      size_bytes: number;
      metadata_json: string;
      created_at: string;
    }>;

    return rows.map((r) => {
      const metadata = (() => {
        try {
          return JSON.parse(r.metadata_json) as Record<string, unknown>;
        } catch {
          return {};
        }
      })();
      return {
        id: r.id,
        runId: r.run_id,
        nodeId: r.node_id,
        externalTaskId: r.external_task_id,
        kind: r.kind,
        title: r.title,
        mimeType: r.mime_type,
        filePath: r.file_path,
        sha256: r.sha256,
        sizeBytes: r.size_bytes,
        descriptor: toEvidenceArtifactDescriptor({
          filePath: r.file_path,
          sha256: r.sha256,
          sizeBytes: r.size_bytes,
        }),
        metadata,
        createdAt: r.created_at,
      };
    });
  }

  return {
    async storeFromBuffer(input) {
      if (input.buffer.byteLength > MAX_EVIDENCE_BYTES) {
        throw new Error(
          `EVIDENCE_TOO_LARGE: 证据文件 '${input.title}' 超过单文件上限（20 MB）。`,
        );
      }
      const runSeg = safeSegment(input.runId);
      const { mimeType, kind, ext } = guessMimeAndKind(
        input.filename ?? input.title,
        input.mimeType,
        input.kind,
      );
      const digest = sha256Hex(input.buffer);
      const relativePath = `.tekon/runs/${runSeg}/evidence/${digest}${ext}`;
      const absPath = resolveSafeTekonPath(repoPath, relativePath);
      if (!existsSync(absPath)) {
        writeBinaryAtomically(absPath, input.buffer);
      } else {
        const st = lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`ARTIFACT_INTEGRITY_FAILED: 证据目标路径异常 (${relativePath})。`);
        }
        const existingBytes = readFileSync(absPath);
        if (sha256Hex(existingBytes) !== digest) {
          throw new Error(`ARTIFACT_INTEGRITY_FAILED: 磁盘已有证据文件被篡改 (${relativePath})。`);
        }
      }

      const descriptor = describeArtifactBytes('evidence', input.buffer, {
        type: 'evidence_store',
        relPath: relativePath,
      });
      const item: EvidenceItemRecord = {
        id: `ev_${randomUUID()}`,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        externalTaskId: input.externalTaskId ?? null,
        kind,
        title: input.title.trim() || basename(relativePath),
        mimeType,
        filePath: relativePath,
        sha256: digest,
        sizeBytes: input.buffer.byteLength,
        descriptor,
        metadata: input.metadata ?? {},
        createdAt: new Date().toISOString(),
      };

      await writeQueue.enqueue(() => {
        db.prepare(
          `insert into evidence_items (
             id, run_id, node_id, external_task_id, kind, title, mime_type,
             file_path, sha256, size_bytes, metadata_json, created_at
           ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          item.id,
          item.runId,
          item.nodeId,
          item.externalTaskId,
          item.kind,
          item.title,
          item.mimeType,
          item.filePath,
          item.sha256,
          item.sizeBytes,
          JSON.stringify(item.metadata),
          item.createdAt,
        );
      });

      return item;
    },

    async storeFromFile(input) {
      const absSrc = resolve(input.sourcePath);
      if (!existsSync(absSrc)) {
        throw new Error(`EVIDENCE_FILE_NOT_FOUND: 证据文件不存在：${input.sourcePath}`);
      }
      const stat = lstatSync(absSrc);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(
          `EVIDENCE_UNSAFE_FILE: 拒绝摄入符号链接或非普通文件：${input.sourcePath}`,
        );
      }
      if (stat.size > MAX_EVIDENCE_BYTES) {
        throw new Error(
          `EVIDENCE_TOO_LARGE: 证据文件 '${basename(absSrc)}' 超过单文件上限（20 MB）。`,
        );
      }
      const buffer = readFileSync(absSrc);
      return this.storeFromBuffer({
        runId: input.runId,
        nodeId: input.nodeId,
        externalTaskId: input.externalTaskId,
        kind: input.kind,
        title: input.title?.trim() || basename(absSrc),
        filename: basename(absSrc),
        buffer,
        metadata: {
          ...input.metadata,
          originalFilename: basename(absSrc),
        },
      });
    },

    listEvidence,

    readEvidenceBuffer(runId, evidenceId) {
      const item = listEvidence(runId).find((e) => e.id === evidenceId);
      if (!item) {
        throw new Error(`EVIDENCE_NOT_FOUND: 证据项 '${evidenceId}' 不存在。`);
      }
      const abs = resolveSafeTekonPath(repoPath, item.filePath);
      if (!existsSync(abs)) {
        throw new Error(`EVIDENCE_FILE_MISSING: 证据文件已丢失：${item.filePath}`);
      }
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`ARTIFACT_INTEGRITY_FAILED: 证据文件非普通文件或为符号链接：${item.filePath}`);
      }
      const buffer = readFileSync(abs);
      const actual = describeArtifactBytes('evidence', buffer, {
        type: 'evidence_store',
        relPath: item.filePath,
      });
      try {
        assertArtifactDescriptorMatches(item.descriptor, actual);
      } catch {
        throw new Error(
          `ARTIFACT_INTEGRITY_FAILED: 证据文件 '${evidenceId}' 磁盘内容与登记哈希或大小不匹配。`,
        );
      }
      return { item, buffer };
    },
  };
}

export interface SubmitExternalHandoffInput {
  requestId: string;
  handoffToken: string;
  summary: string;
  documentContent?: string;
  executorIdentity?: string;
  idempotencyKey?: string;
  expectedInputDigest?: string;
  expectedSourceCommit?: string;
  result?: Record<string, unknown>;
  evidencePaths?: string[];
  evidenceBuffers?: Array<{
    title: string;
    filename?: string;
    mimeType?: string;
    kind?: EvidenceKind;
    buffer: Buffer;
  }>;
  /** Internal atomic writeback commit payload set ONLY by Hub after Layer A Git ref landing. */
  writebackCommit?: {
    jobId: string;
    branchName: string;
    baseCommitSha: string;
    headCommitSha: string;
    attemptGeneration: number;
  };
}

export interface ExternalHandoffManager {
  evidenceStore: EvidenceStore;
  createOffer(input: {
    runId: string;
    nodeId: string;
    nodeName: string;
    attemptId: string;
    targetAgent?: string | null;
    requiredCapabilities: string[];
    prompt: string;
    contextManifest: Record<string, unknown>;
    sourceCommit?: string | null;
    ttlMs?: number;
    /** Optional atomic same-transaction commit hook (R7-04): return `false` to roll back the `offered` INSERT completely. */
    commitInTx?: (meta: { requestId: string; nowIso: string }) => boolean;
  }): Promise<{
    task: ExternalTaskRecord;
    handoffToken: string;
    copyablePrompt: string;
  }>;
  getTask(runId: string, requestId: string): ExternalTaskRecord | null;
  getActiveOffer(runId: string): ExternalHandoffView | null;
  listTasks(runId: string): ExternalTaskRecord[];
  /** Lists evidence items for a run, filtering any completed/verified external task to its frozen `__verifiedEvidenceIds`. */
  listConfirmedEvidence(runId: string, externalTaskId?: string): EvidenceItemRecord[];
  exportBundle(
    runId: string,
    requestId?: string,
    outDir?: string,
  ): HandoffBundleExport;
  submitHandoff(
    runId: string,
    input: SubmitExternalHandoffInput,
  ): Promise<{
    task: ExternalTaskRecord;
    evidenceItems: EvidenceItemRecord[];
    idempotentReplay: boolean;
  }>;
  rejectHandoff(
    runId: string,
    input: { requestId?: string; reason: string },
  ): Promise<ExternalTaskRecord>;
  cancelActiveOffers(runId: string): Promise<number>;
}

/**
 * Pre-validates handoff submission payload (summary, documentContent, evidence sizes & secret scanning)
 * BEFORE Fact 1 or any Git main-repo writeback occurs so deterministic rejections never enter recovery.
 */
export function prevalidateHandoffSubmission(input: {
  summary: string;
  documentContent?: string;
  evidenceBuffers?: Array<{
    title: string;
    filename: string;
    buffer: Buffer;
  }>;
}): void {
  const summary = (input.summary ?? '').trim();
  if (!summary) {
    throw new Error('HANDOFF_SUMMARY_REQUIRED: 请提供外部执行结果摘要。');
  }
  const summarySecrets = scanTextForSecrets(summary, 'handoff/summary');
  if (summarySecrets.length > 0) {
    throw new Error(
      `HANDOFF_SECRET_DETECTED: 回传摘要包含敏感凭据（${summarySecrets.map((s) => s.ruleId).join(',')}），已拦截。`,
    );
  }
  if (input.documentContent) {
    const docSecrets = scanTextForSecrets(input.documentContent, 'handoff/document');
    if (docSecrets.length > 0) {
      throw new Error(
        `HANDOFF_SECRET_DETECTED: 回传正文包含敏感凭据（${docSecrets.map((s) => s.ruleId).join(',')}），已拦截。`,
      );
    }
  }
  let totalBytes = 0;
  for (const item of input.evidenceBuffers ?? []) {
    if (item.buffer.byteLength > MAX_EVIDENCE_BYTES) {
      throw new Error(`EVIDENCE_TOO_LARGE: 证据文件 '${item.title}' 超过单文件上限（20 MB）。`);
    }
    totalBytes += item.buffer.byteLength;
  }
  if (totalBytes > MAX_TOTAL_EVIDENCE_BYTES) {
    throw new Error('EVIDENCE_TOTAL_EXCEEDED: 单次交接证据总大小超过上限（50 MB）。');
  }
}

export function createExternalHandoffManager(options: {
  db: TekonDatabase;
  writeQueue: WriteQueue;
  repoPath: string;
  now?: () => Date;
}): ExternalHandoffManager {
  const { db, writeQueue, repoPath } = options;
  const nowFn = options.now ?? (() => new Date());
  const evidenceStore = createEvidenceStore({ db, writeQueue, repoPath });

  type RawExternalRow = {
    id: string;
    run_id: string;
    node_id: string;
    attempt_id: string;
    request_id: string;
    status: ExternalTaskStatus;
    target_agent: string | null;
    required_capabilities: string;
    bundle_dir: string;
    input_digest: string;
    source_commit: string | null;
    handoff_token_sha256: string;
    idempotency_key: string | null;
    executor_identity: string | null;
    summary: string | null;
    result_json: string | null;
    rejection_reason: string | null;
    expires_at: string;
    created_at: string;
    submitted_at: string | null;
    verified_at: string | null;
    completed_at: string | null;
    updated_at: string;
  };

  function mapRow(r: RawExternalRow): ExternalTaskRecord {
    return {
      id: r.id,
      runId: r.run_id,
      nodeId: r.node_id,
      attemptId: r.attempt_id,
      requestId: r.request_id,
      status: r.status,
      targetAgent: r.target_agent,
      requiredCapabilities: (() => {
        try {
          const parsed = JSON.parse(r.required_capabilities);
          return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
        } catch {
          return [];
        }
      })(),
      bundleDir: r.bundle_dir,
      inputDigest: r.input_digest,
      sourceCommit: r.source_commit,
      idempotencyKey: r.idempotency_key,
      executorIdentity: r.executor_identity,
      summary: r.summary,
      result: r.result_json
        ? (() => {
            try {
              return JSON.parse(r.result_json) as Record<string, unknown>;
            } catch {
              return null;
            }
          })()
        : null,
      rejectionReason: r.rejection_reason,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      submittedAt: r.submitted_at,
      verifiedAt: r.verified_at,
      completedAt: r.completed_at,
      updatedAt: r.updated_at,
    };
  }

  function refreshExpirySync(runId: string): void {
    const nowIso = nowFn().toISOString();
    db.prepare(
      `update external_tasks
       set status = 'expired', updated_at = ?
       where run_id = ? and status = 'offered' and expires_at < ?
         and pending_writeback_job_id is null`,
    ).run(nowIso, runId, nowIso);
  }

  function listRawRows(runId: string): RawExternalRow[] {
    refreshExpirySync(runId);
    return db
      .prepare(
        `select * from external_tasks
         where run_id = ?
         order by created_at desc, rowid desc`,
      )
      .all(runId) as RawExternalRow[];
  }

  function readBundlePrompt(bundleDir: string): {
    copyablePrompt: string;
    executionPrompt: string;
    requestJson: Record<string, unknown>;
    manifestJson: Record<string, unknown>;
  } {
    const taskMdAbs = resolveSafeTekonPath(repoPath, `${bundleDir}/task.md`);
    const promptTxtAbs = resolveSafeTekonPath(repoPath, `${bundleDir}/prompt.txt`);
    const reqAbs = resolveSafeTekonPath(repoPath, `${bundleDir}/handoff-request.json`);
    const manAbs = resolveSafeTekonPath(repoPath, `${bundleDir}/context-manifest.json`);
    const copyablePrompt = existsSync(taskMdAbs) ? readFileSync(taskMdAbs, 'utf8') : '';
    const requestJson = existsSync(reqAbs)
      ? (JSON.parse(readFileSync(reqAbs, 'utf8')) as Record<string, unknown>)
      : {};
    const manifestJson = existsSync(manAbs)
      ? (JSON.parse(readFileSync(manAbs, 'utf8')) as Record<string, unknown>)
      : {};
    let executionPrompt = existsSync(promptTxtAbs) ? readFileSync(promptTxtAbs, 'utf8').trim() : '';
    if (!executionPrompt && copyablePrompt) {
      // Backwards-compatible fallback for older bundles: strip CLI submit block & any token!
      const stripped = copyablePrompt.split(/\n## 完成后的回传方式/u)[0] ?? copyablePrompt;
      const tokenStr = typeof requestJson.handoffToken === 'string' ? requestJson.handoffToken : '';
      executionPrompt = redactSecrets(
        tokenStr ? stripped.split(tokenStr).join('[REDACTED]') : stripped,
      ).content.trim();
    }
    return { copyablePrompt, executionPrompt, requestJson, manifestJson };
  }

  return {
    evidenceStore,

    async createOffer(input) {
      const runSeg = safeSegment(input.runId);
      const id = `ext_${randomUUID()}`;
      const requestId = `req_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;
      const handoffToken = `tkn_ho_${randomBytes(24).toString('hex')}`;
      const tokenHash = sha256Hex(handoffToken);
      const createdAt = nowFn();
      const expiresAt = new Date(
        createdAt.getTime() + (input.ttlMs ?? DEFAULT_HANDOFF_TTL_MS),
      );
      const bundleDir = `.tekon/runs/${runSeg}/handoffs/${requestId}`;

      const redactedPrompt = redactSecrets(input.prompt).content;
      const manifestStr = JSON.stringify(input.contextManifest, null, 2);
      const inputDigest = sha256Hex(
        JSON.stringify({
          promptSha256: sha256Hex(redactedPrompt),
          manifestSha256: sha256Hex(manifestStr),
          sourceCommit: input.sourceCommit ?? null,
        }),
      );

      const copyablePrompt = [
        `# Tekon 跨 Agent 外部任务交接包 (${requestId})`,
        '',
        `- **Run ID**: \`${input.runId}\``,
        `- **节点**: ${input.nodeName} (\`${input.nodeId}\`)`,
        `- **所需能力**: ${input.requiredCapabilities.length > 0 ? input.requiredCapabilities.join(', ') : '外部人工/专用 Agent 执行'}`,
        ...(input.targetAgent ? [`- **建议执行端**: ${input.targetAgent}`] : []),
        ...(input.sourceCommit ? [`- **绑定代码提交 (sourceCommit)**: \`${input.sourceCommit}\``] : []),
        `- **输入摘要指纹 (inputDigest)**: \`${inputDigest.slice(0, 16)}\``,
        `- **有效期至**: ${expiresAt.toISOString()}`,
        '',
        '---',
        '',
        redactedPrompt,
        '',
        '---',
        '',
        '## 完成后的回传方式（CLI / Web 工作台二选一）',
        '```bash',
        `tekon handoff submit ${input.runId} \\`,
        `  --request ${requestId} \\`,
        `  --token ${handoffToken} \\`,
        `  --executor "chatgpt-desktop" \\`,
        `  --summary "<简洁结论>" \\`,
        `  --evidence /path/to/screenshot.png`,
        '```',
      ].join('\n');

      const requestPayload = {
        requestId,
        runId: input.runId,
        nodeId: input.nodeId,
        nodeName: input.nodeName,
        attemptId: input.attemptId,
        targetAgent: input.targetAgent ?? null,
        requiredCapabilities: input.requiredCapabilities,
        inputDigest,
        sourceCommit: input.sourceCommit ?? null,
        handoffToken,
        expiresAt: expiresAt.toISOString(),
        createdAt: createdAt.toISOString(),
      };

      const taskMdPath = resolveSafeTekonPath(repoPath, `${bundleDir}/task.md`);
      const promptTxtPath = resolveSafeTekonPath(repoPath, `${bundleDir}/prompt.txt`);
      const reqJsonPath = resolveSafeTekonPath(
        repoPath,
        `${bundleDir}/handoff-request.json`,
      );
      const manJsonPath = resolveSafeTekonPath(
        repoPath,
        `${bundleDir}/context-manifest.json`,
      );

      writeFileAtomically(taskMdPath, copyablePrompt);
      // P0-06: Store standalone sanitized, token-free execution prompt for cross-device Workers
      writeFileAtomically(promptTxtPath, redactedPrompt);
      writeFileAtomically(reqJsonPath, JSON.stringify(requestPayload, null, 2));
      writeFileAtomically(manJsonPath, manifestStr);
      try {
        chmodSync(reqJsonPath, 0o600);
        chmodSync(taskMdPath, 0o600);
        chmodSync(promptTxtPath, 0o600);
      } catch {
        // ignore chmod failures on non-POSIX filesystems
      }

      const nowIso = createdAt.toISOString();
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          db.prepare(
            `insert into external_tasks (
               id, run_id, node_id, attempt_id, request_id, status, target_agent,
               required_capabilities, bundle_dir, input_digest, source_commit,
               handoff_token_sha256, expires_at, created_at, updated_at
             ) values (?, ?, ?, ?, ?, 'offered', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            id,
            input.runId,
            input.nodeId,
            input.attemptId,
            requestId,
            input.targetAgent ?? null,
            JSON.stringify(input.requiredCapabilities),
            bundleDir,
            inputDigest,
            input.sourceCommit ?? null,
            tokenHash,
            expiresAt.toISOString(),
            nowIso,
            nowIso,
          );
          if (input.commitInTx && !input.commitInTx({ requestId, nowIso })) {
            throw new Error('HANDOFF_COMMIT_ABORTED: 外部交接发布时节点所有权或运行状态已失效，已原子回滚。');
          }
        });
        tx.immediate();
      });

      const task = this.getTask(input.runId, requestId)!;
      return { task, handoffToken, copyablePrompt };
    },

    getTask(runId, requestId) {
      refreshExpirySync(runId);
      const row = db
        .prepare(
          `select * from external_tasks where run_id = ? and request_id = ?`,
        )
        .get(runId, requestId) as RawExternalRow | undefined;
      return row ? mapRow(row) : null;
    },

    listTasks(runId) {
      return listRawRows(runId).map(mapRow);
    },

    getActiveOffer(runId) {
      const rows = listRawRows(runId);
      const offered = rows.find((r) => r.status === 'offered');
      if (!offered) return null;
      const task = mapRow(offered);
      const bundle = readBundlePrompt(task.bundleDir);
      const handoffToken =
        typeof bundle.requestJson.handoffToken === 'string'
          ? bundle.requestJson.handoffToken
          : undefined;
      return {
        task,
        copyablePrompt: bundle.copyablePrompt,
        executionPrompt: bundle.executionPrompt,
        bundleDir: task.bundleDir,
        ...(handoffToken ? { handoffToken } : {}),
        evidenceItems: evidenceStore.listEvidence(runId, task.id),
      };
    },

    listConfirmedEvidence(runId, externalTaskId) {
      const all = evidenceStore.listEvidence(runId, externalTaskId);
      if (all.length === 0) return all;
      const taskRows = listRawRows(runId);
      const frozenOrderByTaskId = new Map<string, string[]>();
      for (const r of taskRows) {
        if ((r.status === 'completed' || r.status === 'verified') && r.result_json) {
          try {
            const parsed = JSON.parse(r.result_json) as Record<string, unknown>;
            if (Array.isArray(parsed.__verifiedEvidenceIds)) {
              const ids = (parsed.__verifiedEvidenceIds as unknown[]).filter(
                (id): id is string => typeof id === 'string',
              );
              frozenOrderByTaskId.set(r.id, ids);
            }
          } catch {
            // ignore malformed legacy result_json
          }
        }
      }
      if (frozenOrderByTaskId.size === 0) return all;
      // Scope evidence lookup strictly per `externalTaskId` and deduplicate IDs so a forged/cross-task
      // frozen ID can NEVER expose another task's unconfirmed evidence!
      const byTaskAndId = new Map<string, Map<string, EvidenceItemRecord>>();
      for (const item of all) {
        if (!item.externalTaskId) continue;
        let taskMap = byTaskAndId.get(item.externalTaskId);
        if (!taskMap) {
          taskMap = new Map<string, EvidenceItemRecord>();
          byTaskAndId.set(item.externalTaskId, taskMap);
        }
        taskMap.set(item.id, item);
      }
      const emittedFrozenTasks = new Set<string>();
      const ordered: EvidenceItemRecord[] = [];
      for (const item of all) {
        if (!item.externalTaskId || !frozenOrderByTaskId.has(item.externalTaskId)) {
          ordered.push(item);
          continue;
        }
        if (emittedFrozenTasks.has(item.externalTaskId)) continue;
        emittedFrozenTasks.add(item.externalTaskId);
        const taskMap = byTaskAndId.get(item.externalTaskId);
        if (!taskMap) continue;
        const seenFrozen = new Set<string>();
        for (const evId of frozenOrderByTaskId.get(item.externalTaskId)!) {
          if (seenFrozen.has(evId)) continue;
          seenFrozen.add(evId);
          const found = taskMap.get(evId);
          if (found) ordered.push(found);
        }
      }
      return ordered;
    },

    exportBundle(runId, requestId, outDir) {
      const rows = listRawRows(runId);
      const target = requestId
        ? rows.find((r) => r.request_id === requestId)
        : rows.find((r) => r.status === 'offered') ?? rows[0];
      if (!target) {
        throw new Error(
          `HANDOFF_NOT_FOUND: 任务 '${runId}' 没有可导出的外部交接包。`,
        );
      }
      const task = mapRow(target);
      const bundle = readBundlePrompt(task.bundleDir);
      let exportedTo: string | undefined;
      if (outDir?.trim()) {
        const destDir = resolve(outDir.trim());
        mkdirSync(destDir, { recursive: true });
        writeFileAtomically(join(destDir, 'task.md'), bundle.copyablePrompt);
        writeFileAtomically(
          join(destDir, 'handoff-request.json'),
          JSON.stringify(bundle.requestJson, null, 2),
        );
        writeFileAtomically(
          join(destDir, 'context-manifest.json'),
          JSON.stringify(bundle.manifestJson, null, 2),
        );
        exportedTo = destDir;
      }
      return {
        task,
        bundleDir: task.bundleDir,
        copyablePrompt: bundle.copyablePrompt,
        requestJson: bundle.requestJson,
        manifestJson: bundle.manifestJson,
        ...(exportedTo ? { exportedTo } : {}),
      };
    },

    async submitHandoff(runId, input) {
      refreshExpirySync(runId);
      const row = db
        .prepare(
          `select * from external_tasks where run_id = ? and request_id = ?`,
        )
        .get(runId, input.requestId) as RawExternalRow | undefined;
      if (!row) {
        throw new Error(
          `HANDOFF_NOT_FOUND: 外部交接请求 '${input.requestId}' 不存在。`,
        );
      }

      // 1. Cryptographic token check (timing-safe SHA-256 comparison)
      const providedHash = Buffer.from(sha256Hex(input.handoffToken || ''), 'hex');
      const expectedHash = Buffer.from(row.handoff_token_sha256, 'hex');
      if (
        !input.handoffToken ||
        providedHash.length !== expectedHash.length ||
        !timingSafeEqual(providedHash, expectedHash)
      ) {
        throw new Error(
          'HANDOFF_TOKEN_INVALID: 交接令牌校验失败，拒绝回传结果。',
        );
      }

      // 2. Idempotent replay when the exact same idempotencyKey already completed
      if (
        input.idempotencyKey &&
        row.idempotency_key === input.idempotencyKey &&
        row.status === 'completed'
      ) {
        const persistedRes = (() => {
          if (!row.result_json) return null;
          try {
            return JSON.parse(row.result_json) as Record<string, unknown>;
          } catch {
            return null;
          }
        })();
        // Verify summary, documentContent, AND evidence set match persisted immutable facts on completed replay too!
        const replaySummary = input.summary.trim();
        const replayDoc = input.documentContent?.trim() ?? '';
        const persistedRowSummary = (row.summary ?? '').trim();
        const persistedDocContent =
          typeof persistedRes?.__verifiedDocumentContent === 'string'
            ? persistedRes.__verifiedDocumentContent.trim()
            : '';
        if (replaySummary !== persistedRowSummary || replayDoc !== persistedDocContent) {
          throw new Error(
            `HANDOFF_IDEMPOTENCY_CONFLICT: 交接请求 '${input.requestId}' 已完成但重放摘要或正文与首次提交不一致，拒绝伪幂等返回。`,
          );
        }
        const replayEvidenceShas: string[] = [];
        for (const filePath of input.evidencePaths ?? []) {
          const abs = resolve(filePath);
          if (!existsSync(abs)) {
            throw new Error(`EVIDENCE_FILE_NOT_FOUND: 证据文件不存在：${filePath}`);
          }
          replayEvidenceShas.push(sha256Hex(readFileSync(abs)));
        }
        for (const bufItem of input.evidenceBuffers ?? []) {
          replayEvidenceShas.push(sha256Hex(bufItem.buffer));
        }
        const uniqueReplayEvidenceShas = [...new Set(replayEvidenceShas)].sort();
        const persistedEvIds = Array.isArray(persistedRes?.__verifiedEvidenceIds)
          ? (persistedRes.__verifiedEvidenceIds as unknown[]).filter(
              (id): id is string => typeof id === 'string',
            )
          : null;
        const allListedEvidence = evidenceStore.listEvidence(runId, row.id);
        let confirmedEvidence: EvidenceItemRecord[];
        if (persistedEvIds) {
          // Enforce unique frozen evidence IDs (reject tampered duplicate IDs!) and rebuild in exact frozen order
          if (new Set(persistedEvIds).size !== persistedEvIds.length) {
            throw new Error(
              `HANDOFF_EVIDENCE_MISMATCH: 已冻结的证据 ID 清单包含重复项，拒绝伪幂等返回。`,
            );
          }
          const byId = new Map<string, EvidenceItemRecord>();
          for (const e of allListedEvidence) {
            byId.set(e.id, e);
          }
          confirmedEvidence = [];
          for (const evId of persistedEvIds) {
            const found = byId.get(evId);
            if (!found) {
              throw new Error(
                `HANDOFF_EVIDENCE_MISSING: 已确认的证据记录 '${evId}' 缺失，拒绝伪幂等返回不完整证据集合。`,
              );
            }
            confirmedEvidence.push(found);
          }
        } else {
          confirmedEvidence = allListedEvidence;
        }
        const persistedEvShas = Array.isArray(persistedRes?.__verifiedEvidenceSha256s)
          ? [...new Set((persistedRes.__verifiedEvidenceSha256s as unknown[]).filter((s): s is string => typeof s === 'string'))].sort()
          : [...new Set(confirmedEvidence.map((e) => e.sha256))].sort();
        const confirmedEvShas = [...new Set(confirmedEvidence.map((e) => e.sha256))].sort();
        if (
          confirmedEvidence.length !== persistedEvShas.length ||
          JSON.stringify(confirmedEvShas) !== JSON.stringify(persistedEvShas)
        ) {
          throw new Error(
            `HANDOFF_EVIDENCE_MISMATCH: 已确认证据记录数量或内容摘要与冻结清单不一致，拒绝伪幂等返回。`,
          );
        }
        if (JSON.stringify(uniqueReplayEvidenceShas) !== JSON.stringify(persistedEvShas)) {
          throw new Error(
            `HANDOFF_IDEMPOTENCY_CONFLICT: 交接请求 '${input.requestId}' 已完成但重放证据清单与首次提交不一致，拒绝伪幂等返回。`,
          );
        }

        if (input.writebackCommit) {
          const wb = input.writebackCommit;
          const nodeRow = db
            .prepare(
              `select branch_name, commit_sha, remote_base_sha, attempt_generation
               from nodes where id = ? and run_id = ?`,
            )
            .get(row.node_id, runId) as
            | {
                branch_name: string | null;
                commit_sha: string | null;
                remote_base_sha: string | null;
                attempt_generation: number | null;
              }
            | undefined;
          const matchesNodeFacts =
            nodeRow &&
            nodeRow.branch_name === wb.branchName &&
            nodeRow.commit_sha === wb.headCommitSha &&
            nodeRow.remote_base_sha === wb.baseCommitSha &&
            Number(nodeRow.attempt_generation ?? 1) === wb.attemptGeneration &&
            persistedRes?.__verifiedWritebackJobId === wb.jobId;
          if (!matchesNodeFacts) {
            throw new Error(
              `HANDOFF_IDEMPOTENCY_CONFLICT: 交接请求 '${input.requestId}' 已完成但节点回写事实与本次重放不一致，拒绝伪幂等返回。`,
            );
          }
        }
        return {
          task: mapRow(row),
          evidenceItems: confirmedEvidence,
          idempotentReplay: true,
        };
      }

      // 3. State & expiry guards (check non-offered status first so completed/rejected never report expired)
      const existingLockJobId = (row as Record<string, unknown>).pending_writeback_job_id as
        | string
        | null
        | undefined;
      if (existingLockJobId && existingLockJobId !== input.writebackCommit?.jobId) {
        throw new Error(
          `WRITEBACK_COMMIT_PENDING: 交接请求 '${input.requestId}' 正在执行远端代码回写提交，请稍候。`,
        );
      }
      if (input.writebackCommit && existingLockJobId !== input.writebackCommit.jobId) {
        throw new Error(
          `WRITEBACK_LOCK_CONFLICT: 交接请求 '${input.requestId}' 未持有匹配的回写提交锁 (${input.writebackCommit.jobId})。`,
        );
      }
      const isWritebackSubmittedRecovery = Boolean(
        input.writebackCommit &&
          row.status === 'submitted' &&
          input.idempotencyKey &&
          row.idempotency_key === input.idempotencyKey &&
          existingLockJobId === input.writebackCommit.jobId,
      );
      // Allow idempotent recovery of a normal (non-writeback) handoff paused in `submitted`
      // when retried with the exact same idempotencyKey and no writeback lock is held!
      const isNormalSubmittedRecovery = Boolean(
        !input.writebackCommit &&
          row.status === 'submitted' &&
          !existingLockJobId &&
          input.idempotencyKey &&
          row.idempotency_key === input.idempotencyKey,
      );
      if (row.status === 'expired') {
        throw new Error(
          `HANDOFF_EXPIRED: 外部交接请求 '${input.requestId}' 已于 ${row.expires_at} 过期。`,
        );
      }
      if (row.status !== 'offered' && !isWritebackSubmittedRecovery && !isNormalSubmittedRecovery) {
        throw new Error(
          `HANDOFF_INVALID_STATE: 交接请求 '${input.requestId}' 当前状态为 '${row.status}'，不可重复回传。`,
        );
      }
      // Once a remote writeback lock is already held by this exact job (or recovering an already-submitted handoff),
      // do NOT deadlock on post-lock expiry!
      const lockAlreadyHeldByJob = Boolean(
        (input.writebackCommit && existingLockJobId === input.writebackCommit.jobId) ||
          isNormalSubmittedRecovery,
      );
      if (!lockAlreadyHeldByJob && nowFn().toISOString() >= row.expires_at) {
        const nowIso = nowFn().toISOString();
        await writeQueue.enqueue(() => {
          db.prepare(
            `update external_tasks set status = 'expired', updated_at = ?
             where id = ? and status = 'offered' and pending_writeback_job_id is null`,
          ).run(nowIso, row.id);
        });
        throw new Error(
          `HANDOFF_EXPIRED: 外部交接请求 '${input.requestId}' 已于 ${row.expires_at} 过期。`,
        );
      }

      // 4. Binding digest & sourceCommit checks
      if (
        input.expectedInputDigest &&
        input.expectedInputDigest !== row.input_digest
      ) {
        throw new Error(
          'HANDOFF_BINDING_MISMATCH: 输入指纹 (inputDigest) 与当前交接包不匹配。',
        );
      }
      if (
        input.expectedSourceCommit &&
        input.expectedSourceCommit !== row.source_commit
      ) {
        throw new Error(
          'HANDOFF_BINDING_MISMATCH: 代码提交 (sourceCommit) 与当前交接包不匹配。',
        );
      }

      // 5. Summary & secret scan
      const summary = input.summary.trim();
      if (!summary) {
        throw new Error('HANDOFF_SUMMARY_REQUIRED: 请提供外部执行结果摘要。');
      }
      const summarySecrets = scanTextForSecrets(summary, 'handoff/summary');
      if (summarySecrets.length > 0) {
        throw new Error(
          `HANDOFF_SECRET_DETECTED: 回传摘要包含敏感凭据（${summarySecrets.map((s) => s.ruleId).join(',')}），已拦截。`,
        );
      }
      if (input.documentContent) {
        const docSecrets = scanTextForSecrets(
          input.documentContent,
          'handoff/document',
        );
        if (docSecrets.length > 0) {
          throw new Error(
            `HANDOFF_SECRET_DETECTED: 回传正文包含敏感凭据（${docSecrets.map((s) => s.ruleId).join(',')}），已拦截。`,
          );
        }
      }

      // 6. Per-file (<=20MB) & total (<=50MB) evidence pre-validation BEFORE mutating task state (MF-2)
      let totalEvidenceBytes = 0;
      for (const bufItem of input.evidenceBuffers ?? []) {
        if (bufItem.buffer.byteLength > MAX_EVIDENCE_BYTES) {
          throw new Error(
            `EVIDENCE_TOO_LARGE: 证据文件 '${bufItem.title}' 超过单文件上限（20 MB）。`,
          );
        }
        totalEvidenceBytes += bufItem.buffer.byteLength;
      }
      for (const filePath of input.evidencePaths ?? []) {
        const abs = resolve(filePath);
        if (!existsSync(abs)) {
          throw new Error(`EVIDENCE_FILE_NOT_FOUND: 证据文件不存在：${filePath}`);
        }
        const stat = lstatSync(abs);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error(`EVIDENCE_UNSAFE_FILE: 拒绝摄入符号链接或非普通文件：${filePath}`);
        }
        if (stat.size > MAX_EVIDENCE_BYTES) {
          throw new Error(
            `EVIDENCE_TOO_LARGE: 证据文件 '${basename(abs)}' 超过单文件上限（20 MB）。`,
          );
        }
        totalEvidenceBytes += stat.size;
      }
      if (totalEvidenceBytes > MAX_TOTAL_EVIDENCE_BYTES) {
        throw new Error(
          'EVIDENCE_TOTAL_EXCEEDED: 单次交接证据总大小超过上限（50 MB）。',
        );
      }

      const verifiedDoc = input.documentContent?.trim();
      // Read file-path evidence ONCE into immutable buffers to eliminate TOCTOU between hash freezing and storage!
      const loadedFileEvidence: Array<{
        sourcePath: string;
        title: string;
        filename: string;
        buffer: Buffer;
        sha256: string;
      }> = [];
      for (const filePath of input.evidencePaths ?? []) {
        const abs = resolve(filePath);
        const buf = readFileSync(abs);
        loadedFileEvidence.push({
          sourcePath: abs,
          title: basename(abs),
          filename: basename(abs),
          buffer: buf,
          sha256: sha256Hex(buf),
        });
      }
      // Snapshot caller-provided buffers into immutable copies ONCE before hashing & storage (zero TOCTOU!)
      const snapshottedBuffers = (input.evidenceBuffers ?? []).map((b) => {
        const copy = Buffer.from(b.buffer);
        return {
          ...b,
          buffer: copy,
          sha256: sha256Hex(copy),
        };
      });
      const incomingEvidenceShas: string[] = [
        ...new Set([
          ...loadedFileEvidence.map((f) => f.sha256),
          ...snapshottedBuffers.map((b) => b.sha256),
        ]),
      ].sort();

      let persistedFrozenEvIdsOnSubmitted: string[] | null = null;
      let persistedSubmissionIdOnSubmitted: string | null = null;
      if (isNormalSubmittedRecovery || isWritebackSubmittedRecovery) {
        const persistedRowSummary = (row.summary ?? '').trim();
        const persistedResObj = (() => {
          if (!row.result_json) return null;
          try {
            return JSON.parse(row.result_json) as Record<string, unknown>;
          } catch {
            return null;
          }
        })();
        if (typeof persistedResObj?.__verifiedSubmissionId === 'string') {
          persistedSubmissionIdOnSubmitted = persistedResObj.__verifiedSubmissionId;
        }
        const persistedDocContent =
          typeof persistedResObj?.__verifiedDocumentContent === 'string'
            ? persistedResObj.__verifiedDocumentContent.trim()
            : '';
        if (summary !== persistedRowSummary || (verifiedDoc ?? '') !== persistedDocContent) {
          throw new Error(
            `HANDOFF_IDEMPOTENCY_CONFLICT: 交接请求 '${input.requestId}' 相同幂等键重试的摘要或正文与首次已提交载荷不一致，拒绝伪幂等恢复。`,
          );
        }
        if (Array.isArray(persistedResObj?.__verifiedEvidenceIds)) {
          persistedFrozenEvIdsOnSubmitted = (persistedResObj.__verifiedEvidenceIds as unknown[]).filter(
            (id): id is string => typeof id === 'string',
          );
        }
        // Freeze & verify deduplicated evidence set equality on submitted recovery
        const persistedEvShas = Array.isArray(persistedResObj?.__verifiedEvidenceSha256s)
          ? [
              ...new Set(
                (persistedResObj.__verifiedEvidenceSha256s as unknown[]).filter(
                  (s): s is string => typeof s === 'string',
                ),
              ),
            ].sort()
          : [
              ...new Set(
                evidenceStore.listEvidence(runId, row.id).map((e) => e.sha256),
              ),
            ].sort();
        if (JSON.stringify(incomingEvidenceShas) !== JSON.stringify(persistedEvShas)) {
          throw new Error(
            `HANDOFF_IDEMPOTENCY_CONFLICT: 交接请求 '${input.requestId}' 相同幂等键重试的证据清单与首次提交不一致，拒绝伪幂等恢复。`,
          );
        }
      }
      // MF-18: Strip any caller-supplied reserved `__verified*` keys from `input.result`
      // so callers can never smuggle unverified fields into crash-recovery metadata!
      const sanitizedUserResult: Record<string, unknown> = {};
      if (input.result) {
        for (const [k, v] of Object.entries(input.result)) {
          if (!k.startsWith('__verified')) {
            sanitizedUserResult[k] = v;
          }
        }
      }
      // MF-18: Pre-allocate a deterministic, task-scoped artifact ID AND freeze evidence SHA-256 list at submission time
      // so writeArtifact() + crash-recovery replays are 100% idempotent with zero clock dependency!
      const submissionId =
        isWritebackSubmittedRecovery || isNormalSubmittedRecovery
          ? persistedSubmissionIdOnSubmitted
          : randomUUID();
      const persistedResult: Record<string, unknown> = {
        ...sanitizedUserResult,
        __verifiedArtifactId: `artifact_ext_${row.id}`,
        ...(submissionId ? { __verifiedSubmissionId: submissionId } : {}),
        __verifiedHasDocumentContent: Boolean(verifiedDoc),
        __verifiedEvidenceSha256s: incomingEvidenceShas,
        ...(verifiedDoc ? { __verifiedDocumentContent: verifiedDoc } : {}),
        ...(input.writebackCommit ? { __verifiedWritebackJobId: input.writebackCommit.jobId } : {}),
      };
      const submittedAt = nowFn().toISOString();
      const expectedSubmittedAt =
        isWritebackSubmittedRecovery || isNormalSubmittedRecovery
          ? (row.submitted_at ?? null)
          : submittedAt;
      const expectedIdempotencyKey = input.idempotencyKey ?? null;
      const expectedSubmissionId = submissionId;
      if (!isWritebackSubmittedRecovery && !isNormalSubmittedRecovery) {
        await writeQueue.enqueue(() => {
          const info = input.writebackCommit
            ? db
                .prepare(
                  `update external_tasks
                   set status = 'submitted',
                       executor_identity = ?,
                       idempotency_key = ?,
                       summary = ?,
                       result_json = ?,
                       submitted_at = ?,
                       updated_at = ?
                   where id = ? and status = 'offered' and pending_writeback_job_id = ?`,
                )
                .run(
                  input.executorIdentity?.trim() || 'external-agent',
                  input.idempotencyKey ?? null,
                  summary,
                  persistedResult ? JSON.stringify(persistedResult) : null,
                  submittedAt,
                  submittedAt,
                  row.id,
                  input.writebackCommit.jobId,
                )
            : db
                .prepare(
                  `update external_tasks
                   set status = 'submitted',
                       executor_identity = ?,
                       idempotency_key = ?,
                       summary = ?,
                       result_json = ?,
                       submitted_at = ?,
                       updated_at = ?
                   where id = ? and status = 'offered' and pending_writeback_job_id is null
                     and not exists (
                       select 1 from nodes
                       where id = external_tasks.node_id and run_id = external_tasks.run_id
                         and pending_writeback_job_id is not null
                     )`,
                )
                .run(
                  input.executorIdentity?.trim() || 'external-agent',
                  input.idempotencyKey ?? null,
                  summary,
                  persistedResult ? JSON.stringify(persistedResult) : null,
                  submittedAt,
                  submittedAt,
                  row.id,
                );
          if (info.changes !== 1) {
            throw new Error(
              input.writebackCommit
                ? `WRITEBACK_LOCK_CONFLICT: 交接请求 '${input.requestId}' 未持有预期回写锁或状态已并发变化。`
                : `HANDOFF_INVALID_STATE: 交接请求 '${input.requestId}' 状态已并发变化或已被远端回写锁定。`,
            );
          }
        });
      }

      const existingEvidence = evidenceStore.listEvidence(runId, row.id);
      const existingBySha = new Map<string, EvidenceItemRecord>();
      const existingById = new Map<string, EvidenceItemRecord>();
      for (const ev of existingEvidence) {
        existingById.set(ev.id, ev);
        // R4-03: Isolate evidence reuse strictly by submission generation (`__submissionId`)!
        // A newer submission (`S2`) NEVER reuses unconfirmed evidence rows created by a stale
        // prior submission/recovery (`S1`), so stale cleanup can NEVER delete `S2`'s live evidence!
        const evSubId =
          typeof ev.metadata?.__submissionId === 'string' ? ev.metadata.__submissionId : null;
        if (expectedSubmissionId !== null) {
          if (evSubId === expectedSubmissionId) {
            existingBySha.set(ev.sha256, ev);
          }
        } else if (evSubId === null) {
          existingBySha.set(ev.sha256, ev);
        }
      }
      // Deduplicate by SHA in deterministic order so duplicate-byte buffers produce the exact same
      // single confirmed EvidenceItemRecord across fresh submit, submitted recovery, and completed replay!
      const uniqueIncomingEvidenceShas = [...new Set(incomingEvidenceShas)].sort();
      const seenShasInCommit = new Set<string>();
      const evidenceItems: EvidenceItemRecord[] = [];
      const newlyInsertedEvidenceIds: string[] = [];
      const rollbackFreshSubmitted = async () => {
        if (!isNormalSubmittedRecovery && !isWritebackSubmittedRecovery) {
          await writeQueue.enqueue(() => {
            const rbTx = db.transaction(() => {
              // R4-03: Acquire exclusive rollback ownership of THIS exact submission version FIRST!
              // ONLY if the CAS succeeds (`changes === 1`) may we delete `newlyInsertedEvidenceIds`;
              // if a concurrent same-key recovery already reused/completed it, NEVER delete evidence!
              const rbUpd = db
                .prepare(
                  `update external_tasks
                   set status = 'offered',
                       executor_identity = null,
                       idempotency_key = null,
                       summary = null,
                       result_json = null,
                       submitted_at = null,
                       updated_at = ?
                   where id = ?
                     and status = 'submitted'
                     and submitted_at = ?
                     and coalesce(idempotency_key, '') = ?
                     and coalesce(json_extract(result_json, '$.__verifiedSubmissionId'), '') = ?`,
                )
                .run(
                  nowFn().toISOString(),
                  row.id,
                  submittedAt,
                  expectedIdempotencyKey ?? '',
                  expectedSubmissionId ?? '',
                );
              if (rbUpd.changes !== 1) {
                return;
              }
              // R4-03: Once fresh submission acquires exclusive rollback CAS ownership of this exact
              // submission generation, reclaim ALL unconfirmed evidence rows tagged with this
              // `expectedSubmissionId` (including rows inserted by concurrent recoveries of this same
              // generation that failed earlier while the task was still `submitted`)!
              if (expectedSubmissionId) {
                db.prepare(
                  `delete from evidence_items
                   where external_task_id = ?
                     and json_extract(metadata_json, '$.__submissionId') = ?`,
                ).run(row.id, expectedSubmissionId);
              }
              for (const evId of newlyInsertedEvidenceIds) {
                db.prepare('delete from evidence_items where id = ? and external_task_id = ?').run(
                  evId,
                  row.id,
                );
              }
            });
            rbTx.immediate();
          });
        }
      };
      // R4-03: Unified orphan-evidence reclamation used by BOTH storage-phase AND final-commit catch blocks!
      // Protects BOTH UUID-versioned AND legacy `null === null` same-generation active `submitted` recoveries,
      // while deterministically deleting unreferenced `newlyInsertedEvidenceIds` once the task has moved on
      // (rolled back to `offered`, taken over by a newer submission UUID, or frozen with `__verifiedEvidenceIds`).
      const cleanupUnreferencedNewEvidence = async () => {
        if (newlyInsertedEvidenceIds.length === 0) return;
        try {
          await writeQueue.enqueue(() => {
            const cleanTx = db.transaction(() => {
              const latestRow = db
                .prepare('select status, result_json from external_tasks where id = ?')
                .get(row.id) as { status: string; result_json: string | null } | undefined;
              const frozenSet = new Set<string>();
              let latestSubId: string | null = null;
              if (latestRow?.result_json) {
                try {
                  const p = JSON.parse(latestRow.result_json) as Record<string, unknown>;
                  if (typeof p.__verifiedSubmissionId === 'string') {
                    latestSubId = p.__verifiedSubmissionId;
                  }
                  if (Array.isArray(p.__verifiedEvidenceIds)) {
                    for (const id of p.__verifiedEvidenceIds) {
                      if (typeof id === 'string') frozenSet.add(id);
                    }
                  }
                } catch {
                  // ignore
                }
              }
              // Same-generation active guard (covers BOTH UUID-versioned `S1 === S1` AND legacy `null === null`!):
              // if our exact submission generation is still active in `submitted` without frozen IDs yet,
              // a concurrent peer recovery of the SAME generation may still be reusing these rows!
              if (
                latestRow?.status === 'submitted' &&
                latestSubId === expectedSubmissionId &&
                frozenSet.size === 0
              ) {
                return;
              }
              const delStmt = db.prepare(
                'delete from evidence_items where id = ? and external_task_id = ?',
              );
              for (const evId of newlyInsertedEvidenceIds) {
                if (!frozenSet.has(evId)) {
                  delStmt.run(evId, row.id);
                }
              }
            });
            cleanTx.immediate();
          });
        } catch {
          // best effort orphan cleanup; listConfirmedEvidence also filters strictly by frozen manifest
        }
      };
      try {
        if (persistedFrozenEvIdsOnSubmitted !== null) {
          // Evidence IDs were ALREADY frozen prior to crash -> recover STRICTLY in frozen order,
          // NEVER re-ordering or overwriting frozen IDs from retried input order!
          if (
            new Set(persistedFrozenEvIdsOnSubmitted).size !== persistedFrozenEvIdsOnSubmitted.length ||
            persistedFrozenEvIdsOnSubmitted.length !== uniqueIncomingEvidenceShas.length
          ) {
            throw new Error(
              `HANDOFF_EVIDENCE_MISMATCH: 已冻结证据 ID 清单存在重复或数量不匹配，拒绝恢复提交。`,
            );
          }
          for (const evId of persistedFrozenEvIdsOnSubmitted) {
            const found = existingById.get(evId);
            if (!found) {
              throw new Error(
                `HANDOFF_EVIDENCE_MISSING: 已冻结的证据记录 '${evId}' 缺失，拒绝恢复提交。`,
              );
            }
            evidenceItems.push(found);
          }
        } else {
          for (const f of loadedFileEvidence) {
            if (seenShasInCommit.has(f.sha256)) continue;
            seenShasInCommit.add(f.sha256);
            const reused = existingBySha.get(f.sha256);
            if (reused) {
              evidenceItems.push(reused);
              continue;
            }
            const stored = await evidenceStore.storeFromBuffer({
              runId,
              nodeId: row.node_id,
              externalTaskId: row.id,
              title: f.title,
              filename: f.filename,
              buffer: f.buffer,
              metadata: {
                originalFilename: f.filename,
                ...(expectedSubmissionId ? { __submissionId: expectedSubmissionId } : {}),
              },
            });
            newlyInsertedEvidenceIds.push(stored.id);
            existingBySha.set(stored.sha256, stored);
            evidenceItems.push(stored);
          }
          for (const b of snapshottedBuffers) {
            if (seenShasInCommit.has(b.sha256)) continue;
            seenShasInCommit.add(b.sha256);
            const reused = existingBySha.get(b.sha256);
            if (reused) {
              evidenceItems.push(reused);
              continue;
            }
            const stored = await evidenceStore.storeFromBuffer({
              runId,
              nodeId: row.node_id,
              externalTaskId: row.id,
              kind: b.kind,
              title: b.title,
              filename: b.filename,
              mimeType: b.mimeType,
              buffer: b.buffer,
              ...(expectedSubmissionId ? { metadata: { __submissionId: expectedSubmissionId } } : {}),
            });
            newlyInsertedEvidenceIds.push(stored.id);
            existingBySha.set(stored.sha256, stored);
            evidenceItems.push(stored);
          }
        }
        const storedShas = [...new Set(evidenceItems.map((e) => e.sha256))].sort();
        if (
          evidenceItems.length !== uniqueIncomingEvidenceShas.length ||
          JSON.stringify(storedShas) !== JSON.stringify(uniqueIncomingEvidenceShas)
        ) {
          throw new Error(
            `HANDOFF_EVIDENCE_MISMATCH: 已存储证据集合与冻结清单不一致，拒绝标记完成。`,
          );
        }
      } catch (err) {
        // Roll back BOTH `external_tasks` AND any newly inserted `evidence_items` on fresh submission failure,
        // AND reclaim unreferenced orphan evidence inserted by a stale recovery whose storage failed mid-way!
        await rollbackFreshSubmitted();
        await cleanupUnreferencedNewEvidence();
        throw err;
      }

      // Freeze exact confirmed evidence IDs & unique SHAs AND transition submitted -> verified -> completed
      // inside ONE SINGLE atomic IMMEDIATE transaction so concurrent submitted recoveries (e.g. [A,B] vs [B,A])
      // can NEVER overwrite an already-frozen `__verifiedEvidenceIds` order or diverge from the returned items (R4-03)!
      const verifiedAt = nowFn().toISOString();
      const completedAt = nowFn().toISOString();
      let authoritativeEvidenceItems = evidenceItems;
      try {
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const curRow = db
              .prepare(
                'select status, result_json, submitted_at, idempotency_key from external_tasks where id = ?',
              )
              .get(row.id) as
              | {
                  status: string;
                  result_json: string | null;
                  submitted_at: string | null;
                  idempotency_key: string | null;
                }
              | undefined;
            if (!curRow || curRow.status !== 'submitted') {
              throw new Error(
                `HANDOFF_INVALID_STATE: 交接请求 '${input.requestId}' 状态已并发变更为 '${curRow?.status ?? 'missing'}'，拒绝覆盖或重复完成。`,
              );
            }
            if (
              (curRow.submitted_at ?? null) !== expectedSubmittedAt ||
              (curRow.idempotency_key ?? null) !== expectedIdempotencyKey
            ) {
              throw new Error(
                `HANDOFF_INVALID_STATE: 交接请求 '${input.requestId}' 提交版本或幂等身份已并发变更，拒绝过期恢复覆盖新提交。`,
              );
            }
            let curResObj: Record<string, unknown> = {};
            if (curRow.result_json) {
              try {
                const parsed = JSON.parse(curRow.result_json);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  curResObj = parsed as Record<string, unknown>;
                }
              } catch {
                curResObj = {};
              }
            }
            const curSubId =
              typeof curResObj.__verifiedSubmissionId === 'string'
                ? curResObj.__verifiedSubmissionId
                : null;
            if (curSubId !== expectedSubmissionId) {
              throw new Error(
                `HANDOFF_INVALID_STATE: 交接请求 '${input.requestId}' 提交代次 ID 已并发变更，拒绝过期恢复覆盖新提交。`,
              );
            }
            const alreadyFrozenIds = Array.isArray(curResObj.__verifiedEvidenceIds)
              ? (curResObj.__verifiedEvidenceIds as unknown[]).filter(
                  (id): id is string => typeof id === 'string',
                )
              : null;
            // R4-03: Common-path in-tx DB re-verification of evidence existence AND SHA-256 integrity
            // for BOTH `alreadyFrozenIds !== null` (pre-frozen recovery) AND `alreadyFrozenIds === null`!
            const targetEvidenceList: EvidenceItemRecord[] = [];
            if (alreadyFrozenIds !== null) {
              if (
                new Set(alreadyFrozenIds).size !== alreadyFrozenIds.length ||
                alreadyFrozenIds.length !== uniqueIncomingEvidenceShas.length
              ) {
                throw new Error(
                  `HANDOFF_EVIDENCE_MISMATCH: 已冻结证据 ID 清单存在重复或数量不匹配，拒绝完成提交。`,
                );
              }
              const byIdNow = new Map<string, EvidenceItemRecord>();
              for (const ev of evidenceItems) byIdNow.set(ev.id, ev);
              const verifiedShasInTx: string[] = [];
              for (const evId of alreadyFrozenIds) {
                const dbEvRow = db
                  .prepare('select id, sha256 from evidence_items where id = ? and external_task_id = ?')
                  .get(evId, row.id) as { id: string; sha256: string } | undefined;
                if (!dbEvRow) {
                  throw new Error(
                    `HANDOFF_EVIDENCE_MISSING: 已冻结的证据记录 '${evId}' 在最终事务中缺失，拒绝完成提交。`,
                  );
                }
                const match = byIdNow.get(evId);
                if (!match || dbEvRow.sha256 !== match.sha256) {
                  throw new Error(
                    `HANDOFF_EVIDENCE_MISMATCH: 已冻结的证据记录 '${evId}' 在最终事务中摘要不匹配，拒绝完成提交。`,
                  );
                }
                verifiedShasInTx.push(dbEvRow.sha256);
                targetEvidenceList.push(match);
              }
              const sortedActualShas = [...new Set(verifiedShasInTx)].sort();
              const sortedExpectedShas = [...uniqueIncomingEvidenceShas].sort();
              if (
                sortedActualShas.length !== sortedExpectedShas.length ||
                sortedActualShas.some((s, idx) => s !== sortedExpectedShas[idx])
              ) {
                throw new Error(
                  `HANDOFF_EVIDENCE_MISMATCH: 已冻结证据集合的 SHA-256 摘要与提交声明不一致，拒绝完成提交。`,
                );
              }
              authoritativeEvidenceItems = targetEvidenceList;
              persistedResult.__verifiedEvidenceIds = alreadyFrozenIds;
            } else {
              for (const ev of evidenceItems) {
                const dbEvRow = db
                  .prepare('select id, sha256 from evidence_items where id = ? and external_task_id = ?')
                  .get(ev.id, row.id) as { id: string; sha256: string } | undefined;
                if (!dbEvRow) {
                  throw new Error(
                    `HANDOFF_EVIDENCE_MISSING: 证据记录 '${ev.id}' 在最终冻结前已缺失，拒绝完成提交。`,
                  );
                }
                if (dbEvRow.sha256 !== ev.sha256) {
                  throw new Error(
                    `HANDOFF_EVIDENCE_MISMATCH: 证据记录 '${ev.id}' 在最终冻结前摘要不匹配，拒绝完成提交。`,
                  );
                }
              }
              persistedResult.__verifiedEvidenceIds = evidenceItems.map((e) => e.id);
              const freezeUpd = db
                .prepare(
                  `update external_tasks
                   set result_json = ?, updated_at = ?
                   where id = ? and status = 'submitted'
                     and coalesce(submitted_at, '') = ?
                     and coalesce(idempotency_key, '') = ?
                     and coalesce(json_extract(result_json, '$.__verifiedSubmissionId'), '') = ?
                     and json_extract(result_json, '$.__verifiedEvidenceIds') is null`,
                )
                .run(
                  JSON.stringify(persistedResult),
                  nowFn().toISOString(),
                  row.id,
                  expectedSubmittedAt ?? '',
                  expectedIdempotencyKey ?? '',
                  expectedSubmissionId ?? '',
                );
              if (freezeUpd.changes !== 1) {
                throw new Error(
                  `HANDOFF_INVALID_STATE: 交接请求 '${input.requestId}' 并发冻结冲突 (changes=${freezeUpd.changes})，拒绝覆盖已有证据清单。`,
                );
              }
            }
            persistedResult.__verifiedEvidenceSha256s = uniqueIncomingEvidenceShas;

            const wb = input.writebackCommit;
            if (wb) {
              const nodeUpd = db
                .prepare(
                  `update nodes
                   set branch_name = ?,
                       commit_sha = ?,
                       remote_base_sha = ?,
                       pending_writeback_job_id = null,
                       updated_at = ?
                   where id = ? and run_id = ?
                     and attempt_generation = ?
                     and pending_writeback_job_id = ?`,
                )
                .run(
                  wb.branchName,
                  wb.headCommitSha,
                  wb.baseCommitSha,
                  completedAt,
                  row.node_id,
                  runId,
                  wb.attemptGeneration,
                  wb.jobId,
                );
              if (nodeUpd.changes !== 1) {
                throw new Error(
                  `WRITEBACK_LOCK_CONFLICT: 节点 '${row.node_id}' 回写锁或执行代次校验失败，已回滚交接提交。`,
                );
              }
            }
            const verUpd = wb
              ? db
                  .prepare(
                    `update external_tasks
                     set status = 'verified', verified_at = ?, updated_at = ?
                     where id = ? and status = 'submitted' and pending_writeback_job_id = ?`,
                  )
                  .run(verifiedAt, verifiedAt, row.id, wb.jobId)
              : db
                  .prepare(
                    `update external_tasks
                     set status = 'verified', verified_at = ?, updated_at = ?
                     where id = ? and status = 'submitted' and pending_writeback_job_id is null
                       and not exists (
                         select 1 from nodes
                         where id = external_tasks.node_id and run_id = external_tasks.run_id
                           and pending_writeback_job_id is not null
                       )`,
                  )
                  .run(verifiedAt, verifiedAt, row.id);
            if (verUpd.changes !== 1) {
              throw new Error('HANDOFF_INVALID_STATE: 交接校验状态变更失败或回写锁归属不匹配。');
            }
            const compUpd = wb
              ? db
                  .prepare(
                    `update external_tasks
                     set status = 'completed',
                         completed_at = ?,
                         pending_writeback_job_id = null,
                         updated_at = ?
                     where id = ? and status = 'verified' and pending_writeback_job_id = ?`,
                  )
                  .run(completedAt, completedAt, row.id, wb.jobId)
              : db
                  .prepare(
                    `update external_tasks
                     set status = 'completed',
                         completed_at = ?,
                         pending_writeback_job_id = null,
                         updated_at = ?
                     where id = ? and status = 'verified' and pending_writeback_job_id is null
                       and not exists (
                         select 1 from nodes
                         where id = external_tasks.node_id and run_id = external_tasks.run_id
                           and pending_writeback_job_id is not null
                       )`,
                  )
                  .run(completedAt, completedAt, row.id);
            if (compUpd.changes !== 1) {
              throw new Error('HANDOFF_INVALID_STATE: 交接完成状态变更失败或回写锁归属不匹配。');
            }
            // R4-03: Reclaim any unselected duplicate evidence rows created under THIS exact submission
            // generation (BOTH UUID-versioned AND legacy `null` `__submissionId`!) once the final frozen
            // `__verifiedEvidenceIds` manifest is committed!
            const finalFrozenIds = Array.isArray(persistedResult.__verifiedEvidenceIds)
              ? (persistedResult.__verifiedEvidenceIds as unknown[]).filter(
                  (id): id is string => typeof id === 'string',
                )
              : [];
            if (finalFrozenIds.length > 0) {
              const frozenIdSet = new Set(finalFrozenIds);
              const genRows = (
                expectedSubmissionId
                  ? db
                      .prepare(
                        `select id from evidence_items
                         where external_task_id = ?
                           and json_extract(metadata_json, '$.__submissionId') = ?`,
                      )
                      .all(row.id, expectedSubmissionId)
                  : db
                      .prepare(
                        `select id from evidence_items
                         where external_task_id = ?
                           and json_extract(metadata_json, '$.__submissionId') is null`,
                      )
                      .all(row.id)
              ) as Array<{ id: string }>;
              const delDup = db.prepare(
                'delete from evidence_items where id = ? and external_task_id = ?',
              );
              for (const gr of genRows) {
                if (!frozenIdSet.has(gr.id)) {
                  delDup.run(gr.id, row.id);
                }
              }
            }
          });
          tx.immediate();
        });
      } catch (commitErr) {
        // Roll back fresh non-idempotent manual submissions (no idempotencyKey!)
        // so an interleaved lock failure NEVER permanently wedges external_tasks in `submitted`!
        // Idempotent submissions (`input.idempotencyKey` present) remain in `submitted` for safe idempotent recovery.
        if (!input.idempotencyKey) {
          await rollbackFreshSubmitted();
        }
        await cleanupUnreferencedNewEvidence();
        throw commitErr;
      }

      // Return ONLY the exact frozen confirmed evidence set (NEVER unfiltered listEvidence which may contain stale/old rows!)
      const finalEvidenceItems = authoritativeEvidenceItems;
      return {
        task: this.getTask(runId, input.requestId)!,
        evidenceItems: finalEvidenceItems,
        idempotentReplay: isNormalSubmittedRecovery || isWritebackSubmittedRecovery,
      };
    },

    async rejectHandoff(runId, input) {
      refreshExpirySync(runId);
      const reason = input.reason.trim();
      if (!reason) {
        throw new Error('HANDOFF_REJECTION_REASON_REQUIRED: 请填写驳回原因。');
      }
      const rows = listRawRows(runId);
      const target = input.requestId
        ? rows.find((r) => r.request_id === input.requestId)
        : rows.find((r) => r.status === 'offered');
      if (!target) {
        throw new Error(`HANDOFF_NOT_FOUND: 未找到可驳回的外部交接任务。`);
      }
      if (target.status !== 'offered') {
        throw new Error(
          `HANDOFF_INVALID_STATE: 交接请求 '${target.request_id}' 当前状态为 '${target.status}'，不可驳回。`,
        );
      }
      if ((target as Record<string, unknown>).pending_writeback_job_id) {
        throw new Error(
          `WRITEBACK_COMMIT_PENDING: 交接请求 '${target.request_id}' 正在执行远端代码回写提交，无法驳回。`,
        );
      }
      const nowIso = nowFn().toISOString();
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const nodeLockRow = db
            .prepare('select pending_writeback_job_id from nodes where id = ? and run_id = ?')
            .get(target.node_id, runId) as { pending_writeback_job_id: string | null } | undefined;
          if (nodeLockRow?.pending_writeback_job_id) {
            throw new Error(
              `WRITEBACK_COMMIT_PENDING: 节点 '${target.node_id}' 正在执行远端回写或 WIP 拉回锁定 (${nodeLockRow.pending_writeback_job_id})，无法驳回交接。`,
            );
          }
          const info = db
            .prepare(
              `update external_tasks
               set status = 'rejected', rejection_reason = ?, updated_at = ?
               where id = ? and status = 'offered' and pending_writeback_job_id is null
                 and not exists (
                   select 1 from nodes
                   where id = external_tasks.node_id and run_id = external_tasks.run_id
                     and pending_writeback_job_id is not null
                 )`,
            )
            .run(reason, nowIso, target.id);
          if (info.changes !== 1) {
            throw new Error(
              `WRITEBACK_COMMIT_PENDING: 交接请求 '${target.request_id}' 已锁定回写或状态已变化，无法驳回。`,
            );
          }
        });
        tx.immediate();
      });
      return this.getTask(runId, target.request_id)!;
    },

    async cancelActiveOffers(runId) {
      const nowIso = nowFn().toISOString();
      return writeQueue.enqueue(() => {
        const info = db
          .prepare(
            `update external_tasks
             set status = 'cancelled', updated_at = ?
             where run_id = ? and status = 'offered' and pending_writeback_job_id is null`,
          )
          .run(nowIso, runId);
        return info.changes;
      });
    },
  };
}

// ── Project-Side Remote Writeback Lock & Single-Tx Atomic Commit ──

export interface AcquireRemoteWritebackLockInput {
  runId: string;
  nodeId: string;
  attemptGeneration: number;
  jobId: string;
  handoffRequestId?: string | null;
  handoffToken?: string | null;
  nowIso?: string;
}

/**
 * Acquires the project-side writeback mutex inside ONE SQLite IMMEDIATE transaction BEFORE Git ref landing:
 * - Verifies Run is non-terminal/non-cancelled, Node is writable & matches `attemptGeneration`
 * - For `handoff_claim`, verifies `external_tasks.request_id = handoffRequestId`, `status = 'offered'`,
 *   `expires_at > now`, timing-safe token match, and binds `external_tasks.pending_writeback_job_id = jobId`
 * - Sets `nodes.pending_writeback_job_id = jobId` so concurrent rework/retry/cancel/expiry are blocked!
 */
/**
 * Shared transactional verification of a handoff offer's full execution identity:
 * verifies `external_tasks` ownership, `offered` state, absence of writeback lock, non-expiry,
 * bound `execution_attempts` row + `attempt_generation`, and cryptographic `handoffToken` match!
 * Reused by BOTH `acquireRemoteWritebackLock` AND Hub poll admission (`assertClaimAllowedByProjectAndBudget`).
 */
export function assertHandoffOfferEligibleInTx(
  db: TekonDatabase,
  input: {
    runId: string;
    nodeId: string;
    requestId: string;
    attemptGeneration: number;
    handoffToken: string | null | undefined;
    jobId?: string | null;
    nowIso?: string;
  },
): { externalTaskId: string } {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const ext = db
    .prepare(
      `select id, node_id, attempt_id, status, handoff_token_sha256, expires_at, pending_writeback_job_id
       from external_tasks where run_id = ? and request_id = ?`,
    )
    .get(input.runId, input.requestId) as
    | {
        id: string;
        node_id: string;
        attempt_id: string;
        status: string;
        handoff_token_sha256: string;
        expires_at: string;
        pending_writeback_job_id: string | null;
      }
    | undefined;
  if (!ext || ext.node_id !== input.nodeId) {
    throw new Error(`WRITEBACK_HANDOFF_INVALID: 找不到匹配的外部交接请求 '${input.requestId}'。`);
  }
  if (ext.pending_writeback_job_id && ext.pending_writeback_job_id !== (input.jobId ?? null)) {
    throw new Error(`WRITEBACK_LOCK_CONFLICT: 交接请求已被任务 '${ext.pending_writeback_job_id}' 锁定。`);
  }
  if (ext.status !== 'offered') {
    throw new Error(
      `WRITEBACK_HANDOFF_INVALID: 交接请求 '${input.requestId}' 状态为 '${ext.status}'，不可接单或回写。`,
    );
  }
  if (nowIso >= ext.expires_at) {
    throw new Error(`WRITEBACK_HANDOFF_INVALID: 交接请求 '${input.requestId}' 已过期。`);
  }
  const attRow = db
    .prepare(
      `select id, attempt_generation from execution_attempts
       where id = ? and run_id = ? and node_id = ?`,
    )
    .get(ext.attempt_id, input.runId, input.nodeId) as
    | { id: string; attempt_generation: number | null }
    | undefined;
  if (!attRow || Number(attRow.attempt_generation ?? 1) !== input.attemptGeneration) {
    throw new Error(
      `WRITEBACK_STALE_GENERATION: 交接请求关联执行记录 '${ext.attempt_id}' 缺失或代次不匹配，拒绝接单或锁定。`,
    );
  }
  if (typeof input.handoffToken !== 'string' || !input.handoffToken.trim()) {
    throw new Error('WRITEBACK_HANDOFF_INVALID: 缺少必需的交接令牌，拒绝接单或锁定。');
  }
  const providedHash = Buffer.from(sha256Hex(input.handoffToken), 'hex');
  const expectedHash = Buffer.from(ext.handoff_token_sha256, 'hex');
  if (
    providedHash.length !== expectedHash.length ||
    !timingSafeEqual(providedHash, expectedHash)
  ) {
    throw new Error('WRITEBACK_HANDOFF_INVALID: 交接令牌校验失败。');
  }
  return { externalTaskId: ext.id };
}

export function acquireRemoteWritebackLock(
  db: TekonDatabase,
  input: AcquireRemoteWritebackLockInput & {
    expectedRunExecutionEpoch?: number | null;
    managedBy?: 'manual' | 'engine';
  },
): { locked: true; externalTaskId: string | null } {
  const tx = db.transaction(() => {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const run = db
      .prepare(
        `select id, status, user_pause_active, budget_stop_active, quarantine_reason,
                merge_conflict_json, coalesce(run_execution_epoch, 1) as run_execution_epoch
         from workflow_instances where id = ?`,
      )
      .get(input.runId) as
      | {
          id: string;
          status: string;
          user_pause_active: number | null;
          budget_stop_active: number | null;
          quarantine_reason: string | null;
          merge_conflict_json: string | null;
          run_execution_epoch: number;
        }
      | undefined;
    if (!run) {
      throw new Error(`TASK_NOT_FOUND: 找不到项目运行 '${input.runId}'。`);
    }
    if (run.status === 'cancelled' || run.status === 'passed' || run.status === 'failed') {
      throw new Error(`WRITEBACK_RUN_TERMINAL: 运行 '${input.runId}' 已处于终态 (${run.status})，拒绝回写落地。`);
    }
    const node = db
      .prepare(
        `select id, workspace, attempt_generation, pending_writeback_job_id,
                active_owner_kind, active_worker_job_id
         from nodes where id = ? and run_id = ?`,
      )
      .get(input.nodeId, input.runId) as
      | {
          id: string;
          workspace: string;
          attempt_generation: number;
          pending_writeback_job_id: string | null;
          active_owner_kind: string | null;
          active_worker_job_id: string | null;
        }
      | undefined;
    if (!node) {
      throw new Error(`NODE_NOT_FOUND: 找不到节点 '${input.nodeId}'。`);
    }
    // Distinguish first-time writeback lock acquisition from idempotent recovery of an already-acquired lock (closes B-MF-31 / C-MF-20!)
    const isFirstTimeAcquisition = node.pending_writeback_job_id !== input.jobId;
    if (isFirstTimeAcquisition) {
      if (run.quarantine_reason !== null) {
        throw new Error(
          `WRITEBACK_RUN_QUARANTINED: 运行 '${input.runId}' 处于取证隔离状态 (${run.quarantine_reason})，拒绝开启新回写。`,
        );
      }
      if (Number(run.user_pause_active ?? 0) === 1) {
        throw new Error(
          `WRITEBACK_RUN_PAUSED: 运行 '${input.runId}' 处于人工暂停状态，拒绝开启新回写。`,
        );
      }
      if (Number(run.budget_stop_active ?? 0) === 1) {
        throw new Error(
          `WRITEBACK_BUDGET_STOPPED: 运行 '${input.runId}' 处于预算停机状态，拒绝开启新回写。`,
        );
      }
      if (run.merge_conflict_json !== null) {
        throw new Error(
          `WRITEBACK_MERGE_CONFLICT_PENDING: 运行 '${input.runId}' 存在未决的合并冲突意图，拒绝开启新回写。`,
        );
      }
      if (
        input.expectedRunExecutionEpoch != null &&
        Number(run.run_execution_epoch) !== input.expectedRunExecutionEpoch
      ) {
        throw new Error(
          `WRITEBACK_EPOCH_STALE: 回写执行代次 (${input.expectedRunExecutionEpoch}) 与项目当前 epoch (${run.run_execution_epoch}) 不一致，拒绝开启新回写。`,
        );
      }
      if (
        input.managedBy === 'engine' &&
        (node.active_owner_kind !== 'remote_engine' || node.active_worker_job_id !== input.jobId)
      ) {
        throw new Error(
          `WRITEBACK_OWNERSHIP_STALE: 引擎任务 '${input.jobId}' 不再持有节点 '${input.nodeId}' 所有权，拒绝开启新回写。`,
        );
      }
    }
    if (node.workspace === 'none') {
      throw new Error(`WRITEBACK_READONLY_FORBIDDEN: 只读节点 '${input.nodeId}' 禁止代码回写。`);
    }
    if (Number(node.attempt_generation) !== input.attemptGeneration) {
      throw new Error(
        `WRITEBACK_STALE_GENERATION: 节点 '${input.nodeId}' 执行代次已变更为 ${node.attempt_generation}（任务冻结代次 ${input.attemptGeneration}），拒绝回写。`,
      );
    }
    if (node.pending_writeback_job_id && node.pending_writeback_job_id !== input.jobId) {
      throw new Error(
        `WRITEBACK_LOCK_CONFLICT: 节点 '${input.nodeId}' 正由任务 '${node.pending_writeback_job_id}' 执行回写。`,
      );
    }
    // Bidirectional exclusion: refuse node writeback lock while an ordinary (non-writeback)
    // handoff for this node is actively in `submitted` state!
    const activeSubmittedHandoff = db
      .prepare(
        `select id, request_id, pending_writeback_job_id from external_tasks
         where run_id = ? and node_id = ? and status = 'submitted'
         limit 1`,
      )
      .get(input.runId, input.nodeId) as
      | { id: string; request_id: string; pending_writeback_job_id: string | null }
      | undefined;
    if (
      activeSubmittedHandoff &&
      activeSubmittedHandoff.pending_writeback_job_id !== input.jobId
    ) {
      throw new Error(
        `WRITEBACK_LOCK_CONFLICT: 节点 '${input.nodeId}' 存在正在提交中的普通交接 '${activeSubmittedHandoff.request_id}'，禁止并发获取回写锁。`,
      );
    }

    let externalTaskId: string | null = null;
    if (input.handoffRequestId) {
      const checked = assertHandoffOfferEligibleInTx(db, {
        runId: input.runId,
        nodeId: input.nodeId,
        requestId: input.handoffRequestId,
        attemptGeneration: input.attemptGeneration,
        handoffToken: input.handoffToken,
        jobId: input.jobId,
        nowIso,
      });
      const extLockUpd = db
        .prepare(
          `update external_tasks
           set pending_writeback_job_id = ?, updated_at = ?
           where id = ? and status = 'offered' and expires_at > ?
             and (pending_writeback_job_id is null or pending_writeback_job_id = ?)`,
        )
        .run(input.jobId, nowIso, checked.externalTaskId, nowIso, input.jobId);
      if (extLockUpd.changes !== 1) {
        throw new Error(`WRITEBACK_LOCK_CONFLICT: 交接请求 '${input.handoffRequestId}' 锁定失败。`);
      }
      externalTaskId = checked.externalTaskId;
    }

    const nodeLockUpd = db
      .prepare(
        `update nodes
         set pending_writeback_job_id = ?, updated_at = ?
         where id = ? and run_id = ? and attempt_generation = ?
           and (pending_writeback_job_id is null or pending_writeback_job_id = ?)`,
      )
      .run(input.jobId, nowIso, input.nodeId, input.runId, input.attemptGeneration, input.jobId);
    if (nodeLockUpd.changes !== 1) {
      throw new Error(`WRITEBACK_LOCK_CONFLICT: 节点 '${input.nodeId}' 回写锁定失败。`);
    }

    return { locked: true as const, externalTaskId };
  });
  return tx.immediate();
}

export function releaseRemoteWritebackLock(
  db: TekonDatabase,
  input: { runId: string; nodeId: string; jobId: string },
): void {
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare(
      `update nodes
       set pending_writeback_job_id = null, updated_at = ?
       where id = ? and run_id = ? and pending_writeback_job_id = ?`,
    ).run(nowIso, input.nodeId, input.runId, input.jobId);
    db.prepare(
      `update external_tasks
       set pending_writeback_job_id = null, updated_at = ?
       where run_id = ? and node_id = ? and pending_writeback_job_id = ?`,
    ).run(nowIso, input.runId, input.nodeId, input.jobId);
  });
  tx.immediate();
}

/**
 * Atomically records the landed Git branch/commit/baseSha on `nodes`,
 * completes any bound `external_tasks` handoff inside the SAME SQLite IMMEDIATE transaction,
 * and releases `pending_writeback_job_id` ONLY when both succeed!
 */
export function commitRemoteNodeWritebackAndHandoff(
  db: TekonDatabase,
  input: {
    runId: string;
    nodeId: string;
    branchName: string;
    baseCommitSha: string;
    headCommitSha: string;
    attemptGeneration: number;
    jobId: string;
    handoff?: {
      requestId: string;
      idempotencyKey: string;
      summary: string;
      documentContent?: string;
      executorIdentity?: string;
    } | null;
    nowIso?: string;
  },
): { committed: true; handoffCompleted: boolean } {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = db.transaction(() => {
    const node = db
      .prepare(
        `select id, attempt_generation, pending_writeback_job_id, branch_name, commit_sha, remote_base_sha
         from nodes where id = ? and run_id = ?`,
      )
      .get(input.nodeId, input.runId) as
      | {
          id: string;
          attempt_generation: number;
          pending_writeback_job_id: string | null;
          branch_name: string | null;
          commit_sha: string | null;
          remote_base_sha: string | null;
        }
      | undefined;
    if (!node) {
      throw new Error(`NODE_NOT_FOUND: 找不到节点 '${input.nodeId}'。`);
    }
    // ALWAYS enforce frozen `attempt_generation` BEFORE checking `isExactNodeReplay` so a stale
    // job from generation 1 can NEVER confirm completion after the node reworked to generation 2!
    if (Number(node.attempt_generation) !== input.attemptGeneration) {
      throw new Error('WRITEBACK_STALE_GENERATION: 节点代次已变化，拒绝写入或确认旧代次提交记录。');
    }
    const isExactNodeReplay =
      node.pending_writeback_job_id === null &&
      node.branch_name === input.branchName &&
      node.commit_sha === input.headCommitSha &&
      node.remote_base_sha === input.baseCommitSha;
    if (!isExactNodeReplay) {
      if (node.pending_writeback_job_id !== input.jobId) {
        throw new Error(
          `WRITEBACK_LOCK_CONFLICT: 节点 '${input.nodeId}' 未持有匹配任务 '${input.jobId}' 的回写锁（当前='${node.pending_writeback_job_id ?? 'none'}'）。`,
        );
      }
    }

    let handoffCompleted = false;
    if (input.handoff) {
      const ext = db
        .prepare(
          `select id, status, idempotency_key, result_json, pending_writeback_job_id
           from external_tasks where run_id = ? and request_id = ? and node_id = ?`,
        )
        .get(input.runId, input.handoff.requestId, input.nodeId) as
        | {
            id: string;
            status: string;
            idempotency_key: string | null;
            result_json: string | null;
            pending_writeback_job_id: string | null;
          }
        | undefined;
      if (!ext) {
        throw new Error(
          `WRITEBACK_HANDOFF_INVALID: 找不到匹配的外部交接请求 '${input.handoff.requestId}'。`,
        );
      }
      if (ext.status === 'completed' && ext.idempotency_key === input.handoff.idempotencyKey) {
        let boundJobOk = false;
        if (ext.result_json) {
          try {
            const parsedExt = JSON.parse(ext.result_json) as Record<string, unknown>;
            boundJobOk = parsedExt.__verifiedWritebackJobId === input.jobId;
          } catch {
            boundJobOk = false;
          }
        }
        if (!boundJobOk) {
          throw new Error(
            `WRITEBACK_HANDOFF_INVALID: 已完成交接 '${input.handoff.requestId}' 未绑定当前回写任务 '${input.jobId}'，拒绝伪幂等确认。`,
          );
        }
        handoffCompleted = true;
        db.prepare(
          `update external_tasks set pending_writeback_job_id = null, updated_at = ?
           where id = ? and pending_writeback_job_id = ?`,
        ).run(nowIso, ext.id, input.jobId);
      } else if (ext.status === 'offered') {
        if (ext.pending_writeback_job_id !== input.jobId) {
          throw new Error(
            `WRITEBACK_LOCK_CONFLICT: 交接请求 '${input.handoff.requestId}' 未持有匹配任务 '${input.jobId}' 的回写锁。`,
          );
        }
        const verifiedDoc = input.handoff.documentContent?.trim();
        if (verifiedDoc) {
          const docSecrets = scanTextForSecrets(verifiedDoc, 'handoff.documentContent');
          if (docSecrets.length > 0) {
            throw new Error(
              `HANDOFF_SECRET_DETECTED: 交接正文检测到敏感凭据 (${docSecrets[0]!.ruleId})，已拒收。`,
            );
          }
        }
        const safeSummary = redactSecrets(input.handoff.summary).content.slice(0, 2000);
        const persistedResult: Record<string, unknown> = {
          __verifiedArtifactId: `artifact_ext_${ext.id}`,
          __verifiedHasDocumentContent: Boolean(verifiedDoc),
          __verifiedWritebackJobId: input.jobId,
          ...(verifiedDoc ? { __verifiedDocumentContent: verifiedDoc } : {}),
          writebackBranch: input.branchName,
          writebackCommitSha: input.headCommitSha,
          writebackBaseSha: input.baseCommitSha,
        };
        const extUpd = db
          .prepare(
            `update external_tasks
             set status = 'completed',
                 executor_identity = ?,
                 idempotency_key = ?,
                 summary = ?,
                 result_json = ?,
                 submitted_at = coalesce(submitted_at, ?),
                 verified_at = coalesce(verified_at, ?),
                 completed_at = coalesce(completed_at, ?),
                 pending_writeback_job_id = null,
                 updated_at = ?
             where id = ? and status = 'offered' and pending_writeback_job_id = ?`,
          )
          .run(
            input.handoff.executorIdentity?.trim() || 'remote-worker',
            input.handoff.idempotencyKey,
            safeSummary,
            JSON.stringify(persistedResult),
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            ext.id,
            input.jobId,
          );
        if (extUpd.changes !== 1) {
          throw new Error('WRITEBACK_LOCK_CONFLICT: 交接原子提交未命中，已回滚。');
        }
        handoffCompleted = true;
      } else {
        throw new Error(
          `WRITEBACK_HANDOFF_INVALID: 交接请求 '${input.handoff.requestId}' 状态为 '${ext.status}' 且幂等键不匹配，已回滚。`,
        );
      }
    }

    if (!isExactNodeReplay) {
      const nodeUpd = db
        .prepare(
          `update nodes
           set branch_name = ?,
               commit_sha = ?,
               remote_base_sha = ?,
               pending_writeback_job_id = null,
               updated_at = ?
           where id = ? and run_id = ? and attempt_generation = ? and pending_writeback_job_id = ?`,
        )
        .run(
          input.branchName,
          input.headCommitSha,
          input.baseCommitSha,
          nowIso,
          input.nodeId,
          input.runId,
          input.attemptGeneration,
          input.jobId,
        );
      if (nodeUpd.changes !== 1) {
        throw new Error('WRITEBACK_LOCK_CONFLICT: 节点回写提交未命中锁，已回滚整个事务。');
      }
    }

    return { committed: true as const, handoffCompleted };
  });
  return tx.immediate();
}

/**
 * Sweeps orphaned project-side `pending_writeback_job_id` locks whose Hub Job
 * is no longer in an active commit state (`pending`/`project_recorded`) or no longer exists.
 */
export function sweepOrphanedProjectWritebackLocks(
  db: TekonDatabase,
  isHubJobCommitActive: (jobId: string) => boolean,
): { releasedNodeLocks: number; releasedHandoffLocks: number } {
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const lockedNodes = db
      .prepare('select id, run_id, pending_writeback_job_id from nodes where pending_writeback_job_id is not null')
      .all() as Array<{ id: string; run_id: string; pending_writeback_job_id: string }>;
    let releasedNodeLocks = 0;
    for (const n of lockedNodes) {
      if (!isHubJobCommitActive(n.pending_writeback_job_id)) {
        const r = db
          .prepare(
            `update nodes set pending_writeback_job_id = null, updated_at = ?
             where id = ? and run_id = ? and pending_writeback_job_id = ?`,
          )
          .run(nowIso, n.id, n.run_id, n.pending_writeback_job_id);
        releasedNodeLocks += r.changes;
      }
    }

    const lockedExts = db
      .prepare('select id, pending_writeback_job_id from external_tasks where pending_writeback_job_id is not null')
      .all() as Array<{ id: string; pending_writeback_job_id: string }>;
    let releasedHandoffLocks = 0;
    for (const e of lockedExts) {
      if (!isHubJobCommitActive(e.pending_writeback_job_id)) {
        const r = db
          .prepare(
            `update external_tasks set pending_writeback_job_id = null, updated_at = ?
             where id = ? and pending_writeback_job_id = ?`,
          )
          .run(nowIso, e.id, e.pending_writeback_job_id);
        releasedHandoffLocks += r.changes;
      }
    }

    return { releasedNodeLocks, releasedHandoffLocks };
  });
  return tx.immediate();
}
