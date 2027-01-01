import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { rpc } from '../../lib/rpc-client.js';
import type { RpcProcedureMap } from '../../../shared/rpc-contract.js';

type SessionSnapshot = RpcProcedureMap['orchestratorSession.get']['output'];
type OrchestratorSession = NonNullable<SessionSnapshot['session']>;
type OrchestratorTurn = SessionSnapshot['turns'][number];

function turnDeepLink(turn: OrchestratorTurn): string | null {
  const direct = turn.metadata.webDeepLink;
  return direct?.startsWith('/') ? direct : null;
}

export function OrchestratorSessionPanel({
  projectId,
  runId,
  refreshKey = 0,
  showComposer = true,
  onTaskChanged,
}: {
  projectId?: string;
  runId?: string;
  refreshKey?: number;
  showComposer?: boolean;
  onTaskChanged?: () => Promise<void> | void;
}) {
  const navigate = useNavigate();
  const [session, setSession] = useState<OrchestratorSession | null>(null);
  const [turns, setTurns] = useState<OrchestratorTurn[]>([]);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      const result = await rpc.call('orchestratorSession.get', {
        projectId,
        runId,
        turnLimit: 60,
      });
      if (seq !== requestSeq.current) return;
      setSession(result.session);
      setTurns(result.turns);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setSession(null);
      setTurns([]);
      setError(err instanceof Error ? err.message : '主控会话暂时不可用');
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [projectId, runId]);

  useEffect(() => {
    setText('');
  }, [projectId]);

  useEffect(() => {
    setSession(null);
    setTurns([]);
    void refresh();
    return () => {
      requestSeq.current += 1;
    };
  }, [refresh, refreshKey]);

  async function sendMessage() {
    const message = text.trim();
    if (!message || sending) return;
    const seq = requestSeq.current;
    setSending(true);
    setError(null);
    try {
      const result = await rpc.call('orchestratorSession.sendMessage', {
        sessionId: session?.id,
        projectId,
        runId,
        text: message,
      });
      if (seq !== requestSeq.current) return;
      setText('');
      setSession(result.session);
      await onTaskChanged?.();
      if (seq !== requestSeq.current) return;
      const linkedRunId = result.linkedTask?.runId ?? result.session.activeRunId;
      if (linkedRunId && linkedRunId !== runId) {
        navigate(`/tasks/${encodeURIComponent(linkedRunId)}`);
      } else await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送失败');
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="wb-orch-session" data-testid="orchestrator-session-panel" aria-label="主控会话">
      <div className="wb-orch-session-head">
        <div>
          <h2>主控会话</h2>
          <p>实时查看任务状态，发送目标、问题或补充要求。</p>
        </div>
        <button type="button" className="wb-btn wb-btn-xs" onClick={() => void refresh()} disabled={loading || sending}>
          刷新
        </button>
      </div>

      <div className="wb-orch-turns" aria-live="polite">
        {loading && turns.length === 0 ? <div className="wb-empty-note">正在读取会话…</div> : null}
        {!loading && turns.length === 0 && !error ? (
          <div className="wb-orch-empty">从这里问进度、补充要求，或提交下一个目标。</div>
        ) : null}
        {turns.map((turn) => {
          const deepLink = turnDeepLink(turn);
          const target = turn.linkedRunId || runId || session?.activeRunId;
          return (
            <article key={turn.id} className={`wb-orch-turn ${turn.role === 'user' ? 'user' : 'assistant'}`}>
              <div className="wb-orch-turn-label">{turn.role === 'user' ? '你' : '主控'}</div>
              <p>{turn.content}</p>
              {target && !deepLink ? (
                <button
                  type="button"
                  className="wb-orch-run-link"
                  onClick={() => navigate(`/tasks/${encodeURIComponent(target)}`)}
                >
                  打开关联任务
                </button>
              ) : null}
              {deepLink ? (
                <button type="button" className="wb-orch-run-link" onClick={() => navigate(deepLink)}>
                  {deepLink.includes('view=nodes')
                    ? '前往节点状态'
                    : deepLink.includes('view=delivery')
                      ? '前往交付审阅'
                      : '前往主控台'}
                </button>
              ) : null}
            </article>
          );
        })}
      </div>

      {error ? <div className="wb-orch-error" role="status">{error}</div> : null}
      {showComposer ? (
        <form
          className="wb-orch-composer"
          onSubmit={(event) => {
            event.preventDefault();
            void sendMessage();
          }}
        >
          <textarea
            data-testid="orchestrator-session-input"
            aria-label="发送给主控"
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void sendMessage();
              }
            }}
            placeholder="发送给主控…"
            rows={2}
            maxLength={8192}
          />
          <button
            type="submit"
            className="wb-btn wb-btn-primary"
            data-testid="orchestrator-session-send-btn"
            disabled={!text.trim() || sending}
          >
            {sending ? '发送中…' : '发送'}
          </button>
        </form>
      ) : null}
    </section>
  );
}
