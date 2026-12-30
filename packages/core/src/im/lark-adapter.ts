import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

import { redactSecrets } from '../security/secrets.js';
import type {
  ImCardActionEvent,
  ImChannelAdapter,
  ImCommandResponse,
  ImIncomingMessage,
  ImStatusCardPayload,
} from './channel-adapter.js';

export interface LarkCliProfileSummary {
  name: string;
  appId?: string;
  brand?: string;
  active?: boolean;
}

export interface LarkCliStatusSnapshot {
  installed: boolean;
  botReady: boolean;
  userReady: boolean;
  brand?: string;
  profile?: string;
  appId?: string;
  appName?: string;
  botOpenId?: string;
  error?: string;
}

const SAFE_LARK_PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/u;
const CONTROL_CHARS_TEST_RE = /[\x00-\x1f\x7f]/u;
const CONTROL_CHARS_REPLACE_RE = /[\x00-\x1f\x7f]/gu;

function sanitizeDiagnosticValue(raw: string): string {
  return raw.replace(CONTROL_CHARS_REPLACE_RE, '?').slice(0, 80);
}

export function assertSafeLarkProfile(profile?: string): string | undefined {
  if (profile === undefined) return undefined;
  if (CONTROL_CHARS_TEST_RE.test(profile)) {
    throw new Error(
      `LARK_INVALID_PROFILE: 非法的 lark-cli profile 名称 '${sanitizeDiagnosticValue(profile)}'。`,
    );
  }
  const trimmed = profile.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('-') || !SAFE_LARK_PROFILE_RE.test(trimmed)) {
    throw new Error(
      `LARK_INVALID_PROFILE: 非法的 lark-cli profile 名称 '${sanitizeDiagnosticValue(profile)}'。`,
    );
  }
  return trimmed;
}

export function resolveLarkProfile(
  explicitProfile?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (explicitProfile !== undefined) {
    return assertSafeLarkProfile(explicitProfile);
  }
  return assertSafeLarkProfile(env.TEKON_LARK_PROFILE);
}

export function assertSafeLarkTarget(target: string, label = '飞书发送目标'): string {
  if (CONTROL_CHARS_TEST_RE.test(target)) {
    throw new Error(`LARK_INVALID_TARGET: 非法的${label} '${sanitizeDiagnosticValue(target)}'。`);
  }
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith('-') || /\s/u.test(trimmed)) {
    throw new Error(`LARK_INVALID_TARGET: 非法的${label} '${sanitizeDiagnosticValue(target)}'。`);
  }
  return trimmed;
}

function resolveLarkSendTargetArgs(
  chatId: string,
  replyToMessageId?: string,
): { isReply: boolean; targetArgs: string[] } {
  const safeChatId = assertSafeLarkTarget(chatId, '飞书发送目标');
  if (replyToMessageId !== undefined && replyToMessageId !== '') {
    const safeReplyId = assertSafeLarkTarget(replyToMessageId, '飞书回复消息 ID');
    return { isReply: true, targetArgs: ['--message-id', safeReplyId] };
  }
  const targetFlag = safeChatId.startsWith('ou_') ? '--user-id' : '--chat-id';
  return { isReply: false, targetArgs: [targetFlag, safeChatId] };
}

// MF-01-R4 / MF-02-R5: Strict ASCII whole-line allowlist — known log prefix only, paired quotes, known metadata keys only!
const SAFE_READY_PREFIX = String.raw`(?:(?:\[(?:event|lark|bus|ws|info)\][ \t]*)?(?:event[ \t]+)?)`;
const SAFE_READY_META_TOKEN = String.raw`(?:(?:event_key|event|profile|app_id|bus_pid|pid|sub|as|mode)=[A-Za-z0-9_.:/-]+)`;
const READY_WORD_LINE_RE = new RegExp(
  `^[ \\t]*${SAFE_READY_PREFIX}(?:ready|connected|subscribed)(?:[ \\t]+${SAFE_READY_META_TOKEN})*[ \\t]*$`,
  'i',
);
const READY_STATUS_LINE_RE = new RegExp(
  `^[ \\t]*${SAFE_READY_PREFIX}(?:status|state)[ \\t]*[:=][ \\t]*(?:ready|connected|subscribed|"(?:ready|connected|subscribed)"|'(?:ready|connected|subscribed)')(?:[ \\t]+${SAFE_READY_META_TOKEN})*[ \\t]*$`,
  'i',
);

export function isLarkConsumerReadyStderrLine(line: string): boolean {
  return READY_WORD_LINE_RE.test(line) || READY_STATUS_LINE_RE.test(line);
}

function withLarkProfileArgs(args: string[], profile?: string): string[] {
  const safe = assertSafeLarkProfile(profile);
  return safe ? ['--profile', safe, ...args] : args;
}

const ANY_CLI_FLAG_ERROR_LINE_RE =
  /(?:(?:unknown|unrecognized|invalid|unexpected|unsupported)\s+(?:flag|option|argument)|flag\s+provided\s+but\s+not\s+defined|flag\s+needs\s+an?\s+argument|missing\s+argument\s+for\s+(?:flag|option))/iu;
// Case-sensitive on `--verify` so `--VERIFY` or any other flag is NEVER accepted as a `--verify` mismatch!
const EXACT_VERIFY_UNSUPPORTED_LINE_RE =
  /^(?:(?:[Ee]rror|[Ff]atal)\s*:\s*)?(?:(?:[Uu]nknown|[Uu]nrecognized)\s+(?:[Ff]lag|[Oo]ption|[Aa]rgument)\s*:?\s*(?:--verify|"--verify"|'--verify'|`--verify`)|[Ff]lag provided but not defined:\s*--verify)[ \t.,;)]*$/;

