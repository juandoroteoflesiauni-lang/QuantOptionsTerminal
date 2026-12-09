import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildV22CleanFeatureVector, classifyVrpV2Regime, computeSymbolLogVarLevel,
  erfcPure, extractV22IntradayFeatures9, ndtri, predictV22BgkEodTouch, predictV22GaussCones,
  predictV22VolForecast, sanitizePositiveIv, sanitizeSummaryField,
  V22_PRE_HOLDOUT_2026_05_28, V22_PRODUCTION_2026_11_24,
  type V22DailyRv, type V22Horizon, type V22OratsLag1, type V22PromotedSnapshot,
} from '../promotions/v2_2_bundle_shot/05_ts_pure_module/index.js';
import { toV22PromotedDto } from '../promotions/v2_2_bundle_shot/06_ui_dto_contract.js';

type EncodedNumber = number | null | 'NaN' | '+Infinity' | '-Infinity';
type EncodedOrats = { [Key in keyof V22OratsLag1]: EncodedNumber };
type EncodedDay = { [Key in keyof V22DailyRv]: EncodedNumber };
type Pair<Kind, Inputs> = { kind: Kind; inputs: Inputs; expected: unknown };

type Case =
  | Pair<'sanitize' | 'ndtri' | 'erfc', [EncodedNumber]>
  | Pair<'bgk', [EncodedNumber, EncodedNumber, EncodedNumber, EncodedNumber]>
  | Pair<'dto', [EncodedNumber, EncodedNumber, EncodedNumber, EncodedNumber, keyof typeof snapshots, number]>
  | Pair<'forecast_edge', [V22PromotedSnapshot, EncodedNumber[], number]>
  | Pair<'prefix', [EncodedDay[], number[]]>
  | Pair<'cone', [EncodedNumber, EncodedNumber, number[], number[]]>
  | Pair<'level', [EncodedNumber[], number]>
  | Pair<'intraday', [EncodedDay[]]>
  | Pair<'features', [EncodedNumber[], EncodedOrats]>
  | Pair<'regimes', [EncodedNumber[], EncodedNumber[], number]>
  | Pair<'forecast', [keyof typeof snapshots, V22Horizon, EncodedNumber[], EncodedNumber]>
  | Pair<'real', [string, V22Horizon, EncodedNumber[], EncodedOrats, EncodedNumber]>;

const snapshots = { V22_PRE_HOLDOUT_2026_05_28, V22_PRODUCTION_2026_11_24 };
const fixtureUrl = new URL('../fixtures/v2_2_promoted_ts_reference.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8')) as {
  cases: Case[];
  seed: { snapshots: typeof snapshots };
};
const decode = (x: EncodedNumber): number => x === null ? Number.NaN : Number(x);

function deepFreeze(value: unknown): void {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
}
deepFreeze(fixture);

function orats(data: EncodedOrats): V22OratsLag1 {
  return Object.freeze({
    orIvXern20dDec: decode(data.orIvXern20dDec),
    contango: decode(data.contango),
    rSlp30: decode(data.rSlp30),
    skewing: decode(data.skewing),
  });
}

function intraday(days: EncodedDay[]): readonly V22DailyRv[] {
  return Object.freeze(days.map(day => Object.freeze({
    rv5mIntraday: decode(day.rv5mIntraday),
    bv5m: decode(day.bv5m),
    rOvernightSq: decode(day.rOvernightSq),
    rv5mTotal: decode(day.rv5mTotal),
    jump5m: decode(day.jump5m),
    closeReturn: decode(day.closeReturn),
    ...(day.rsPlus === undefined ? {} : { rsPlus: decode(day.rsPlus) }),
    ...(day.rsMinus === undefined ? {} : { rsMinus: decode(day.rsMinus) }),
  })));
}

