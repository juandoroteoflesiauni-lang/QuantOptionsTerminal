/**
 * Pieza F3-4 — Conos Causales de Volatilidad (`CONTEXT_ONLY`) y Alineación VRP (`EXPERIMENT_ONLY`).
 *
 * Incluye:
 *  - Conos empíricos causales (`computeCausalVolatilityCones` / `computeCausalVolatilityConesSeries`)
 *    sobre horizontes `H in {2, 5, 10, 15, 21, 60}`, cuantiles exactos Type-7 (`p10..p90`),
 *    rango percentil empírico `count(v <= currentVolAnn) / N` y régimen determinista.
 *  - Alineación de Prima de Riesgo de Varianza (`evaluateVrpAlignment`) con control explícito
 *    de descalce de tenor (`> 5` ruedas -> `DEGRADED` + `VRP_TENOR_MISMATCH_WARNING`) y bloqueo
 *    honesto en `BYMA_LITE` (`NOT_SUPPORTED` / `BYMA_LITE_NO_IV_SURFACE`).
 */

import {
  computeDailyOhlcVarianceSeries,
  evaluateCausalWindowTimeScaledVolatility,
  normalizeZero,
} from './estimators.js';
import {
  CONE_HORIZONS,
  isConeHorizon,
  isValidVolatilityUtcSec,
  TRADING_DAYS_PER_YEAR,
  VOLATILITY_CONTEXT_GOVERNANCE,
  VOLATILITY_EXPERIMENTAL_GOVERNANCE,
  type CausalVolatilityConeHorizon,
  type CausalVolatilityConesOptions,
  type CausalVolatilityConesSnapshot,
  type ConeHorizon,
  type ConeHorizonStatus,
  type DailyOhlcVariancePoint,
  type VolatilityBarInput,
  type VolatilityRegime,
  type VrpAlignmentInput,
  type VrpAlignmentResult,
  type VrpReasonCode,
} from './types.js';

export const DEFAULT_CONE_LOOKBACK_OBS = 252;
export const DEFAULT_MIN_CONE_OBS = 60;
export const DEFAULT_VRP_MAX_TENOR_MISMATCH_DAYS = 5;

const SQRT_TRADING_DAYS = Math.sqrt(TRADING_DAYS_PER_YEAR);

/**
 * Interpolación lineal exacta de cuantiles **Type-7** (Hyndman & Fan 1996 / NumPy / R default)
 * sobre un arreglo ya ordenado de forma ascendente.
 */
export function computeType7QuantileSorted(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0 || !Number.isFinite(p) || p < 0 || p > 1) {
    return Number.NaN;
  }
  const idx = p * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const vLo = sorted[lo];
  const vHi = sorted[hi];
  if (vLo === undefined || vHi === undefined) {
    return Number.NaN;
  }
  return normalizeZero(vLo + (idx - lo) * (vHi - vLo));
}

/**
 * Clasificación determinista de régimen de volatilidad realizada a partir de `percentileRank01`.
 */
export function classifyVolatilityRegime(percentileRank01: number): VolatilityRegime {
  if (!Number.isFinite(percentileRank01)) {
    return 'UNKNOWN';
  }
  if (percentileRank01 < 0.25) {
    return 'LOW_VOL';
  }
  if (percentileRank01 < 0.75) {
    return 'NORMAL';
  }
  if (percentileRank01 < 0.90) {
    return 'ELEVATED';
  }
  return 'STRESS';
}

function buildNanConeHorizon(
  horizonBars: ConeHorizon,
  status: ConeHorizonStatus,
  sampleCount = 0,
  currentVolAnn = Number.NaN,
): CausalVolatilityConeHorizon {
  return {
    horizonBars,
    sampleCount,
    currentVolAnn,
    p10VolAnn: Number.NaN,
    p25VolAnn: Number.NaN,
    p50VolAnn: Number.NaN,
    p75VolAnn: Number.NaN,
    p90VolAnn: Number.NaN,
    percentileRank01: Number.NaN,
    regime: 'UNKNOWN',
    status,
  };
}

