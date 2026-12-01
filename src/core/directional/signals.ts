/**
 * Pieza F3-1 — Motor Causal de Señal Direccional Swing (DR-3, 2–15 sesiones).
 *
 * Invariantes estrictos:
 *  - Causalidad de prefijo exacta: el resultado en `t` depende exclusivamente de `bars[0..t]`
 *    y del contexto en `t`. Truncar a `bars.slice(0, t + 1)` produce el mismo resultado bit-a-bit.
 *  - Cinco componentes ortogonales acotados causalmente en `[-3, +3]` vía `3 * tanh(x / scale)`
 *    (cero normalización full-sample, cero contracción a prior fijo).
 *  - Cotas deterministas de identificación parcial de Manski en bps según cobertura aplicable.
 *  - Gobernanza Nivel 3 inmutable: `EXPERIMENT_ONLY`, `executionAuthorized: false`, `UNVALIDATED_CORE`.
 */

import { computeUnweightedMedian, isValidOhlcBar } from '../econometrics/index.js';
import {
  computeCausalDailyVolatility,
  isValidDirectionalUtcSec,
  isValidNonMissingDirectionalBar,
} from './labels.js';
import {
  isDirectionalHorizon,
  SWING_DIRECTIONAL_GOVERNANCE,
  toDtoNullable,
  type DirectionalBarInput,
  type DirectionalExternalContext,
  type DirectionalReasonCode,
  type DirectionalSide,
  type DirectionalStatus,
  type DirectionalUniverse,
  type SwingComponentBreakdown,
  type SwingDirectionalConfig,
  type SwingDirectionalSignal,
  type SwingDirectionalSignalDto,
} from './types.js';

export const MIN_SWING_SIGNAL_BARS = 31;
export const MIN_APPLICABLE_COVERAGE = 0.5;
export const DEFAULT_EDGE_SCALE_FACTOR = 0.25;
export const DEFAULT_DEGRADED_COST_MULTIPLIER = 1.5;

export const STRETCH_DEADZONE_SIGMA = 1.5;
export const STRETCH_TANH_SCALE = 2.0;
export const TREND_TANH_SCALE = 1.5;
export const RELATIVE_STRENGTH_TANH_SCALE = 1.5;
export const VOLUME_PARTICIPATION_TANH_SCALE = 1.0;
export const BASIS_DEADZONE_BPS = 75.0;
export const BASIS_UNIT_BPS = 100.0;
export const OUTLIER_BASIS_PENALTY_UNITS = 1.5;
export const BASIS_TANH_SCALE = 1.5;

export const SWING_COMPONENT_WEIGHTS = Object.freeze({
  trendMomentum: 0.35,
  stretchReversion: 0.15,
  relativeStrength: 0.20,
  volumeParticipation: 0.15,
  bimonetaryBasisPenalty: 0.15,
});

const LOOKBACK_20 = 20;
const MIN_VOLUME_BASELINE_OBS = 10;

const NAN_COMPONENTS: SwingComponentBreakdown = Object.freeze({
  trendMomentumZ: Number.NaN,
  stretchReversionZ: Number.NaN,
  relativeStrengthZ: Number.NaN,
  volumeParticipationZ: Number.NaN,
  bimonetaryBasisPenaltyZ: Number.NaN,
});

function normalizeZero(x: number): number {
  return Object.is(x, -0) ? 0 : x;
}

function clampTanh3(x: number, scale: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(scale) || scale <= 0) {
    return Number.NaN;
  }
  return normalizeZero(3 * Math.tanh(x / scale));
}

function dedupeReasonCodes(codes: readonly DirectionalReasonCode[]): readonly DirectionalReasonCode[] {
  const out: DirectionalReasonCode[] = [];
  for (const code of codes) {
    if (!out.includes(code)) {
      out.push(code);
    }
  }
  return out;
}

function applicableCountForUniverse(universe: DirectionalUniverse): number {
  return universe === 'ADR_DUAL' ? 5 : 4;
}

/**
 * EMA causal estándar con semilla SMA en `period - 1` (`alpha = 2 / (period + 1)`).
 * Un cierre faltante o inválido invalida ese índice y los posteriores (cero imputación).
 */
