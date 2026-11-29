import { US_MARKET_TIMEZONE, getCalendarWeekMondayKey } from '../resampleWeekly.js';
import { MAX_TIME_SECONDS, sessionKey } from '../sessions.js';
import {
  INITIAL_WELFORD_STATE,
  getWelfordOutput,
  updateWelford,
  type WelfordState,
} from '../welford.js';
import { resolveInstitutionalBarPrice } from './corpActions.js';
import { computeHybridBands } from './hybridBands.js';
import type { AvwapTimeframe, Bar } from './types.js';

export interface CausalAtrRvolOptions {
  readonly period?: number;
  readonly rvolWindow?: number;
  readonly splitFactorKByIdx?: readonly number[];
  readonly excludedDates?: ReadonlySet<string>;
}

export interface CausalAtrRvolResult {
  readonly atr14: readonly number[];
  readonly atr14Prev: readonly number[];
  readonly prevCloseCausal: readonly number[];
  readonly rvolZ: readonly number[];
  readonly lastRvolZ: number;
}

export interface CausalClimaxGapDetection {
  readonly family: 'VOLUME_CLIMAX' | 'BREAKAWAY_GAP';
  readonly index: number;
  readonly timeSec: number;
  readonly polarity: 'LONG' | 'SHORT';
  readonly rvolZ: number;
  readonly atrPrev: number;
}

export interface CausalSwingDetection {
  readonly family: 'SWING_CAUSAL' | 'SWING_NO_RVOL' | 'SWING_RVOL_UNAVAILABLE';
  readonly anchorIdx: number;
  readonly confirmIdx: number;
  readonly anchorTimeSec: number;
  readonly confirmTimeSec: number;
  readonly polarity: 'LONG' | 'SHORT';
  readonly anchorRvolZ: number;
  readonly atrAtAnchor: number;
}

export interface InstitutionalAvwapCurvePoint {
  readonly time: number;
  readonly value: number;
}

export interface InstitutionalAvwapBandSeries {
  readonly upper1?: readonly InstitutionalAvwapCurvePoint[];
  readonly lower1?: readonly InstitutionalAvwapCurvePoint[];
  readonly upper2?: readonly InstitutionalAvwapCurvePoint[];
  readonly lower2?: readonly InstitutionalAvwapCurvePoint[];
  readonly upper2_5?: readonly InstitutionalAvwapCurvePoint[];
  readonly lower2_5?: readonly InstitutionalAvwapCurvePoint[];
}

export interface InstitutionalAvwapWelfordCheckpoint {
  readonly time: number;
  readonly count: number;
  readonly cumWeight: number;
  readonly mean: number;
  readonly m2: number;
}

export interface InstitutionalAvwapProjectedPoint {
  readonly time: number;
  readonly value: number;
  readonly stdDev: number;
  readonly sigmaHybrid: number;
  readonly upper1: number;
  readonly lower1: number;
  readonly upper2: number;
  readonly lower2: number;
  readonly upper2_5: number;
  readonly lower2_5: number;
  readonly state: WelfordState;
}

export interface ProjectInstitutionalAvwapCurveInput {
  readonly bars: readonly Bar[];
  readonly anchorTimeSec: number | null | undefined;
  readonly anchorDate?: string | null | undefined;
  readonly preWindowSeed?: WelfordState | null | undefined;
  readonly dailyCheckpoints?: readonly InstitutionalAvwapWelfordCheckpoint[] | undefined;
  readonly serverSeries?: readonly InstitutionalAvwapCurvePoint[] | undefined;
  readonly serverBandSeries?: InstitutionalAvwapBandSeries | undefined;
  readonly timeframe?: AvwapTimeframe | undefined;
  readonly orIvXern20dDec?: number | null | undefined;
  readonly elapsedTradingDays?: number | null | undefined;
  readonly tau0?: number | undefined;
}

