/**
 * Pieza F2-2 — Compuerta de Iliquidez y Estimadores EOD para BYMA_LITE (GV-07).
 *
 * Incluye:
 *  - Taxonomía explícita: barra faltante vs. día sin negociación (v=0 stale) vs. día operado con retorno 0.
 *  - Volatilidad insesgada escalada por tiempo entre trades (`computeTimeScaledVolatility`).
 *  - Yang-Zhang (2000) exacto (`computeYangZhangVolatility`).
 *  - FHT (Fong, Holden & Trzcinka 2017) con `invNormCdf` de precisión máquina (<= 1e-12).
 *  - Amihud (2002) deflactado a USD CCL (`computeAmihudUsdPer1M`).
 *  - Abdi & Ranaldo (2017) 2-day (`computeAbdiRanaldoSpread`).
 *  - Corwin & Schultz (2012) con ajuste overnight (`computeCorwinSchultzSpread`).
 *  - EDGE (Ardia, Guidotti & Kroencke 2024) (`computeEdgeSpread`).
 *  - Compuerta BYMA_LITE de 60 ruedas (`evaluateBymaLiteIlliquidityGate`).
 */

import {
  toDtoNullable,
  type BymaLiteBarInput,
  type BymaLiteGateStatus,
  type BymaLiteIlliquidityDto,
  type BymaLiteIlliquiditySnapshot,
  type BymaLiteReasonCode,
  type OhlcBar,
  type TimeScaledVolatilityResult,
  type YangZhangVolatilityResult,
} from './types.js';

export const TRADING_DAYS_PER_YEAR = 252;
export const DEFAULT_BYMA_LITE_WINDOW_SESSIONS = 60;
export const DEFAULT_BYMA_LITE_RECENT_SESSIONS = 20;

export const GATE_TRADED_DAYS_ENABLED_MIN = 0.85;
export const GATE_TRADED_DAYS_DEGRADED_MIN = 0.6;
export const GATE_FHT_ENABLED_MAX_BPS = 150;
export const GATE_FHT_DEGRADED_MAX_BPS = 350;
export const GATE_ADV20_ENABLED_MIN_USD = 100_000;
export const GATE_ADV20_DEGRADED_MIN_USD = 25_000;
export const GATE_MISSING_BARS_ENABLED_MAX = 0;
export const GATE_MISSING_BARS_DEGRADED_MAX = 2;

export interface EvaluateBymaLiteGateOptions {
  readonly windowSessions?: number;
  readonly recentSessions?: number;
}

const SQRT_2_PI = Math.sqrt(2 * Math.PI);
const CORWIN_SCHULTZ_DENOM = 3 - 2 * Math.SQRT2;

/**
 * Función de error complementaria `erfc(x)` — aproximación racional de Chebyshev de Cody (1969),
 * precisión relativa < 1e-15 en todo el dominio real.
 */
function erfcCody(x: number): number {
  const z = Math.abs(x);
  if (z === 0) {
    return 1;
  }
  if (z > 28) {
    return x > 0 ? 0 : 2;
  }

  let result: number;
  if (z <= 0.46875) {
    const a = [
      3.16112374387057, 113.86415415105, 377.485237685302, 3209.37758913847,
      0.185777706184603,
    ] as const;
    const b = [
      23.6012909523441, 244.024637934444, 1282.61652607737, 2844.23683343917,
    ] as const;
    const z2 = z * z;
    const num = ((((a[4] * z2 + a[0]) * z2 + a[1]) * z2 + a[2]) * z2 + a[3]) * z;
    const den = (((z2 + b[0]) * z2 + b[1]) * z2 + b[2]) * z2 + b[3];
    const erfVal = num / den;
    result = 1 - erfVal;
  } else if (z <= 4.0) {
    const c = [
      0.56418849698867, 8.88314979438838, 66.1191906371416, 298.6351381974,
      881.952221241769, 1712.04761263407, 2051.07837782607, 1230.339354798,
      2.15311535474404e-8,
    ] as const;
    const d = [
      15.7449261107098, 117.693950891312, 537.18110186201, 1621.38957456669,
      3290.79923573346, 4362.61909014325, 3439.36767414372, 1230.33935480375,
    ] as const;
    const num =
      (((((((c[8] * z + c[0]) * z + c[1]) * z + c[2]) * z + c[3]) * z + c[4]) * z + c[5]) * z +
        c[6]) *
        z +
      c[7];
    const den =
      (((((((z + d[0]) * z + d[1]) * z + d[2]) * z + d[3]) * z + d[4]) * z + d[5]) * z + d[6]) *
        z +
      d[7];
    result = (num / den) * Math.exp(-z * z);
  } else {
    const p = [
      0.305326634961232, 0.360344899949804, 0.125781726111229, 0.0160837851487423,
      6.58749161529838e-4, 0.0163153871373021,
    ] as const;
    const q = [
      2.56852019228982, 1.87295284992346, 0.527905102951428, 0.0605183413124413,
      0.00233520497626869,
    ] as const;
    const invZ2 = 1 / (z * z);
    const num = ((((p[5] * invZ2 + p[0]) * invZ2 + p[1]) * invZ2 + p[2]) * invZ2 + p[3]) * invZ2 + p[4];
    const den = ((((invZ2 + q[0]) * invZ2 + q[1]) * invZ2 + q[2]) * invZ2 + q[3]) * invZ2 + q[4];
    result = ((Math.exp(-z * z) / z) * (1 / Math.sqrt(Math.PI) - invZ2 * (num / den)));
  }

  return x < 0 ? 2 - result : result;
}