export function computeCausalCloseEmaSeries(
  bars: readonly DirectionalBarInput[],
  period: number,
): readonly number[] {
  const n = bars.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (!Number.isInteger(period) || period < 1 || n < period) {
    return out;
  }

  let seedSum = 0;
  let seedValid = true;
  for (let i = 0; i < period; i += 1) {
    const bar = bars[i];
    if (bar === undefined || bar.isMissingBar === true || !isValidOhlcBar(bar)) {
      seedValid = false;
      break;
    }
    seedSum += bar.close;
  }

  if (!seedValid) {
    return out;
  }

  let prevEma = seedSum / period;
  out[period - 1] = normalizeZero(prevEma);

  const alpha = 2 / (period + 1);
  const oneMinusAlpha = 1 - alpha;

  for (let i = period; i < n; i += 1) {
    const bar = bars[i];
    if (
      bar === undefined ||
      bar.isMissingBar === true ||
      !isValidOhlcBar(bar) ||
      !Number.isFinite(prevEma)
    ) {
      prevEma = Number.NaN;
      out[i] = Number.NaN;
      continue;
    }
    prevEma = alpha * bar.close + oneMinusAlpha * prevEma;
    out[i] = normalizeZero(prevEma);
  }

  return out;
}

function buildAbstainSignal(params: {
  readonly asOfUtcSec: number;
  readonly config: SwingDirectionalConfig;
  readonly roundTripCostBps: number;
  readonly volDailyEntry: number;
  readonly components: SwingComponentBreakdown;
  readonly applicableComponentsCount: number;
  readonly observedComponentsCount: number;
  readonly applicableCoverage: number;
  readonly reasonCodes: readonly DirectionalReasonCode[];
}): SwingDirectionalSignal {
  return {
    asOfUtcSec: params.asOfUtcSec,
    timestampUnit: 'UTC_SECONDS',
    symbol: params.config.symbol,
    universe: params.config.universe,
    horizonBars: params.config.horizonBars,
    status: 'ABSTAIN',
    side: 0,
    rawCompositeScore: Number.NaN,
    probabilityUp: Number.NaN,
    probabilityDown: Number.NaN,
    expectedGrossEdgeBps: Number.NaN,
    expectedNetEdgeBps: Number.NaN,
    confidence01: Number.NaN,
    applicableComponentsCount: params.applicableComponentsCount,
    observedComponentsCount: params.observedComponentsCount,
    applicableCoverage: params.applicableCoverage,
    manskiEdgeBoundsBps: [Number.NaN, Number.NaN],
    components: params.components,
    roundTripCostBps: params.roundTripCostBps,
    volDailyEntry: params.volDailyEntry,
    reasonCodes: dedupeReasonCodes(params.reasonCodes),
    governance: SWING_DIRECTIONAL_GOVERNANCE,
  };
}

function findPrevValidClose(
  bars: readonly DirectionalBarInput[],
  fromIndex: number,
  maxLookback: number,
): number {
  const minIdx = Math.max(0, fromIndex - maxLookback);
  for (let j = fromIndex; j >= minIdx; j -= 1) {
    const bar = bars[j];
    if (bar !== undefined && isValidNonMissingDirectionalBar(bar)) {
      return bar.close;
    }
  }
  return Number.NaN;
}

