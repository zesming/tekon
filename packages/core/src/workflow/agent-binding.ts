import type { SanitizedProbeCatalog } from '../runtime/probe-projection.js';

export type BindingSource =
  | 'node'
  | 'template'
  | 'role'
  | 'recommendation'
  | 'system';

export interface BindingLayerValue {
  driver?: string;
  model?: string;
  effort?: string;
}

export interface NodeRecommendation {
  driver?: string;
  model?: string;
  effort?: string;
  reason?: string;
  suggestedFallbacks?: Array<{ driver: string; model: string; effort?: string }>;
}

export interface ResolvedNodeAgentBinding {
  driver: string;
  model: string;
  effort: string;
  sources: {
    driver: BindingSource;
    model: BindingSource;
    effort: BindingSource;
  };
  recommendationAdopted: boolean;
  warnings: string[];
}

function clean(v?: string): string | undefined {
  const s = v?.trim();
  return s ? s : undefined;
}

/**
 * Driver-first 5-level valid binding resolver (D6 / I-10):
 * 1. Resolves `driver` across `node > template > role > recommendation > system`.
 * 2. Resolves `model` and `effort` ONLY from values compatible with the resolved
 *    driver (when a probe catalog is supplied), preventing invalid cross-driver
 *    combinations (e.g. driver A + driver B's exclusive model)!
 */
export function resolveNodeAgentBinding(input: {
  nodeExplicit?: BindingLayerValue;
  templateDecl?: BindingLayerValue;
  roleDefault?: BindingLayerValue;
  recommendation?: NodeRecommendation;
  systemDefault: { driver: string; model?: string; effort?: string };
  catalog?: SanitizedProbeCatalog;
  readOnlyWorkspace?: boolean;
  requiresDynamicMcp?: boolean;
  allowDsh?: boolean;
}): ResolvedNodeAgentBinding {
  const warnings: string[] = [];

  const isRecommendationDriverAllowed = (drv: string): boolean => {
    if (!input.allowDsh && drv === 'dsh-headless') {
      warnings.push(`推荐驱动 '${drv}' 在当前运行模式被禁止，已忽略推荐。`);
      return false;
    }
    if (!input.catalog) return true;
    const found = input.catalog.drivers.find((d) => d.driver === drv);
    if (!found) {
      warnings.push(`推荐驱动 '${drv}' 不在本机就绪探测清单中，已忽略推荐。`);
      return false;
    }
    if (input.readOnlyWorkspace && !found.supportsReadOnlySandbox) {
      warnings.push(`推荐驱动 '${drv}' 不支持只读沙箱，已忽略推荐。`);
      return false;
    }
    if (input.requiresDynamicMcp && !found.supportsDynamicMcp) {
      warnings.push(`推荐驱动 '${drv}' 不支持必需 MCP 动态隔离挂载，已忽略推荐。`);
      return false;
    }
    return true;
  };

  // Step 1: Resolve driver in strict 5-level precedence
  let driver = input.systemDefault.driver;
  let driverSource: BindingSource = 'system';

  const recDriver = clean(input.recommendation?.driver);
  const validRecDriver =
    recDriver && isRecommendationDriverAllowed(recDriver) ? recDriver : undefined;

  if (clean(input.nodeExplicit?.driver)) {
    driver = clean(input.nodeExplicit?.driver)!;
    driverSource = 'node';
  } else if (clean(input.templateDecl?.driver)) {
    driver = clean(input.templateDecl?.driver)!;
    driverSource = 'template';
  } else if (clean(input.roleDefault?.driver)) {
    driver = clean(input.roleDefault?.driver)!;
    driverSource = 'role';
  } else if (validRecDriver) {
    driver = validRecDriver;
    driverSource = 'recommendation';
  }

  const driverSpec = input.catalog?.drivers.find((d) => d.driver === driver);
  const isModelCompatibleWithDriver = (
    model: string,
    source: BindingSource,
  ): boolean => {
    if (!driverSpec || driverSpec.models.length === 0) return true;
    const match = driverSpec.models.some((m) => m.id === model);
    if (!match && source === 'recommendation') {
      warnings.push(
        `推荐模型 '${model}' 与生效驱动 '${driver}' 不兼容，已丢弃推荐并回落。`,
      );
    }
    return match;
  };

  // If recommendation targeted a different driver than the resolved driver,
  // never mix its model/effort into the resolved driver (I-10)!
  const recMatchesDriver = !recDriver || recDriver === driver;

  // Step 2: Resolve model within resolved driver
  const modelCandidates: Array<{ value?: string; source: BindingSource }> = [
    { value: clean(input.nodeExplicit?.model), source: 'node' },
    { value: clean(input.templateDecl?.model), source: 'template' },
    { value: clean(input.roleDefault?.model), source: 'role' },
    ...(recMatchesDriver
      ? [{ value: clean(input.recommendation?.model), source: 'recommendation' as const }]
      : []),
    { value: clean(input.systemDefault.model), source: 'system' },
  ];

  let model = '';
  let modelSource: BindingSource = 'system';
  for (const cand of modelCandidates) {
    if (!cand.value) continue;
    // Allow explicit node/template/role values even if catalog is partial,
    // except cross-driver mismatch when explicit driver differs from recommendation.
    if (
      cand.source === 'recommendation' &&
      !isModelCompatibleWithDriver(cand.value, cand.source)
    ) {
      continue;
    }
    if (
      cand.source !== 'node' &&
      driverSpec &&
      driverSpec.models.length > 0 &&
      !driverSpec.models.some((m) => m.id === cand.value)
    ) {
      warnings.push(
        `来源 '${cand.source}' 的模型 '${cand.value}' 不在驱动 '${driver}' 清单内，已回落。`,
      );
      continue;
    }
    model = cand.value;
    modelSource = cand.source;
    break;
  }
  if (!model && driverSpec && driverSpec.models.length > 0) {
    model = driverSpec.models[0]!.id;
    modelSource = 'system';
  }

  // Step 3: Resolve effort compatible with resolved driver + model
  const modelSpec = driverSpec?.models.find((m) => m.id === model);
  const allowedEfforts = modelSpec?.efforts ?? [];

  const effortCandidates: Array<{ value?: string; source: BindingSource }> = [
    { value: clean(input.nodeExplicit?.effort), source: 'node' },
    { value: clean(input.templateDecl?.effort), source: 'template' },
    { value: clean(input.roleDefault?.effort), source: 'role' },
    ...(recMatchesDriver
      ? [{ value: clean(input.recommendation?.effort), source: 'recommendation' as const }]
      : []),
    { value: clean(input.systemDefault.effort) ?? 'default', source: 'system' },
  ];

  let effort = 'default';
  let effortSource: BindingSource = 'system';
  for (const cand of effortCandidates) {
    if (!cand.value) continue;
    if (
      allowedEfforts.length > 0 &&
      cand.value !== 'default' &&
      !allowedEfforts.includes(cand.value)
    ) {
      if (cand.source === 'recommendation') {
        warnings.push(
          `推荐 effort '${cand.value}' 不受 '${driver}/${model}' 支持，已回落。`,
        );
      }
      continue;
    }
    effort = cand.value;
    effortSource = cand.source;
    break;
  }

  return {
    driver,
    model,
    effort,
    sources: {
      driver: driverSource,
      model: modelSource,
      effort: effortSource,
    },
    recommendationAdopted:
      driverSource === 'recommendation' ||
      modelSource === 'recommendation' ||
      effortSource === 'recommendation',
    warnings,
  };
}
