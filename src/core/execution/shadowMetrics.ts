import type { CanonicalOrderState, Micros } from './brokerContract.js';

export const SHADOW_TICK_MICROS: Micros = 10_000n;
export const SHADOW_MICROS_PER_DOLLAR: Micros = 1_000_000n;

export const DEFAULT_SHADOW_THRESHOLDS: ShadowCalibrationThresholds = {
  maxFillRateErrorPp: 8.0,
  maxSlippageErrorTicks: 1.0,
  maxFeeErrorUsd: 0.15,
};

export type ShadowVenue = 'IBKR_PAPER' | 'IBKR_LIVE';
export type ShadowCalibrationStatus = 'CALIBRATED' | 'DRIFT_DETECTED' | 'INSUFFICIENT_DATA';
export type ShadowBreachedMetric = 'FILL_RATE' | 'SLIPPAGE_TICKS' | 'IBKR_FEES';

export interface ShadowCalibrationThresholds {
  readonly maxFillRateErrorPp: number;
  readonly maxSlippageErrorTicks: number;
  readonly maxFeeErrorUsd: number;
}

export interface ShadowComparisonSample {
  readonly comparisonId: string;
  readonly venue: ShadowVenue;
  readonly realState: CanonicalOrderState;
  readonly simState: CanonicalOrderState;
  readonly realFilledQty: number;
  readonly simFilledQty: number;
  readonly realAvgFillNetDebitMicros: Micros | null;
  readonly simAvgFillNetDebitMicros: Micros | null;
  readonly realTotalFeeMicros: Micros | null;
  readonly simTotalFeeMicros: Micros | null;
  readonly realTtfMs: number | null;
  readonly simTtfMs: number | null;
}

export interface ShadowCalibrationReport {
  readonly status: ShadowCalibrationStatus;
  readonly breachedMetrics: readonly ShadowBreachedMetric[];
  readonly ordersTotal: number;
  readonly realFilledCount: number;
  readonly simFilledCount: number;
  readonly pairedSlippageCount: number;
  readonly pairedFeeCount: number;
  readonly pairedTtfCount: number;
  readonly fillRateReal: number;
  readonly fillRateSim: number;
  readonly fillRateErrorPp: number;
  readonly sumSlippageDiffMicros: Micros;
  readonly meanSlippageErrorTicks: number;
  readonly sumAbsFeeErrorMicros: Micros;
  readonly meanAbsFeeErrorMicros: Micros | null;
  readonly meanAbsFeeErrorUsd: number;
  readonly medianTtfErrorMs: number;
  readonly thresholds: ShadowCalibrationThresholds;
}

function absBigInt(value: Micros): Micros {
  return value < 0n ? -value : value;
}

function roundHalfUpQuotient(numerator: Micros, denominator: Micros): Micros {
  if (denominator <= 0n) {
    throw new RangeError('INVALID_DENOMINATOR');
  }
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const q = (absNum * 2n + denominator) / (2n * denominator);
  return negative ? -q : q;
}

function resolveThresholds(
  custom?: Partial<ShadowCalibrationThresholds>,
): ShadowCalibrationThresholds {
  const maxFillRateErrorPp = custom?.maxFillRateErrorPp ?? DEFAULT_SHADOW_THRESHOLDS.maxFillRateErrorPp;
  const maxSlippageErrorTicks = custom?.maxSlippageErrorTicks ?? DEFAULT_SHADOW_THRESHOLDS.maxSlippageErrorTicks;
  const maxFeeErrorUsd = custom?.maxFeeErrorUsd ?? DEFAULT_SHADOW_THRESHOLDS.maxFeeErrorUsd;
  if (!Number.isFinite(maxFillRateErrorPp) || maxFillRateErrorPp < 0) {
    throw new RangeError('INVALID_FILL_RATE_THRESHOLD');
  }
  if (!Number.isFinite(maxSlippageErrorTicks) || maxSlippageErrorTicks < 0) {
    throw new RangeError('INVALID_SLIPPAGE_THRESHOLD');
  }
  if (!Number.isFinite(maxFeeErrorUsd) || maxFeeErrorUsd < 0) {
    throw new RangeError('INVALID_FEE_THRESHOLD');
  }
  return { maxFillRateErrorPp, maxSlippageErrorTicks, maxFeeErrorUsd };
}