export interface ProjectInstitutionalAvwapCurveResult {
  readonly inRange: boolean;
  readonly usesPreWindowSeed: boolean;
  readonly effectiveAnchorTimeSec: number | null;
  readonly startBarIndex: number;
  readonly preWindowSeedUsed: WelfordState | null;
  readonly points: readonly (InstitutionalAvwapProjectedPoint | null)[];
  readonly latestPoint: InstitutionalAvwapProjectedPoint | null;
}

function medianSorted(sorted: readonly number[]): number {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) {
    return sorted[mid] ?? Number.NaN;
  }
  const lo = sorted[mid - 1] ?? Number.NaN;
  const hi = sorted[mid] ?? Number.NaN;
  return 0.5 * (lo + hi);
}

/**
 * Computes strictly causal Wilder ATR(period) and 20-bar trailing median/MAD log-volume RVOL z-scores.
 * Expects chronological ascending bars; emits `NaN` where history is insufficient (`AGENTS.md`).
 */
export function computeCausalAtrAndRvol(
  bars: readonly Bar[],
  options: CausalAtrRvolOptions = {},
): CausalAtrRvolResult {
  const period = options.period ?? 14;
  const rvolWindow = options.rvolWindow ?? 20;
  if (!Number.isInteger(period) || period < 1) {
    throw new RangeError(`period must be integer >= 1, got ${String(period)}`);
  }
  if (!Number.isInteger(rvolWindow) || rvolWindow < 1) {
    throw new RangeError(`rvolWindow must be integer >= 1, got ${String(rvolWindow)}`);
  }

  const n = bars.length;
  const atr14 = new Array<number>(n).fill(Number.NaN);
  const atr14Prev = new Array<number>(n).fill(Number.NaN);
  const prevCloseCausal = new Array<number>(n).fill(Number.NaN);
  const rvolZ = new Array<number>(n).fill(Number.NaN);
  const trHistory: number[] = [];
  const priorVolumes: number[] = [];

  let prevClose = Number.NaN;
  let prevAtr = Number.NaN;

  for (let i = 0; i < n; i += 1) {
    const bar = bars[i];
    if (bar === undefined) continue;
    const rawK = options.splitFactorKByIdx?.[i];
    const k = rawK !== undefined && Number.isFinite(rawK) && rawK > 0 ? rawK : 1.0;

    if (k !== 1.0 && priorVolumes.length > 0) {
      for (let j = 0; j < priorVolumes.length; j += 1) {
        const pv = priorVolumes[j];
        if (pv !== undefined) {
          priorVolumes[j] = pv / k;
        }
      }
    }

    const h = bar.high;
    const l = bar.low;
    const c = bar.close;
    const v = bar.volume;
    const td = sessionKey(bar.time, 'EQUITY');

    let tr = Number.NaN;
    let atrPrevScaled = Number.NaN;

    if (i === 0) {
      tr = h - l;
    } else {
      const prevCAdj = Number.isFinite(prevClose) ? prevClose * k : Number.NaN;
      atrPrevScaled = Number.isFinite(prevAtr) ? prevAtr * k : Number.NaN;
      prevCloseCausal[i] = prevCAdj;
      atr14Prev[i] = atrPrevScaled;
      tr = Number.isFinite(prevCAdj)
        ? Math.max(h - l, Math.abs(h - prevCAdj), Math.abs(l - prevCAdj))
        : h - l;
    }

    if (Number.isFinite(tr) && tr >= 0) {
      trHistory.push(tr);
      let curAtr = Number.NaN;
      if (trHistory.length === period) {
        let sum = 0;
        for (const item of trHistory) sum += item;
        curAtr = sum / period;
      } else if (trHistory.length > period && Number.isFinite(atrPrevScaled)) {
        curAtr = (atrPrevScaled * (period - 1) + tr) / period;
      }
      atr14[i] = curAtr;
      prevAtr = curAtr;
    }
    prevClose = c;

    if (priorVolumes.length >= rvolWindow && Number.isFinite(v) && v > 0) {
      const slice = priorVolumes.slice(-rvolWindow);
      const logs = slice.map((x) => Math.log(Math.max(x, 1.0))).sort((a, b) => a - b);
      const med = medianSorted(logs);
      const devs = logs.map((x) => Math.abs(x - med)).sort((a, b) => a - b);
      const mad = medianSorted(devs);
      const denom = 1.4826 * mad + 1e-6;
      if (Number.isFinite(med) && Number.isFinite(denom) && denom > 0) {
        rvolZ[i] = (Math.log(Math.max(v, 1.0)) - med) / denom;
      }
    }

    if (Number.isFinite(v) && v > 0 && !(options.excludedDates?.has(td) ?? false)) {
      priorVolumes.push(v);
    }
  }

  let lastRvolZ = Number.NaN;
  for (let i = rvolZ.length - 1; i >= 0; i -= 1) {
    const val = rvolZ[i];
    if (val !== undefined && Number.isFinite(val)) {
      lastRvolZ = val;
      break;
    }
  }

  return { atr14, atr14Prev, prevCloseCausal, rvolZ, lastRvolZ };
}