/**
 * CDF normal estándar `Phi(x)` con precisión ~1e-15.
 */
export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) {
    return Number.NaN;
  }
  return 0.5 * erfcCody(-x * Math.SQRT1_2);
}

/**
 * Inversa de la CDF normal estándar `Phi^{-1}(p)` con semilla de Acklam + refinamiento de Halley.
 * Precisión <= 1e-15 (muy por debajo del requisito <= 1e-12) en todo `(0, 1)`.
 */
export function invNormCdf(p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) {
    return Number.NaN;
  }
  if (p === 0.5) {
    return 0;
  }

  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
    -3.066479806614716e1, 2.506628277459239,
  ] as const;
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
    -1.328068155288572e1,
  ] as const;
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ] as const;
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416,
  ] as const;

  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let x: number;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    x =
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x =
      -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }

  // Dos pasos de Halley sin cancelación en colas (usa 0.5*erfc(|x|/sqrt(2)) directo)
  for (let iter = 0; iter < 2; iter += 1) {
    const err =
      p <= 0.5
        ? 0.5 * erfcCody(-x * Math.SQRT1_2) - p
        : 1 - p - 0.5 * erfcCody(x * Math.SQRT1_2);
    const pdf = Math.exp(-0.5 * x * x) / SQRT_2_PI;
    if (pdf <= 0 || !Number.isFinite(err)) {
      break;
    }
    const u = err / pdf;
    x -= u / (1 + 0.5 * x * u);
  }

  return x;
}

export function isValidOhlcBar(bar: OhlcBar): boolean {
  if (
    !Number.isFinite(bar.open) ||
    !Number.isFinite(bar.high) ||
    !Number.isFinite(bar.low) ||
    !Number.isFinite(bar.close)
  ) {
    return false;
  }
  if (bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0) {
    return false;
  }
  const maxOC = Math.max(bar.open, bar.close);
  const minOC = Math.min(bar.open, bar.close);
  return bar.high >= maxOC && bar.low <= minOC;
}

function isFlatNoTradeBar(bar: BymaLiteBarInput): boolean {
  return (
    !bar.isMissingBar &&
    Number.isFinite(bar.notionalVolumeArs) &&
    bar.notionalVolumeArs === 0 &&
    bar.open === bar.high &&
    bar.high === bar.low &&
    bar.low === bar.close
  );
}

/**
 * Volatilidad insesgada escalada por tiempo entre trades (`Δt_k >= 1` ruedas hábiles oficiales).
 * Elimina el sesgo por borrado ingenuo de días con `notionalVolumeArs === 0`.
 */
export function computeTimeScaledVolatility(
  bars: readonly BymaLiteBarInput[],
): TimeScaledVolatilityResult {
  const nanResult: TimeScaledVolatilityResult = {
    observationCount: 0,
    totalElapsedSessions: 0,
    meanReturnPerDay: Number.NaN,
    sigmaTimeScaledDaily: Number.NaN,
    sigmaTimeScaledAnnual: Number.NaN,
  };

  const officialBars = bars.filter((b) => b.isOfficialTradingDay);
  const tradedObs: { readonly sessionIdx: number; readonly close: number }[] = [];

  for (let idx = 0; idx < officialBars.length; idx += 1) {
    const bar = officialBars[idx];
    if (bar === undefined || bar.isMissingBar) {
      continue;
    }
    if (!Number.isFinite(bar.notionalVolumeArs) || bar.notionalVolumeArs < 0) {
      return nanResult;
    }
    if (bar.notionalVolumeArs === 0) {
      continue;
    }
    if (!Number.isFinite(bar.close) || bar.close <= 0) {
      return nanResult;
    }
    tradedObs.push({ sessionIdx: idx, close: bar.close });
  }

  const m = tradedObs.length - 1;
  if (m < 2) {
    return {
      observationCount: Math.max(0, m),
      totalElapsedSessions: 0,
      meanReturnPerDay: Number.NaN,
      sigmaTimeScaledDaily: Number.NaN,
      sigmaTimeScaledAnnual: Number.NaN,
    };
  }

  const returns: number[] = [];
  const dts: number[] = [];
  let sumR = 0;
  let sumDt = 0;

  for (let k = 1; k < tradedObs.length; k += 1) {
    const prev = tradedObs[k - 1];
    const curr = tradedObs[k];
    if (prev === undefined || curr === undefined) {
      return nanResult;
    }
    const dt = curr.sessionIdx - prev.sessionIdx;
    if (dt < 1) {
      return nanResult;
    }
    const r = Math.log(curr.close / prev.close);
    returns.push(r);
    dts.push(dt);
    sumR += r;
    sumDt += dt;
  }

  if (sumDt <= 0) {
    return nanResult;
  }

  const muHat = sumR / sumDt;
  let weightedSqSum = 0;
  for (let k = 0; k < m; k += 1) {
    const r = returns[k] ?? Number.NaN;
    const dt = dts[k] ?? Number.NaN;
    const centered = r - muHat * dt;
    weightedSqSum += (centered * centered) / dt;
  }

  const varDt = weightedSqSum / (m - 1);
  if (!Number.isFinite(varDt) || varDt < 0) {
    return nanResult;
  }

  const sigmaDaily = Math.sqrt(varDt);
  return {
    observationCount: m,
    totalElapsedSessions: sumDt,
    meanReturnPerDay: muHat,
    sigmaTimeScaledDaily: sigmaDaily,
    sigmaTimeScaledAnnual: sigmaDaily * Math.sqrt(TRADING_DAYS_PER_YEAR),
  };
}

