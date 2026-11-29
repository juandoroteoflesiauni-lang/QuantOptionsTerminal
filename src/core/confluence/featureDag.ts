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

import type {
  DagValidationError,
  DagValidationResult,
  FeatureDefinition,
} from './types.js';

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

  // 1. Unicidad de featureId
  for (const def of definitions) {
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
    if (def === undefined || def.family === 'DOWNSTREAM_MODEL') {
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