/**
 * Strictly causal VOLUME_CLIMAX and BREAKAWAY_GAP detectors matching `math_core/causal_detectors.py`.
 */
export function detectCausalClimaxAndGaps(
  bars: readonly Bar[],
  ind: CausalAtrRvolResult,
): CausalClimaxGapDetection[] {
  const events: CausalClimaxGapDetection[] = [];
  let prevDate: string | null = null;

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (bar === undefined) continue;
    const td = sessionKey(bar.time, 'EQUITY');
    const isSessionTransition = prevDate !== null && td !== prevDate;
    prevDate = td;

    const rz = ind.rvolZ[i] ?? Number.NaN;
    const atrPrev = ind.atr14Prev[i] ?? Number.NaN;
    const prevC = ind.prevCloseCausal[i] ?? Number.NaN;
    if (!Number.isFinite(rz) || !Number.isFinite(atrPrev) || atrPrev <= 0 || rz < 3.0) {
      continue;
    }

    const range = bar.high - bar.low;
    if (!(range > 0)) {
      continue;
    }
    const pos = (bar.close - bar.low) / range;
    const bullExtreme = pos >= 0.75;
    const bearExtreme = pos <= 0.25;

    if (isSessionTransition && Number.isFinite(prevC) && Math.abs(bar.open - prevC) >= 1.8 * atrPrev) {
      const gap = bar.open - prevC;
      if (gap > 0 && bullExtreme) {
        events.push({
          family: 'BREAKAWAY_GAP',
          index: i,
          timeSec: bar.time,
          polarity: 'LONG',
          rvolZ: rz,
          atrPrev,
        });
      } else if (gap < 0 && bearExtreme) {
        events.push({
          family: 'BREAKAWAY_GAP',
          index: i,
          timeSec: bar.time,
          polarity: 'SHORT',
          rvolZ: rz,
          atrPrev,
        });
      }
    }

    if (range >= 1.8 * atrPrev && (bullExtreme || bearExtreme)) {
      events.push({
        family: 'VOLUME_CLIMAX',
        index: i,
        timeSec: bar.time,
        polarity: bullExtreme ? 'LONG' : 'SHORT',
        rvolZ: rz,
        atrPrev,
      });
    }
  }

  return events;
}

/**
 * Deterministic causal ATR swing reversal state machine (`mAtr=2.0`, `lagMin=2`).
 * Classifies `anchorRvolZ >= 1.5` as `SWING_CAUSAL` and `< 1.5` as `SWING_NO_RVOL`.
 */