/**
 * Volatilidad Yang-Zhang (2000) exacta sobre `N + 1` barras OHLC válidas (`N >= 2`).
 * Varianzas overnight (`o_i`) e intradiaria (`c_i`) centradas por su media muestral y divididas por `N - 1`;
 * Rogers-Satchell (`rs_i`) promediado entre `N`.
 */
export function computeYangZhangVolatility(
  bars: readonly OhlcBar[],
): YangZhangVolatilityResult {
  const nanResult: YangZhangVolatilityResult = {
    observationCount: Math.max(0, bars.length - 1),
    kWeight: Number.NaN,
    sigmaOvernightSq: Number.NaN,
    sigmaOpenCloseSq: Number.NaN,
    sigmaRogersSatchellSq: Number.NaN,
    yangZhangDaily: Number.NaN,
    yangZhangAnnual: Number.NaN,
  };

  const n = bars.length - 1;
  if (n < 2) {
    return nanResult;
  }

  for (const bar of bars) {
    if (!isValidOhlcBar(bar)) {
      return nanResult;
    }
  }

  const oVals: number[] = [];
  const cVals: number[] = [];
  let sumO = 0;
  let sumC = 0;
  let sumRs = 0;

  for (let i = 1; i < bars.length; i += 1) {
    const prev = bars[i - 1];
    const curr = bars[i];
    if (prev === undefined || curr === undefined) {
      return nanResult;
    }
    const o = Math.log(curr.open / prev.close);
    const c = Math.log(curr.close / curr.open);
    const rs =
      Math.log(curr.high / curr.close) * Math.log(curr.high / curr.open) +
      Math.log(curr.low / curr.close) * Math.log(curr.low / curr.open);
    oVals.push(o);
    cVals.push(c);
    sumO += o;
    sumC += c;
    sumRs += rs;
  }

  const meanO = sumO / n;
  const meanC = sumC / n;

  let ssO = 0;
  let ssC = 0;
  for (let i = 0; i < n; i += 1) {
    const dO = (oVals[i] ?? 0) - meanO;
    const dC = (cVals[i] ?? 0) - meanC;
    ssO += dO * dO;
    ssC += dC * dC;
  }

  const sigmaOvernightSq = ssO / (n - 1);
  const sigmaOpenCloseSq = ssC / (n - 1);
  const sigmaRogersSatchellSq = sumRs / n;
  const kWeight = 0.34 / (1.34 + (n + 1) / (n - 1));
  const yzVar =
    sigmaOvernightSq + kWeight * sigmaOpenCloseSq + (1 - kWeight) * sigmaRogersSatchellSq;

  if (!Number.isFinite(yzVar) || yzVar < 0) {
    return nanResult;
  }

  const yangZhangDaily = Math.sqrt(yzVar);
  return {
    observationCount: n,
    kWeight,
    sigmaOvernightSq,
    sigmaOpenCloseSq,
    sigmaRogersSatchellSq,
    yangZhangDaily,
    yangZhangAnnual: yangZhangDaily * Math.sqrt(TRADING_DAYS_PER_YEAR),
  };
}

/**
 * Proxy de spread efectivo FHT (Fong, Holden & Trzcinka 2017) en bps:
 * `S_FHT_bps = 2 * sigma_nz * invNormCdf((1 + z) / 2) * 1e4`.
 */
