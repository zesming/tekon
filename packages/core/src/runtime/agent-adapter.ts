import type { ArtifactStore } from '../artifact/store.js';
import { redactSecrets } from '../security/secrets.js';
import type { TrustedMcpEntry } from '../tools/mcp-registry.js';
import type {
  AgentAdapterConfig,
  CommandPolicy,
  RunContext,
  WorktreeLease,
} from '../types/config.js';
import type {
  Artifact,
  ArtifactType,
  Node,
  NodeStatus,
  Role,
} from '../types/domain.js';
import { artifactTypeSchema } from '../types/domain.js';

export interface RoleConfig {
  role: Role;
  name?: string;
}

/**
 * PD-10：角色级 provider 覆盖，来自角色 agent.yaml 的 driver/model/effort。
 * 经 AgentRunInput 逐节点传入，由具体适配器翻译成 harness 参数；适配器
 * 无法 honor 某个字段时必须显式报错，不得静默丢弃。
 */
export interface RoleProviderOverrides {
  model?: string;
  effort?: string;
}

export interface OutputStreamLine {
  stream: 'stdout' | 'stderr';
  line: string;
  timestamp: string;
}

export interface AgentRunInput {
  roleConfig: RoleConfig;
  prompt: string;
  worktreeLease: WorktreeLease;
  outputDir: string;
  commandPolicy: CommandPolicy;
  runContext: RunContext;
  nodeInputs?: Node['inputs'];
  nodeDependencies?: string[];
  deliveryRef?: string;
  priorNodes?: Array<{
    id: string;
    role: Role;
    status: NodeStatus;
    outputs?: Node['outputs'];
    gates?: Node['gates'];
  }>;
  artifactStore?: ArtifactStore;
  requiredArtifactTypes?: ArtifactType[];
  /**
   * 取消信号（阶段 1 取消传播链，设计 §2.8）。adapter 应在信号 abort 时
   * 尽快中断子进程并返回 `cancelled: true` 的结果。
   */
  signal?: AbortSignal;
  /**
   * PD-10：本节点角色声明的 provider 覆盖（model/effort）。run 级 adapter
   * 在构建子进程命令时按自身能力翻译；无法 honor 时显式拒绝。
   */
  providerOverrides?: RoleProviderOverrides;
  /** 同角色回访时由受控上下文管理器传入的原生会话 ID。 */
  resumeThreadId?: string;
  /** 当 resumeThreadId 失效回退为无状态会话时使用的完整前缀 Prompt（MF-1）。 */
  fallbackPrompt?: string;
  /** 节流流式输出行回调，用于驱动实时进度与私有日志归档。 */
  onOutputLine?: (event: OutputStreamLine) => void;
  /** 原始流式输出活跃信号（即使尚未收到完整换行，也用于保活防误判无进展）。 */
  onOutputActivity?: () => void;
  /** 通用线性节点允许在无 artifact-manifest.json 时降级从助手输出提取结论。 */
  allowGeneralFallback?: boolean;
  /** 当节点 workspace='none' 时强制启用只读沙箱（Codex --sandbox read-only / Claude 禁用写工具）。 */
  readOnlyWorkspace?: boolean;
  /** M1a (D2): 受控动态挂载的受信 MCP 服务器清单（已通过信任表与只读安全校验）。 */
  mountedMcps?: TrustedMcpEntry[];
  /** M3 (#14): 流式执行器在 turn 进行中注册实时 mid-turn steer 回调，返回注销函数。 */
  onRegisterLiveSteer?: (deliver: (instruction: string) => Promise<boolean>) => () => void;
  /** Optional pre-flight hook invoked BEFORE an adapter executes a stateless session-resume fallback call, carrying first-attempt usage if available. */
  onBeforeFallbackInvocation?: (firstAttempt?: {
    tokenUsage?: AgentRunResult['tokenUsage'];
    exitCode?: number | null;
  }) => void | Promise<void>;
  /**
   * Optional atomic launch barrier invoked by adapters right at the irrevocable command launch
   * boundary (after any async preflight such as capability probes). Returning `{ admitted: false }`
   * aborts launch before spawning the underlying command so concurrent pause/cancel cannot race.
   */
  runWithLaunchBarrier?: <T>(
    launch: () => T,
  ) => Promise<{ admitted: true; result: T } | { admitted: false }>;
}

