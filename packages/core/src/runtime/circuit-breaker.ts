export interface CircuitBreakerEntry {
  key: string;
  driver: string;
  model: string;
  reason: string;
  trippedAt: string;
  expiresAt: string;
  runId?: string;
  nodeId?: string;
}

export const DEFAULT_CIRCUIT_BREAKER_TTL_MS = 5 * 60 * 1000;

export class ModelCircuitBreaker {
  private readonly entries = new Map<string, CircuitBreakerEntry>();
  private readonly ttlMs: number;
  private readonly nowFn: () => number;

  constructor(options: { ttlMs?: number; nowFn?: () => number } = {}) {
    this.ttlMs = Math.max(1000, options.ttlMs ?? DEFAULT_CIRCUIT_BREAKER_TTL_MS);
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  static makeKey(driver: string, model: string): string {
    return `${driver.trim()}::${model.trim() || 'default'}`;
  }

  trip(input: {
    driver: string;
    model: string;
    reason: string;
    runId?: string;
    nodeId?: string;
    ttlMs?: number;
  }): CircuitBreakerEntry {
    const now = this.nowFn();
    const key = ModelCircuitBreaker.makeKey(input.driver, input.model);
    const ttl = Math.max(1000, input.ttlMs ?? this.ttlMs);
    const entry: CircuitBreakerEntry = {
      key,
      driver: input.driver.trim(),
      model: input.model.trim() || 'default',
      reason: input.reason,
      trippedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttl).toISOString(),
      runId: input.runId,
      nodeId: input.nodeId,
    };
    this.entries.set(key, entry);
    return entry;
  }

  isOpen(driver: string, model: string): boolean {
    return this.getEntry(driver, model) !== null;
  }

  getEntry(driver: string, model: string): CircuitBreakerEntry | null {
    const key = ModelCircuitBreaker.makeKey(driver, model);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.nowFn() >= Date.parse(entry.expiresAt)) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  reset(driver: string, model: string): boolean {
    return this.entries.delete(ModelCircuitBreaker.makeKey(driver, model));
  }

  resetAll(): number {
    const count = this.entries.size;
    this.entries.clear();
    return count;
  }

  listOpen(): CircuitBreakerEntry[] {
    const now = this.nowFn();
    const open: CircuitBreakerEntry[] = [];
    for (const [key, entry] of this.entries.entries()) {
      if (now >= Date.parse(entry.expiresAt)) {
        this.entries.delete(key);
      } else {
        open.push(entry);
      }
    }
    return open.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  }
}