function shouldFallbackVerifyToLocalStatus(res: {
  ok: boolean;
  notInstalled: boolean;
  timedOut: boolean;
  stderr: string;
  parsed?: Record<string, unknown>;
}): boolean {
  if (res.ok || res.notInstalled) return false;
  // MF-01-R5: NEVER fall back if `lark-cli --verify` returned ANY structured JSON object on failure!
  if (res.parsed !== undefined) {
    return false;
  }
  if (
    /\b(auth(?:entication|orization)?\s+failed|invalid_app_secret|invalid_token|invalid_secret|invalid_credentials|invalid_grant|token_expired|invalid\s+(?:secret|credential|credentials|token|app_id|app_secret)|unauthorized|forbidden|unrecognized\s+credentials|credentials?\s+(?:revoked|expired|invalid|missing|rejected)|token\s+(?:revoked|expired|invalid)|revoked|expired|app_secret|401|403)\b/iu.test(
      res.stderr,
    )
  ) {
    return false;
  }
  // MF-01-R6: Flag/argument errors ALWAYS take precedence over timeout/network fallback!
  // Only fall back if EVERY flag-error line is an exact case-sensitive `--verify` unsupported error.
  const flagErrorLines = res.stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => ANY_CLI_FLAG_ERROR_LINE_RE.test(line));
  if (flagErrorLines.length > 0) {
    return flagErrorLines.every((line) => EXACT_VERIFY_UNSUPPORTED_LINE_RE.test(line));
  }
  if (res.timedOut) return true;
  // Strict transport / DNS / offline connectivity errors only
  return /\b(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|network\s+(?:is\s+)?unreachable|no\s+such\s+host|dial\s+tcp\b|connection\s+refused|i\/o\s+timeout|context\s+deadline\s+exceeded)\b/iu.test(
    res.stderr,
  );
}

function runLarkCli(
  args: string[],
  options: { bin?: string; profile?: string; timeoutMs?: number } = {},
): Promise<{
  ok: boolean;
  notInstalled: boolean;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  parsed?: Record<string, unknown>;
}> {
  const bin = options.bin ?? 'lark-cli';
  const finalArgs = withLarkProfileArgs(args, options.profile);
  return new Promise((resolve) => {
    execFile(
      bin,
      finalArgs,
      {
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
        },
      },
      (err, stdout, stderr) => {
        const execErr = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
        // SF-03: Only treat process-spawn ENOENT as binary not installed (never stderr text!)
        const notInstalled = execErr?.code === 'ENOENT';
        const timedOut = Boolean(execErr?.killed || execErr?.code === 'ETIMEDOUT');
        let parsed: Record<string, unknown> | undefined;
        try {
          const val: unknown = JSON.parse(stdout);
          // SF-B4: Require a genuine JSON object (reject null / primitives / non-JSON stdout!)
          if (val && typeof val === 'object' && !Array.isArray(val)) {
            parsed = val as Record<string, unknown>;
          }
        } catch {
          // non-JSON output
        }
        // Per lark-shared contract: judge success by exit code 0, structured JSON object, and `ok !== false`!
        const ok = !err && parsed !== undefined && parsed.ok !== false;
        resolve({ ok, notInstalled, timedOut, stdout, stderr, parsed });
      },
    );
  });
}

/**
 * Checks local `lark-cli` availability and bot/user readiness without exposing secrets or raw stderr.
 * Supports optional isolated `profile` (`--profile <name>` or `TEKON_LARK_PROFILE`).
 */