function computeBackwardHorizonVolSeries(
  bars: readonly VolatilityBarInput[],
  daily: readonly DailyOhlcVariancePoint[],
  horizon: ConeHorizon,
  useBymaTimeScaled: boolean,
): readonly number[] {
  const n = bars.length;
  const out = new Array<number>(n).fill(Number.NaN);

  for (let s = horizon; s < n; s += 1) {
    if (useBymaTimeScaled) {
      const tsRes = evaluateCausalWindowTimeScaledVolatility(bars, s - horizon, s);
      if (Number.isFinite(tsRes.sigmaTimeScaledAnnual)) {
        out[s] = normalizeZero(tsRes.sigmaTimeScaledAnnual);
      }
      continue;
    }

    let sumCc = 0;
    let validWindow = true;
    for (let k = s - horizon + 1; k <= s; k += 1) {
      const cc = daily[k]?.ccSquaredReturn ?? Number.NaN;
      const vol = bars[k]?.volume ?? Number.NaN;
      if (!Number.isFinite(cc) || cc < 0 || vol === 0) {
        validWindow = false;
        break;
      }
      sumCc += cc;
    }
    if (validWindow) {
      const meanCc = sumCc / horizon;
      out[s] = meanCc >= 0 ? normalizeZero(Math.sqrt(meanCc) * SQRT_TRADING_DAYS) : Number.NaN;
    }
  }

  return out;
}

/**
 * Evalúa la serie causal completa de conos de volatilidad (`0 .. bars.length - 1`).
 */
export function computeCausalVolatilityConesSeries(
  bars: readonly VolatilityBarInput[],
  options: CausalVolatilityConesOptions = {},
): readonly CausalVolatilityConesSnapshot[] {
  const n = bars.length;
  if (n === 0) {
    return [];
  }

  const universe = options.universe ?? 'US_FULL';
  const horizons = options.horizons ?? CONE_HORIZONS;
  const lookbackObs = options.lookbackObs ?? DEFAULT_CONE_LOOKBACK_OBS;
  const minConeObs = options.minConeObs ?? DEFAULT_MIN_CONE_OBS;
  const bymaGate = options.bymaLiteGateStatus ?? null;
  const validConfig =
    Number.isInteger(lookbackObs) &&
    lookbackObs >= 1 &&
    Number.isInteger(minConeObs) &&
    minConeObs >= 1 &&
    horizons.every((h) => isConeHorizon(h));

  // Monotonía e integridad causal de timestamps en el prefijo `0..t`
  const prefixBroken = new Array<boolean>(n).fill(false);
  let broken = false;
  let lastTs = -Infinity;
  for (let t = 0; t < n; t += 1) {
    const rawTs = bars[t]?.timestampUtcSec ?? Number.NaN;
    if (!isValidVolatilityUtcSec(rawTs) || rawTs <= lastTs) {
      broken = true;
    } else {
      lastTs = rawTs;
    }
    prefixBroken[t] = broken;
  }

  const daily = computeDailyOhlcVarianceSeries(bars);
  const useBymaTimeScaled = universe === 'BYMA_LITE';
  const sigmaByHorizon = new Map<ConeHorizon, readonly number[]>();
  const validSoFarByHorizon = new Map<ConeHorizon, number[]>();

  if (validConfig && bymaGate !== 'ABSTAIN') {
    for (const h of horizons) {
      sigmaByHorizon.set(h, computeBackwardHorizonVolSeries(bars, daily, h, useBymaTimeScaled));
      validSoFarByHorizon.set(h, []);
    }
  }

  const snapshots: CausalVolatilityConesSnapshot[] = [];

  for (let t = 0; t < n; t += 1) {
    const rawTs = bars[t]?.timestampUtcSec ?? Number.NaN;
    const asOfOut = isValidVolatilityUtcSec(rawTs) && prefixBroken[t] !== true ? rawTs : Number.NaN;

    if (!validConfig || prefixBroken[t] === true || bymaGate === 'ABSTAIN') {
      snapshots.push({
        asOfUtcSec: asOfOut,
        timestampUnit: 'UTC_SECONDS',
        universe,
        lookbackObs,
        minConeObs,
        horizons: horizons.map((h) => buildNanConeHorizon(h, 'ABSTAIN')),
        governance: VOLATILITY_CONTEXT_GOVERNANCE,
      });
      continue;
    }

    const horizonItems: CausalVolatilityConeHorizon[] = [];

    for (const h of horizons) {
      const sigSeries = sigmaByHorizon.get(h);
      const validList = validSoFarByHorizon.get(h);
      const currentVolAnn = sigSeries?.[t] ?? Number.NaN;

      if (validList !== undefined && Number.isFinite(currentVolAnn)) {
        validList.push(currentVolAnn);
      }

      const windowVals =
        validList === undefined
          ? []
          : validList.length > lookbackObs
            ? validList.slice(validList.length - lookbackObs)
            : validList.slice();

      const sampleCount = windowVals.length;
      if (sampleCount < minConeObs) {
        horizonItems.push(
          buildNanConeHorizon(h, 'INSUFFICIENT_HISTORY', sampleCount, currentVolAnn),
        );
        continue;
      }

      const sorted = [...windowVals].sort((a, b) => a - b);
      const p10VolAnn = computeType7QuantileSorted(sorted, 0.1);
      const p25VolAnn = computeType7QuantileSorted(sorted, 0.25);
      const p50VolAnn = computeType7QuantileSorted(sorted, 0.5);
      const p75VolAnn = computeType7QuantileSorted(sorted, 0.75);
      const p90VolAnn = computeType7QuantileSorted(sorted, 0.9);

      if (!Number.isFinite(currentVolAnn)) {
        horizonItems.push({
          horizonBars: h,
          sampleCount,
          currentVolAnn: Number.NaN,
          p10VolAnn,
          p25VolAnn,
          p50VolAnn,
          p75VolAnn,
          p90VolAnn,
          percentileRank01: Number.NaN,
          regime: 'UNKNOWN',
          status: 'DEGRADED',
        });
        continue;
      }

      let countLe = 0;
      for (const v of windowVals) {
        if (v <= currentVolAnn) {
          countLe += 1;
        }
      }
      const percentileRank01 = normalizeZero(countLe / sampleCount);
      const regime = classifyVolatilityRegime(percentileRank01);
      const status: ConeHorizonStatus =
        universe === 'BYMA_LITE' && bymaGate === 'DEGRADED' ? 'DEGRADED' : 'VALID';

      horizonItems.push({
        horizonBars: h,
        sampleCount,
        currentVolAnn,
        p10VolAnn,
        p25VolAnn,
        p50VolAnn,
        p75VolAnn,
        p90VolAnn,
        percentileRank01,
        regime,
        status,
      });
    }

    snapshots.push({
      asOfUtcSec: asOfOut,
      timestampUnit: 'UTC_SECONDS',
      universe,
      lookbackObs,
      minConeObs,
      horizons: horizonItems,
      governance: VOLATILITY_CONTEXT_GOVERNANCE,
    });
  }

  return snapshots;
}

