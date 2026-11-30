/**
 * Pieza F2-4 — FeatureRegistry Canónico y Validador DAG Acíclico de Kahn (DR-6 / DR-7).
 *
 * Reglas garantizadas:
 *  - Unicidad estricta de `featureId`.
 *  - Existencia verificada de todos los `upstreamFeatureIds`.
 *  - Regla anti-circularidad DR-6: ningún feature de familia primaria (`F1..F7`) puede
 *    depender directa ni transitivamente de un nodo `'DOWNSTREAM_MODEL'`.
 *  - Ordenamiento topológico de Kahn O(|V| + |E|) con cola determinista lexicográfica.
 */

import { MAX_PLAUSIBLE_EPOCH_SEC } from '../temporalFeedIntegrity.js';
import {
  ECONOMIC_FAMILY_IDS,
  type DagValidationError,
  type DagValidationResult,
  type EconomicFamilyId,
  type FeatureDefinition,
  type FeatureStratum,
  type PitBarRecord,
  type PitValidationOptions,
  type PitValidationReport,
  type PitViolation,
  type PitViolationCode,
  type VersionedFeatureRegistry,
  type VersionedFeatureRegistrySchema,
} from './types.js';

export const CANONICAL_QOT_REGISTRY_ID = 'qot-dr7-canonical-feature-registry';
export const CANONICAL_QOT_SCHEMA_VERSION = 'dr7-feature-registry-schema-v1';
export const CANONICAL_QOT_REGISTRY_VERSION = '1.0.0';

