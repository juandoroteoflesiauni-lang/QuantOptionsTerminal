import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Bar } from '../src/core/types.js';
import { getMarketParts } from '../src/core/sessions.js';
import { usHistoricalSession, type UsSession } from '../src/core/usHistorical.js';
import {
  V22_PRE_HOLDOUT_2026_05_28,
  V22_PRODUCTION_2026_11_24,
  V22_PRODUCTION_SYMBOL_LEVELS,
  aggregateRth5mSessionsToV22DailyRv,
  computeV22LogVrp20dSeries,
  evaluateV22PromotedVolatility,
  predictV22GaussCones,
  predictV22VolForecast,
  toV22PromotedDto,
  type V22DailyRv,
  type V22PromotedBundleDto,
  type V22PromotedDto,
  type V22PromotedDtoInput,
  type V22SampleQualityBadge,
  type V22PromotedRuntimeInput,
} from '../src/core/volatility/index.js';
import { loadBars } from '../src/data/loader.js';
import { resolveFmpConfig } from '../src/server/fmpClient.js';
import {
  toV22PromotedDto as toSealedDto,
  type V22PromotedDto as SealedDto,
  type V22PromotedDtoInput as SealedInput,
  type V22SampleQualityBadge as SealedBadge,
} from '../promotions/v2_2_bundle_shot/06_ui_dto_contract.js';
import type { FetchFn } from '../src/data/types.js';
import { ArgentinaMarketRuntime } from '../src/server/argentinaMarketLoader.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime, type TerminalSnapshotResponse } from '../src/server/marketRuntime.js';
import { OratsHybridClient } from '../src/server/oratsHybridClient.js';

type ExpectedCase = Pick<V22PromotedBundleDto, 'status' | 'reasonCode' | 'vintageKey' | 'symbolLogVarLevel' | 'regimeLabel'>
  & { readonly stalenessFlag: boolean; readonly sampleQualityBadge: string };
type BarTuple = readonly [number, number, number];
type FixtureRv = { readonly [K in keyof Required<V22DailyRv>]: number | null };
interface ForecastOracle {
  readonly dailyVarianceForecast: number;
  readonly horizonSigma: number;
  readonly annualizedVol: number;
  readonly gauss: V22PromotedDto['gauss_quantiles'];
  readonly bgk: number;
}

type ForecastPair = Readonly<Record<2 | 5, ForecastOracle>>;

interface Fixture {
  readonly calendar: V22PromotedRuntimeInput['calendar'];
  readonly bars: readonly BarTuple[];
  readonly dailyBars: readonly BarTuple[];
  readonly oratsHistory: V22PromotedRuntimeInput['oratsHistory'];
  readonly rollup: readonly FixtureRv[];
  readonly gapRollup: readonly FixtureRv[];
  readonly missingBar: number;
  readonly missingSession: V22PromotedRuntimeInput['calendar'][number];
  readonly logVrp: readonly (number | null)[];
  readonly cases: Readonly<Record<string, {
    readonly input: Pick<V22PromotedRuntimeInput, 'asOfUtc' | 'universe' | 'ivAgeSessions' | 'stalenessFlag'>
      & { readonly missing: boolean; readonly short: boolean };
    readonly expected: ExpectedCase;
    readonly forecasts: ForecastPair | null;
  }>>;
  readonly bgk1Sigma: { readonly 2: number; readonly 5: number };
  readonly zeroDto: number;
  readonly quantiles: readonly number[];
  readonly postCalibration: {
    readonly asOfUtc: number;
    readonly calendar: V22PromotedRuntimeInput['calendar'];
    readonly bars: readonly BarTuple[];
    readonly dailyBars: readonly BarTuple[];
    readonly oratsHistory: V22PromotedRuntimeInput['oratsHistory'];
    readonly forecasts: ForecastPair;
    readonly level: number;
    readonly regimes: readonly {
      readonly iv: number;
      readonly contango: number;
      readonly depth: number;
      readonly expectedRegime: V22PromotedBundleDto['regimeLabel'];
      readonly featureVector: readonly number[];
      readonly forecasts: ForecastPair;
    }[];
    readonly knownSymbol: string;
    readonly unsupportedSymbol: string;
    readonly knownStatus: V22PromotedBundleDto['status'];
    readonly unsupportedStatus: V22PromotedBundleDto['status'];
    readonly unsupportedReason: string;
    readonly regimeLabel: V22PromotedBundleDto['regimeLabel'];
    readonly overflow: {
      readonly level: number;
      readonly finiteHorizon: 2 | 5;
      readonly orIvXern20dDec: number;
      readonly featureVector: readonly number[];
      readonly status: V22PromotedBundleDto['status'];
      readonly reasonCode: string;
      readonly h2: null;
      readonly h5: null;
    };
  };
}

const fixturePath = 'fixtures/v22_runtime_bridge_reference.json';
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as Fixture;
const numericToken = /(?:^|[:,[])\s*(?:NaN|[-+]?Infinity|undefined|-0)(?=\s*[,}\]]|$)/;

function bar([time, open, close]: BarTuple): Bar {
  return Object.freeze({ time, open, close, low: Math.min(open, close), high: Math.max(open, close), volume: 2_000 });
}

const bars5m = Object.freeze(fixture.bars.map(bar));
const dailyBars = Object.freeze(fixture.dailyBars.map(bar));
const calendar = Object.freeze(fixture.calendar.map(row => Object.freeze(row)));
const oratsHistory = Object.freeze(fixture.oratsHistory.map(row => Object.freeze(row)));

function compareMetric(actual: number | null | undefined, expected: number | null, message: string): void {
  if (expected === null) {
    expect(actual === null || Number.isNaN(actual), message).toBe(true);
  } else {
    expect(typeof actual, message).toBe('number');
    const magnitude = Math.abs(expected);
    const tolerance = magnitude > 0 && magnitude < 1e-3 ? magnitude * 1e-9 : 1e-9;
    expect(Math.abs(Number(actual) - expected), message).toBeLessThanOrEqual(tolerance);
  }
}