/**
 * Calcula el snapshot causal de conos de volatilidad en `options.asOfIndex ?? bars.length - 1`.
 */
export function computeCausalVolatilityCones(
  bars: readonly VolatilityBarInput[],
  options: CausalVolatilityConesOptions = {},
): CausalVolatilityConesSnapshot {
  const universe = options.universe ?? 'US_FULL';
  const horizons = options.horizons ?? CONE_HORIZONS;
  const lookbackObs = options.lookbackObs ?? DEFAULT_CONE_LOOKBACK_OBS;
  const minConeObs = options.minConeObs ?? DEFAULT_MIN_CONE_OBS;

  const targetIdx = options.asOfIndex ?? bars.length - 1;
  if (bars.length === 0 || !Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= bars.length) {
    return {
      asOfUtcSec: Number.NaN,
      timestampUnit: 'UTC_SECONDS',
      universe,
      lookbackObs,
      minConeObs,
      horizons: horizons.map((h) => buildNanConeHorizon(h, 'INSUFFICIENT_HISTORY')),
      governance: VOLATILITY_CONTEXT_GOVERNANCE,
    };
  }

  const prefixBars = targetIdx === bars.length - 1 ? bars : bars.slice(0, targetIdx + 1);
  const series = computeCausalVolatilityConesSeries(prefixBars, {
    universe,
    horizons,
    lookbackObs,
    minConeObs,
    bymaLiteGateStatus: options.bymaLiteGateStatus ?? null,
  });
  const snap = series[series.length - 1];
  if (snap === undefined) {
    return {
      asOfUtcSec: Number.NaN,
      timestampUnit: 'UTC_SECONDS',
      universe,
      lookbackObs,
      minConeObs,
      horizons: horizons.map((h) => buildNanConeHorizon(h, 'INSUFFICIENT_HISTORY')),
      governance: VOLATILITY_CONTEXT_GOVERNANCE,
    };
  }
  return snap;
}

function sanitizeStrictlyPositiveInput(val: number | null | undefined): number {
  if (val === null || val === undefined || !Number.isFinite(val) || val <= 0) {
    return Number.NaN;
  }
  return normalizeZero(val);
}

/**
 * Evalúa la alineación entre volatilidad implícita anualizada (`impliedVolAnn`) y pronóstico
 * causal de volatilidad realizada (`forecastVolAnn`), controlando el descalce de tenor.
 */