export async function probeLarkCliStatus(
  binOrOptions: string | { bin?: string; profile?: string } = 'lark-cli',
): Promise<LarkCliStatusSnapshot> {
  const bin = typeof binOrOptions === 'string' ? binOrOptions : (binOrOptions.bin ?? 'lark-cli');
  const explicitProfile = typeof binOrOptions === 'string' ? undefined : binOrOptions.profile;
  let profile: string | undefined;
  try {
    profile = resolveLarkProfile(explicitProfile);
  } catch (err) {
    return {
      installed: false,
      botReady: false,
      userReady: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let res = await runLarkCli(['auth', 'status', '--json', '--verify'], {
    bin,
    profile,
    timeoutMs: 10_000,
  });
  // SF-05: Only fall back to local `auth status --json` on offline/network errors or unsupported `--verify` flag
  // (never mask explicit credential/auth failures or malformed responses).
  if (shouldFallbackVerifyToLocalStatus(res)) {
    const localRes = await runLarkCli(['auth', 'status', '--json'], {
      bin,
      profile,
      timeoutMs: 10_000,
    });
    if (localRes.ok && localRes.parsed) {
      res = localRes;
    }
  }
  if (!res.ok || !res.parsed) {
    return {
      installed: !res.notInstalled,
      botReady: false,
      userReady: false,
      ...(profile ? { profile } : {}),
      error: res.notInstalled ? 'lark-cli 未安装' : 'lark-cli 认证状态不可用',
    };
  }
  const identities = res.parsed.identities as
    | {
        bot?: {
          available?: boolean;
          status?: string;
          openId?: string;
          open_id?: string;
          id?: string;
          appName?: string;
        };
        user?: { available?: boolean };
      }
    | undefined;
  const botOpenId =
    typeof identities?.bot?.openId === 'string' && identities.bot.openId.trim()
      ? identities.bot.openId.trim()
      : typeof identities?.bot?.open_id === 'string' && identities.bot.open_id.trim()
        ? identities.bot.open_id.trim()
        : typeof identities?.bot?.id === 'string' && identities.bot.id.trim()
          ? identities.bot.id.trim()
          : typeof res.parsed.bot_open_id === 'string' && res.parsed.bot_open_id.trim()
            ? res.parsed.bot_open_id.trim()
            : undefined;
  return {
    installed: true,
    botReady: Boolean(identities?.bot?.available || identities?.bot?.status === 'ready'),
    userReady: Boolean(identities?.user?.available),
    brand: typeof res.parsed.brand === 'string' ? res.parsed.brand : undefined,
    ...(profile ? { profile } : {}),
    appId: typeof res.parsed.appId === 'string' ? res.parsed.appId : undefined,
    appName: typeof identities?.bot?.appName === 'string' ? identities.bot.appName : undefined,
    botOpenId,
  };
}

/**
 * Lists sanitized local `lark-cli` named profiles (`lark-cli profile list`) for Web/CLI quick selection.
 * Never exposes user tokens, secrets, or unvalidated profile names; fails open to `[]` if unavailable.
 */
export async function listLarkCliProfiles(
  options: { bin?: string; timeoutMs?: number } = {},
): Promise<LarkCliProfileSummary[]> {
  const bin = options.bin ?? 'lark-cli';
  return new Promise((resolve) => {
    execFile(
      bin,
      ['profile', 'list'],
      {
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 5_000,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
        },
      },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve([]);
          return;
        }
        try {
          const raw: unknown = JSON.parse(stdout);
          const list = Array.isArray(raw)
            ? raw
            : raw && typeof raw === 'object' && Array.isArray((raw as { profiles?: unknown }).profiles)
              ? (raw as { profiles: unknown[] }).profiles
              : [];
          const out: LarkCliProfileSummary[] = [];
          const seen = new Set<string>();
          for (const item of list) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const rec = item as Record<string, unknown>;
            if (typeof rec.name !== 'string') continue;
            let safeName: string | undefined;
            try {
              safeName = assertSafeLarkProfile(rec.name);
            } catch {
              continue;
            }
            if (!safeName || seen.has(safeName)) continue;
            seen.add(safeName);
            out.push({
              name: safeName,
              ...(typeof rec.appId === 'string' && rec.appId.trim()
                ? { appId: sanitizeDiagnosticValue(rec.appId.trim()) }
                : {}),
              ...(typeof rec.brand === 'string' && rec.brand.trim()
                ? { brand: sanitizeDiagnosticValue(rec.brand.trim()) }
                : {}),
              ...(typeof rec.active === 'boolean' ? { active: rec.active } : {}),
            });
          }
          resolve(out);
        } catch {
          resolve([]);
        }
      },
    );
  });
}

/**
 * Builds a Feishu Interactive Card 2.0 payload (`schema: "2.0"`):
 * - Red Line #5 / SF-B5: When `requiresStrongWebAction === true`, NEVER renders ANY approve button!
 * - Red Line #6 / MF-B5: Never includes raw user prompts; sanitizes all display fields.
 */
function sanitizeOutboundImText(text: string): string {
  // Bonus hardening: also mask bare 64-char hex strings (format of Owner session tokens)
  const maskedHex = text.replace(/(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])/giu, '[REDACTED_HEX_TOKEN]');
  return redactSecrets(maskedHex).content;
}

export function buildLarkTaskCard(card: ImStatusCardPayload): Record<string, unknown> {
  const safeTitle = sanitizeOutboundImText(card.title).slice(0, 100);
  const safeProjectName = sanitizeOutboundImText(card.projectName).slice(0, 64);
  const safeNodeName = card.currentNodeName
    ? sanitizeOutboundImText(card.currentNodeName).slice(0, 64)
    : null;
  const rawSummary = sanitizeOutboundImText(card.summaryMarkdown);
  let safeSummary = rawSummary;
  if (safeSummary.length > 1200) {
    // Preserve any trailing remaining-steps hint line when truncating long summaries!
    const lastNl = rawSummary.lastIndexOf('\n');
    const tail = lastNl > 0 && rawSummary.slice(lastNl + 1).startsWith('…') ? rawSummary.slice(lastNl) : '';
    const budget = Math.max(200, 1200 - tail.length - 1);
    safeSummary = `${rawSummary.slice(0, budget)}…${tail}`;
  }
  const templateColor =
    card.status === 'passed'
      ? 'green'
      : card.status === 'failed'
        ? 'red'
        : card.status === 'paused'
          ? 'orange'
          : 'blue';

  const statusLine = [
    `**项目**：${safeProjectName}`,
    `**运行**：\`${card.runId}\``,
    `**状态**：${card.status}${card.pauseReason ? ` (${card.pauseReason})` : ''}`,
    ...(safeNodeName ? [`**当前节点**：${safeNodeName}`] : []),
  ].join('  ·  ');

  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: statusLine,
    },
    {
      tag: 'markdown',
      content: safeSummary || '任务状态已更新，请前往 Web / PWA 查看完整详情。',
    },
  ];

  const actions: Array<Record<string, unknown>> = [];
  // SF-B5: `requiresStrongWebAction` takes absolute priority — NEVER render IM approve buttons when set!
  if (!card.requiresStrongWebAction) {
    if (card.allowConfirmBlueprint) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '确认执行计划' },
        type: 'primary',
        value: {
          action: 'task.confirmBlueprint',
          runId: card.runId,
          projectId: card.projectId,
          decisionVersion: card.decisionVersion ?? 0,
        },
      });
    } else if (card.allowApproveCheckpoint) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '批准确认点' },
        type: 'primary',
        value: {
          action: 'task.approveCheckpoint',
          runId: card.runId,
          projectId: card.projectId,
          decisionVersion: card.decisionVersion ?? 0,
        },
      });
    }
    if (card.allowPause) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '暂停任务' },
        type: 'default',
        value: {
          action: 'task.pause',
          runId: card.runId,
          projectId: card.projectId,
        },
      });
    }
    if (card.allowResume) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '继续执行' },
        type: 'primary',
        value: {
          action: 'task.resume',
          runId: card.runId,
          projectId: card.projectId,
        },
      });
    }
  }

  if (card.webDeepLink) {
    actions.push({
      tag: 'button',
      text: {
        tag: 'plain_text',
        content: card.requiresStrongWebAction ? '前往 Web 强认证审批' : '在 Web 打开详情',
      },
      type: card.requiresStrongWebAction ? 'danger' : 'default',
      behaviors: [
        {
          type: 'open_url',
          default_url: card.webDeepLink,
        },
      ],
    });
  }

  if (actions.length > 0) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: actions.map((btn) => ({
        tag: 'column',
        width: 'auto',
        elements: [btn],
      })),
    });
  }

  if (card.requiresStrongWebAction) {
    elements.push({
      tag: 'markdown',
      content:
        '> ⚠️ 涉及 push / 创建 PR / 合入等高危操作，IM 渠道不提供直接批准按钮，请点击上方链接前往已强认证的 Web / PWA 完成确认。',
    });
  }

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      template: templateColor,
      title: {
        tag: 'plain_text',
        content: `Tekon · ${safeTitle}`,
      },
    },
    body: {
      elements,
    },
  };
}

