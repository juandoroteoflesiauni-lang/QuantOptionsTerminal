import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONE_HORIZONS,
  DR1_BYMA_LITE_TIME_SCALED_MAX_SESSIONS,
  DR1_IV_ABSOLUTE_FLOOR_ANN,
  DR1_IV_RATIO_GUARD_MIN_RV_ANN,
  DR1_IV_TO_RV_COLLAPSE_RATIO,
  DR1_LEVEL1_CONTEXT_GOVERNANCE,
  DR1_MAX_ORATS_IV_STALENESS_SESSIONS,
  DR1_RV_BASELINE_RW_WINDOW,
  DR1_RV_REFERENCE_HORIZON_BARS,
  DR1_RV_SWING_HORIZON_BARS,
  DR1_VRP_CHEAP_RATIO_THRESHOLD,
  DR1_VRP_RICH_RATIO_THRESHOLD,
  evaluateDr1VolatilityContext,
  toDr1VolatilityContextDto,
  type Dr1VolatilityContextDto,
  type Dr1VolatilityContextInput,
  type Dr1VolatilityContextSnapshot,
} from '../src/core/volatility/index.js';
import type { FetchFn } from '../src/data/types.js';
import {
  ArgentinaMarketRuntime,
  type ArStockDetailResponse,
} from '../src/server/argentinaMarketLoader.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import {
  MarketRuntime,
  type TerminalSnapshotResponse,
  type UsVolSurfaceResponse,
} from '../src/server/marketRuntime.js';
import { OratsHybridClient } from '../src/server/oratsHybridClient.js';

type RunningHttpWsServer = ReturnType<typeof createHttpWsServer>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PATH = path.resolve(REPO_ROOT, 'fixtures/dr1_volatility_context_reference.json');
const GENERATOR_PATH = path.resolve(REPO_ROOT, 'tools/gen_dr1_volatility_context_fixture.py');
const TOLERANCE = 1e-9;
const FAKE_SECRET = 'QOT_F37_SECRET_TOKEN_99317';
const FAKE_ORATS_SECRET = 'QOT_F37_ORATS_SECRET_77219';
const JSON_FORBIDDEN_NUMERIC_RE = /\bNaN\b|\bInfinity\b|-Infinity/;
const FORBIDDEN_DIRECTIONAL_TOKEN = ['src', 'core', 'directional', ''].join('/');
const FORBIDDEN_EXPERIMENTAL_TOKEN = ['EXPERIMENT', 'ONLY'].join('_');
const FORBIDDEN_HAR_IV_TOKEN = ['har', 'iv', 'exploratory'].join('_');
const FORBIDDEN_ALIAS_WORD_RE = new RegExp(`\\b${['ka', 'ppa'].join('')}\\b`, 'i');

const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const reactRuntime = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
};
const reactDomServer = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

interface FixtureCaseEntry {
  readonly input: Dr1VolatilityContextInput;
  readonly expected: Dr1VolatilityContextDto;
}

interface Dr1VolatilityContextReferenceFixture {
  readonly schemaVersion: 'dr1-volatility-context-reference-v1';
  readonly generator: string;
  readonly tolerance: number;
  readonly payloadSha256: string;
  readonly payload: {
    readonly cases: Readonly<Record<string, FixtureCaseEntry>>;
  };
}

interface Dr1ViewModelModule {
  readonly DR1_EMPTY_MESSAGE: string;
  readonly DR1_HEADER_SEAL: string;
  readonly DR1_CONTEXT_ONLY_TAG: string;
  readonly DR1_IV_COLLAPSE_BANNER_TITLE: string;
  readonly DR1_BYMA_LITE_DEGRADED_BANNER: string;
  readonly DR1_CONES_FOOTER_NOTE: string;
  buildDr1VolatilityViewModel(dto: Dr1VolatilityContextDto | null | undefined): {
    readonly available: boolean;
    readonly emptyMessage: string | null;
    readonly overallStatus: string | null;
    readonly headerSeal: string;
    readonly contextOnlyTag: string;
    readonly governanceLevel: string;
    readonly executionAuthorized: boolean;
    readonly containsExperimentalSignals: boolean;
    readonly containsPredictiveHarIv: boolean;
    readonly ivCollapseBanner: {
      readonly visible: boolean;
      readonly title: string;
      readonly reasonCodes: readonly string[];
    };
    readonly degradationBanner: {
      readonly visible: boolean;
      readonly kind: string | null;
      readonly message: string | null;
    };
    readonly vrpDual: {
      readonly status: string | null;
      readonly impliedVolLabel: string;
      readonly rvRef21dLabel: string;
      readonly rvSwing5dLabel: string;
      readonly rvBaseline20dLabel: string;
      readonly vrpVolSpreadLabel: string;
      readonly vrpRatioLabel: string;
      readonly spreadRegime: string;
      readonly regimeTag: string;
    };
    readonly cones: {
      readonly status: string | null;
      readonly method: string | null;
      readonly rows: readonly {
        readonly horizonBars: number;
        readonly horizonLabel: string;
        readonly currentVolLabel: string;
        readonly rangeP10P90Label: string;
        readonly medianP50Label: string;
        readonly percentileLabel: string;
        readonly regimeLabel: string;
      }[];
      readonly footerNote: string;
    };
  };
}

interface Dr1PanelModule {
  readonly Dr1VolatilityContextPanel: unknown;
  readonly default: unknown;
}

const VIEW_MODEL_SPEC = '../web/src/components/stock-detail/dr1VolatilityViewModel.ts';
const PANEL_SPEC = '../web/src/components/stock-detail/Dr1VolatilityContextPanel.tsx';

const committedFixtureBytes = readFileSync(FIXTURE_PATH);
const fixture = JSON.parse(
  committedFixtureBytes.toString('utf8'),
) as Dr1VolatilityContextReferenceFixture;

const activeServers: RunningHttpWsServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      await srv.stop();
    }
  }
});

interface ParityStats {
  maxAbsDiff: number;
  scalarComparisons: number;
}

function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    if (Array.isArray(obj)) {
      for (const item of obj) {
        deepFreeze(item);
      }
    } else {
      for (const value of Object.values(obj as Record<string, unknown>)) {
        deepFreeze(value);
      }
    }
  }
  return obj;
}

function compareDeepWithinTolerance(
  actual: unknown,
  expected: unknown,
  pathLabel: string,
  stats: ParityStats,
): void {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number') {
      expect(typeof actual, pathLabel).toBe('number');
      const actNum = actual as number;
      expect(Number.isFinite(actNum), pathLabel).toBe(true);
      expect(Object.is(actNum, -0), `${pathLabel} must not be -0`).toBe(false);
      const diff = Math.abs(actNum - expected);
      stats.scalarComparisons += 1;
      stats.maxAbsDiff = Math.max(stats.maxAbsDiff, diff);
      expect(
        diff,
        `${pathLabel}: actual=${String(actNum)} expected=${String(expected)} diff=${String(diff)}`,
      ).toBeLessThanOrEqual(TOLERANCE);
      return;
    }
    expect(actual, pathLabel).toEqual(expected);
    return;
  }

  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), pathLabel).toBe(true);
    const actArr = actual as readonly unknown[];
    expect(actArr.length, `${pathLabel}.length`).toBe(expected.length);
    for (let i = 0; i < expected.length; i += 1) {
      compareDeepWithinTolerance(actArr[i], expected[i], `${pathLabel}[${String(i)}]`, stats);
    }
    return;
  }

  expect(actual !== null && typeof actual === 'object', pathLabel).toBe(true);
  const actRec = actual as Record<string, unknown>;
  const expRec = expected as Record<string, unknown>;
  expect(Object.keys(actRec).sort(), `${pathLabel} keys`).toEqual(Object.keys(expRec).sort());
  for (const key of Object.keys(expRec)) {
    compareDeepWithinTolerance(actRec[key], expRec[key], `${pathLabel}.${key}`, stats);
  }
}

/**
 * Verifica que toda posición `null` en el DTO corresponda estrictamente a `Number.NaN`
 * en el snapshot en memoria (y toda posición numérica finita en memoria coincida con el DTO).
 */
function assertRawNaNMatchesDtoNull(
  raw: unknown,
  dto: unknown,
  pathLabel: string,
): { nanCount: number } {
  let nanCount = 0;

  if (dto === null) {
    expect(typeof raw, `${pathLabel}: raw must be number(NaN) where DTO is null`).toBe('number');
    expect(Number.isNaN(raw as number), `${pathLabel}: raw must be NaN where DTO is null`).toBe(
      true,
    );
    return { nanCount: 1 };
  }

  if (typeof dto !== 'object') {
    if (typeof dto === 'number') {
      expect(typeof raw, pathLabel).toBe('number');
      expect(Number.isFinite(raw as number), pathLabel).toBe(true);
      expect(Object.is(raw, dto), `${pathLabel} raw vs dto number mismatch`).toBe(true);
    } else {
      expect(raw, pathLabel).toEqual(dto);
    }
    return { nanCount: 0 };
  }

  if (Array.isArray(dto)) {
    expect(Array.isArray(raw), pathLabel).toBe(true);
    const rawArr = raw as readonly unknown[];
    expect(rawArr.length, `${pathLabel}.length`).toBe(dto.length);
    for (let i = 0; i < dto.length; i += 1) {
      nanCount += assertRawNaNMatchesDtoNull(rawArr[i], dto[i], `${pathLabel}[${String(i)}]`).nanCount;
    }
    return { nanCount };
  }

  expect(raw !== null && typeof raw === 'object', pathLabel).toBe(true);
  const rawRec = raw as Record<string, unknown>;
  const dtoRec = dto as Record<string, unknown>;
  expect(Object.keys(rawRec).sort(), `${pathLabel} keys`).toEqual(Object.keys(dtoRec).sort());
  for (const key of Object.keys(dtoRec)) {
    nanCount += assertRawNaNMatchesDtoNull(rawRec[key], dtoRec[key], `${pathLabel}.${key}`).nanCount;
  }
  return { nanCount };
}