export function detectCausalSwings(
  bars: readonly Bar[],
  ind: CausalAtrRvolResult,
  options: {
    readonly mAtr?: number;
    readonly lagMin?: number;
    readonly splitFactorKByIdx?: readonly number[];
  } = {},
): CausalSwingDetection[] {
  const mult = options.mAtr ?? 2.0;
  const lagMin = options.lagMin ?? 2;
  if (!Number.isFinite(mult) || mult <= 0 || !Number.isInteger(lagMin) || lagMin < 1) {
    throw new RangeError('Invalid mAtr / lagMin parameters');
  }

  interface ExtremumCand {
    idx: number;
    ts: number;
    price: number;
    atr: number;
    rvolZ: number;
  }

  let mode: 'UNINIT' | 'INIT' | 'SEEK_HIGH' | 'SEEK_LOW' = 'UNINIT';
  let candHigh: ExtremumCand | null = null;
  let candLow: ExtremumCand | null = null;
  const events: CausalSwingDetection[] = [];

  const classifyRvol = (rz: number): CausalSwingDetection['family'] => {
    if (!Number.isFinite(rz)) return 'SWING_RVOL_UNAVAILABLE';
    return rz >= 1.5 ? 'SWING_CAUSAL' : 'SWING_NO_RVOL';
  };

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (bar === undefined) continue;
    const rawK = options.splitFactorKByIdx?.[i];
    const k = rawK !== undefined && Number.isFinite(rawK) && rawK > 0 ? rawK : 1.0;

    if (k !== 1.0) {
      if (candHigh !== null) {
        candHigh = {
          idx: candHigh.idx,
          ts: candHigh.ts,
          price: candHigh.price * k,
          atr: candHigh.atr * k,
          rvolZ: candHigh.rvolZ,
        };
      }
      if (candLow !== null) {
        candLow = {
          idx: candLow.idx,
          ts: candLow.ts,
          price: candLow.price * k,
          atr: candLow.atr * k,
          rvolZ: candLow.rvolZ,
        };
      }
    }

    const atr = ind.atr14Prev[i] ?? Number.NaN;
    const rz = ind.rvolZ[i] ?? Number.NaN;
    if (!Number.isFinite(atr) || atr <= 0) {
      continue;
    }

    if (mode === 'UNINIT') {
      mode = 'INIT';
      candHigh = { idx: i, ts: bar.time, price: bar.high, atr, rvolZ: rz };
      candLow = { idx: i, ts: bar.time, price: bar.low, atr, rvolZ: rz };
      continue;
    }

    if (mode === 'INIT' && candHigh !== null && candLow !== null) {
      if (bar.high > candHigh.price) {
        candHigh = { idx: i, ts: bar.time, price: bar.high, atr, rvolZ: rz };
      }
      if (bar.low < candLow.price) {
        candLow = { idx: i, ts: bar.time, price: bar.low, atr, rvolZ: rz };
      }
      const highRev = i - candHigh.idx >= lagMin && candHigh.price - bar.low >= mult * candHigh.atr;
      const lowRev = i - candLow.idx >= lagMin && bar.high - candLow.price >= mult * candLow.atr;

      if (highRev) {
        events.push({
          family: classifyRvol(candHigh.rvolZ),
          anchorIdx: candHigh.idx,
          confirmIdx: i,
          anchorTimeSec: candHigh.ts,
          confirmTimeSec: bar.time,
          polarity: 'SHORT',
          anchorRvolZ: candHigh.rvolZ,
          atrAtAnchor: candHigh.atr,
        });
        mode = 'SEEK_LOW';
        candHigh = null;
        candLow = { idx: i, ts: bar.time, price: bar.low, atr, rvolZ: rz };
      } else if (lowRev) {
        events.push({
          family: classifyRvol(candLow.rvolZ),
          anchorIdx: candLow.idx,
          confirmIdx: i,
          anchorTimeSec: candLow.ts,
          confirmTimeSec: bar.time,
          polarity: 'LONG',
          anchorRvolZ: candLow.rvolZ,
          atrAtAnchor: candLow.atr,
        });
        mode = 'SEEK_HIGH';
        candLow = null;
        candHigh = { idx: i, ts: bar.time, price: bar.high, atr, rvolZ: rz };
      }
      continue;
    }

    if (mode === 'SEEK_HIGH' && candHigh !== null) {
      if (bar.high >= candHigh.price) {
        candHigh = { idx: i, ts: bar.time, price: bar.high, atr, rvolZ: rz };
      }
      if (i - candHigh.idx >= lagMin && candHigh.price - bar.low >= mult * candHigh.atr) {
        events.push({
          family: classifyRvol(candHigh.rvolZ),
          anchorIdx: candHigh.idx,
          confirmIdx: i,
          anchorTimeSec: candHigh.ts,
          confirmTimeSec: bar.time,
          polarity: 'SHORT',
          anchorRvolZ: candHigh.rvolZ,
          atrAtAnchor: candHigh.atr,
        });
        mode = 'SEEK_LOW';
        candHigh = null;
        candLow = { idx: i, ts: bar.time, price: bar.low, atr, rvolZ: rz };
      }
      continue;
    }

    if (mode === 'SEEK_LOW' && candLow !== null) {
      if (bar.low <= candLow.price) {
        candLow = { idx: i, ts: bar.time, price: bar.low, atr, rvolZ: rz };
      }
      if (i - candLow.idx >= lagMin && bar.high - candLow.price >= mult * candLow.atr) {
        events.push({
          family: classifyRvol(candLow.rvolZ),
          anchorIdx: candLow.idx,
          confirmIdx: i,
          anchorTimeSec: candLow.ts,
          confirmTimeSec: bar.time,
          polarity: 'LONG',
          anchorRvolZ: candLow.rvolZ,
          atrAtAnchor: candLow.atr,
        });
        mode = 'SEEK_HIGH';
        candLow = null;
        candHigh = { idx: i, ts: bar.time, price: bar.high, atr, rvolZ: rz };
      }
    }
  }

  return events;
}

