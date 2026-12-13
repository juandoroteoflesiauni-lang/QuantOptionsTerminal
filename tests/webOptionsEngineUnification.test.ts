import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OptionSnapshotContract } from '../src/data/optionsTypes.js';
import type { FetchFn, FetchResponse } from '../src/data/types.js';
import { priceAmericanBjerksund2002 } from '../src/core/options/american.js';
import { priceBsm } from '../src/core/options/blackScholes.js';
import type { OptionGreeksResult } from '../src/core/options/types.js';
import {
  buildVolSlice,
  buildVolSurface,
  evaluateSliceIvAtStrike,
  evaluateSurfaceIvAtStrike,
  type VolQuoteInput,
  type VolSlice,
  type VolSurface,
} from '../src/core/options/volSurface.js';
import { etExpiryUtcSecFromDate } from '../src/core/options/zeroDteFixes.js';
import {
  MarketRuntime,
  evaluateParityForExpiry,
  resolveUsExpiryParity,
} from '../src/server/marketRuntime.js';

interface NormTailCase {
  readonly x: number;
  readonly expectedCdf: number;
}

interface PricingCase {
  readonly caseId: string;
  readonly input: {
    readonly exerciseStyle: 'EUROPEAN' | 'AMERICAN';
    readonly contractType: 'call' | 'put';
    readonly spot: number;
    readonly strike: number;
    readonly days: number;
    readonly rate: number;
    readonly dividendYield: number;
    readonly volatility: number;
  };
  readonly expected: {
    readonly price: number;
    readonly delta?: number;
    readonly gamma?: number;
    readonly thetaDaily?: number;
    readonly vegaPer1Pct?: number;
    readonly rho?: number;
    readonly europeanBenchmarkPrice?: number;
    readonly earlyExercisePremium?: number;
  };
}

interface IvPercentileCase {
  readonly caseId: string;
  readonly iv: number;
  readonly sample: readonly number[];
  readonly expected: number | null;
}

interface BuilderLegSpec {
  readonly side: 'Compra' | 'Venta';
  readonly type: 'Call' | 'Put' | 'Subyacente';
  readonly strike: number;
  readonly qty: number;
  readonly premium: number;
  readonly iv: number;
}

interface WinningIntervalSpec {
  readonly lo: number;
  readonly hi: number | null;
  readonly probability: number;
}

interface BuilderCase {
  readonly caseId: string;
  readonly input: {
    readonly spot: number;
    readonly days: number;
    readonly rateCont: number;
    readonly atmIvDec: number;
    readonly dividendYield: number;
    readonly legs: readonly BuilderLegSpec[];
  };
  readonly expected: {
    readonly totalCommission: number;
    readonly effectiveSigma: number;
    readonly breakevensCount: number;
    readonly breakevens: readonly number[];
    readonly pop: number;
    readonly popMeasure: 'RISK_NEUTRAL_Q';
    readonly winningIntervals: readonly WinningIntervalSpec[];
  };
}

interface InvalidBuilderCase {
  readonly caseId: string;
  readonly input: {
    readonly spot: number;
    readonly days: number;
    readonly rateCont: number | 'NaN';
    readonly dividendYield: number;
    readonly legs: readonly BuilderLegSpec[];
  };
  readonly expectedPopIsNull: boolean;
}

interface WebOptionsEngineFixture {
  readonly meta: {
    readonly schemaVersion: number;
    readonly piece: string;
  };
  readonly normTailCases: readonly NormTailCase[];
  readonly pricingCases: readonly PricingCase[];
  readonly ivPercentileCases: readonly IvPercentileCase[];
  readonly builderCases: readonly BuilderCase[];
  readonly invalidBuilderCases: readonly InvalidBuilderCase[];
}

interface EngineModuleApi {
  readonly ncdf: (x: number) => number;
  readonly smileIv: (
    spot: number,
    K: number,
    days: number,
    options?: {
      readonly snapshot?: object;
      readonly slice?: VolSlice;
      readonly surface?: VolSurface;
      readonly expiryCode?: string;
      readonly forward?: number;
      readonly rate?: number;
      readonly dividendYield?: number;
    },
  ) => number;
  readonly ivPercentile: (iv: number, sampleOverride?: readonly number[]) => number;
  readonly diagnose: (p: number | null | undefined) => 'Barata' | 'En rango' | 'Cara' | '—';
  readonly priceOptionCanonical: (
    type: 'C' | 'P',
    spot: number,
    strike: number,
    days: number,
    volatility: number,
    rate: number,
    options?: {
      readonly dividendYield?: number;
      readonly exerciseStyle?: 'EUROPEAN' | 'AMERICAN';
    },
  ) => number;
  readonly greeksOptionCanonical: (
    type: 'C' | 'P',
    spot: number,
    strike: number,
    days: number,
    volatility: number,
    rate: number,
    options?: {
      readonly dividendYield?: number;
      readonly exerciseStyle?: 'EUROPEAN' | 'AMERICAN';
    },
  ) => OptionGreeksResult;
  readonly makeMarket: (
    ticker: string,
    spot: number,
    days?: number,
    rate?: number,
    expiryLabel?: string,
    expiryCode?: string,
    strikesOverride?: readonly number[],
    marketOverride?: 'US' | 'AR',
  ) => {
    ticker: string;
    market?: 'US' | 'AR';
    spot: number;
    days: number;
    rate: number;
    dividendYield?: number;
    exerciseStyle?: 'EUROPEAN' | 'AMERICAN';
    expiryLabel: string;
    expiryCode: string;
    codePrefix: string;
    step: number;
    strikes: number[];
    expiryDate: Date;
  };
  readonly priceLegs: (
    mkt: ReturnType<EngineModuleApi['makeMarket']>,
    legs: readonly {
      readonly side: 1 | -1;
      readonly type: 'C' | 'P';
      readonly K: number;
      readonly ratio: number;
    }[],
  ) => readonly {
    readonly premium: number;
    readonly iv: number;
    readonly delta: number;
    readonly thetaDay: number;
  }[];
  readonly evaluate: (
    mkt: ReturnType<EngineModuleApi['makeMarket']>,
    strategy: {
      readonly id: string;
      readonly family: 'Comprada';
      readonly name: string;
      readonly desc: string;
      readonly legs: readonly {
        readonly side: 1 | -1;
        readonly type: 'C' | 'P';
        readonly K: number;
        readonly ratio: number;
      }[];
    },
    target: number,
  ) => { readonly pop: number };
  readonly syncOptionEngineMarket: (res: Record<string, unknown>) => void;
  readonly createMarketSnapshot: (source: object, days0: number) => { termStructure: readonly unknown[] };
}