function evaluateAtCausalIndex(params: {
  readonly bars: readonly DirectionalBarInput[];
  readonly index: number;
  readonly config: SwingDirectionalConfig;
  readonly context: DirectionalExternalContext | undefined;
  readonly ema10Series: readonly number[];
  readonly ema20Series: readonly number[];
  readonly ema30Series: readonly number[];
  readonly prefixHasTimestampError: boolean;
  readonly prefixHasInvalidBar: boolean;
}): SwingDirectionalSignal {
  const {
    bars,
    index,
    config,
    context,
    ema10Series,
    ema20Series,
    ema30Series,
    prefixHasTimestampError,
    prefixHasInvalidBar,
  } = params;

  const currentBar = bars[index];
  const rawTs = currentBar === undefined ? Number.NaN : currentBar.timestampUtcSec;
  const asOfUtcSec = isValidDirectionalUtcSec(rawTs) ? rawTs : Number.NaN;
  const applicableCount = applicableCountForUniverse(config.universe);

  const edgeScale =
    config.edgeScaleFactor === undefined ? DEFAULT_EDGE_SCALE_FACTOR : config.edgeScaleFactor;
  const degradedMult =
    config.degradedCostMultiplier === undefined
      ? DEFAULT_DEGRADED_COST_MULTIPLIER
      : config.degradedCostMultiplier;

  const horizonValid = isDirectionalHorizon(config.horizonBars);
  const costVal = context === undefined ? Number.NaN : context.roundTripCostBps;
  const costValid = Number.isFinite(costVal) && costVal >= 0;
  const edgeScaleValid = Number.isFinite(edgeScale) && edgeScale > 0;
  const degradedMultValid = Number.isFinite(degradedMult) && degradedMult >= 1.0;

  if (!(horizonValid && costValid && edgeScaleValid && degradedMultValid) || context === undefined) {
    return buildAbstainSignal({
      asOfUtcSec,
      config,
      roundTripCostBps: costValid ? normalizeZero(costVal) : Number.NaN,
      volDailyEntry: Number.NaN,
      components: NAN_COMPONENTS,
      applicableComponentsCount: applicableCount,
      observedComponentsCount: 0,
      applicableCoverage: Number.NaN,
      reasonCodes: ['INVALID_COST_CONFIG'],
    });
  }

  const sanitizedCostBps = normalizeZero(costVal);

  if (config.universe === 'BYMA_LITE' && context.bymaLiteGateStatus === 'ABSTAIN') {
    return buildAbstainSignal({
      asOfUtcSec,
      config,
      roundTripCostBps: sanitizedCostBps,
      volDailyEntry: Number.NaN,
      components: NAN_COMPONENTS,
      applicableComponentsCount: applicableCount,
      observedComponentsCount: 0,
      applicableCoverage: Number.NaN,
      reasonCodes: ['ILLIQUID_BYMA_LITE_BLOCKED'],
    });
  }

  if (prefixHasTimestampError) {
    return buildAbstainSignal({
      asOfUtcSec,
      config,
      roundTripCostBps: sanitizedCostBps,
      volDailyEntry: Number.NaN,
      components: NAN_COMPONENTS,
      applicableComponentsCount: applicableCount,
      observedComponentsCount: 0,
      applicableCoverage: Number.NaN,
      reasonCodes: ['NON_MONOTONIC_TIMESTAMPS'],
    });
  }

  if (
    prefixHasInvalidBar ||
    currentBar === undefined ||
    !isValidNonMissingDirectionalBar(currentBar)
  ) {
    return buildAbstainSignal({
      asOfUtcSec,
      config,
      roundTripCostBps: sanitizedCostBps,
      volDailyEntry: Number.NaN,
      components: NAN_COMPONENTS,
      applicableComponentsCount: applicableCount,
      observedComponentsCount: 0,
      applicableCoverage: Number.NaN,
      reasonCodes: ['INVALID_BAR_INPUT'],
    });
  }

  if (index + 1 < MIN_SWING_SIGNAL_BARS) {
    return buildAbstainSignal({
      asOfUtcSec,
      config,
      roundTripCostBps: sanitizedCostBps,
      volDailyEntry: Number.NaN,
      components: NAN_COMPONENTS,
      applicableComponentsCount: applicableCount,
      observedComponentsCount: 0,
      applicableCoverage: Number.NaN,
      reasonCodes: ['INSUFFICIENT_BAR_HISTORY'],
    });
  }

  const volDailyEntry = computeCausalDailyVolatility(bars, index, config.universe);
  if (!Number.isFinite(volDailyEntry) || volDailyEntry <= 0) {
    return buildAbstainSignal({
      asOfUtcSec,
      config,
      roundTripCostBps: sanitizedCostBps,
      volDailyEntry: Number.NaN,
      components: NAN_COMPONENTS,
      applicableComponentsCount: applicableCount,
      observedComponentsCount: 0,
      applicableCoverage: Number.NaN,
      reasonCodes: ['VOLATILITY_UNAVAILABLE'],
    });
  }

  const reasons: DirectionalReasonCode[] = [];
  const sqrt20 = Math.sqrt(LOOKBACK_20);
  const sqrt10 = Math.sqrt(10);

  // 1) trendMomentumZ: retorno 20d ajustado por riesgo + pendiente y cruce causal EMA10 vs EMA30
  const barPrev20 = bars[index - LOOKBACK_20];
  const ema10Curr = ema10Series[index];
  const ema10Prev = ema10Series[index - 1];
  const ema30Curr = ema30Series[index];
  const ema30Prev = ema30Series[index - 1];

  let trendMomentumZ = Number.NaN;
  if (
    barPrev20 !== undefined &&
    isValidNonMissingDirectionalBar(barPrev20) &&
    ema10Curr !== undefined &&
    ema10Prev !== undefined &&
    ema30Curr !== undefined &&
    ema30Prev !== undefined &&
    Number.isFinite(ema10Curr) &&
    ema10Curr > 0 &&
    Number.isFinite(ema10Prev) &&
    ema10Prev > 0 &&
    Number.isFinite(ema30Curr) &&
    ema30Curr > 0 &&
    Number.isFinite(ema30Prev) &&
    ema30Prev > 0
  ) {
    const m20 = Math.log(currentBar.close / barPrev20.close) / (volDailyEntry * sqrt20);
    const sEma = Math.log(ema10Curr / ema30Curr) / (volDailyEntry * sqrt10);
    const dEma =
      0.5 * (Math.log(ema10Curr / ema10Prev) / volDailyEntry) +
      0.5 * (Math.log(ema30Curr / ema30Prev) / volDailyEntry);
    const xTrend = 0.6 * m20 + 0.25 * sEma + 0.15 * dEma;
    trendMomentumZ = clampTanh3(xTrend, TREND_TANH_SCALE);
  }

  // 2) stretchReversionZ: distancia a EMA20 en unidades de volDailyEntry, contrarian suave solo si |d| > 1.5 sigma
  const ema20Curr = ema20Series[index];
  let stretchReversionZ = Number.NaN;
  if (ema20Curr !== undefined && Number.isFinite(ema20Curr) && ema20Curr > 0) {
    const distSigma = Math.log(currentBar.close / ema20Curr) / volDailyEntry;
    if (Number.isFinite(distSigma)) {
      const absDist = Math.abs(distSigma);
      if (absDist <= STRETCH_DEADZONE_SIGMA) {
        stretchReversionZ = 0;
      } else {
        const signD = distSigma > 0 ? 1 : -1;
        const xStretch = -signD * (absDist - STRETCH_DEADZONE_SIGMA);
        stretchReversionZ = clampTanh3(xStretch, STRETCH_TANH_SCALE);
        reasons.push('STRETCH_CLIMAX_DAMPENING');
      }
    }
  }

  // 3) relativeStrengthZ: retorno excedente 20d frente a benchmarkClose normalizado por volDailyEntry * sqrt(20)
  let relativeStrengthZ = Number.NaN;
  const benchCurr = currentBar.benchmarkClose;
  const benchPrev20 = barPrev20 === undefined ? undefined : barPrev20.benchmarkClose;
  if (
    barPrev20 !== undefined &&
    isValidNonMissingDirectionalBar(barPrev20) &&
    benchCurr !== undefined &&
    benchCurr !== null &&
    Number.isFinite(benchCurr) &&
    benchCurr > 0 &&
    benchPrev20 !== undefined &&
    benchPrev20 !== null &&
    Number.isFinite(benchPrev20) &&
    benchPrev20 > 0
  ) {
    const rAsset20 = Math.log(currentBar.close / barPrev20.close);
    const rBench20 = Math.log(benchCurr / benchPrev20);
    const xRs = (rAsset20 - rBench20) / (volDailyEntry * sqrt20);
    relativeStrengthZ = clampTanh3(xRs, RELATIVE_STRENGTH_TANH_SCALE);
  } else {
    reasons.push('BENCHMARK_MISSING');
  }

  // 4) volumeParticipationZ: log-ratio de volumen en t vs mediana causal [t-20..t-1], firmado por retorno diario
  let volumeParticipationZ = Number.NaN;
  const maxPrevLookback = config.universe === 'BYMA_LITE' ? 5 : 1;
  const prevValidClose = findPrevValidClose(bars, index - 1, maxPrevLookback);
  if (currentBar.volume > 0 && Number.isFinite(prevValidClose) && prevValidClose > 0) {
    const priorVolumes: number[] = [];
    for (let j = index - LOOKBACK_20; j <= index - 1; j += 1) {
      const priorBar = bars[j];
      if (priorBar !== undefined && isValidNonMissingDirectionalBar(priorBar)) {
        priorVolumes.push(priorBar.volume);
      }
    }
    if (priorVolumes.length >= MIN_VOLUME_BASELINE_OBS) {
      const medianVol = computeUnweightedMedian(priorVolumes);
      if (Number.isFinite(medianVol) && medianVol > 0) {
        const dailyLogRet = Math.log(currentBar.close / prevValidClose);
        const dirSign = dailyLogRet > 0 ? 1 : dailyLogRet < 0 ? -1 : 0;
        if (dirSign === 0) {
          volumeParticipationZ = 0;
        } else {
          const xVol = dirSign * Math.log(currentBar.volume / medianVol);
          volumeParticipationZ = clampTanh3(xVol, VOLUME_PARTICIPATION_TANH_SCALE);
        }
      } else {
        reasons.push('VOLUME_PARTICIPATION_UNAVAILABLE');
      }
    } else {
      reasons.push('VOLUME_PARTICIPATION_UNAVAILABLE');
    }
  } else {
    reasons.push('VOLUME_PARTICIPATION_UNAVAILABLE');
  }

  // Suma ponderada preliminar de los 4 componentes primarios para orientar la penalización de basis en ADR_DUAL
  let baseWeightedSum = 0;
  if (Number.isFinite(trendMomentumZ)) {
    baseWeightedSum += SWING_COMPONENT_WEIGHTS.trendMomentum * trendMomentumZ;
  }
  if (Number.isFinite(stretchReversionZ)) {
    baseWeightedSum += SWING_COMPONENT_WEIGHTS.stretchReversion * stretchReversionZ;
  }
  if (Number.isFinite(relativeStrengthZ)) {
    baseWeightedSum += SWING_COMPONENT_WEIGHTS.relativeStrength * relativeStrengthZ;
  }
  if (Number.isFinite(volumeParticipationZ)) {
    baseWeightedSum += SWING_COMPONENT_WEIGHTS.volumeParticipation * volumeParticipationZ;
  }

  // 5) bimonetaryBasisPenaltyZ: solo aplicable en ADR_DUAL
  let bimonetaryBasisPenaltyZ = Number.NaN;
  const isAdrOutlier = config.universe === 'ADR_DUAL' && context.cclTargetIsOutlier === true;
  if (config.universe === 'ADR_DUAL') {
    const basisBps = context.cclLogBasisBps;
    if (basisBps === undefined || basisBps === null || !Number.isFinite(basisBps)) {
      reasons.push('BIMONETARY_BASIS_MISSING');
    } else {
      const absBasis = Math.abs(basisBps);
      const excessBasisUnits =
        Math.max(0, absBasis - BASIS_DEADZONE_BPS) / BASIS_UNIT_BPS +
        (isAdrOutlier ? OUTLIER_BASIS_PENALTY_UNITS : 0);

      if (isAdrOutlier) {
        reasons.push('CCL_TARGET_OUTLIER_PENALTY');
      }
      if (absBasis > BASIS_DEADZONE_BPS) {
        reasons.push('EXTREME_BIMONETARY_BASIS_PENALTY');
      }

      if (excessBasisUnits <= 0 || baseWeightedSum === 0) {
        bimonetaryBasisPenaltyZ = 0;
      } else {
        const rawPenMag = clampTanh3(excessBasisUnits, BASIS_TANH_SCALE);
        const maxPenNoSignFlip = Math.min(
          3,
          Math.abs(baseWeightedSum) / SWING_COMPONENT_WEIGHTS.bimonetaryBasisPenalty,
        );
        const penMag = Math.min(rawPenMag, maxPenNoSignFlip);
        const baseSign = baseWeightedSum > 0 ? 1 : -1;
        bimonetaryBasisPenaltyZ = normalizeZero(-baseSign * penMag);
      }
    }
  }

  const components: SwingComponentBreakdown = {
    trendMomentumZ,
    stretchReversionZ,
    relativeStrengthZ,
    volumeParticipationZ,
    bimonetaryBasisPenaltyZ,
  };

  const applicableEntries: readonly { readonly value: number; readonly weight: number }[] =
    config.universe === 'ADR_DUAL'
      ? [
          { value: trendMomentumZ, weight: SWING_COMPONENT_WEIGHTS.trendMomentum },
          { value: stretchReversionZ, weight: SWING_COMPONENT_WEIGHTS.stretchReversion },
          { value: relativeStrengthZ, weight: SWING_COMPONENT_WEIGHTS.relativeStrength },
          { value: volumeParticipationZ, weight: SWING_COMPONENT_WEIGHTS.volumeParticipation },
          { value: bimonetaryBasisPenaltyZ, weight: SWING_COMPONENT_WEIGHTS.bimonetaryBasisPenalty },
        ]
      : [
          { value: trendMomentumZ, weight: SWING_COMPONENT_WEIGHTS.trendMomentum },
          { value: stretchReversionZ, weight: SWING_COMPONENT_WEIGHTS.stretchReversion },
          { value: relativeStrengthZ, weight: SWING_COMPONENT_WEIGHTS.relativeStrength },
          { value: volumeParticipationZ, weight: SWING_COMPONENT_WEIGHTS.volumeParticipation },
        ];

  let observedCount = 0;
  let observedWeightSum = 0;
  let totalApplicableWeightSum = 0;
  let weightedScoreSum = 0;

  for (const entry of applicableEntries) {
    totalApplicableWeightSum += entry.weight;
    if (Number.isFinite(entry.value)) {
      observedCount += 1;
      observedWeightSum += entry.weight;
      weightedScoreSum += entry.weight * entry.value;
    }
  }

  const applicableCoverage = normalizeZero(observedCount / applicableCount);

  if (
    observedCount === 0 ||
    observedWeightSum <= 0 ||
    !Number.isFinite(applicableCoverage) ||
    applicableCoverage < MIN_APPLICABLE_COVERAGE
  ) {
    reasons.push('LOW_APPLICABLE_COVERAGE');
    return buildAbstainSignal({
      asOfUtcSec,
      config,
      roundTripCostBps: sanitizedCostBps,
      volDailyEntry,
      components,
      applicableComponentsCount: applicableCount,
      observedComponentsCount: observedCount,
      applicableCoverage,
      reasonCodes: reasons,
    });
  }

  const rawCompositeScore = normalizeZero(weightedScoreSum / observedWeightSum);
  const probabilityUp = normalizeZero(1 / (1 + Math.exp(-rawCompositeScore)));
  const probabilityDown = normalizeZero(1 - probabilityUp);

  const horizonVolBps = volDailyEntry * Math.sqrt(config.horizonBars) * 1e4;
  const grossEdgeScaleBps = horizonVolBps * edgeScale;
  const expectedGrossEdgeBps = normalizeZero((2 * probabilityUp - 1) * grossEdgeScaleBps);
  const expectedNetEdgeBps = normalizeZero(Math.abs(expectedGrossEdgeBps) - sanitizedCostBps);
  const confidence01 = normalizeZero(Math.abs(2 * probabilityUp - 1) * applicableCoverage);

  // Cotas deterministas de Manski sobre borde neto esperado en bps (sin prior fijo sobre faltantes en [-3, +3])
  const missingWeightSum = Math.max(0, totalApplicableWeightSum - observedWeightSum);
  const scoreMin = (weightedScoreSum - 3 * missingWeightSum) / totalApplicableWeightSum;
  const scoreMax = (weightedScoreSum + 3 * missingWeightSum) / totalApplicableWeightSum;
  const pUpMin = 1 / (1 + Math.exp(-scoreMin));
  const pUpMax = 1 / (1 + Math.exp(-scoreMax));
  const grossMin = (2 * pUpMin - 1) * grossEdgeScaleBps;
  const grossMax = (2 * pUpMax - 1) * grossEdgeScaleBps;

  const manskiEdgeBoundsBps: readonly [number, number] =
    rawCompositeScore >= 0
      ? [normalizeZero(grossMin - sanitizedCostBps), normalizeZero(grossMax - sanitizedCostBps)]
      : [normalizeZero(-grossMax - sanitizedCostBps), normalizeZero(-grossMin - sanitizedCostBps)];

  const isBymaLiteDegraded =
    config.universe === 'BYMA_LITE' && context.bymaLiteGateStatus === 'DEGRADED';
  const isPartialCoverage = observedCount < applicableCount;

  if (isBymaLiteDegraded) {
    reasons.push('BYMA_LITE_GATE_DEGRADED');
  }
  if (isPartialCoverage) {
    reasons.push('PARTIAL_APPLICABLE_COVERAGE');
  }

  const status: DirectionalStatus =
    isBymaLiteDegraded || isAdrOutlier || isPartialCoverage ? 'DEGRADED' : 'VALID';

  const absGrossEdge = Math.abs(expectedGrossEdgeBps);
  const requiredGrossEdge = isBymaLiteDegraded
    ? sanitizedCostBps * degradedMult
    : sanitizedCostBps;

  let side: DirectionalSide;
  if (absGrossEdge <= sanitizedCostBps) {
    side = 0;
    reasons.push('EDGE_BELOW_ROUND_TRIP_COST');
  } else if (isBymaLiteDegraded && absGrossEdge <= requiredGrossEdge) {
    side = 0;
    reasons.push('DEGRADED_FRICTION_BUFFER_APPLIED');
    reasons.push('EDGE_BELOW_ROUND_TRIP_COST');
  } else {
    side = expectedGrossEdgeBps > 0 ? 1 : -1;
  }

  if (reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    asOfUtcSec,
    timestampUnit: 'UTC_SECONDS',
    symbol: config.symbol,
    universe: config.universe,
    horizonBars: config.horizonBars,
    status,
    side,
    rawCompositeScore,
    probabilityUp,
    probabilityDown,
    expectedGrossEdgeBps,
    expectedNetEdgeBps,
    confidence01,
    applicableComponentsCount: applicableCount,
    observedComponentsCount: observedCount,
    applicableCoverage,
    manskiEdgeBoundsBps,
    components,
    roundTripCostBps: sanitizedCostBps,
    volDailyEntry,
    reasonCodes: dedupeReasonCodes(reasons),
    governance: SWING_DIRECTIONAL_GOVERNANCE,
  };
}

