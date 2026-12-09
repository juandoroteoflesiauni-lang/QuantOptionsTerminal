import { invNormCdf } from '../econometrics/bymaLiteIlliquidityGate.js';
import { erfcCody } from '../options/math.js';
import { normalizeZero } from './estimators.js';
import type { V22PromotedSnapshot } from './v22PromotedSnapshots.js';

const NAN = Number.NaN;
export const V22_BGK_BETA1 = 0.5825971579390107;
export const V22_GAUSS_QUANTILES = Object.freeze([0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95]);
export const V22_ES_ALPHAS = Object.freeze([0.05, 0.10]);
const TRADING_DAYS = 252;

const positive = (x: number): boolean => Number.isFinite(x) && x > 0;
const finiteOrNaN = (x: number): number => Number.isFinite(x) ? normalizeZero(x) : NAN;

function numberAt(values: readonly number[], i: number): number {
  const value = values[i];
  return value === undefined ? NAN : value;
}

export function sanitizePositiveIv(value: number): number {
  return positive(value) && value <= 1e6 ? value : NAN;
}

export function sanitizeSummaryField(value: number): number {
  return Math.abs(value) <= 1e6 ? value : NAN;
}

// Compensated summation retains the small legs in signed session-return windows.
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const x of values) {
    const next = sum + x;
    correction += Math.abs(sum) >= Math.abs(x) ? (sum - next) + x : (x - next) + sum;
    sum = next;
  }
  return sum + correction;
}

function requireHistoryLength(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('minHistory must be a positive integer');
  }
}

/** The caller supplies the prefix strictly before the applicable refit boundary. */
export function computeSymbolLogVarLevel(rvTotalHistory: readonly number[], minHistory = 22): number {
  requireHistoryLength(minHistory);
  const logs = rvTotalHistory.filter(positive).map(Math.log);
  return logs.length >= minHistory ? compensatedSum(logs) / logs.length : NAN;
}

export interface V22DailyRv {
  readonly rv5mIntraday: number;
  readonly bv5m: number;
  readonly rOvernightSq: number;
  readonly rv5mTotal: number;
  readonly jump5m: number;
  /** Split-causal close-to-close log return. */
  readonly closeReturn: number;
  readonly rsPlus?: number;
  readonly rsMinus?: number;
}

function windowSum(rows: readonly V22DailyRv[], width: number, select: (row: V22DailyRv) => number): number {
  if (rows.length < width) return NAN;
  const values = rows.slice(-width).map(select);
  return values.every(Number.isFinite) ? finiteOrNaN(compensatedSum(values)) : NAN;
}

function ratio(numerator: number, denominator: number): number {
  return positive(denominator) ? finiteOrNaN(numerator / denominator) : NAN;
}

/** Exact Pool_C_C order, as of the final row. Include one row per NYSE session with NaNs for gaps. */
export function extractV22IntradayFeatures9(dailyRvSeries: readonly V22DailyRv[]): readonly number[] {
  const current = dailyRvSeries.at(-1);
  if (current === undefined) return Array<number>(9).fill(NAN);
  const rv = (row: V22DailyRv): number => positive(row.rv5mTotal) ? row.rv5mTotal : NAN;
  const plus = (row: V22DailyRv): number => row.rsPlus === undefined ? NAN : row.rsPlus;
  const minus = (row: V22DailyRv): number => row.rsMinus === undefined ? NAN : row.rsMinus;
  const total = rv(current);
  const sum5 = windowSum(dailyRvSeries, 5, rv);
  const weekly = sum5 / 5;
  const pos5 = windowSum(dailyRvSeries, 5, plus) / 5;
  const neg5 = windowSum(dailyRvSeries, 5, minus) / 5;
  return [
    Math.log(total),
    Math.log(weekly),
    Math.log(windowSum(dailyRvSeries, 22, rv) / 22),
    ratio(minus(current) - plus(current), current.rv5mIntraday),
    ratio(neg5 - pos5, windowSum(dailyRvSeries, 5, row => row.rv5mIntraday) / 5),
    ratio(current.rOvernightSq, total),
    ratio(windowSum(dailyRvSeries, 5, row => row.rOvernightSq) / 5, weekly),
    ratio(Math.min(finiteOrNaN(current.closeReturn), 0), Math.sqrt(total)),
    ratio(Math.min(windowSum(dailyRvSeries, 5, row => row.closeReturn), 0), Math.sqrt(sum5)),
  ].map(finiteOrNaN);
}

export interface V22OratsLag1 {
  readonly orIvXern20dDec: number;
  readonly contango: number;
  readonly rSlp30: number;
  readonly skewing: number;
}