function exceedsExactScaledThreshold(
  absNumerator: Micros,
  count: number,
  unitScale: number,
  threshold: number,
): boolean {
  const scaled = threshold * unitScale;
  const rounded = Math.round(scaled);
  if (Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) <= 1e-12) {
    return absNumerator > BigInt(count) * BigInt(rounded);
  }
  return Number(absNumerator) / (count * unitScale) > threshold;
}

function exceedsFillRateThreshold(absFillDiffCount: number, totalOrders: number, maxErrorPp: number): boolean {
  const scaled = maxErrorPp * 1_000_000;
  const rounded = Math.round(scaled);
  if (Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) <= 1e-9) {
    return BigInt(absFillDiffCount) * 100_000_000n > BigInt(totalOrders) * BigInt(rounded);
  }
  return (absFillDiffCount * 100) / totalOrders > maxErrorPp;
}

/**
 * Pure empirical shadow-calibration evaluator comparing real IBKR fills against
 * passive LocalSimBroker fills captured on identical OPRA ticks.
 *
 * Sign convention: `NetDebitMicros` (`> 0n` debit paid, `< 0n` credit received).
 * Slippage error per paired fill: `(simAvgFillNetDebitMicros - realAvgFillNetDebitMicros) / 10_000n` ticks.
 * All sums accumulate in `bigint` before single floating division to avoid drift.
 * Missing/empty metrics are returned as explicit `NaN` (never hidden with fallback zeroes).
 */
