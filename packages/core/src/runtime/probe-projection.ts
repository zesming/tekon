import { createHash } from 'node:crypto';

import { redactSecrets } from '../security/secrets.js';
import type { AgentDiscoverySnapshot, DiscoveredAgent } from './agent-discovery.js';
import { classifyCostTier, type CostTier } from './model-pricing.js';

export interface SanitizedProbeDriver {
  driver: string;
  models: Array<{
    id: string;
    efforts: string[];
    costTier: CostTier;
  }>;
  supportsReadOnlySandbox: boolean;
  supportsDynamicMcp: boolean;
  capabilities: string[];
}

export interface SanitizedProbeCatalog {
  probedAt: string;
  /** Stable semantic hash computed over drivers/models/capabilities only (excludes probedAt). */
  catalogSha256: string;
  drivers: SanitizedProbeDriver[];
}

export const PROBE_CATALOG_FRESHNESS_MS = 10 * 60 * 1000;

export function supportsReadOnlySandbox(driver: string): boolean {
  return driver === 'claude-code' || driver === 'codex' || driver === 'agy' || driver === 'acp';
}

export function supportsDynamicMcp(driver: string): boolean {
  return driver === 'claude-code' || driver === 'codex';
}

function sanitizeLabel(value: string): string {
  return redactSecrets(value)
    .content.replace(/[\x00-\x1F\x7F]/gu, '')
    .trim()
    .slice(0, 128);
}

function projectAgent(agent: DiscoveredAgent): SanitizedProbeDriver {
  const models = (agent.models ?? []).map((modelId) => ({
    id: sanitizeLabel(modelId),
    efforts: (
      agent.modelEfforts?.[modelId] ??
      agent.efforts ?? ['default']
    ).map(sanitizeLabel),
    costTier: classifyCostTier(agent.id, modelId),
  }));
  return {
    driver: sanitizeLabel(agent.id),
    models,
    supportsReadOnlySandbox: supportsReadOnlySandbox(agent.id),
    supportsDynamicMcp: supportsDynamicMcp(agent.id),
    capabilities: [...new Set((agent.capabilities ?? []).map(sanitizeLabel))].sort(),
  };
}

/**
 * Produces a strictly sanitized probe catalog for dynamic blueprint planning (D6 / I-10):
 * - Excludes non-executable/unready drivers and `dsh-headless`.
 * - Never includes auth tokens, filesystem paths, commands, or env names.
 * - `catalogSha256` hashes only semantic driver/model/capability content (excludes timestamp).
 */
export function buildSanitizedProbeCatalog(
  snapshot: AgentDiscoverySnapshot,
  options: { allowDsh?: boolean } = {},
): SanitizedProbeCatalog {
  const readyDrivers = snapshot.agents
    .filter(
      (a) =>
        a.executable &&
        a.status === 'ready' &&
        (options.allowDsh || a.id !== 'dsh-headless'),
    )
    .map(projectAgent)
    .sort((a, b) => a.driver.localeCompare(b.driver));

  const catalogSha256 = createHash('sha256')
    .update(JSON.stringify(readyDrivers), 'utf8')
    .digest('hex');

  return {
    probedAt: snapshot.probedAt ?? new Date().toISOString(),
    catalogSha256,
    drivers: readyDrivers,
  };
}

export function isProbeCatalogStale(
  probedAt: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!probedAt) return true;
  const parsed = Date.parse(probedAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed > PROBE_CATALOG_FRESHNESS_MS;
}