function compareHorizon(dto: V22PromotedDto, expected: ForecastOracle, horizon: 2 | 5): void {
  const daily = dto.value;
  expect(daily).not.toBeNull();
  compareMetric(daily, expected.dailyVarianceForecast, 'daily variance');
  compareMetric(daily === null ? null : Math.sqrt(daily * horizon), expected.horizonSigma, 'horizon sigma');
  compareMetric(daily === null ? null : Math.sqrt(daily * 252), expected.annualizedVol, 'annualized volatility');
  compareMetric(dto.bgk_zero_eod_p_touch, expected.bgk, 'BGK_ZERO EOD');
  expect(dto.gauss_quantiles).toHaveLength(expected.gauss.length);
  for (const [index, quantile] of expected.gauss.entries()) {
    const actual = dto.gauss_quantiles[index];
    expect(actual?.probability).toBe(quantile.probability);
    compareMetric(actual?.log_return, quantile.log_return, 'GAUSS log return');
    compareMetric(actual?.price, quantile.price, 'GAUSS price');
  }
}

function compareRollup(actual: readonly V22DailyRv[], expected: readonly FixtureRv[]): void {
  expect(actual).toHaveLength(expected.length);
  for (const [index, row] of expected.entries()) {
    for (const key of Object.keys(row) as (keyof FixtureRv)[]) {
      compareMetric(actual[index]?.[key], row[key], 'session ' + String(index) + ': ' + key);
    }
  }
}

function expectNoMetrics(horizon: V22PromotedDto): void {
  expect(horizon.value).toBeNull();
  expect(horizon.bgk_zero_eod_p_touch).toBeNull();
  expect(horizon.uncertainty_band).toBeNull();
  expect(horizon.gauss_quantiles).toEqual(
    fixture.quantiles.map(probability => ({ probability, log_return: null, price: null })),
  );
}

function postCalibrationInput(symbol: string, depth?: number): V22PromotedRuntimeInput {
  const test = fixture.postCalibration;
  return {
    symbol, asOfUtc: test.asOfUtc, universe: 'US_INDEX', spot: 100,
    calendar: depth === undefined ? test.calendar : test.calendar.slice(-depth),
    bars5m: test.bars.map(bar), dailyBars: test.dailyBars.map(bar),
    oratsHistory: test.oratsHistory, ivAgeSessions: 1,
  };
}

