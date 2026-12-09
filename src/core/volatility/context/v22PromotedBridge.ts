import type { Bar } from '../../types.js';
import { isValidVolatilityUtcSec, toDtoNullable, TRADING_DAYS_PER_YEAR, type VolatilityUniverse } from '../types.js';
import {
  V22_GAUSS_QUANTILES,
  buildV22CleanFeatureVector,
  classifyVrpV2Regime,
  computeSymbolLogVarLevel,
  extractV22IntradayFeatures9,
  predictV22BgkEodTouch,
  predictV22GaussCones,
  predictV22VolForecast,
  sanitizePositiveIv,
  type V22DailyRv,
  type V22GaussCones,
  type V22OratsLag1,
  type V22VolForecast,
  type V22VrpRegime,
} from '../v22PromotedEngine.js';
import {
  V22_PRE_HOLDOUT_2026_05_28,
  V22_PRODUCTION_2026_11_24,
  type V22PromotedSnapshot,
} from '../v22PromotedSnapshots.js';
import { V22_PRE_HOLDOUT_SYMBOL_LEVELS, V22_PRODUCTION_SYMBOL_LEVELS } from './v22PromotedSymbolLevels.js';

export type V22SampleQualityBadge = string;

export interface V22PromotedDtoInput {
  readonly forecast: V22VolForecast;
  readonly cones: V22GaussCones;
  readonly bgkZeroEodTouch: number;
  readonly regimeLabel: V22VrpRegime;
  readonly asOfUtc: number;
  readonly stalenessFlag: boolean;
  readonly sampleQualityBadge: V22SampleQualityBadge;
  readonly snapshot: V22PromotedSnapshot;
}

export interface V22PromotedDto {
  /** Forecast in unannualized variance per trading session. */
  readonly value: number | null;
  /** GAUSS p05 and p95 in the spot's price units. */
  readonly uncertainty_band: readonly [number, number] | null;
  readonly gauss_quantiles: readonly {
    readonly probability: number;
    readonly log_return: number | null;
    readonly price: number | null;
  }[];
  /** Unit-interval probability of a one-sided EOD barrier touch. */
  readonly bgk_zero_eod_p_touch: number | null;
  readonly regime_label: V22VrpRegime;
  readonly as_of_utc: number;
  readonly pit_lag_policy: 'NEXT_SESSION_OPEN_T_LAG1';
  readonly staleness_flag: boolean;
  readonly sample_quality_badge: V22SampleQualityBadge;
  readonly model_version: string;
  readonly governance: {
    readonly stage: 'PROMOTED_SEALED_HOLDOUT';
    readonly reportSha256: string;
    readonly manifestSha256: string;
  };
}

export function toV22PromotedDto(input: V22PromotedDtoInput): V22PromotedDto {
  if (!isValidVolatilityUtcSec(input.asOfUtc)) throw new RangeError('Expected integer UTC seconds');
  if (!isValidVolatilityUtcSec(input.snapshot.calibratedThroughUtcSec)
      || input.asOfUtc < input.snapshot.calibratedThroughUtcSec) {
    throw new RangeError('Snapshot is outside the requested PIT vintage');
  }
  return encodeV22PromotedDto(input);
}

function encodeV22PromotedDto(input: V22PromotedDtoInput): V22PromotedDto {
  const quantiles = V22_GAUSS_QUANTILES.map(probability => {
    const index = input.cones.quantiles.indexOf(probability);
    return {
      probability, log_return: toDtoNullable(input.cones.logReturnQuantiles[index] ?? Number.NaN),
      price: toDtoNullable(input.cones.priceLevels[index] ?? Number.NaN),
    };
  });
  const low = quantiles[0]?.price;
  const high = quantiles.at(-1)?.price;
  return {
    value: toDtoNullable(input.forecast.dailyVarianceForecast),
    uncertainty_band: typeof low === 'number' && typeof high === 'number' ? [low, high] : null,
    gauss_quantiles: quantiles,
    bgk_zero_eod_p_touch: toDtoNullable(input.bgkZeroEodTouch),
    regime_label: input.regimeLabel,
    as_of_utc: input.asOfUtc,
    pit_lag_policy: 'NEXT_SESSION_OPEN_T_LAG1',
    staleness_flag: input.stalenessFlag,
    sample_quality_badge: input.sampleQualityBadge,
    model_version: input.snapshot.modelVersion,
    governance: {
      stage: 'PROMOTED_SEALED_HOLDOUT',
      reportSha256: input.snapshot.reportSha256,
      manifestSha256: input.snapshot.manifestSha256,
    },
  };
}

export type V22PromotedBundleStatus =
  | 'VALID' | 'DEGRADED' | 'PRE_HOLDOUT_ABSTAIN'
  | 'INSUFFICIENT_HISTORY' | 'NOT_SUPPORTED' | 'UNAVAILABLE';