interface BuilderDerivedModuleApi {
  readonly solvePiecewiseLinearBreakevens: (
    legs: readonly (BuilderLegSpec & { id: string; delta: number; theta: number })[],
    pnlAtSpot: (spotAtExpiry: number) => number,
  ) => {
    readonly breakevens: readonly number[];
    readonly tailSlope: number;
    readonly nodes: readonly number[];
    readonly hasValidPayoff: boolean;
  };
  readonly computeExactLognormalPop: (params: {
    readonly spot: number;
    readonly timeToExpiryYears: number;
    readonly rate: number;
    readonly dividendYield: number;
    readonly volatility: number;
    readonly breakevens: readonly number[];
    readonly nodes: readonly number[];
    readonly hasValidPayoff: boolean;
    readonly pnlAtSpot: (spotAtExpiry: number) => number;
  }) => {
    readonly pop: number;
    readonly winningIntervals: readonly WinningIntervalSpec[];
  };
  readonly computeBuilderAnalytics: (
    legs: readonly (BuilderLegSpec & { id: string; delta: number; theta: number })[],
    simSpot: number,
    simDaysLeft: number,
    simIvShiftPts: number,
    simTlrPct: number,
    baseSpot: number,
    baseDays: number,
    rows: readonly never[],
    bsFloorDays?: number,
    options?: {
      readonly dividendYield?: number;
      readonly rateCont?: number;
      readonly atmIvDec?: number;
      readonly exerciseStyle?: 'EUROPEAN' | 'AMERICAN';
    },
  ) => {
    readonly totalCommission: number;
    readonly breakevens: readonly number[];
    readonly pop: number;
    readonly popMeasure: 'RISK_NEUTRAL_Q';
    readonly dividendYield: number;
    readonly maxGain: number;
    readonly maxLoss: number;
  };
}

const TOL = 1e-9;
const REPO_ROOT = process.cwd();
const FIXTURE_PATH = join(REPO_ROOT, 'fixtures', 'web_options_engine_reference.json');
const fixtureRaw = readFileSync(FIXTURE_PATH, 'utf8');
const fixture = JSON.parse(fixtureRaw) as WebOptionsEngineFixture;

const engineSpecifier = '../web/src/components/options/engine';
const derivedSpecifier = '../web/src/components/options/optionsDerived';
const engine = (await import(/* @vite-ignore */ engineSpecifier)) as unknown as EngineModuleApi &
  Record<string, unknown>;
const derived = (await import(/* @vite-ignore */ derivedSpecifier)) as unknown as BuilderDerivedModuleApi;

function expectClose(actual: number, expected: number, tol = TOL, label = ''): void {
  expect(Number.isFinite(actual), `${label}: expected finite, got ${String(actual)}`).toBe(true);
  const diff = Math.abs(actual - expected);
  expect(
    diff,
    `${label}: actual=${String(actual)} expected=${String(expected)} diff=${String(diff)} > tol=${String(tol)}`,
  ).toBeLessThanOrEqual(tol);
}

function occTicker(root: string, expDate: string, type: 'call' | 'put', strike: number): string {
  const compact = expDate.replaceAll('-', '').slice(2);
  const cp = type === 'call' ? 'C' : 'P';
  const kStr = String(Math.round(strike * 1000)).padStart(8, '0');
  return `O:${root}${compact}${cp}${kStr}`;
}

function makeSnapshotContract(opts: {
  readonly ticker: string;
  readonly contractType: 'call' | 'put';
  readonly strike: number;
  readonly expirationDate: string;
  readonly expiryUtcSec: number;
  readonly underlyingTicker: string;
  readonly spot: number;
  readonly bid: number;
  readonly ask: number;
  readonly exerciseStyle: 'american' | 'european' | null;
  readonly nowSec: number;
}): OptionSnapshotContract {
  const midpoint = opts.bid > 0 && opts.ask >= opts.bid ? 0.5 * (opts.bid + opts.ask) : Number.NaN;
  return {
    ticker: opts.ticker,
    contractType: opts.contractType,
    exerciseStyle: opts.exerciseStyle,
    expirationDate: opts.expirationDate,
    expirationTime: opts.expiryUtcSec,
    strikePrice: opts.strike,
    sharesPerContract: 100,
    breakEvenPrice: Number.NaN,
    impliedVolatility: 0.24,
    openInterest: 800,
    greeks: { delta: Number.NaN, gamma: Number.NaN, theta: Number.NaN, vega: Number.NaN },
    greeksMissing: true,
    day: {
      open: midpoint,
      high: midpoint,
      low: midpoint,
      close: midpoint,
      volume: 200,
      vwap: midpoint,
      previousClose: midpoint,
      change: 0,
      changePercent: 0,
      updatedAt: opts.nowSec,
    },
    lastQuote: {
      bid: opts.bid,
      ask: opts.ask,
      midpoint,
      bidSize: 20,
      askSize: 20,
      bidExchange: 1,
      askExchange: 1,
      updatedAt: opts.nowSec,
      timeframe: 'REAL-TIME',
    },
    lastTrade: {
      price: midpoint,
      size: 10,
      exchange: 1,
      conditions: [],
      sipTimestamp: opts.nowSec,
      timeframe: 'REAL-TIME',
    },
    underlyingAsset: {
      ticker: opts.underlyingTicker,
      price: opts.spot,
      sourceField: 'price',
      changeToBreakEven: 0,
      updatedAt: opts.nowSec,
      timeframe: 'REAL-TIME',
    },
    additionalUnderlyings: [],
    isBinary: false,
    isAdjusted: false,
    isNonStandard: false,
  };
}