describe('v2-2 promoted runtime bridge', () => {
  it('preserves the sealed DTO types and exact serialized values at the boundary', () => {
    expectTypeOf<V22PromotedDto>().toEqualTypeOf<SealedDto>();
    expectTypeOf<V22PromotedDtoInput>().toEqualTypeOf<SealedInput>();
    expectTypeOf<V22SampleQualityBadge>().toEqualTypeOf<SealedBadge>();
    const snapshot = V22_PRE_HOLDOUT_2026_05_28[2];
    for (const sigma of [0.1, Number.NaN]) {
      const input: V22PromotedDtoInput = {
        forecast: { dailyVarianceForecast: -0, horizonVarianceForecast: Number.NaN, horizonSigma: sigma, annualizedVol: Number.NaN },
        cones: predictV22GaussCones(100, sigma), bgkZeroEodTouch: Number.POSITIVE_INFINITY,
        regimeLabel: 'UNAVAILABLE', asOfUtc: snapshot.calibratedThroughUtcSec,
        stalenessFlag: true, sampleQualityBadge: 'ABSTAIN', snapshot,
      };
      expect(toV22PromotedDto(input)).toStrictEqual(toSealedDto(input));
      expect(JSON.stringify(toV22PromotedDto(input))).toBe(JSON.stringify(toSealedDto(input)));
    }
  });

  it('uses frozen production levels with 25 post-calibration sessions and distinguishes unsupported symbols', () => {
    const test = fixture.postCalibration;
    const supported = postCalibrationInput(test.knownSymbol.toLowerCase(), 25);
    const frozenLevel = V22_PRODUCTION_SYMBOL_LEVELS[test.knownSymbol];
    if (frozenLevel === undefined) throw new Error('Missing approved QQQ production level');
    const known = evaluateV22PromotedVolatility(supported);
    expect(known).toMatchObject({ status: test.knownStatus, symbolLogVarLevel: frozenLevel, regimeLabel: 'UNAVAILABLE' });
    expect(frozenLevel).toBe(test.level);
    compareHorizon(known.h2, test.forecasts[2], 2);
    compareHorizon(known.h5, test.forecasts[5], 5);
    const unknown = evaluateV22PromotedVolatility({ ...supported, symbol: test.unsupportedSymbol });
    expect(unknown).toMatchObject({ status: test.unsupportedStatus, reasonCode: test.unsupportedReason, symbolLogVarLevel: null });
    expectNoMetrics(unknown.h2);
    expectNoMetrics(unknown.h5);
    expect(evaluateV22PromotedVolatility({
      ...supported, symbolLogVarLevelOverride: -9,
    }).symbolLogVarLevel).toBe(-9);
  });

  it('rejects a named symbol outside US_FULL at calibration close despite 30 sessions of valid history', () => {
    const asOfUtc = V22_PRODUCTION_2026_11_24[2].calibratedThroughUtcSec;
    const input = {
      asOfUtc, universe: 'US_INDEX' as const, spot: 100, bars5m, dailyBars,
      calendar: calendar.filter(session => session.close <= asOfUtc).slice(-30), oratsHistory, ivAgeSessions: 1,
    };
    expect(input.calendar).toHaveLength(30);
    expect(evaluateV22PromotedVolatility(input).status).toBe('VALID');
    const unknown = evaluateV22PromotedVolatility({ ...input, symbol: 'UNSUPPORTED_TICKER' });
    expect(unknown).toMatchObject({ status: 'NOT_SUPPORTED', reasonCode: 'SYMBOL_LEVEL_UNAVAILABLE' });
    expectNoMetrics(unknown.h2);
    expectNoMetrics(unknown.h5);
  });

  it.each([Number.NaN, Infinity, -Infinity])('fails closed for a nonfinite override %s', override => {
    const out = evaluateV22PromotedVolatility({
      ...postCalibrationInput('QQQ'), symbolLogVarLevelOverride: override,
    });
    expect(out).toMatchObject({ status: 'NOT_SUPPORTED', reasonCode: 'SYMBOL_LEVEL_UNAVAILABLE', symbolLogVarLevel: null });
    expectNoMetrics(out.h2);
    expectNoMetrics(out.h5);
  });

  it.each(fixture.postCalibration.regimes)('matches the independent forecast and $expectedRegime regime', test => {
    const post = fixture.postCalibration;
    const input = postCalibrationInput(post.knownSymbol);
    const last = input.oratsHistory.at(-1);
    if (last === undefined) throw new Error('Missing oracle history');
    const out = evaluateV22PromotedVolatility({
      ...input, oratsHistory: [
        ...input.oratsHistory.slice(-test.depth, -1),
        { ...last, orIvXern20dDec: test.iv, contango: test.contango },
      ],
    });
    expect(out).toMatchObject({ status: 'VALID', regimeLabel: test.expectedRegime, symbolLogVarLevel: post.level });
    for (const [horizon, dto] of [[2, out.h2], [5, out.h5]] as const) {
      const expected = test.forecasts[horizon];
      compareHorizon(dto, expected, horizon);
      const forecast = predictV22VolForecast(test.featureVector, post.level, V22_PRODUCTION_2026_11_24[horizon]);
      compareMetric(forecast.dailyVarianceForecast, expected.dailyVarianceForecast, 'engine daily variance');
      compareMetric(forecast.horizonSigma, expected.horizonSigma, 'engine horizon sigma');
      compareMetric(forecast.annualizedVol, expected.annualizedVol, 'engine annualized volatility');
    }
  });

  it('classifies causal VRP from history and rejects ambiguous effective ORATS observations and invalid bounds', () => {
    const test = fixture.postCalibration;
    const input = { ...postCalibrationInput(test.knownSymbol), symbolLogVarLevelOverride: -9 };
    const result = evaluateV22PromotedVolatility(input);
    expect(result.regimeLabel).toBe(test.regimeLabel);
    expect(result.regimeLabel).not.toBe('UNAVAILABLE');
    const latest = input.oratsHistory.at(-1);
    if (latest === undefined) throw new Error('Missing test observation');
    const duplicate = evaluateV22PromotedVolatility({
      ...input, oratsHistory: [...input.oratsHistory, { ...latest, contango: -0.1 }],
    });
    expect(duplicate).toMatchObject({ status: 'DEGRADED', reasonCode: 'ORATS_LAG1_UNAVAILABLE' });
    expectNoMetrics(duplicate.h2);
    const invalid = [{ open: input.asOfUtc * 1_000, close: input.asOfUtc * 1_000 + 300 }];
    expect(evaluateV22PromotedVolatility({ ...input, calendar: invalid })).toMatchObject({
      status: 'UNAVAILABLE', reasonCode: 'INVALID_RTH_CALENDAR',
    });
    expect(() => aggregateRth5mSessionsToV22DailyRv(input.bars5m, input.dailyBars, invalid)).toThrow(RangeError);
  });

  it('clears both forecast horizons when just one inference underflows', () => {
    const { knownSymbol, overflow } = fixture.postCalibration;
    const input = postCalibrationInput(knownSymbol);
    const finite = overflow.finiteHorizon;
    const other = finite === 2 ? 5 : 2;
    expect(predictV22VolForecast(overflow.featureVector, overflow.level, V22_PRODUCTION_2026_11_24[finite])
      .horizonSigma).toBeGreaterThan(0);
    expect(predictV22VolForecast(overflow.featureVector, overflow.level, V22_PRODUCTION_2026_11_24[other])
      .horizonSigma).toBeNaN();
    const out = evaluateV22PromotedVolatility({
      ...input, symbolLogVarLevelOverride: overflow.level,
      oratsHistory: input.oratsHistory.map((row, i) => i === input.oratsHistory.length - 1
        ? { ...row, orIvXern20dDec: overflow.orIvXern20dDec } : row),
    });
    expect(out).toMatchObject({ status: overflow.status, reasonCode: overflow.reasonCode,
      h2: { value: overflow.h2 }, h5: { value: overflow.h5 } });
    expectNoMetrics(out.h2);
    expectNoMetrics(out.h5);
  });
  it('reproduces the Python stdlib fixture byte for byte in a temporary directory', () => {
    const temp = mkdtempSync(join(tmpdir(), 'qot-v22-bridge-'));
    const out = join(temp, 'reference.json');
    const args = ['tools/gen_v22_runtime_bridge_fixture.py', '--out', out];
    try {
      execFileSync('python', args, { stdio: 'pipe' });
      execFileSync('python', [...args, '--check'], { stdio: 'pipe' });
      expect(readFileSync(out).equals(readFileSync(fixturePath))).toBe(true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('reproduces all RV components, preserves missing sessions and uses only the previous close', () => {
    const rows = aggregateRth5mSessionsToV22DailyRv(bars5m, dailyBars, calendar);
    compareRollup(rows, fixture.rollup);
    const { missingBar, missingSession } = fixture;
    const gapped = bars5m.filter(b => b.time !== missingBar && !(b.time >= missingSession.open && b.time < missingSession.close));
    const gappedDaily = dailyBars.filter(b => Math.floor(b.time / 86_400) !== Math.floor(missingSession.open / 86_400));
    compareRollup(aggregateRth5mSessionsToV22DailyRv(gapped, gappedDaily, calendar), fixture.gapRollup);
    const premiums = computeV22LogVrp20dSeries(rows, oratsHistory.map(row => row.orIvXern20dDec));
    for (const [index, expected] of fixture.logVrp.entries()) compareMetric(premiums[index], expected, 'VRP ' + String(index));
    const withoutIv = computeV22LogVrp20dSeries(rows, oratsHistory.map((row, i) => i === 35 ? -1 : row.orIvXern20dDec));
    expect(withoutIv[35]).toBeNaN();
    expect(withoutIv[36]).toBe(premiums[36]);
  });

  it.each(Object.entries(fixture.cases))('matches the independent %s state and 1-sigma BGK', (_name, entry) => {
    const { input, expected } = entry;
    const limited = input.short ? calendar.slice(0, 16) : calendar;
    const orats = input.missing ? oratsHistory.map(row => ({ ...row, skewing: Number.NaN })) : oratsHistory;
    const result = evaluateV22PromotedVolatility({
      ...input, spot: 100, bars5m, dailyBars, calendar: limited, oratsHistory: orats,
    });
    expect(result).toMatchObject({
      status: expected.status, reasonCode: expected.reasonCode, vintageKey: expected.vintageKey,
      regimeLabel: expected.regimeLabel, bgkBarrierSigmaMultiplier: 1, asOfUtc: input.asOfUtc,
    });
    compareMetric(result.symbolLogVarLevel, expected.symbolLogVarLevel, 'frozen level');
    if (expected.symbolLogVarLevel === null) expect(result.symbolLogVarLevel).toBeNull();
    for (const [horizon, dto] of [[2, result.h2], [5, result.h5]] as const) {
      expect(dto.staleness_flag).toBe(expected.stalenessFlag);
      expect(dto.sample_quality_badge).toBe(expected.sampleQualityBadge);
      expect(dto.model_version).toBeTruthy();
      expect(dto.governance.reportSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(dto.governance.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(dto.governance.stage).toBe('PROMOTED_SEALED_HOLDOUT');
      if (expected.status === 'VALID') {
        if (entry.forecasts === null) throw new Error('Missing oracle forecasts');
        const vintage = expected.vintageKey === 'V22_PRODUCTION_2026_11_24'
          ? V22_PRODUCTION_2026_11_24 : V22_PRE_HOLDOUT_2026_05_28;
        compareHorizon(dto, entry.forecasts[horizon], horizon);
        expect(dto.model_version).toBe(vintage[horizon].modelVersion);
        compareMetric(dto.bgk_zero_eod_p_touch, fixture.bgk1Sigma[horizon], 'BGK 1 sigma');
        expect(dto.uncertainty_band?.[0]).toBeLessThan(100);
        expect(dto.uncertainty_band?.[1]).toBeGreaterThan(100);
      } else {
        expectNoMetrics(dto);
      }
    }
    expect(JSON.stringify(result)).not.toMatch(numericToken);
  });

  it('keeps calibration and effective ORATS timestamps causal and normalizes non-finite DTO inputs', () => {
    const snapshot = V22_PRE_HOLDOUT_2026_05_28[2];
    const dtoInput = {
      snapshot, asOfUtc: snapshot.calibratedThroughUtcSec,
      forecast: { dailyVarianceForecast: -0, horizonVarianceForecast: Number.NaN, annualizedVol: Number.NaN, horizonSigma: Number.NaN },
      cones: predictV22GaussCones(100, Number.NaN),
      bgkZeroEodTouch: Number.POSITIVE_INFINITY, regimeLabel: 'UNAVAILABLE' as const,
      stalenessFlag: true, sampleQualityBadge: 'UNAVAILABLE',
    };
    const dto = toV22PromotedDto(dtoInput);
    expect(Object.is(dto.value, fixture.zeroDto)).toBe(true);
    expect(dto.bgk_zero_eod_p_touch).toBeNull();
    expect(() => toV22PromotedDto({ ...dtoInput, asOfUtc: dtoInput.asOfUtc - 1 })).toThrow(RangeError);
    expect(() => toV22PromotedDto({ ...dtoInput, asOfUtc: dtoInput.asOfUtc * 1_000 })).toThrow(RangeError);

    const input = {
      asOfUtc: dtoInput.asOfUtc, universe: 'US_INDEX' as const, spot: 100,
      calendar, bars5m, dailyBars, oratsHistory, ivAgeSessions: 1,
    };
    expect(() => evaluateV22PromotedVolatility({ ...input, asOfUtc: input.asOfUtc * 1_000 })).toThrow(RangeError);
    const prefix = {
      ...input,
      calendar: calendar.filter(row => row.close <= input.asOfUtc),
      bars5m: bars5m.filter(row => row.time + 300 <= input.asOfUtc),
      dailyBars: dailyBars.filter(row => row.time <= input.asOfUtc),
      oratsHistory: oratsHistory.filter(row => row.effectiveAtUtcSec <= input.asOfUtc),
    };
    expect(evaluateV22PromotedVolatility(input)).toEqual(evaluateV22PromotedVolatility(prefix));
    const staleOrigin = evaluateV22PromotedVolatility({
      ...input, oratsHistory: oratsHistory.filter(row => row.effectiveAtUtcSec !== prefix.calendar.at(-1)?.open),
    });
    expect(staleOrigin).toMatchObject({ status: 'DEGRADED', reasonCode: 'ORATS_LAG1_UNAVAILABLE' });
    expectNoMetrics(staleOrigin.h2);
    expect(evaluateV22PromotedVolatility({ ...input, spot: Number.MAX_VALUE }).h2.bgk_zero_eod_p_touch).toBeNull();
  });
});

const httpOk = (body: unknown): ReturnType<FetchFn> =>
  Promise.resolve({ ok: true, status: 200, text: JSON.stringify(body), headers: {} });

function httpBars(asOfUtc: number, calendarDays = 55) {
  const utcDay = Math.floor(asOfUtc / 86_400) * 86_400;
  const sessions = Array.from({ length: calendarDays }, (_, i) => usHistoricalSession(utcDay + (i + 1 - calendarDays) * 86_400 + 43_200))
    .filter((s): s is UsSession => s !== null && s.close <= asOfUtc);
  const daily = sessions.map((session, i) => bar([
    Date.parse(session.dateKey + 'T00:00:00Z') / 1_000,
    100 + i * 0.1, 100 + i * 0.1 + 0.13,
  ]));
  const intraday = sessions.flatMap((session, i) => {
    const dayPrice = 100 + i * 0.1;
    const closes = (n: number): number => dayPrice + Math.sin(n) * 0.17;
    return Array.from({ length: (session.close - session.open) / 300 }, (_, j) =>
      bar([session.open + j * 300, closes(j), closes(j + 1)]));
  });
  return { daily, intraday, sessions };
}

function mockOratsHistory(sessions: readonly UsSession[], nowMsFn: () => number, conflictingSurface = false) {
  const latest = sessions.at(conflictingSurface ? -2 : -1);
  if (latest === undefined) throw new Error('Test requires trading sessions');
  const calls: string[] = [];
  let historyAvailable = true;
  let surfaceIv = conflictingSurface ? 0.7 : Number.NaN;
  const dateFields = (session: UsSession) => ({
    ticker: 'QQQ', tradeDate: session.dateKey, updatedAt: new Date(session.close * 1_000).toISOString(),
  });
  const client = new OratsHybridClient({
    env: { ORATS_API_KEY: 'mock-key' }, secrets: ['mock-key'], nowMsFn,
    fetchFn: url => {
      const endpoint = new URL(url).pathname.replace(/^\/datav2/, '');
      calls.push(endpoint);
      const unavailable = endpoint.startsWith('/hist/') && !historyAvailable;
      const dated = dateFields(latest);
      let rows: readonly object[] = [];
      if (endpoint === '/cores') {
        rows = [{ ...dated, stockPrice: 104, iv30d: 0.32, orIvXern20d: conflictingSurface ? 2.4 : 33,
          exErnIv20d: surfaceIv, contango: 0.31, rSlp30: 0.4, skewing: -0.55 }];
      } else if (endpoint === '/ivrank') {
        rows = [{ ...dated, iv: 32, ivRank1y: 50, ivPct1y: 52 }];
      } else if (endpoint === '/hist/cores') {
        rows = sessions.map((session, i) => ({
          ...dateFields(session), orIvXern20d: i === sessions.length - 2 ? (conflictingSurface ? 2.4 : 180) : 26 + i % 7,
          contango: 0.015,
        }));
      } else if (endpoint === '/hist/summaries') {
        rows = sessions.map(session => ({ ...dateFields(session), contango: conflictingSurface ? -0.017 : 0.017, rSlp30: -0.032, skewing: 0.026 }));
      }
      return Promise.resolve({
        ok: !unavailable, status: unavailable ? 404 : 200,
        json: () => Promise.resolve({ data: rows }), text: () => Promise.resolve(''),
      });
    },
  });
  return { client, calls, disableHistory: () => { historyAvailable = false; }, setSurfaceIv: (value: number) => { surfaceIv = value; } };
}

function massiveBar(b: Bar) {
  return { t: b.time * 1_000, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, vw: (b.open + b.close) / 2 };
}

function mockDeepMarket(daily: readonly Bar[], intraday: readonly Bar[], nowMsFn: () => number) {
  const minute = intraday.flatMap(b => Array.from({ length: 5 }, (_, i) => {
    const price = (n: number): number => b.open + (b.close - b.open) * n / 5;
    return bar([b.time + i * 60, price(i), price(i + 1)]);
  }));
  const minuteEnds: number[] = [];
  const rangeMs = (value: string): number => /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  const fetchFn: FetchFn = url => {
    const path = new URL(url).pathname;
    const range = /\/v2\/aggs\/ticker\/[^/]+\/range\/(\d+)\/(minute|hour|day)\/([^/]+)\/([^/]+)/.exec(path);
    if (range === null) return httpOk({ status: 'OK', results: [] });
    const [, multiple, unit, from, to] = range;
    const start = rangeMs(from ?? '');
    const end = rangeMs(to ?? '');
    const size = Number(multiple);
    let rows: readonly Bar[] = [];
    let duration = 0;
    if (unit === 'minute' && size === 1) {
      rows = minute;
      duration = 60_000;
      minuteEnds.push(end);
    } else if (unit === 'minute' && size === 5) {
      rows = intraday;
      duration = 300_000;
    } else if (unit === 'day') {
      rows = daily;
    }
    const results = rows.map(massiveBar).filter(b => b.t >= start && b.t <= end && b.t + duration <= nowMsFn());
    return httpOk({ status: 'OK', adjusted: true, results, queryCount: results.length, resultsCount: results.length });
  };
  return { fetchFn, minuteEnds };
}

describe('v2-2 ORATS history', () => {
  it('retries 5xx history after 30 seconds and leaves ambiguous summary contango missing', async () => {
    let now = Date.UTC(2027, 2, 15, 21);
    const nowMsFn = () => now;
    let available = false;
    let requests = 0;
    const client = new OratsHybridClient({
      env: { ORATS_API_KEY: 'offline-test-key' }, nowMsFn,
      fetchFn: url => {
        requests += 1;
        const isCore = new URL(url).pathname.endsWith('/hist/cores');
        const dates = ['2027-03-11', '2027-03-12'];
        const rows = isCore
          ? dates.map(tradeDate => ({ tradeDate, orIvXern20d: 2.4, contango: 0.23 }))
          : [...dates, dates[0]].map(tradeDate => ({ tradeDate, contango: 0.34, rSlp30: -0.1, skewing: 0.07 }));
        return Promise.resolve({
          ok: available, status: available ? 200 : 503,
          json: () => Promise.resolve({ data: rows }), text: () => Promise.resolve(''),
        });
      },
    });
    expect((await client.fetchHistSummariesForV22('QQQ')).rows).toEqual([]);
    available = true;
    now += 29_999;
    expect((await client.fetchHistSummariesForV22('QQQ', true)).rows).toEqual([]);
    expect(requests).toBe(2);
    now += 1;
    const result = await client.fetchHistSummariesForV22('QQQ');
    compareMetric(result.rows[0]?.orIvXern20dDec, 0.024, 'ORATS points converted to decimal');
    expect(result.rows[0]?.contango).toBeNaN();
    compareMetric(result.rows[1]?.contango, 0.34, 'valid summary contango');
    expect(await client.fetchHistSummariesForV22('QQQ')).toBe(result);
    expect(requests).toBe(4);
  });

  it('keeps contango missing when summaries are absent', async () => {
    const client = new OratsHybridClient({
      env: { ORATS_API_KEY: 'offline-test-key' }, nowMsFn: () => Date.UTC(2027, 2, 15, 21),
      fetchFn: url => {
        const request = new URL(url);
        const isCore = request.pathname.endsWith('/hist/cores');
        if (isCore) expect(request.searchParams.get('fields')).toBe('ticker,tradeDate,updatedAt,orIvXern20d');
        return Promise.resolve({
          ok: isCore, status: isCore ? 200 : 404, text: () => Promise.resolve(''),
          json: () => Promise.resolve({ data: [{ tradeDate: '2027-03-12', orIvXern20d: 2.4, contango: 0.23 }] }),
        });
      },
    });
    const result = await client.fetchHistSummariesForV22('QQQ');
    compareMetric(result.rows[0]?.orIvXern20dDec, 0.024, 'historical IV');
    expect(result.rows[0]?.contango).toBeNaN();
  });

  it.each([
    { status: 200, header: null, wait: 30_000 },
    { status: 429, header: null, wait: 60_000 },
    { status: 429, header: '90', wait: 90_000 },
    { status: 429, header: 'Mon, 15 Mar 2027 21:01:30 GMT', wait: 90_000 },
  ])('paces empty and rate-limited history for $wait ms', async ({ status, header, wait }) => {
    let now = Date.UTC(2027, 2, 15, 21);
    let requests = 0;
    const client = new OratsHybridClient({
      env: { ORATS_API_KEY: 'offline-test-key' }, nowMsFn: () => now,
      fetchFn: () => {
        requests += 1;
        const headers = header === null ? new Headers() : new Headers({ 'Retry-After': header });
        return Promise.resolve({
          ok: status === 200, status, headers, text: () => Promise.resolve(''),
          json: () => Promise.resolve({ data: [] }),
        });
      },
    });
    const first = await client.fetchHistSummariesForV22('QQQ');
    expect(first.rows).toEqual([]);
    now += wait - 1;
    expect(await client.fetchHistSummariesForV22('QQQ', true)).toBe(first);
    expect(requests).toBe(2);
    now += 1;
    expect(await client.fetchHistSummariesForV22('QQQ')).not.toBe(first);
    expect(requests).toBe(4);
  });

  it.each([
    { month: 0, lastEligible: '2027-01-13', localToday: '2027-01-14', utcToday: '2027-01-15' },
    { month: 2, lastEligible: '2027-03-13', localToday: '2027-03-14', utcToday: '2027-03-15' },
  ])('filters by the New York date before and after midnight in month $month', async ({ month, lastEligible, localToday, utcToday }) => {
    let now = Date.UTC(2027, month, 15, 3, 30);
    const client = new OratsHybridClient({
      env: { ORATS_API_KEY: 'offline-test-key' }, nowMsFn: () => now,
      fetchFn: () => Promise.resolve({
        ok: true, status: 200, text: () => Promise.resolve(''),
        json: () => Promise.resolve({ data: [lastEligible, localToday, utcToday].map(tradeDate => ({
          tradeDate, orIvXern20d: 2.4, contango: 0.3, rSlp30: 0.1, skewing: 0.1,
        })) }),
      }),
    });
    const dates = async () => (await client.fetchHistSummariesForV22('QQQ')).rows.map(row => row.tradeDate);
    expect(await dates()).toEqual([lastEligible]);
    now = Date.UTC(2027, month, 15, 5, 0);
    expect(await dates()).toEqual([lastEligible, localToday]);
  });
});

describe('v2-2 snapshot HTTP, offline', () => {
  it('hydrates DR-1 and both v2-2 horizons on ticker entry without a chart or options chain warmup', async () => {
    const asOfUtc = fixture.postCalibration.asOfUtc;
    const nowMsFn = () => asOfUtc * 1_000;
    const { daily, intraday, sessions } = httpBars(asOfUtc, 107);
    const history = mockOratsHistory(sessions, nowMsFn);
    const market = mockDeepMarket(daily, intraday, nowMsFn);
    const runtime = new MarketRuntime({
      apiKey: '', massiveEnv: { MASSIVE_KEY_2: 'offline-stock-key' }, fmpConfig: resolveFmpConfig({}),
      fetchFn: market.fetchFn, nowMsFn, enableWs: false, oratsClient: history.client,
    });
    await runtime.getSnapshot('QQQ', { prefetch: false });
    expect(history.calls).toHaveLength(0);
    await runtime.getUsVolSurface('QQQ');
    const detail = await runtime.getSnapshot('QQQ', { prefetch: false });
    expect(detail.dr1VolatilityContext?.vrpDual.impliedVolAnn).toBeCloseTo(0.32, 9);
    expect(detail.v22PromotedVolatility?.status).toBe(fixture.postCalibration.knownStatus);
    expect(detail.v22PromotedVolatility?.h2.value).toBeGreaterThan(0);
    expect(detail.v22PromotedVolatility?.h5.value).toBeGreaterThan(0);
    expect(history.calls).toHaveLength(5);
  });

  it.each(['complete', 'daily', 'hole', 'moving', 'error', 'empty', 'partial', 'malformed', 'missing ORATS'] as const)(
    'bounds RTH hydration and recovers after an incomplete response (%s)', async scenario => {
      const asOf = Date.UTC(2027, 10, 26, 18) / 1_000;
      let clock = asOf * 1_000;
      const complete = scenario === 'complete' || scenario === 'daily';
      const nowMsFn = () => clock;
      const { daily, intraday, sessions } = httpBars(asOf, 107);
      const history = mockOratsHistory(sessions, nowMsFn);
      if (scenario === 'missing ORATS') history.disableHistory();
      const latest = sessions.at(-1);
      const gap = sessions.at(-22)?.open;
      if (!latest || !gap) throw new Error('Missing reference sessions');
      expect(latest.close).toBe(asOf);
      expect(latest.close - latest.open).toBe(42 * 300);
      const requests: number[] = [];
      const external: FetchFn = () => httpOk({ status: 'OK', results: [] });
      const createRuntime = (withoutGap = false) => new MarketRuntime({
        apiKey: 'offline', nowMsFn, enableWs: false, fetchFn: external, oratsClient: history.client,
        loadBarsFn: async request => {
          const empty = await loadBars({ ...request, fetchFn: external });
          if (request.timeframe === '1D') return { ...empty, bars: daily };
          if (request.symbol !== 'QQQ' || request.timeframe !== '5m') return empty;
          if (request.rthOnly !== true) {
            // An extra extended-hours bar must not compensate for a missing RTH opening.
            const bars = scenario === 'daily' ? intraday.filter(b => b.time >= gap)
              : complete || withoutGap ? intraday
                : intraday.filter(b => b.time !== (scenario === 'moving' && requests.length ? gap + 300 : gap));
            return { ...empty, bars: [...bars, bar([latest.close, 200, 201])] };
          }
          requests.push(request.visibleBars);
          if (requests.length === 1 && scenario === 'error') {
            return { ...empty, report: { ...empty.report, stoppedReason: 'providerError' as const,
              providerError: { code: 503, message: 'offline' } } };
          }
          if (requests.length === 1 && scenario === 'empty') return empty;
          if (requests.length === 1 && scenario === 'moving') {
            return { ...empty, bars: intraday.filter(b => b.time !== gap + 300) };
          }
          if (requests.length === 1 && scenario === 'partial') return { ...empty, bars: intraday.slice(-300) };
          if (requests.length === 1 && scenario === 'malformed') {
            return { ...empty, bars: intraday, report: { ...empty.report, malformedResponse: true } };
          }
          // The prefix must fill the gap without overwriting a fresher closing price.
          return { ...empty, bars: intraday.map(b => b.time === latest.close - 300 ? { ...b, close: 1 } : b) };
        },
      });
      const runtime = createRuntime();
      const cold = await runtime.getSnapshot('QQQ', { prefetch: false });
      expect(requests).toEqual([]);
      expect(history.calls).toHaveLength(0);
      await runtime.getUsVolSurface('QQQ');
      const count = history.calls.length;
      const read = async () => (await runtime.getSnapshot('QQQ', { prefetch: false })).v22PromotedVolatility;
      const first = await read();
      if (scenario === 'missing ORATS') {
        expect(requests).toEqual([]);
        expect(first?.h2.value).toBeNull();
        expect(first?.h5.value).toBeNull();
        return;
      }
      const retry = ['error', 'empty', 'partial', 'malformed'].includes(scenario);
      if (retry) {
        expect(first).toMatchObject({ status: 'INSUFFICIENT_HISTORY', h2: { value: null }, h5: { value: null } });
      } else {
        expect(first?.status).toBe('VALID');
      }
      expect(requests).toEqual(complete ? [] : [5_000]);
      clock += 16_000;
      const recovered = await read();
      expect(recovered?.status).toBe('VALID');
      if (complete) expect(cold.v22PromotedVolatility?.status).toBe('DEGRADED');
      clock += 16_000;
      const warm = await read();
      expect(warm?.h2.value).toEqual(recovered?.h2.value);
      expect(warm?.h5.value).toEqual(recovered?.h5.value);
      const expectedLoads = complete ? 0 : retry || scenario === 'moving' ? 2 : 1;
      expect(requests).toHaveLength(expectedLoads);
      if (scenario === 'hole') {
        const reference = createRuntime(true);
        await reference.getUsVolSurface('QQQ');
        const full = (await reference.getSnapshot('QQQ', { prefetch: false })).v22PromotedVolatility;
        expect(full?.status).toBe('VALID');
        expect(warm?.h2.value).toEqual(full?.h2.value);
        expect(warm?.h5.value).toEqual(full?.h5.value);
      }
      clock += 600_000;
      const expired = await read();
      expect(expired?.h2.value).toBeNull();
      expect(expired?.h5.value).toBeNull();
      expect(requests).toHaveLength(expectedLoads);
      if (scenario !== 'hole') expect(history.calls).toHaveLength(count);
    },
  );

  it('excludes the FMP-native chart cache from the Massive snapshot history', async () => {
    const asOfUtc = V22_PRODUCTION_2026_11_24[2].calibratedThroughUtcSec;
    const nowMsFn = () => asOfUtc * 1_000;
    const { daily, intraday } = httpBars(asOfUtc, 107);
    const massive = mockDeepMarket(daily, intraday.slice(-300), nowMsFn);
    const fmpRows = intraday.map(b => {
      const { dateKey, hour, minute } = getMarketParts(b.time, 'EQUITY');
      const wallTime = String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
      return { dateKey, date: dateKey + ' ' + wallTime + ':00',
        open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    });
    const fetchFn: FetchFn = url => {
      const parsed = new URL(url);
      if (parsed.pathname.includes('/range/1/minute/')) {
        return httpOk({ status: 'OK', adjusted: true, results: [], queryCount: 0 });
      }
      if (parsed.pathname.includes('/historical-chart/5min')) {
        const from = parsed.searchParams.get('from') ?? '';
        const to = parsed.searchParams.get('to') ?? '';
        return httpOk(fmpRows.filter(row => row.dateKey >= from && row.dateKey <= to));
      }
      return massive.fetchFn(url);
    };
    const runtime = new MarketRuntime({
      apiKey: '', massiveEnv: { MASSIVE_KEY_2: 'offline-stock-key' },
      fmpConfig: resolveFmpConfig({ FMP_API_KEY: 'offline-fmp-key' }),
      fetchFn, nowMsFn, enableWs: false, oratsClient: null,
    });

    const chart = await runtime.getBars('QQQ', '5m', { visibleBars: 5_000, rthOnly: true, includeOverlays: false });
    expect(chart.historicalIntegrity?.coverage.adjustment).toBe('FMP_NATIVE_UNVERIFIED');
    expect(chart.bars.length).toBeGreaterThan(2_000);
    const snapshot = await runtime.getSnapshot('QQQ');
    expect(snapshot.v22PromotedVolatility).toMatchObject({
      status: 'INSUFFICIENT_HISTORY', reasonCode: 'MISSING_RV_HISTORY',
      symbolLogVarLevel: V22_PRODUCTION_SYMBOL_LEVELS['QQQ'],
    });
    expect(snapshot.v22PromotedVolatility?.h2.value).toBeNull();
  });
  it.each([
    V22_PRODUCTION_2026_11_24[5].calibratedThroughUtcSec,
    fixture.postCalibration.asOfUtc,
  ])('aligns the cached chart prefix, fresh closing bucket and lagged ORATS at %i', async (asOfUtc) => {
    const test = fixture.postCalibration;
    const { daily, intraday, sessions } = httpBars(asOfUtc, 107);
    expect(sessions.length).toBeGreaterThan(60);
    if (asOfUtc === test.asOfUtc) {
      expect(sessions[0]?.close).toBeGreaterThan(V22_PRODUCTION_2026_11_24[5].calibratedThroughUtcSec);
    }
    let clock = (asOfUtc - 300) * 1_000;
    const nowMsFn = () => clock;
    const conflictingSurface = asOfUtc !== test.asOfUtc;
    const history = mockOratsHistory(sessions, nowMsFn, conflictingSurface);
    const market = mockDeepMarket(daily, intraday, nowMsFn);
    const runtime = new MarketRuntime({
      apiKey: '', massiveEnv: { MASSIVE_KEY_2: 'offline-stock-key' }, fmpConfig: resolveFmpConfig({}),
      fetchFn: market.fetchFn, nowMsFn, enableWs: false, oratsClient: history.client,
    });
    const server = createHttpWsServer({
      runtime, host: '127.0.0.1', port: 0, startRuntimeWs: false, enableBackgroundWarmup: false,
    });
    const address = await server.start();
    const base = 'http://' + address.host + ':' + String(address.port);
    try {
      for (const rthOnly of [false, true]) {
        await runtime.getBars('QQQ', '5m', { visibleBars: 5_000, rthOnly, includeOverlays: false });
      }
      expect(market.minuteEnds.length).toBeGreaterThan(0);
      expect(Math.max(...market.minuteEnds)).toBeLessThanOrEqual(clock);
      clock = asOfUtc * 1_000;
      const volumeSurface = await runtime.getUsVolSurface('QQQ');
      const tradeDate = sessions.at(conflictingSurface ? -2 : -1)?.dateKey;
      expect(volumeSurface.surface).toMatchObject({ tradeDate, exErnIv20d: conflictingSurface ? 0.7 : 0.33 });
      for (const field of ['contango', 'rSlp30', 'skewing']) expect(volumeSurface.surface).not.toHaveProperty(field);
      expect(history.calls.sort()).toEqual(['/cores', '/hist/cores', '/hist/summaries', '/ivrank', '/strikes']);
      const outbound = history.calls.length;
      const response = await fetch(base + '/api/snapshot?symbol=QQQ&prefetch=0');
      const raw = await response.text();
      expect(response.status, raw.slice(0, 240)).toBe(200);
      expect(raw).not.toMatch(numericToken);
      const payload = JSON.parse(raw) as TerminalSnapshotResponse;
      expect(payload.v22PromotedVolatility).toMatchObject({
        asOfUtc, status: test.knownStatus, vintageKey: 'V22_PRODUCTION_2026_11_24',
        regimeLabel: conflictingSurface ? 'STRESS_INVERTED' : test.regimeLabel,
      });
      expect(payload.v22PromotedVolatility?.symbolLogVarLevel).toBe(V22_PRODUCTION_SYMBOL_LEVELS['QQQ']);
      expect(payload.v22PromotedVolatility?.h2.value).toBeGreaterThan(0);
      expect(payload.v22PromotedVolatility?.h5.value).toBeGreaterThan(0);
      expect(history.calls).toHaveLength(outbound);
      if (conflictingSurface) {
        history.setSurfaceIv(1.1);
        const changed = await runtime.getUsVolSurface('QQQ', { forceRefresh: true });
        expect(changed.surface).toMatchObject({ tradeDate, exErnIv20d: 1.1 });
        expect((await runtime.getSnapshot('QQQ')).v22PromotedVolatility).toEqual(payload.v22PromotedVolatility);
      }
    } finally {
      await server.stop();
    }
  });

  it.each([
    [Date.UTC(2025, 2, 10, 21) / 1_000, null],
    [1779912000, 'V22_PRE_HOLDOUT_2026_05_28'],
    [1795554000, 'V22_PRODUCTION_2026_11_24'],
  ] as const)('uses the vintage for %i and never fetches ORATS from snapshot', async (asOfUtc, vintage) => {
    let clock = asOfUtc * 1_000;
    const nowMsFn = () => clock;
    const { daily, intraday, sessions } = httpBars(asOfUtc);
    const history = mockOratsHistory(sessions, nowMsFn);
    const external: FetchFn = url => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/live/arg_stocks') {
        return httpOk([{ symbol: 'ALUA', c: 950, o: 940, h: 960, l: 935, v: 72_000, date: new Date(nowMsFn()).toISOString() }]);
      }
      if (endpoint.includes('/historical/stocks/')) {
        return httpOk(daily.map(b => ({
          date: new Date(b.time * 1_000).toISOString(), o: b.open, c: b.close, h: b.high, l: b.low, v: b.volume,
        })));
      }
      return httpOk({ status: 'OK', results: [] });
    };
    const runtime = new MarketRuntime({
      apiKey: 'offline-key', secrets: ['offline-key'], enableWs: false, nowMsFn, fetchFn: external, oratsClient: history.client,
      loadBarsFn: async options => {
        const empty = await loadBars({ ...options, fetchFn: external });
        const values = options.timeframe === '1D' ? daily : options.timeframe === '5m' ? intraday : [];
        return { ...empty, bars: values };
      },
    });
    const arRuntime = new ArgentinaMarketRuntime({ fetchFn: external, nowMsFn, minData912IntervalMs: 0 });
    const server = createHttpWsServer({
      runtime, arRuntime, host: '127.0.0.1', port: 0, startRuntimeWs: false, enableBackgroundWarmup: false,
    });
    const address = await server.start();
    const base = 'http://' + address.host + ':' + String(address.port);
    const url = base + '/api/snapshot?symbol=QQQ&prefetch=0';
    const snapshot = async () => {
      const response = await fetch(url);
      const raw = await response.text();
      expect(response.status, raw.slice(0, 240)).toBe(200);
      expect(raw).not.toMatch(numericToken);
      const payload = JSON.parse(raw) as TerminalSnapshotResponse;
      expect(payload.v22PromotedVolatility).toBeDefined();
      expect(payload.dr1VolatilityContext).toBeDefined();
      return payload.v22PromotedVolatility;
    };
    try {
      const empty = await snapshot();
      expect(empty).toMatchObject({
        vintageKey: vintage, universe: 'US_INDEX',
        status: vintage === null ? 'PRE_HOLDOUT_ABSTAIN' : 'DEGRADED',
      });
      expect(history.calls).toHaveLength(0);
      if (vintage === null) {
        const response = await fetch(base + '/api/ar/stock?symbol=ALUA');
        expect(response.status).toBe(200);
        const raw = await response.text();
        expect(raw).not.toMatch(numericToken);
        expect(JSON.parse(raw)).toMatchObject({ v22PromotedVolatility: null });
        return;
      }

      const fromProvider = await runtime.getUsVolSurface('QQQ');
      expect(fromProvider.status).toBe('OK');
      expect(fromProvider.surface.status).toBe('OPERATIONAL');
      expect(fromProvider.surface).toMatchObject({ exErnIv20d: 0.33 });
      const callsAfterWarmup = history.calls.length;
      expect(history.calls).toHaveLength(5);
      const valid = await snapshot();
      expect(valid).toMatchObject({ status: 'VALID', vintageKey: vintage, regimeLabel: 'UNAVAILABLE' });
      compareMetric(valid?.h2.bgk_zero_eod_p_touch, fixture.bgk1Sigma[2], 'HTTP H2 BGK');
      compareMetric(valid?.h5.bgk_zero_eod_p_touch, fixture.bgk1Sigma[5], 'HTTP H5 BGK');
      expect(history.calls).toHaveLength(callsAfterWarmup);

      history.disableHistory();
      const refresh = await runtime.getUsVolSurface('QQQ', { forceRefresh: true });
      expect(refresh.status).toBe('OK');
      const callsAfterFailure = history.calls.length;
      expect(await snapshot()).toEqual(valid);
      expect(history.calls).toHaveLength(callsAfterFailure);
      const historyCalls = history.calls.filter(path => path.startsWith('/hist/')).length;
      await runtime.getUsVolSurface('QQQ', { forceRefresh: true });
      expect(history.calls.filter(path => path.startsWith('/hist/'))).toHaveLength(historyCalls);
      clock += 30_000;
      expect((await runtime.getUsVolSurface('QQQ')).cacheState).toBe('HIT');
      expect(history.calls.filter(path => path.startsWith('/hist/'))).toHaveLength(historyCalls + 2);
    } finally {
      await server.stop();
    }
  });
});