function toValidWelfordSeed(seed: WelfordState | null | undefined): WelfordState | null {
  if (
    seed === null ||
    seed === undefined ||
    !Number.isFinite(seed.count) ||
    seed.count <= 0 ||
    !Number.isFinite(seed.cumWeight) ||
    seed.cumWeight <= 0 ||
    !Number.isFinite(seed.mean) ||
    seed.mean <= 0 ||
    !Number.isFinite(seed.m2) ||
    seed.m2 < 0
  ) {
    return null;
  }
  return seed;
}

function buildProjectedPoint(
  time: number,
  state: WelfordState,
  orIvXern20dDec: number | null,
  elapsedTradingDays: number,
  tau0: number,
): InstitutionalAvwapProjectedPoint | null {
  const out = getWelfordOutput(state);
  if (!Number.isFinite(out.vwap) || out.vwap <= 0) {
    return null;
  }
  const sd = Number.isFinite(out.stdDev) && out.stdDev >= 0 ? out.stdDev : 0;
  const bands = computeHybridBands({
    avwapMu: out.vwap,
    welfordSd: sd,
    orIvXern20dDec,
    elapsedTradingDays: Math.max(0, elapsedTradingDays),
    tau0,
  });
  return {
    time,
    value: out.vwap,
    stdDev: sd,
    sigmaHybrid: bands.sigmaHybrid,
    upper1: bands.upper1,
    lower1: bands.lower1,
    upper2: bands.upper2,
    lower2: bands.lower2,
    upper2_5: bands.upper2_5,
    lower2_5: bands.lower2_5,
    state,
  };
}

function buildServerBandLookup(
  bandSeries: InstitutionalAvwapBandSeries | undefined,
): {
  readonly u1: Map<string, number>;
  readonly l1: Map<string, number>;
  readonly u2: Map<string, number>;
  readonly l2: Map<string, number>;
  readonly u25: Map<string, number>;
  readonly l25: Map<string, number>;
} {
  const mapByDate = (pts?: readonly InstitutionalAvwapCurvePoint[]): Map<string, number> => {
    const out = new Map<string, number>();
    for (const p of pts ?? []) {
      if (Number.isFinite(p.time) && Number.isFinite(p.value)) {
        out.set(sessionKey(p.time, 'EQUITY'), p.value);
      }
    }
    return out;
  };
  return {
    u1: mapByDate(bandSeries?.upper1),
    l1: mapByDate(bandSeries?.lower1),
    u2: mapByDate(bandSeries?.upper2),
    l2: mapByDate(bandSeries?.lower2),
    u25: mapByDate(bandSeries?.upper2_5),
    l25: mapByDate(bandSeries?.lower2_5),
  };
}