function waitChildExit(proc: ChildProcess, timeoutMs = 2000): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, timeoutMs);
    proc.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Outbound-only Feishu / Lark IM adapter backed by local `lark-cli` (Red Line #3 & MF-B13):
 * - Keeps stdin pipes OPEN (`stdio: ['pipe', 'pipe', 'pipe']`) so unbounded `lark-cli event consume`
 *   does not exit on stdin EOF!
 * - Drains stderr and waits for ready signal on both consumers before marking `connected = true`.
 * - Serializes concurrent `start()` calls and awaits in-flight handlers & child process exit in `stop()`.
 * - Opens ZERO listening HTTP ports!
 */
export class LarkCliImAdapter implements ImChannelAdapter {
  readonly channel = 'lark' as const;
  readonly isOutboundOnly = true as const;

  private readonly bin: string;
  private readonly profile: string | undefined;
  private readonly readyTimeoutMs: number;
  private configuredBotOpenId: string | undefined;
  private running = false;
  private connected = false;
  private msgReady = false;
  private cardReady = false;
  private lastError: string | null = null;
  private msgProc: ChildProcess | null = null;
  private cardProc: ChildProcess | null = null;
  private startingTask: { generation: number; promise: Promise<void> } | null = null;
  private startGeneration = 0;
  private readonly inFlightHandlersByGen = new Map<number, Set<Promise<void>>>();
  private readonly inFlightOutbound = new Set<Promise<unknown>>();
  private readonly pendingTeardowns = new Set<Promise<void>>();

  constructor(
    options: { bin?: string; profile?: string; readyTimeoutMs?: number; botOpenId?: string } = {},
  ) {
    this.bin = options.bin ?? 'lark-cli';
    this.profile = resolveLarkProfile(options.profile);
    this.readyTimeoutMs = options.readyTimeoutMs ?? 5_000;
    this.configuredBotOpenId =
      options.botOpenId?.trim() || process.env.TEKON_LARK_BOT_OPEN_ID?.trim() || undefined;
  }

  status() {
    return {
      running: this.running,
      connected: this.connected,
      lastError: this.lastError,
    };
  }

  private trackForGeneration(gen: number, work: Promise<void>): void {
    let set = this.inFlightHandlersByGen.get(gen);
    if (!set) {
      set = new Set();
      this.inFlightHandlersByGen.set(gen, set);
    }
    set.add(work);
    work.finally(() => {
      set?.delete(work);
      if (set && set.size === 0) {
        this.inFlightHandlersByGen.delete(gen);
      }
    });
  }

  private trackOutbound<T>(work: Promise<T>): Promise<T> {
    this.inFlightOutbound.add(work);
    const cleanup = () => {
      this.inFlightOutbound.delete(work);
    };
    // MF-R4-02: Use two-arg `.then(cleanup, cleanup)` (NEVER `.finally`) so a rejected outbound send
    // NEVER creates an unhandled derived Promise rejection!
    void work.then(cleanup, cleanup);
    return work;
  }

  private async drainHandlersForGeneration(gen: number): Promise<void> {
    const set = this.inFlightHandlersByGen.get(gen);
    this.inFlightHandlersByGen.delete(gen);
    if (set && set.size > 0) {
      await Promise.allSettled([...set]);
    }
  }

  private async terminateProcesses(procs: ChildProcess[]): Promise<void> {
    for (const proc of procs) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      if (!proc.killed && proc.exitCode === null) {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    await Promise.all(procs.map((p) => waitChildExit(p, 2000)));
  }

  /**
   * MF-03-R2: Generation-scoped crash teardown that records `lastError` synchronously while
   * still owning the active generation and NEVER overwrites state after any async boundary!
   */
  private handleUnexpectedRuntimeExit(expectedGen: number, reason: string): Promise<void> {
    if (this.startGeneration !== expectedGen || !this.running) return Promise.resolve();
    this.startGeneration += 1;
    this.startingTask = null;
    this.running = false;
    this.connected = false;
    this.msgReady = false;
    this.cardReady = false;
    this.lastError = reason;
    const procs = [this.msgProc, this.cardProc].filter((p): p is ChildProcess => Boolean(p));
    this.msgProc = null;
    this.cardProc = null;
    // MF-02-R3: Track teardown promise so any subsequent `stop()` awaits this generation's
    // in-flight handlers and child exits before callers (e.g. Hub shutdown) close databases!
    const teardown = (async () => {
      await this.terminateProcesses(procs);
      await this.drainHandlersForGeneration(expectedGen);
    })();
    this.pendingTeardowns.add(teardown);
    void teardown.finally(() => {
      this.pendingTeardowns.delete(teardown);
    });
    return teardown;
  }

  async start(handlers: {
    onMessage: (msg: ImIncomingMessage) => Promise<ImCommandResponse | void>;
    onCardAction: (evt: ImCardActionEvent) => Promise<ImCommandResponse | void>;
  }): Promise<void> {
    // MF-03: Only join an in-flight start() that belongs to the CURRENT active generation!
    if (this.startingTask && this.startingTask.generation === this.startGeneration) {
      await this.startingTask.promise;
      return;
    }
    if (this.running && this.connected) return;
    // R3-05: Always clean up any orphaned child processes before starting a fresh consumer pair!
    if (this.msgProc || this.cardProc) {
      await this.stop();
    }

    const myGen = ++this.startGeneration;
    const taskPromise = (async () => {
      // SF-02: Pass frozen profile (`this.profile ?? ''`) so probe NEVER re-reads mutated process.env!
      const probe = await probeLarkCliStatus({ bin: this.bin, profile: this.profile ?? '' });
      if (myGen !== this.startGeneration) {
        return; // stop() or a newer start() superseded this generation mid-probe!
      }
      if (!probe.installed || !probe.botReady) {
        const errMsg = probe.error ?? 'lark-cli bot 身份未就绪';
        this.lastError = errMsg;
        throw new Error(`LARK_CLI_NOT_READY: ${errMsg}`);
      }
      if (probe.botOpenId && !this.configuredBotOpenId) {
        this.configuredBotOpenId = probe.botOpenId;
      }

      this.running = true;
      this.connected = false;
      this.msgReady = false;
      this.cardReady = false;
      this.lastError = null;

      const myProcs: ChildProcess[] = [];
      // MF-04-R2 + SF-04-R3: Buffer business events received during startup (bounded capacity) until BOTH
      // consumers are ready; discard buffered events if startup fails so ZERO delayed side effects occur!
      const MAX_PENDING_STARTUP_EVENTS = 128;
      const pendingStartupEvents: Array<() => void> = [];
      let startupPhase = true;
      let startupFailureReason: string | null = null;
      let abortPendingWait: (() => void) | null = null;

      const enqueueStartupEvent = (fn: () => void): boolean => {
        if (pendingStartupEvents.length >= MAX_PENDING_STARTUP_EVENTS) {
          startupFailureReason ??= '启动阶段事件缓冲超出上限';
          if (abortPendingWait) abortPendingWait();
          return false;
        }
        pendingStartupEvents.push(fn);
        return true;
      };

      const updateConnected = () => {
        if (myGen !== this.startGeneration) return;
        this.connected = this.running && this.msgReady && this.cardReady;
      };

      const failStartupAndCleanup = async (fallbackReason: string): Promise<never> => {
        startupPhase = false;
        pendingStartupEvents.length = 0;
        const errMsg =
          startupFailureReason ??
          (myGen === this.startGeneration ? this.lastError : null) ??
          fallbackReason;
        if (myGen === this.startGeneration) {
          this.running = false;
          this.connected = false;
          this.msgReady = false;
          this.cardReady = false;
          this.lastError = errMsg;
          if (this.msgProc && myProcs.includes(this.msgProc)) this.msgProc = null;
          if (this.cardProc && myProcs.includes(this.cardProc)) this.cardProc = null;
        }
        await this.terminateProcesses(myProcs);
        await this.drainHandlersForGeneration(myGen);
        throw new Error(`LARK_CONSUMER_START_FAILED: ${errMsg}`);
      };

      const spawnConsumer = (
        eventName: string,
        onLine: (line: string) => boolean,
        onReady: () => void,
        onDown: (reason: string) => void,
      ): { proc: ChildProcess; readyPromise: Promise<boolean>; abort: () => void } => {
        // MF-B13: Keep stdin open ('pipe') so lark-cli does NOT exit on stdin EOF!
        const proc = spawn(
          this.bin,
          withLarkProfileArgs(['event', 'consume', eventName, '--as', 'bot'], this.profile),
          {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
              ...process.env,
              LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
              LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
            },
          },
        );
        myProcs.push(proc);

        let settled = false;
        let terminated = false;
        let resolveReadyFn: (ok: boolean) => void = () => {};
        let timer: ReturnType<typeof setTimeout> | null = null;
        const readyPromise = new Promise<boolean>((resolve) => {
          resolveReadyFn = (ok: boolean) => {
            if (settled) return;
            settled = true;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            if (ok && !terminated && myGen === this.startGeneration) {
              onReady();
            }
            resolve(ok && !terminated && myGen === this.startGeneration);
          };
          // MF-B13 (#9): NEVER treat silent timeout as ready — fail closed!
          timer = setTimeout(() => {
            if (!settled) {
              const reason = `${eventName} 启动就绪超时`;
              if (myGen === this.startGeneration) {
                startupFailureReason ??= reason;
                onDown(reason);
              }
              resolveReadyFn(false);
            }
          }, this.readyTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        });

        const handleTermination = (code: number | null, signal: NodeJS.Signals | null) => {
          if (terminated) return;
          terminated = true;
          if (myGen !== this.startGeneration) {
            resolveReadyFn(false);
            return;
          }
          const reason = `${eventName} 进程退出 (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
          if (startupPhase) {
            // MF-01 / MF-01-R2: Handle exit immediately even if grandchildren keep stdio open!
            startupFailureReason ??= reason;
            onDown(reason);
            resolveReadyFn(false);
            if (abortPendingWait) {
              abortPendingWait();
            }
            return;
          }
          if (this.running) {
            // MF-03-R2: Generation-scoped teardown (never overwrites a future generation's lastError!)
            void this.handleUnexpectedRuntimeExit(myGen, reason);
          }
        };

        const stdoutRl = createInterface({ input: proc.stdout! });
        stdoutRl.on('line', (line) => {
          // R3-05: Drop any late stdout lines after stop() or generation change!
          if (terminated || myGen !== this.startGeneration || !this.running) return;
          // MF-02-R2: Only treat stdout as ready proof when a genuine event of this type parsed!
          const parsedValidEvent = onLine(line);
          if (parsedValidEvent) {
            resolveReadyFn(true);
          }
        });

        // MF-02-R2: Positive-match real ready markers and reject negated/boolean-false/waiting stderr lines!
        const stderrRl = createInterface({ input: proc.stderr! });
        stderrRl.on('line', (line) => {
          if (terminated || myGen !== this.startGeneration || !this.running) return;
          if (isLarkConsumerReadyStderrLine(line)) {
            resolveReadyFn(true);
          }
        });

        proc.on('error', (err) => {
          if (terminated) return;
          terminated = true;
          if (myGen !== this.startGeneration) {
            resolveReadyFn(false);
            return;
          }
          const reason = `${eventName} 启动失败: ${err.message}`;
          if (startupPhase) {
            startupFailureReason ??= reason;
            onDown(reason);
            resolveReadyFn(false);
            if (abortPendingWait) {
              abortPendingWait();
            }
          } else if (this.running) {
            void this.handleUnexpectedRuntimeExit(myGen, reason);
          }
        });
        // MF-01-R2: Listen to BOTH `exit` (immediate process death even if stdio inherited) and `close`!
        proc.once('exit', (code, signal) => handleTermination(code, signal));
        proc.once('close', (code, signal) => handleTermination(code, signal));

        return { proc, readyPromise, abort: () => resolveReadyFn(false) };
      };

      const dispatchMessageEvent = (parsed: ImIncomingMessage) => {
        if (myGen !== this.startGeneration || !this.running) return;
        this.trackForGeneration(
          myGen,
          (async () => {
            try {
              const reply = await handlers.onMessage(parsed);
              // MF-04-R2: Re-verify generation & running state BEFORE sending any outbound reply!
              if (myGen !== this.startGeneration || !this.running) return;
              if (!reply || (!reply.text && !reply.card)) return;
              if (reply.card) {
                await this.sendStatusCard(parsed.chatId, reply.card, parsed.messageId);
              } else {
                await this.sendText(parsed.chatId, reply.text, parsed.messageId);
              }
            } catch (err) {
              if (myGen === this.startGeneration) {
                this.lastError = err instanceof Error ? err.message : String(err);
              }
            }
          })(),
        );
      };

      const dispatchCardEvent = (parsed: ImCardActionEvent) => {
        if (myGen !== this.startGeneration || !this.running) return;
        this.trackForGeneration(
          myGen,
          (async () => {
            try {
              const reply = await handlers.onCardAction(parsed);
              // MF-04-R2: Re-verify generation & running state BEFORE sending any outbound reply!
              if (myGen !== this.startGeneration || !this.running) return;
              if (!reply) return;
              if (reply.card && parsed.updateToken) {
                await this.updateStatusCard(parsed.updateToken, reply.card);
              } else if (reply.card) {
                await this.sendStatusCard(parsed.chatId, reply.card, parsed.messageId);
              } else if (reply.text) {
                await this.sendText(parsed.chatId, reply.text, parsed.messageId);
              }
            } catch (err) {
              if (myGen === this.startGeneration) {
                this.lastError = err instanceof Error ? err.message : String(err);
              }
            }
          })(),
        );
      };

      const msgSpawn = spawnConsumer(
        'im.message.receive_v1',
        (line) => {
          const parsed = parseLarkMessageEventLine(line, { botOpenId: this.configuredBotOpenId });
          if (!parsed) return false;
          if (startupPhase) {
            return enqueueStartupEvent(() => dispatchMessageEvent(parsed));
          }
          dispatchMessageEvent(parsed);
          return true;
        },
        () => {
          if (myGen !== this.startGeneration) return;
          this.msgReady = true;
          updateConnected();
        },
        (reason) => {
          if (myGen !== this.startGeneration) return;
          this.msgReady = false;
          this.connected = false;
          this.lastError = reason;
        },
      );
      this.msgProc = msgSpawn.proc;
      // Start `im.message.receive_v1` FIRST and await its ready signal so the lark-cli local Event Bus
      // boots cleanly without two concurrent consumers racing on cold bus daemon startup!
      const msgOk = await msgSpawn.readyPromise;
      if (myGen !== this.startGeneration) {
        startupPhase = false;
        pendingStartupEvents.length = 0;
        await this.terminateProcesses(myProcs);
        return;
      }
      if (
        !msgOk ||
        !this.msgReady ||
        startupFailureReason ||
        msgSpawn.proc.exitCode !== null ||
        msgSpawn.proc.signalCode !== null
      ) {
        await failStartupAndCleanup('im.message.receive_v1 启动未能就绪');
      }

      const cardSpawn = spawnConsumer(
        'card.action.trigger',
        (line) => {
          const parsed = parseLarkCardActionEventLine(line);
          if (!parsed) return false;
          if (startupPhase) {
            return enqueueStartupEvent(() => dispatchCardEvent(parsed));
          }
          dispatchCardEvent(parsed);
          return true;
        },
        () => {
          if (myGen !== this.startGeneration) return;
          this.cardReady = true;
          updateConnected();
        },
        (reason) => {
          if (myGen !== this.startGeneration) return;
          this.cardReady = false;
          this.connected = false;
          this.lastError = reason;
        },
      );
      this.cardProc = cardSpawn.proc;
      abortPendingWait = cardSpawn.abort;

      const cardOk = await cardSpawn.readyPromise;
      abortPendingWait = null;
      if (myGen !== this.startGeneration) {
        startupPhase = false;
        pendingStartupEvents.length = 0;
        await this.terminateProcesses(myProcs);
        return;
      }
      // MF-01-R2: Verify BOTH consumer processes are still alive right before completing startup!
      if (
        !cardOk ||
        !this.msgReady ||
        !this.connected ||
        startupFailureReason ||
        msgSpawn.proc.exitCode !== null ||
        msgSpawn.proc.signalCode !== null ||
        cardSpawn.proc.exitCode !== null ||
        cardSpawn.proc.signalCode !== null
      ) {
        await failStartupAndCleanup('card.action.trigger 启动未能就绪');
      }
      startupPhase = false;
      // MF-04-R2: Drain events that arrived during startup only after BOTH consumers are verified live!
      for (const dispatch of pendingStartupEvents.splice(0)) {
        dispatch();
      }
    })();

    this.startingTask = { generation: myGen, promise: taskPromise };
    try {
      await taskPromise;
    } finally {
      if (this.startingTask?.generation === myGen) {
        this.startingTask = null;
      }
    }
  }

  async stop(): Promise<void> {
    const prevGen = this.startGeneration;
    this.startGeneration += 1;
    this.startingTask = null;
    this.running = false;
    this.connected = false;
    this.msgReady = false;
    this.cardReady = false;
    const procs = [this.msgProc, this.cardProc].filter((p): p is ChildProcess => Boolean(p));
    this.msgProc = null;
    this.cardProc = null;

    // MF-02-R3 / MF-02-R4 / MF-R3-02: Register this stop()'s own teardown in `pendingTeardowns` synchronously
    // and await ALL in-flight outbound sends (`sendText`/`sendStatusCard`/`updateStatusCard`) alongside
    // prior handlers so hot-switching to a new bot NEVER overlaps with an old bot's in-flight notification!
    const existingTeardowns = [...this.pendingTeardowns];
    const existingOutbound = [...this.inFlightOutbound];
    const priorHandlerGens = [...this.inFlightHandlersByGen.keys()].filter((g) => g <= prevGen);
    const myTeardown = Promise.allSettled([
      this.terminateProcesses(procs),
      ...existingTeardowns,
      ...existingOutbound,
      ...priorHandlerGens.map((g) => this.drainHandlersForGeneration(g)),
    ]).then(() => {});
    this.pendingTeardowns.add(myTeardown);
    void myTeardown.finally(() => {
      this.pendingTeardowns.delete(myTeardown);
    });
    await myTeardown;
  }

  async sendText(
    chatId: string,
    text: string,
    replyToMessageId?: string,
  ): Promise<{ messageId?: string }> {
    const { isReply, targetArgs } = resolveLarkSendTargetArgs(chatId, replyToMessageId);
    const safeText = redactSecrets(text).content;
    const args = isReply
      ? ['im', '+messages-reply', '--as', 'bot', ...targetArgs, '--markdown', safeText]
      : ['im', '+messages-send', '--as', 'bot', ...targetArgs, '--markdown', safeText];
    return this.trackOutbound(
      (async () => {
        const res = await runLarkCli(args, { bin: this.bin, profile: this.profile });
        if (!res.ok) {
          throw new Error('LARK_SEND_FAILED: 飞书文本消息发送失败。');
        }
        const msgId =
          typeof res.parsed?.message_id === 'string'
            ? res.parsed.message_id
            : typeof (res.parsed?.data as Record<string, unknown> | undefined)?.message_id === 'string'
              ? String((res.parsed?.data as Record<string, unknown>).message_id)
              : undefined;
        return { messageId: msgId };
      })(),
    );
  }

  async sendStatusCard(
    chatId: string,
    card: ImStatusCardPayload,
    replyToMessageId?: string,
  ): Promise<{ messageId?: string }> {
    const { isReply, targetArgs } = resolveLarkSendTargetArgs(chatId, replyToMessageId);
    const cardJson = JSON.stringify(buildLarkTaskCard(card));
    const args = isReply
      ? [
          'im',
          '+messages-reply',
          '--as',
          'bot',
          ...targetArgs,
          '--msg-type',
          'interactive',
          '--content',
          cardJson,
        ]
      : [
          'im',
          '+messages-send',
          '--as',
          'bot',
          ...targetArgs,
          '--msg-type',
          'interactive',
          '--content',
          cardJson,
        ];
    return this.trackOutbound(
      (async () => {
        const res = await runLarkCli(args, { bin: this.bin, profile: this.profile });
        if (!res.ok) {
          throw new Error('LARK_CARD_SEND_FAILED: 飞书交互卡片发送失败。');
        }
        const msgId =
          typeof res.parsed?.message_id === 'string'
            ? res.parsed.message_id
            : typeof (res.parsed?.data as Record<string, unknown> | undefined)?.message_id === 'string'
              ? String((res.parsed?.data as Record<string, unknown>).message_id)
              : undefined;
        return { messageId: msgId };
      })(),
    );
  }

  async updateStatusCard(updateToken: string, card: ImStatusCardPayload): Promise<void> {
    const payload = JSON.stringify({
      token: updateToken,
      card: buildLarkTaskCard(card),
    });
    return this.trackOutbound(
      (async () => {
        const res = await runLarkCli(
          ['api', 'POST', '/open-apis/interactive/v1/card/update', '--as', 'bot', '--data', payload],
          { bin: this.bin, profile: this.profile },
        );
        if (!res.ok) {
          throw new Error('LARK_CARD_UPDATE_FAILED: 飞书卡片更新失败。');
        }
      })(),
    );
  }
}

export function parseLarkMessageEventLine(
  line: string,
  options: { botOpenId?: string } = {},
): ImIncomingMessage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    // MF-02-R2: Reject explicit error envelopes and mismatched event types!
    if (obj.ok === false || obj.error !== undefined) return null;
    if (obj.type !== undefined && obj.type !== 'im.message.receive_v1') return null;
    const eventId = typeof obj.event_id === 'string' ? obj.event_id.trim() : '';
    const messageId = typeof obj.message_id === 'string' ? obj.message_id.trim() : '';
    const chatId = typeof obj.chat_id === 'string' ? obj.chat_id.trim() : '';
    const rawSender =
      typeof obj.sender_id === 'string'
        ? obj.sender_id
        : typeof obj.open_id === 'string'
          ? obj.open_id
          : typeof obj.sender_open_id === 'string'
            ? obj.sender_open_id
            : '';
    const senderUserId = rawSender.trim();
    if (!chatId || !senderUserId || !messageId) return null;

    // MF-B10 (#6): Bind group mention verification strictly to known botOpenId (match `mentions[].id` / `id.open_id`);
    // fail closed (`mentionedBot = false`) when botOpenId is unknown!
    const senderType =
      typeof obj.sender_type === 'string' ? obj.sender_type.trim().toLowerCase() : 'user';
    const messageType =
      typeof obj.message_type === 'string' ? obj.message_type.trim().toLowerCase() : 'text';
    // R3-06: NEVER default missing or unrecognized chat_type to 'p2p' — classify as 'unknown' and fail closed!
    const rawChatType =
      typeof obj.chat_type === 'string' ? obj.chat_type.trim().toLowerCase() : '';
    const chatType: 'p2p' | 'group' | 'unknown' =
      rawChatType === 'group' ? 'group' : rawChatType === 'p2p' ? 'p2p' : 'unknown';
    const mentions = Array.isArray(obj.mentions) ? obj.mentions : [];
    const targetBotId = options.botOpenId?.trim();
    const mentionedBot = Boolean(
      targetBotId &&
        mentions.some((m) => {
          if (!m || typeof m !== 'object') return false;
          const rec = m as Record<string, unknown>;
          if (typeof rec.id === 'string' && rec.id.trim() === targetBotId) return true;
          if (rec.id && typeof rec.id === 'object') {
            const idObj = rec.id as Record<string, unknown>;
            if (idObj.open_id === targetBotId || idObj.user_id === targetBotId) return true;
          }
          if (rec.open_id === targetBotId) return true;
          return false;
        }),
    );

    let text = typeof obj.text === 'string' ? obj.text : '';
    if (!text && typeof obj.content === 'string') {
      try {
        const inner = JSON.parse(obj.content) as { text?: string };
        text = typeof inner?.text === 'string' ? inner.text : '';
      } catch {
        text = obj.content;
      }
    }
    if (!text.trim()) return null;

    return {
      channel: 'lark',
      eventId: eventId || `msg_${messageId}`,
      messageId,
      chatId,
      chatType,
      senderType,
      messageType,
      mentionedBot,
      senderUserId,
      text,
      timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function parseLarkCardActionEventLine(line: string): ImCardActionEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    // MF-02-R2: Reject explicit error envelopes and non-string identity fields!
    if (obj.ok === false || obj.error !== undefined) return null;
    if (obj.type !== undefined && obj.type !== 'card.action.trigger') return null;
    const operatorUserId = typeof obj.operator_id === 'string' ? obj.operator_id.trim() : '';
    const chatId = typeof obj.chat_id === 'string' ? obj.chat_id.trim() : '';
    const messageId = typeof obj.message_id === 'string' ? obj.message_id.trim() : '';
    // MF-B11: Require deterministic event_id or token (NEVER Date.now()!)
    const eventId =
      (typeof obj.event_id === 'string' && obj.event_id.trim()) ||
      (typeof obj.token === 'string' && obj.token.trim()) ||
      '';
    if (!operatorUserId || !chatId || !eventId) return null;

    let actionVal: Record<string, unknown> = {};
    if (typeof obj.action_value === 'string' && obj.action_value.trim()) {
      try {
        const parsedVal: unknown = JSON.parse(obj.action_value);
        if (parsedVal && typeof parsedVal === 'object' && !Array.isArray(parsedVal)) {
          actionVal = parsedVal as Record<string, unknown>;
        }
      } catch {
        actionVal = { action: obj.action_value.trim() };
      }
    } else if (obj.action_value && typeof obj.action_value === 'object') {
      actionVal = obj.action_value as Record<string, unknown>;
    }
    const action = typeof actionVal.action === 'string' ? actionVal.action : '';
    if (!action) return null;

    // MF-B10 (#7): Never assume missing chat_type on card.action.trigger is p2p — mark 'unknown'!
    const rawChatType =
      typeof obj.chat_type === 'string' ? obj.chat_type.trim().toLowerCase() : '';
    const chatType: 'p2p' | 'group' | 'unknown' =
      rawChatType === 'group' ? 'group' : rawChatType === 'p2p' ? 'p2p' : 'unknown';

    return {
      channel: 'lark',
      eventId,
      messageId,
      chatId,
      chatType,
      operatorUserId,
      action,
      runId: typeof actionVal.runId === 'string' ? actionVal.runId : undefined,
      projectId: typeof actionVal.projectId === 'string' ? actionVal.projectId : undefined,
      decisionVersion:
        typeof actionVal.decisionVersion === 'number' ? actionVal.decisionVersion : undefined,
      note:
        typeof obj.input_value === 'string' && obj.input_value.trim()
          ? obj.input_value.trim()
          : typeof actionVal.note === 'string'
            ? actionVal.note
            : undefined,
      updateToken: typeof obj.token === 'string' ? obj.token : undefined,
    };
  } catch {
    return null;
  }
}
