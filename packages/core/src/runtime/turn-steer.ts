export interface ActiveTurnSteerRegistration {
  runId: string;
  nodeId: string;
  driver: string;
  /**
   * Attempts to deliver a live mid-turn instruction and waits for explicit protocol acknowledgement.
   * Returns true ONLY when the provider explicitly acknowledged the steer instruction!
   */
  deliver: (instruction: string) => Promise<boolean>;
}

export interface LiveSteerDeliveryResult {
  delivered: boolean;
  mode: 'delivered_live' | 'queued_boundary';
  nodeId: string | null;
  driver: string | null;
  /** Set true when multiple turns are active for the run and caller did not specify `nodeId`. */
  ambiguous?: boolean;
  activeNodeIds?: string[];
}

/**
 * M3 (#14): Live Mid-Turn Steer Registry.
 * Streaming adapters that negotiate live steer capability register an active turn handler while a
 * node is executing; `task.steer` attempts acknowledged live delivery first and cleanly falls back
 * to node-boundary `queued_next` when unsupported, unacknowledged, or ambiguous across parallel turns.
 */
export class ActiveTurnSteerHub {
  private readonly handlers = new Map<string, ActiveTurnSteerRegistration>();

  public register(reg: ActiveTurnSteerRegistration): () => void {
    const key = `${reg.runId}:${reg.nodeId}`;
    this.handlers.set(key, reg);
    return () => {
      const cur = this.handlers.get(key);
      if (cur === reg) {
        this.handlers.delete(key);
      }
    };
  }

  public listActiveForRun(runId: string): ActiveTurnSteerRegistration[] {
    const out: ActiveTurnSteerRegistration[] = [];
    for (const reg of this.handlers.values()) {
      if (reg.runId === runId) out.push(reg);
    }
    return out;
  }

  public async tryDeliverLive(
    runId: string,
    instruction: string,
    nodeId?: string,
  ): Promise<LiveSteerDeliveryResult> {
    let target: ActiveTurnSteerRegistration | null = null;
    if (nodeId) {
      target = this.handlers.get(`${runId}:${nodeId}`) ?? null;
    } else {
      const active = this.listActiveForRun(runId);
      if (active.length > 1) {
        // MF-7: Require explicit node targeting when multiple parallel turns are active!
        return {
          delivered: false,
          mode: 'queued_boundary',
          nodeId: null,
          driver: null,
          ambiguous: true,
          activeNodeIds: active.map((a) => a.nodeId),
        };
      }
      target = active[0] ?? null;
    }

    if (!target) {
      return { delivered: false, mode: 'queued_boundary', nodeId: null, driver: null };
    }
    try {
      const ok = await target.deliver(instruction);
      if (ok) {
        return {
          delivered: true,
          mode: 'delivered_live',
          nodeId: target.nodeId,
          driver: target.driver,
        };
      }
    } catch {
      // Fall back cleanly to node-boundary queued constraint when live delivery fails or is unacknowledged
    }
    return {
      delivered: false,
      mode: 'queued_boundary',
      nodeId: target.nodeId,
      driver: target.driver,
    };
  }
}
