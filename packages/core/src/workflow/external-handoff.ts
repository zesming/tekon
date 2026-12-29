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

    return rows.map((r) => ({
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
      metadata: (() => {
        try {
          return JSON.parse(r.metadata_json) as Record<string, unknown>;
        } catch {
          return {};
        }
      })(),
      createdAt: r.created_at,
    }));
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
      }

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
      return { item, buffer: readFileSync(abs) };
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
  }): Promise<{
    task: ExternalTaskRecord;
    handoffToken: string;
    copyablePrompt: string;
  }>;
  getTask(runId: string, requestId: string): ExternalTaskRecord | null;
  getActiveOffer(runId: string): ExternalHandoffView | null;
  listTasks(runId: string): ExternalTaskRecord[];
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
       where run_id = ? and status = 'offered' and expires_at < ?`,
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
        return {
          task: mapRow(row),
          evidenceItems: evidenceStore.listEvidence(runId, row.id),
          idempotentReplay: true,
        };
      }

      // 3. State & expiry guards (check non-offered status first so completed/rejected never report expired)
      if (row.status === 'expired') {
        throw new Error(
          `HANDOFF_EXPIRED: 外部交接请求 '${input.requestId}' 已于 ${row.expires_at} 过期。`,
        );
      }
      if (row.status !== 'offered') {
        throw new Error(
          `HANDOFF_INVALID_STATE: 交接请求 '${input.requestId}' 当前状态为 '${row.status}'，不可重复回传。`,
        );
      }
      if (nowFn().toISOString() > row.expires_at) {
        const nowIso = nowFn().toISOString();
        await writeQueue.enqueue(() => {
          db.prepare(
            `update external_tasks set status = 'expired', updated_at = ? where id = ? and status = 'offered'`,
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
      // MF-18: Pre-allocate a deterministic, task-scoped artifact ID at submission time so
      // writeArtifact() + crash-recovery replays are 100% idempotent with zero clock dependency
      // and zero two-step write-back window!
      const persistedResult: Record<string, unknown> = {
        ...sanitizedUserResult,
        __verifiedArtifactId: `artifact_ext_${row.id}`,
        __verifiedHasDocumentContent: Boolean(verifiedDoc),
        ...(verifiedDoc ? { __verifiedDocumentContent: verifiedDoc } : {}),
      };
      const submittedAt = nowFn().toISOString();
      await writeQueue.enqueue(() => {
        const info = db
          .prepare(
            `update external_tasks
             set status = 'submitted',
                 executor_identity = ?,
                 idempotency_key = ?,
                 summary = ?,
                 result_json = ?,
                 submitted_at = ?,
                 updated_at = ?
             where id = ? and status = 'offered'`,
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
            `HANDOFF_INVALID_STATE: 交接请求 '${input.requestId}' 状态已并发变化。`,
          );
        }
      });

      const evidenceItems: EvidenceItemRecord[] = [];
      try {
        for (const p of input.evidencePaths ?? []) {
          evidenceItems.push(
            await evidenceStore.storeFromFile({
              runId,
              nodeId: row.node_id,
              externalTaskId: row.id,
              sourcePath: p,
            }),
          );
        }
        for (const b of input.evidenceBuffers ?? []) {
          evidenceItems.push(
            await evidenceStore.storeFromBuffer({
              runId,
              nodeId: row.node_id,
              externalTaskId: row.id,
              kind: b.kind,
              title: b.title,
              filename: b.filename,
              mimeType: b.mimeType,
              buffer: b.buffer,
            }),
          );
        }
      } catch (err) {
        // MF-2: Roll back to 'offered' on ingestion failure so task never deadlocks in 'submitted'
        await writeQueue.enqueue(() => {
          db.prepare(
            `update external_tasks
             set status = 'offered',
                 executor_identity = null,
                 idempotency_key = null,
                 summary = null,
                 result_json = null,
                 submitted_at = null,
                 updated_at = ?
             where id = ? and status = 'submitted'`,
          ).run(nowFn().toISOString(), row.id);
        });
        throw err;
      }

      const verifiedAt = nowFn().toISOString();
      const completedAt = nowFn().toISOString();
      await writeQueue.enqueue(() => {
        db.prepare(
          `update external_tasks
           set status = 'verified', verified_at = ?, updated_at = ?
           where id = ? and status = 'submitted'`,
        ).run(verifiedAt, verifiedAt, row.id);
        db.prepare(
          `update external_tasks
           set status = 'completed', completed_at = ?, updated_at = ?
           where id = ? and status = 'verified'`,
        ).run(completedAt, completedAt, row.id);
      });

      return {
        task: this.getTask(runId, input.requestId)!,
        evidenceItems,
        idempotentReplay: false,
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
      const nowIso = nowFn().toISOString();
      await writeQueue.enqueue(() => {
        db.prepare(
          `update external_tasks
           set status = 'rejected', rejection_reason = ?, updated_at = ?
           where id = ? and status = 'offered'`,
        ).run(reason, nowIso, target.id);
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
             where run_id = ? and status = 'offered'`,
          )
          .run(nowIso, runId);
        return info.changes;
      });
    },
  };
}