export type V22PromotedVintageKey = 'V22_PRE_HOLDOUT_2026_05_28' | 'V22_PRODUCTION_2026_11_24';

export interface V22PromotedBundleDto {
  readonly h2: V22PromotedDto;
  readonly h5: V22PromotedDto;
  readonly symbolLogVarLevel: number | null;
  readonly status: V22PromotedBundleStatus;
  readonly reasonCode: string;
  readonly universe: VolatilityUniverse;
  readonly asOfUtc: number;
  readonly vintageKey: V22PromotedVintageKey | null;
  readonly regimeLabel: V22VrpRegime;
  /** Upper barrier at spot × exp(1.0 × horizon sigma). */
  readonly bgkBarrierSigmaMultiplier: 1.0;
}

export interface V22RthSession {
  readonly open: number;
  readonly close: number;
}

export interface V22EffectiveOrats extends V22OratsLag1 {
  /** Opening timestamp of the NYSE session immediately after the provider trade date. */
  readonly effectiveAtUtcSec: number;
}

export interface V22PromotedRuntimeInput {
  readonly symbol?: string;
  readonly symbolLogVarLevelOverride?: number;
  readonly asOfUtc: number;
  readonly universe: VolatilityUniverse;
  readonly spot: number;
  readonly bars5m: readonly Bar[];
  readonly dailyBars: readonly Bar[];
  /** Ascending exchange sessions, including missing sessions and any early closes. */
  readonly calendar: readonly V22RthSession[];
  readonly oratsHistory: readonly V22EffectiveOrats[];
  readonly ivAgeSessions: number | null;
  readonly stalenessFlag?: boolean;
}

const NAN = Number.NaN;
const BAR_SECONDS = 300;
const DAY_SECONDS = 86_400;
const BGK_BARRIER_SIGMA_MULTIPLIER = 1.0;
const MISSING_RV: V22DailyRv = Object.freeze({
  rv5mIntraday: NAN, bv5m: NAN, rOvernightSq: NAN, rv5mTotal: NAN,
  jump5m: NAN, closeReturn: NAN, rsPlus: NAN, rsMinus: NAN,
});
const MISSING_ORATS: V22OratsLag1 = {
  orIvXern20dDec: NAN, contango: NAN, rSlp30: NAN, skewing: NAN,
};
const MISSING_FORECAST: V22VolForecast = {
  dailyVarianceForecast: NAN, horizonVarianceForecast: NAN, horizonSigma: NAN, annualizedVol: NAN,
};

function positive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isValidRthCalendar(calendar: readonly V22RthSession[]): boolean {
  let previousClose = 0;
  for (const { open, close } of calendar) {
    if (!isValidVolatilityUtcSec(open) || !isValidVolatilityUtcSec(close)
        || open < previousClose || open >= close) return false;
    previousClose = close;
  }
  return true;
}

function logReturn(close: number, open: number): number {
  return positive(close) && positive(open) ? Math.log(close) - Math.log(open) : NAN;
}

function indexBars(bars: readonly Bar[], keyFor: (time: number) => number): ReadonlyMap<number, Bar | null> {
  const index = new Map<number, Bar | null>();
  for (const bar of bars) {
    if (!isValidVolatilityUtcSec(bar.time)) continue;
    const key = keyFor(bar.time);
    index.set(key, index.has(key) ? null : bar);
  }
  return index;
}

function rollupSession(
  bars: ReadonlyMap<number, Bar | null>,
  session: V22RthSession,
  previousClose: number,
): V22DailyRv {
  const count = (session.close - session.open) / BAR_SECONDS;
  if (!Number.isInteger(count) || count < 2) return MISSING_RV;
  const openingPrice = bars.get(session.open)?.open ?? NAN;
  let priorPrice = openingPrice;
  let priorReturn = 0;
  let rsPlus = 0;
  let rsMinus = 0;
  let adjacentProducts = 0;
  for (let time = session.open; time < session.close; time += BAR_SECONDS) {
    const close = bars.get(time)?.close ?? NAN;
    const change = logReturn(close, priorPrice);
    if (!Number.isFinite(change)) return MISSING_RV;
    if (change >= 0) rsPlus += change ** 2;
    else rsMinus += change ** 2;
    adjacentProducts += Math.abs(change * priorReturn);
    priorReturn = change;
    priorPrice = close;
  }
  const rv5mIntraday = rsPlus + rsMinus;
  const bv5m = (Math.PI / 2) * (count / (count - 1)) * adjacentProducts;
  const rOvernightSq = logReturn(openingPrice, previousClose) ** 2;
  return {
    rv5mIntraday, bv5m, rOvernightSq, rsPlus, rsMinus,
    rv5mTotal: rv5mIntraday + rOvernightSq,
    jump5m: Math.max(rv5mIntraday - bv5m, 0),
    closeReturn: logReturn(priorPrice, previousClose),
  };
}

