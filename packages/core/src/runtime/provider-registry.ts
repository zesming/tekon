import { createAcpAdapter } from './acp-adapter.js';
import { createAgyAdapter } from './agy-adapter.js';
import { createClaudeCodeAdapter } from './claude-code-adapter.js';
import { createCodexAdapter } from './codex-adapter.js';
import {
  createDshHeadlessAdapter,
  dshHeadlessProviderConfig,
} from './dsh-headless-adapter.js';
import { createMockAgentAdapter } from './mock-agent-adapter.js';
import { agentAdapterConfigSchema } from '../types/config.js';
import { readTekonConfig } from '../config/tekon-config.js';
import type {
  AgentRuntimeConfig,
  AgentRuntimeResult,
  AgentSnapshotInput,
} from './agent-runtime.js';
import {
  applyProviderRuntimeOverrides,
  defaultProviderConfig,
  summarizeAgentConfig,
} from './agent-runtime.js';

// ---------------------------------------------------------------------------
// Provider registry (phase 2 S1). Mirrors the gate registry pattern
// (gate/registry.ts): each provider is a self-contained definition that owns
// its create()/restore() logic and declares a snapshot schema version. The
// public factories (createAgentRuntime / createAgentAdapterFromSnapshot) now
// delegate here, replacing the two duplicated if/else chains. The capability
// guard assertAgentProviderCapabilities still runs inside each adapter factory
// (codex-adapter.ts / claude-code-adapter.ts) — the registry does NOT bypass it.
// ---------------------------------------------------------------------------

/**
 * Raised when a persisted provider snapshot's schemaVersion is higher than the
 * current definition supports — the run cannot be safely replayed on this
 * build (phase 2 S2). Mapped to CLI exit 1 / web 400 on the sync resume path;
 * on the background job path it surfaces as a failed job.
 */
export class ProviderSnapshotVersionError extends Error {
  constructor(
    readonly provider: string,
    readonly snapshotVersion: number,
    readonly supportedVersion: number,
  ) {
    super(
      `Run provider snapshot for '${provider}' is version ${snapshotVersion}, ` +
        `but this build supports up to version ${supportedVersion}; ` +
        `it cannot be safely replayed.`,
    );
    this.name = 'ProviderSnapshotVersionError';
  }
}

export interface ProviderDefinition {
  /** Provider name (matches RunProviderConfig.provider). */
  name: 'mock' | 'claude-code' | 'codex' | 'agy' | 'acp' | 'dsh-headless';
  /**
   * Current snapshot schema version. Bump when `summarizeAgentConfig`'s shape
   * changes in a way older code cannot parse. Persisted snapshots default to 1
   * (S2): missing → treated as v1; higher than this → ProviderSnapshotVersionError.
   */
  snapshotVersion: number;
  /** Build a fresh adapter from a high-level config (CLI/Web start path). */
  create(config: AgentRuntimeConfig): AgentRuntimeResult;
  /** Reconstruct an adapter from a persisted snapshot (CLI/Web resume path). */
  restore(input: AgentSnapshotInput): AgentRuntimeResult;
}

export interface ProviderRegistry {
  get(name: string): ProviderDefinition | undefined;
  list(): ProviderDefinition[];
  has(name: string): boolean;
}

const mockDefinition: ProviderDefinition = {
  name: 'mock',
  snapshotVersion: 1,
  create() {
    return {
      adapter: createMockAgentAdapter(),
      provider: 'mock',
      configSummary: { provider: 'mock' },
    };
  },
  restore(input) {
    // No assertSnapshotVersion here: the mock provider has no versioned config
    // shape (its summary is a constant `{ provider: 'mock' }`), so there is
    // nothing an incompatible future version could break. Real providers
    // (claude-code/codex) DO validate on restore. Mock is test-only.
    return {
      adapter: createMockAgentAdapter(),
      provider: 'mock',
      configSummary: input.snapshot.configSummary,
    };
  },
};

// Version 2 adds `passthroughEnv` (and the codex `profile` from repo config).
// Version 1 snapshots still restore: the fields are optional.
const claudeCodeDefinition: ProviderDefinition = {
  name: 'claude-code',
  snapshotVersion: 2,
  create(config) {
    const repoConfig = readTekonConfig(config.repoPath).providers?.['claude-code'];
    const providerConfig = applyProviderRuntimeOverrides(
      {
        ...defaultProviderConfig('claude-code', config.repoPath, {
          approvalDefault: config.approvalDefault,
        }),
        ...(repoConfig?.passthroughEnv ? { passthroughEnv: repoConfig.passthroughEnv } : {}),
      },
      config.runtime,
    );
    return {
      adapter: createClaudeCodeAdapter(providerConfig, config.gateway),
      provider: 'claude-code',
      // S2: stamp the snapshot schema version into the persisted summary so a
      // future build can detect an incompatible (higher) version on restore.
      configSummary: {
        ...summarizeAgentConfig(providerConfig),
        schemaVersion: claudeCodeDefinition.snapshotVersion,
      },
    };
  },
  restore(input) {
    assertSnapshotVersion(input.snapshot, this.snapshotVersion);
    const parsed = agentAdapterConfigSchema.safeParse(
      input.snapshot.configSummary,
    );
    if (!parsed.success || parsed.data.provider !== 'claude-code') {
      throw new Error(
        `Run ${input.snapshot.runId} has a non-replayable claude-code provider snapshot; it may be corrupted or from an incompatible version.`,
      );
    }
    const config = applyProviderRuntimeOverrides(parsed.data, input.runtime);
    return {
      adapter: createClaudeCodeAdapter(config, input.gateway),
      provider: 'claude-code',
      configSummary: {
        ...summarizeAgentConfig(config),
        schemaVersion: claudeCodeDefinition.snapshotVersion,
      },
    };
  },
};

