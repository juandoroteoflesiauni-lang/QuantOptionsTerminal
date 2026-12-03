/**
 * Pieza F3-4 — Pronosticador Causal Log-HAR-RV con Solución Determinista Ridge 4x4 (DR-1 Core).
 *
 * Invariantes estrictos (Corsi 2009 + anti-fuga DR-7):
 *  - Proxy diario base: `v_i = gkWithOvernightVar` en `US_FULL` / `US_INDEX` / `ADR_DUAL`.
 *  - Regresores HAR en log-varianza (`eps = 1e-10`):
 *      * `x_d(s) = ln(v_s + eps)` (1 sesión)
 *      * `x_w(s) = ln(mean(v_{s-4..s}) + eps)` (5 sesiones)
 *      * `x_m(s) = ln(mean(v_{s-21..s}) + eps)` (22 sesiones)
 *  - Target resuelto: `y_H(s) = ln(mean(ccSquaredReturn_{s+1..s+H}) + eps)`.
 *  - Ventana de ajuste 100 % causal en `t`: exclusivamente pares con `s <= t - H`
 *    (jamás toca índices `> t`).
 *  - Ecuaciones normales Ridge `(X^T X + diag(0, lambda, lambda, lambda)) beta = X^T y`
 *    resueltas por eliminación Gaussiana 4x4 con pivoteo parcial en TypeScript puro.
 *  - Corrección log-normal de Jensen: `max(eps, exp(yHat_t + 0.5 * sigma2_resid) - eps)`.
 *  - Gobernanza Nivel 3 inmutable: `EXPERIMENT_ONLY`, `executionAuthorized: false`, `UNVALIDATED_CORE`.
 */

import {
  computeDailyOhlcVarianceSeries,
  evaluateCausalWindowTimeScaledVolatility,
  normalizeZero,
} from './estimators.js';
import {
  isHarForecastHorizon,
  isValidVolatilityUtcSec,
  TRADING_DAYS_PER_YEAR,
  VOLATILITY_EXPERIMENTAL_GOVERNANCE,
  type DailyOhlcVariancePoint,
  type HarEstimatorMode,
  type HarForecastConfig,
  type HarForecastResult,
  type HarReasonCode,
  type VolatilityBarInput,
} from './types.js';

export const DEFAULT_HAR_TRAIN_WINDOW = 252;
export const DEFAULT_HAR_MIN_FIT_OBSERVATIONS = 60;
export const DEFAULT_HAR_RIDGE_LAMBDA = 1e-4;
export const DEFAULT_HAR_LOG_EPS = 1e-10;
export const DEFAULT_HAR_RW_WINDOW = 20;
export const DEFAULT_BYMA_LITE_HAR_MAX_SESSIONS = 60;

const HAR_WEEKLY_WINDOW = 5;
const HAR_MONTHLY_WINDOW = 22;
const HAR_PARAM_COUNT = 4;
const SINGULAR_PIVOT_TOL = 1e-15;

interface HarResolvedPair {
  readonly xd: number;
  readonly xw: number;
  readonly xm: number;
  readonly y: number;
}

interface RidgeFitSolution {
  readonly intercept: number;
  readonly betaDaily: number;
  readonly betaWeekly: number;
  readonly betaMonthly: number;
  readonly residualVariance: number;
}

function dedupeHarReasons(codes: readonly HarReasonCode[]): readonly HarReasonCode[] {
  const out: HarReasonCode[] = [];
  for (const code of codes) {
    if (!out.includes(code)) {
      out.push(code);
    }
  }
  return out;
}

function buildAbstainHarResult(params: {
  readonly asOfUtcSec: number;
  readonly config: HarForecastConfig;
  readonly estimatorMode: HarEstimatorMode;
  readonly fitSampleSize: number;
  readonly rwBaselineDailyVariance: number;
  readonly rwBaselineVolAnn: number;
  readonly reasonCodes: readonly HarReasonCode[];
}): HarForecastResult {
  return {
    asOfUtcSec: params.asOfUtcSec,
    timestampUnit: 'UTC_SECONDS',
    universe: params.config.universe,
    horizonBars: params.config.horizonBars,
    status: 'ABSTAIN',
    estimatorMode: params.estimatorMode,
    fitSampleSize: params.fitSampleSize,
    intercept: Number.NaN,
    betaDaily: Number.NaN,
    betaWeekly: Number.NaN,
    betaMonthly: Number.NaN,
    residualVariance: Number.NaN,
    forecastDailyVariance: Number.NaN,
    forecastVolAnn: Number.NaN,
    rwBaselineDailyVariance: params.rwBaselineDailyVariance,
    rwBaselineVolAnn: params.rwBaselineVolAnn,
    reasonCodes: dedupeHarReasons(params.reasonCodes),
    governance: VOLATILITY_EXPERIMENTAL_GOVERNANCE,
  };
}