export function computeFhtSpreadBps(sigmaNonZero: number, zeroReturnFraction: number): number {
  if (
    !Number.isFinite(sigmaNonZero) ||
    sigmaNonZero < 0 ||
    !Number.isFinite(zeroReturnFraction) ||
    zeroReturnFraction < 0 ||
    zeroReturnFraction >= 1
  ) {
    return Number.NaN;
  }
  const q = invNormCdf(0.5 * (1 + zeroReturnFraction));
  if (!Number.isFinite(q)) {
    return Number.NaN;
  }
  return 2 * sigmaNonZero * q * 1e4;
}

/**
 * Iliquidez de Amihud (2002) deflactada a USD CCL:
 * promedio de `|C_t / C_{t-1} - 1| / ((notionalVolumeArs_t / cclRate_t) / 1e6)` sobre días negociados.
 */
export function computeAmihudUsdPer1M(bars: readonly BymaLiteBarInput[]): number {
  const officialBars = bars.filter((b) => b.isOfficialTradingDay);
  if (officialBars.length < 2) {
    return Number.NaN;
  }

  let sum = 0;
  let count = 0;
  let prevValidClose = Number.NaN;

  for (const bar of officialBars) {
    if (bar.isMissingBar || !Number.isFinite(bar.close) || bar.close <= 0) {
      prevValidClose = Number.NaN;
      continue;
    }

    if (
      Number.isFinite(prevValidClose) &&
      Number.isFinite(bar.notionalVolumeArs) &&
      bar.notionalVolumeArs > 0 &&
      Number.isFinite(bar.cclRate) &&
      bar.cclRate > 0
    ) {
      const volUsdM = bar.notionalVolumeArs / bar.cclRate / 1e6;
      const absRet = Math.abs(bar.close / prevValidClose - 1);
      if (volUsdM > 0 && Number.isFinite(absRet)) {
        sum += absRet / volUsdM;
        count += 1;
      }
    }

    prevValidClose = bar.close;
  }

  return count > 0 ? sum / count : Number.NaN;
}

/**
 * Estimador de spread efectivo de Abdi & Ranaldo (2017, Ec. 12 — 2-day rolling):
 * `eta_t = (ln(C_t) - m_t) * (ln(C_t) - m_{t+1})`, `AR_2d = mean(2 * sqrt(max(0, eta_t)))`.
 */
export function computeAbdiRanaldoSpread(bars: readonly OhlcBar[]): number {
  if (bars.length < 2) {
    return Number.NaN;
  }
  for (const bar of bars) {
    if (!isValidOhlcBar(bar)) {
      return Number.NaN;
    }
  }

  const mVals: number[] = [];
  const cVals: number[] = [];
  for (const bar of bars) {
    mVals.push(0.5 * (Math.log(bar.high) + Math.log(bar.low)));
    cVals.push(Math.log(bar.close));
  }

  let sumSpread = 0;
  const pairsCount = bars.length - 1;
  for (let t = 0; t < pairsCount; t += 1) {
    const ct = cVals[t] ?? Number.NaN;
    const mt = mVals[t] ?? Number.NaN;
    const mtNext = mVals[t + 1] ?? Number.NaN;
    const eta = (ct - mt) * (ct - mtNext);
    sumSpread += 2 * Math.sqrt(Math.max(0, eta));
  }

  return sumSpread / pairsCount;
}

/**
 * Estimador de spread efectivo de Corwin & Schultz (2012) con ajuste por gap overnight (Sección II.C):
 * `S_t = max(0, 2 * (exp(alpha_t) - 1) / (1 + exp(alpha_t)))`, promediado en la ventana.
 */
export function computeCorwinSchultzSpread(bars: readonly OhlcBar[]): number {
  if (bars.length < 2) {
    return Number.NaN;
  }
  for (const bar of bars) {
    if (!isValidOhlcBar(bar)) {
      return Number.NaN;
    }
  }

  let sumSpread = 0;
  const pairsCount = bars.length - 1;

  for (let i = 1; i < bars.length; i += 1) {
    const prev = bars[i - 1];
    const curr = bars[i];
    if (prev === undefined || curr === undefined) {
      return Number.NaN;
    }

    let h1 = curr.high;
    let l1 = curr.low;
    if (prev.close < l1) {
      const shift = l1 - prev.close;
      h1 -= shift;
      l1 -= shift;
    } else if (prev.close > h1) {
      const shift = prev.close - h1;
      h1 += shift;
      l1 += shift;
    }

    if (l1 <= 0 || h1 <= 0) {
      return Number.NaN;
    }

    const logHl0 = Math.log(prev.high / prev.low);
    const logHl1 = Math.log(h1 / l1);
    const beta = logHl0 * logHl0 + logHl1 * logHl1;

    const high2d = Math.max(prev.high, h1);
    const low2d = Math.min(prev.low, l1);
    const logHl2d = Math.log(high2d / low2d);
    const gamma = logHl2d * logHl2d;

    const alpha =
      (Math.sqrt(2 * beta) - Math.sqrt(beta)) / CORWIN_SCHULTZ_DENOM -
      Math.sqrt(gamma / CORWIN_SCHULTZ_DENOM);
    const expAlpha = Math.exp(alpha);
    const s = (2 * (expAlpha - 1)) / (1 + expAlpha);
    sumSpread += Math.max(0, s);
  }

  return sumSpread / pairsCount;
}