function buildDeterministicDailyBarsMs(
  count: number,
  endUtcSec: number,
  basePrice: number,
  volScale: number,
  seedOffset: number,
): readonly {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly v: number;
  readonly vw: number;
}[] {
  const endDaySec = Math.floor((endUtcSec - 86_400) / 86_400) * 86_400;
  const rows: {
    readonly t: number;
    readonly o: number;
    readonly h: number;
    readonly l: number;
    readonly c: number;
    readonly v: number;
    readonly vw: number;
  }[] = [];

  let prevClose = basePrice;
  for (let i = 0; i < count; i += 1) {
    const tSec = endDaySec - (count - 1 - i) * 86_400;
    const regBoost = 1 + 0.42 * Math.sin((i + seedOffset) * 0.045);
    const rOc =
      volScale *
      regBoost *
      (0.55 * Math.sin((i + seedOffset) * 0.37) +
        0.35 * Math.cos((i + seedOffset) * 0.73) +
        0.22 * Math.sin((i + seedOffset) * 1.19));
    const rGap =
      volScale *
      0.35 *
      regBoost *
      (0.6 * Math.cos((i + seedOffset) * 0.51) - 0.4 * Math.sin((i + seedOffset) * 0.89));
    const o = Number(Math.max(1, prevClose * Math.exp(rGap)).toFixed(4));
    const c = Number(Math.max(1, o * Math.exp(rOc)).toFixed(4));
    const wickFrac =
      volScale *
      regBoost *
      (0.45 + 0.25 * Math.abs(Math.sin((i + seedOffset) * 0.63)));
    const h = Number((Math.max(o, c) * Math.exp(wickFrac)).toFixed(4));
    const l = Number(Math.max(0.5, Math.min(o, c) * Math.exp(-wickFrac)).toFixed(4));
    const v = Math.round(1_200_000 + ((i * 7919 + seedOffset * 131) % 600_000));
    rows.push({
      t: tSec * 1_000,
      o,
      h,
      l,
      c,
      v,
      vw: Number(((h + l + c) / 3).toFixed(4)),
    });
    prevClose = c;
  }
  return rows;
}

function createOfflineUsFetchForF37(asOfUtcSec: number): {
  readonly fetchFn: FetchFn;
  readonly latestDailyIsoDate: string;
} {
  const aaplDaily = buildDeterministicDailyBarsMs(360, asOfUtcSec, 225, 0.011, 11);
  const qqqDaily = buildDeterministicDailyBarsMs(360, asOfUtcSec, 495, 0.010, 29);
  const cernDaily = buildDeterministicDailyBarsMs(360, asOfUtcSec, 94, 0.012, 47);
  const spyDaily = buildDeterministicDailyBarsMs(360, asOfUtcSec, 580, 0.0085, 7);
  const vixDaily = buildDeterministicDailyBarsMs(140, asOfUtcSec, 16.5, 0.025, 3);
  const intraday5m = buildDeterministicDailyBarsMs(220, asOfUtcSec, 225, 0.002, 5).map((r, idx) => ({
    ...r,
    t: (Math.floor((asOfUtcSec - 300) / 300) - (219 - idx)) * 300 * 1_000,
  }));

  const lastAaplRow = aaplDaily[aaplDaily.length - 1];
  const latestDailyIsoDate = new Date((lastAaplRow?.t ?? (asOfUtcSec - 86_400) * 1_000))
    .toISOString()
    .slice(0, 10);

  const spotBySym: Readonly<Record<string, number>> = {
    AAPL: aaplDaily[aaplDaily.length - 1]?.c ?? 225,
    QQQ: qqqDaily[qqqDaily.length - 1]?.c ?? 495,
    CERN: cernDaily[cernDaily.length - 1]?.c ?? 94,
    SPY: spyDaily[spyDaily.length - 1]?.c ?? 580,
  };

  const fetchFn: FetchFn = (url) => {
    const parsed = new URL(url);
    const p = parsed.pathname;

    if (p.includes('/v2/aggs/ticker/')) {
      const m = /\/v2\/aggs\/ticker\/([^/]+)\/range\/(\d+)\/(\w+)\//.exec(p);
      const sym = decodeURIComponent(m?.[1] ?? 'SPY').toUpperCase();
      const tf = m?.[3] ?? 'day';
      let results = spyDaily;
      if (tf === 'minute') {
        results = intraday5m;
      } else if (sym === 'I:VIX') {
        results = vixDaily;
      } else if (sym === 'AAPL') {
        results = aaplDaily;
      } else if (sym === 'QQQ') {
        results = qqqDaily;
      } else if (sym === 'CERN') {
        results = cernDaily;
      } else {
        results = spyDaily;
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({ status: 'OK', ticker: sym, resultsCount: results.length, results }),
        headers: {},
      });
    }

    if (p.startsWith('/v3/snapshot/options/')) {
      const sym = decodeURIComponent(p.split('/').pop() ?? 'SPY').toUpperCase();
      const spot = spotBySym[sym] ?? 200;
      const step = spot >= 200 ? 5 : 2;
      const baseStrike = Math.round(spot / step) * step;
      const strikes = [
        baseStrike - 2 * step,
        baseStrike - step,
        baseStrike,
        baseStrike + step,
        baseStrike + 2 * step,
      ];
      const results: Record<string, unknown>[] = [];
      for (const exp of ['2026-11-20', '2026-12-18']) {
        const expCompact = exp.replace(/-/g, '').slice(2);
        for (const strike of strikes) {
          for (const ct of ['call', 'put'] as const) {
            const occ = `O:${sym}${expCompact}${ct === 'call' ? 'C' : 'P'}${String(Math.round(strike * 1_000)).padStart(8, '0')}`;
            const intrinsic = ct === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
            const mid = Number((intrinsic + spot * 0.025).toFixed(2));
            results.push({
              details: {
                ticker: occ,
                contract_type: ct,
                strike_price: strike,
                expiration_date: exp,
                shares_per_contract: 100,
              },
              day: { volume: 1200, close: mid, open: mid, high: mid + 0.3, low: Math.max(0.05, mid - 0.3) },
              last_quote: {
                bid: Number(Math.max(0.05, mid - 0.05).toFixed(2)),
                ask: Number((mid + 0.05).toFixed(2)),
                bid_size: 40,
                ask_size: 40,
                midpoint: mid,
              },
              open_interest: 4500,
              implied_volatility: 0.24,
              greeks: { delta: ct === 'call' ? 0.5 : -0.5, gamma: 0.02, theta: -0.04, vega: 0.18 },
              underlying_asset: { ticker: sym, price: spot },
            });
          }
        }
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({ status: 'OK', results }),
        headers: {},
      });
    }

    if (p.startsWith('/v3/snapshot') || p.includes('/v2/snapshot/locale/us/markets/stocks/tickers')) {
      const results = Object.entries(spotBySym).map(([ticker, px]) => ({
        ticker,
        type: 'stocks',
        market_status: 'open',
        session: {
          close: px,
          previous_close: Number((px * 0.995).toFixed(4)),
          change: Number((px * 0.005).toFixed(4)),
          change_percent: 0.5,
          high: Number((px * 1.008).toFixed(4)),
          low: Number((px * 0.992).toFixed(4)),
          volume: 12_000_000,
        },
        last_quote: {
          bid: Number((px - 0.02).toFixed(4)),
          ask: Number((px + 0.02).toFixed(4)),
          bid_size: 200,
          ask_size: 200,
          last_updated: asOfUtcSec * 1_000_000_000,
        },
        last_trade: { price: px, size: 100, last_updated: asOfUtcSec * 1_000_000_000 },
      }));
      const tickers = Object.entries(spotBySym).map(([ticker, px]) => ({
        ticker,
        day: { o: px * 0.998, h: px * 1.008, l: px * 0.992, c: px, v: 12_000_000 },
        prevDay: { o: px * 0.993, h: px * 0.999, l: px * 0.990, c: px * 0.995, v: 11_000_000 },
        lastQuote: { p: px - 0.02, P: px + 0.02, s: 200, S: 200, t: asOfUtcSec * 1_000_000_000 },
        lastTrade: { p: px, s: 100, t: asOfUtcSec * 1_000_000_000 },
      }));
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'OK',
          results: [
            ...results,
            {
              ticker: 'I:VIX',
              type: 'indices',
              market_status: 'open',
              value: 16.5,
              session: { close: 16.5, previous_close: 16.8, change: -0.3, change_percent: -1.79 },
            },
          ],
          tickers,
        }),
        headers: {},
      });
    }

    if (p.includes('/fed/v1/treasury-yields')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'OK',
          results: [
            {
              date: latestDailyIsoDate,
              yield_1_month: 4.3,
              yield_3_month: 4.25,
              yield_1_year: 4.1,
              yield_2_year: 4.0,
              yield_10_year: 4.2,
            },
          ],
        }),
        headers: {},
      });
    }

    if (p.includes('/fed/v1/funding-conditions')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'OK',
          results: [{ date: latestDailyIsoDate, sofr: 4.31, sofr_volume: 2_100_000_000_000 }],
        }),
        headers: {},
      });
    }

    if (p.includes('/stocks/v1/dividends') || p.includes('/options/v1/unusual-trades')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({ status: 'OK', results: [] }),
        headers: {},
      });
    }

    return Promise.resolve({ ok: false, status: 404, text: '{"error":"not_found"}', headers: {} });
  };

  return { fetchFn, latestDailyIsoDate };
}