export function buildV22CleanFeatureVector(intraday9: readonly number[], oratsLag1: V22OratsLag1): readonly number[] {
  if (intraday9.length !== 9) throw new RangeError('Expected nine Pool_C_C features');
  return [
    ...Array.from(intraday9, finiteOrNaN),
    2 * Math.log(sanitizePositiveIv(oratsLag1.orIvXern20dDec)) - Math.log(TRADING_DAYS),
    Math.asinh(sanitizeSummaryField(oratsLag1.contango)),
    Math.asinh(sanitizeSummaryField(oratsLag1.rSlp30)),
    Math.asinh(sanitizeSummaryField(oratsLag1.skewing)),
  ].map(finiteOrNaN);
}

export interface V22VolForecast {
  readonly dailyVarianceForecast: number;
  readonly horizonVarianceForecast: number;
  readonly horizonSigma: number;
  readonly annualizedVol: number;
}

function varianceUnits(daily: number, horizon: number): V22VolForecast {
  // Preserve daily variance if only one of its unit conversions overflows.
  const scale = (factor: number): number => {
    const value = daily * factor;
    return positive(value) ? value : NAN;
  };
  const horizonVarianceForecast = scale(horizon);
  return {
    dailyVarianceForecast: daily,
    horizonVarianceForecast,
    horizonSigma: Math.sqrt(horizonVarianceForecast),
    annualizedVol: Math.sqrt(scale(TRADING_DAYS)),
  };
}

export function predictV22VolForecast(
  features13: readonly number[],
  symbolLogVarLevel: number,
  snapshot: V22PromotedSnapshot,
): V22VolForecast {
  const { featureMean, featureStd, beta, centeredCols, horizon } = snapshot;
  if (features13.length !== 13
      || featureMean.length !== 13 || featureStd.length !== 13 || beta.length !== 14
      || !Number.isFinite(symbolLogVarLevel) || !Array.from(beta).every(Number.isFinite)) {
    return varianceUnits(NAN, horizon);
  }
  let eta = numberAt(beta, 0);
  for (let j = 0; j < 13; j += 1) {
    const mean = numberAt(featureMean, j);
    const std = numberAt(featureStd, j);
    const x = numberAt(features13, j) - (centeredCols.includes(j) ? symbolLogVarLevel : 0);
    if (!Number.isFinite(x) || !Number.isFinite(mean) || !Number.isFinite(std) || std < 0) {
      return varianceUnits(NAN, horizon);
    }
    const delta = x - mean;
    // Frozen Python masks constant columns and divides before subtracting on overflow.
    const z = std === 0 ? 0 : Number.isFinite(delta) ? delta / std : x / std - mean / std;
    eta += numberAt(beta, j + 1) * z;
  }
  const normalized = Math.exp(eta);
  const daily = normalized * Math.exp(symbolLogVarLevel);
  return varianceUnits(positive(normalized) && positive(daily) ? daily : NAN, horizon);
}

/** Complementary Gaussian error function using the existing pure Cody kernel. */
export function erfcPure(x: number): number {
  return erfcCody(x);
}

/** Inverse standard-normal CDF on the open unit interval. */
export function ndtri(probability: number): number {
  if (!(probability > 0 && probability < 1e-280)) return invNormCdf(probability);

  // In this tail, a CDF-space correction loses precision to underflow.
  // Newton in log space uses the reciprocal Mills ratio from its continued fraction.
  const logP = Math.log(probability);
  let x = Math.sqrt(-2 * logP);
  for (let iteration = 0; iteration < 4; iteration += 1) {
    let fraction = 0;
    for (let k = 16; k >= 1; k -= 1) fraction = k / (x + fraction);
    const hazard = x + fraction;
    const residual = -0.5 * x * x - 0.5 * Math.log(2 * Math.PI) - Math.log(hazard) - logP;
    x += residual / hazard;
  }
  return -x;
}

export interface V22GaussCones {
  readonly quantiles: readonly number[];
  readonly esAlphas: readonly number[];
  readonly logReturnQuantiles: readonly number[];
  readonly priceLevels: readonly number[];
  readonly varLeft: readonly number[];
  readonly esLeft: readonly number[];
  readonly varRightReflected: readonly number[];
  readonly esRightReflected: readonly number[];
}

function validateProbabilityGrid(grid: readonly number[], requireIncreasing: boolean): void {
  if (grid.length === 0 || Array.from(grid).some((p, i) => !(p > 0 && p < 1)
      || (requireIncreasing && i > 0 && p <= numberAt(grid, i - 1)))) {
    throw new RangeError('Invalid Gaussian probability grid');
  }
}

