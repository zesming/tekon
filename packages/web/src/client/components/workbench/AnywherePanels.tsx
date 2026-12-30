import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/auth-context.js';
import {
  ApiClientError,
  getRpcProjectId,
  getRpcSessionToken,
  rpc,
} from '../../lib/rpc-client.js';
import type { HubProjectItem } from './HubPanels.js';

export interface NeedsYouInboxItem {
  projectId: string;
  projectName: string;
  runId: string;
  title: string;
  status: string;
  pauseReason: string;
  currentNodeId: string | null;
  currentNodeName: string | null;
  decisionVersion: number;
  updatedAt: string;
}

interface PairedDeviceItem {
  id: string;
  principalId: string;
  name: string;
  platform: string;
  surface: string;
  userAgent: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  scopes: string[];
  projectIds: string[];
  expiresAt: string;
}

interface ImBindingItem {
  id: string;
  channel: string;
  externalUserId: string;
  externalChatId: string | null;
  principalId: string;
  displayName: string;
  revokedAt: string | null;
  createdAt: string;
}

interface PrincipalOption {
  id: string;
  kind: string;
  label: string;
  scopes: string[];
  projectIds: string[];
  revokedAt: string | null;
}

interface PasskeyItem {
  id: string;
  credentialId: string;
  rpId: string;
  label: string;
  counter: number;
  createdAt: string;
  lastUsedAt: string | null;
}

function pauseReasonLabel(reason: string): string {
  if (reason === 'confirm_checkpoint') return '待审批节点';
  if (reason === 'awaiting_external') return '等待外部交接';
  if (reason === 'merge_conflict') return '合并冲突待解决';
  if (reason === 'blueprint_review') return '待确认执行计划';
  return reason;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return window.btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function spkiDerToPem(der: ArrayBuffer): string {
  const b64 = window.btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = b64.match(/.{1,64}/gu) ?? [b64];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
}

/**
 * R6-05: Wait for Service Worker registration with a strict timeout ceiling so a failed
 * or unsupported SW registration never leaves `loadAll()` or Web Push controls stuck busy.
 */
async function waitForServiceWorkerReady(timeoutMs = 3_000): Promise<ServiceWorkerRegistration> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('当前浏览器不支持 Service Worker。');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Service Worker 未能在限定时间内就绪，请检查 HTTPS 或刷新页面。'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * MF-B7 + R6-05: Real browser WebAuthn Passkey step-up helper (`navigator.credentials.get`).
 * Pins the starting session token & projectId across all 3 steps and aborts immediately
 * if the user switches identity or unmounts mid-ceremony.
 */
export async function performPasskeyStepUp(input: {
  projectId: string;
  action: string;
  resourceId: string;
  expectedToken?: string | null;
  isStale?: () => boolean;
}): Promise<string> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('当前浏览器不支持 WebAuthn / Passkey 二次强认证。');
  }
  const pinnedToken =
    input.expectedToken !== undefined ? input.expectedToken : getRpcSessionToken();
  const assertStillActive = () => {
    if (input.isStale?.() || getRpcSessionToken() !== pinnedToken) {
      throw new Error('身份或上下文已切换，Passkey 二次强认证已取消。');
    }
  };
  assertStillActive();

  const [chRes, pkListRes] = await Promise.all([
    rpc.callWithOptions(
      'device.createStepUpChallenge',
      {
        projectId: input.projectId,
        action: input.action,
        resourceId: input.resourceId,
      },
      { token: pinnedToken, projectId: input.projectId },
    ),
    rpc
      .callWithOptions('device.listPasskeys', undefined, {
        token: pinnedToken,
        projectId: input.projectId,
      })
      .catch(() => ({ credentials: [] })),
  ]);
  assertStillActive();

  const ch = chRes.challenge as {
    id: string;
    challenge: string;
    rpId: string;
  };
  // R3-12: Pass allowCredentials bound to this principal's registered Passkeys so both discoverable
  // and non-discoverable authenticators work seamlessly per W3C WebAuthn Level 3!
  const allowCredentials: PublicKeyCredentialDescriptor[] = (
    pkListRes.credentials as Array<{ credentialId?: unknown }>
  )
    .filter((c): c is { credentialId: string } => typeof c.credentialId === 'string' && c.credentialId.length > 0)
    .map((c) => ({
      type: 'public-key' as const,
      id: urlBase64ToUint8Array(c.credentialId) as BufferSource,
    }));
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: urlBase64ToUint8Array(ch.challenge) as BufferSource,
      rpId: ch.rpId,
      ...(allowCredentials.length > 0 ? { allowCredentials } : {}),
      userVerification: 'required',
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  assertStillActive();
  if (!cred) {
    throw new Error('Passkey 强认证已取消。');
  }
  const resp = cred.response as AuthenticatorAssertionResponse;
  const verified = await rpc.callWithOptions(
    'device.verifyStepUp',
    {
      challengeId: ch.id,
      credentialId: cred.id,
      clientDataJsonBase64Url: bytesToBase64Url(new Uint8Array(resp.clientDataJSON)),
      authenticatorDataBase64Url: bytesToBase64Url(new Uint8Array(resp.authenticatorData)),
      signatureBase64Url: bytesToBase64Url(new Uint8Array(resp.signature)),
    },
    { token: pinnedToken, projectId: input.projectId },
  );
  assertStillActive();
  return verified.stepUpToken;
}