const PRIMARY_FAMILY_SET: ReadonlySet<string> = new Set<string>(ECONOMIC_FAMILY_IDS);
const VALID_FEATURE_STRATA_SET: ReadonlySet<string> = new Set<string>([
  ...ECONOMIC_FAMILY_IDS,
  'DOWNSTREAM_MODEL',
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Valida que un timestamp numérico esté en segundos UTC (`0 <= ts <= MAX_PLAUSIBLE_EPOCH_SEC`),
 * rechazando explícitamente valores negativos, no finitos o en milisegundos (`> 4_102_444_800`).
 */
export function isValidUtcSecondsTimestamp(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= MAX_PLAUSIBLE_EPOCH_SEC;
}

function isPrimaryFamily(family: FeatureStratum): family is EconomicFamilyId {
  return PRIMARY_FAMILY_SET.has(family);
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function insertSortedLex(list: string[], value: string): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = list[mid];
    if (item !== undefined && compareLex(item, value) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  list.splice(lo, 0, value);
}

/**
 * Valida un registro de features y calcula su orden topológico único determinista vía Kahn.
 */
export function validateFeatureDag(
  definitions: readonly FeatureDefinition[],
): DagValidationResult {
  const errors: DagValidationError[] = [];
  const nodeMap = new Map<string, FeatureDefinition>();

  // 1. Integridad de esquema y unicidad de featureId (fail-closed)
  for (let i = 0; i < definitions.length; i += 1) {
    const def = definitions[i];
    if (def === undefined) {
      continue;
    }
    const rawFeatureId = typeof def.featureId === 'string' ? def.featureId : '';
    if (rawFeatureId.trim().length === 0) {
      errors.push({
        code: 'INVALID_FEATURE_ID',
        featureId: rawFeatureId,
        relatedFeatureIds: [],
        message: `Feature at index ${String(i)} has an empty or non-string featureId`,
      });
      continue;
    }

    const rawVersion = typeof def.version === 'string' ? def.version : '';
    if (rawVersion.trim().length === 0) {
      errors.push({
        code: 'INVALID_FEATURE_VERSION',
        featureId: def.featureId,
        relatedFeatureIds: [def.featureId],
        message: `Feature '${def.featureId}' has an empty or non-string version`,
      });
    }

    const rawFamily = typeof def.family === 'string' ? def.family : '';
    if (!VALID_FEATURE_STRATA_SET.has(rawFamily)) {
      errors.push({
        code: 'UNKNOWN_FEATURE_FAMILY',
        featureId: def.featureId,
        relatedFeatureIds: [rawFamily],
        message: `Feature '${def.featureId}' declares unknown family/stratum '${rawFamily}'`,
      });
    }

    if (nodeMap.has(def.featureId)) {
      errors.push({
        code: 'DUPLICATE_FEATURE_ID',
        featureId: def.featureId,
        relatedFeatureIds: [def.featureId],
        message: `Duplicate featureId '${def.featureId}' in FeatureRegistry`,
      });
      continue;
    }
    nodeMap.set(def.featureId, def);
  }

  // 2. Existencia de cada upstreamFeatureId + construcción de grafo dirigido upstream -> dependent
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const id of nodeMap.keys()) {
    adjacency.set(id, []);
    inDegree.set(id, 0);
  }

  for (const def of nodeMap.values()) {
    const seenUpstreams = new Set<string>();
    for (const upId of def.upstreamFeatureIds) {
      if (!nodeMap.has(upId)) {
        errors.push({
          code: 'UNKNOWN_UPSTREAM_FEATURE',
          featureId: def.featureId,
          relatedFeatureIds: [upId],
          message: `Feature '${def.featureId}' references unknown upstream '${upId}'`,
        });
        continue;
      }
      if (seenUpstreams.has(upId)) {
        continue;
      }
      seenUpstreams.add(upId);
      const dependents = adjacency.get(upId);
      if (dependents !== undefined) {
        dependents.push(def.featureId);
      }
      inDegree.set(def.featureId, (inDegree.get(def.featureId) ?? 0) + 1);
    }
  }

  // 3. Regla anti-circularidad DR-6: familia primaria (F1..F7) no puede depender directa ni transitivamente de DOWNSTREAM_MODEL
  const sortedNodeIds = [...nodeMap.keys()].sort(compareLex);
  for (const nodeId of sortedNodeIds) {
    const def = nodeMap.get(nodeId);
    if (def === undefined || !isPrimaryFamily(def.family)) {
      continue;
    }
    const visited = new Set<string>();
    const stack: string[] = [...def.upstreamFeatureIds];
    const forbiddenDownstreams: string[] = [];

    while (stack.length > 0) {
      const curr = stack.pop();
      if (curr === undefined || visited.has(curr)) {
        continue;
      }
      visited.add(curr);
      const upstreamDef = nodeMap.get(curr);
      if (upstreamDef === undefined) {
        continue;
      }
      if (upstreamDef.family === 'DOWNSTREAM_MODEL') {
        forbiddenDownstreams.push(upstreamDef.featureId);
      }
      for (const parentId of upstreamDef.upstreamFeatureIds) {
        if (!visited.has(parentId)) {
          stack.push(parentId);
        }
      }
    }

    if (forbiddenDownstreams.length > 0) {
      forbiddenDownstreams.sort(compareLex);
      errors.push({
        code: 'DOWNSTREAM_TO_PRIMARY_FORBIDDEN',
        featureId: def.featureId,
        relatedFeatureIds: forbiddenDownstreams,
        message: `Primary feature '${def.featureId}' (${def.family}) depends on DOWNSTREAM_MODEL feature(s): ${forbiddenDownstreams.join(', ')}`,
      });
    }
  }

  // 3b. Validación de causalidad Point-in-Time (PIT) en nodos y aristas (segundos UTC; prohibido milisegundos)
  for (const nodeId of sortedNodeIds) {
    const def = nodeMap.get(nodeId);
    if (def === undefined) {
      continue;
    }

    if (def.barClosed === false) {
      errors.push({
        code: 'PIT_CAUSALITY_VIOLATION',
        featureId: def.featureId,
        relatedFeatureIds: [def.featureId],
        message: `Feature '${def.featureId}' references an unclosed forming bar (barClosed=false)`,
      });
    }

    if (def.pitLagSec !== undefined && (!Number.isFinite(def.pitLagSec) || def.pitLagSec < 0)) {
      errors.push({
        code: 'PIT_CAUSALITY_VIOLATION',
        featureId: def.featureId,
        relatedFeatureIds: [def.featureId],
        message: `Feature '${def.featureId}' has negative or non-finite pitLagSec (${String(def.pitLagSec)})`,
      });
    }

    const validAvail =
      def.availableAtUtcSec !== undefined && isValidUtcSecondsTimestamp(def.availableAtUtcSec)
        ? def.availableAtUtcSec
        : null;
    if (def.availableAtUtcSec !== undefined && validAvail === null) {
      errors.push({
        code: 'PIT_CAUSALITY_VIOLATION',
        featureId: def.featureId,
        relatedFeatureIds: [def.featureId],
        message: `Feature '${def.featureId}' has invalid or non-UTC-seconds availableAtUtcSec (${String(def.availableAtUtcSec)})`,
      });
    }

    const validEmit =
      def.emitUtcSec !== undefined && isValidUtcSecondsTimestamp(def.emitUtcSec)
        ? def.emitUtcSec
        : null;
    if (def.emitUtcSec !== undefined && validEmit === null) {
      errors.push({
        code: 'PIT_CAUSALITY_VIOLATION',
        featureId: def.featureId,
        relatedFeatureIds: [def.featureId],
        message: `Feature '${def.featureId}' has invalid or non-UTC-seconds emitUtcSec (${String(def.emitUtcSec)})`,
      });
    }

    if (validAvail !== null && validEmit !== null && validAvail > validEmit) {
      errors.push({
        code: 'PIT_CAUSALITY_VIOLATION',
        featureId: def.featureId,
        relatedFeatureIds: [def.featureId],
        message: `Feature '${def.featureId}' leaks future data: availableAtUtcSec (${String(validAvail)}) > emitUtcSec (${String(validEmit)})`,
      });
    }

    const sortedUpstreams = [...new Set(def.upstreamFeatureIds)].sort(compareLex);
    for (const upId of sortedUpstreams) {
      const upDef = nodeMap.get(upId);
      if (upDef === undefined) {
        continue;
      }
      const upValidAvail =
        upDef.availableAtUtcSec !== undefined && isValidUtcSecondsTimestamp(upDef.availableAtUtcSec)
          ? upDef.availableAtUtcSec
          : null;
      const upValidEmit =
        upDef.emitUtcSec !== undefined && isValidUtcSecondsTimestamp(upDef.emitUtcSec)
          ? upDef.emitUtcSec
          : null;

      if (upValidAvail !== null && validEmit !== null && upValidAvail > validEmit) {
        errors.push({
          code: 'PIT_CAUSALITY_VIOLATION',
          featureId: def.featureId,
          relatedFeatureIds: [upId],
          message: `Feature '${def.featureId}' emits at ${String(validEmit)}s before upstream '${upId}' is available at ${String(upValidAvail)}s`,
        });
      } else if (upValidAvail !== null && validAvail !== null && upValidAvail > validAvail) {
        errors.push({
          code: 'PIT_CAUSALITY_VIOLATION',
          featureId: def.featureId,
          relatedFeatureIds: [upId],
          message: `Feature '${def.featureId}' claims availability at ${String(validAvail)}s before upstream '${upId}' is available at ${String(upValidAvail)}s`,
        });
      } else if (upValidEmit !== null && validEmit !== null && upValidEmit > validEmit) {
        errors.push({
          code: 'PIT_CAUSALITY_VIOLATION',
          featureId: def.featureId,
          relatedFeatureIds: [upId],
          message: `Feature '${def.featureId}' emits at ${String(validEmit)}s before upstream '${upId}' emits at ${String(upValidEmit)}s`,
        });
      }
    }
  }

  // 4. Ordenamiento topológico determinista de Kahn con cola ordenada lexicográficamente
  const readyQueue: string[] = [];
  for (const id of sortedNodeIds) {
    if ((inDegree.get(id) ?? 0) === 0) {
      readyQueue.push(id);
    }
  }

  const topologicalOrder: string[] = [];
  while (readyQueue.length > 0) {
    const current = readyQueue.shift();
    if (current === undefined) {
      break;
    }
    topologicalOrder.push(current);

    const neighbors = adjacency.get(current) ?? [];
    for (const nextId of neighbors) {
      const nextDeg = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) {
        insertSortedLex(readyQueue, nextId);
      }
    }
  }

  const cycleNodes: string[] = [];
  if (topologicalOrder.length < nodeMap.size) {
    const orderedSet = new Set<string>(topologicalOrder);
    for (const id of sortedNodeIds) {
      if (!orderedSet.has(id)) {
        cycleNodes.push(id);
      }
    }
    errors.push({
      code: 'CYCLE_DETECTED',
      featureId: cycleNodes[0] ?? '',
      relatedFeatureIds: cycleNodes,
      message: `Cycle detected in FeatureRegistry involving nodes: ${cycleNodes.join(', ')}`,
    });
  }

  const valid = errors.length === 0;
  return {
    valid,
    topologicalOrder: valid ? topologicalOrder : [],
    cycleNodes,
    errors,
  };
}

/**
 * Catálogo canónico base de features deterministas de QuantOptionsTerminal repartido
 * en las 8 familias económicas (separando estrictamente F4A_REALIZED_VOLATILITY y
 * F4B_DERIVATIVES_POSITIONING) más nodos DOWNSTREAM_MODEL acíclicos.
 */
export const CANONICAL_QOT_FEATURE_REGISTRY: readonly FeatureDefinition[] = [
  // F1: Price & Trend
  {
    featureId: 'f1_ema_ribbon_alignment',
    version: '1.0.0',
    family: 'F1_PRICE_TREND',
    upstreamFeatureIds: [],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },
  {
    featureId: 'f1_mtf_structure_regime',
    version: '1.0.0',
    family: 'F1_PRICE_TREND',
    upstreamFeatureIds: ['f1_ema_ribbon_alignment'],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },

  // F2: Volume & Participation
  {
    featureId: 'f2_rvol_session_normalized',
    version: '1.0.0',
    family: 'F2_VOLUME_PARTICIPATION',
    upstreamFeatureIds: [],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },
  {
    featureId: 'f2_vwma_participation_delta',
    version: '1.0.0',
    family: 'F2_VOLUME_PARTICIPATION',
    upstreamFeatureIds: ['f2_rvol_session_normalized'],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },

  // F3: Structure & Cost Basis
  {
    featureId: 'f3_canonical_avwap_anchor',
    version: '1.0.0',
    family: 'F3_STRUCTURE_COST_BASIS',
    upstreamFeatureIds: [],
    regimeTag: 'PRODUCTION',
    executionAuthorized: false,
  },
  {
    featureId: 'f3_session_key_levels',
    version: '1.0.0',
    family: 'F3_STRUCTURE_COST_BASIS',
    upstreamFeatureIds: [],
    regimeTag: 'PRODUCTION',
    executionAuthorized: false,
  },
  {
    featureId: 'f3_multi_horizon_vp_nodes',
    version: '1.0.0',
    family: 'F3_STRUCTURE_COST_BASIS',
    upstreamFeatureIds: ['f2_rvol_session_normalized'],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },

  // F4A: Realized Volatility (estrictamente separada de F4B)
  {
    featureId: 'f4a_realized_vol_5m_rth',
    version: '1.0.0',
    family: 'F4A_REALIZED_VOLATILITY',
    upstreamFeatureIds: [],
    regimeTag: 'PRODUCTION',
    executionAuthorized: false,
  },
  {
    featureId: 'f4a_yang_zhang_daily_vol',
    version: '1.0.0',
    family: 'F4A_REALIZED_VOLATILITY',
    upstreamFeatureIds: [],
    regimeTag: 'PRODUCTION',
    executionAuthorized: false,
  },

  // F4B: Derivatives & Positioning (estrictamente separada de F4A)
  {
    featureId: 'f4b_dealer_gex_gamma_wall',
    version: '1.0.0',
    family: 'F4B_DERIVATIVES_POSITIONING',
    upstreamFeatureIds: [],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },
  {
    featureId: 'f4b_iv_surface_vrp_spread',
    version: '1.0.0',
    family: 'F4B_DERIVATIVES_POSITIONING',
    upstreamFeatureIds: ['f4a_realized_vol_5m_rth'],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },

  // F5: Macro & Catalysts
  {
    featureId: 'f5_vix_skew_macro_regime',
    version: '1.0.0',
    family: 'F5_MACRO_CATALYSTS',
    upstreamFeatureIds: [],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },
  {
    featureId: 'f5_ccl_loo_benchmark_basis',
    version: '1.0.0',
    family: 'F5_MACRO_CATALYSTS',
    upstreamFeatureIds: [],
    regimeTag: 'PRODUCTION',
    executionAuthorized: false,
  },

  // F6: Cross-Sectional Context
  {
    featureId: 'f6_sector_relative_strength',
    version: '1.0.0',
    family: 'F6_CROSS_SECTIONAL_CONTEXT',
    upstreamFeatureIds: ['f1_ema_ribbon_alignment'],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },

  // F7: Microstructure & Liquidity
  {
    featureId: 'f7_walk_the_book_pretrade_cost',
    version: '1.0.0',
    family: 'F7_MICROSTRUCTURE_LIQUIDITY',
    upstreamFeatureIds: [],
    regimeTag: 'PRODUCTION',
    executionAuthorized: false,
  },
  {
    featureId: 'f7_l1_ofi_experiment',
    version: '1.0.0',
    family: 'F7_MICROSTRUCTURE_LIQUIDITY',
    upstreamFeatureIds: [],
    regimeTag: 'EXPERIMENT_ONLY',
    executionAuthorized: false,
  },
  {
    featureId: 'f7_byma_l2_mlofi_experiment',
    version: '1.0.0',
    family: 'F7_MICROSTRUCTURE_LIQUIDITY',
    upstreamFeatureIds: [],
    regimeTag: 'EXPERIMENT_ONLY',
    executionAuthorized: false,
  },

  // DOWNSTREAM_MODEL: consumidores de familias primarias (prohibido retroalimentar F1..F7)
  {
    featureId: 'dm_structured_confluence_vector',
    version: '1.0.0',
    family: 'DOWNSTREAM_MODEL',
    upstreamFeatureIds: [
      'f1_mtf_structure_regime',
      'f2_vwma_participation_delta',
      'f3_canonical_avwap_anchor',
      'f3_session_key_levels',
      'f4a_realized_vol_5m_rth',
      'f4b_dealer_gex_gamma_wall',
      'f5_vix_skew_macro_regime',
      'f6_sector_relative_strength',
      'f7_walk_the_book_pretrade_cost',
    ],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },
  {
    featureId: 'dm_visual_zone_merger_4plane',
    version: '1.0.0',
    family: 'DOWNSTREAM_MODEL',
    upstreamFeatureIds: [
      'f3_canonical_avwap_anchor',
      'f3_session_key_levels',
      'f3_multi_horizon_vp_nodes',
      'f4b_dealer_gex_gamma_wall',
      'dm_structured_confluence_vector',
    ],
    regimeTag: 'CONTEXT_ONLY',
    executionAuthorized: false,
  },
] as const;

/**
 * Esquema tipado y versionado del registro canónico QOT (19 features en 8 familias económicas + 2 nodos DOWNSTREAM_MODEL).
 */
export const CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA: VersionedFeatureRegistrySchema = Object.freeze({
  registryId: CANONICAL_QOT_REGISTRY_ID,
  schemaVersion: CANONICAL_QOT_SCHEMA_VERSION,
  registryVersion: CANONICAL_QOT_REGISTRY_VERSION,
  timestampUnit: 'UTC_SECONDS',
  families: ECONOMIC_FAMILY_IDS,
  features: CANONICAL_QOT_FEATURE_REGISTRY,
});

export interface CreateFeatureRegistryOptions {
  readonly registryId?: string;
  readonly schemaVersion?: string;
  readonly registryVersion?: string;
}

function isVersionedSchemaInput(
  input: VersionedFeatureRegistrySchema | readonly FeatureDefinition[],
): input is VersionedFeatureRegistrySchema {
  return !Array.isArray(input);
}

/**
 * Construye un `VersionedFeatureRegistry` inmutable y fail-closed a partir de un esquema versionado
 * o lista de definiciones. Cuando la validación DAG/esquema/PIT falla, `valid` es `false`,
 * `topologicalOrder` es `[]`, `allSpecs()` devuelve `[]` y `get()` devuelve `undefined`.
 */
export function createFeatureRegistry(
  input: VersionedFeatureRegistrySchema | readonly FeatureDefinition[],
  options: CreateFeatureRegistryOptions = {},
): VersionedFeatureRegistry {
  const isSchema = isVersionedSchemaInput(input);
  const registryId = isSchema
    ? input.registryId
    : (options.registryId ?? CANONICAL_QOT_REGISTRY_ID);
  const schemaVersion = isSchema
    ? input.schemaVersion
    : (options.schemaVersion ?? CANONICAL_QOT_SCHEMA_VERSION);
  const registryVersion = isSchema
    ? input.registryVersion
    : (options.registryVersion ?? CANONICAL_QOT_REGISTRY_VERSION);
  const features = isSchema ? input.features : input;

  const metaErrors: DagValidationError[] = [];
  if (typeof registryId !== 'string' || registryId.trim().length === 0) {
    metaErrors.push({
      code: 'INVALID_FEATURE_ID',
      featureId: '',
      relatedFeatureIds: [],
      message: 'FeatureRegistry registryId must be a non-empty string',
    });
  }
  if (typeof schemaVersion !== 'string' || schemaVersion.trim().length === 0) {
    metaErrors.push({
      code: 'INVALID_FEATURE_VERSION',
      featureId: registryId,
      relatedFeatureIds: [],
      message: 'FeatureRegistry schemaVersion must be a non-empty string',
    });
  }
  if (typeof registryVersion !== 'string' || registryVersion.trim().length === 0) {
    metaErrors.push({
      code: 'INVALID_FEATURE_VERSION',
      featureId: registryId,
      relatedFeatureIds: [],
      message: 'FeatureRegistry registryVersion must be a non-empty string',
    });
  }

  const dagResult = validateFeatureDag(features);
  const combinedErrors: readonly DagValidationError[] =
    metaErrors.length > 0 ? [...metaErrors, ...dagResult.errors] : dagResult.errors;
  const valid = combinedErrors.length === 0;
  const validation: DagValidationResult = Object.freeze({
    valid,
    topologicalOrder: valid ? Object.freeze([...dagResult.topologicalOrder]) : Object.freeze([]),
    cycleNodes: Object.freeze([...dagResult.cycleNodes]),
    errors: Object.freeze(combinedErrors),
  });

  const specMap = new Map<string, FeatureDefinition>();
  const sortedSpecs: FeatureDefinition[] = [];
  const coveredFamilies: EconomicFamilyId[] = [];

  if (valid) {
    const ordered = [...features].sort((a, b) => compareLex(a.featureId, b.featureId));
    const famSet = new Set<EconomicFamilyId>();
    for (const spec of ordered) {
      specMap.set(spec.featureId, spec);
      sortedSpecs.push(spec);
      if (isPrimaryFamily(spec.family)) {
        famSet.add(spec.family);
      }
    }
    for (const fam of ECONOMIC_FAMILY_IDS) {
      if (famSet.has(fam)) {
        coveredFamilies.push(fam);
      }
    }
  }

  const frozenSpecs: readonly FeatureDefinition[] = Object.freeze(sortedSpecs);
  const frozenFamilies: readonly EconomicFamilyId[] = Object.freeze(coveredFamilies);

  return Object.freeze({
    registryId,
    schemaVersion,
    registryVersion,
    timestampUnit: 'UTC_SECONDS' as const,
    valid,
    featureCount: frozenSpecs.length,
    topologicalOrder: validation.topologicalOrder,
    validation,
    get(featureId: string): FeatureDefinition | undefined {
      return valid ? specMap.get(featureId) : undefined;
    },
    allSpecs(): readonly FeatureDefinition[] {
      return frozenSpecs;
    },
    familiesCovered(): readonly EconomicFamilyId[] {
      return frozenFamilies;
    },
    verifyDag(): DagValidationResult {
      return validation;
    },
  });
}

/**
 * Valida invariantes Point-in-Time (PIT) en paridad exacta con `research/validation_harness/causal.py`
 * (`validate_pit_invariants`), reforzando además la unidad estricta de timestamps en segundos UTC
 * (`0 <= ts <= MAX_PLAUSIBLE_EPOCH_SEC`, rechazando milisegundos con `NON_UTC_SECONDS_TIMESTAMP`).
 */
export function validatePitInvariants(
  records: readonly PitBarRecord[],
  options: PitValidationOptions = {},
): PitValidationReport {
  const strictOhlcEnvelope = options.strictOhlcEnvelope ?? true;
  const violations: PitViolation[] = [];
  const countsMutable: Partial<Record<PitViolationCode, number>> = {};

  const addViolation = (rowIndex: number, code: PitViolationCode, detail: string): void => {
    violations.push({ rowIndex, code, detail });
    countsMutable[code] = (countsMutable[code] ?? 0) + 1;
  };

  for (let idx = 0; idx < records.length; idx += 1) {
    const row = records[idx];
    if (row === undefined) {
      continue;
    }

    if (row.time !== undefined && !isValidUtcSecondsTimestamp(row.time)) {
      addViolation(
        idx,
        'NON_UTC_SECONDS_TIMESTAMP',
        `time=${String(row.time)} must be finite UTC seconds in [0, ${String(MAX_PLAUSIBLE_EPOCH_SEC)}]`,
      );
    }

    const hValid = isFiniteNumber(row.high);
    const lValid = isFiniteNumber(row.low);
    if (!hValid || !lValid) {
      addViolation(idx, 'INVALID_HIGH_OR_LOW', `high=${String(row.high)}, low=${String(row.low)}`);
    } else {
      const hF = row.high;
      const lF = row.low;
      if (hF < lF) {
        addViolation(idx, 'HIGH_LT_LOW', `high=${String(hF)} < low=${String(lF)}`);
      }
      if (strictOhlcEnvelope) {
        if (isFiniteNumber(row.open) && !(lF <= row.open && row.open <= hF)) {
          addViolation(
            idx,
            'OPEN_OUTSIDE_HL',
            `open=${String(row.open)} not in [${String(lF)}, ${String(hF)}]`,
          );
        }
        if (isFiniteNumber(row.close) && !(lF <= row.close && row.close <= hF)) {
          addViolation(
            idx,
            'CLOSE_OUTSIDE_HL',
            `close=${String(row.close)} not in [${String(lF)}, ${String(hF)}]`,
          );
        }
      }
    }

    if (!isFiniteNumber(row.volume) || row.volume < 0) {
      addViolation(idx, 'NEGATIVE_OR_INVALID_VOLUME', `volume=${String(row.volume)}`);
    }

    if (row.barClosed !== true) {
      addViolation(idx, 'BAR_NOT_CLOSED', `barClosed=${String(row.barClosed)}`);
    }

    const avail = row.effectiveAvailUtc ?? row.availableAtUtcSec;
    const emit = row.emitUtc ?? row.decisionTsUtcSec;
    if (!isFiniteNumber(avail) || !isFiniteNumber(emit)) {
      addViolation(
        idx,
        'MISSING_PIT_TIMESTAMPS',
        `effectiveAvailUtc=${String(avail)}, emitUtc=${String(emit)}`,
      );
    } else {
      const availSecOk = isValidUtcSecondsTimestamp(avail);
      const emitSecOk = isValidUtcSecondsTimestamp(emit);
      if (!availSecOk || !emitSecOk) {
        addViolation(
          idx,
          'NON_UTC_SECONDS_TIMESTAMP',
          `effectiveAvailUtc=${String(avail)}, emitUtc=${String(emit)} must be UTC seconds in [0, ${String(MAX_PLAUSIBLE_EPOCH_SEC)}]`,
        );
      } else if (avail > emit) {
        addViolation(
          idx,
          'FUTURE_LEAK_AVAIL_GT_EMIT',
          `effectiveAvailUtc=${String(avail)} > emitUtc=${String(emit)}`,
        );
      }
    }
  }

  return {
    valid: violations.length === 0,
    rowsChecked: records.length,
    violations,
    violationCounts: countsMutable,
  };
}