interface OfflineContractSpec {
  readonly ticker: string;
  readonly contractType: 'call' | 'put';
  readonly strike: number;
  readonly expirationDate: string;
  readonly exerciseStyle: 'american' | 'european';
  readonly underlyingTicker: string;
  readonly bid: number;
  readonly ask: number;
  readonly impliedVolatility: number;
}

function createOfflineParityFetch(params: {
  readonly symbol: string;
  readonly isIndex: boolean;
  readonly spot: number;
  readonly nowSec: number;
  readonly continuousRate: number;
  readonly contracts: readonly OfflineContractSpec[];
}): FetchFn {
  // Treasury yield semi-annual BEY (%) corresponding to continuous rate r:
  // r_bey = 2 * (exp(r / 2) - 1) * 100
  const beyPct = 2 * (Math.exp(params.continuousRate / 2) - 1) * 100;
  const sofrPct = (Math.exp(params.continuousRate * (1 / 365)) - 1) * 360 * 100;
  const jsonRes = (body: unknown): FetchResponse => ({
    ok: true,
    status: 200,
    headers: {},
    text: JSON.stringify(body),
  });

  return (url) => {
    const parsed = new URL(url);
    const { pathname } = parsed;
    if (pathname === '/v3/snapshot') {
      return Promise.resolve(
        jsonRes({
          status: 'OK',
          results: [
            {
              ticker: params.symbol,
              type: params.isIndex ? 'indices' : 'stocks',
              market_status: 'open',
              value: params.spot,
              session: {
                price: params.spot,
                close: params.spot,
                previous_close: params.spot,
                open: params.spot,
                high: params.spot + 0.5,
                low: params.spot - 0.5,
              },
            },
          ],
        }),
      );
    }
    if (pathname.startsWith('/v3/snapshot/options/')) {
      const requestedExp = parsed.searchParams.get('expiration_date');
      const filtered =
        requestedExp !== null
          ? params.contracts.filter((c) => c.expirationDate === requestedExp)
          : params.contracts;
      const tsNs = String(params.nowSec * 1_000_000_000);
      const results = filtered.map((c) => {
        const mid = 0.5 * (c.bid + c.ask);
        return {
          details: {
            ticker: c.ticker,
            expiration_date: c.expirationDate,
            contract_type: c.contractType,
            exercise_style: c.exerciseStyle,
            strike_price: c.strike,
            shares_per_contract: 100,
          },
          implied_volatility: c.impliedVolatility,
          open_interest: 1_000,
          day: {
            close: mid,
            previous_close: mid,
            volume: 250,
            vwap: mid,
            change: 0,
            change_percent: 0,
            last_updated: tsNs,
          },
          last_quote: {
            bid: c.bid,
            ask: c.ask,
            midpoint: mid,
            bid_size: 25,
            ask_size: 25,
            sip_timestamp: tsNs,
          },
          last_trade: {
            price: mid,
            size: 15,
            sip_timestamp: tsNs,
          },
          underlying_asset: {
            ticker: params.symbol,
            price: params.spot,
            timeframe: 'REAL-TIME',
          },
        };
      });
      return Promise.resolve(jsonRes({ status: 'OK', results }));
    }
    if (pathname === '/v3/reference/options/contracts') {
      const requestedExp = parsed.searchParams.get('expiration_date');
      const filtered =
        requestedExp !== null
          ? params.contracts.filter((c) => c.expirationDate === requestedExp)
          : params.contracts;
      return Promise.resolve(
        jsonRes({
          status: 'OK',
          results: filtered.map((c) => ({
            ticker: c.ticker,
            underlying_ticker: c.underlyingTicker,
            contract_type: c.contractType,
            exercise_style: c.exerciseStyle,
            expiration_date: c.expirationDate,
            strike_price: c.strike,
            shares_per_contract: 100,
          })),
        }),
      );
    }
    if (pathname.startsWith('/v2/aggs/ticker/')) {
      const segments = pathname.split('/');
      const timespan = segments[7] ?? 'day';
      const barSec = timespan === 'day' ? 86_400 : 300;
      const count = timespan === 'day' ? 120 : 60;
      const bars: Record<string, unknown>[] = [];
      for (let i = count - 1; i >= 0; i -= 1) {
        const t = Math.floor(params.nowSec / barSec) * barSec - i * barSec;
        bars.push({
          t: t * 1_000,
          o: params.spot,
          h: params.spot + 0.5,
          l: params.spot - 0.5,
          c: params.spot,
          v: 100_000,
          vw: params.spot,
        });
      }
      return Promise.resolve(jsonRes({ status: 'OK', results: bars }));
    }
    if (pathname === '/fed/v1/treasury-yields') {
      return Promise.resolve(
        jsonRes({
          status: 'OK',
          results: [
            {
              date: '2026-10-15',
              yield_1_month: beyPct,
              yield_3_month: beyPct,
              yield_6_month: beyPct,
              yield_1_year: beyPct,
              yield_2_year: beyPct,
              yield_3_year: beyPct,
              yield_5_year: beyPct,
              yield_7_year: beyPct,
              yield_10_year: beyPct,
              yield_20_year: beyPct,
              yield_30_year: beyPct,
            },
          ],
        }),
      );
    }
    if (pathname === '/fed/v1/funding-conditions') {
      return Promise.resolve(
        jsonRes({
          status: 'OK',
          results: [{ date: '2026-10-15', sofr: sofrPct }],
        }),
      );
    }
    return Promise.resolve(jsonRes({ status: 'OK', results: [] }));
  };
}