/**
 * A bounded, redaction-safe reason for a provider run that reached the
 * adapter boundary but cannot be accepted as successful.  Keep the
 * structured fields small and stable: durable events and node interruption
 * audits must explain the failure without persisting provider output.
 */
export type AgentRunDiagnosticCode =
  | 'artifact-manifest-missing'
  | 'artifact-manifest-invalid-json'
  | 'artifact-manifest-schema-invalid'
  | 'artifact-manifest-invalid-path'
  | 'rate-limited'
  | 'provider-unavailable'
  | 'network-unreachable'
  | 'model-unavailable'
  | 'artifact-manifest-unreadable'
  | 'artifact-file-missing'
  | 'artifact-file-invalid-json'
  | 'artifact-file-schema-invalid'
  | 'artifact-file-invalid-path'
  | 'artifact-file-unreadable'
  | 'required-artifacts-missing'
  // Provider process outcomes (classified in provider-diagnostics.ts).
  | 'not-installed'
  | 'not-authenticated'
  | 'invalid-config'
  | 'exit-nonzero'
  | 'timeout'
  | 'cancelled'
  | 'interrupted'
  | 'approval-blocked'
  /** A custom adapter reported a code Tekon does not know. */
  | 'unclassified';

/**
 * Non-mutating error wrapper preserving observed Provider `tokenUsage` even when the
 * underlying post-exec failure is a frozen Error (`Object.freeze`) or primitive value (R4-17).
 */
export class AgentPostExecError extends Error {
  readonly tokenUsage?: AgentRunResult['tokenUsage'];
  override readonly cause: unknown;

  constructor(cause: unknown, tokenUsage?: AgentRunResult['tokenUsage']) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = cause instanceof Error ? cause.name : 'AgentPostExecError';
    this.cause = cause;
    this.tokenUsage = tokenUsage;
  }
}

/**
 * Shared post-exec token usage extractor for ALL adapter execution call sites
 * (both `runAgentWithStepEvents` and Workbench direct execution paths).
 * Safely reads preserved `tokenUsage` from `AgentPostExecError` or error objects
 * without mutating frozen errors or dropping known consumption.
 */