/**
 * Resuelve un sistema lineal `4x4` mediante eliminación Gaussiana con pivoteo parcial.
 * Devuelve `null` si algún pivote cae por debajo de `SINGULAR_PIVOT_TOL`.
 */
export function solveLinearSystem4x4(
  matrixA: readonly (readonly number[])[],
  rhsB: readonly number[],
): readonly [number, number, number, number] | null {
  const aug: number[][] = [
    [
      matrixA[0]?.[0] ?? Number.NaN,
      matrixA[0]?.[1] ?? Number.NaN,
      matrixA[0]?.[2] ?? Number.NaN,
      matrixA[0]?.[3] ?? Number.NaN,
      rhsB[0] ?? Number.NaN,
    ],
    [
      matrixA[1]?.[0] ?? Number.NaN,
      matrixA[1]?.[1] ?? Number.NaN,
      matrixA[1]?.[2] ?? Number.NaN,
      matrixA[1]?.[3] ?? Number.NaN,
      rhsB[1] ?? Number.NaN,
    ],
    [
      matrixA[2]?.[0] ?? Number.NaN,
      matrixA[2]?.[1] ?? Number.NaN,
      matrixA[2]?.[2] ?? Number.NaN,
      matrixA[2]?.[3] ?? Number.NaN,
      rhsB[2] ?? Number.NaN,
    ],
    [
      matrixA[3]?.[0] ?? Number.NaN,
      matrixA[3]?.[1] ?? Number.NaN,
      matrixA[3]?.[2] ?? Number.NaN,
      matrixA[3]?.[3] ?? Number.NaN,
      rhsB[3] ?? Number.NaN,
    ],
  ];

  for (const row of aug) {
    for (const val of row) {
      if (!Number.isFinite(val)) {
        return null;
      }
    }
  }

  for (let col = 0; col < HAR_PARAM_COUNT; col += 1) {
    let pivotRow = col;
    let maxAbs = Math.abs(aug[col]?.[col] ?? 0);
    for (let r = col + 1; r < HAR_PARAM_COUNT; r += 1) {
      const candidateAbs = Math.abs(aug[r]?.[col] ?? 0);
      if (candidateAbs > maxAbs) {
        maxAbs = candidateAbs;
        pivotRow = r;
      }
    }

    if (!Number.isFinite(maxAbs) || maxAbs <= SINGULAR_PIVOT_TOL) {
      return null;
    }

    if (pivotRow !== col) {
      const rowCol = aug[col];
      const rowPiv = aug[pivotRow];
      if (rowCol === undefined || rowPiv === undefined) {
        return null;
      }
      aug[col] = rowPiv;
      aug[pivotRow] = rowCol;
    }

    const pivotVec = aug[col];
    const pivotDiag = pivotVec?.[col] ?? Number.NaN;
    if (pivotVec === undefined || !Number.isFinite(pivotDiag)) {
      return null;
    }

    for (let r = col + 1; r < HAR_PARAM_COUNT; r += 1) {
      const targetVec = aug[r];
      if (targetVec === undefined) {
        return null;
      }
      const factor = (targetVec[col] ?? 0) / pivotDiag;
      targetVec[col] = 0;
      for (let c = col + 1; c <= HAR_PARAM_COUNT; c += 1) {
        targetVec[c] = (targetVec[c] ?? 0) - factor * (pivotVec[c] ?? 0);
      }
    }
  }

  const sol = [0, 0, 0, 0];
  for (let r = HAR_PARAM_COUNT - 1; r >= 0; r -= 1) {
    const rowVec = aug[r];
    if (rowVec === undefined) {
      return null;
    }
    let rhs = rowVec[HAR_PARAM_COUNT] ?? 0;
    for (let c = r + 1; c < HAR_PARAM_COUNT; c += 1) {
      rhs -= (rowVec[c] ?? 0) * (sol[c] ?? 0);
    }
    const diag = rowVec[r] ?? Number.NaN;
    if (!Number.isFinite(diag) || Math.abs(diag) <= SINGULAR_PIVOT_TOL) {
      return null;
    }
    const val = rhs / diag;
    if (!Number.isFinite(val)) {
      return null;
    }
    sol[r] = normalizeZero(val);
  }

  return [sol[0] ?? Number.NaN, sol[1] ?? Number.NaN, sol[2] ?? Number.NaN, sol[3] ?? Number.NaN];
}

