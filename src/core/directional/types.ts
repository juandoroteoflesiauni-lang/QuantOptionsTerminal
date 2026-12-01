/**
 * Pieza F3-1 — Contratos TypeScript puros para el Motor Direccional Swing Causal (DR-3, 2–15 sesiones).
 *
 * Convenciones estrictas (AGENTS.md):
 *  - Matemática pura, interfaces inmutables (`readonly`), cero red, cero reloj oculto, cero mutación.
 *  - `Number.NaN` en memoria para magnitudes no calculables; traducción a `null` únicamente en la
 *    frontera DTO vía `toDtoNullable`.
 *  - Desambiguación estricta: `conversionRatio` (unidades locales por 1 unidad US), jamás otros alias.
 *  - Gobernanza Nivel 3 obligatoria: `EXPERIMENT_ONLY`, `executionAuthorized: false`, `UNVALIDATED_CORE`.
 */

import type { BymaLiteGateStatus } from '../econometrics/index.js';

export const DIRECTIONAL_HORIZONS = [2, 5, 10, 15] as const;

export type DirectionalHorizon = (typeof DIRECTIONAL_HORIZONS)[number];

export type DirectionalUniverse = 'US_FULL' | 'ADR_DUAL' | 'BYMA_LITE';

export type DirectionalSide = -1 | 0 | 1;

export type DirectionalStatus = 'VALID' | 'DEGRADED' | 'ABSTAIN';

export type DirectionalEntryMode = 'CLOSE_TO_CLOSE' | 'NEXT_OPEN';

export type DirectionalReasonCode =
  | 'OK'
  | 'ILLIQUID_BYMA_LITE_BLOCKED'
  | 'BYMA_LITE_GATE_DEGRADED'
  | 'DEGRADED_FRICTION_BUFFER_APPLIED'
  | 'INSUFFICIENT_BAR_HISTORY'
  | 'NON_MONOTONIC_TIMESTAMPS'
  | 'INVALID_BAR_INPUT'
  | 'INVALID_COST_CONFIG'
  | 'VOLATILITY_UNAVAILABLE'
  | 'LOW_APPLICABLE_COVERAGE'
  | 'PARTIAL_APPLICABLE_COVERAGE'
  | 'BENCHMARK_MISSING'
  | 'VOLUME_PARTICIPATION_UNAVAILABLE'
  | 'BIMONETARY_BASIS_MISSING'
  | 'CCL_TARGET_OUTLIER_PENALTY'
  | 'EXTREME_BIMONETARY_BASIS_PENALTY'
  | 'STRETCH_CLIMAX_DAMPENING'
  | 'EDGE_BELOW_ROUND_TRIP_COST';

export interface DirectionalGovernanceMeta {
  readonly regimeTag: 'EXPERIMENT_ONLY';
  readonly executionAuthorized: false;
  readonly validationStage: 'UNVALIDATED_CORE';
}

export const SWING_DIRECTIONAL_GOVERNANCE: DirectionalGovernanceMeta = Object.freeze({
  regimeTag: 'EXPERIMENT_ONLY',
  executionAuthorized: false,
  validationStage: 'UNVALIDATED_CORE',
});

export interface DirectionalBarInput {
  readonly timestampUtcSec: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly benchmarkClose?: number | null;
  readonly cclRate?: number | null;
  readonly notionalVolumeArs?: number | null;
  readonly isOfficialTradingDay?: boolean;
  readonly isMissingBar?: boolean;
  readonly conversionRatio?: number | null;
}

export interface DirectionalExternalContext {
  readonly bymaLiteGateStatus?: BymaLiteGateStatus | null;
  readonly cclLogBasisBps?: number | null;
  readonly cclTargetIsOutlier?: boolean;
  readonly roundTripCostBps: number;
  readonly conversionRatio?: number | null;
}

export interface CausalHorizonLabel {
  readonly entryIndex: number;
  readonly resolveIndex: number;
  readonly entryUtcSec: number;
  readonly resolveUtcSec: number;
  readonly horizonBars: DirectionalHorizon;
  readonly grossLogReturn: number;
  readonly grossSimpleReturnBps: number;
  readonly netReturnAfterCostBps: number;
  readonly realizedVolEntry: number;
  readonly volScaledReturn: number;
  readonly tripleBarrierOutcome: DirectionalSide;
}