/**
 * One row per supplied closed session. Bars carry opening timestamps.
 * Intraday and daily prices must share the caller's causal adjustment basis.
 */
export function aggregateRth5mSessionsToV22DailyRv(
  bars5m: readonly Bar[],
  dailyBars: readonly Bar[],
  calendar: readonly V22RthSession[],
): readonly V22DailyRv[] {
  if (!isValidRthCalendar(calendar)) throw new RangeError('Expected ordered RTH bounds in UTC seconds');
  const intraday = indexBars(bars5m, time => time);
  const daily = indexBars(dailyBars, time => Math.floor(time / DAY_SECONDS));
  let previousClose = NAN;
  return calendar.map(session => {
    const row = rollupSession(intraday, session, previousClose);
    const intradayClose = intraday.get(session.close - BAR_SECONDS)?.close ?? NAN;
    const dailyClose = daily.get(Math.floor(session.open / DAY_SECONDS))?.close ?? NAN;
    // Both are actual closes for this session. Never carry a close across a gap.
    previousClose = positive(intradayClose) ? intradayClose : dailyClose;
    return row;
  });
}

/** ORATS is effective at the matching session open; each RV window ends at that session's close. */
export function computeV22LogVrp20dSeries(
  rows: readonly V22DailyRv[],
  alignedIvXern20dDec: readonly number[],
): readonly number[] {
  return rows.map((_, index) => {
    const iv = sanitizePositiveIv(alignedIvXern20dDec[index] ?? NAN);
    if (!Number.isFinite(iv) || index < 19) return NAN;
    const values = rows.slice(index - 19, index + 1).map(row => row.rv5mTotal);
    if (!values.every(positive)) return NAN;
    const meanRv = values.reduce((sum, value) => sum + value / 20, 0);
    return positive(meanRv) ? 2 * Math.log(iv) - Math.log(TRADING_DAYS_PER_YEAR) - Math.log(meanRv) : NAN;
  });
}

function horizonDto(
  snapshot: V22PromotedSnapshot,
  forecast: V22VolForecast,
  input: V22PromotedRuntimeInput,
  regimeLabel: V22VrpRegime,
  stalenessFlag: boolean,
  sampleQualityBadge: V22SampleQualityBadge,
): V22PromotedDto {
  const { spot, asOfUtc } = input;
  const sigma = forecast.horizonSigma;
  const barrier = positive(spot) && positive(sigma)
    ? spot * Math.exp(BGK_BARRIER_SIGMA_MULTIPLIER * sigma) : NAN;
  return encodeV22PromotedDto({
    forecast, snapshot, asOfUtc, regimeLabel, stalenessFlag, sampleQualityBadge,
    cones: predictV22GaussCones(spot, sigma),
    bgkZeroEodTouch: predictV22BgkEodTouch(spot, barrier, sigma, snapshot.horizon),
  });
}

