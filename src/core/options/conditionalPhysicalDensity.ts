import type { Bar } from '../types.js';
import type { HarForecastResult } from '../volatility/types.js';
import { predictV22VolForecast } from '../volatility/v22PromotedEngine.js';
import type { V22PromotedSnapshot } from '../volatility/v22PromotedSnapshots.js';

export interface PhysicalDensityInput {
  readonly bars: readonly Bar[];
  /** Ordered, complete exchange calendar. time matches Bar.time, close marks availability. */
  readonly sessions: readonly { readonly time: number; readonly closeUtcSec: number }[];
  readonly asOfUtcSec: number;
  readonly horizonSessions: number;
  /** Positive price boundaries. The first and last bins extend to zero and infinity. */
  readonly strikes: readonly number[];
  /** Already evaluated CLEAN forecast supplied by the promoted runtime. */
  readonly promoted?: { readonly asOfUtcSec: number; readonly dailyVariance: number; readonly horizon: 2 | 5 };
  readonly clean?: {
    readonly asOfUtcSec: number;
    readonly features13: readonly number[];
    readonly symbolLogVarLevel: number;
    readonly snapshot: V22PromotedSnapshot;
  };
  /** As returned by evaluateCausalHarForecastSeries for each bracketing tenor. */
  readonly har?: readonly Pick<HarForecastResult,
    'asOfUtcSec' | 'horizonBars' | 'forecastDailyVariance' | 'status' | 'estimatorMode'>[];
}

function horizonSigma(input: PhysicalDensityInput, origin: PhysicalDensityInput["sessions"][number]): number {
  const { horizonSessions: h, clean, har, asOfUtcSec } = input;
  if (h === 2 || h === 5) {
    const f = input.promoted;
    if (f && clean) return NaN;
    if (f && f.horizon === h && Number.isSafeInteger(f.asOfUtcSec)
        && f.asOfUtcSec >= origin.closeUtcSec && f.asOfUtcSec <= asOfUtcSec
        && f.dailyVariance > 0 && Number.isFinite(f.dailyVariance)) return Math.sqrt(h*f.dailyVariance);
    if (!clean || clean.snapshot.modelVersion !== 'v2-2/Pool_C_C_ORATS_FULL_CLEAN' ||
        clean.snapshot.horizon !== h ||
        !Number.isSafeInteger(clean.asOfUtcSec) ||
        !(clean.asOfUtcSec >= origin.closeUtcSec && clean.asOfUtcSec <= asOfUtcSec) ||
        !(clean.snapshot.calibratedThroughUtcSec <= clean.asOfUtcSec)) return NaN;
    return predictV22VolForecast(clean.features13, clean.symbolLogVarLevel, clean.snapshot).horizonSigma;
  }
  if (h <= 5 || h > 21 || !har) return NaN;
  const tenors = [5,10,15,21];
  const lo = tenors.filter(t => t <= h).at(-1);
  const hi = tenors.find(t => t >= h);
  if (lo === undefined || hi === undefined) return NaN;
  const variance = (t: number) => {
    // HAR keys are bar opening stamps, not forecast publication times.
    const matches = har.filter(x => x.horizonBars === t && x.asOfUtcSec === origin.time);
    const f = matches[0];
    return matches.length === 1 && f?.status === 'VALID' && f.estimatorMode === 'LOG_HAR_OLS_RIDGE'
      && f.forecastDailyVariance > 0 ? t*f.forecastDailyVariance : NaN;
  };
  const a = variance(lo);
  return Math.sqrt(lo === hi ? a : a+(variance(hi)-a)*(h-lo)/(hi-lo));
}

export function conditionalPhysicalDensity(input: PhysicalDensityInput) {
  const { bars, sessions, asOfUtcSec, horizonSessions: h, strikes } = input;
  const invalid = {
    valid: false, horizonSigma: NaN, terminalPrices: [] as number[],
    binMass: Array<number>(strikes.length+1).fill(NaN), sampleSize: 0,
  };
  const seconds = (t: number) => Number.isSafeInteger(t) && t > 0 && t < 1e11;
  if (!seconds(asOfUtcSec) || !Number.isInteger(h) || h < 2 ||
      strikes.some((k,i) => !Number.isFinite(k) || k <= 0 || (i > 0 && k <= (strikes[i-1] ?? NaN)))) return invalid;
  // Never compress the trading calendar by dropping a malformed interior close.
  const started = sessions.filter(s => s.time <= asOfUtcSec);
  if (sessions.some(s => !seconds(s.time)) || started.some((s,i) =>
      !seconds(s.closeUtcSec) || (i < started.length-1 && s.closeUtcSec > asOfUtcSec))) return invalid;
  const past = started.filter(s => s.closeUtcSec <= asOfUtcSec);
  if (past.length < 23+h || past.some((s,i) => !seconds(s.time) || !seconds(s.closeUtcSec) ||
      s.closeUtcSec <= s.time || (i > 0 && s.time <= (past[i-1]?.closeUtcSec ?? NaN)))) return invalid;
  const closes = new Map<number,number>();
  const times = new Set(past.map(s => s.time));
  for (const bar of bars) {
    if (!times.has(bar.time)) continue;
    if (closes.has(bar.time) || !Number.isFinite(bar.close) || bar.close <= 0) return invalid;
    closes.set(bar.time, bar.close);
  }
  if (closes.size !== past.length) return invalid;
  const origin = past.at(-1);
  if (!origin) return invalid;
  const sigma = horizonSigma(input, origin);
  if (!(sigma > 0) || !Number.isFinite(sigma)) return invalid;
  const prices = past.map(s => closes.get(s.time) ?? NaN);
  const terminalPrices: number[] = [];
  const counts = Array<number>(strikes.length+1).fill(0);
  for (let i = 22; i+h < prices.length; i++) {
    // Only returns through i enter the scale for the subsequent (i,i+h] shock.
    let sum = 0;
    for (let j = i-21; j <= i; j++) sum += Math.log((prices[j] ?? NaN)/(prices[j-1] ?? NaN))**2;
    if (!(sum > 0) || !Number.isFinite(sum)) return invalid;
    const z = Math.log((prices[i+h] ?? NaN)/(prices[i] ?? NaN))/Math.sqrt(h*sum/22);
    const price = (prices.at(-1) ?? NaN)*Math.exp(sigma*z);
    if (!(price > 0) || !Number.isFinite(price)) return invalid;
    terminalPrices.push(price);
    // Right-closed bins match differences of the Q CDF at the same strikes.
    const idx = strikes.findIndex(k => price <= k);
    const bin = idx < 0 ? strikes.length : idx;
    counts[bin] = (counts[bin] ?? NaN)+1;
  }
  return { valid: true, horizonSigma: sigma, terminalPrices, sampleSize: terminalPrices.length,
    binMass: counts.map(n => n/terminalPrices.length) };
}