export function evaluateVrpAlignment(input: VrpAlignmentInput): VrpAlignmentResult {
  const tsValid = isValidVolatilityUtcSec(input.asOfUtcSec);
  const asOfUtcSec = tsValid ? input.asOfUtcSec : Number.NaN;
  const iv = sanitizeStrictlyPositiveInput(input.impliedVolAnn);
  const tenor = sanitizeStrictlyPositiveInput(input.impliedTenorTradingDays);
  const fv = sanitizeStrictlyPositiveInput(input.forecastVolAnn);
  const validHorizon = isConeHorizon(input.horizonBars);

  if (!tsValid) {
    return {
      asOfUtcSec: Number.NaN,
      timestampUnit: 'UTC_SECONDS',
      universe: input.universe,
      horizonBars: input.horizonBars,
      status: 'ABSTAIN',
      impliedVolAnn: iv,
      impliedTenorTradingDays: tenor,
      forecastVolAnn: fv,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      tenorMismatchTradingDays: Number.NaN,
      reasonCodes: ['INVALID_TIMESTAMP_UTC_SEC'],
      governance: VOLATILITY_EXPERIMENTAL_GOVERNANCE,
    };
  }

  if (!validHorizon) {
    return {
      asOfUtcSec,
      timestampUnit: 'UTC_SECONDS',
      universe: input.universe,
      horizonBars: input.horizonBars,
      status: 'ABSTAIN',
      impliedVolAnn: iv,
      impliedTenorTradingDays: tenor,
      forecastVolAnn: fv,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      tenorMismatchTradingDays: Number.NaN,
      reasonCodes: ['INVALID_HORIZON_BARS'],
      governance: VOLATILITY_EXPERIMENTAL_GOVERNANCE,
    };
  }

  if (input.universe === 'BYMA_LITE') {
    return {
      asOfUtcSec,
      timestampUnit: 'UTC_SECONDS',
      universe: input.universe,
      horizonBars: input.horizonBars,
      status: 'NOT_SUPPORTED',
      impliedVolAnn: iv,
      impliedTenorTradingDays: tenor,
      forecastVolAnn: fv,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      tenorMismatchTradingDays: Number.NaN,
      reasonCodes: ['BYMA_LITE_NO_IV_SURFACE'],
      governance: VOLATILITY_EXPERIMENTAL_GOVERNANCE,
    };
  }

  const missingReasons: VrpReasonCode[] = [];
  if (!Number.isFinite(iv)) {
    missingReasons.push('MISSING_IMPLIED_VOL');
  }
  if (!Number.isFinite(fv)) {
    missingReasons.push('MISSING_FORECAST_VOL');
  }
  if (!Number.isFinite(tenor)) {
    missingReasons.push('INVALID_IMPLIED_TENOR');
  }

  if (missingReasons.length > 0) {
    return {
      asOfUtcSec,
      timestampUnit: 'UTC_SECONDS',
      universe: input.universe,
      horizonBars: input.horizonBars,
      status: 'ABSTAIN',
      impliedVolAnn: iv,
      impliedTenorTradingDays: tenor,
      forecastVolAnn: fv,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      tenorMismatchTradingDays: Number.NaN,
      reasonCodes: missingReasons,
      governance: VOLATILITY_EXPERIMENTAL_GOVERNANCE,
    };
  }

  const vrpVolSpread = normalizeZero(iv - fv);
  const vrpVarianceSpread = normalizeZero(iv * iv - fv * fv);
  const vrpRatio = normalizeZero(iv / fv);
  const tenorMismatchTradingDays = normalizeZero(Math.abs(tenor - input.horizonBars));
  const isDegraded = tenorMismatchTradingDays > DEFAULT_VRP_MAX_TENOR_MISMATCH_DAYS;

  return {
    asOfUtcSec,
    timestampUnit: 'UTC_SECONDS',
    universe: input.universe,
    horizonBars: input.horizonBars,
    status: isDegraded ? 'DEGRADED' : 'VALID',
    impliedVolAnn: iv,
    impliedTenorTradingDays: tenor,
    forecastVolAnn: fv,
    vrpVolSpread,
    vrpVarianceSpread,
    vrpRatio,
    tenorMismatchTradingDays,
    reasonCodes: isDegraded ? ['VRP_TENOR_MISMATCH_WARNING'] : ['OK'],
    governance: VOLATILITY_EXPERIMENTAL_GOVERNANCE,
  };
}