const codexDefinition: ProviderDefinition = {
  name: 'codex',
  snapshotVersion: 2,
  create(config) {
    const repoConfig = readTekonConfig(config.repoPath).providers?.codex;
    const providerConfig = applyProviderRuntimeOverrides(
      {
        ...defaultProviderConfig('codex', config.repoPath, {
          approvalDefault: config.approvalDefault,
        }),
        ...(repoConfig?.profile ? { profile: repoConfig.profile } : {}),
        ...(repoConfig?.passthroughEnv ? { passthroughEnv: repoConfig.passthroughEnv } : {}),
        ...(config.artifactOutputRoots?.length ? { artifactOutputRoots: config.artifactOutputRoots } : {}),
      },
      config.runtime,
    );
    return {
      adapter: createCodexAdapter(providerConfig, config.gateway),
      provider: 'codex',
      // S2: stamp the snapshot schema version (see claude-code create()).
      configSummary: {
        ...summarizeAgentConfig(providerConfig),
        schemaVersion: codexDefinition.snapshotVersion,
      },
    };
  },
  restore(input) {
    assertSnapshotVersion(input.snapshot, this.snapshotVersion);
    const parsed = agentAdapterConfigSchema.safeParse(
      input.snapshot.configSummary,
    );
    if (!parsed.success || parsed.data.provider !== 'codex') {
      throw new Error(
        `Run ${input.snapshot.runId} has a non-replayable codex provider snapshot; it may be corrupted or from an incompatible version.`,
      );
    }
    // Version 1 runs were started with the then-default `internal` profile.
    const legacyProfile =
      snapshotVersionOf(input.snapshot) < 2 && !parsed.data.profile
        ? { profile: 'internal' }
        : {};
    const config = applyProviderRuntimeOverrides(
      { ...parsed.data, ...legacyProfile },
      input.runtime,
    );
    return {
      adapter: createCodexAdapter(config, input.gateway),
      provider: 'codex',
      configSummary: {
        ...summarizeAgentConfig(config),
        schemaVersion: codexDefinition.snapshotVersion,
      },
    };
  },
};

const agyDefinition: ProviderDefinition = {
  name: 'agy',
  snapshotVersion: 1,
  create(config) {
    const repoConfig = readTekonConfig(config.repoPath).providers?.agy;
    const providerConfig = applyProviderRuntimeOverrides(
      {
        ...defaultProviderConfig('agy', config.repoPath, {
          approvalDefault: config.approvalDefault,
        }),
        ...(repoConfig?.passthroughEnv ? { passthroughEnv: repoConfig.passthroughEnv } : {}),
        ...(config.artifactOutputRoots?.length ? { artifactOutputRoots: config.artifactOutputRoots } : {}),
      },
      config.runtime,
    );
    return {
      adapter: createAgyAdapter(providerConfig, config.gateway),
      provider: 'agy',
      configSummary: {
        ...summarizeAgentConfig(providerConfig),
        schemaVersion: agyDefinition.snapshotVersion,
      },
    };
  },
  restore(input) {
    assertSnapshotVersion(input.snapshot, this.snapshotVersion);
    const parsed = agentAdapterConfigSchema.safeParse(
      input.snapshot.configSummary,
    );
    if (!parsed.success || parsed.data.provider !== 'agy') {
      throw new Error(
        `Run ${input.snapshot.runId} has a non-replayable agy provider snapshot; it may be corrupted or from an incompatible version.`,
      );
    }
    const config = applyProviderRuntimeOverrides(parsed.data, input.runtime);
    return {
      adapter: createAgyAdapter(config, input.gateway),
      provider: 'agy',
      configSummary: {
        ...summarizeAgentConfig(config),
        schemaVersion: agyDefinition.snapshotVersion,
      },
    };
  },
};