function fitHarRidgeModel(
  pairs: readonly HarResolvedPair[],
  ridgeLambda: number,
): RidgeFitSolution | null {
  const n = pairs.length;
  if (n <= HAR_PARAM_COUNT) {
    return null;
  }

  const xtx: [number[], number[], number[], number[]] = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  const xty = [0, 0, 0, 0];

  for (const p of pairs) {
    const row: readonly [number, number, number, number] = [1, p.xd, p.xw, p.xm];
    for (let j = 0; j < HAR_PARAM_COUNT; j += 1) {
      const rj = row[j] ?? 0;
      xty[j] = (xty[j] ?? 0) + rj * p.y;
      const xtxRow = xtx[j];
      if (xtxRow !== undefined) {
        for (let k = 0; k < HAR_PARAM_COUNT; k += 1) {
          xtxRow[k] = (xtxRow[k] ?? 0) + rj * (row[k] ?? 0);
        }
      }
    }
  }

  // Penalización Ridge sobre pendientes únicamente (intercepto libre: diag(0, lambda, lambda, lambda))
  xtx[1][1] = (xtx[1][1] ?? 0) + ridgeLambda;
  xtx[2][2] = (xtx[2][2] ?? 0) + ridgeLambda;
  xtx[3][3] = (xtx[3][3] ?? 0) + ridgeLambda;

  const betas = solveLinearSystem4x4(xtx, xty);
  if (betas === null) {
    return null;
  }

  const [b0, bd, bw, bm] = betas;
  let rss = 0;
  for (const p of pairs) {
    const yHat = b0 + bd * p.xd + bw * p.xw + bm * p.xm;
    const err = p.y - yHat;
    rss += err * err;
  }

  const sigma2Resid = rss / (n - HAR_PARAM_COUNT);
  if (!Number.isFinite(sigma2Resid) || sigma2Resid < 0) {
    return null;
  }

  return {
    intercept: normalizeZero(b0),
    betaDaily: normalizeZero(bd),
    betaWeekly: normalizeZero(bw),
    betaMonthly: normalizeZero(bm),
    residualVariance: normalizeZero(sigma2Resid),
  };
}

function computeHarRegressorsSeries(
  daily: readonly DailyOhlcVariancePoint[],
  eps: number,
): {
  readonly xd: readonly number[];
  readonly xw: readonly number[];
  readonly xm: readonly number[];
} {
  const n = daily.length;
  const xd = new Array<number>(n).fill(Number.NaN);
  const xw = new Array<number>(n).fill(Number.NaN);
  const xm = new Array<number>(n).fill(Number.NaN);

  for (let s = 0; s < n; s += 1) {
    const vDaily = daily[s]?.gkWithOvernightVar ?? Number.NaN;
    if (Number.isFinite(vDaily) && vDaily >= 0) {
      xd[s] = normalizeZero(Math.log(vDaily + eps));
    }

    if (s >= HAR_WEEKLY_WINDOW - 1) {
      let sumW = 0;
      let validW = true;
      for (let k = s - HAR_WEEKLY_WINDOW + 1; k <= s; k += 1) {
        const vk = daily[k]?.gkWithOvernightVar ?? Number.NaN;
        if (!Number.isFinite(vk) || vk < 0) {
          validW = false;
          break;
        }
        sumW += vk;
      }
      if (validW) {
        xw[s] = normalizeZero(Math.log(sumW / HAR_WEEKLY_WINDOW + eps));
      }
    }

    if (s >= HAR_MONTHLY_WINDOW - 1) {
      let sumM = 0;
      let validM = true;
      for (let k = s - HAR_MONTHLY_WINDOW + 1; k <= s; k += 1) {
        const vk = daily[k]?.gkWithOvernightVar ?? Number.NaN;
        if (!Number.isFinite(vk) || vk < 0) {
          validM = false;
          break;
        }
        sumM += vk;
      }
      if (validM) {
        xm[s] = normalizeZero(Math.log(sumM / HAR_MONTHLY_WINDOW + eps));
      }
    }
  }

  return { xd, xw, xm };
}