export function evaluateV22PromotedVolatility(input: V22PromotedRuntimeInput): V22PromotedBundleDto {
  const { asOfUtc, universe } = input;
  if (!isValidVolatilityUtcSec(asOfUtc)) throw new RangeError('Expected integer UTC seconds');
  const preHoldout = asOfUtc < V22_PRE_HOLDOUT_2026_05_28[2].calibratedThroughUtcSec;
  const production = asOfUtc >= V22_PRODUCTION_2026_11_24[2].calibratedThroughUtcSec;
  const snapshots = production ? V22_PRODUCTION_2026_11_24 : V22_PRE_HOLDOUT_2026_05_28;
  const vintageKey = preHoldout || universe === 'BYMA_LITE' ? null
    : production ? 'V22_PRODUCTION_2026_11_24' : 'V22_PRE_HOLDOUT_2026_05_28';

  const bundle = (
    status: V22PromotedBundleStatus,
    reasonCode: string,
    sampleQualityBadge: V22SampleQualityBadge,
    stalenessFlag: boolean,
    symbolLogVarLevel = NAN,
    regimeLabel: V22VrpRegime = 'UNAVAILABLE',
    h2 = MISSING_FORECAST,
    h5 = MISSING_FORECAST,
  ): V22PromotedBundleDto => ({
    status, reasonCode, universe, asOfUtc, vintageKey, regimeLabel,
    symbolLogVarLevel: toDtoNullable(symbolLogVarLevel),
    bgkBarrierSigmaMultiplier: BGK_BARRIER_SIGMA_MULTIPLIER,
    h2: horizonDto(snapshots[2], h2, input, regimeLabel, stalenessFlag, sampleQualityBadge),
    h5: horizonDto(snapshots[5], h5, input, regimeLabel, stalenessFlag, sampleQualityBadge),
  });

  if (universe === 'BYMA_LITE') return bundle('NOT_SUPPORTED', 'BYMA_LITE', 'NOT_SUPPORTED', true);
  if (preHoldout) return bundle('PRE_HOLDOUT_ABSTAIN', 'BEFORE_FIRST_VINTAGE', 'ABSTAIN', true);

  if (!isValidRthCalendar(input.calendar)) return bundle('UNAVAILABLE', 'INVALID_RTH_CALENDAR', 'UNAVAILABLE', true);
  const calendar = input.calendar.filter(session => session.close <= asOfUtc);
  const rows = aggregateRth5mSessionsToV22DailyRv(input.bars5m, input.dailyBars, calendar);
  const override = input.symbolLogVarLevelOverride;
  let level: number;
  if (override !== undefined) {
    if (!Number.isFinite(override)) {
      return bundle('NOT_SUPPORTED', 'SYMBOL_LEVEL_UNAVAILABLE', 'NOT_SUPPORTED', true);
    }
    level = override;
  } else if (input.symbol !== undefined) {
    const frozenLevels = production ? V22_PRODUCTION_SYMBOL_LEVELS : V22_PRE_HOLDOUT_SYMBOL_LEVELS;
    const frozen = frozenLevels[input.symbol.trim().toUpperCase()];
    if (typeof frozen !== 'number' || !Number.isFinite(frozen)) {
      return bundle('NOT_SUPPORTED', 'SYMBOL_LEVEL_UNAVAILABLE', 'NOT_SUPPORTED', true);
    }
    level = frozen;
  } else {
    const calibrationClose = snapshots[2].calibratedThroughUtcSec;
    const frozenHistory = rows.flatMap((row, index) => {
      const session = calendar[index];
      return session !== undefined && session.close <= calibrationClose ? [row.rv5mTotal] : [];
    });
    level = computeSymbolLogVarLevel(frozenHistory);
  }
  const intraday = extractV22IntradayFeatures9(rows);
  const latestSession = calendar.at(-1);
  if (!intraday.every(Number.isFinite) || latestSession === undefined) {
    return bundle('INSUFFICIENT_HISTORY', 'MISSING_RV_HISTORY', 'INSUFFICIENT', true, level);
  }
  if (!Number.isFinite(level)) {
    return bundle('NOT_SUPPORTED', 'SYMBOL_LEVEL_UNAVAILABLE', 'NOT_SUPPORTED', true);
  }

  if (input.stalenessFlag === true || (input.ivAgeSessions !== null && input.ivAgeSessions > 1)) {
    return bundle('DEGRADED', 'STALE_ORATS', 'STALE', true, level);
  }
  const byOpen = new Map<number, V22EffectiveOrats | null>();
  for (const row of input.oratsHistory) {
    const effective = row.effectiveAtUtcSec;
    if (isValidVolatilityUtcSec(effective) && effective <= asOfUtc) {
      byOpen.set(effective, byOpen.has(effective) ? null : row);
    }
  }
  const currentOrats = byOpen.get(latestSession.open);
  if (currentOrats === null || currentOrats === undefined || input.ivAgeSessions !== 1) {
    return bundle('DEGRADED', 'ORATS_LAG1_UNAVAILABLE', 'UNAVAILABLE', true, level);
  }
  const aligned = calendar.map(session => byOpen.get(session.open) ?? MISSING_ORATS);
  const logVrp = computeV22LogVrp20dSeries(rows, aligned.map(row => row.orIvXern20dDec));
  const regime = classifyVrpV2Regime(logVrp, aligned.map(row => row.contango), 40).regime.at(-1) ?? 'UNAVAILABLE';
  const features = buildV22CleanFeatureVector(intraday, currentOrats);
  if (!features.every(Number.isFinite)) {
    return bundle('DEGRADED', 'MISSING_ORATS_FEATURES', 'UNAVAILABLE', true, level, regime);
  }

  const h2 = predictV22VolForecast(features, level, snapshots[2]);
  const h5 = predictV22VolForecast(features, level, snapshots[5]);
  if (!positive(h2.horizonSigma) || !positive(h5.horizonSigma)) {
    return bundle('UNAVAILABLE', 'NON_FINITE_FORECAST', 'UNAVAILABLE', true, level, regime, MISSING_FORECAST, MISSING_FORECAST);
  }
  if (!positive(input.spot)) {
    return bundle('DEGRADED', 'MISSING_SPOT', 'UNAVAILABLE', false, level, regime, h2, h5);
  }
  return bundle('VALID', 'OK', 'VALID', false, level, regime, h2, h5);
}