/**
 * Estimador EDGE (Ardia, Guidotti & Kroencke 2024, JFE) de spread efectivo sobre barras OHLC válidas.
 */
export function computeEdgeSpread(bars: readonly OhlcBar[]): number {
  const n = bars.length;
  if (n < 3) {
    return Number.NaN;
  }
  for (const bar of bars) {
    if (!isValidOhlcBar(bar)) {
      return Number.NaN;
    }
  }

  const o = bars.map((b) => Math.log(b.open));
  const h = bars.map((b) => Math.log(b.high));
  const l = bars.map((b) => Math.log(b.low));
  const c = bars.map((b) => Math.log(b.close));
  const m = bars.map((_, i) => 0.5 * ((h[i] ?? Number.NaN) + (l[i] ?? Number.NaN)));

  const k = n - 1;
  const tau: number[] = [];
  const r1: number[] = [];
  const r2: number[] = [];
  const r3: number[] = [];
  const r4: number[] = [];
  const r5: number[] = [];

  let sumTau = 0;
  let sumPo = 0;
  let sumPc = 0;
  let sumR1 = 0;
  let sumR3 = 0;
  let sumR5 = 0;

  for (let i = 1; i < n; i += 1) {
    const hi = h[i] ?? Number.NaN;
    const li = l[i] ?? Number.NaN;
    const oi = o[i] ?? Number.NaN;
    const mi = m[i] ?? Number.NaN;
    const cPrev = c[i - 1] ?? Number.NaN;
    const hPrev = h[i - 1] ?? Number.NaN;
    const lPrev = l[i - 1] ?? Number.NaN;
    const mPrev = m[i - 1] ?? Number.NaN;

    const tauVal = hi !== li || li !== cPrev ? 1 : 0;
    tau.push(tauVal);
    sumTau += tauVal;

    sumPo += tauVal * ((oi !== hi ? 1 : 0) + (oi !== li ? 1 : 0));
    sumPc += tauVal * ((cPrev !== hPrev ? 1 : 0) + (cPrev !== lPrev ? 1 : 0));

    const v1 = mi - oi;
    const v2 = oi - mPrev;
    const v3 = mi - cPrev;
    const v4 = cPrev - mPrev;
    const v5 = oi - cPrev;

    r1.push(v1);
    r2.push(v2);
    r3.push(v3);
    r4.push(v4);
    r5.push(v5);

    sumR1 += v1;
    sumR3 += v3;
    sumR5 += v5;
  }

  const pt = sumTau / k;
  const po = sumPo / k;
  const pc = sumPc / k;
  if (pt <= 0 || po + pc <= 0) {
    return Number.NaN;
  }

  const meanR1 = sumR1 / k;
  const meanR3 = sumR3 / k;
  const meanR5 = sumR5 / k;

  const x1: number[] = [];
  const x2: number[] = [];
  let sumX1 = 0;
  let sumX2 = 0;

  for (let j = 0; j < k; j += 1) {
    const tVal = tau[j] ?? 0;
    const d1 = (r1[j] ?? 0) - (meanR1 / pt) * tVal;
    const d3 = (r3[j] ?? 0) - (meanR3 / pt) * tVal;
    const d5 = (r5[j] ?? 0) - (meanR5 / pt) * tVal;

    const x1Val = d1 * (r2[j] ?? 0) + d3 * (r4[j] ?? 0);
    const x2Val = d1 * (r5[j] ?? 0) + d5 * (r4[j] ?? 0);
    x1.push(x1Val);
    x2.push(x2Val);
    sumX1 += x1Val;
    sumX2 += x2Val;
  }

  const e1 = sumX1 / k;
  const e2 = sumX2 / k;

  let ss1 = 0;
  let ss2 = 0;
  for (let j = 0; j < k; j += 1) {
    const dev1 = (x1[j] ?? 0) - e1;
    const dev2 = (x2[j] ?? 0) - e2;
    ss1 += dev1 * dev1;
    ss2 += dev2 * dev2;
  }
  const v1 = ss1 / k;
  const v2 = ss2 / k;

  let weightedE: number;
  if (v1 + v2 <= 0) {
    weightedE = 0.5 * (e1 + e2);
  } else {
    const w1 = v2 / (v1 + v2);
    const w2 = v1 / (v1 + v2);
    weightedE = w1 * e1 + w2 * e2;
  }

  const s2 = (-8 / (po + pc)) * weightedE;
  if (!Number.isFinite(s2)) {
    return Number.NaN;
  }
  return Math.sqrt(Math.max(0, s2));
}