describe('Pieza P1-5 — Unificación del Motor Web de Opciones y Transparencia de Paridad US', () => {
  it('regenera el fixture del oráculo Python de forma determinista byte a byte', () => {
    const hashBefore = createHash('sha256').update(readFileSync(FIXTURE_PATH)).digest('hex');
    execFileSync('python', [join(REPO_ROOT, 'tools', 'gen_web_options_engine_fixture.py')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    const hashAfter = createHash('sha256').update(readFileSync(FIXTURE_PATH)).digest('hex');
    expect(hashAfter).toBe(hashBefore);
    expect(fixture.meta.piece).toBe('P1-5');
  });

  it('erradica implementaciones paralelas y heurísticas fabricadas en engine.ts', () => {
    expect('bsPrice' in engine).toBe(false);
    const engineSrc = readFileSync(
      join(REPO_ROOT, 'web', 'src', 'components', 'options', 'engine.ts'),
      'utf8',
    );
    expect(engineSrc).not.toContain('0.2316419');
    expect(engineSrc).not.toContain('Math.sqrt(38 /');
    expect(engineSrc).not.toContain('HIST_MEDIAN_IV) * 120');
    expect(engineSrc).not.toContain('function bsPrice');
  });

  it('iguala normCdf (erfc) en colas extremas y valuación BSM (q > 0) / BS2002 americano (tol <= 1e-9)', () => {
    for (const tc of fixture.normTailCases) {
      expectClose(engine.ncdf(tc.x), tc.expectedCdf, TOL, `ncdf(${String(tc.x)})`);
    }

    for (const pc of fixture.pricingCases) {
      const optType = pc.input.contractType === 'call' ? 'C' : 'P';
      const price = engine.priceOptionCanonical(
        optType,
        pc.input.spot,
        pc.input.strike,
        pc.input.days,
        pc.input.volatility,
        pc.input.rate,
        {
          dividendYield: pc.input.dividendYield,
          exerciseStyle: pc.input.exerciseStyle,
        },
      );
      expectClose(price, pc.expected.price, TOL, `${pc.caseId}.price`);

      const greeks = engine.greeksOptionCanonical(
        optType,
        pc.input.spot,
        pc.input.strike,
        pc.input.days,
        pc.input.volatility,
        pc.input.rate,
        {
          dividendYield: pc.input.dividendYield,
          exerciseStyle: pc.input.exerciseStyle,
        },
      );
      expectClose(greeks.price, pc.expected.price, TOL, `${pc.caseId}.greeks.price`);

      if (pc.input.exerciseStyle === 'EUROPEAN') {
        expectClose(greeks.delta, pc.expected.delta ?? Number.NaN, TOL, `${pc.caseId}.delta`);
        expectClose(greeks.gamma, pc.expected.gamma ?? Number.NaN, TOL, `${pc.caseId}.gamma`);
        expectClose(
          greeks.thetaDaily,
          pc.expected.thetaDaily ?? Number.NaN,
          TOL,
          `${pc.caseId}.thetaDaily`,
        );
        expectClose(
          greeks.vegaPer1Pct,
          pc.expected.vegaPer1Pct ?? Number.NaN,
          TOL,
          `${pc.caseId}.vegaPer1Pct`,
        );
        expectClose(greeks.rho, pc.expected.rho ?? Number.NaN, TOL, `${pc.caseId}.rho`);
      } else {
        const euroPrice = engine.priceOptionCanonical(
          optType,
          pc.input.spot,
          pc.input.strike,
          pc.input.days,
          pc.input.volatility,
          pc.input.rate,
          {
            dividendYield: pc.input.dividendYield,
            exerciseStyle: 'EUROPEAN',
          },
        );
        expectClose(
          euroPrice,
          pc.expected.europeanBenchmarkPrice ?? Number.NaN,
          TOL,
          `${pc.caseId}.euroBenchmark`,
        );
        expectClose(
          price - euroPrice,
          pc.expected.earlyExercisePremium ?? Number.NaN,
          TOL,
          `${pc.caseId}.earlyExercisePremium`,
        );
      }
    }
  });

  it('resuelve smileIv sobre PCHIP en log-moneyness forward k = ln(K/F) y devuelve NaN sin parábola sintética', () => {
    const snapshot = engine.createMarketSnapshot({
      asOfUtcSec: 1_792_089_000,
      feedStatus: 'LIVE',
      underlying: 'GGAL',
      market: 'AR',
      spot: 6400,
      rateTna: 30,
      continuousRate: 0.28,
      dividendYield: 0,
      lotSize: 100,
      settlement: 'T+0',
      exerciseCutoffArt: '15:30 ART',
      realizedVol20d: 0.45,
      realizedVol60d: 0.48,
      histMedianIv: 0.5,
      vrpSpread: 0.05,
      historicalCloses: [],
      termStructure: [{ days: 30, label: '30d', expiryCode: 'DI', atm: 0.52 }],
      expiries: [],
      exposureSummary: null,
    }, NaN);
    expect(snapshot.termStructure.length).toBe(1);
    expect(engine.smileIv(6400, 6400, 30, { snapshot })).toBeNaN();
    expect(engine.smileIv(6400, 7200, 30, { snapshot })).toBeNaN();

    const spot = 100;
    const rate = 0.05;
    const divYield = 0.02;
    const t1 = 30 / 365;
    const t2 = 90 / 365;
    const fwd1 = spot * Math.exp((rate - divYield) * t1);
    const fwd2 = spot * Math.exp((rate - divYield) * t2);

    const makeQuotes = (forward: number, baseVol: number): VolQuoteInput[] =>
      [85, 92, 100, 108, 116].map((k) => {
        const logM = Math.log(k / forward);
        const iv = baseVol + 0.18 * logM * logM - 0.06 * logM;
        return {
          strike: k,
          contractType: k >= forward ? ('call' as const) : ('put' as const),
          iv,
          bid: 3.0,
          ask: 3.2,
          openInterest: 500,
        };
      });

    const slice1 = buildVolSlice(
      { timeToExpiry: t1, forward: fwd1, spot, rate, dividendYield: divYield, quotes: makeQuotes(fwd1, 0.24) },
      { forward: fwd1 },
    );
    expect(slice1.isValid).toBe(true);
    expectClose(
      engine.smileIv(spot, 104, 30, { slice: slice1 }),
      evaluateSliceIvAtStrike(slice1, 104),
      1e-12,
      'smileIv(slice, K=104)',
    );
    // Fuera del soporte observado [85, 116] debe devolver NaN (sin extrapolación parabólica).
    expect(engine.smileIv(spot, 140, 30, { slice: slice1 })).toBeNaN();

    const surface = buildVolSurface([
      { timeToExpiry: t1, forward: fwd1, spot, rate, dividendYield: divYield, quotes: makeQuotes(fwd1, 0.24) },
      { timeToExpiry: t2, forward: fwd2, spot, rate, dividendYield: divYield, quotes: makeQuotes(fwd2, 0.27) },
    ]);
    expectClose(
      engine.smileIv(spot, 103, 60, { surface }),
      evaluateSurfaceIvAtStrike(surface, 60 / 365, 103),
      1e-12,
      'smileIv(surface, 60d, K=103)',
    );
  });

  it('calcula ivPercentile empírico exacto, diagnose honesto ("—") y prohíbe rate = 0 ante mkt.rate = NaN', () => {
    for (const ic of fixture.ivPercentileCases) {
      const actual = engine.ivPercentile(ic.iv, ic.sample);
      if (ic.expected === null) {
        expect(actual, ic.caseId).toBeNaN();
      } else {
        expectClose(actual, ic.expected, TOL, ic.caseId);
      }
    }
    expect(engine.ivPercentile(Number.NaN, [0.2, 0.3])).toBeNaN();

    expect(engine.diagnose(Number.NaN)).toBe('—');
    expect(engine.diagnose(null)).toBe('—');
    expect(engine.diagnose(undefined)).toBe('—');
    expect(engine.diagnose(Number.POSITIVE_INFINITY)).toBe('—');
    expect(engine.diagnose(15)).toBe('Barata');
    expect(engine.diagnose(50)).toBe('En rango');
    expect(engine.diagnose(85)).toBe('Cara');

    // Cadena sincronizada con IV observada pero sin precios BBO/mark/last: si mkt.rate es NaN,
    // priceLegs NO debe valuar silenciosamente a tasa cero.
    engine.syncOptionEngineMarket({
      asOfUtcSec: 1_792_089_000,
      feedStatus: 'LIVE',
      underlying: 'SPY',
      market: 'US',
      spot: 500,
      rateTna: null,
      continuousRate: null,
      dividendYield: 0.013,
      lotSize: 100,
      settlement: 'T+0',
      exerciseCutoffArt: '15:30 ART',
      realizedVol20d: 0.18,
      realizedVol60d: 0.19,
      histMedianIv: 0.2,
      vrpSpread: 0.02,
      historicalCloses: [],
      termStructure: [{ days: 30, label: '30d', expiryCode: '2026-11-20', atm: 0.2 }],
      expiries: [
        {
          expiryCode: '2026-11-20',
          expiryLabel: '20 nov',
          expirationDate: '2026-11-20',
          expiryUtcSec: 1_794_681_600,
          days: 30,
          ivAtm: 0.2,
          riskReversal25: null,
          butterfly25: null,
          butterflyArbitrageFree: true,
          strikes: [500],
          calls: [
            {
              symbol: 'O:SPY261120C00500000',
              underlying: 'SPY',
              type: 'call',
              strike: 500,
              expiryCode: '2026-11-20',
              expiryDate: '2026-11-20',
              daysToExpiry: 30,
              bid: null,
              ask: null,
              mark: null,
              last: null,
              volume: 0,
              openInterest: 100,
              iv: 0.2,
              delta: null,
              gamma: null,
              thetaDaily: null,
              vegaPer1Pct: null,
              source: 'MODEL',
            },
          ],
          puts: [],
        },
      ],
      exposureSummary: null,
    });

    const mktNanRate = engine.makeMarket('SPY', 500, 30, Number.NaN, '20 nov', '2026-11-20', [500], 'US');
    const pricedNan = engine.priceLegs(mktNanRate, [{ side: 1, type: 'C', K: 500, ratio: 1 }]);
    expect(pricedNan[0]?.premium).toBeNaN();
    expect(pricedNan[0]?.delta).toBeNaN();
    expect(pricedNan[0]?.thetaDay).toBeNaN();

    const evalNan = engine.evaluate(
      mktNanRate,
      {
        id: 'lc-500',
        family: 'Comprada',
        name: 'Call 500',
        desc: 'test',
        legs: [{ side: 1, type: 'C', K: 500, ratio: 1 }],
      },
      520,
    );
    expect(evalNan.pop).toBeNaN();
  });

  it('resuelve breakevens analíticos exactos (incluyendo >1.85·S, <0.35·S y 3-4 raíces) y PoP lognormal bajo Q (tol <= 1e-9)', () => {
    for (const bc of fixture.builderCases) {
      const builderLegs = bc.input.legs.map((leg, idx) => ({
        ...leg,
        id: `${bc.caseId}-${String(idx)}`,
        delta: 0,
        theta: 0,
      }));
      const res = derived.computeBuilderAnalytics(
        builderLegs,
        bc.input.spot,
        bc.input.days,
        0,
        0,
        bc.input.spot,
        bc.input.days,
        [],
        0,
        {
          rateCont: bc.input.rateCont,
          atmIvDec: bc.input.atmIvDec,
          dividendYield: bc.input.dividendYield,
          exerciseStyle: 'EUROPEAN',
        },
      );

      expectClose(res.totalCommission, bc.expected.totalCommission, TOL, `${bc.caseId}.commission`);
      expect(res.popMeasure).toBe('RISK_NEUTRAL_Q');
      expect(res.breakevens.length).toBe(bc.expected.breakevensCount);
      for (let i = 0; i < bc.expected.breakevens.length; i += 1) {
        const actualBe = res.breakevens[i] ?? Number.NaN;
        const expectedBe = bc.expected.breakevens[i] ?? Number.NaN;
        expectClose(actualBe, expectedBe, TOL, `${bc.caseId}.breakeven[${String(i)}]`);
      }
      expect(res.pop).toBeGreaterThanOrEqual(0);
      expect(res.pop).toBeLessThanOrEqual(1);
      expectClose(res.pop, bc.expected.pop, TOL, `${bc.caseId}.pop`);
    }

    // Conservación exacta de probabilidad en payoffs complementarios sin fricción (PoP_long + PoP_short = 1)
    const ladderPayoff = (s: number): number =>
      Math.max(0, s - 90) - 3 * Math.max(0, s - 100) + 3 * Math.max(0, s - 115) - 3.1;
    const ladderLegs = [
      { id: '1', side: 'Compra' as const, type: 'Call' as const, strike: 90, qty: 1, premium: 10, iv: 25, delta: 0, theta: 0 },
      { id: '2', side: 'Venta' as const, type: 'Call' as const, strike: 100, qty: 3, premium: 5, iv: 25, delta: 0, theta: 0 },
      { id: '3', side: 'Compra' as const, type: 'Call' as const, strike: 115, qty: 3, premium: 2, iv: 25, delta: 0, theta: 0 },
    ];
    const solvedLong = derived.solvePiecewiseLinearBreakevens(ladderLegs, ladderPayoff);
    expect(solvedLong.breakevens.length).toBe(3);
    const popLong = derived.computeExactLognormalPop({
      spot: 100,
      timeToExpiryYears: 45 / 365,
      rate: 0.05,
      dividendYield: 0.02,
      volatility: 0.26,
      breakevens: solvedLong.breakevens,
      nodes: solvedLong.nodes,
      hasValidPayoff: true,
      pnlAtSpot: ladderPayoff,
    });
    const popShort = derived.computeExactLognormalPop({
      spot: 100,
      timeToExpiryYears: 45 / 365,
      rate: 0.05,
      dividendYield: 0.02,
      volatility: 0.26,
      breakevens: solvedLong.breakevens,
      nodes: solvedLong.nodes,
      hasValidPayoff: true,
      pnlAtSpot: (s) => -ladderPayoff(s),
    });
    expectClose(popLong.pop + popShort.pop, 1, 1e-12, 'complementary 3-breakeven PoP conservation');

    // Sensibilidad explícita a dividendYield q > 0 bajo Q (drift = r - q): mayor q reduce PoP de un Call comprado.
    const singleCall = [
      { id: 'c1', side: 'Compra' as const, type: 'Call' as const, strike: 100, qty: 1, premium: 4, iv: 25, delta: 0, theta: 0 },
    ];
    const analyticsQ0 = derived.computeBuilderAnalytics(singleCall, 100, 90, 0, 0, 100, 90, [], 0, {
      rateCont: 0.05,
      atmIvDec: .25,
      dividendYield: 0,
    });
    const analyticsQHigh = derived.computeBuilderAnalytics(singleCall, 100, 90, 0, 0, 100, 90, [], 0, {
      rateCont: 0.05,
      atmIvDec: .25,
      dividendYield: 0.06,
    });
    expect(analyticsQHigh.pop).toBeLessThan(analyticsQ0.pop);

    // Entradas inválidas devuelven NaN sin fallback a 0 o 0.5
    for (const inv of fixture.invalidBuilderCases) {
      const invLegs = inv.input.legs.map((leg, idx) => ({
        ...leg,
        id: `${inv.caseId}-${String(idx)}`,
        delta: 0,
        theta: 0,
      }));
      const rateCont = inv.input.rateCont === 'NaN' ? Number.NaN : inv.input.rateCont;
      const res = derived.computeBuilderAnalytics(
        invLegs,
        inv.input.spot,
        inv.input.days,
        0,
        Number.NaN,
        inv.input.spot,
        inv.input.days,
        [],
        0,
        {
          rateCont, atmIvDec: .25,
          dividendYield: inv.input.dividendYield,
        },
      );
      expect(res.pop, inv.caseId).toBeNaN();
    }
  });

  it('expone forwardSource, dividendYieldSource, null en impliedDividendYield degradado y parityModelLimitation en MarketRuntime', async () => {
    const nowSec = Math.floor(Date.UTC(2026, 9, 15, 18, 0, 0) / 1_000);
    const expDate = new Date((nowSec + 45 * 86_400) * 1_000).toISOString().slice(0, 10);
    const expSec = etExpiryUtcSecFromDate(expDate);
    const tYears = (expSec - nowSec) / (365 * 86_400);
    const r = 0.045;
    const qTrue = 0.018;

    // 1) Unit: entradas faltantes -> UNAVAILABLE / MISSING
    const missingRes = resolveUsExpiryParity(expSec, [], nowSec, 100, undefined, Number.NaN);
    expect(missingRes.forwardSource).toBe('UNAVAILABLE');
    expect(missingRes.dividendYieldSource).toBe('MISSING');
    expect(missingRes.parityDegraded).toBe(true);
    expect(missingRes.forward).toBeNaN();
    expect(missingRes.impliedDividendYield).toBeNaN();
    expect(missingRes.parityModelLimitation).toBeNull();
    expect(evaluateParityForExpiry(expSec, [], nowSec, 100, undefined, Number.NaN)).toBeNull();

    // 2) Unit + Snapshot: < 3 pares de paridad en SPY (2 pares válidos + strikes OTM para PCHIP slice >= 4 nodos)
    const spySpot = 500;
    const spySparseContracts: OfflineContractSpec[] = [];
    for (const k of [495, 500]) {
      const cFair = priceAmericanBjerksund2002({
        spot: spySpot,
        strike: k,
        timeToExpiry: tYears,
        rate: r,
        dividendYield: qTrue,
        volatility: 0.2,
        contractType: 'call',
      });
      const pFair = priceAmericanBjerksund2002({
        spot: spySpot,
        strike: k,
        timeToExpiry: tYears,
        rate: r,
        dividendYield: qTrue,
        volatility: 0.2,
        contractType: 'put',
      });
      spySparseContracts.push(
        {
          ticker: occTicker('SPY', expDate, 'call', k),
          contractType: 'call',
          strike: k,
          expirationDate: expDate,
          exerciseStyle: 'american',
          underlyingTicker: 'SPY',
          bid: cFair - 0.05,
          ask: cFair + 0.05,
          impliedVolatility: 0.2,
        },
        {
          ticker: occTicker('SPY', expDate, 'put', k),
          contractType: 'put',
          strike: k,
          expirationDate: expDate,
          exerciseStyle: 'american',
          underlyingTicker: 'SPY',
          bid: pFair - 0.05,
          ask: pFair + 0.05,
          impliedVolatility: 0.2,
        },
      );
    }
    // Unilateral OTM wings (no Put-Call pair, so validParityPairsCount remains 2 while slice has >= 4 nodes)
    for (const kPut of [470, 480]) {
      const pFair = priceAmericanBjerksund2002({
        spot: spySpot,
        strike: kPut,
        timeToExpiry: tYears,
        rate: r,
        dividendYield: 0,
        volatility: 0.22,
        contractType: 'put',
      });
      spySparseContracts.push({
        ticker: occTicker('SPY', expDate, 'put', kPut),
        contractType: 'put',
        strike: kPut,
        expirationDate: expDate,
        exerciseStyle: 'american',
        underlyingTicker: 'SPY',
        bid: pFair - 0.05,
        ask: pFair + 0.05,
        impliedVolatility: 0.22,
      });
    }
    for (const kCall of [520, 530]) {
      const cFair = priceAmericanBjerksund2002({
        spot: spySpot,
        strike: kCall,
        timeToExpiry: tYears,
        rate: r,
        dividendYield: 0,
        volatility: 0.19,
        contractType: 'call',
      });
      spySparseContracts.push({
        ticker: occTicker('SPY', expDate, 'call', kCall),
        contractType: 'call',
        strike: kCall,
        expirationDate: expDate,
        exerciseStyle: 'american',
        underlyingTicker: 'SPY',
        bid: cFair - 0.05,
        ask: cFair + 0.05,
        impliedVolatility: 0.19,
      });
    }

    const spyRt = new MarketRuntime({
      apiKey: 'p1-5-spy-sparse',
      secrets: ['p1-5-spy-sparse'],
      enableWs: false,
      nowMsFn: () => nowSec * 1_000,
      fetchFn: createOfflineParityFetch({
        symbol: 'SPY',
        isIndex: false,
        spot: spySpot,
        nowSec,
        continuousRate: r,
        contracts: spySparseContracts,
      }),
    });
    const spySnap = await spyRt.getSnapshot('SPY', { expiration: expDate, forceRefresh: true });
    const spyFront = spySnap.volSurfaceSummary?.frontSlice ?? null;
    expect(spyFront).not.toBeNull();
    const expectedSpyAnalyticalFwd =
      spySpot * Math.exp((spyFront?.rate ?? Number.NaN) * (spyFront?.timeToExpiryYears ?? Number.NaN));
    expectClose(spyFront?.forward ?? Number.NaN, expectedSpyAnalyticalFwd, TOL, 'SPY fallback forward');
    expect(spyFront?.forwardSource).toBe('ANALYTICAL_NO_PARITY_FALLBACK');
    expect(spyFront?.dividendYieldSource).toBe('UNVERIFIED_ZERO_FALLBACK');
    expect(spyFront?.parityDegraded).toBe(true);
    expect(spyFront?.validParityPairsCount).toBe(2);
    expect(spyFront?.parityModelLimitation).toBeNull();
    // El dividend yield implícito NO se fabrica como 0 en los DTOs públicos:
    expect(spyFront?.dividendYield).toBeNull();
    expect(spyFront?.impliedDividendYield).toBeNull();
    expect(spyFront?.contingencyDividendYield).toBe(0);
    expect(spySnap.marketContext.treasury.dividendYieldFront).toBeNull();
    expect(spySnap.marketContext.treasury.forwardSourceFront).toBe('ANALYTICAL_NO_PARITY_FALLBACK');
    expect(spySnap.marketContext.treasury.dividendYieldSourceFront).toBe('UNVERIFIED_ZERO_FALLBACK');
    expect(spySnap.marketContext.treasury.parityDegradedFront).toBe(true);

    // 3) >= 3 pares válidos sobre subyacente americano (AAPL) -> PARITY_IMPLIED + EUROPEAN_PARITY_ON_AMERICAN_OPTIONS
    const aaplSpot = 200;
    const aaplContracts: OfflineContractSpec[] = [];
    for (const k of [185, 192.5, 200, 207.5, 215]) {
      const cPx = priceBsm({
        spot: aaplSpot,
        strike: k,
        timeToExpiry: tYears,
        rate: r,
        dividendYield: qTrue,
        volatility: 0.24,
        contractType: 'call',
      });
      const pPx = priceBsm({
        spot: aaplSpot,
        strike: k,
        timeToExpiry: tYears,
        rate: r,
        dividendYield: qTrue,
        volatility: 0.24,
        contractType: 'put',
      });
      aaplContracts.push(
        {
          ticker: occTicker('AAPL', expDate, 'call', k),
          contractType: 'call',
          strike: k,
          expirationDate: expDate,
          exerciseStyle: 'american',
          underlyingTicker: 'AAPL',
          bid: cPx - 0.04,
          ask: cPx + 0.04,
          impliedVolatility: 0.24,
        },
        {
          ticker: occTicker('AAPL', expDate, 'put', k),
          contractType: 'put',
          strike: k,
          expirationDate: expDate,
          exerciseStyle: 'american',
          underlyingTicker: 'AAPL',
          bid: pPx - 0.04,
          ask: pPx + 0.04,
          impliedVolatility: 0.24,
        },
      );
    }

    const aaplRt = new MarketRuntime({
      apiKey: 'p1-5-aapl-parity',
      secrets: ['p1-5-aapl-parity'],
      enableWs: false,
      nowMsFn: () => nowSec * 1_000,
      fetchFn: createOfflineParityFetch({
        symbol: 'AAPL',
        isIndex: false,
        spot: aaplSpot,
        nowSec,
        continuousRate: r,
        contracts: aaplContracts,
      }),
    });
    const aaplSnap = await aaplRt.getSnapshot('AAPL', { expiration: expDate, forceRefresh: true });
    const aaplFront = aaplSnap.volSurfaceSummary?.frontSlice ?? null;
    expect(aaplFront).not.toBeNull();
    expect(aaplFront?.forwardSource).toBe('PARITY_IMPLIED');
    expect(aaplFront?.dividendYieldSource).toBe('PARITY_IMPLIED');
    expect(aaplFront?.parityDegraded).toBe(false);
    expect(aaplFront?.validParityPairsCount).toBe(5);
    expect(aaplFront?.parityModelLimitation).toBe('EUROPEAN_PARITY_ON_AMERICAN_OPTIONS');
    const expectedSliceImpliedQ =
      (aaplFront?.rate ?? Number.NaN) -
      Math.log((aaplFront?.forward ?? Number.NaN) / aaplSpot) /
        (aaplFront?.timeToExpiryYears ?? Number.NaN);
    expectClose(aaplFront?.dividendYield ?? Number.NaN, expectedSliceImpliedQ, TOL, 'AAPL parity implied q');
    expectClose(
      aaplSnap.marketContext.treasury.dividendYieldFront ?? Number.NaN,
      expectedSliceImpliedQ,
      TOL,
      'AAPL marketContext.dividendYieldFront',
    );
    expect(Math.abs((aaplFront?.dividendYield ?? Number.NaN) - qTrue)).toBeLessThan(1e-3);
    expect(aaplSnap.marketContext.treasury.parityModelLimitationFront).toBe(
      'EUROPEAN_PARITY_ON_AMERICAN_OPTIONS',
    );

    const aaplExpiryChain = await aaplRt.getUsOptionExpiryChain('AAPL', expDate);
    expect(aaplExpiryChain.status).toBe('OK');
    expect(aaplExpiryChain.slice?.parityModelLimitation).toBe('EUROPEAN_PARITY_ON_AMERICAN_OPTIONS');

    // 4) >= 3 pares válidos sobre índice europeo (SPX) -> parityModelLimitation === null
    const spxSpot = 5800;
    const spxContracts: OptionSnapshotContract[] = [];
    for (const k of [5700, 5750, 5800, 5850, 5900]) {
      const cPx = priceBsm({
        spot: spxSpot,
        strike: k,
        timeToExpiry: tYears,
        rate: r,
        dividendYield: 0.014,
        volatility: 0.16,
        contractType: 'call',
      });
      const pPx = priceBsm({
        spot: spxSpot,
        strike: k,
        timeToExpiry: tYears,
        rate: r,
        dividendYield: 0.014,
        volatility: 0.16,
        contractType: 'put',
      });
      spxContracts.push(
        makeSnapshotContract({
          ticker: occTicker('SPX', expDate, 'call', k),
          contractType: 'call',
          strike: k,
          expirationDate: expDate,
          expiryUtcSec: expSec,
          underlyingTicker: 'I:SPX',
          spot: spxSpot,
          bid: cPx - 0.1,
          ask: cPx + 0.1,
          exerciseStyle: 'european',
          nowSec,
        }),
        makeSnapshotContract({
          ticker: occTicker('SPX', expDate, 'put', k),
          contractType: 'put',
          strike: k,
          expirationDate: expDate,
          expiryUtcSec: expSec,
          underlyingTicker: 'I:SPX',
          spot: spxSpot,
          bid: pPx - 0.1,
          ask: cPx > 0 ? pPx + 0.1 : 0.2,
          exerciseStyle: 'european',
          nowSec,
        }),
      );
    }
    const spxParity = resolveUsExpiryParity(expSec, spxContracts, nowSec, spxSpot, undefined, r, {
      canonicalSymbol: 'I:SPX',
      isIndex: true,
    });
    expect(spxParity.forwardSource).toBe('PARITY_IMPLIED');
    expect(spxParity.dividendYieldSource).toBe('PARITY_IMPLIED');
    expect(spxParity.parityDegraded).toBe(false);
    expect(spxParity.parityModelLimitation).toBeNull();
    expectClose(spxParity.impliedDividendYield, 0.014, 1e-9, 'SPX impliedDividendYield');
  });
});
