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

export interface LarkCliStatusSnapshot {
  installed: boolean;
  botReady: boolean;
  userReady: boolean;
  brand?: string;
  botOpenId?: string;
  error?: string;
}

function runLarkCli(
  args: string[],
  options: { bin?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string; parsed?: Record<string, unknown> }> {
  const bin = options.bin ?? 'lark-cli';
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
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
        resolve({ ok, stdout, stderr, parsed });
      },
    );
  });
}

/**
 * Checks local `lark-cli` availability and bot/user readiness without exposing secrets or raw stderr.
 */
export async function probeLarkCliStatus(bin = 'lark-cli'): Promise<LarkCliStatusSnapshot> {
  const res = await runLarkCli(['auth', 'status'], { bin, timeoutMs: 10_000 });
  if (!res.ok || !res.parsed) {
    return {
      installed: !/ENOENT/u.test(res.stderr),
      botReady: false,
      userReady: false,
      error: /ENOENT/u.test(res.stderr) ? 'lark-cli 未安装' : 'lark-cli 认证状态不可用',
    };
  }
  const identities = res.parsed.identities as
    | {
        bot?: { available?: boolean; status?: string; open_id?: string; id?: string };
        user?: { available?: boolean };
      }
    | undefined;
  const botOpenId =
    typeof identities?.bot?.open_id === 'string' && identities.bot.open_id.trim()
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
    botOpenId,
  };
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
  private readonly readyTimeoutMs: number;
  private configuredBotOpenId: string | undefined;
  private running = false;
  private connected = false;
  private msgReady = false;
  private cardReady = false;
  private lastError: string | null = null;
  private msgProc: ChildProcess | null = null;
  private cardProc: ChildProcess | null = null;
  private startingPromise: Promise<void> | null = null;
  private startGeneration = 0;
  private readonly inFlightHandlers = new Set<Promise<void>>();

  constructor(options: { bin?: string; readyTimeoutMs?: number; botOpenId?: string } = {}) {
    this.bin = options.bin ?? 'lark-cli';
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

  async start(handlers: {
    onMessage: (msg: ImIncomingMessage) => Promise<ImCommandResponse | void>;
    onCardAction: (evt: ImCardActionEvent) => Promise<ImCommandResponse | void>;
  }): Promise<void> {
    // MF-B13 (#9): Check in-flight startingPromise BEFORE running to prevent concurrent start race!
    if (this.startingPromise) {
      await this.startingPromise;
      return;
    }
    if (this.running && this.connected) return;
    // R3-05: Always clean up any orphaned child processes before starting a fresh consumer pair!
    if (this.msgProc || this.cardProc) {
      await this.stop();
    }

    const myGen = ++this.startGeneration;
    this.startingPromise = (async () => {
      const probe = await probeLarkCliStatus(this.bin);
      if (myGen !== this.startGeneration) {
        return; // stop() was called mid-probe!
      }
      if (!probe.installed || !probe.botReady) {
        this.lastError = probe.error ?? 'lark-cli bot 身份未就绪';
        throw new Error(`LARK_CLI_NOT_READY: ${this.lastError}`);
      }
      if (probe.botOpenId && !this.configuredBotOpenId) {
        this.configuredBotOpenId = probe.botOpenId;
      }

      this.running = true;
      this.connected = false;
      this.msgReady = false;
      this.cardReady = false;
      this.lastError = null;

      const updateConnected = () => {
        this.connected =
          myGen === this.startGeneration && this.running && this.msgReady && this.cardReady;
      };

      const spawnConsumer = (
        eventName: string,
        onLine: (line: string) => void,
        onReady: () => void,
        onDown: (reason: string) => void,
      ): { proc: ChildProcess; readyPromise: Promise<boolean> } => {
        // MF-B13: Keep stdin open ('pipe') so lark-cli does NOT exit on stdin EOF!
        const proc = spawn(
          this.bin,
          ['event', 'consume', eventName, '--as', 'bot'],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );

        let settled = false;
        let resolveReadyFn: (ok: boolean) => void = () => {};
        const readyPromise = new Promise<boolean>((resolve) => {
          resolveReadyFn = (ok: boolean) => {
            if (settled) return;
            settled = true;
            if (ok && myGen === this.startGeneration) {
              onReady();
            }
            resolve(ok && myGen === this.startGeneration);
          };
          // MF-B13 (#9): NEVER treat silent timeout as ready — fail closed!
          const timer = setTimeout(() => {
            if (!settled) {
              onDown(`${eventName} 启动就绪超时`);
              resolveReadyFn(false);
            }
          }, this.readyTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
          proc.once('close', () => {
            clearTimeout(timer);
            resolveReadyFn(false);
          });
        });

        const stdoutRl = createInterface({ input: proc.stdout! });
        stdoutRl.on('line', (line) => {
          // R3-05: Drop any late stdout lines after stop() or generation change!
          if (myGen !== this.startGeneration || !this.running) return;
          if (line.trim().startsWith('{')) {
            resolveReadyFn(true);
          }
          onLine(line);
        });

        // MF-B13: Always drain stderr & require genuine ready/connected marker!
        const stderrRl = createInterface({ input: proc.stderr! });
        stderrRl.on('line', (line) => {
          if (myGen !== this.startGeneration || !this.running) return;
          if (/ready|connected|listening|subscribed|started/iu.test(line)) {
            resolveReadyFn(true);
          }
        });

        proc.on('error', (err) => {
          onDown(`${eventName} 启动失败: ${err.message}`);
          resolveReadyFn(false);
        });
        proc.on('close', (code, signal) => {
          if (this.running && myGen === this.startGeneration) {
            onDown(`${eventName} 进程退出 (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
            // R3-05: Tear down the ENTIRE consumer pair when either consumer dies unexpectedly!
            const savedErr = this.lastError;
            void this.stop().then(() => {
              this.lastError = savedErr;
            });
          }
        });

        return { proc, readyPromise };
      };

      const track = (work: Promise<void>) => {
        this.inFlightHandlers.add(work);
        work.finally(() => this.inFlightHandlers.delete(work));
      };

      const msgSpawn = spawnConsumer(
        'im.message.receive_v1',
        (line) => {
          const parsed = parseLarkMessageEventLine(line, { botOpenId: this.configuredBotOpenId });
          if (!parsed) return;
          track(
            (async () => {
              try {
                const reply = await handlers.onMessage(parsed);
                if (!reply || (!reply.text && !reply.card)) return;
                if (reply.card) {
                  await this.sendStatusCard(parsed.chatId, reply.card, parsed.messageId);
                } else {
                  await this.sendText(parsed.chatId, reply.text, parsed.messageId);
                }
              } catch (err) {
                this.lastError = err instanceof Error ? err.message : String(err);
              }
            })(),
          );
        },
        () => {
          this.msgReady = true;
          updateConnected();
        },
        (reason) => {
          this.msgReady = false;
          this.connected = false;
          this.lastError = reason;
        },
      );
      this.msgProc = msgSpawn.proc;

      const cardSpawn = spawnConsumer(
        'card.action.trigger',
        (line) => {
          const parsed = parseLarkCardActionEventLine(line);
          if (!parsed) return;
          track(
            (async () => {
              try {
                const reply = await handlers.onCardAction(parsed);
                if (!reply) return;
                if (reply.card && parsed.updateToken) {
                  await this.updateStatusCard(parsed.updateToken, reply.card);
                } else if (reply.card) {
                  await this.sendStatusCard(parsed.chatId, reply.card, parsed.messageId);
                } else if (reply.text) {
                  await this.sendText(parsed.chatId, reply.text, parsed.messageId);
                }
              } catch (err) {
                this.lastError = err instanceof Error ? err.message : String(err);
              }
            })(),
          );
        },
        () => {
          this.cardReady = true;
          updateConnected();
        },
        (reason) => {
          this.cardReady = false;
          this.connected = false;
          this.lastError = reason;
        },
      );
      this.cardProc = cardSpawn.proc;

      const [msgOk, cardOk] = await Promise.all([msgSpawn.readyPromise, cardSpawn.readyPromise]);
      if (myGen !== this.startGeneration) {
        await this.stop();
        return;
      }
      if (!msgOk || !cardOk || !this.connected) {
        const errMsg = this.lastError ?? '事件消费进程未能就绪';
        await this.stop();
        throw new Error(`LARK_CONSUMER_START_FAILED: ${errMsg}`);
      }
    })();

    try {
      await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  async stop(): Promise<void> {
    this.startGeneration += 1;
    this.running = false;
    this.connected = false;
    this.msgReady = false;
    this.cardReady = false;
    const procs = [this.msgProc, this.cardProc].filter((p): p is ChildProcess => Boolean(p));
    this.msgProc = null;
    this.cardProc = null;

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
    await Promise.allSettled([...this.inFlightHandlers]);
  }

  async sendText(
    chatId: string,
    text: string,
    replyToMessageId?: string,
  ): Promise<{ messageId?: string }> {
    const safeText = redactSecrets(text).content;
    const args = replyToMessageId
      ? ['im', '+messages-reply', '--as', 'bot', '--message-id', replyToMessageId, '--markdown', safeText]
      : ['im', '+messages-send', '--as', 'bot', '--chat-id', chatId, '--markdown', safeText];
    const res = await runLarkCli(args, { bin: this.bin });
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
  }

  async sendStatusCard(
    chatId: string,
    card: ImStatusCardPayload,
    replyToMessageId?: string,
  ): Promise<{ messageId?: string }> {
    const cardJson = JSON.stringify(buildLarkTaskCard(card));
    const args = replyToMessageId
      ? [
          'im',
          '+messages-reply',
          '--as',
          'bot',
          '--message-id',
          replyToMessageId,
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
          '--chat-id',
          chatId,
          '--msg-type',
          'interactive',
          '--content',
          cardJson,
        ];
    const res = await runLarkCli(args, { bin: this.bin });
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
  }

  async updateStatusCard(updateToken: string, card: ImStatusCardPayload): Promise<void> {
    const payload = JSON.stringify({
      token: updateToken,
      card: buildLarkTaskCard(card),
    });
    const res = await runLarkCli(
      ['api', 'POST', '/open-apis/interactive/v1/card/update', '--as', 'bot', '--data', payload],
      { bin: this.bin },
    );
    if (!res.ok) {
      throw new Error('LARK_CARD_UPDATE_FAILED: 飞书卡片更新失败。');
    }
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
    const eventId = typeof obj.event_id === 'string' ? obj.event_id.trim() : '';
    const messageId = typeof obj.message_id === 'string' ? obj.message_id.trim() : '';
    const chatId = typeof obj.chat_id === 'string' ? obj.chat_id.trim() : '';
    const senderUserId = String(obj.sender_id ?? obj.open_id ?? obj.sender_open_id ?? '').trim();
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
    if (obj.type && obj.type !== 'card.action.trigger') return null;
    const operatorUserId = String(obj.operator_id ?? '').trim();
    const chatId = String(obj.chat_id ?? '').trim();
    const messageId = String(obj.message_id ?? '').trim();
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