/**
 * Projects an Institutional AVWAP curve (and hybrid bands) onto an arbitrary chart bar buffer (`1D`, `1W`, or intraday).
 * Supports both in-window starting anchors (`INITIAL_WELFORD_STATE`) and pre-window seeds (`WelfordState`).
 */
export function projectInstitutionalAvwapCurve(
  input: ProjectInstitutionalAvwapCurveInput,
): ProjectInstitutionalAvwapCurveResult {
  const { bars, timeframe = '1D' } = input;
  const n = bars.length;
  const empty: ProjectInstitutionalAvwapCurveResult = {
    inRange: false,
    usesPreWindowSeed: false,
    effectiveAnchorTimeSec: null,
    startBarIndex: -1,
    preWindowSeedUsed: null,
    points: new Array<InstitutionalAvwapProjectedPoint | null>(n).fill(null),
    latestPoint: null,
  };
  if (n === 0) {
    return empty;
  }

  const tau0 = input.tau0 ?? 2.0;
  const cleanOrIv =
    input.orIvXern20dDec !== undefined &&
    input.orIvXern20dDec !== null &&
    Number.isFinite(input.orIvXern20dDec) &&
    input.orIvXern20dDec > 0
      ? input.orIvXern20dDec
      : null;
  const checkpoints = (input.dailyCheckpoints ?? [])
    .slice()
    .filter((cp) => Number.isFinite(cp.time) && Math.abs(cp.time) <= MAX_TIME_SECONDS && cp.cumWeight > 0)
    .sort((a, b) => a.time - b.time);

  // Weekly projection: sample end-of-week cumulative Welford checkpoints in NY timezone
  if (timeframe === '1W' && checkpoints.length > 0) {
    const weekToCp = new Map<string, { cp: InstitutionalAvwapWelfordCheckpoint; idx: number }>();
    for (let i = 0; i < checkpoints.length; i += 1) {
      const cp = checkpoints[i];
      if (cp === undefined) continue;
      const wKey = getCalendarWeekMondayKey(cp.time, US_MARKET_TIMEZONE);
      if (wKey !== null) {
        weekToCp.set(wKey, { cp, idx: i });
      }
    }
    const bandMaps = buildServerBandLookup(input.serverBandSeries);
    const points = new Array<InstitutionalAvwapProjectedPoint | null>(n).fill(null);
    let startBarIndex = -1;
    let effectiveAnchorTimeSec: number | null = null;
    let latestPoint: InstitutionalAvwapProjectedPoint | null = null;
    for (let i = 0; i < n; i += 1) {
      const bar = bars[i];
      if (bar === undefined) continue;
      const wKey = getCalendarWeekMondayKey(bar.time, US_MARKET_TIMEZONE);
      const match = wKey !== null ? weekToCp.get(wKey) : undefined;
      if (match === undefined) continue;
      const st: WelfordState = {
        count: match.cp.count,
        cumWeight: match.cp.cumWeight,
        mean: match.cp.mean,
        m2: match.cp.m2,
      };
      const proj = buildProjectedPoint(bar.time, st, cleanOrIv, match.idx, tau0);
      if (proj === null) continue;
      const cpDate = sessionKey(match.cp.time, 'EQUITY');
      const u1 = bandMaps.u1.get(cpDate) ?? proj.upper1;
      const l1 = bandMaps.l1.get(cpDate) ?? proj.lower1;
      const u2 = bandMaps.u2.get(cpDate) ?? proj.upper2;
      const l2 = bandMaps.l2.get(cpDate) ?? proj.lower2;
      const u25 = bandMaps.u25.get(cpDate) ?? proj.upper2_5;
      const l25 = bandMaps.l25.get(cpDate) ?? proj.lower2_5;
      const finalPt: InstitutionalAvwapProjectedPoint = {
        ...proj,
        upper1: u1,
        lower1: l1,
        upper2: u2,
        lower2: l2,
        upper2_5: u25,
        lower2_5: l25,
      };
      points[i] = finalPt;
      latestPoint = finalPt;
      if (startBarIndex < 0) {
        startBarIndex = i;
        effectiveAnchorTimeSec = bar.time;
      }
    }
    if (startBarIndex >= 0) {
      return {
        inRange: true,
        usesPreWindowSeed: false,
        effectiveAnchorTimeSec,
        startBarIndex,
        preWindowSeedUsed: null,
        points,
        latestPoint,
      };
    }
  }

  const firstBar = bars[0];
  if (firstBar === undefined) {
    return empty;
  }
  const firstBarDate = sessionKey(firstBar.time, 'EQUITY');
  const rawAnchorTime =
    input.anchorTimeSec !== null &&
    input.anchorTimeSec !== undefined &&
    Number.isFinite(input.anchorTimeSec) &&
    Math.abs(input.anchorTimeSec) <= MAX_TIME_SECONDS
      ? input.anchorTimeSec
      : null;
  const anchorEtDate =
    input.anchorDate !== undefined && input.anchorDate !== null && input.anchorDate.length >= 10
      ? input.anchorDate.slice(0, 10)
      : rawAnchorTime !== null
        ? sessionKey(rawAnchorTime, 'EQUITY')
        : null;

  // Daily server checkpoints alignment (preserves split/dividend adjustments exactly when bars overlap 1D)
  if (timeframe === '1D' && checkpoints.length > 0) {
    const cpByDate = new Map<string, { cp: InstitutionalAvwapWelfordCheckpoint; idx: number }>();
    for (let i = 0; i < checkpoints.length; i += 1) {
      const cp = checkpoints[i];
      if (cp === undefined) continue;
      cpByDate.set(sessionKey(cp.time, 'EQUITY'), { cp, idx: i });
    }
    const bandMaps = buildServerBandLookup(input.serverBandSeries);
    const points = new Array<InstitutionalAvwapProjectedPoint | null>(n).fill(null);
    let startBarIndex = -1;
    let effectiveAnchorTimeSec: number | null = null;
    let latestPoint: InstitutionalAvwapProjectedPoint | null = null;
    let tailState: WelfordState | null = null;
    let tailElapsed = 0;

    for (let i = 0; i < n; i += 1) {
      const bar = bars[i];
      if (bar === undefined) continue;
      const bDate = sessionKey(bar.time, 'EQUITY');
      const cpEntry = cpByDate.get(bDate);
      if (cpEntry !== undefined) {
        const st: WelfordState = {
          count: cpEntry.cp.count,
          cumWeight: cpEntry.cp.cumWeight,
          mean: cpEntry.cp.mean,
          m2: cpEntry.cp.m2,
        };
        const proj = buildProjectedPoint(bar.time, st, cleanOrIv, cpEntry.idx, tau0);
        if (proj === null) continue;
        const finalPt: InstitutionalAvwapProjectedPoint = {
          ...proj,
          upper1: bandMaps.u1.get(bDate) ?? proj.upper1,
          lower1: bandMaps.l1.get(bDate) ?? proj.lower1,
          upper2: bandMaps.u2.get(bDate) ?? proj.upper2,
          lower2: bandMaps.l2.get(bDate) ?? proj.lower2,
          upper2_5: bandMaps.u25.get(bDate) ?? proj.upper2_5,
          lower2_5: bandMaps.l25.get(bDate) ?? proj.lower2_5,
        };
        points[i] = finalPt;
        latestPoint = finalPt;
        tailState = st;
        tailElapsed = cpEntry.idx;
        if (startBarIndex < 0) {
          startBarIndex = i;
          effectiveAnchorTimeSec = bar.time;
        }
      } else if (tailState !== null && bar.time > (checkpoints[checkpoints.length - 1]?.time ?? 0)) {
        const px = resolveInstitutionalBarPrice(bar);
        const step: WelfordState =
          Number.isFinite(px) && px > 0 && bar.volume > 0 ? updateWelford(tailState, px, bar.volume).state : tailState;
        tailState = step;
        tailElapsed += 1;
        const proj = buildProjectedPoint(bar.time, step, cleanOrIv, tailElapsed, tau0);
        if (proj !== null) {
          points[i] = proj;
          latestPoint = proj;
        }
      }
    }
    if (startBarIndex >= 0) {
      return {
        inRange: true,
        usesPreWindowSeed: anchorEtDate !== null && anchorEtDate < firstBarDate,
        effectiveAnchorTimeSec,
        startBarIndex,
        preWindowSeedUsed: null,
        points,
        latestPoint,
      };
    }
  }

  let startBarIndex = -1;
  let preWindowSeedUsed: WelfordState | null = null;
  let elapsedBase = 0;

  const isInWindowByDate =
    anchorEtDate !== null && anchorEtDate >= firstBarDate;
  if (isInWindowByDate) {
    startBarIndex = bars.findIndex((b) => sessionKey(b.time, 'EQUITY') >= anchorEtDate);
  } else if (rawAnchorTime !== null && rawAnchorTime >= firstBar.time) {
    startBarIndex = bars.findIndex((b) => b.time >= rawAnchorTime);
  } else {
    const explicitSeed = toValidWelfordSeed(input.preWindowSeed);
    if (explicitSeed !== null) {
      preWindowSeedUsed = explicitSeed;
      startBarIndex = 0;
      elapsedBase =
        input.elapsedTradingDays !== undefined &&
        input.elapsedTradingDays !== null &&
        Number.isFinite(input.elapsedTradingDays) &&
        input.elapsedTradingDays >= 0
          ? Math.floor(input.elapsedTradingDays)
          : 0;
    } else if (checkpoints.length > 0) {
      let bestCp: InstitutionalAvwapWelfordCheckpoint | null = null;
      let bestIdx = -1;
      for (let i = 0; i < checkpoints.length; i += 1) {
        const cp = checkpoints[i];
        if (cp === undefined) continue;
        if (sessionKey(cp.time, 'EQUITY') < firstBarDate) {
          bestCp = cp;
          bestIdx = i;
        }
      }
      if (bestCp !== null) {
        preWindowSeedUsed = {
          count: bestCp.count,
          cumWeight: bestCp.cumWeight,
          mean: bestCp.mean,
          m2: bestCp.m2,
        };
        startBarIndex = 0;
        elapsedBase = bestIdx + 1;
      }
    }
  }

  if (startBarIndex < 0) {
    return empty;
  }

  let state: WelfordState = preWindowSeedUsed ?? INITIAL_WELFORD_STATE;
  const points = new Array<InstitutionalAvwapProjectedPoint | null>(n).fill(null);
  let effectiveAnchorTimeSec: number | null = null;
  let latestPoint: InstitutionalAvwapProjectedPoint | null = null;
  let prevDayKey: string | null = null;
  let elapsedDays = elapsedBase;

  for (let i = startBarIndex; i < n; i += 1) {
    const bar = bars[i];
    if (bar === undefined) continue;
    const dayKey = sessionKey(bar.time, 'EQUITY');
    if (prevDayKey !== null && dayKey !== prevDayKey) {
      elapsedDays += 1;
    }
    prevDayKey = dayKey;

    const px = resolveInstitutionalBarPrice(bar);
    if (Number.isFinite(px) && px > 0 && Number.isFinite(bar.volume) && bar.volume > 0) {
      state = updateWelford(state, px, bar.volume).state;
    }

    const pt = buildProjectedPoint(bar.time, state, cleanOrIv, elapsedDays, tau0);
    if (pt !== null) {
      points[i] = pt;
      latestPoint = pt;
      if (effectiveAnchorTimeSec === null) {
        effectiveAnchorTimeSec = bar.time;
      }
    }
  }

  return {
    inRange: effectiveAnchorTimeSec !== null,
    usesPreWindowSeed: preWindowSeedUsed !== null,
    effectiveAnchorTimeSec,
    startBarIndex: effectiveAnchorTimeSec !== null ? bars.findIndex((b) => b.time === effectiveAnchorTimeSec) : -1,
    preWindowSeedUsed,
    points,
    latestPoint,
  };
}