function computeRwBaselineAtIndex(
  daily: readonly DailyOhlcVariancePoint[],
  t: number,
  rwWindow: number,
): { readonly rwDailyVar: number; readonly rwVolAnn: number } {
  if (t < rwWindow - 1) {
    return { rwDailyVar: Number.NaN, rwVolAnn: Number.NaN };
  }
  let sumCc = 0;
  for (let k = t - rwWindow + 1; k <= t; k += 1) {
    const cc = daily[k]?.ccSquaredReturn ?? Number.NaN;
    if (!Number.isFinite(cc) || cc < 0) {
      return { rwDailyVar: Number.NaN, rwVolAnn: Number.NaN };
    }
    sumCc += cc;
  }
  const rwDailyVar = normalizeZero(sumCc / rwWindow);
  const rwVolAnn = normalizeZero(Math.sqrt(TRADING_DAYS_PER_YEAR * rwDailyVar));
  return { rwDailyVar, rwVolAnn };
}

function windowHasStaleZeroVolumeOrMissing(
  bars: readonly VolatilityBarInput[],
  startIdx: number,
  endIdx: number,
): boolean {
  for (let i = startIdx; i <= endIdx; i += 1) {
    const b = bars[i];
    if (b === undefined) {
      continue;
    }
    const isOfficial = b.isOfficialTradingDay ?? true;
    if (!isOfficial) {
      continue;
    }
    if (b.isMissingBar === true || b.volume === 0 || b.notionalVolumeArs === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Evalúa la serie causal completa `Log-HAR-RV` (`0 .. bars.length - 1`).
 *
 * En cada índice `t`, el ajuste utiliza única y exclusivamente pares `(s, y_H(s))`
 * con `s <= t - H` (resolución completa en `<= t`). Truncar `bars.slice(0, t + 1)`
 * produce idéntico resultado bit-a-bit (`Object.is`).
 */
export function evaluateCausalHarForecastSeries(
  bars: readonly VolatilityBarInput[],
  config: HarForecastConfig,
): readonly HarForecastResult[] {
  const n = bars.length;
  if (n === 0) {
    return [];
  }

  const defaultMode: HarEstimatorMode =
    config.universe === 'BYMA_LITE' && config.bymaLiteGateStatus !== 'ENABLED'
      ? 'BYMA_LITE_TIME_SCALED_PROXY'
      : 'LOG_HAR_OLS_RIDGE';

  const horizon = config.horizonBars;
  const trainWindow = config.trainWindow ?? DEFAULT_HAR_TRAIN_WINDOW;
  const expandingWindow = config.expandingWindow ?? false;
  const minFitObs = config.minFitObservations ?? DEFAULT_HAR_MIN_FIT_OBSERVATIONS;
  const ridgeLambda = config.ridgeLambda ?? DEFAULT_HAR_RIDGE_LAMBDA;
  const eps = config.eps ?? DEFAULT_HAR_LOG_EPS;
  const rwWindow = config.rwWindow ?? DEFAULT_HAR_RW_WINDOW;
  const bymaMaxSessions = config.bymaLiteMaxSessions ?? DEFAULT_BYMA_LITE_HAR_MAX_SESSIONS;

  const validHorizon = isHarForecastHorizon(horizon);
  const validHyperparams =
    Number.isInteger(trainWindow) &&
    trainWindow >= HAR_PARAM_COUNT + 1 &&
    Number.isInteger(minFitObs) &&
    minFitObs >= HAR_PARAM_COUNT + 1 &&
    Number.isFinite(ridgeLambda) &&
    ridgeLambda >= 0 &&
    Number.isFinite(eps) &&
    eps > 0 &&
    Number.isInteger(rwWindow) &&
    rwWindow >= 1 &&
    Number.isInteger(bymaMaxSessions) &&
    bymaMaxSessions >= 2;

  const daily = computeDailyOhlcVarianceSeries(bars);
  const { xd, xw, xm } = computeHarRegressorsSeries(daily, eps);

  // Precalcular estatus de integridad de timestamps en el prefijo `0..t` (estrictamente causal).
  const prefixTsInvalid = new Array<boolean>(n).fill(false);
  const prefixNonMonotonic = new Array<boolean>(n).fill(false);
  let seenInvalidTs = false;
  let seenNonMonotonic = false;
  let lastTs = -Infinity;

  for (let t = 0; t < n; t += 1) {
    const rawTs = bars[t]?.timestampUtcSec ?? Number.NaN;
    if (!isValidVolatilityUtcSec(rawTs)) {
      seenInvalidTs = true;
    } else if (rawTs <= lastTs) {
      seenNonMonotonic = true;
    } else {
      lastTs = rawTs;
    }
    prefixTsInvalid[t] = seenInvalidTs;
    prefixNonMonotonic[t] = seenNonMonotonic;
  }

  // Acumulador causal incremental: al avanzar `t`, el único nuevo par que se resuelve en `t`
  // es `sNew = t - H`, cuyo target depende de `ccSquaredReturn[sNew + 1 .. t]`.
  const resolvedPairsSoFar: HarResolvedPair[] = [];
  const results: HarForecastResult[] = [];

  for (let t = 0; t < n; t += 1) {
    const rawTs = bars[t]?.timestampUtcSec ?? Number.NaN;
    const asOfOut = isValidVolatilityUtcSec(rawTs) ? rawTs : Number.NaN;

    if (!validHorizon) {
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: asOfOut,
          config,
          estimatorMode: defaultMode,
          fitSampleSize: 0,
          rwBaselineDailyVariance: Number.NaN,
          rwBaselineVolAnn: Number.NaN,
          reasonCodes: ['INVALID_HORIZON_CONFIG'],
        }),
      );
      continue;
    }

    if (!validHyperparams) {
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: asOfOut,
          config,
          estimatorMode: defaultMode,
          fitSampleSize: 0,
          rwBaselineDailyVariance: Number.NaN,
          rwBaselineVolAnn: Number.NaN,
          reasonCodes: ['INVALID_HAR_HYPERPARAMETERS'],
        }),
      );
      continue;
    }

    if (prefixTsInvalid[t] === true) {
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: Number.NaN,
          config,
          estimatorMode: defaultMode,
          fitSampleSize: 0,
          rwBaselineDailyVariance: Number.NaN,
          rwBaselineVolAnn: Number.NaN,
          reasonCodes: ['INVALID_TIMESTAMP_UTC_SEC'],
        }),
      );
      continue;
    }

    if (prefixNonMonotonic[t] === true) {
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: asOfOut,
          config,
          estimatorMode: defaultMode,
          fitSampleSize: 0,
          rwBaselineDailyVariance: Number.NaN,
          rwBaselineVolAnn: Number.NaN,
          reasonCodes: ['NON_MONOTONIC_TIMESTAMPS'],
        }),
      );
      continue;
    }

    // Actualizar conjunto de pares resueltos en `t`: `sNew = t - H` usa `sNew + 1 .. t` (<= t).
    const sNew = t - horizon;
    if (sNew >= 0) {
      const xdS = xd[sNew] ?? Number.NaN;
      const xwS = xw[sNew] ?? Number.NaN;
      const xmS = xm[sNew] ?? Number.NaN;
      if (Number.isFinite(xdS) && Number.isFinite(xwS) && Number.isFinite(xmS)) {
        let sumFutureCc = 0;
        let futureValid = true;
        for (let u = sNew + 1; u <= t; u += 1) {
          const ccVal = daily[u]?.ccSquaredReturn ?? Number.NaN;
          if (!Number.isFinite(ccVal) || ccVal < 0) {
            futureValid = false;
            break;
          }
          sumFutureCc += ccVal;
        }
        if (futureValid) {
          const yVal = normalizeZero(Math.log(sumFutureCc / horizon + eps));
          resolvedPairsSoFar.push({ xd: xdS, xw: xwS, xm: xmS, y: yVal });
        }
      }
    }

    // Política BYMA_LITE ABSTAIN
    if (config.bymaLiteGateStatus === 'ABSTAIN') {
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: asOfOut,
          config,
          estimatorMode:
            config.universe === 'BYMA_LITE' ? 'BYMA_LITE_TIME_SCALED_PROXY' : 'LOG_HAR_OLS_RIDGE',
          fitSampleSize: 0,
          rwBaselineDailyVariance: Number.NaN,
          rwBaselineVolAnn: Number.NaN,
          reasonCodes: ['ILLIQUID_BYMA_LITE_BLOCKED'],
        }),
      );
      continue;
    }

    // Política honesta BYMA_LITE DEGRADED (o presencia de días sin volumen en BYMA_LITE)
    const winStartByma = Math.max(0, t - (bymaMaxSessions - 1));
    const useBymaTimeScaledFallback =
      config.universe === 'BYMA_LITE' &&
      (config.bymaLiteGateStatus === 'DEGRADED' ||
        windowHasStaleZeroVolumeOrMissing(bars, winStartByma, t));

    if (useBymaTimeScaledFallback) {
      const tsRes = evaluateCausalWindowTimeScaledVolatility(bars, winStartByma, t);
      if (
        !Number.isFinite(tsRes.sigmaTimeScaledDaily) ||
        !Number.isFinite(tsRes.sigmaTimeScaledAnnual)
      ) {
        results.push(
          buildAbstainHarResult({
            asOfUtcSec: asOfOut,
            config,
            estimatorMode: 'BYMA_LITE_TIME_SCALED_PROXY',
            fitSampleSize: tsRes.observationCount,
            rwBaselineDailyVariance: Number.NaN,
            rwBaselineVolAnn: Number.NaN,
            reasonCodes: [
              'BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK',
              'INSUFFICIENT_TIME_SCALED_OBSERVATIONS',
            ],
          }),
        );
        continue;
      }

      const proxyDailyVar = normalizeZero(
        tsRes.sigmaTimeScaledDaily * tsRes.sigmaTimeScaledDaily,
      );
      const proxyVolAnn = normalizeZero(tsRes.sigmaTimeScaledAnnual);

      results.push({
        asOfUtcSec: asOfOut,
        timestampUnit: 'UTC_SECONDS',
        universe: config.universe,
        horizonBars: horizon,
        status: 'DEGRADED',
        estimatorMode: 'BYMA_LITE_TIME_SCALED_PROXY',
        fitSampleSize: tsRes.observationCount,
        intercept: Number.NaN,
        betaDaily: Number.NaN,
        betaWeekly: Number.NaN,
        betaMonthly: Number.NaN,
        residualVariance: Number.NaN,
        forecastDailyVariance: proxyDailyVar,
        forecastVolAnn: proxyVolAnn,
        rwBaselineDailyVariance: proxyDailyVar,
        rwBaselineVolAnn: proxyVolAnn,
        reasonCodes: ['BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK'],
        governance: VOLATILITY_EXPERIMENTAL_GOVERNANCE,
      });
      continue;
    }

    // Camino estándar Log-HAR-RV con Ridge 4x4
    const { rwDailyVar, rwVolAnn } = computeRwBaselineAtIndex(daily, t, rwWindow);
    const fitPairs =
      !expandingWindow && resolvedPairsSoFar.length > trainWindow
        ? resolvedPairsSoFar.slice(resolvedPairsSoFar.length - trainWindow)
        : resolvedPairsSoFar;

    const xdT = xd[t] ?? Number.NaN;
    const xwT = xw[t] ?? Number.NaN;
    const xmT = xm[t] ?? Number.NaN;
    const currentRegressorsValid =
      Number.isFinite(xdT) && Number.isFinite(xwT) && Number.isFinite(xmT);

    if (fitPairs.length < minFitObs) {
      const reasons: HarReasonCode[] = ['INSUFFICIENT_FIT_OBSERVATIONS'];
      if (!currentRegressorsValid) {
        reasons.push('INVALID_CURRENT_REGRESSORS');
      }
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: asOfOut,
          config,
          estimatorMode: 'LOG_HAR_OLS_RIDGE',
          fitSampleSize: fitPairs.length,
          rwBaselineDailyVariance: rwDailyVar,
          rwBaselineVolAnn: rwVolAnn,
          reasonCodes: reasons,
        }),
      );
      continue;
    }

    if (!currentRegressorsValid) {
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: asOfOut,
          config,
          estimatorMode: 'LOG_HAR_OLS_RIDGE',
          fitSampleSize: fitPairs.length,
          rwBaselineDailyVariance: rwDailyVar,
          rwBaselineVolAnn: rwVolAnn,
          reasonCodes: ['INVALID_CURRENT_REGRESSORS'],
        }),
      );
      continue;
    }

    const fitSol = fitHarRidgeModel(fitPairs, ridgeLambda);
    if (fitSol === null) {
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: asOfOut,
          config,
          estimatorMode: 'LOG_HAR_OLS_RIDGE',
          fitSampleSize: fitPairs.length,
          rwBaselineDailyVariance: rwDailyVar,
          rwBaselineVolAnn: rwVolAnn,
          reasonCodes: ['SINGULAR_HAR_DESIGN_MATRIX'],
        }),
      );
      continue;
    }

    const yHatT =
      fitSol.intercept +
      fitSol.betaDaily * xdT +
      fitSol.betaWeekly * xwT +
      fitSol.betaMonthly * xmT;
    const rawVarT = Math.exp(yHatT + 0.5 * fitSol.residualVariance) - eps;
    if (!Number.isFinite(rawVarT)) {
      results.push(
        buildAbstainHarResult({
          asOfUtcSec: asOfOut,
          config,
          estimatorMode: 'LOG_HAR_OLS_RIDGE',
          fitSampleSize: fitPairs.length,
          rwBaselineDailyVariance: rwDailyVar,
          rwBaselineVolAnn: rwVolAnn,
          reasonCodes: ['SINGULAR_HAR_DESIGN_MATRIX'],
        }),
      );
      continue;
    }

    const forecastDailyVariance = normalizeZero(Math.max(eps, rawVarT));
    const forecastVolAnn = normalizeZero(
      Math.sqrt(TRADING_DAYS_PER_YEAR * forecastDailyVariance),
    );

    results.push({
      asOfUtcSec: asOfOut,
      timestampUnit: 'UTC_SECONDS',
      universe: config.universe,
      horizonBars: horizon,
      status: 'VALID',
      estimatorMode: 'LOG_HAR_OLS_RIDGE',
      fitSampleSize: fitPairs.length,
      intercept: fitSol.intercept,
      betaDaily: fitSol.betaDaily,
      betaWeekly: fitSol.betaWeekly,
      betaMonthly: fitSol.betaMonthly,
      residualVariance: fitSol.residualVariance,
      forecastDailyVariance,
      forecastVolAnn,
      rwBaselineDailyVariance: rwDailyVar,
      rwBaselineVolAnn: rwVolAnn,
      reasonCodes: ['OK'],
      governance: VOLATILITY_EXPERIMENTAL_GOVERNANCE,
    });
  }

  return results;
}