function worstGateStatus(statuses: readonly BymaLiteGateStatus[]): BymaLiteGateStatus {
  if (statuses.includes('ABSTAIN')) {
    return 'ABSTAIN';
  }
  if (statuses.includes('DEGRADED')) {
    return 'DEGRADED';
  }
  return 'ENABLED';
}

function dedupeGateReasons(reasons: readonly BymaLiteReasonCode[]): readonly BymaLiteReasonCode[] {
  const unique: BymaLiteReasonCode[] = [];
  for (const r of reasons) {
    if (!unique.includes(r)) {
      unique.push(r);
    }
  }
  return unique;
}

/**
 * Evalúa la Compuerta de Higiene BYMA_LITE sobre ventana móvil (60 ruedas oficiales por defecto):
 *  - `tradedDaysFraction`: >=0.85 ENABLED, 0.60..<0.85 DEGRADED, <0.60 ABSTAIN
 *  - `fhtSpreadBps`: <=150 ENABLED, 150..<=350 DEGRADED, >350 ABSTAIN
 *  - `adv20Usd`: >=100_000 ENABLED, 25_000..<100_000 DEGRADED, <25_000 ABSTAIN
 *  - `missingCalendarBarsCount` (últimas 20 ruedas): 0 ENABLED, 1..2 DEGRADED, >=3 ABSTAIN
 *  - Prohibición explícita de Volume Profile histórico desde EOD: siempre `NO_INTRADAY_HISTORY` / `null`.
 */