function run(input: Case): unknown {
  switch (input.kind) {
    case 'sanitize': {
      const value = decode(input.inputs[0]);
      return [sanitizePositiveIv(value), sanitizeSummaryField(value)];
    }
    case 'ndtri': return ndtri(decode(input.inputs[0]));
    case 'erfc': return erfcPure(decode(input.inputs[0]));
    case 'bgk': {
      const [spot, barrier, sigma, steps] = input.inputs.map(decode) as [number, number, number, number];
      return predictV22BgkEodTouch(spot, barrier, sigma, steps);
    }
    case 'cone': {
      const [spot, sigma, q, alphas] = input.inputs;
      return predictV22GaussCones(decode(spot), decode(sigma), q, alphas);
    }
    case 'level': return computeSymbolLogVarLevel(Object.freeze(input.inputs[0].map(decode)), input.inputs[1]);
    case 'intraday': return extractV22IntradayFeatures9(intraday(input.inputs[0]));
    case 'features': return buildV22CleanFeatureVector(Object.freeze(input.inputs[0].map(decode)), orats(input.inputs[1]));
    case 'regimes': return classifyVrpV2Regime(Object.freeze(input.inputs[0].map(decode)),
      Object.freeze(input.inputs[1].map(decode)), input.inputs[2]);
    case 'forecast': {
      const [key, h, x, scale] = input.inputs;
      return predictV22VolForecast(Object.freeze(x.map(decode)), decode(scale), snapshots[key][h]);
    }
    case 'real': {
      const [, h, x, metrics, scale] = input.inputs;
      const features = buildV22CleanFeatureVector(Object.freeze(x.map(decode)), orats(metrics));
      const forecast = predictV22VolForecast(features, decode(scale), V22_PRE_HOLDOUT_2026_05_28[h]);
      return { features, forecast, pythonDaily: forecast.dailyVarianceForecast };
    }
    case 'forecast_edge': {
      const [snapshot, x, scale] = input.inputs;
      return predictV22VolForecast(Object.freeze(x.map(decode)), scale, snapshot);
    }
    case 'prefix': {
      const [rows, cuts] = input.inputs;
      const days = intraday(rows);
      const series = days.map(day => day.rv5mTotal);
      return cuts.map(cut => {
        const at = (prefix: readonly V22DailyRv[], totals: readonly number[]): unknown =>
          [extractV22IntradayFeatures9(prefix), computeSymbolLogVarLevel(totals)];
        const result = at(days.slice(0, cut), series.slice(0, cut));
        const disturbed = days.map((day, i) => i < cut ? day : { ...day, rv5mTotal: 999, closeReturn: NaN });
        expect(result).toEqual(at(disturbed.slice(0, cut), disturbed.slice(0, cut).map(day => day.rv5mTotal)));
        return result;
      });
    }
    case 'dto': {
      const [encodedValue, encodedSpot, encodedSigma, encodedTouch, key, asOfUtc] = input.inputs;
      const [value, spot, sigma, touch] = [decode(encodedValue), decode(encodedSpot), decode(encodedSigma), decode(encodedTouch)];
      const forecast = { dailyVarianceForecast: value, horizonVarianceForecast: Number.NaN,
        horizonSigma: sigma, annualizedVol: Number.NaN };
      const dto = toV22PromotedDto({
        forecast: Object.freeze(forecast), cones: predictV22GaussCones(spot, sigma),
        bgkZeroEodTouch: touch, regimeLabel: 'NEUTRAL_VRP', asOfUtc, stalenessFlag: false,
        sampleQualityBadge: 'PIT_ELIGIBLE', snapshot: snapshots[key][2],
      });
      expect(JSON.parse(JSON.stringify(dto))).toEqual(dto);
      return dto;
    }
  }
}

function compare(actual: unknown, expected: unknown, path: string, checkRelative: boolean): number {
  if (expected === null) {
    expect(actual === null || (typeof actual === 'number' && Number.isNaN(actual)), path).toBe(true);
    return 0;
  }
  if (typeof expected === 'number') {
    expect(typeof actual === 'number' && Number.isFinite(actual), path).toBe(true);
    const error = Math.abs((actual as number) - expected);
    if (expected === 0) expect(Object.is(actual, -0), path).toBe(false);
    else if (checkRelative) expect(error / Math.abs(expected), path + ' relative error').toBeLessThanOrEqual(1e-12);
    return error;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), path).toBe(true);
    const values = actual as unknown[];
    expect(values, path).toHaveLength(expected.length);
    return Math.max(0, ...expected.map((y, i) => compare(values[i], y, path + '.' + String(i), checkRelative)));
  }
  if (typeof expected === 'object') {
    const reference = expected as Record<string, unknown>;
    const values = actual as Record<string, unknown>;
    expect(Object.keys(values).sort(), path).toEqual(Object.keys(reference).sort());
    return Math.max(0, ...Object.entries(reference).map(([key, y]) => compare(values[key], y, path + '.' + key, checkRelative)));
  }
  expect(actual, path).toBe(expected);
  return 0;
}