/**
 * Evalúa toda la trayectoria causal `0..bars.length-1`.
 * Cada índice `t` depende exclusivamente del prefijo `bars[0..t]` y de `context[t]`.
 */
export function evaluateSwingDirectionalSeries(
  bars: readonly DirectionalBarInput[],
  config: SwingDirectionalConfig,
): readonly SwingDirectionalSignal[] {
  const n = bars.length;
  if (n === 0) {
    return [];
  }

  const ema10Series = computeCausalCloseEmaSeries(bars, 10);
  const ema20Series = computeCausalCloseEmaSeries(bars, 20);
  const ema30Series = computeCausalCloseEmaSeries(bars, 30);

  const signals: SwingDirectionalSignal[] = [];
  let prefixHasTimestampError = false;
  let prefixHasInvalidBar = false;

  for (let t = 0; t < n; t += 1) {
    const bar = bars[t];
    if (bar === undefined || !isValidDirectionalUtcSec(bar.timestampUtcSec)) {
      prefixHasTimestampError = true;
    } else if (t > 0) {
      const prev = bars[t - 1];
      if (prev === undefined || bar.timestampUtcSec <= prev.timestampUtcSec) {
        prefixHasTimestampError = true;
      }
    }

    if (bar === undefined) {
      prefixHasInvalidBar = true;
    } else if (bar.isMissingBar !== true) {
      if (!isValidOhlcBar(bar) || !Number.isFinite(bar.volume) || bar.volume < 0) {
        prefixHasInvalidBar = true;
      }
    }

    const ctx =
      config.externalContextByBar !== undefined
        ? config.externalContextByBar[t]
        : config.externalContext;

    signals.push(
      evaluateAtCausalIndex({
        bars,
        index: t,
        config,
        context: ctx,
        ema10Series,
        ema20Series,
        ema30Series,
        prefixHasTimestampError,
        prefixHasInvalidBar,
      }),
    );
  }

  return signals;
}