export function evaluateBymaLiteIlliquidityGate(
  bars: readonly BymaLiteBarInput[],
  options: EvaluateBymaLiteGateOptions = {},
): BymaLiteIlliquiditySnapshot {
  const maxWindow = options.windowSessions ?? DEFAULT_BYMA_LITE_WINDOW_SESSIONS;
  const recentWindowSize = options.recentSessions ?? DEFAULT_BYMA_LITE_RECENT_SESSIONS;

  const allOfficial = bars.filter((b) => b.isOfficialTradingDay);
  const windowBars =
    maxWindow > 0 && allOfficial.length > maxWindow
      ? allOfficial.slice(allOfficial.length - maxWindow)
      : allOfficial;

  const windowSessions = windowBars.length;
  if (windowSessions === 0) {
    return {
      windowSessions: 0,
      tradedDaysCount: 0,
      tradedDaysFraction: Number.NaN,
      missingCalendarBarsCount: 0,
      zeroReturnTradedDaysFraction: Number.NaN,
      sigmaTimeScaledDaily: Number.NaN,
      sigmaTimeScaledAnnual: Number.NaN,
      yangZhangDaily: Number.NaN,
      yangZhangAnnual: Number.NaN,
      yangZhangEligible: false,
      fhtSpreadBps: Number.NaN,
      amihudUsdPer1M: Number.NaN,
      abdiRanaldoSpread: Number.NaN,
      corwinSchultzSpread: Number.NaN,
      edgeSpread: Number.NaN,
      adv20Usd: Number.NaN,
      gateStatus: 'ABSTAIN',
      historicalVolumeProfileStatus: 'NO_INTRADAY_HISTORY',
      historicalVolumeProfile: null,
      reasonCodes: ['INSUFFICIENT_OBSERVATIONS', 'ILLIQUID_GATED'],
    };
  }

  // Taxonomía de observaciones en la ventana
  let tradedDaysCount = 0;
  let invalidOhlcCount = 0;
  const tradedOhlcBars: OhlcBar[] = [];

  for (const bar of windowBars) {
    if (bar.isMissingBar) {
      continue;
    }
    if (!Number.isFinite(bar.notionalVolumeArs) || bar.notionalVolumeArs < 0) {
      invalidOhlcCount += 1;
      continue;
    }
    if (bar.notionalVolumeArs === 0) {
      // Día sin negociación (stale): prohibido incluirlo en YZ/RS/EDGE/AR/CS
      if (!isFlatNoTradeBar(bar) && !isValidOhlcBar(bar)) {
        invalidOhlcCount += 1;
      }
      continue;
    }
    if (!isValidOhlcBar(bar)) {
      invalidOhlcCount += 1;
      continue;
    }
    tradedDaysCount += 1;
    tradedOhlcBars.push({
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
    });
  }

  const tradedDaysFraction = tradedDaysCount / windowSessions;

  // Últimas 20 ruedas oficiales para missingCalendarBarsCount y ADV20 en USD CCL
  const recentBars =
    recentWindowSize > 0 && windowBars.length > recentWindowSize
      ? windowBars.slice(windowBars.length - recentWindowSize)
      : windowBars;

  let missingCalendarBarsCount = 0;
  let advUsdSum = 0;
  let advUsdDays = 0;
  for (const bar of recentBars) {
    if (bar.isMissingBar) {
      missingCalendarBarsCount += 1;
      continue;
    }
    if (
      Number.isFinite(bar.notionalVolumeArs) &&
      bar.notionalVolumeArs >= 0 &&
      Number.isFinite(bar.cclRate) &&
      bar.cclRate > 0
    ) {
      advUsdSum += bar.notionalVolumeArs / bar.cclRate;
      advUsdDays += 1;
    }
  }
  const adv20Usd = advUsdDays > 0 ? advUsdSum / advUsdDays : Number.NaN;

  // FHT: fracción de días operados con retorno cero y sigma_nz sobre retornos no nulos
  let tradedReturnObs = 0;
  let zeroReturnTradedObs = 0;
  const nonZeroLogReturns: number[] = [];
  let prevNonMissingClose = Number.NaN;

  for (const bar of windowBars) {
    if (bar.isMissingBar || !Number.isFinite(bar.close) || bar.close <= 0) {
      prevNonMissingClose = Number.NaN;
      continue;
    }
    if (
      Number.isFinite(prevNonMissingClose) &&
      Number.isFinite(bar.notionalVolumeArs) &&
      bar.notionalVolumeArs > 0
    ) {
      tradedReturnObs += 1;
      const diff = Math.abs(bar.close - prevNonMissingClose);
      if (diff <= 1e-12 * Math.max(1, prevNonMissingClose)) {
        zeroReturnTradedObs += 1;
      } else {
        nonZeroLogReturns.push(Math.log(bar.close / prevNonMissingClose));
      }
    }
    prevNonMissingClose = bar.close;
  }

  const zeroReturnTradedDaysFraction =
    tradedReturnObs > 0 ? zeroReturnTradedObs / tradedReturnObs : Number.NaN;

  let sigmaNonZero = Number.NaN;
  if (nonZeroLogReturns.length >= 2) {
    const meanNz =
      nonZeroLogReturns.reduce((acc, r) => acc + r, 0) / nonZeroLogReturns.length;
    const varNz =
      nonZeroLogReturns.reduce((acc, r) => {
        const d = r - meanNz;
        return acc + d * d;
      }, 0) /
      (nonZeroLogReturns.length - 1);
    sigmaNonZero = Math.sqrt(Math.max(0, varNz));
  }
  const fhtSpreadBps = computeFhtSpreadBps(sigmaNonZero, zeroReturnTradedDaysFraction);

  const timeScaled = computeTimeScaledVolatility(windowBars);
  const amihudUsdPer1M = computeAmihudUsdPer1M(windowBars);

  // Evaluación de los 4 criterios de la compuerta BYMA_LITE
  const reasons: BymaLiteReasonCode[] = [];
  const subStatuses: BymaLiteGateStatus[] = [];

  if (invalidOhlcCount > 0) {
    reasons.push('INVALID_OHLC_BARS');
  }

  // Criterio 1: tradedDaysFraction
  if (!Number.isFinite(tradedDaysFraction) || tradedDaysFraction < GATE_TRADED_DAYS_DEGRADED_MIN) {
    subStatuses.push('ABSTAIN');
    reasons.push('LOW_TRADED_DAYS_FRACTION', 'ILLIQUID_GATED');
  } else if (tradedDaysFraction < GATE_TRADED_DAYS_ENABLED_MIN) {
    subStatuses.push('DEGRADED');
    reasons.push('LOW_TRADED_DAYS_FRACTION');
  } else {
    subStatuses.push('ENABLED');
  }

  // Criterio 2: fhtSpreadBps
  if (!Number.isFinite(fhtSpreadBps)) {
    subStatuses.push('ABSTAIN');
    reasons.push('HIGH_FHT_SPREAD', 'INSUFFICIENT_OBSERVATIONS');
  } else if (fhtSpreadBps > GATE_FHT_DEGRADED_MAX_BPS) {
    subStatuses.push('ABSTAIN');
    reasons.push('HIGH_FHT_SPREAD', 'ILLIQUID_GATED');
  } else if (fhtSpreadBps > GATE_FHT_ENABLED_MAX_BPS) {
    subStatuses.push('DEGRADED');
    reasons.push('HIGH_FHT_SPREAD');
  } else {
    subStatuses.push('ENABLED');
  }

  // Criterio 3: adv20Usd
  if (!Number.isFinite(adv20Usd) || adv20Usd < GATE_ADV20_DEGRADED_MIN_USD) {
    subStatuses.push('ABSTAIN');
    reasons.push('LOW_ADV20_USD', 'ILLIQUID_GATED');
  } else if (adv20Usd < GATE_ADV20_ENABLED_MIN_USD) {
    subStatuses.push('DEGRADED');
    reasons.push('LOW_ADV20_USD');
  } else {
    subStatuses.push('ENABLED');
  }

  // Criterio 4: missingCalendarBarsCount (últimas 20 ruedas)
  if (missingCalendarBarsCount > GATE_MISSING_BARS_DEGRADED_MAX) {
    subStatuses.push('ABSTAIN');
    reasons.push('MISSING_CALENDAR_BARS');
  } else if (missingCalendarBarsCount > GATE_MISSING_BARS_ENABLED_MAX) {
    subStatuses.push('DEGRADED');
    reasons.push('MISSING_CALENDAR_BARS');
  } else {
    subStatuses.push('ENABLED');
  }

  const gateStatus = worstGateStatus(subStatuses);
  const yangZhangEligible = gateStatus === 'ENABLED' && invalidOhlcCount === 0;

  let yangZhangDaily = Number.NaN;
  let yangZhangAnnual = Number.NaN;
  let abdiRanaldoSpread = Number.NaN;
  let corwinSchultzSpread = Number.NaN;
  let edgeSpread = Number.NaN;
  let sigmaTimeScaledDaily = timeScaled.sigmaTimeScaledDaily;
  let sigmaTimeScaledAnnual = timeScaled.sigmaTimeScaledAnnual;

  if (yangZhangEligible) {
    const yz = computeYangZhangVolatility(tradedOhlcBars);
    yangZhangDaily = yz.yangZhangDaily;
    yangZhangAnnual = yz.yangZhangAnnual;
    abdiRanaldoSpread = computeAbdiRanaldoSpread(tradedOhlcBars);
    corwinSchultzSpread = computeCorwinSchultzSpread(tradedOhlcBars);
    edgeSpread = computeEdgeSpread(tradedOhlcBars);
  } else if (gateStatus === 'DEGRADED') {
    reasons.push('YANG_ZHANG_BLOCKED_BY_GATE');
  } else {
    // ABSTAIN: bloquea estimadores de volatilidad y spread por rango
    sigmaTimeScaledDaily = Number.NaN;
    sigmaTimeScaledAnnual = Number.NaN;
    reasons.push('YANG_ZHANG_BLOCKED_BY_GATE');
  }

  if (reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    windowSessions,
    tradedDaysCount,
    tradedDaysFraction,
    missingCalendarBarsCount,
    zeroReturnTradedDaysFraction,
    sigmaTimeScaledDaily,
    sigmaTimeScaledAnnual,
    yangZhangDaily,
    yangZhangAnnual,
    yangZhangEligible,
    fhtSpreadBps,
    amihudUsdPer1M,
    abdiRanaldoSpread,
    corwinSchultzSpread,
    edgeSpread,
    adv20Usd,
    gateStatus,
    historicalVolumeProfileStatus: 'NO_INTRADAY_HISTORY',
    historicalVolumeProfile: null,
    reasonCodes: dedupeGateReasons(reasons),
  };
}