const acpDefinition: ProviderDefinition = {
  name: 'acp',
  snapshotVersion: 1,
  create(config) {
    const providerConfig = applyProviderRuntimeOverrides(
      defaultProviderConfig('acp', config.repoPath, {
        approvalDefault: config.approvalDefault,
        userHome: config.userHome,
      }),
      config.runtime,
    );
    return {
      adapter: createAcpAdapter(providerConfig, config.gateway),
      provider: 'acp',
      configSummary: {
        ...summarizeAgentConfig(providerConfig),
        schemaVersion: acpDefinition.snapshotVersion,
      },
    };
  },
  restore(input) {
    assertSnapshotVersion(input.snapshot, this.snapshotVersion);
    const parsed = agentAdapterConfigSchema.safeParse(
      input.snapshot.configSummary,
    );
    if (!parsed.success || parsed.data.provider !== 'acp') {
      throw new Error(
        `Run ${input.snapshot.runId} has a non-replayable acp provider snapshot; it may be corrupted or from an incompatible version.`,
      );
    }
    const config = applyProviderRuntimeOverrides(parsed.data, input.runtime);
    return {
      adapter: createAcpAdapter(config, input.gateway),
      provider: 'acp',
      configSummary: {
        ...summarizeAgentConfig(config),
        schemaVersion: acpDefinition.snapshotVersion,
      },
    };
  },
};

const dshHeadlessDefinition: ProviderDefinition = {
  name: 'dsh-headless',
  snapshotVersion: 1,
  create(config) {
    const providerConfig = applyProviderRuntimeOverrides(
      dshHeadlessProviderConfig(config.repoPath, {
        approvalDefault: config.approvalDefault,
      }),
      config.runtime,
    );
    return {
      adapter: createDshHeadlessAdapter(
        providerConfig,
        config.gateway,
        dshVersionGateOptions(),
      ),
      provider: 'dsh-headless',
      // S2: stamp the snapshot schema version (see claude-code create()).
      configSummary: {
        ...summarizeAgentConfig(providerConfig),
        // Persist the ack so a restored snapshot reconstructs an equivalent
        // adapter (the guard re-checks it). Never a substitute for the honest
        // `network: 'enabled'` value, which summarizeAgentConfig also keeps.
        acknowledgeUnrestrictedNetwork:
          providerConfig.acknowledgeUnrestrictedNetwork === true,
        schemaVersion: dshHeadlessDefinition.snapshotVersion,
      },
    };
  },
  restore(input) {
    assertSnapshotVersion(input.snapshot, this.snapshotVersion);
    const parsed = agentAdapterConfigSchema.safeParse(
      input.snapshot.configSummary,
    );
    if (!parsed.success || parsed.data.provider !== 'dsh-headless') {
      throw new Error(
        `Run ${input.snapshot.runId} has a non-replayable dsh-headless provider snapshot; it may be corrupted or from an incompatible version.`,
      );
    }
    const config = applyProviderRuntimeOverrides(parsed.data, input.runtime);
    return {
      adapter: createDshHeadlessAdapter(
        config,
        input.gateway,
        dshVersionGateOptions(),
      ),
      provider: 'dsh-headless',
      configSummary: {
        ...summarizeAgentConfig(config),
        acknowledgeUnrestrictedNetwork:
          config.acknowledgeUnrestrictedNetwork === true,
        schemaVersion: dshHeadlessDefinition.snapshotVersion,
      },
    };
  },
};

/**
 * Version-gate options for the dsh adapter, wiring the documented escape hatch
 * (design §5.1, review S1): env `TEKON_DSH_ALLOW_VERSION` explicitly accepts an
 * untested dsh version, logging a warning to stderr. Read at construction so
 * both create() and restore() honor it. Default (unset) = strict gate.
 */
function dshVersionGateOptions(): {
  allowVersion?: string;
  onWarn: (message: string) => void;
} {
  const allowVersion = process.env.TEKON_DSH_ALLOW_VERSION;
  return {
    ...(allowVersion ? { allowVersion } : {}),
    onWarn: (message) => console.warn(`[dsh bridge] ${message}`),
  };
}

/**
 * S2: reject a snapshot whose schemaVersion exceeds what this build supports.
 * A missing schemaVersion (older snapshots) is treated as version 1 — backward
 * compatible. Never silently downgrades.
 */
function snapshotVersionOf(snapshot: AgentSnapshotInput['snapshot']): number {
  const raw = (snapshot.configSummary as { schemaVersion?: unknown })
    .schemaVersion;
  return typeof raw === 'number' ? raw : 1;
}

function assertSnapshotVersion(
  snapshot: AgentSnapshotInput['snapshot'],
  supportedVersion: number,
): void {
  const version = snapshotVersionOf(snapshot);
  if (version > supportedVersion) {
    throw new ProviderSnapshotVersionError(
      snapshot.provider,
      version,
      supportedVersion,
    );
  }
}

const BUILT_IN: ProviderDefinition[] = [
  mockDefinition,
  claudeCodeDefinition,
  codexDefinition,
  agyDefinition,
  acpDefinition,
  dshHeadlessDefinition,
];

export function createBuiltInProviderRegistry(): ProviderRegistry {
  const byName = new Map<string, ProviderDefinition>();
  for (const def of BUILT_IN) {
    byName.set(def.name, def);
  }
  return {
    get(name) {
      return byName.get(name);
    },
    list() {
      return [...BUILT_IN];
    },
    has(name) {
      return byName.has(name);
    },
  };
}