export interface CausalHorizonLabelDto {
  readonly entryIndex: number;
  readonly resolveIndex: number;
  readonly entryUtcSec: number | null;
  readonly resolveUtcSec: number | null;
  readonly horizonBars: DirectionalHorizon;
  readonly grossLogReturn: number | null;
  readonly grossSimpleReturnBps: number | null;
  readonly netReturnAfterCostBps: number | null;
  readonly realizedVolEntry: number | null;
  readonly volScaledReturn: number | null;
  readonly tripleBarrierOutcome: DirectionalSide;
}

export interface ComputeCausalHorizonLabelsOptions {
  readonly universe?: DirectionalUniverse;
  readonly entryMode?: DirectionalEntryMode;
  readonly roundTripCostBps?: number;
  readonly upperBarrierMult?: number;
  readonly lowerBarrierMult?: number;
  readonly enableTripleBarrier?: boolean;
}

export interface SwingComponentBreakdown {
  readonly trendMomentumZ: number;
  readonly stretchReversionZ: number;
  readonly relativeStrengthZ: number;
  readonly volumeParticipationZ: number;
  readonly bimonetaryBasisPenaltyZ: number;
}

export interface SwingComponentBreakdownDto {
  readonly trendMomentumZ: number | null;
  readonly stretchReversionZ: number | null;
  readonly relativeStrengthZ: number | null;
  readonly volumeParticipationZ: number | null;
  readonly bimonetaryBasisPenaltyZ: number | null;
}

export interface SwingDirectionalConfig {
  readonly symbol: string;
  readonly universe: DirectionalUniverse;
  readonly horizonBars: DirectionalHorizon;
  readonly externalContext: DirectionalExternalContext;
  readonly externalContextByBar?: readonly DirectionalExternalContext[];
  readonly edgeScaleFactor?: number;
  readonly degradedCostMultiplier?: number;
}

export interface SwingDirectionalSignal {
  readonly asOfUtcSec: number;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly symbol: string;
  readonly universe: DirectionalUniverse;
  readonly horizonBars: DirectionalHorizon;
  readonly status: DirectionalStatus;
  readonly side: DirectionalSide;
  readonly rawCompositeScore: number;
  readonly probabilityUp: number;
  readonly probabilityDown: number;
  readonly expectedGrossEdgeBps: number;
  readonly expectedNetEdgeBps: number;
  readonly confidence01: number;
  readonly applicableComponentsCount: number;
  readonly observedComponentsCount: number;
  readonly applicableCoverage: number;
  readonly manskiEdgeBoundsBps: readonly [number, number];
  readonly components: SwingComponentBreakdown;
  readonly roundTripCostBps: number;
  readonly volDailyEntry: number;
  readonly reasonCodes: readonly DirectionalReasonCode[];
  readonly governance: DirectionalGovernanceMeta;
}

export interface SwingDirectionalSignalDto {
  readonly asOfUtcSec: number | null;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly symbol: string;
  readonly universe: DirectionalUniverse;
  readonly horizonBars: DirectionalHorizon;
  readonly status: DirectionalStatus;
  readonly side: DirectionalSide;
  readonly rawCompositeScore: number | null;
  readonly probabilityUp: number | null;
  readonly probabilityDown: number | null;
  readonly expectedGrossEdgeBps: number | null;
  readonly expectedNetEdgeBps: number | null;
  readonly confidence01: number | null;
  readonly applicableComponentsCount: number;
  readonly observedComponentsCount: number;
  readonly applicableCoverage: number | null;
  readonly manskiEdgeBoundsBps: readonly [number | null, number | null];
  readonly components: SwingComponentBreakdownDto;
  readonly roundTripCostBps: number | null;
  readonly volDailyEntry: number | null;
  readonly reasonCodes: readonly DirectionalReasonCode[];
  readonly governance: DirectionalGovernanceMeta;
}

export function isDirectionalHorizon(value: number): value is DirectionalHorizon {
  return value === 2 || value === 5 || value === 10 || value === 15;
}

/**
 * Frontera única de serialización JSON-safe: traduce `NaN` / `±Infinity` a `null`
 * y normaliza `-0` a `0`.
 */
export function toDtoNullable(x: number): number | null {
  if (!Number.isFinite(x)) {
    return null;
  }
  return Object.is(x, -0) ? 0 : x;
}