/**
 * Evalúa la señal direccional swing causal en el último cierre confirmado `bars[bars.length - 1]`.
 */
export function evaluateSwingDirectionalSignal(
  bars: readonly DirectionalBarInput[],
  config: SwingDirectionalConfig,
): SwingDirectionalSignal {
  if (bars.length === 0) {
    const costVal = config.externalContext.roundTripCostBps;
    const costValid = Number.isFinite(costVal) && costVal >= 0;
    const horizonValid = isDirectionalHorizon(config.horizonBars);
    return buildAbstainSignal({
      asOfUtcSec: Number.NaN,
      config,
      roundTripCostBps: costValid ? normalizeZero(costVal) : Number.NaN,
      volDailyEntry: Number.NaN,
      components: NAN_COMPONENTS,
      applicableComponentsCount: applicableCountForUniverse(config.universe),
      observedComponentsCount: 0,
      applicableCoverage: Number.NaN,
      reasonCodes:
        horizonValid && costValid ? ['INSUFFICIENT_BAR_HISTORY'] : ['INVALID_COST_CONFIG'],
    });
  }

  const series = evaluateSwingDirectionalSeries(bars, config);
  const last = series[series.length - 1];
  if (last === undefined) {
    return buildAbstainSignal({
      asOfUtcSec: Number.NaN,
      config,
      roundTripCostBps: Number.NaN,
      volDailyEntry: Number.NaN,
      components: NAN_COMPONENTS,
      applicableComponentsCount: applicableCountForUniverse(config.universe),
      observedComponentsCount: 0,
      applicableCoverage: Number.NaN,
      reasonCodes: ['INSUFFICIENT_BAR_HISTORY'],
    });
  }
  return last;
}