function createOfflineOratsClientForF37(params: {
  readonly iv30dBySymbol: Readonly<Record<string, number>>;
  readonly tradeDate: string;
  readonly nowMsFn: () => number;
  readonly requestedUrls: string[];
}): OratsHybridClient {
  return new OratsHybridClient({
    env: {
      ORATS_API_KEY: FAKE_ORATS_SECRET,
      ORATS_BASE_URL: 'https://api.orats.io/datav2',
    },
    nowMsFn: params.nowMsFn,
    secrets: [FAKE_ORATS_SECRET, FAKE_SECRET],
    fetchFn: (url) => {
      params.requestedUrls.push(url);
      const parsed = new URL(url);
      const ticker = (parsed.searchParams.get('ticker') ?? 'AAPL').toUpperCase();
      const iv30 = params.iv30dBySymbol[ticker] ?? 0.25;
      const spot = ticker === 'CERN' ? 94 : ticker === 'QQQ' ? 495 : 225;

      if (parsed.pathname.includes('/cores')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker,
                  tradeDate: params.tradeDate,
                  stockPrice: spot,
                  smvVol: iv30,
                  iv10d: iv30,
                  iv20d: iv30,
                  iv30d: iv30,
                  iv60d: iv30,
                  iv90d: iv30,
                  iv6m: iv30,
                  iv1y: iv30,
                  exErnIv10d: iv30,
                  exErnIv20d: iv30,
                  exErnIv30d: iv30,
                  exErnIv60d: iv30,
                  exErnIv90d: iv30,
                  fwd30_20: iv30,
                  fwd60_30: iv30,
                  fwd90_60: iv30,
                  impliedMove: 0.03,
                  annIdiv: 0.8,
                  impliedNextDiv: 0.002,
                  borrow30: 0.001,
                  yieldRate: 0.004,
                },
              ],
            }),
          text: () => Promise.resolve('{}'),
        });
      }

      if (parsed.pathname.includes('/strikes')) {
        const strikeBase = Math.round(spot / 5) * 5;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              data: [strikeBase - 5, strikeBase, strikeBase + 5].map((strike) => ({
                strike,
                expirDate: '2026-11-20',
                dte: 35,
                smvVol: iv30,
                callValue: 6,
                putValue: 5,
                callMidIv: iv30,
                putMidIv: iv30,
                delta: 0.5,
                gamma: 0.02,
                theta: -0.03,
                vega: 0.15,
              })),
            }),
          text: () => Promise.resolve('{}'),
        });
      }

      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: [
              {
                ticker,
                tradeDate: params.tradeDate,
                iv: iv30 * 100,
                ivRank1m: 45,
                ivPct1m: 50,
                ivRank1y: 55,
                ivPct1y: 60,
                updatedAt: `${params.tradeDate}T20:45:00Z`,
              },
            ],
          }),
        text: () => Promise.resolve('{}'),
      });
    },
  });
}

function buildArHistoricalSeries(params: {
  readonly count: number;
  readonly quoteUtcSec: number;
  readonly basePrice: number;
  readonly mode: 'LIQUID' | 'DEGRADED_75PCT' | 'ILLIQUID_ABSTAIN';
}): readonly Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const endDaySec = Math.floor((params.quoteUtcSec - 86_400) / 86_400) * 86_400;
  let prevClose = params.basePrice;

  for (let i = params.count - 1; i >= 0; i -= 1) {
    const idx = params.count - 1 - i;
    const tSec = endDaySec - i * 86_400;
    const dateIso = new Date(tSec * 1_000).toISOString().slice(0, 10);

    const isZeroVolDay =
      (params.mode === 'DEGRADED_75PCT' && idx % 4 === 2) ||
      (params.mode === 'ILLIQUID_ABSTAIN' && idx % 4 !== 0);

    if (isZeroVolDay) {
      const flat = Number(prevClose.toFixed(2));
      out.push({ date: dateIso, o: flat, h: flat, l: flat, c: flat, v: 0 });
      continue;
    }

    const ret =
      0.014 * Math.sin(idx * 0.37) +
      0.009 * Math.cos(idx * 0.71) +
      0.0012;
    const c = Number(Math.max(10, prevClose * Math.exp(ret)).toFixed(2));
    const o = Number(Math.max(10, prevClose * Math.exp(ret * 0.25)).toFixed(2));
    const h = Number((Math.max(o, c) * 1.012).toFixed(2));
    const l = Number(Math.max(5, Math.min(o, c) * 0.988).toFixed(2));
    const v =
      params.mode === 'LIQUID'
        ? 550_000 + (idx % 17) * 8_000
        : params.mode === 'DEGRADED_75PCT'
          ? 70_000 + (idx % 11) * 1_500
          : 120 + (idx % 5) * 10;

    out.push({ date: dateIso, o, h, l, c, v });
    prevClose = c;
  }
  return out;
}

function createOfflineArFetchForF37(
  quoteUtcSec: number,
  options: { readonly eodEmptyLive?: boolean } = {},
): FetchFn {
  const isoDate = new Date(quoteUtcSec * 1_000).toISOString();
  const ggalHist = buildArHistoricalSeries({
    count: 180,
    quoteUtcSec,
    basePrice: 7_200,
    mode: 'LIQUID',
  });
  const aluaDegradedHist = buildArHistoricalSeries({
    count: 180,
    quoteUtcSec,
    basePrice: 920,
    mode: 'DEGRADED_75PCT',
  });
  const invjAbstainHist = buildArHistoricalSeries({
    count: 180,
    quoteUtcSec,
    basePrice: 240,
    mode: 'ILLIQUID_ABSTAIN',
  });
  const txarShortHist = buildArHistoricalSeries({
    count: 40,
    quoteUtcSec,
    basePrice: 820,
    mode: 'LIQUID',
  });
  const spyCedearHist = buildArHistoricalSeries({
    count: 180,
    quoteUtcSec,
    basePrice: 36_000,
    mode: 'LIQUID',
  });

  return (url) => {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const p = parsed.pathname;

    if (host.includes('data912')) {
      if (options.eodEmptyLive === true && p.startsWith('/live/')) {
        return Promise.resolve({ ok: true, status: 200, text: '[]', headers: {} });
      }
      if (p === '/live/arg_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GGAL', c: 7500, o: 7420, h: 7560, l: 7390, v: 650_000, px_bid: 7495, px_ask: 7505, pct_change: 1.2, date: isoDate },
            { symbol: 'YPFD', c: 37_440, o: 37_200, h: 37_700, l: 37_100, v: 420_000, px_bid: 37_410, px_ask: 37_470, pct_change: 0.9, date: isoDate },
            { symbol: 'PAMP', c: 3_005, o: 2_980, h: 3_020, l: 2_970, v: 310_000, px_bid: 3_001, px_ask: 3_009, pct_change: 0.6, date: isoDate },
            { symbol: 'BMA', c: 8_736, o: 8_700, h: 8_800, l: 8_680, v: 260_000, px_bid: 8_726, px_ask: 8_746, pct_change: 0.7, date: isoDate },
            { symbol: 'ALUA', c: 950, o: 940, h: 960, l: 935, v: 72_000, px_bid: 948, px_ask: 952, pct_change: 0.8, date: isoDate },
            { symbol: 'INVJ', c: 245, o: 245, h: 245, l: 245, v: 100, px_bid: 240, px_ask: 250, pct_change: 0.0, date: isoDate },
            { symbol: 'TXAR', c: 840, o: 835, h: 845, l: 830, v: 180_000, px_bid: 838, px_ask: 842, pct_change: 0.4, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p === '/live/arg_cedears') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'SPY', c: 37_500, o: 37_200, h: 37_600, l: 37_100, v: 40_000, px_bid: 37_450, px_ask: 37_550, pct_change: 0.5, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p === '/live/arg_options') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GFGC7500DI', c: 414, px_bid: 412, px_ask: 416, q_bid: 50, q_ask: 50, v: 1200, date: isoDate },
            { symbol: 'GFGV7500DI', c: 310, px_bid: 300, px_ask: 320, q_bid: 50, q_ask: 50, v: 900, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p === '/live/arg_bonds') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'AL30', c: 82_500, px_bid: 82_400, px_ask: 82_600, v: 2_000_000, date: isoDate },
            { symbol: 'AL30C', c: 66.0, px_bid: 65.8, px_ask: 66.2, v: 500_000, date: isoDate },
            { symbol: 'GD30', c: 85_000, px_bid: 84_900, px_ask: 85_100, v: 1_500_000, date: isoDate },
            { symbol: 'GD30C', c: 68.0, px_bid: 67.8, px_ask: 68.2, v: 400_000, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p === '/live/mep' || p === '/live/ccl') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { ticker: 'AL30', mark: 1250.0, bid: 1248.0, ask: 1252.0, close: 1250.0, date: isoDate },
            { ticker: 'GD30', mark: 1251.0, bid: 1249.0, ask: 1253.0, close: 1251.0, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p === '/live/usa_adrs' || p === '/live/usa_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GGAL', c: 60.0, px_bid: 59.95, px_ask: 60.05, v: 1_500_000, date: isoDate },
            { symbol: 'YPF', c: 30.0, px_bid: 29.97, px_ask: 30.03, v: 1_200_000, date: isoDate },
            { symbol: 'PAM', c: 60.0, px_bid: 59.94, px_ask: 60.06, v: 800_000, date: isoDate },
            { symbol: 'BMA', c: 70.0, px_bid: 69.92, px_ask: 70.08, v: 600_000, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p.startsWith('/historical/stocks/')) {
        const sym = p.split('/').pop()?.toUpperCase() ?? '';
        const hist =
          sym === 'ALUA'
            ? aluaDegradedHist
            : sym === 'INVJ'
              ? invjAbstainHist
              : sym === 'TXAR'
                ? txarShortHist
                : ggalHist;
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(hist), headers: {} });
      }
      if (p.startsWith('/historical/cedears/')) {
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(spyCedearHist), headers: {} });
      }
      if (p.startsWith('/historical/bonds/')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify(
            buildArHistoricalSeries({ count: 90, quoteUtcSec, basePrice: 82_000, mode: 'LIQUID' }),
          ),
          headers: {},
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: '[]', headers: {} });
    }

    if (host.includes('argentinadatos')) {
      if (p.includes('/cotizaciones/dolares')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { casa: 'contadoconliqui', compra: 1248, venta: 1252, fecha: '2026-10-15' },
            { casa: 'bolsa', compra: 1240, venta: 1244, fecha: '2026-10-15' },
          ]),
          headers: {},
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: '[]', headers: {} });
    }

    return Promise.resolve({ ok: false, status: 404, text: '{}', headers: {} });
  };
}

