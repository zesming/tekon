import type { TekonDatabase } from '../db/connection.js';
import type { ModelCircuitBreaker } from '../runtime/circuit-breaker.js';

export interface ModelRecommendationItem {
  roleId: string;
  driver: string;
  model: string;
  sampleCount: number;
  passCount: number;
  failCount: number;
  passRate: number;
  smoothedPassRate: number;
  avgDurationMs: number;
  avgCostUsd: number | null;
  costPerPassUsd: number | null;
  avgCacheReusePercent: number | null;
  score: number;
  confidence: 'low' | 'medium' | 'high';
  circuitOpen: boolean;
  reason: string;
}

/**
 * M3 Eval-Based Model/Role Recommender:
 * Aggregates real historical `execution_attempts` from SQLite per `(role_id, driver, model)`
 * using Laplace/Bayesian smoothing (`(pass + 1) / (total + 2)`) so small noisy samples cannot
 * beat consistently passing models, factoring in latency, cost-per-pass, and live circuit-breaker state!
 */
export function recommendModelsByEval(
  db: TekonDatabase,
  options: {
    roleId?: string;
    circuitBreaker?: ModelCircuitBreaker;
    limit?: number;
  } = {},
): ModelRecommendationItem[] {
  const clauses = [
    "kind = 'node'",
    "status in ('passed', 'failed', 'error')",
    'driver is not null',
    "driver != ''",
  ];
  const params: unknown[] = [];
  if (options.roleId?.trim()) {
    clauses.push('role_id = ?');
    params.push(options.roleId.trim());
  }

  const rows = db
    .prepare(
      `select
         role_id,
         driver,
         coalesce(nullif(model, ''), 'default') as model_key,
         count(*) as total_cnt,
         sum(case when status = 'passed' then 1 else 0 end) as pass_cnt,
         avg(coalesce(duration_ms, 0)) as avg_duration_ms,
         avg(cost_usd) as avg_cost_usd,
         sum(coalesce(cost_usd, 0)) as total_cost_usd,
         avg(cache_reuse_percent) as avg_cache_pct
       from execution_attempts
       where ${clauses.join(' and ')}
       group by role_id, driver, model_key`,
    )
    .all(...params) as Array<{
    role_id: string;
    driver: string;
    model_key: string;
    total_cnt: number;
    pass_cnt: number;
    avg_duration_ms: number;
    avg_cost_usd: number | null;
    total_cost_usd: number;
    avg_cache_pct: number | null;
  }>;

  const items: ModelRecommendationItem[] = rows.map((r) => {
    const sampleCount = Number(r.total_cnt ?? 0);
    const passCount = Number(r.pass_cnt ?? 0);
    const failCount = Math.max(0, sampleCount - passCount);
    const passRate = sampleCount > 0 ? passCount / sampleCount : 0;
    // Laplace smoothing prevents 1/1 (100%) from blindly beating 19/20 (95%)
    const smoothedPassRate = (passCount + 1) / (sampleCount + 2);
    const avgDurationMs = Math.round(Number(r.avg_duration_ms ?? 0));
    const avgCostUsd = r.avg_cost_usd !== null ? Number(Number(r.avg_cost_usd).toFixed(6)) : null;
    const costPerPassUsd =
      passCount > 0 && r.total_cost_usd > 0
        ? Number((Number(r.total_cost_usd) / passCount).toFixed(6))
        : null;
    const avgCacheReusePercent =
      r.avg_cache_pct !== null ? Math.round(Number(r.avg_cache_pct)) : null;
    const circuitOpen = options.circuitBreaker
      ? options.circuitBreaker.isOpen(r.driver, r.model_key)
      : false;

    const confidence: 'low' | 'medium' | 'high' =
      sampleCount >= 10 ? 'high' : sampleCount >= 3 ? 'medium' : 'low';

    // Transparent composite score (0..100):
    // 70% smoothed pass rate + 15% speed efficiency + 15% cost efficiency, minus heavy penalty if circuit open
    const speedFactor = 1 / (1 + avgDurationMs / 60_000);
    const costFactor = costPerPassUsd !== null ? 1 / (1 + costPerPassUsd * 4) : 0.7;
    const rawScore = smoothedPassRate * 70 + speedFactor * 15 + costFactor * 15;
    const score = Number((circuitOpen ? rawScore * 0.2 : rawScore).toFixed(2));

    const reason = circuitOpen
      ? `当前熔断中（历史通过率 ${Math.round(passRate * 100)}%，样本 ${sampleCount}）`
      : `通过率 ${Math.round(passRate * 100)}%（${passCount}/${sampleCount}），均耗 ${(avgDurationMs / 1000).toFixed(1)}s${costPerPassUsd !== null ? `，单次通过成本 $${costPerPassUsd.toFixed(4)}` : ''}`;

    return {
      roleId: r.role_id,
      driver: r.driver,
      model: r.model_key,
      sampleCount,
      passCount,
      failCount,
      passRate: Number(passRate.toFixed(4)),
      smoothedPassRate: Number(smoothedPassRate.toFixed(4)),
      avgDurationMs,
      avgCostUsd,
      costPerPassUsd,
      avgCacheReusePercent,
      score,
      confidence,
      circuitOpen,
      reason,
    };
  });

  items.sort((a, b) => {
    if (a.circuitOpen !== b.circuitOpen) return a.circuitOpen ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    return b.sampleCount - a.sampleCount;
  });

  if (options.limit === undefined) {
    return items;
  }
  const limit = Math.max(1, Math.floor(options.limit));
  return items.slice(0, limit);
}

export interface GroupedModelRecommendations {
  generatedAt: string;
  totalAttemptsAnalyzed: number;
  recommendations: ModelRecommendationItem[];
  byRole: Record<string, ModelRecommendationItem[]>;
}

/**
 * R2-8: Aggregates ALL historical `(role_id, driver, model)` combinations untruncated,
 * computes `totalAttemptsAnalyzed` BEFORE per-role truncation, and returns top `limitPerRole`
 * recommendations independently for every role!
 */
export function recommendModelsGroupedByRole(
  db: TekonDatabase,
  options: {
    roleId?: string;
    circuitBreaker?: ModelCircuitBreaker;
    limitPerRole?: number;
  } = {},
): GroupedModelRecommendations {
  const all = recommendModelsByEval(db, {
    roleId: options.roleId,
    circuitBreaker: options.circuitBreaker,
    // Omit limit so we aggregate ALL role/model combinations without premature truncation!
  });
  const totalAttemptsAnalyzed = all.reduce((sum, r) => sum + r.sampleCount, 0);
  const perRole = Math.max(1, Math.min(20, Math.floor(options.limitPerRole ?? 3)));
  const byRole: Record<string, ModelRecommendationItem[]> = {};
  for (const item of all) {
    const bucket = (byRole[item.roleId] ??= []);
    if (bucket.length < perRole) {
      bucket.push(item);
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    totalAttemptsAnalyzed,
    recommendations: Object.values(byRole).flat(),
    byRole,
  };
}