export function extractTokenUsageFromError(
  error: unknown,
): AgentRunResult['tokenUsage'] | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const raw = (
    error as {
      tokenUsage?: {
        inputTokens?: unknown;
        outputTokens?: unknown;
        cachedInputTokens?: unknown;
        cachedTokens?: unknown;
        cacheWriteTokens?: unknown;
        totalInputTokens?: unknown;
        cacheReusePercent?: unknown;
        costUsd?: unknown;
      };
    }
  ).tokenUsage;
  if (!raw || typeof raw !== 'object') return undefined;
  if (
    typeof raw.inputTokens !== 'number' ||
    !Number.isFinite(raw.inputTokens) ||
    typeof raw.outputTokens !== 'number' ||
    !Number.isFinite(raw.outputTokens)
  ) {
    return undefined;
  }
  const cachedInputTokens =
    typeof raw.cachedInputTokens === 'number' && Number.isFinite(raw.cachedInputTokens)
      ? raw.cachedInputTokens
      : typeof raw.cachedTokens === 'number' && Number.isFinite(raw.cachedTokens)
        ? raw.cachedTokens
        : undefined;
  const cacheWriteTokens =
    typeof raw.cacheWriteTokens === 'number' && Number.isFinite(raw.cacheWriteTokens)
      ? raw.cacheWriteTokens
      : undefined;
  const totalInputTokens =
    typeof raw.totalInputTokens === 'number' && Number.isFinite(raw.totalInputTokens)
      ? raw.totalInputTokens
      : undefined;
  const cacheReusePercent =
    typeof raw.cacheReusePercent === 'number' && Number.isFinite(raw.cacheReusePercent)
      ? raw.cacheReusePercent
      : undefined;
  const costUsd =
    typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd) ? raw.costUsd : undefined;
  return {
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
    ...(cacheReusePercent !== undefined ? { cacheReusePercent } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

export interface AgentRunDiagnostic {
  code: AgentRunDiagnosticCode;
  message: string;
  /** One next step for the user, e.g. how to log in or what to fix. */
  hint?: string;
  artifactType?: ArtifactType;
  /** Display-safe relative artifact or manifest path. */
  path?: string;
  /** Display-safe schema field path, when a schema issue identifies one. */
  field?: string;
  /** Structured timeout subtype (`timeout` vs `no-progress`) when `code === 'timeout'`. */
  timeoutReason?: 'timeout' | 'no-progress';
  /** Redacted, untruncated diagnostic reason for authoritative failure classification before display clipping (ONLY from failure-attributable protocolError or stderr, NEVER ordinary stdout). */
  rawReason?: string;
  /** Pre-computed authoritative control-plane diagnostic code classified on full untruncated failure signals BEFORE any length clipping. */
  authoritativeCode?: string;
  /** True when `message` fell back to display-only ordinary stdout (no structured protocolError and no stderr); MUST NOT be used for retry/failover classification. */
  messageIsStdoutFallback?: boolean;
}

const MAX_AGENT_DIAGNOSTIC_MESSAGE_CHARS = 500;
const MAX_AGENT_DIAGNOSTIC_FIELD_CHARS = 160;
const AGENT_RUN_DIAGNOSTIC_CODES = new Set<AgentRunDiagnosticCode>([
  'artifact-manifest-missing',
  'artifact-manifest-invalid-json',
  'artifact-manifest-schema-invalid',
  'artifact-manifest-invalid-path',
  'artifact-manifest-unreadable',
  'artifact-file-missing',
  'artifact-file-invalid-json',
  'artifact-file-schema-invalid',
  'artifact-file-invalid-path',
  'artifact-file-unreadable',
  'required-artifacts-missing',
  'not-installed',
  'not-authenticated',
  'invalid-config',
  'exit-nonzero',
  'timeout',
  'cancelled',
  'interrupted',
  'approval-blocked',
  'unclassified',
]);

/** Keep custom adapter diagnostics safe before they enter durable events. */
export function sanitizeAgentRunDiagnostic(
  diagnostic: AgentRunDiagnostic | undefined,
): AgentRunDiagnostic | undefined {
  if (!diagnostic) return undefined;
  const code = AGENT_RUN_DIAGNOSTIC_CODES.has(diagnostic.code)
    ? diagnostic.code
    : 'unclassified';
  const artifactType = artifactTypeSchema.safeParse(diagnostic.artifactType);
  return {
    code,
    message: boundRedactedText(
      diagnostic.message,
      MAX_AGENT_DIAGNOSTIC_MESSAGE_CHARS,
    ),
    ...(diagnostic.hint
      ? { hint: boundRedactedText(diagnostic.hint, MAX_AGENT_DIAGNOSTIC_MESSAGE_CHARS) }
      : {}),
    ...(artifactType.success ? { artifactType: artifactType.data } : {}),
    ...(diagnostic.path
      ? { path: boundRedactedText(diagnostic.path) }
      : {}),
    ...(diagnostic.field
      ? { field: boundRedactedText(diagnostic.field) }
      : {}),
    ...(diagnostic.timeoutReason === 'timeout' || diagnostic.timeoutReason === 'no-progress'
      ? { timeoutReason: diagnostic.timeoutReason }
      : {}),
  };
}

function boundRedactedText(
  value: string,
  max = MAX_AGENT_DIAGNOSTIC_FIELD_CHARS,
): string {
  const redacted = redactSecrets(String(value)).content;
  return redacted.length > max
    ? `${redacted.slice(0, Math.max(0, max - 1))}…`
    : redacted;
}

export interface AgentRunResult {
  provider: 'mock' | 'claude-code' | 'codex' | 'agy' | 'acp' | 'dsh-headless' | 'custom';
  exitCode: number | null;
  durationMs: number;
  outputFiles: string[];
  artifacts?: Artifact[];
  /** Final assistant prose when the provider exposes a documented boundary. */
  assistantText?: string;
  timedOut?: boolean;
  /** adapter 因 signal abort 提前返回时置 true（exitCode 为 null）。 */
  cancelled?: boolean;
  /** Structured, redaction-safe reason for an adapter-level failure. */
  diagnostic?: AgentRunDiagnostic;
  /** Provider 返回的原生会话/线程 ID（用于同角色回访续接）。 */
  providerThreadId?: string;
  /** 当原生会话续接失败并自动降级为前缀重放时置 true。 */
  sessionResumeFallback?: boolean;
  /** 节点结束后提炼的交接摘要（handoff.json 或助手正文首段）。 */
  handoffBrief?: string;
  /** 节点执行期间采集的私有过程摘要行（归档至 private_trace）。 */
  traceLines?: string[];
  tokenUsage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    cacheWriteTokens?: number;
    outputTokens?: number;
    totalInputTokens?: number;
    cacheReusePercent?: number;
    costUsd?: number;
  };
}

export interface AgentAdapter {
  /** Authoritative provider/driver identifier for billing & budget identity. */
  providerName?: string;
  runAgent(input: AgentRunInput): Promise<AgentRunResult>;
}

export type NetworkEnforcement =
  | 'declared'
  | 'provider-enforced'
  | 'os-enforced';

export interface NetworkCapabilityEvidence {
  mode: 'disabled' | 'restricted' | 'enabled';
  enforcement: NetworkEnforcement;
  allowHosts: string[];
  evidence: string[];
}

export interface ProviderCapabilityMapping {
  sandbox: string;
  approval: string;
  filesystemScope: string[];
  network: NetworkCapabilityEvidence;
  toolAllow: string[];
  toolDeny: string[];
}

export function assertAgentProviderCapabilities(
  config: AgentAdapterConfig,
): ProviderCapabilityMapping {
  const candidate = config;

  if (candidate.provider === 'mock') {
    return {
      sandbox: 'in-process',
      approval: 'not-required',
      filesystemScope: [],
      network: {
        mode: 'disabled',
        enforcement: 'declared',
        allowHosts: [],
        evidence: ['mock provider does not spawn a child process'],
      },
      toolAllow: [],
      toolDeny: [],
    };
  }

  if (!candidate.permissionProfile) {
    throw new Error('permission profile is required for real agent providers');
  }

  const profile = candidate.permissionProfile;
  const allow = profile.tools?.allow ?? [];
  const deny = profile.tools?.deny ?? [];
  const network = profile.network;
  // Network egress must be provably contained (disabled/restricted) for every
  // provider — EXCEPT a dsh-headless config that has explicitly acknowledged
  // unrestricted egress (phase 5b, design §17 decision 3 / §18.1). dsh's
  // sandbox governs file effects only; no flag/env can disable network, so an
  // honest declaration is `enabled`. We accept that ONLY behind the explicit
  // acknowledgment bit so the guard stays fail-closed for codex/claude and for
  // a misconfigured dsh; a lie of `restricted` is never how dsh passes.
  const acknowledgedUnrestrictedNetwork =
    candidate.provider === 'dsh-headless' &&
    candidate.acknowledgeUnrestrictedNetwork === true;
  const hasSupportedNetworkMode =
    network === 'disabled' ||
    network === 'restricted' ||
    (network === 'enabled' && acknowledgedUnrestrictedNetwork);
  if (!hasSupportedNetworkMode) {
    throw new Error(
      'cannot prove safe provider controls for real agent execution',
    );
  }

  const cannotProveControls =
    !profile.sandbox ||
    !profile.approval ||
    !profile.filesystemScope?.length ||
    profile.sandbox === 'danger-full-access' ||
    profile.approval === 'never' ||
    profile.filesystemScope.includes('/') ||
    (allow.includes('*') && deny.length === 0);

  if (cannotProveControls) {
    throw new Error(
      'cannot prove safe provider controls for real agent execution',
    );
  }

  const { sandbox, approval, filesystemScope } = profile as {
    sandbox: string;
    approval: string;
    filesystemScope: string[];
  };

  return {
    sandbox,
    approval,
    filesystemScope,
    network: {
      mode: network as 'disabled' | 'restricted' | 'enabled',
      enforcement: 'declared',
      allowHosts: [],
      evidence: acknowledgedUnrestrictedNetwork
        ? [
            'dsh headless sandbox governs file effects only; network egress is ' +
              'unrestricted and explicitly acknowledged (no dsh mechanism can ' +
              'contain it — design §18.1)',
          ]
        : ['provider permission profile declares network control'],
    },
    toolAllow: allow,
    toolDeny: deny,
  };
}
