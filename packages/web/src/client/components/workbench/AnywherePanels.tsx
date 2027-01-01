import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/auth-context.js';
import {
  ApiClientError,
  getRpcProjectId,
  getRpcSessionToken,
  rpc,
} from '../../lib/rpc-client.js';
import { WbIcons } from './AgentIcon.js';
import { TokensSettingsPanel, type HubProjectItem } from './HubPanels.js';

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
  if (reason === 'awaiting_human_answer') return '待回答主控提问';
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
            <strong style={{ fontSize: 14.5 }}>待处理</strong>
            {items.length > 0 ? <span className="wb-badge-warn">{items.length}</span> : null}
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="wb-icon-btn wb-icon-btn-sm"
              disabled={loading}
              onClick={() => void onRefresh()}
              title="刷新"
              aria-label="刷新"
            >
              {WbIcons.reuse}
            </button>
            <button
              type="button"
              className="wb-icon-btn wb-icon-btn-sm"
              onClick={onClose}
              title="关闭"
              aria-label="关闭待办收件箱"
            >
              {WbIcons.stop}
            </button>
          </div>
        </div>

        <div className="wb-inbox-list">
          {partialErrors > 0 ? (
            <div className="wb-action-strip" role="alert" style={{ marginLeft: 0, marginBottom: 4 }}>
              <span className="wb-as-title">{partialErrors} 个项目暂不可达</span>
            </div>
          ) : null}
          {items.length === 0 && partialErrors === 0 ? (
            <div className="wb-empty-note" style={{ padding: '24px 0', textAlign: 'center' }}>
              暂无待处理任务
            </div>
          ) : items.length === 0 ? null : (
            items.map((item) => (
              <div
                key={`${item.projectId}:${item.runId}`}
                className="wb-inbox-item"
                data-testid={`inbox-item-${item.runId}`}
              >
                <div className="wb-inbox-meta">
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-s)' }}>{item.projectName}</span>
                  <span className="wb-badge-warn">{pauseReasonLabel(item.pauseReason)}</span>
                  <span className="wb-mono" style={{ color: 'var(--text-t)', marginLeft: 'auto' }}>
                    {new Date(item.updatedAt).toLocaleTimeString()}
                  </span>
                </div>
                <div className="wb-inbox-title">{item.title}</div>
                {item.currentNodeName ? (
                  <div style={{ fontSize: 12, color: 'var(--text-t)' }}>{item.currentNodeName}</div>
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
                    打开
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
  initialSubTab = 'feishu',
  onNotify,
}: {
  projects: HubProjectItem[];
  initialSubTab?: 'feishu' | 'devices' | 'tokens';
  onNotify: (msg: string) => void;
}) {
  const [subTab, setSubTab] = useState<'feishu' | 'devices' | 'tokens'>(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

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

  const PAIR_SCOPE_LABELS: Record<'read' | 'operate' | 'approve', string> = {
    read: '只读',
    operate: '执行',
    approve: '审批',
  };

  return (
    <div data-testid="anywhere-settings-panel">
      <div className="wb-seg" role="tablist" aria-label="远程与 IM 分区">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'feishu'}
          className={`wb-seg-btn ${subTab === 'feishu' ? 'active' : ''}`}
          onClick={() => {
            setSubTab('feishu');
            void loadAll();
          }}
        >
          飞书 IM
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'devices'}
          className={`wb-seg-btn ${subTab === 'devices' ? 'active' : ''}`}
          onClick={() => setSubTab('devices')}
        >
          设备与推送
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'tokens'}
          className={`wb-seg-btn ${subTab === 'tokens' ? 'active' : ''}`}
          onClick={() => setSubTab('tokens')}
        >
          访问令牌
        </button>
      </div>

      {/* ── Sub 1: Feishu / Lark IM Gateway ── */}
      {subTab === 'feishu' ? (
        <div className="wb-card" data-testid="feishu-im-card">
          <div className="wb-section">
            <div className="wb-section-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span className="wb-section-title">飞书机器人</span>
                <span
                  className="wb-tb-status"
                  style={{
                    color: imStatus?.larkGateway.running
                      ? 'var(--pass-t)'
                      : larkReady
                        ? 'var(--text-s)'
                        : 'var(--pend-t)',
                  }}
                  data-testid="lark-cli-status-badge"
                >
                  <span
                    className={`wb-s-dot ${
                      imStatus?.larkGateway.running
                        ? 'done'
                        : larkReady
                          ? 'paused'
                          : 'confirm'
                    }`}
                  />
                  {imStatus === null
                    ? '检测中…'
                    : imStatus.larkGateway.running
                      ? imStatus.larkGateway.connected
                        ? '已连接'
                        : '启动中'
                      : larkReady
                        ? 'Bot 已就绪'
                        : larkCli.installed
                          ? '未认证'
                          : '未安装 lark-cli'}
                </span>
                <span
                  className="wb-mono"
                  style={{ color: 'var(--text-t)' }}
                  data-testid="lark-active-profile-badge"
                >
                  {effectiveLarkProfile ? `Profile: ${effectiveLarkProfile}` : '默认'}
                  {larkAppName ? ` · ${larkAppName}` : ''}
                </span>
              </div>
              <button
                type="button"
                className={`wb-btn wb-btn-xs ${imStatus?.larkGateway.running ? '' : 'wb-btn-primary'}`}
                disabled={imBusy || imConfigBusy || (!imStatus?.larkGateway.running && !larkReady)}
                onClick={() => void handleToggleLarkGateway()}
              >
                {imStatus?.larkGateway.running ? '停止' : '启动'}
              </button>
            </div>

            <div className="wb-inline-bar" data-testid="feishu-quick-config">
              <div className="wb-f-grp" style={{ flex: '1 1 220px', marginBottom: 0 }}>
                <label htmlFor="im-lark-profile">Profile</label>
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
                  <option value="">默认</option>
                  {availableLarkProfiles.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}
                      {p.appId ? ` (${p.appId})` : ''}
                      {p.active ? ' · 默认' : ''}
                    </option>
                  ))}
                  {imConfigProfile &&
                  !availableLarkProfiles.some((p) => p.name === imConfigProfile) ? (
                    <option value={imConfigProfile}>{imConfigProfile}</option>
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
                  color: 'var(--text-s)',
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
                <span>启动时自动连接</span>
              </label>
              <button
                type="button"
                className="wb-btn wb-btn-xs wb-btn-primary"
                style={{ height: 32 }}
                data-testid="lark-config-save-btn"
                disabled={!imConfigLoaded || imConfigBusy || imBusy || (!imProfileDirty && !imAutoStartDirty)}
                onClick={() => void handleSaveImConfig()}
              >
                {imConfigBusy ? '保存中…' : '保存'}
              </button>
              {imLoadError && !imConfigLoaded ? (
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  style={{ height: 32 }}
                  data-testid="lark-config-retry-btn"
                  onClick={() => void loadAll()}
                >
                  重试
                </button>
              ) : null}
            </div>

            {larkDiagnosticErr ? (
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--fail-t)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
                data-testid="lark-diagnostic-error"
              >
                <span>{larkDiagnosticErr}</span>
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
                        onNotify('已重置为默认 Profile');
                      } catch (err) {
                        if (authGen === authGenRef.current) {
                          onNotify(err instanceof Error ? err.message : '重置失败');
                        }
                      } finally {
                        if (authGen === authGenRef.current) setImConfigBusy(false);
                      }
                    }}
                  >
                    重置默认
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="wb-section">
            <div className="wb-section-head">
              <span className="wb-section-title">白名单 ({imBindings.length})</span>
            </div>

            <div className="wb-f-grid2">
              <div className="wb-f-grp">
                <label htmlFor="im-openid">飞书 Open ID</label>
                <input
                  id="im-openid"
                  className="wb-input"
                  value={bindOpenId}
                  onChange={(e) => setBindOpenId(e.target.value)}
                  placeholder="ou_..."
                />
              </div>
              <div className="wb-f-grp">
                <label htmlFor="im-principal">授权令牌</label>
                <select
                  id="im-principal"
                  className="wb-select"
                  value={bindPrincipalId}
                  onChange={(e) => setBindPrincipalId(e.target.value)}
                >
                  {principals.length === 0 ? (
                    <option value="">请先在「访问令牌」签发</option>
                  ) : (
                    principals.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div className="wb-f-grp" style={{ marginBottom: 0 }}>
                <label htmlFor="im-chatid">群聊 ID（可选）</label>
                <input
                  id="im-chatid"
                  className="wb-input"
                  value={bindChatId}
                  onChange={(e) => setBindChatId(e.target.value)}
                  placeholder="oc_..."
                />
              </div>
              <div className="wb-f-grp" style={{ marginBottom: 0 }}>
                <label htmlFor="im-display">备注</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    id="im-display"
                    className="wb-input"
                    value={bindDisplayName}
                    onChange={(e) => setBindDisplayName(e.target.value)}
                    placeholder="如：本人"
                  />
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    disabled={imBusy || !bindOpenId.trim() || !bindPrincipalId}
                    onClick={() => void handleBindIm()}
                  >
                    绑定
                  </button>
                </div>
              </div>
            </div>

            {imBindings.length > 0 ? (
              <div className="wb-flat-list" style={{ marginTop: 12 }}>
                {imBindings.map((b) => (
                  <div key={b.id} className="wb-flat-row">
                    <div>
                      <strong style={{ fontSize: 13 }}>{b.displayName}</strong>
                      <span className="wb-mono" style={{ marginLeft: 8, color: 'var(--text-t)' }}>
                        {b.externalUserId}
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
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : subTab === 'devices' ? (
        <div className="wb-card">
          {/* 1. Mobile Device Pairing */}
          <div className="wb-section">
            <div className="wb-section-head">
              <span className="wb-section-title">设备配对</span>
            </div>

            <div className="wb-f-grid2">
              <div className="wb-f-grp">
                <label htmlFor="pair-label">设备名称</label>
                <input
                  id="pair-label"
                  className="wb-input"
                  value={pairLabel}
                  onChange={(e) => setPairLabel(e.target.value)}
                  placeholder="如：iPhone / iPad"
                />
              </div>
              <div className="wb-f-grp">
                <label htmlFor="pair-project">项目范围</label>
                <select
                  id="pair-project"
                  className="wb-select"
                  value={pairProjectId}
                  onChange={(e) => setPairProjectId(e.target.value)}
                >
                  <option value="*">全部项目</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <div style={{ display: 'flex', gap: 12, fontSize: 12.5 }}>
                {(['read', 'operate', 'approve'] as const).map((sc) => (
                  <label key={sc} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={pairScopes.includes(sc)}
                      onChange={() => togglePairScope(sc)}
                    />
                    {PAIR_SCOPE_LABELS[sc]}
                  </label>
                ))}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-s)' }}>
                  <span>有效期</span>
                  <input
                    type="number"
                    min={1}
                    max={90}
                    className="wb-input"
                    style={{ width: 64 }}
                    value={pairTtlDays}
                    onChange={(e) => setPairTtlDays(Math.max(1, Math.min(90, Number(e.target.value) || 30)))}
                    aria-label="有效期天数"
                  />
                  <span>天</span>
                </label>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs wb-btn-primary"
                  disabled={creatingPair}
                  data-testid="create-pairing-btn"
                  onClick={() => void handleCreatePairing()}
                >
                  {creatingPair ? '生成中…' : '生成配对链接'}
                </button>
              </div>
            </div>

            {createdPair ? (
              <div className="wb-pair-result" data-testid="pairing-result-box" style={{ marginTop: 10, marginBottom: 0 }}>
                <div className="wb-mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                  {createdPair.pairingUrl || createdPair.pairingCode}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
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
                  <span className="wb-mono" style={{ color: 'var(--text-t)' }}>
                    有效至 {new Date(createdPair.expiresAt).toLocaleTimeString()}
                  </span>
                </div>
              </div>
            ) : null}

            {devices.length > 0 ? (
              <div className="wb-flat-list" style={{ marginTop: 12 }}>
                {devices.map((dev) => (
                  <div key={dev.id} className="wb-flat-row" data-testid={`paired-device-${dev.id}`}>
                    <div>
                      <strong style={{ fontSize: 13 }}>{dev.name}</strong>
                      <div style={{ fontSize: 11.5, color: 'var(--text-t)', marginTop: 2 }}>
                        {dev.surface} · {dev.scopes.map((s) => PAIR_SCOPE_LABELS[s as keyof typeof PAIR_SCOPE_LABELS] ?? s).join(' / ')}
                        {dev.lastSeenAt ? ` · ${new Date(dev.lastSeenAt).toLocaleDateString()}` : ''}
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
                ))}
              </div>
            ) : null}
          </div>

          {/* 2. Web Push & Passkey (clean 2-row utility controls, zero explanatory prose) */}
          <div className="wb-section">
            <div className="wb-flat-list">
              <div className="wb-flat-row">
                <div>
                  <strong style={{ fontSize: 13 }}>推送通知</strong>
                  <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-t)' }}>
                    {!pushSupported ? '浏览器不支持' : pushSubscribed ? '已开启' : '未开启'}
                  </span>
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  disabled={!pushSupported || pushBusy}
                  onClick={() => void handleToggleWebPush()}
                >
                  {pushSubscribed ? '关闭' : '开启'}
                </button>
              </div>
              <div className="wb-flat-row">
                <div>
                  <strong style={{ fontSize: 13 }}>Passkey 二次认证</strong>
                  <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-t)' }}>
                    已绑定 {passkeys.length} 枚
                  </span>
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  disabled={passkeyBusy}
                  data-testid="register-passkey-btn"
                  onClick={() => void handleRegisterPasskey()}
                >
                  {passkeyBusy ? '验证中…' : '绑定本设备'}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <TokensSettingsPanel
          projects={projects}
          onChanged={() => void loadAll()}
          onNotify={onNotify}
        />
      )}
    </div>
  );
}