/**
 * Evalúa el pronóstico causal `Log-HAR-RV` en `asOfIndex ?? bars.length - 1`.
 */
export function evaluateCausalHarForecast(
  bars: readonly VolatilityBarInput[],
  config: HarForecastConfig,
  asOfIndex?: number,
): HarForecastResult {
  const defaultMode: HarEstimatorMode =
    config.universe === 'BYMA_LITE' && config.bymaLiteGateStatus !== 'ENABLED'
      ? 'BYMA_LITE_TIME_SCALED_PROXY'
      : 'LOG_HAR_OLS_RIDGE';

  if (bars.length === 0) {
    return buildAbstainHarResult({
      asOfUtcSec: Number.NaN,
      config,
      estimatorMode: defaultMode,
      fitSampleSize: 0,
      rwBaselineDailyVariance: Number.NaN,
      rwBaselineVolAnn: Number.NaN,
      reasonCodes: ['EMPTY_BAR_SERIES'],
    });
  }

  const targetIdx = asOfIndex ?? bars.length - 1;
  if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= bars.length) {
    return buildAbstainHarResult({
      asOfUtcSec: Number.NaN,
      config,
      estimatorMode: defaultMode,
      fitSampleSize: 0,
      rwBaselineDailyVariance: Number.NaN,
      rwBaselineVolAnn: Number.NaN,
      reasonCodes: ['INVALID_HAR_HYPERPARAMETERS'],
    });
  }

  const prefixBars = targetIdx === bars.length - 1 ? bars : bars.slice(0, targetIdx + 1);
  const series = evaluateCausalHarForecastSeries(prefixBars, config);
  const last = series[series.length - 1];
  if (last === undefined) {
    return buildAbstainHarResult({
      asOfUtcSec: Number.NaN,
      config,
      estimatorMode: defaultMode,
      fitSampleSize: 0,
      rwBaselineDailyVariance: Number.NaN,
      rwBaselineVolAnn: Number.NaN,
      reasonCodes: ['EMPTY_BAR_SERIES'],
    });
  }
  return last;
}