/**
 * Adaptador DTO JSON-safe (`NaN` / `±Infinity` -> `null`), preservando la gobernanza Nivel 3.
 */
export function toSwingDirectionalSignalDto(
  signal: SwingDirectionalSignal,
): SwingDirectionalSignalDto {
  return {
    asOfUtcSec: toDtoNullable(signal.asOfUtcSec),
    timestampUnit: signal.timestampUnit,
    symbol: signal.symbol,
    universe: signal.universe,
    horizonBars: signal.horizonBars,
    status: signal.status,
    side: signal.side,
    rawCompositeScore: toDtoNullable(signal.rawCompositeScore),
    probabilityUp: toDtoNullable(signal.probabilityUp),
    probabilityDown: toDtoNullable(signal.probabilityDown),
    expectedGrossEdgeBps: toDtoNullable(signal.expectedGrossEdgeBps),
    expectedNetEdgeBps: toDtoNullable(signal.expectedNetEdgeBps),
    confidence01: toDtoNullable(signal.confidence01),
    applicableComponentsCount: signal.applicableComponentsCount,
    observedComponentsCount: signal.observedComponentsCount,
    applicableCoverage: toDtoNullable(signal.applicableCoverage),
    manskiEdgeBoundsBps: [
      toDtoNullable(signal.manskiEdgeBoundsBps[0]),
      toDtoNullable(signal.manskiEdgeBoundsBps[1]),
    ],
    components: {
      trendMomentumZ: toDtoNullable(signal.components.trendMomentumZ),
      stretchReversionZ: toDtoNullable(signal.components.stretchReversionZ),
      relativeStrengthZ: toDtoNullable(signal.components.relativeStrengthZ),
      volumeParticipationZ: toDtoNullable(signal.components.volumeParticipationZ),
      bimonetaryBasisPenaltyZ: toDtoNullable(signal.components.bimonetaryBasisPenaltyZ),
    },
    roundTripCostBps: toDtoNullable(signal.roundTripCostBps),
    volDailyEntry: toDtoNullable(signal.volDailyEntry),
    reasonCodes: [...signal.reasonCodes],
    governance: SWING_DIRECTIONAL_GOVERNANCE,
  };
}