describe('v2-2 promoted engine', () => {
  it('matches the independent Python oracle and the frozen Python predictions', () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(60);
    for (const symbol of ['SPY', 'QQQ']) {
      for (const h of [2, 5]) {
        expect(fixture.cases.some(row => row.kind === 'real' && row.inputs[0] === symbol && row.inputs[1] === h))
          .toBe(true);
      }
    }
    let maximum = 0;
    let maxSpecialFunction = 0;
    for (const [index, item] of fixture.cases.entries()) {
      const name = item.kind + ' case ' + String(index);
      const checkRelative = item.kind !== 'erfc' || decode(item.inputs[0]) < 26.543;
      const error = compare(run(item), item.expected, name, checkRelative);
      expect(error, name).toBeLessThanOrEqual(1e-9);
      maximum = Math.max(maximum, error);
      if (item.kind === 'ndtri' || item.kind === 'erfc') {
        expect(error, name).toBeLessThanOrEqual(1e-14);
        maxSpecialFunction = Math.max(maxSpecialFunction, error);
      }
    }
    console.info('max |TS - Py| = ' + String(maximum) + '; ndtri/erfc = ' + String(maxSpecialFunction) + '; vectors = ' + String(fixture.cases.length));
  });

  it('freezes the four fitted snapshots and binds provenance and horizons', () => {
    expect(snapshots).toEqual(fixture.seed.snapshots);
    for (const group of Object.values(snapshots)) {
      expect(Object.isFrozen(group)).toBe(true);
      for (const snapshot of Object.values(group)) {
        for (const value of [snapshot, snapshot.centeredCols, snapshot.featureNames, snapshot.featureMean,
          snapshot.featureStd, snapshot.beta]) expect(Object.isFrozen(value)).toBe(true);
        expect(snapshot.featureNames).toHaveLength(13);
        expect(snapshot.beta).toHaveLength(14);
        expect(snapshot.centeredCols).toEqual([0, 1, 2, 9]);
      }
    }
  });

  it('preserves prefixes, checks dimensions, and rejects millisecond DTO timestamps', () => {
    const values = Object.freeze(Array.from({ length: 52 }, (_, i) => (i % 9 - 4) / 8));
    const slopes = Object.freeze(values.map(value => value / 2));
    const full = classifyVrpV2Regime(values, slopes);
    for (const cut of [10, 39, 40, 41, 44, 49]) {
      const perturbed = values.map((value, i) => i < cut ? value : 100 - i);
      const altered = classifyVrpV2Regime(perturbed, slopes);
      const prefix = classifyVrpV2Regime(values.slice(0, cut), slopes.slice(0, cut));
      for (const key of ['p25', 'p75', 'zscore', 'regime', 'historyCount'] as const) {
        expect(prefix[key]).toEqual(full[key].slice(0, cut));
        expect(prefix[key]).toEqual(altered[key].slice(0, cut));
      }
    }
    expect(() => classifyVrpV2Regime(values, [])).toThrow(RangeError);
    expect(() => computeSymbolLogVarLevel([], 2.5)).toThrow(RangeError);
    expect(() => predictV22GaussCones(100, .1, [.1, .1])).toThrow(RangeError);
    expect(ndtri(0)).toBeNaN();
    expect(ndtri(1)).toBeNaN();
    const base = V22_PRODUCTION_2026_11_24[2];
    const wrong: V22PromotedSnapshot = { ...base, beta: [] };
    expect(predictV22VolForecast(base.featureMean, -7, wrong).dailyVarianceForecast).toBeNaN();
    const dtoInput = {
      forecast: predictV22VolForecast([], Number.NaN, base), cones: predictV22GaussCones(100, .1),
      bgkZeroEodTouch: .3, regimeLabel: 'UNAVAILABLE', asOfUtc: 1795554000000,
      stalenessFlag: true, sampleQualityBadge: 'UNAVAILABLE', snapshot: base,
    } as const;
    expect(() => toV22PromotedDto(dtoInput)).toThrow(RangeError);
    expect(() => toV22PromotedDto({ ...dtoInput, asOfUtc: base.calibratedThroughUtcSec - 1 }))
      .toThrow('Snapshot is outside the requested PIT vintage');
  });

  it('reproduces both identical LF fixtures and the TypeScript fits with Python stdlib', () => {
    const generated = spawnSync('python', ['tools/v2_2_promoted_ts_ref.py', '--check'], { encoding: 'utf8' });
    expect(generated.status, generated.stderr || String(generated.error)).toBe(0);
    expect(readFileSync(fixtureUrl)).toEqual(readFileSync(
      new URL('../promotions/v2_2_bundle_shot/04_parity_fixtures.json', import.meta.url),
    ));
  });
});