export function predictV22GaussCones(
  spot: number,
  horizonSigma: number,
  quantiles: readonly number[] = V22_GAUSS_QUANTILES,
  esAlphas: readonly number[] = V22_ES_ALPHAS,
): V22GaussCones {
  validateProbabilityGrid(quantiles, true);
  validateProbabilityGrid(esAlphas, false);
  const sigma = positive(spot) && positive(horizonSigma) ? horizonSigma : NAN;
  const logReturnQuantiles = quantiles.map(p => finiteOrNaN(ndtri(p) * sigma));
  const z = esAlphas.map(ndtri);
  const varLeft = z.map(value => finiteOrNaN(value * sigma));
  const esLeft = z.map((value, i) => finiteOrNaN(
    -Math.exp(-0.5 * value * value) / (Math.sqrt(2 * Math.PI) * numberAt(esAlphas, i)) * sigma,
  ));
  return {
    quantiles: [...quantiles], esAlphas: [...esAlphas],
    logReturnQuantiles, priceLevels: logReturnQuantiles.map(value => {
      const level = spot * Math.exp(value);
      return positive(level) ? level : NAN;
    }),
    varLeft, esLeft, varRightReflected: [...varLeft], esRightReflected: [...esLeft],
  };
}

export function predictV22BgkEodTouch(spot: number, barrierPrice: number, horizonSigma: number, steps: number): number {
  if (!positive(spot) || !positive(barrierPrice) || !positive(horizonSigma)
      || !Number.isFinite(steps) || steps < 1 || barrierPrice === spot) {
    return NAN;
  }
  const distance = Math.abs(Math.log(barrierPrice / spot));
  if (!positive(distance)) return NAN;
  const x = distance / horizonSigma + V22_BGK_BETA1 / Math.sqrt(steps);
  return erfcPure(x / Math.SQRT2);
}

export type V22VrpRegime = 'ELEVATED_VRP' | 'NEUTRAL_VRP' | 'COMPRESSED_VRP' | 'STRESS_INVERTED' | 'UNAVAILABLE';

export interface V22VrpRegimeResult {
  readonly p25: readonly number[];
  readonly p75: readonly number[];
  readonly zscore: readonly number[];
  readonly regime: readonly V22VrpRegime[];
  readonly historyCount: readonly number[];
}

function quartile(sorted: readonly number[], q: number, wide: boolean): number {
  const index = (sorted.length - 1) * q;
  const low = numberAt(sorted, Math.floor(index));
  const high = numberAt(sorted, Math.ceil(index));
  const fraction = index % 1;
  if (wide) return low * (1 - fraction) + high * fraction;
  const delta = high - low;
  return fraction < 0.5 ? low + delta * fraction : high - delta * (1 - fraction);
}

function classifyOne(current: number, slope: number, history: readonly number[]): readonly [number, number, number, V22VrpRegime] {
  const sorted = [...history].sort((a, b) => a - b);
  const lo = numberAt(sorted, 0);
  const hi = numberAt(sorted, sorted.length - 1);
  let p25 = lo;
  let p75 = lo;
  let zscore = NAN;
  if (lo !== hi) {
    const maxAbs = Math.max(Math.abs(lo), Math.abs(hi));
    const wide = maxAbs >= 2 ** 1023;
    const scale = 2 ** Math.min(1023, Math.floor(Math.log2(maxAbs)));
    p25 = quartile(sorted, 0.25, wide);
    p75 = quartile(sorted, 0.75, wide);
    if (Number.isFinite(current)) {
      const normalized = history.map(value => value / scale);
      const mean = compensatedSum(normalized) / normalized.length;
      const deviation = Math.sqrt(compensatedSum(normalized.map(value => (value - mean) ** 2)) / normalized.length);
      const scaled = current / scale;
      zscore = finiteOrNaN(Number.isFinite(scaled)
        ? (scaled - mean) / deviation : current / (scale * deviation) - mean / deviation);
    }
  }
  let regime: V22VrpRegime = 'UNAVAILABLE';
  if (Number.isFinite(current) && Number.isFinite(slope)) {
    if (current < 0 && slope < 0) regime = 'STRESS_INVERTED';
    else if (current < p25) regime = 'COMPRESSED_VRP';
    else if (current > p75) regime = 'ELEVATED_VRP';
    else regime = 'NEUTRAL_VRP';
  }
  return [p25, p75, zscore, regime];
}

export function classifyVrpV2Regime(
  logVrpSeries: readonly number[],
  contangoSeries: readonly number[],
  minHistory = 40,
): V22VrpRegimeResult {
  requireHistoryLength(minHistory);
  if (logVrpSeries.length !== contangoSeries.length) throw new RangeError('Mismatched VRP and contango series');
  const result = { p25: [] as number[], p75: [] as number[], zscore: [] as number[],
    regime: [] as V22VrpRegime[], historyCount: [] as number[] };
  const history: number[] = [];
  for (const [i, current] of logVrpSeries.entries()) {
    const [p25, p75, zscore, state] = history.length >= minHistory
      ? classifyOne(current, sanitizeSummaryField(numberAt(contangoSeries, i)), history)
      : [NAN, NAN, NAN, 'UNAVAILABLE'] as const;
    result.historyCount.push(history.length);
    result.p25.push(p25);
    result.p75.push(p75);
    result.zscore.push(zscore);
    result.regime.push(state);
    if (Number.isFinite(current)) history.push(current);
  }
  return result;
}