/**
 * Adaptador DTO para `BymaLiteIlliquiditySnapshot` (única frontera `NaN -> null`).
 */
export function toBymaLiteIlliquidityDto(
  snapshot: BymaLiteIlliquiditySnapshot,
): BymaLiteIlliquidityDto {
  return {
    windowSessions: snapshot.windowSessions,
    tradedDaysCount: snapshot.tradedDaysCount,
    tradedDaysFraction: toDtoNullable(snapshot.tradedDaysFraction),
    missingCalendarBarsCount: snapshot.missingCalendarBarsCount,
    zeroReturnTradedDaysFraction: toDtoNullable(snapshot.zeroReturnTradedDaysFraction),
    sigmaTimeScaledDaily: toDtoNullable(snapshot.sigmaTimeScaledDaily),
    sigmaTimeScaledAnnual: toDtoNullable(snapshot.sigmaTimeScaledAnnual),
    yangZhangDaily: toDtoNullable(snapshot.yangZhangDaily),
    yangZhangAnnual: toDtoNullable(snapshot.yangZhangAnnual),
    yangZhangEligible: snapshot.yangZhangEligible,
    fhtSpreadBps: toDtoNullable(snapshot.fhtSpreadBps),
    amihudUsdPer1M: toDtoNullable(snapshot.amihudUsdPer1M),
    abdiRanaldoSpread: toDtoNullable(snapshot.abdiRanaldoSpread),
    corwinSchultzSpread: toDtoNullable(snapshot.corwinSchultzSpread),
    edgeSpread: toDtoNullable(snapshot.edgeSpread),
    adv20Usd: toDtoNullable(snapshot.adv20Usd),
    gateStatus: snapshot.gateStatus,
    historicalVolumeProfileStatus: 'NO_INTRADAY_HISTORY',
    historicalVolumeProfile: null,
    reasonCodes: snapshot.reasonCodes,
  };
}