function assertUiHtmlHygiene(html: string): void {
  expect(html).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
  expect(html).not.toMatch(/backdrop-blur/);
  expect(html).not.toMatch(/animate-pulse/);
  expect(html).not.toMatch(/animate-ping/);
  expect(html).not.toContain(FORBIDDEN_EXPERIMENTAL_TOKEN);
  expect(html).not.toContain(FORBIDDEN_HAR_IV_TOKEN);
}

describe('Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3)', () => {
  it('1. Paridad <= 1e-9 contra oráculo independiente Python stdlib en los 9 casos + determinismo byte-a-byte no mutante en os.tmpdir()', () => {
    expect(fixture.schemaVersion).toBe('dr1-volatility-context-reference-v1');
    expect(fixture.tolerance).toBe(TOLERANCE);
    expect(DR1_IV_ABSOLUTE_FLOOR_ANN).toBe(0.04);
    expect(DR1_IV_TO_RV_COLLAPSE_RATIO).toBe(0.25);
    expect(DR1_IV_RATIO_GUARD_MIN_RV_ANN).toBe(0.1);
    expect(DR1_MAX_ORATS_IV_STALENESS_SESSIONS).toBe(5);
    expect(DR1_VRP_RICH_RATIO_THRESHOLD).toBe(1.15);
    expect(DR1_VRP_CHEAP_RATIO_THRESHOLD).toBe(0.85);
    expect(DR1_RV_REFERENCE_HORIZON_BARS).toBe(21);
    expect(DR1_RV_SWING_HORIZON_BARS).toBe(5);
    expect(DR1_RV_BASELINE_RW_WINDOW).toBe(20);
    expect(DR1_BYMA_LITE_TIME_SCALED_MAX_SESSIONS).toBe(60);

    // Verificar independencia del script Python (stdlib puro, allow_nan=False, sin copiar TS)
    const genSrc = readFileSync(GENERATOR_PATH, 'utf8');
    expect(genSrc).toContain('allow_nan=False');
    expect(genSrc).not.toMatch(
      /^\s*(?:import|from)\s+(?!__future__|argparse|hashlib|json|math|pathlib|statistics|typing)\w+/m,
    );
    expect(genSrc).not.toMatch(/subprocess|os\.system|src\/core|src\/server/);

    // Regeneración determinista byte-a-byte en os.tmpdir() sin mutar el repo
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'qot-f37-'));
    const tmpOutPath = path.join(tmpDir, 'dr1_volatility_context_reference.json');
    try {
      execFileSync('python', [GENERATOR_PATH, '--out', tmpOutPath], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
        timeout: 20_000,
      });

      const regeneratedBytes = readFileSync(tmpOutPath);
      expect(Buffer.compare(committedFixtureBytes, regeneratedBytes)).toBe(0);

      const regeneratedText = regeneratedBytes.toString('utf8');
      expect(regeneratedText.includes('\r\n')).toBe(false);
      expect(JSON_FORBIDDEN_NUMERIC_RE.test(regeneratedText)).toBe(false);

      const nodeFileSha = createHash('sha256').update(regeneratedBytes).digest('hex');
      const committedFileSha = createHash('sha256').update(committedFixtureBytes).digest('hex');
      expect(nodeFileSha).toBe(committedFileSha);

      const canonicalShaPy = execFileSync(
        'python',
        [
          '-c',
          [
            'import hashlib, json, sys',
            'doc = json.loads(open(sys.argv[1], encoding="utf-8").read())',
            'canon = json.dumps(doc["payload"], sort_keys=True, separators=(",", ":"), allow_nan=False)',
            'print(hashlib.sha256(canon.encode("utf-8")).hexdigest(), end="")',
          ].join('; '),
          tmpOutPath,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
      );
      expect(canonicalShaPy).toBe(fixture.payloadSha256);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // Paridad exacta en los 9 casos + inmutabilidad de entradas + NaN en memoria vs null en DTO
    const caseEntries = Object.entries(fixture.payload.cases);
    expect(caseEntries).toHaveLength(9);

    const perCaseSummary: string[] = [];
    let globalMaxAbsDiff = 0;
    let globalScalars = 0;
    let totalNaNPositionsVerified = 0;

    for (const [caseName, entry] of caseEntries) {
      const inputClone = structuredClone(entry.input);
      const beforeJson = JSON.stringify(inputClone);
      const frozenInput = deepFreeze(inputClone);

      const rawSnapshot: Dr1VolatilityContextSnapshot = evaluateDr1VolatilityContext(frozenInput);
      const dto: Dr1VolatilityContextDto = toDr1VolatilityContextDto(rawSnapshot);

      expect(JSON.stringify(frozenInput), `${caseName} input must not be mutated`).toBe(beforeJson);
      expect(rawSnapshot.timestampUnit, `${caseName}.timestampUnit`).toBe('UTC_SECONDS');
      expect(rawSnapshot.governance, `${caseName}.governance`).toEqual(
        DR1_LEVEL1_CONTEXT_GOVERNANCE,
      );

      // Verificar NaN en memoria <-> null en DTO
      const { nanCount } = assertRawNaNMatchesDtoNull(rawSnapshot, dto, `${caseName}.rawVsDto`);
      totalNaNPositionsVerified += nanCount;

      // Verificar JSON-safe estricto
      const serialized = JSON.stringify(dto);
      expect(JSON_FORBIDDEN_NUMERIC_RE.test(serialized), `${caseName} JSON safe`).toBe(false);

      // Paridad profunda <= 1e-9 contra oráculo Python
      const caseStats: ParityStats = { maxAbsDiff: 0, scalarComparisons: 0 };
      compareDeepWithinTolerance(dto, entry.expected, caseName, caseStats);

      // Verificar invariantes estructurales de conos (6 horizontes + monotonicidad cuantiles + notas)
      expect(dto.cones.horizons.map((h) => h.horizonBars)).toEqual([...CONE_HORIZONS]);
      for (const h of dto.cones.horizons) {
        if (h.horizonBars <= 5) {
          expect(h.calibrationNote).toBe('SHORT_HORIZON_CALIBRATED');
        } else if (h.horizonBars === 10 || h.horizonBars === 15) {
          expect(h.calibrationNote).toBe('MEDIUM_HORIZON_PERSISTENCE');
        } else {
          expect(h.calibrationNote).toBe('LONG_HORIZON_REGIME_CLUSTERING');
        }
        if (
          h.p10VolAnn !== null &&
          h.p25VolAnn !== null &&
          h.p50VolAnn !== null &&
          h.p75VolAnn !== null &&
          h.p90VolAnn !== null
        ) {
          expect(h.p10VolAnn).toBeLessThanOrEqual(h.p25VolAnn);
          expect(h.p25VolAnn).toBeLessThanOrEqual(h.p50VolAnn);
          expect(h.p50VolAnn).toBeLessThanOrEqual(h.p75VolAnn);
          expect(h.p75VolAnn).toBeLessThanOrEqual(h.p90VolAnn);
        }
      }

      globalMaxAbsDiff = Math.max(globalMaxAbsDiff, caseStats.maxAbsDiff);
      globalScalars += caseStats.scalarComparisons;
      perCaseSummary.push(
        `${caseName}|status=${dto.overallStatus}|vrp=${dto.vrpDual.status}/${dto.vrpDual.spreadRegime}|scalars=${String(caseStats.scalarComparisons)}|maxAbsDiff=${caseStats.maxAbsDiff.toExponential(3)}`,
      );
    }

    // Verificaciones semánticas explícitas de los 9 casos canónicos
    const c1 = fixture.payload.cases['case_1_us_full_valid_rich_iv']?.expected;
    expect(c1?.overallStatus).toBe('VALID');
    expect(c1?.vrpDual.status).toBe('VALID');
    expect(c1?.vrpDual.spreadRegime).toBe('RICH_IV');
    expect(c1?.ivCollapseGuard.triggered).toBe(false);

    const c2 = fixture.payload.cases['case_2_us_index_low_vol_valid_fair_iv']?.expected;
    expect(c2?.overallStatus).toBe('VALID');
    expect(c2?.universe).toBe('US_INDEX');
    expect(c2?.ivCollapseGuard.triggered).toBe(false);
    expect(c2?.vrpDual.spreadRegime).toBe('FAIR_IV');

    const c3 = fixture.payload.cases['case_3_us_full_ma_iv_absolute_floor_collapse']?.expected;
    expect(c3?.overallStatus).toBe('BLOCKED_IV_COLLAPSE');
    expect(c3?.ivCollapseGuard.triggered).toBe(true);
    expect(c3?.ivCollapseGuard.status).toBe('BLOCKED');
    expect(c3?.ivCollapseGuard.reasonCodes).toContain('IV_FLOOR_MA_COLLAPSE_GUARD');
    expect(c3?.ivCollapseGuard.reasonCodes).toContain('IV_ABSOLUTE_FLOOR_COLLAPSE');
    expect(c3?.vrpDual.status).toBe('BLOCKED_IV_COLLAPSE');
    expect(c3?.vrpDual.vrpVolSpread).toBeNull();
    expect(c3?.vrpDual.vrpVarianceSpread).toBeNull();
    expect(c3?.vrpDual.vrpRatio).toBeNull();
    expect(c3?.vrpDual.spreadRegime).toBe('UNKNOWN');
    expect(c3?.cones.status).toBe('VALID');

    const c4 = fixture.payload.cases['case_4_us_full_ma_iv_ratio_collapse']?.expected;
    expect(c4?.overallStatus).toBe('BLOCKED_IV_COLLAPSE');
    expect(c4?.ivCollapseGuard.triggered).toBe(true);
    expect(c4?.ivCollapseGuard.reasonCodes).toContain('IV_VS_RV_RATIO_COLLAPSE');
    expect(c4?.ivCollapseGuard.reasonCodes).not.toContain('IV_ABSOLUTE_FLOOR_COLLAPSE');
    expect(c4?.cones.status).toBe('VALID');

    const c5 = fixture.payload.cases['case_5_us_full_stale_orats_iv30']?.expected;
    expect(c5?.overallStatus).toBe('DEGRADED');
    expect(c5?.ivCollapseGuard.isStaleIv).toBe(true);
    expect(c5?.ivCollapseGuard.triggered).toBe(false);
    expect(c5?.vrpDual.status).toBe('ABSTAIN');
    expect(c5?.vrpDual.reasonCodes).toContain('STALE_ORATS_IV30');
    expect(c5?.vrpDual.vrpVolSpread).toBeNull();
    expect(c5?.cones.status).toBe('VALID');

    const c6 = fixture.payload.cases['case_6_us_full_missing_orats_iv30']?.expected;
    expect(c6?.overallStatus).toBe('DEGRADED');
    expect(c6?.ivCollapseGuard.status).toBe('UNAVAILABLE');
    expect(c6?.vrpDual.status).toBe('ABSTAIN');
    expect(c6?.vrpDual.reasonCodes).toContain('MISSING_IMPLIED_VOL');
    expect(c6?.cones.status).toBe('VALID');

    const c7 = fixture.payload.cases['case_7_adr_dual_valid']?.expected;
    expect(c7?.overallStatus).toBe('VALID');
    expect(c7?.universe).toBe('ADR_DUAL');
    expect(c7?.vrpDual.status).toBe('VALID');
    expect(c7?.cones.status).toBe('VALID');

    const c8 = fixture.payload.cases['case_8_byma_lite_degraded_time_scaled']?.expected;
    expect(c8?.overallStatus).toBe('DEGRADED');
    expect(c8?.vrpDual.rvRefSource).toBe('BYMA_LITE_TIME_SCALED_60R');
    expect(c8?.cones.method).toBe('TIME_SCALED_PROXY');
    expect(c8?.ivCollapseGuard.status).toBe('NOT_APPLICABLE');
    expect(c8?.vrpDual.status).toBe('NOT_SUPPORTED');
    expect(c8?.vrpDual.reasonCodes).toContain('BYMA_LITE_NO_IV_SURFACE');

    const c9 = fixture.payload.cases['case_9_byma_lite_abstain_and_short_history']?.expected;
    expect(c9?.overallStatus).toBe('ABSTAIN');
    expect(c9?.vrpDual.rvRefSource).toBe('ILLIQUID_BYMA_LITE_BLOCKED');
    expect(c9?.cones.method).toBe('ABSTAIN');
    expect(c9?.cones.status).toBe('ABSTAIN');
    expect(c9?.vrpDual.status).toBe('NOT_SUPPORTED');
    expect(c9?.vrpDual.rvRef21dVolAnn).toBeNull();
    expect(c9?.vrpDual.vrpVolSpread).toBeNull();
    expect(c9?.cones.horizons.every((h) => h.currentVolAnn === null && h.p50VolAnn === null)).toBe(
      true,
    );

    expect(totalNaNPositionsVerified).toBeGreaterThan(50);
    expect(globalScalars).toBeGreaterThan(300);
    expect(globalMaxAbsDiff).toBeLessThanOrEqual(TOLERANCE);

    console.log(
      `[F3-7 Python Oracle Parity] totalScalars=${String(globalScalars)} globalMaxAbsDiff=${globalMaxAbsDiff.toExponential(3)} nanMaskChecked=${String(totalNaNPositionsVerified)}`,
    );
    for (const line of perCaseSummary) {
      console.log(`  - ${line}`);
    }
  });

  it('2. Auditoría estática y runtime de gobernanza Nivel 1 (CONTEXT_ONLY_LEVEL_1, cero tokens prohibidos, F3-4 intacto)', () => {
    // Gobernanza inmutable en runtime
    expect(Object.isFrozen(DR1_LEVEL1_CONTEXT_GOVERNANCE)).toBe(true);
    expect(DR1_LEVEL1_CONTEXT_GOVERNANCE).toEqual({
      level: 'CONTEXT_ONLY_LEVEL_1',
      regimeTag: 'CONTEXT_ONLY',
      executionAuthorized: false,
      containsExperimentalSignals: false,
      containsPredictiveHarIv: false,
    });

    // Verificar F3-4 intacto en top-level src/core/volatility/*.ts
    const topLevelVolatilityTs = readdirSync(path.resolve(REPO_ROOT, 'src/core/volatility'))
      .filter((f) => f.endsWith('.ts'))
      .sort();
    expect(topLevelVolatilityTs).toEqual([
      'conesAndVrp.ts',
      'estimators.ts',
      'harForecast.ts',
      'index.ts',
      'types.ts',
      'v22PromotedEngine.ts',
      'v22PromotedSnapshots.ts',
    ]);

    // Auditoría estática de todos los archivos nuevos de F3-7
    const newF37Files = [
      'src/core/volatility/context/volatilityContextBridge.ts',
      'web/src/components/stock-detail/dr1VolatilityViewModel.ts',
      'web/src/components/stock-detail/Dr1VolatilityContextPanel.tsx',
      'tools/gen_dr1_volatility_context_fixture.py',
      'fixtures/dr1_volatility_context_reference.json',
    ];

    for (const relPath of newF37Files) {
      const absPath = path.resolve(REPO_ROOT, relPath);
      expect(existsSync(absPath), `${relPath} must exist`).toBe(true);
      const content = readFileSync(absPath, 'utf8');
      expect(content.includes(FORBIDDEN_DIRECTIONAL_TOKEN), `${relPath} directional ref`).toBe(
        false,
      );
      expect(content.includes(FORBIDDEN_EXPERIMENTAL_TOKEN), `${relPath} experimental tag`).toBe(
        false,
      );
      expect(content.includes(FORBIDDEN_HAR_IV_TOKEN), `${relPath} har_iv ref`).toBe(false);
      expect(FORBIDDEN_ALIAS_WORD_RE.test(content), `${relPath} forbidden alias`).toBe(false);
    }

    // Puente puro sin reloj oculto
    const bridgeSrc = readFileSync(
      path.resolve(REPO_ROOT, 'src/core/volatility/context/volatilityContextBridge.ts'),
      'utf8',
    );
    expect(bridgeSrc.includes('Date.now')).toBe(false);
    expect(bridgeSrc.includes('new Date')).toBe(false);

    // Verificar runtime en todos los casos del fixture
    for (const [caseName, entry] of Object.entries(fixture.payload.cases)) {
      const dto = toDr1VolatilityContextDto(evaluateDr1VolatilityContext(entry.input));
      expect(dto.governance, `${caseName}.governance`).toEqual({
        level: 'CONTEXT_ONLY_LEVEL_1',
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
        containsExperimentalSignals: false,
        containsPredictiveHarIv: false,
      });
    }
  });

  it('3. Integración HTTP 100 % offline en GET /api/snapshot (US con ORATS, sin ORATS y OPA/M&A IV collapse) y GET /api/ar/stock (BYMA_LITE DEGRADED, ABSTAIN, GGAL, historial corto y EOD_CIERRE)', async () => {
    const asOfUtcSec = Math.floor(Date.UTC(2026, 9, 15, 15, 30, 0) / 1_000); // Jueves RTH
    const asOfMs = asOfUtcSec * 1_000;
    const { fetchFn: usFetch, latestDailyIsoDate } = createOfflineUsFetchForF37(asOfUtcSec);

    // 3A. US sin ORATS (oratsClient: null) -> QQQ hace ZERO llamadas ORATS, conos VALID, vrpDual ABSTAIN (MISSING_IMPLIED_VOL)
    const runtimeNoOrats = new MarketRuntime({
      apiKey: FAKE_SECRET,
      secrets: [FAKE_SECRET],
      fetchFn: usFetch,
      nowMsFn: () => asOfMs,
      enableWs: false,
      oratsClient: null,
    });
    const srvNoOrats = createHttpWsServer({
      runtime: runtimeNoOrats,
      secrets: [FAKE_SECRET],
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    activeServers.push(srvNoOrats);
    const addrNoOrats = await srvNoOrats.start();
    const baseNoOrats = `http://${addrNoOrats.host}:${String(addrNoOrats.port)}`;

    const qqqRes = await fetch(`${baseNoOrats}/api/snapshot?symbol=QQQ&prefetch=0`);
    expect(qqqRes.status).toBe(200);
    const qqqRaw = await qqqRes.text();
    expect(qqqRaw).not.toContain(FAKE_SECRET);
    expect(qqqRaw).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
    const qqqSnap = JSON.parse(qqqRaw) as TerminalSnapshotResponse;
    expect(qqqSnap.dr1VolatilityContext).toBeDefined();
    expect(qqqSnap.dr1VolatilityContext).not.toBeNull();
    expect(qqqSnap.dr1VolatilityContext?.universe).toBe('US_INDEX');
    expect(qqqSnap.dr1VolatilityContext?.cones.status).toBe('VALID');
    expect(qqqSnap.dr1VolatilityContext?.vrpDual.status).toBe('ABSTAIN');
    expect(qqqSnap.dr1VolatilityContext?.vrpDual.reasonCodes).toContain('MISSING_IMPLIED_VOL');
    expect(qqqSnap.dr1VolatilityContext?.overallStatus).toBe('DEGRADED');
    expect(qqqSnap.dr1VolatilityContext?.governance).toEqual(DR1_LEVEL1_CONTEXT_GOVERNANCE);

    // 3B. US con ORATS offline (AAPL VALID + CERN OPA/M&A iv30d=0.01 BLOCKED_IV_COLLAPSE + QQQ 0 llamadas ORATS)
    const oratsRequestedUrls: string[] = [];
    const oratsClient = createOfflineOratsClientForF37({
      iv30dBySymbol: { AAPL: 0.38, CERN: 0.01 },
      tradeDate: latestDailyIsoDate,
      nowMsFn: () => asOfMs,
      requestedUrls: oratsRequestedUrls,
    });
    const runtimeWithOrats = new MarketRuntime({
      apiKey: FAKE_SECRET,
      secrets: [FAKE_SECRET, FAKE_ORATS_SECRET],
      fetchFn: usFetch,
      nowMsFn: () => asOfMs,
      enableWs: false,
      oratsClient,
    });
    const arFetchLive = createOfflineArFetchForF37(asOfUtcSec, { eodEmptyLive: false });
    const arRuntimeLive = new ArgentinaMarketRuntime({
      fetchFn: arFetchLive,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
      minData912IntervalMs: 0,
    });
    const srvMain = createHttpWsServer({
      runtime: runtimeWithOrats,
      arRuntime: arRuntimeLive,
      secrets: [FAKE_SECRET, FAKE_ORATS_SECRET],
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    activeServers.push(srvMain);
    const addrMain = await srvMain.start();
    const baseMain = `http://${addrMain.host}:${String(addrMain.port)}`;

    // QQQ antes de consultar vol-surface: ZERO llamadas ORATS en GET /api/snapshot
    const qqqWithClientRes = await fetch(`${baseMain}/api/snapshot?symbol=QQQ&prefetch=0`);
    expect(qqqWithClientRes.status).toBe(200);
    expect(oratsRequestedUrls).toHaveLength(0);
    const qqqWithClientSnap = (await qqqWithClientRes.json()) as TerminalSnapshotResponse;
    expect(qqqWithClientSnap.dr1VolatilityContext?.cones.status).toBe('VALID');
    expect(qqqWithClientSnap.dr1VolatilityContext?.vrpDual.status).toBe('ABSTAIN');
    expect(qqqWithClientSnap.dr1VolatilityContext?.vrpDual.reasonCodes).toContain(
      'MISSING_IMPLIED_VOL',
    );

    // AAPL: calentar caché ORATS offline vía /api/us/vol-surface y luego consumir desde /api/snapshot con ZERO llamadas extra
    const aaplVolRes = await fetch(`${baseMain}/api/us/vol-surface?symbol=AAPL`);
    expect(aaplVolRes.status).toBe(200);
    const aaplVol = (await aaplVolRes.json()) as UsVolSurfaceResponse;
    expect(aaplVol.status).toBe('OK');
    const oratsCountAfterAaplSurface = oratsRequestedUrls.length;
    expect(oratsCountAfterAaplSurface).toBeGreaterThan(0);

    const aaplSnapRes = await fetch(`${baseMain}/api/snapshot?symbol=AAPL&prefetch=0`);
    expect(aaplSnapRes.status).toBe(200);
    expect(oratsRequestedUrls.length).toBe(oratsCountAfterAaplSurface);
    const aaplSnapRaw = await aaplSnapRes.text();
    expect(aaplSnapRaw).not.toContain(FAKE_SECRET);
    expect(aaplSnapRaw).not.toContain(FAKE_ORATS_SECRET);
    expect(aaplSnapRaw).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
    const aaplSnap = JSON.parse(aaplSnapRaw) as TerminalSnapshotResponse;
    expect(aaplSnap.dr1VolatilityContext).not.toBeNull();
    expect(aaplSnap.dr1VolatilityContext?.universe).toBe('US_FULL');
    expect(aaplSnap.dr1VolatilityContext?.overallStatus).toBe('VALID');
    expect(aaplSnap.dr1VolatilityContext?.cones.status).toBe('VALID');
    expect(aaplSnap.dr1VolatilityContext?.ivCollapseGuard.triggered).toBe(false);
    expect(aaplSnap.dr1VolatilityContext?.vrpDual.status).toBe('VALID');
    expect(aaplSnap.dr1VolatilityContext?.vrpDual.rvRefSource).toBe('LOG_HAR_RV_EXPANDING_21D');
    expect(aaplSnap.dr1VolatilityContext?.vrpDual.impliedVolAnn).toBeCloseTo(0.38, 9);
    expect(aaplSnap.dr1VolatilityContext?.vrpDual.vrpVolSpread).not.toBeNull();

    // CERN: escenario OPA/M&A con ORATS iv30d = 0.01 -> BLOCKED_IV_COLLAPSE, VRP bloqueado (null), conos intactos VALID
    const cernVolRes = await fetch(`${baseMain}/api/us/vol-surface?symbol=CERN`);
    expect(cernVolRes.status).toBe(200);
    const oratsCountAfterCernSurface = oratsRequestedUrls.length;

    const cernSnapRes = await fetch(`${baseMain}/api/snapshot?symbol=CERN&prefetch=0`);
    expect(cernSnapRes.status).toBe(200);
    expect(oratsRequestedUrls.length).toBe(oratsCountAfterCernSurface);
    const cernSnapRaw = await cernSnapRes.text();
    expect(cernSnapRaw).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
    const cernSnap = JSON.parse(cernSnapRaw) as TerminalSnapshotResponse;
    expect(cernSnap.dr1VolatilityContext?.overallStatus).toBe('BLOCKED_IV_COLLAPSE');
    expect(cernSnap.dr1VolatilityContext?.ivCollapseGuard.triggered).toBe(true);
    expect(cernSnap.dr1VolatilityContext?.ivCollapseGuard.status).toBe('BLOCKED');
    expect(cernSnap.dr1VolatilityContext?.ivCollapseGuard.reasonCodes).toContain(
      'IV_FLOOR_MA_COLLAPSE_GUARD',
    );
    expect(cernSnap.dr1VolatilityContext?.ivCollapseGuard.reasonCodes).toContain(
      'IV_ABSOLUTE_FLOOR_COLLAPSE',
    );
    expect(cernSnap.dr1VolatilityContext?.vrpDual.status).toBe('BLOCKED_IV_COLLAPSE');
    expect(cernSnap.dr1VolatilityContext?.vrpDual.vrpVolSpread).toBeNull();
    expect(cernSnap.dr1VolatilityContext?.vrpDual.vrpVarianceSpread).toBeNull();
    expect(cernSnap.dr1VolatilityContext?.vrpDual.vrpRatio).toBeNull();
    expect(cernSnap.dr1VolatilityContext?.vrpDual.spreadRegime).toBe('UNKNOWN');
    expect(cernSnap.dr1VolatilityContext?.cones.status).toBe('VALID');

    // 3C. GET /api/ar/stock: BYMA_LITE DEGRADED (ALUA)
    const arAluaRes = await fetch(`${baseMain}/api/ar/stock?symbol=ALUA`);
    expect(arAluaRes.status).toBe(200);
    const arAluaRaw = await arAluaRes.text();
    expect(arAluaRaw).not.toContain(FAKE_SECRET);
    expect(arAluaRaw).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
    const arAlua = JSON.parse(arAluaRaw) as ArStockDetailResponse;
    expect(arAlua.preTradeGuardrail?.bymaLiteGate.gateStatus).toBe('DEGRADED');
    expect(arAlua.dr1VolatilityContext).not.toBeNull();
    expect(arAlua.dr1VolatilityContext?.universe).toBe('BYMA_LITE');
    expect(arAlua.dr1VolatilityContext?.overallStatus).toBe('DEGRADED');
    expect(arAlua.dr1VolatilityContext?.vrpDual.rvRefSource).toBe('BYMA_LITE_TIME_SCALED_60R');
    expect(arAlua.dr1VolatilityContext?.vrpDual.status).toBe('NOT_SUPPORTED');
    expect(arAlua.dr1VolatilityContext?.vrpDual.reasonCodes).toContain('BYMA_LITE_NO_IV_SURFACE');
    expect(arAlua.dr1VolatilityContext?.cones.method).toBe('TIME_SCALED_PROXY');
    expect(arAlua.dr1VolatilityContext?.governance).toEqual(DR1_LEVEL1_CONTEXT_GOVERNANCE);

    // 3D. GET /api/ar/stock: BYMA_LITE ABSTAIN (INVJ ilíquida)
    const arInvjRes = await fetch(`${baseMain}/api/ar/stock?symbol=INVJ`);
    expect(arInvjRes.status).toBe(200);
    const arInvjRaw = await arInvjRes.text();
    expect(arInvjRaw).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
    const arInvj = JSON.parse(arInvjRaw) as ArStockDetailResponse;
    expect(arInvj.preTradeGuardrail?.bymaLiteGate.gateStatus).toBe('ABSTAIN');
    expect(arInvj.dr1VolatilityContext).not.toBeNull();
    expect(arInvj.dr1VolatilityContext?.overallStatus).toBe('ABSTAIN');
    expect(arInvj.dr1VolatilityContext?.vrpDual.rvRefSource).toBe('ILLIQUID_BYMA_LITE_BLOCKED');
    expect(arInvj.dr1VolatilityContext?.cones.status).toBe('ABSTAIN');
    expect(arInvj.dr1VolatilityContext?.cones.method).toBe('ABSTAIN');
    expect(arInvj.dr1VolatilityContext?.vrpDual.rvRef21dVolAnn).toBeNull();
    expect(arInvj.dr1VolatilityContext?.vrpDual.vrpVolSpread).toBeNull();
    expect(
      arInvj.dr1VolatilityContext?.cones.horizons.every(
        (h) => h.currentVolAnn === null && h.p50VolAnn === null && h.percentileRank01 === null,
      ),
    ).toBe(true);

    // 3E. GET /api/ar/stock: GGAL (líquida AR) + TXAR (historial corto < 60 barras -> null limpio)
    const arGgalRes = await fetch(`${baseMain}/api/ar/stock?symbol=GGAL`);
    expect(arGgalRes.status).toBe(200);
    const arGgalRaw = await arGgalRes.text();
    expect(arGgalRaw).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
    const arGgal = JSON.parse(arGgalRaw) as ArStockDetailResponse;
    expect(arGgal.dr1VolatilityContext).not.toBeNull();
    expect(arGgal.dr1VolatilityContext?.vrpDual.rvRefSource).toBe('BYMA_LITE_TIME_SCALED_60R');
    expect(arGgal.dr1VolatilityContext?.vrpDual.status).toBe('NOT_SUPPORTED');
    expect(arGgal.dr1VolatilityContext?.cones.method).toBe('TIME_SCALED_PROXY');

    const arShortRes = await fetch(`${baseMain}/api/ar/stock?symbol=TXAR`);
    expect(arShortRes.status).toBe(200);
    const arShortRaw = await arShortRes.text();
    expect(arShortRaw).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
    const arShort = JSON.parse(arShortRaw) as ArStockDetailResponse;
    expect(arShort.dr1VolatilityContext).toBeNull();

    // 3F. GET /api/ar/stock en EOD_CIERRE de fin de semana -> degradación limpia a null sin HTTP 500
    const satUtcSec = Math.floor(Date.UTC(2026, 9, 17, 15, 0, 0) / 1_000); // Sábado
    const friCloseSec = Math.floor(Date.UTC(2026, 9, 16, 20, 0, 0) / 1_000);
    const arRuntimeEod = new ArgentinaMarketRuntime({
      fetchFn: createOfflineArFetchForF37(friCloseSec, { eodEmptyLive: true }),
      secrets: [FAKE_SECRET],
      nowMsFn: () => satUtcSec * 1_000,
      minData912IntervalMs: 0,
    });
    const srvEod = createHttpWsServer({
      runtime: runtimeNoOrats,
      arRuntime: arRuntimeEod,
      secrets: [FAKE_SECRET],
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    activeServers.push(srvEod);
    const addrEod = await srvEod.start();
    const arEodRes = await fetch(
      `http://${addrEod.host}:${String(addrEod.port)}/api/ar/stock?symbol=GGAL`,
    );
    expect(arEodRes.status).toBe(200);
    const arEodRaw = await arEodRes.text();
    expect(arEodRaw).not.toMatch(JSON_FORBIDDEN_NUMERIC_RE);
    const arEod = JSON.parse(arEodRaw) as ArStockDetailResponse;
    expect(arEod.feedStatus).toBe('EOD_CIERRE');
    expect(arEod.dr1VolatilityContext).toBeNull();
  }, 20_000);

  it('4. Render SSR (renderToStaticMarkup), higiene UI/código y verificación Perf-3 en web/dist/.vite/manifest.json', async () => {
    const vmMod = (await import(/* @vite-ignore */ VIEW_MODEL_SPEC)) as Dr1ViewModelModule;
    const panelMod = (await import(/* @vite-ignore */ PANEL_SPEC)) as Dr1PanelModule;

    expect(typeof panelMod.Dr1VolatilityContextPanel).toBe('function');
    expect(panelMod.default).toBe(panelMod.Dr1VolatilityContextPanel);

    // Higiene de código fuente en ViewModel y Panel
    const vmSrc = readFileSync(
      path.resolve(REPO_ROOT, 'web/src/components/stock-detail/dr1VolatilityViewModel.ts'),
      'utf8',
    );
    const panelSrc = readFileSync(
      path.resolve(REPO_ROOT, 'web/src/components/stock-detail/Dr1VolatilityContextPanel.tsx'),
      'utf8',
    );
    for (const [name, src] of [
      ['dr1VolatilityViewModel.ts', vmSrc],
      ['Dr1VolatilityContextPanel.tsx', panelSrc],
    ] as const) {
      expect(src, `${name} no backdrop-blur`).not.toMatch(/backdrop-blur/);
      expect(src, `${name} no animate-pulse`).not.toMatch(/animate-pulse/);
      expect(src, `${name} no animate-ping`).not.toMatch(/animate-ping/);
      expect(src, `${name} no setInterval`).not.toMatch(/\bsetInterval\b/);
      expect(src, `${name} no setTimeout`).not.toMatch(/\bsetTimeout\b/);
      expect(src, `${name} no fetch`).not.toMatch(/\bfetch\s*\(/);
      expect(src, `${name} no WebSocket`).not.toMatch(/\bWebSocket\b/);
    }
    // ViewModel debe usar 100 % import type (sin imports de runtime desde src/core/)
    expect(vmSrc).not.toMatch(/^\s*import\s+(?!type\b)/m);

    // Estado null -> fallback explícito '—' sin NaN
    const nullHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr1VolatilityContextPanel, { snapshot: null }),
    );
    assertUiHtmlHygiene(nullHtml);
    expect(nullHtml).toContain(vmMod.DR1_EMPTY_MESSAGE);
    expect(nullHtml).toContain('tabular-nums');
    expect(nullHtml).toContain('font-mono-num');
    expect(nullHtml).toContain('—');

    // (a) US VALID (RICH_IV)
    const usValidDto = fixture.payload.cases['case_1_us_full_valid_rich_iv']?.expected;
    expect(usValidDto).toBeDefined();
    const usValidVm = vmMod.buildDr1VolatilityViewModel(usValidDto);
    expect(usValidVm.available).toBe(true);
    expect(usValidVm.overallStatus).toBe('VALID');
    expect(usValidVm.vrpDual.regimeTag).toBe('RICH');
    expect(usValidVm.ivCollapseBanner.visible).toBe(false);
    expect(usValidVm.cones.rows).toHaveLength(6);

    const usValidHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr1VolatilityContextPanel, { snapshot: usValidDto }),
    );
    assertUiHtmlHygiene(usValidHtml);
    expect(usValidHtml).toContain('Contexto Volatilidad DR-1 · Nivel 1');
    expect(usValidHtml).toContain('CONTEXT_ONLY');
    expect(usValidHtml).toContain('VALID');
    expect(usValidHtml).toContain('RICH');
    expect(usValidHtml).toContain('tabular-nums');
    expect(usValidHtml).toContain('font-mono-num');
    expect(usValidHtml).toContain(vmMod.DR1_CONES_FOOTER_NOTE);
    for (const hLabel of ['2d', '5d', '10d', '15d', '21d', '60d']) {
      expect(usValidHtml).toContain(hLabel);
    }

    // (b) OPA/M&A BLOCKED_IV_COLLAPSE
    const collapseDto =
      fixture.payload.cases['case_3_us_full_ma_iv_absolute_floor_collapse']?.expected;
    expect(collapseDto).toBeDefined();
    const collapseVm = vmMod.buildDr1VolatilityViewModel(collapseDto);
    expect(collapseVm.ivCollapseBanner.visible).toBe(true);
    expect(collapseVm.vrpDual.vrpVolSpreadLabel).toBe('—');
    expect(collapseVm.vrpDual.vrpRatioLabel).toBe('—');
    expect(collapseVm.vrpDual.regimeTag).toBe('—');
    expect(collapseVm.cones.rows.every((r) => r.currentVolLabel !== '—')).toBe(true);

    const collapseHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr1VolatilityContextPanel, { snapshot: collapseDto }),
    );
    assertUiHtmlHygiene(collapseHtml);
    expect(collapseHtml).toContain('Guarda OPA / Colapso IV activa');
    expect(collapseHtml).toContain('BLOCKED_IV_COLLAPSE');
    expect(collapseHtml).toContain('IV_ABSOLUTE_FLOOR_COLLAPSE');
    expect(collapseHtml).toContain('—');
    expect(collapseHtml).toContain('tabular-nums');
    expect(collapseHtml).toContain('font-mono-num');

    // (c) BYMA_LITE DEGRADED
    const bymaDegradedDto =
      fixture.payload.cases['case_8_byma_lite_degraded_time_scaled']?.expected;
    expect(bymaDegradedDto).toBeDefined();
    const bymaDegradedVm = vmMod.buildDr1VolatilityViewModel(bymaDegradedDto);
    expect(bymaDegradedVm.degradationBanner.visible).toBe(true);
    expect(bymaDegradedVm.vrpDual.impliedVolLabel).toBe('—');
    expect(bymaDegradedVm.vrpDual.vrpVolSpreadLabel).toBe('—');
    expect(bymaDegradedVm.vrpDual.vrpRatioLabel).toBe('—');
    expect(bymaDegradedVm.vrpDual.regimeTag).toBe('—');

    const bymaDegradedHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr1VolatilityContextPanel, { snapshot: bymaDegradedDto }),
    );
    assertUiHtmlHygiene(bymaDegradedHtml);
    expect(bymaDegradedHtml).toContain('BYMA_LITE: sin superficie IV local');
    expect(bymaDegradedHtml).toContain('NOT_SUPPORTED');
    expect(bymaDegradedHtml).toContain('—');
    expect(bymaDegradedHtml).toContain('tabular-nums');
    expect(bymaDegradedHtml).toContain('font-mono-num');

    // (d) ABSTAIN (todas las métricas en '—')
    const abstainDto =
      fixture.payload.cases['case_9_byma_lite_abstain_and_short_history']?.expected;
    expect(abstainDto).toBeDefined();
    const abstainVm = vmMod.buildDr1VolatilityViewModel(abstainDto);
    expect(abstainVm.overallStatus).toBe('ABSTAIN');
    expect(abstainVm.vrpDual.impliedVolLabel).toBe('—');
    expect(abstainVm.vrpDual.rvRef21dLabel).toBe('—');
    expect(abstainVm.vrpDual.rvSwing5dLabel).toBe('—');
    expect(abstainVm.vrpDual.rvBaseline20dLabel).toBe('—');
    expect(abstainVm.vrpDual.vrpVolSpreadLabel).toBe('—');
    expect(abstainVm.vrpDual.vrpRatioLabel).toBe('—');
    expect(abstainVm.vrpDual.regimeTag).toBe('—');
    for (const row of abstainVm.cones.rows) {
      expect(row.currentVolLabel).toBe('—');
      expect(row.rangeP10P90Label).toBe('—');
      expect(row.medianP50Label).toBe('—');
      expect(row.percentileLabel).toBe('—');
    }

    const abstainHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr1VolatilityContextPanel, { snapshot: abstainDto }),
    );
    assertUiHtmlHygiene(abstainHtml);
    expect(abstainHtml).toContain('ABSTAIN');
    expect(abstainHtml).toContain('—');
    expect(abstainHtml).toContain('tabular-nums');
    expect(abstainHtml).toContain('font-mono-num');

    // Verificación Perf-3 en web/dist/.vite/manifest.json
    const distDir = path.resolve(REPO_ROOT, 'web/dist');
    const assetsDir = path.resolve(distDir, 'assets');
    const manifestPath = path.resolve(distDir, '.vite/manifest.json');
    expect(existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      {
        readonly file: string;
        readonly name?: string;
        readonly isEntry?: boolean;
        readonly imports?: readonly string[];
        readonly dynamicImports?: readonly string[];
      }
    >;

    // 1. mod-dr1-volatility-*.js existe como chunk diferido aislado
    const dr1Entry = Object.entries(manifest).find(([, rec]) => rec.name === 'mod-dr1-volatility');
    expect(dr1Entry).toBeDefined();
    if (dr1Entry === undefined) {
      throw new Error('Missing mod-dr1-volatility entry in web/dist/.vite/manifest.json');
    }
    const [dr1Key, dr1Rec] = dr1Entry;
    expect(dr1Rec.file).toMatch(/^assets\/mod-dr1-volatility-[^/]+\.js$/);
    expect(existsSync(path.resolve(distDir, dr1Rec.file))).toBe(true);

    // 2. Grafo de imports estáticos 100 % acíclico en todo manifest.json
    const visiting = new Set<string>();
    const done = new Set<string>();
    const assertAcyclic = (nodeKey: string): void => {
      visiting.add(nodeKey);
      for (const dep of manifest[nodeKey]?.imports ?? []) {
        expect(visiting.has(dep), `Static import cycle detected at ${nodeKey} -> ${dep}`).toBe(
          false,
        );
        if (!done.has(dep)) {
          assertAcyclic(dep);
        }
      }
      visiting.delete(nodeKey);
      done.add(nodeKey);
    };
    for (const key of Object.keys(manifest)) {
      if (!done.has(key)) {
        assertAcyclic(key);
      }
    }

    // 3. Ni index.html ni runtime-shared importan estáticamente mod-dr1-volatility
    const collectStaticClosure = (startKey: string): Set<string> => {
      const visited = new Set<string>();
      const queue: string[] = [startKey];
      while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined || visited.has(current)) continue;
        visited.add(current);
        for (const imp of manifest[current]?.imports ?? []) {
          if (!visited.has(imp)) queue.push(imp);
        }
      }
      return visited;
    };

    const indexStaticClosure = collectStaticClosure('index.html');
    expect(indexStaticClosure.has(dr1Key)).toBe(false);
    for (const k of indexStaticClosure) {
      expect(manifest[k]?.file ?? '').not.toContain('mod-dr1-volatility');
    }

    const runtimeSharedEntry = Object.entries(manifest).find(
      ([, rec]) => rec.name === 'runtime-shared',
    );
    expect(runtimeSharedEntry).toBeDefined();
    if (runtimeSharedEntry !== undefined) {
      const runtimeSharedClosure = collectStaticClosure(runtimeSharedEntry[0]);
      expect(runtimeSharedClosure.has(dr1Key)).toBe(false);
    }

    // mod-dr1-volatility no debe importar estáticamente mod-stock-detail ni mod-ggal
    const dr1ImportsJoined = (dr1Rec.imports ?? []).join('\n');
    expect(dr1ImportsJoined).not.toContain('mod-stock-detail');
    expect(dr1ImportsJoined).not.toContain('mod-ggal');

    // 4. marketFeed.worker-*.js intacto en [20_000, 26_000] bytes sin React ni DOM
    const jsAssets = readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
    const workerAsset = jsAssets.find((f) => f.startsWith('marketFeed.worker-'));
    expect(workerAsset).toBeDefined();
    if (workerAsset === undefined) {
      throw new Error('Missing marketFeed.worker chunk in web/dist/assets');
    }
    const workerBuf = readFileSync(path.resolve(assetsDir, workerAsset), 'utf8');
    expect(workerBuf.length).toBeGreaterThanOrEqual(20_000);
    expect(workerBuf.length).toBeLessThanOrEqual(26_000);
    expect(workerBuf).not.toContain('__reactFiber$');
    expect(workerBuf).not.toContain('document.createElement');
  });
});
