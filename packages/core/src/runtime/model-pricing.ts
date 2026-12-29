export interface ModelPriceRate {
  /** USD per 1M input tokens */
  inputPerMillionUsd: number;
  /** USD per 1M output tokens */
  outputPerMillionUsd: number;
  source: 'builtin' | 'user';
}

export type CostTier = 'low' | 'medium' | 'high' | 'unknown';

export type CostMultiplierCheckResult =
  | {
      ok: true;
      primaryRate: number;
      candidateRate: number;
      ratio: number;
    }
  | {
      ok: false;
      reason: 'cost-unknown' | 'cost-exceeded';
      primaryRate?: number;
      candidateRate?: number;
      ratio?: number;
    };

/**
 * Reference relative pricing catalog (USD / 1M tokens) used for M1a automatic
 * failover cost-multiplier guardrails. Custom models can supply explicit rates
 * in `~/.tekon/agents.yaml`; models with unknown rates fail closed (`cost-unknown`)
 * so automatic failover never silently switches to an unbounded-cost model (I-05).
 */
const BUILTIN_MODEL_PRICING: Record<string, { input: number; output: number }> = {
  // Claude family
  'claude-opus-5-5-high': { input: 15, output: 75 },
  'claude-opus-5-5-medium': { input: 15, output: 75 },
  'claude-opus-5-5-low': { input: 15, output: 75 },
  'claude-opus-4-6': { input: 15, output: 75 },
  'claude-opus-4-5': { input: 15, output: 75 },
  'claude-sonnet-5-5-high': { input: 3, output: 15 },
  'claude-sonnet-5-5-medium': { input: 3, output: 15 },
  'claude-sonnet-5-5-low': { input: 3, output: 15 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-sonnet-4-5': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 0.8, output: 4 },
  'claude-code::default': { input: 3, output: 15 },
  // OpenAI / Codex family
  'gpt-6.3-astra': { input: 10, output: 40 },
  'gpt-6.2-astra': { input: 10, output: 40 },
  'gpt-5.4': { input: 5, output: 20 },
  'gpt-5': { input: 5, output: 20 },
  'gpt-5-mini': { input: 1.25, output: 5 },
  'o3': { input: 10, output: 40 },
  'o4-mini': { input: 1.1, output: 4.4 },
  'codex::default': { input: 5, output: 20 },
  // Gemini / Antigravity family
  'gemini-4-neon-xhigh': { input: 3.5, output: 14 },
  'gemini-4-neon-high': { input: 3.5, output: 14 },
  'gemini-4-neon-medium': { input: 3.5, output: 14 },
  'gemini-4-neon-low': { input: 3.5, output: 14 },
  'gemini-4-carbon-high': { input: 1.25, output: 5 },
  'gemini-4-carbon-medium': { input: 1.25, output: 5 },
  'gemini-4-carbon-low': { input: 1.25, output: 5 },
  'gemini-helium-high': { input: 0.5, output: 2 },
  'gemini-helium-medium': { input: 0.5, output: 2 },
  'gemini-helium-low': { input: 0.5, output: 2 },
  'gemini-4-hydrogen-high': { input: 0.3, output: 1.2 },
  'gemini-2.5-pro': { input: 1.25, output: 10 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'agy::default': { input: 3.5, output: 14 },
};

export function lookupModelPrice(
  driver: string,
  model: string,
  userPricing?: Record<string, { inputPerMillionUsd: number; outputPerMillionUsd: number }>,
): ModelPriceRate | null {
  const normalizedModel = model.trim().toLowerCase();
  const driverKey = `${driver.trim().toLowerCase()}::${normalizedModel || 'default'}`;

  if (userPricing) {
    const exactUser = userPricing[driverKey] ?? userPricing[normalizedModel];
    if (
      exactUser &&
      Number.isFinite(exactUser.inputPerMillionUsd) &&
      Number.isFinite(exactUser.outputPerMillionUsd) &&
      exactUser.inputPerMillionUsd > 0 &&
      exactUser.outputPerMillionUsd > 0
    ) {
      return {
        inputPerMillionUsd: exactUser.inputPerMillionUsd,
        outputPerMillionUsd: exactUser.outputPerMillionUsd,
        source: 'user',
      };
    }
  }

  const exactBuiltin =
    BUILTIN_MODEL_PRICING[normalizedModel] ??
    BUILTIN_MODEL_PRICING[driverKey] ??
    (!normalizedModel || normalizedModel === 'default'
      ? BUILTIN_MODEL_PRICING[`${driver.trim().toLowerCase()}::default`]
      : undefined);

  if (exactBuiltin) {
    return {
      inputPerMillionUsd: exactBuiltin.input,
      outputPerMillionUsd: exactBuiltin.output,
      source: 'builtin',
    };
  }

  // Safe family prefix fallback for dated snapshots (e.g. claude-sonnet-4-6-20260101)
  for (const [key, val] of Object.entries(BUILTIN_MODEL_PRICING)) {
    if (key.includes('::')) continue;
    if (normalizedModel.startsWith(`${key}-`) || normalizedModel.startsWith(`${key}@`)) {
      return {
        inputPerMillionUsd: val.input,
        outputPerMillionUsd: val.output,
        source: 'builtin',
      };
    }
  }

  return null;
}

export function blendedUnitRate(rate: ModelPriceRate): number {
  return 0.7 * rate.inputPerMillionUsd + 0.3 * rate.outputPerMillionUsd;
}

export function classifyCostTier(
  driver: string,
  model: string,
  userPricing?: Record<string, { inputPerMillionUsd: number; outputPerMillionUsd: number }>,
): CostTier {
  const rate = lookupModelPrice(driver, model, userPricing);
  if (!rate) return 'unknown';
  const blended = blendedUnitRate(rate);
  if (blended <= 2.5) return 'low';
  if (blended <= 12) return 'medium';
  return 'high';
}

export function checkFailoverCostMultiplier(input: {
  primaryDriver: string;
  primaryModel: string;
  candidateDriver: string;
  candidateModel: string;
  maxCostMultiplier: number;
  userPricing?: Record<string, { inputPerMillionUsd: number; outputPerMillionUsd: number }>;
}): CostMultiplierCheckResult {
  const primaryPrice = lookupModelPrice(
    input.primaryDriver,
    input.primaryModel,
    input.userPricing,
  );
  const candidatePrice = lookupModelPrice(
    input.candidateDriver,
    input.candidateModel,
    input.userPricing,
  );
  if (!primaryPrice || !candidatePrice) {
    return { ok: false, reason: 'cost-unknown' };
  }
  const primaryRate = blendedUnitRate(primaryPrice);
  const candidateRate = blendedUnitRate(candidatePrice);
  if (primaryRate <= 0) {
    return { ok: false, reason: 'cost-unknown' };
  }
  const ratio = Number((candidateRate / primaryRate).toFixed(3));
  if (ratio > input.maxCostMultiplier) {
    return {
      ok: false,
      reason: 'cost-exceeded',
      primaryRate,
      candidateRate,
      ratio,
    };
  }
  return {
    ok: true,
    primaryRate,
    candidateRate,
    ratio,
  };
}