// ---------------------------------------------------------------------------
// 1. Needs-You Unified Cross-Project Inbox Modal
// ---------------------------------------------------------------------------

export function NeedsYouInboxModal({
  items,
  partialErrors = 0,
  loading,
  onRefresh,
  onOpenTask,
  onClose,
  onNotify,
}: {
  items: NeedsYouInboxItem[];
  partialErrors?: number;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onOpenTask: (projectId: string, runId: string) => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}) {
  const [approvingId, setApprovingId] = useState<string | null>(null);

  async function handleQuickApprove(item: NeedsYouInboxItem) {
    setApprovingId(item.runId);
    try {
      // MF-B4: Use request-scoped projectId override — NEVER mutate global rpcActiveProjectId!
      await rpc.callWithOptions(
        'task.approveCheckpoint',
        {
          runId: item.runId,
          expectedDecisionVersion: item.decisionVersion,
        },
        { projectId: item.projectId },
      );
      onNotify(`已批准继续：${item.title}`);
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '审批失败');
    } finally {
      setApprovingId(null);
    }
  }

  return (
    <div className="wb-modal-backdrop" onClick={onClose}>
      <div
        className="wb-modal-card wb-inbox-modal"
        data-testid="needs-you-inbox-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="wb-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong style={{ fontSize: 15 }}>待我处理（跨项目）</strong>
            <span className="wb-badge-warn">{items.length}</span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="wb-btn wb-btn-xs"
              disabled={loading}
              onClick={() => void onRefresh()}
            >
              {loading ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-xs"
              onClick={onClose}
              aria-label="关闭待办收件箱"
            >
              关闭
            </button>
          </div>
        </div>

        <div className="wb-inbox-list">
          {partialErrors > 0 ? (
            <div className="wb-pair-result" role="alert" style={{ marginBottom: 4 }}>
              ⚠️ 有 {partialErrors} 个项目或任务暂不可达，以下列表可能不完整，请稍后刷新。
            </div>
          ) : null}
          {items.length === 0 && partialErrors === 0 ? (
            <div className="wb-empty-note" style={{ padding: '28px 12px', textAlign: 'center' }}>
              全部项目运行平稳，暂无需要人工确认或介入的任务。
            </div>
          ) : items.length === 0 ? null : (
            items.map((item) => (
              <div
                key={`${item.projectId}:${item.runId}`}
                className="wb-inbox-item"
                data-testid={`inbox-item-${item.runId}`}
              >
                <div className="wb-inbox-meta">
                  <span className="wb-tb-tag">{item.projectName}</span>
                  <span className="wb-badge-warn">{pauseReasonLabel(item.pauseReason)}</span>
                  <span className="wb-mono" style={{ color: 'var(--text-t)', fontSize: 11 }}>
                    {new Date(item.updatedAt).toLocaleTimeString()}
                  </span>
                </div>
                <div className="wb-inbox-title">{item.title}</div>
                {item.currentNodeName ? (
                  <div style={{ fontSize: 12, color: 'var(--text-s)' }}>
                    当前节点：{item.currentNodeName}
                  </div>
                ) : null}
                <div className="wb-inbox-actions">
                  {item.pauseReason === 'confirm_checkpoint' ? (
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs wb-btn-primary"
                      disabled={approvingId === item.runId}
                      onClick={() => void handleQuickApprove(item)}
                    >
                      {approvingId === item.runId ? '提交中…' : '批准继续'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    onClick={() => {
                      onOpenTask(item.projectId, item.runId);
                      onClose();
                    }}
                  >
                    查看并处理
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Settings Tab 6: Anywhere Control (Pairing, Devices, Push, Feishu IM, Passkey)
// ---------------------------------------------------------------------------

export function AnywhereSettingsPanel({
  projects,
  onNotify,
}: {
  projects: HubProjectItem[];
  onNotify: (msg: string) => void;
}) {
  // Pairing & devices
  const [devices, setDevices] = useState<PairedDeviceItem[]>([]);
  const [pairLabel, setPairLabel] = useState('iPhone PWA');
  const [pairScopes, setPairScopes] = useState<Array<'read' | 'operate' | 'approve'>>([
    'read',
    'operate',
    'approve',
  ]);
  const [pairProjectId, setPairProjectId] = useState('*');
  const [pairTtlDays, setPairTtlDays] = useState(30);
  const [createdPair, setCreatedPair] = useState<{
    pairingCode: string;
    pairingUrl: string | null;
    expiresAt: string;
  } | null>(null);
  const [creatingPair, setCreatingPair] = useState(false);

  // Web Push
  const [pushSupported] = useState<boolean>(
    () =>
      typeof window !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      'Notification' in window,
  );
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);

  // Feishu / Lark IM
  const [imStatus, setImStatus] = useState<{
    larkCli: Record<string, unknown>;
    larkGateway: { running: boolean; connected: boolean; lastError: string | null };
    config?: {
      profile: string | null;
      autoStart: boolean;
      effectiveProfile: string | null;
      profileSource: 'env' | 'settings' | 'default';
    };
    availableProfiles?: Array<{
      name: string;
      appId?: string;
      brand?: string;
      active?: boolean;
    }>;
    bindingCount: number;
  } | null>(null);
  const [imConfigProfile, setImConfigProfile] = useState('');
  const [imConfigAutoStart, setImConfigAutoStart] = useState(false);
  const [imConfigLoaded, setImConfigLoaded] = useState(false);
  const [imLoadError, setImLoadError] = useState<string | null>(null);
  const [imProfileDirty, setImProfileDirty] = useState(false);
  const [imAutoStartDirty, setImAutoStartDirty] = useState(false);
  const imProfileDirtyRef = useRef(false);
  const imAutoStartDirtyRef = useRef(false);
  const [imConfigBusy, setImConfigBusy] = useState(false);
  const [imBindings, setImBindings] = useState<ImBindingItem[]>([]);
  const [principals, setPrincipals] = useState<PrincipalOption[]>([]);
  const [bindOpenId, setBindOpenId] = useState('');
  const [bindChatId, setBindChatId] = useState('');
  const [bindDisplayName, setBindDisplayName] = useState('');
  const [bindPrincipalId, setBindPrincipalId] = useState('');
  const [imBusy, setImBusy] = useState(false);

  const { token } = useAuth();
  // R5-06: Separate auth identity generation (`authGenRef`) from list refresh sequence (`loadSeqRef`)!
  const authGenRef = useRef(0);
  const loadSeqRef = useRef(0);

  // Passkeys
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [passkeyBusy, setPasskeyBusy] = useState(false);

  const loadAll = useCallback(async () => {
    const authGen = authGenRef.current;
    const seq = ++loadSeqRef.current;
    const pinnedToken = getRpcSessionToken();
    const [devRes, imStatRes, imBindRes, tokRes, pkRes] = await Promise.allSettled([
      rpc.callWithOptions('device.list', { includeRevoked: false }, { token: pinnedToken }),
      rpc.callWithOptions('im.status', undefined, { token: pinnedToken }),
      rpc.callWithOptions('im.listBindings', { includeRevoked: false }, { token: pinnedToken }),
      rpc.callWithOptions('token.list', { includeRevoked: false }, { token: pinnedToken }),
      rpc.callWithOptions('device.listPasskeys', undefined, { token: pinnedToken }),
    ]);
    // SF-B7 + R6-05: Drop stale responses after auth token switch or unmount!
    if (authGen !== authGenRef.current || seq !== loadSeqRef.current) return;
    setDevices(
      devRes.status === 'fulfilled'
        ? (devRes.value.devices as unknown as PairedDeviceItem[])
        : [],
    );
    if (imStatRes.status === 'fulfilled') {
      const nextImStatus = imStatRes.value;
      setImStatus(nextImStatus);
      setImLoadError(null);
      if (nextImStatus.config) {
        setImConfigLoaded(true);
        if (!imProfileDirtyRef.current) {
          setImConfigProfile(nextImStatus.config.profile ?? '');
        }
        if (!imAutoStartDirtyRef.current) {
          setImConfigAutoStart(Boolean(nextImStatus.config.autoStart));
        }
      }
    } else {
      setImLoadError(
        imStatRes.reason instanceof Error ? imStatRes.reason.message : '加载飞书配置失败',
      );
    }
    setImBindings(
      imBindRes.status === 'fulfilled'
        ? (imBindRes.value.bindings as unknown as ImBindingItem[])
        : [],
    );
    if (tokRes.status === 'fulfilled') {
      const issued = (tokRes.value.principals as unknown as PrincipalOption[]).filter(
        (p) => p.kind === 'issued-token' && !p.revokedAt,
      );
      setPrincipals(issued);
      setBindPrincipalId((prev) => (issued.some((i) => i.id === prev) ? prev : issued[0]?.id || ''));
    } else {
      setPrincipals([]);
      setBindPrincipalId('');
    }
    setPasskeys(
      pkRes.status === 'fulfilled'
        ? (pkRes.value.credentials as unknown as PasskeyItem[])
        : [],
    );

    if (pushSupported) {
      try {
        const reg = await waitForServiceWorkerReady(3_000);
        const sub = await reg.pushManager.getSubscription();
        if (authGen === authGenRef.current && seq === loadSeqRef.current) {
          setPushSubscribed(Boolean(sub));
        }
      } catch {
        if (authGen === authGenRef.current && seq === loadSeqRef.current) {
          setPushSubscribed(false);
        }
      }
    }
  }, [pushSupported]);

  useEffect(() => {
    // R4-05 + R5-06 + R6-05: Increment authGenRef ONLY on token change, immediately clear ALL
    // previous-identity sensitive lists & forms, reset all busy flags, and invalidate on unmount!
    authGenRef.current += 1;
    loadSeqRef.current += 1;
    setDevices([]);
    setImStatus(null);
    setImConfigProfile('');
    setImConfigAutoStart(false);
    setImConfigLoaded(false);
    setImLoadError(null);
    imProfileDirtyRef.current = false;
    imAutoStartDirtyRef.current = false;
    setImProfileDirty(false);
    setImAutoStartDirty(false);
    setImConfigBusy(false);
    setImBindings([]);
    setPrincipals([]);
    setBindPrincipalId('');
    setBindOpenId('');
    setBindChatId('');
    setBindDisplayName('');
    setPasskeys([]);
    setPushSubscribed(false);
    setPairLabel('iPhone PWA');
    setPairScopes(['read', 'operate', 'approve']);
    setPairProjectId('*');
    setPairTtlDays(30);
    setCreatedPair(null);
    setCreatingPair(false);
    setPushBusy(false);
    setImBusy(false);
    setPasskeyBusy(false);
    void loadAll();
    return () => {
      authGenRef.current += 1;
      loadSeqRef.current += 1;
    };
  }, [loadAll, token]);

  function togglePairScope(scope: 'read' | 'operate' | 'approve') {
    setPairScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  }

  async function handleCreatePairing() {
    if (!pairLabel.trim() || pairScopes.length === 0) {
      onNotify('请填写设备名称并至少选择一个权限范围');
      return;
    }
    setCreatingPair(true);
    const authGen = authGenRef.current;
    try {
      // SF-B10: Server computes canonical pairing URL from trusted publicUrl/server origin!
      const res = await rpc.call('device.createPairing', {
        label: pairLabel.trim(),
        scopes: pairScopes,
        projectIds: [pairProjectId],
        tokenTtlDays: pairTtlDays,
      });
      // R5-06: Guard against auth switch ONLY (normal loadAll refreshes never block creatingPair release!)
      if (authGen !== authGenRef.current) return;
      setCreatedPair({
        pairingCode: res.pairingCode,
        pairingUrl: res.pairingUrl,
        expiresAt: String(res.session.expiresAt ?? ''),
      });
      onNotify('一次性设备配对码已生成（5 分钟内单次有效）');
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '生成配对码失败');
      }
    } finally {
      if (authGen === authGenRef.current) {
        setCreatingPair(false);
      }
    }
  }

  async function handleRevokeDevice(deviceId: string) {
    const authGen = authGenRef.current;
    try {
      await rpc.call('device.revoke', { deviceId });
      if (authGen !== authGenRef.current) return;
      onNotify('已吊销该设备并切断实时连接');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '吊销设备失败');
      }
    }
  }

  async function handleToggleWebPush() {
    if (!pushSupported) {
      onNotify('当前浏览器不支持 Web Push');
      return;
    }
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setPushBusy(true);
    try {
      const reg = await waitForServiceWorkerReady(3_000);
      if (authGen !== authGenRef.current) return;
      const existing = await reg.pushManager.getSubscription();
      if (authGen !== authGenRef.current) return;
      if (existing) {
        await rpc.callWithOptions(
          'push.unsubscribe',
          { endpoint: existing.endpoint },
          { token: pinnedToken },
        );
        if (authGen !== authGenRef.current) return;
        await existing.unsubscribe();
        if (authGen !== authGenRef.current) return;
        setPushSubscribed(false);
        onNotify('已取消本设备 Web Push 推送');
      } else {
        const perm = await Notification.requestPermission();
        if (authGen !== authGenRef.current) return;
        if (perm !== 'granted') {
          onNotify('通知权限未授予');
          return;
        }
        const { publicKeyBase64Url } = await rpc.callWithOptions(
          'push.getVapidKey',
          undefined,
          { token: pinnedToken },
        );
        if (authGen !== authGenRef.current) return;
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKeyBase64Url) as BufferSource,
        });
        if (authGen !== authGenRef.current) return;
        const json = sub.toJSON();
        await rpc.callWithOptions(
          'push.subscribe',
          {
            endpoint: sub.endpoint,
            p256dh: json.keys?.p256dh ?? '',
            auth: json.keys?.auth ?? '',
          },
          { token: pinnedToken },
        );
        if (authGen !== authGenRef.current) return;
        setPushSubscribed(true);
        onNotify('Web Push 推送已开启');
      }
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : 'Web Push 设置失败');
      }
    } finally {
      if (authGen === authGenRef.current) {
        setPushBusy(false);
      }
    }
  }

  async function handleSaveImConfig() {
    if (!imConfigLoaded || (!imProfileDirtyRef.current && !imAutoStartDirtyRef.current)) return;
    const authGen = authGenRef.current;
    // MF-02: Only submit fields the user actually edited so toggling autoStart NEVER overrides an active temp profile!
    const payload: { profile?: string | null; autoStart?: boolean } = {};
    if (imProfileDirtyRef.current) {
      payload.profile = imConfigProfile.trim() ? imConfigProfile.trim() : null;
    }
    if (imAutoStartDirtyRef.current) {
      payload.autoStart = imConfigAutoStart;
    }
    setImConfigBusy(true);
    try {
      const res = await rpc.call('im.updateConfig', payload);
      if (authGen !== authGenRef.current) return;
      // MF-03: Invalidate any older in-flight loadAll() response so it cannot overwrite the freshly saved result!
      loadSeqRef.current += 1;
      setImConfigProfile(res.config.profile ?? '');
      setImConfigAutoStart(res.config.autoStart);
      imProfileDirtyRef.current = false;
      imAutoStartDirtyRef.current = false;
      setImProfileDirty(false);
      setImAutoStartDirty(false);
      setImConfigLoaded(true);
      setImLoadError(null);
      setImStatus((prev) => ({
        larkCli: res.larkCli,
        larkGateway: res.larkGateway,
        config: res.config,
        availableProfiles: res.availableProfiles,
        bindingCount: prev?.bindingCount ?? imBindings.length,
      }));
      if (res.restartError) {
        onNotify(`配置已保存，但自动重启飞书网关失败：${res.restartError}`);
      } else if (res.restarted) {
        onNotify(`飞书配置已保存并自动切换至 ${res.config.effectiveProfile ?? '默认配置'}`);
      } else {
        onNotify(
          `飞书配置已保存（Profile: ${res.config.profile ?? '默认配置'} · 自动启动: ${res.config.autoStart ? '开' : '关'}）`,
        );
      }
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '保存飞书配置失败');
      }
    } finally {
      if (authGen === authGenRef.current) {
        setImConfigBusy(false);
      }
    }
  }

  async function handleToggleLarkGateway() {
    const authGen = authGenRef.current;
    setImBusy(true);
    try {
      if (imStatus?.larkGateway.running) {
        await rpc.call('im.stopLark');
        if (authGen !== authGenRef.current) return;
        onNotify('飞书出站网关已停止');
      } else {
        await rpc.call('im.startLark');
        if (authGen !== authGenRef.current) return;
        onNotify('飞书出站 WebSocket 网关已启动');
      }
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '飞书网关操作失败');
      }
    } finally {
      if (authGen === authGenRef.current) {
        setImBusy(false);
      }
    }
  }

  async function handleBindIm() {
    if (!bindOpenId.trim() || !bindPrincipalId) {
      onNotify('请填写飞书 Open ID 并选择绑定的最小权限 Token');
      return;
    }
    const authGen = authGenRef.current;
    setImBusy(true);
    try {
      await rpc.call('im.bind', {
        channel: 'lark',
        externalUserId: bindOpenId.trim(),
        externalChatId: bindChatId.trim() || undefined,
        principalId: bindPrincipalId,
        displayName: bindDisplayName.trim() || bindOpenId.trim(),
      });
      if (authGen !== authGenRef.current) return;
      setBindOpenId('');
      setBindChatId('');
      setBindDisplayName('');
      onNotify('飞书账号白名单已绑定');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '绑定飞书账号失败');
      }
    } finally {
      if (authGen === authGenRef.current) setImBusy(false);
    }
  }

  async function handleUnbindIm(bindingId: string) {
    const authGen = authGenRef.current;
    try {
      await rpc.call('im.unbind', { bindingId });
      if (authGen !== authGenRef.current) return;
      onNotify('已解绑该飞书账号');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '解绑失败');
      }
    }
  }

  async function handleRegisterPasskey() {
    if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
      onNotify('当前浏览器或非 HTTPS 上下文不支持 WebAuthn Passkey 注册');
      return;
    }
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    const pinnedProjectId = getRpcProjectId() || projects[0]?.id || 'proj_default';
    setPasskeyBusy(true);
    try {
      let chRes: { challenge: Record<string, unknown> };
      try {
        chRes = await rpc.callWithOptions('device.createPasskeyRegChallenge', undefined, {
          token: pinnedToken,
          projectId: pinnedProjectId,
        });
      } catch (err) {
        if (authGen !== authGenRef.current) return;
        if (err instanceof ApiClientError && err.message.includes('STEP_UP_REQUIRED')) {
          const stepUpToken = await performPasskeyStepUp({
            projectId: pinnedProjectId,
            action: 'device.registerPasskey',
            resourceId: 'self',
            expectedToken: pinnedToken,
            isStale: () => authGen !== authGenRef.current,
          });
          if (authGen !== authGenRef.current) return;
          chRes = await rpc.callWithOptions('device.createPasskeyRegChallenge', undefined, {
            token: pinnedToken,
            projectId: pinnedProjectId,
            stepUpToken,
          });
        } else {
          throw err;
        }
      }
      if (authGen !== authGenRef.current) return;
      const ch = chRes.challenge as { id: string; challenge: string; rpId: string };
      const created = (await navigator.credentials.create({
        publicKey: {
          challenge: urlBase64ToUint8Array(ch.challenge) as BufferSource,
          rp: { name: 'Tekon ADE', id: ch.rpId },
          user: {
            id: new TextEncoder().encode(ch.id),
            name: 'tekon-operator',
            displayName: 'Tekon Operator',
          },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }], // ES256 P-256
          authenticatorSelection: {
            userVerification: 'required',
            residentKey: 'preferred',
          },
          timeout: 60_000,
        },
      })) as PublicKeyCredential | null;
      if (authGen !== authGenRef.current) return;
      if (!created) {
        onNotify('Passkey 注册已取消');
        return;
      }
      const resp = created.response as AuthenticatorAttestationResponse;
      const spki = resp.getPublicKey?.();
      const authData = resp.getAuthenticatorData?.();
      if (!spki || !authData) {
        onNotify('浏览器未返回 SPKI 公钥或 authenticatorData，请使用现代 Safari/Chrome');
        return;
      }
      await rpc.callWithOptions(
        'device.completePasskeyRegistration',
        {
          challengeId: ch.id,
          credentialId: created.id,
          publicKeyPem: spkiDerToPem(spki),
          clientDataJsonBase64Url: bytesToBase64Url(new Uint8Array(resp.clientDataJSON)),
          authenticatorDataBase64Url: bytesToBase64Url(new Uint8Array(authData)),
          label: `Browser Passkey (${new Date().toLocaleDateString()})`,
        },
        { token: pinnedToken, projectId: pinnedProjectId },
      );
      if (authGen !== authGenRef.current) return;
      onNotify('Passkey 已通过服务端挑战验证并绑定');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : 'Passkey 注册失败');
      }
    } finally {
      if (authGen === authGenRef.current) setPasskeyBusy(false);
    }
  }

  const larkCli = imStatus?.larkCli ?? {};
  const larkReady = Boolean(larkCli.installed && larkCli.botReady);
  const availableLarkProfiles = imStatus?.availableProfiles ?? [];
  const effectiveLarkProfile = imStatus?.config?.effectiveProfile ?? null;
  const larkAppName = typeof larkCli.appName === 'string' && larkCli.appName.trim() ? larkCli.appName.trim() : null;
  const larkDiagnosticErr =
    (typeof larkCli.error === 'string' && larkCli.error.trim()) ||
    imStatus?.larkGateway.lastError ||
    null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-testid="anywhere-settings-panel">
      {/* ── 1. Zero-Trust Device Pairing ── */}
      <div className="wb-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <strong style={{ fontSize: 13.5 }}>移动端 PWA 与零信任设备配对</strong>
          <span className="wb-tb-tag">单次配对码 · 可随时吊销</span>
        </div>

        <div className="wb-f-grid2" style={{ marginBottom: 10 }}>
          <div className="wb-f-grp">
            <label htmlFor="pair-label">设备备注</label>
            <input
              id="pair-label"
              className="wb-input"
              value={pairLabel}
              onChange={(e) => setPairLabel(e.target.value)}
              placeholder="例如：iPhone 16 Pro / iPad"
            />
          </div>
          <div className="wb-f-grp">
            <label htmlFor="pair-project">授权项目范围</label>
            <select
              id="pair-project"
              className="wb-select"
              value={pairProjectId}
              onChange={(e) => setPairProjectId(e.target.value)}
            >
              <option value="*">全部已注册项目 (*)</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
          {(['read', 'operate', 'approve'] as const).map((sc) => (
            <label key={sc} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={pairScopes.includes(sc)}
                onChange={() => togglePairScope(sc)}
              />
              <span className="wb-mono">{sc}</span>
            </label>
          ))}
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
            <span>有效期(天)</span>
            <input
              type="number"
              min={1}
              max={90}
              className="wb-input"
              style={{ width: 68 }}
              value={pairTtlDays}
              onChange={(e) => setPairTtlDays(Math.max(1, Math.min(90, Number(e.target.value) || 30)))}
            />
          </label>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            disabled={creatingPair}
            data-testid="create-pairing-btn"
            onClick={() => void handleCreatePairing()}
          >
            {creatingPair ? '生成中…' : '生成一次性配对链接'}
          </button>
        </div>

        {createdPair ? (
          <div className="wb-pair-result" data-testid="pairing-result-box">
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
              配对链接已生成（仅展示一次，到期时间：{new Date(createdPair.expiresAt).toLocaleTimeString()}）
            </div>
            <div className="wb-mono" style={{ fontSize: 11.5, wordBreak: 'break-all', marginBottom: 6 }}>
              配对码：{createdPair.pairingCode}
            </div>
            {createdPair.pairingUrl ? (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <code className="wb-mono" style={{ fontSize: 11, wordBreak: 'break-all', flex: 1 }}>
                  {createdPair.pairingUrl}
                </code>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  onClick={() => {
                    void navigator.clipboard?.writeText(createdPair.pairingUrl ?? createdPair.pairingCode);
                    onNotify('已复制配对链接');
                  }}
                >
                  复制链接
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-t)', marginBottom: 6 }}>
            已配对设备 ({devices.length})
          </div>
          {devices.length === 0 ? (
            <div className="wb-empty-note">暂无已配对远程设备。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {devices.map((dev) => (
                <div
                  key={dev.id}
                  className="wb-step-row"
                  style={{ marginBottom: 0 }}
                  data-testid={`paired-device-${dev.id}`}
                >
                  <div className="wb-step-main">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong style={{ fontSize: 13 }}>{dev.name}</strong>
                        <span className="wb-tb-tag wb-mono">{dev.surface}</span>
                        <span className="wb-mono" style={{ fontSize: 11, color: 'var(--text-t)' }}>
                          {dev.scopes.join(', ')}
                        </span>
                      </div>
                      <div className="wb-mono" style={{ fontSize: 11, color: 'var(--text-t)', marginTop: 2 }}>
                        {dev.id} · 最近活跃：{dev.lastSeenAt ? new Date(dev.lastSeenAt).toLocaleString() : '刚配对'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs wb-btn-danger"
                      onClick={() => void handleRevokeDevice(dev.id)}
                    >
                      吊销
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── 2. Web Push & PWA ── */}
      <div className="wb-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <strong style={{ fontSize: 13.5 }}>Web Push 推送通知</strong>
          <button
            type="button"
            className={`wb-btn wb-btn-xs ${pushSubscribed ? '' : 'wb-btn-primary'}`}
            disabled={!pushSupported || pushBusy}
            onClick={() => void handleToggleWebPush()}
          >
            {!pushSupported ? '浏览器不支持' : pushSubscribed ? '取消订阅' : '开启本机推送'}
          </button>
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-s)', lineHeight: 1.55 }}>
          推送仅包含任务标题、状态与安全跳转路径，<strong>绝不经过推送服务器传输代码、Prompt 或密钥</strong>。
          iOS Safari（16.4+）请先点「分享 → 添加到主屏幕」后从主屏幕打开再开启推送。
        </div>
      </div>

      {/* ── 3. Feishu / Lark IM Gateway ── */}
      <div className="wb-card" data-testid="feishu-im-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13.5 }}>飞书 / Lark 双向控制（出站 WebSocket）</strong>
            <span className={`wb-tb-tag ${larkReady ? 'wb-tag-ok' : ''}`} data-testid="lark-cli-status-badge">
              lark-cli:{' '}
              {imStatus === null
                ? '检测中…'
                : larkReady
                  ? 'Bot 已就绪'
                  : larkCli.installed
                    ? '未完成 Bot 认证'
                    : '未安装'}
            </span>
            <span className="wb-tb-tag wb-mono" data-testid="lark-active-profile-badge">
              {effectiveLarkProfile ? `Profile: ${effectiveLarkProfile}` : '默认 Profile'}
              {larkAppName ? ` · ${larkAppName}` : ''}
            </span>
            <span className="wb-tb-tag">
              网关：{imStatus?.larkGateway.running ? (imStatus.larkGateway.connected ? '已连接' : '启动中') : '已停止'}
            </span>
          </div>
          <button
            type="button"
            className={`wb-btn wb-btn-xs ${imStatus?.larkGateway.running ? '' : 'wb-btn-primary'}`}
            disabled={imBusy || imConfigBusy || (!imStatus?.larkGateway.running && !larkReady)}
            onClick={() => void handleToggleLarkGateway()}
          >
            {imStatus?.larkGateway.running ? '停止飞书网关' : '启动飞书网关'}
          </button>
        </div>

        {/* Quick Feishu Profile & Auto-Start Config */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-end',
            gap: 10,
            flexWrap: 'wrap',
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--bg-subtle, rgba(127,127,127,0.06))',
            marginBottom: 10,
          }}
          data-testid="feishu-quick-config"
        >
          <div className="wb-f-grp" style={{ flex: '1 1 220px', marginBottom: 0 }}>
            <label htmlFor="im-lark-profile">飞书 Profile（隔离多机器人）</label>
            <select
              id="im-lark-profile"
              className="wb-select"
              data-testid="lark-profile-select"
              disabled={!imConfigLoaded || imConfigBusy || imBusy}
              value={imConfigProfile}
              onChange={(e) => {
                setImConfigProfile(e.target.value);
                imProfileDirtyRef.current = true;
                setImProfileDirty(true);
              }}
            >
              <option value="">默认配置（跟随 lark-cli 当前活跃账号）</option>
              {availableLarkProfiles.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                  {p.appId ? ` (${p.appId})` : ''}
                  {p.active ? ' · 默认' : ''}
                </option>
              ))}
              {imConfigProfile &&
              !availableLarkProfiles.some((p) => p.name === imConfigProfile) ? (
                <option value={imConfigProfile}>{imConfigProfile}（自定义）</option>
              ) : null}
            </select>
          </div>
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12.5,
              height: 32,
              cursor: !imConfigLoaded || imConfigBusy || imBusy ? 'not-allowed' : 'pointer',
              userSelect: 'none',
            }}
          >
            <input
              type="checkbox"
              data-testid="lark-autostart-checkbox"
              disabled={!imConfigLoaded || imConfigBusy || imBusy}
              checked={imConfigAutoStart}
              onChange={(e) => {
                setImConfigAutoStart(e.target.checked);
                imAutoStartDirtyRef.current = true;
                setImAutoStartDirty(true);
              }}
            />
            <span>启动 <code className="wb-mono">tekon ui</code> 时自动连接</span>
          </label>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            style={{ height: 32 }}
            data-testid="lark-config-save-btn"
            disabled={!imConfigLoaded || imConfigBusy || imBusy || (!imProfileDirty && !imAutoStartDirty)}
            onClick={() => void handleSaveImConfig()}
          >
            {imConfigBusy ? '保存中…' : '保存配置'}
          </button>
          {imLoadError && !imConfigLoaded ? (
            <button
              type="button"
              className="wb-btn wb-btn-xs"
              style={{ height: 32 }}
              data-testid="lark-config-retry-btn"
              onClick={() => void loadAll()}
            >
              重试加载
            </button>
          ) : null}
        </div>

        {larkDiagnosticErr ? (
          <div
            style={{
              fontSize: 12,
              color: 'var(--danger, #d93025)',
              marginBottom: 8,
              lineHeight: 1.5,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
            }}
            data-testid="lark-diagnostic-error"
          >
            <span>当前诊断：{larkDiagnosticErr}</span>
            {larkDiagnosticErr.includes('LARK_INVALID_PROFILE') ? (
              <button
                type="button"
                className="wb-btn wb-btn-xs"
                disabled={imConfigBusy || imBusy}
                data-testid="lark-reset-default-btn"
                onClick={async () => {
                  const authGen = authGenRef.current;
                  setImConfigBusy(true);
                  try {
                    const res = await rpc.call('im.updateConfig', { profile: null });
                    if (authGen !== authGenRef.current) return;
                    loadSeqRef.current += 1;
                    setImConfigProfile('');
                    imProfileDirtyRef.current = false;
                    setImProfileDirty(false);
                    setImStatus((prev) => ({
                      larkCli: res.larkCli,
                      larkGateway: res.larkGateway,
                      config: res.config,
                      availableProfiles: res.availableProfiles,
                      bindingCount: prev?.bindingCount ?? imBindings.length,
                    }));
                    onNotify('已重置为默认飞书 Profile');
                  } catch (err) {
                    if (authGen === authGenRef.current) {
                      onNotify(err instanceof Error ? err.message : '重置失败');
                    }
                  } finally {
                    if (authGen === authGenRef.current) setImConfigBusy(false);
                  }
                }}
              >
                重置为默认配置
              </button>
            ) : null}
          </div>
        ) : null}

        <div style={{ fontSize: 12, color: 'var(--text-s)', marginBottom: 10, lineHeight: 1.55 }}>
          开启自动连接后，日常只需执行 <code className="wb-mono">tekon ui</code> 即可自动接入所选机器人（临时指定可用 <code className="wb-mono">tekon ui --lark tekon</code> 或 <code className="wb-mono">--no-lark</code>）。
          支持 <code className="wb-mono">/list /status /run /pause /resume /approve /steer</code>；
          <strong>创建 PR、Push、Merge 与宿主逃生舱在 IM 中硬拒绝</strong>，仅提供安全深链跳转 Web/PWA 强认证完成。
        </div>

        <div className="wb-f-grid2" style={{ marginBottom: 8 }}>
          <div className="wb-f-grp">
            <label htmlFor="im-openid">飞书用户 Open ID（白名单）</label>
            <input
              id="im-openid"
              className="wb-input"
              value={bindOpenId}
              onChange={(e) => setBindOpenId(e.target.value)}
              placeholder="ou_xxxxxxxxxxxxxxxx"
            />
          </div>
          <div className="wb-f-grp">
            <label htmlFor="im-principal">绑定最小权限 Token（禁止 Owner）</label>
            <select
              id="im-principal"
              className="wb-select"
              value={bindPrincipalId}
              onChange={(e) => setBindPrincipalId(e.target.value)}
            >
              {principals.length === 0 ? (
                <option value="">请先在「访问令牌」创建 issued-token</option>
              ) : (
                principals.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} ({p.scopes.join('/')})
                  </option>
                ))
              )}
            </select>
          </div>
          <div className="wb-f-grp">
            <label htmlFor="im-chatid">可选默认 Chat ID</label>
            <input
              id="im-chatid"
              className="wb-input"
              value={bindChatId}
              onChange={(e) => setBindChatId(e.target.value)}
              placeholder="oc_xxxxxxxxxxxxxxxx（可选）"
            />
          </div>
          <div className="wb-f-grp">
            <label htmlFor="im-display">备注名称</label>
            <input
              id="im-display"
              className="wb-input"
              value={bindDisplayName}
              onChange={(e) => setBindDisplayName(e.target.value)}
              placeholder="例如：本人飞书"
            />
          </div>
        </div>

        <button
          type="button"
          className="wb-btn wb-btn-xs wb-btn-primary"
          disabled={imBusy || !bindOpenId.trim() || !bindPrincipalId}
          onClick={() => void handleBindIm()}
        >
          添加白名单绑定
        </button>

        {imBindings.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
            {imBindings.map((b) => (
              <div key={b.id} className="wb-step-row" style={{ marginBottom: 0 }}>
                <div className="wb-step-main">
                  <div>
                    <strong style={{ fontSize: 12.5 }}>{b.displayName}</strong>
                    <span className="wb-mono" style={{ marginLeft: 8, fontSize: 11, color: 'var(--text-t)' }}>
                      {b.externalUserId} → {b.principalId}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs wb-btn-danger"
                    onClick={() => void handleUnbindIm(b.id)}
                  >
                    解绑
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* ── 4. Passkey / WebAuthn Step-Up ── */}
      <div className="wb-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong style={{ fontSize: 13.5 }}>Passkey / 生物识别二次强认证</strong>
            <span className="wb-tb-tag">已注册 {passkeys.length} 枚</span>
          </div>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            disabled={passkeyBusy}
            data-testid="register-passkey-btn"
            onClick={() => void handleRegisterPasskey()}
          >
            {passkeyBusy ? '验证中…' : '绑定本设备 Passkey'}
          </button>
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-s)', lineHeight: 1.55 }}>
          已配对远程设备触发高危操作（如创建 PR）时，需完成与具体 <code className="wb-mono">projectId + action + runId</code> 绑定的单次 WebAuthn Passkey 强认证。
        </div>
      </div>
    </div>
  );
}