export function computeShadowCalibrationReport(
  samples: readonly ShadowComparisonSample[],
  options?: {
    readonly venueFilter?: ShadowVenue | 'ALL';
    readonly thresholds?: Partial<ShadowCalibrationThresholds>;
  },
): ShadowCalibrationReport {
  const thresholds = resolveThresholds(options?.thresholds);
  const venueFilter = options?.venueFilter ?? 'ALL';

  const filtered = venueFilter === 'ALL'
    ? samples
    : samples.filter(sample => sample.venue === venueFilter);

  const ordersTotal = filtered.length;
  let realFilledCount = 0;
  let simFilledCount = 0;
  let pairedSlippageCount = 0;
  let pairedFeeCount = 0;
  let sumSlippageDiffMicros: Micros = 0n;
  let sumAbsFeeErrorMicros: Micros = 0n;
  const ttfDiffs: number[] = [];

  for (const sample of filtered) {
    if (!Number.isSafeInteger(sample.realFilledQty) || sample.realFilledQty < 0) {
      throw new RangeError(`INVALID_REAL_FILLED_QTY:${sample.comparisonId}`);
    }
    if (!Number.isSafeInteger(sample.simFilledQty) || sample.simFilledQty < 0) {
      throw new RangeError(`INVALID_SIM_FILLED_QTY:${sample.comparisonId}`);
    }

    const realFilled = sample.realFilledQty > 0;
    const simFilled = sample.simFilledQty > 0;
    if (realFilled) realFilledCount += 1;
    if (simFilled) simFilledCount += 1;

    if (
      realFilled &&
      simFilled &&
      sample.realAvgFillNetDebitMicros !== null &&
      sample.simAvgFillNetDebitMicros !== null
    ) {
      sumSlippageDiffMicros += sample.simAvgFillNetDebitMicros - sample.realAvgFillNetDebitMicros;
      pairedSlippageCount += 1;
    }

    if (
      realFilled &&
      simFilled &&
      sample.realTotalFeeMicros !== null &&
      sample.simTotalFeeMicros !== null
    ) {
      sumAbsFeeErrorMicros += absBigInt(sample.simTotalFeeMicros - sample.realTotalFeeMicros);
      pairedFeeCount += 1;
    }

    if (
      realFilled &&
      simFilled &&
      sample.realTtfMs !== null &&
      sample.simTtfMs !== null &&
      Number.isFinite(sample.realTtfMs) &&
      Number.isFinite(sample.simTtfMs) &&
      sample.realTtfMs >= 0 &&
      sample.simTtfMs >= 0
    ) {
      ttfDiffs.push(sample.simTtfMs - sample.realTtfMs);
    }
  }

  const fillRateReal = ordersTotal === 0 ? Number.NaN : realFilledCount / ordersTotal;
  const fillRateSim = ordersTotal === 0 ? Number.NaN : simFilledCount / ordersTotal;
  const absFillDiffCount = Math.abs(simFilledCount - realFilledCount);
  const fillRateErrorPp = ordersTotal === 0 ? Number.NaN : (absFillDiffCount * 100) / ordersTotal;

  const meanSlippageErrorTicks =
    pairedSlippageCount === 0
      ? Number.NaN
      : Number(sumSlippageDiffMicros) / (pairedSlippageCount * Number(SHADOW_TICK_MICROS));

  const meanAbsFeeErrorMicros =
    pairedFeeCount === 0
      ? null
      : roundHalfUpQuotient(sumAbsFeeErrorMicros, BigInt(pairedFeeCount));

  const meanAbsFeeErrorUsd =
    pairedFeeCount === 0
      ? Number.NaN
      : Number(sumAbsFeeErrorMicros) / (pairedFeeCount * Number(SHADOW_MICROS_PER_DOLLAR));

  const pairedTtfCount = ttfDiffs.length;
  let medianTtfErrorMs = Number.NaN;
  if (pairedTtfCount > 0) {
    ttfDiffs.sort((a, b) => a - b);
    const mid = Math.floor(pairedTtfCount / 2);
    if (pairedTtfCount % 2 === 1) {
      const center = ttfDiffs[mid];
      medianTtfErrorMs = center === undefined ? Number.NaN : center;
    } else {
      const lo = ttfDiffs[mid - 1];
      const hi = ttfDiffs[mid];
      medianTtfErrorMs = lo === undefined || hi === undefined ? Number.NaN : (lo + hi) / 2;
    }
  }

  const breachedMetrics: ShadowBreachedMetric[] = [];
  if (ordersTotal > 0 && exceedsFillRateThreshold(absFillDiffCount, ordersTotal, thresholds.maxFillRateErrorPp)) {
    breachedMetrics.push('FILL_RATE');
  }
  if (
    pairedSlippageCount > 0 &&
    exceedsExactScaledThreshold(
      absBigInt(sumSlippageDiffMicros),
      pairedSlippageCount,
      Number(SHADOW_TICK_MICROS),
      thresholds.maxSlippageErrorTicks,
    )
  ) {
    breachedMetrics.push('SLIPPAGE_TICKS');
  }
  if (
    pairedFeeCount > 0 &&
    exceedsExactScaledThreshold(
      sumAbsFeeErrorMicros,
      pairedFeeCount,
      Number(SHADOW_MICROS_PER_DOLLAR),
      thresholds.maxFeeErrorUsd,
    )
  ) {
    breachedMetrics.push('IBKR_FEES');
  }

  let status: ShadowCalibrationStatus;
  if (breachedMetrics.length > 0) {
    status = 'DRIFT_DETECTED';
  } else if (ordersTotal === 0 || pairedSlippageCount === 0 || pairedFeeCount === 0) {
    status = 'INSUFFICIENT_DATA';
  } else {
    status = 'CALIBRATED';
  }

  return {
    status,
    breachedMetrics,
    ordersTotal,
    realFilledCount,
    simFilledCount,
    pairedSlippageCount,
    pairedFeeCount,
    pairedTtfCount,
    fillRateReal,
    fillRateSim,
    fillRateErrorPp,
    sumSlippageDiffMicros,
    meanSlippageErrorTicks,
    sumAbsFeeErrorMicros,
    meanAbsFeeErrorMicros,
    meanAbsFeeErrorUsd,
    medianTtfErrorMs,
    thresholds,
  };
}
