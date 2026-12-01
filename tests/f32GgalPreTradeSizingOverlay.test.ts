import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { priceBsm } from '../src/core/options/blackScholes.js';
import {
  DEFAULT_GGAL_PRETRADE_SIZING_PARAMS,
  evaluateGgalPreTradeSizingOverlay,
  toGgalPreTradeSizingOverlayDto,
  type GgalPreTradeSizingInput,
  type GgalPreTradeSizingOverlayDto,
} from '../src/core/ggal/preTradeSizingOverlay.js';
import type { FetchFn } from '../src/data/types.js';
import { ArgentinaMarketRuntime } from '../src/server/argentinaMarketLoader.js';
import {
  GgalSpecialistRuntime,
  type GgalMarginRiskResponse,
  type GgalSpecialistOverviewResponse,
} from '../src/server/ggalSpecialistRuntime.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { BmbBridgeClient } from '../src/server/primaryRofexLoader.js';

type RunningHttpWsServer = ReturnType<typeof createHttpWsServer>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PATH = path.resolve(REPO_ROOT, 'fixtures/ggal_pretrade_sizing_reference.json');
const GENERATOR_PATH = path.resolve(REPO_ROOT, 'tools/gen_ggal_pretrade_sizing_fixture.py');
const TOLERANCE = 1e-9;
const FAKE_SECRET = 'QOT_F32_SECRET_TOKEN_99104';
const JSON_FORBIDDEN_TOKEN = /\bNaN\b|\bInfinity\b|-Infinity/;

const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const reactRuntime = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
};
const reactDomServer = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

interface RawFixtureInput {
  readonly asOfUtcSec: number;
  readonly contractSymbol: string | null;
  readonly side: 'BUY' | 'SELL';
  readonly baseLots: number;
  readonly contractMultiplier?: number;
  readonly optionMidArs: number | null;
  readonly marginPerLotArs: number | null;
  readonly preTradeGuardrail: GgalPreTradeSizingInput['preTradeGuardrail'];
  readonly dr7Confluence: GgalPreTradeSizingInput['dr7Confluence'];
}

interface FixtureCaseRecord {
  readonly caseId: string;
  readonly input: RawFixtureInput;
  readonly expectedDto: GgalPreTradeSizingOverlayDto;
}

interface SizingReferenceFixture {
  readonly schemaVersion: 'f32-ggal-pretrade-sizing-reference-v1';
  readonly generator: string;
  readonly tolerance: number;
  readonly defaultParams: Readonly<Record<string, number>>;
  readonly casesCount: number;
  readonly casesSha256: string;
  readonly cases: readonly FixtureCaseRecord[];
}

interface SizingViewModelModule {
  buildGgalPreTradeSizingViewModel(dto: GgalPreTradeSizingOverlayDto | null | undefined): {
    readonly available: boolean;
    readonly emptyMessage: string | null;
    readonly sizingStatus: string;
    readonly governanceBadge: string;
    readonly governanceLevel: string;
    readonly executionAuthorized: boolean;
    readonly containsExperimentalSignals: boolean;
    readonly lotsSummaryLabel: string;
    readonly adjustedLotsLabel: string;
    readonly baseLotsLabel: string;
    readonly haircuts: {
      readonly liquidityFactorLabel: string;
      readonly cclFactorLabel: string;
      readonly dr7FactorLabel: string;
      readonly combinedFactorLabel: string;
      readonly depthCappedLotsLabel: string;
    };
    readonly marginAndFriction: {
      readonly baseMarginArsLabel: string;
      readonly adjustedMarginArsLabel: string;
      readonly marginCclStressBufferArsLabel: string;
      readonly totalStressedMarginArsLabel: string;
      readonly estimatedExecutionCostArsLabel: string;
    };
    readonly reasonCodes: readonly string[];
  };
}

interface SizingCardModule {
  GgalPreTradeSizingCard: unknown;
}

const VIEW_MODEL_SPEC = '../web/src/components/ggal/ggalPreTradeSizingViewModel.ts';
const CARD_SPEC = '../web/src/components/ggal/GgalPreTradeSizingCard.tsx';

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as SizingReferenceFixture;
const activeServers: RunningHttpWsServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      await srv.stop();
    }
  }
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        deepFreeze(item);
      }
    } else {
      for (const key of Object.keys(value)) {
        deepFreeze((value as Record<string, unknown>)[key]);
      }
    }
  }
  return value;
}

function compareDeepWithinTolerance(
  actual: unknown,
  expected: unknown,
  tol: number,
  keyPath = '$',
): number {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number' && typeof actual === 'number') {
      const diff = Math.abs(actual - expected);
      expect(diff, `Numeric mismatch at ${keyPath}: actual=${String(actual)} expected=${String(expected)}`).toBeLessThanOrEqual(tol);
      return diff;
    }
    expect(actual, `Value mismatch at ${keyPath}`).toBe(expected);
    return 0;
  }

  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `Expected array at ${keyPath}`).toBe(true);
    const actArr = actual as unknown[];
    expect(actArr.length, `Array length mismatch at ${keyPath}`).toBe(expected.length);
    let maxDiff = 0;
    for (let i = 0; i < expected.length; i += 1) {
      const d = compareDeepWithinTolerance(actArr[i], expected[i], tol, `${keyPath}[${String(i)}]`);
      if (d > maxDiff) maxDiff = d;
    }
    return maxDiff;
  }

  expect(actual !== null && typeof actual === 'object', `Expected object at ${keyPath}`).toBe(true);
  const expObj = expected as Record<string, unknown>;
  const actObj = actual as Record<string, unknown>;
  expect(Object.keys(actObj).sort(), `Object keys mismatch at ${keyPath}`).toEqual(
    Object.keys(expObj).sort(),
  );
  let maxDiff = 0;
  for (const key of Object.keys(expObj)) {
    const d = compareDeepWithinTolerance(actObj[key], expObj[key], tol, `${keyPath}.${key}`);
    if (d > maxDiff) maxDiff = d;
  }
  return maxDiff;
}

function assertUiHygiene(html: string): void {
  expect(html).not.toContain('backdrop-blur');
  expect(html).not.toContain('animate-pulse');
  expect(html).not.toContain('animate-ping');
  expect(html).not.toMatch(/\bNaN\b|\bInfinity\b|-Infinity|\bundefined\b/);
  expect(html).not.toContain('EXPERIMENT_ONLY');
}

function buildClosedUsBars(
  count: number,
  endUtcSec: number,
  stepSec: number,
  startPrice: number,
  driftPerBar: number,
): readonly Record<string, number>[] {
  const rows: Record<string, number>[] = [];
  const alignedEndSec = Math.floor((endUtcSec - stepSec) / stepSec) * stepSec;
  for (let i = count - 1; i >= 0; i -= 1) {
    const idx = count - 1 - i;
    const tSec = alignedEndSec - i * stepSec;
    const base = startPrice + idx * driftPerBar + Math.sin(idx * 0.31) * (startPrice * 0.008);
    const o = Number((base * 0.997).toFixed(4));
    const c = Number((base * 1.002).toFixed(4));
    const h = Number((Math.max(o, c) * 1.008).toFixed(4));
    const l = Number((Math.min(o, c) * 0.992).toFixed(4));
    const vw = Number(((o + h + l + c) / 4).toFixed(4));
    rows.push({
      t: tSec * 1_000,
      o,
      h,
      l,
      c,
      v: 900_000 + (idx % 17) * 25_000,
      vw,
    });
  }
  return rows;
}

function createOfflineUsFetch(asOfUtcSec: number): FetchFn {
  const spyDaily = buildClosedUsBars(260, asOfUtcSec, 86_400, 580, 0.08);
  const ggalAdrDaily = buildClosedUsBars(120, asOfUtcSec, 86_400, 54, 0.05);
  const vixDaily = buildClosedUsBars(120, asOfUtcSec, 86_400, 16.5, 0.01);

  return (url) => {
    const parsed = new URL(url);
    const p = parsed.pathname;

    if (p.includes('/v2/aggs/ticker/')) {
      const m = /\/v2\/aggs\/ticker\/([^/]+)\/range\/(\d+)\/(\w+)\//.exec(p);
      const sym = decodeURIComponent(m?.[1] ?? 'SPY').toUpperCase();
      let results = spyDaily;
      if (sym === 'I:VIX') results = vixDaily;
      else if (sym === 'GGAL') results = ggalAdrDaily;
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({ status: 'OK', ticker: sym, resultsCount: results.length, results }),
        headers: {},
      });
    }

    if (p.startsWith('/v3/snapshot/options/')) {
      const sym = p.split('/').pop()?.toUpperCase() ?? 'GGAL';
      const spot = sym === 'GGAL' ? 60 : 600;
      const strikes = [spot - 10, spot - 5, spot, spot + 5, spot + 10];
      const results: Record<string, unknown>[] = [];
      for (const exp of ['2026-12-18', '2027-01-15']) {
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
              implied_volatility: 0.22,
              greeks: { delta: ct === 'call' ? 0.5 : -0.5, gamma: 0.03, theta: -0.05, vega: 0.2 },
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
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'OK',
          results: [
            {
              ticker: 'GGAL',
              type: 'stocks',
              market_status: 'open',
              session: { close: 60.0, previous_close: 59.2, change: 0.8, change_percent: 1.35, high: 60.4, low: 59.0, volume: 1_500_000 },
              last_quote: { bid: 59.95, ask: 60.05, bid_size: 200, ask_size: 200, last_updated: asOfUtcSec * 1_000_000_000 },
              last_trade: { price: 60.0, size: 100, last_updated: asOfUtcSec * 1_000_000_000 },
            },
          ],
          tickers: [
            {
              ticker: 'GGAL',
              day: { o: 59.3, h: 60.4, l: 59.0, c: 60.0, v: 1_500_000 },
              prevDay: { o: 58.8, h: 59.5, l: 58.5, c: 59.2, v: 1_400_000 },
              lastQuote: { p: 59.95, P: 60.05, s: 200, S: 200, t: asOfUtcSec * 1_000_000_000 },
              lastTrade: { p: 60.0, s: 100, t: asOfUtcSec * 1_000_000_000 },
            },
          ],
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
          results: [{ date: '2026-10-15', yield_1_month: 4.3, yield_3_month: 4.25, yield_1_year: 4.1, yield_2_year: 4.0, yield_10_year: 4.2 }],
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
          results: [{ date: '2026-10-15', effective_fed_funds_rate: 4.3, sofr: 4.3 }],
        }),
        headers: {},
      });
    }

    return Promise.resolve({ ok: false, status: 404, text: '{"error":"not_found"}', headers: {} });
  };
}

function createOfflineArFetch(
  quoteUtcSec: number,
  options: { readonly enableBmbL2?: boolean; readonly eodEmptyLive?: boolean } = {},
): FetchFn {
  const isoDate = new Date(quoteUtcSec * 1_000).toISOString();
  const spotArs = 7_500;
  const frontExpSec = Math.floor(Date.UTC(2026, 11, 18, 18, 30, 0) / 1_000);
  const tFront = Math.max(0.05, (frontExpSec - quoteUtcSec) / (365 * 86_400));

  const buildArHist = (base: number): readonly Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    const endDaySec = Math.floor((quoteUtcSec - 86_400) / 86_400) * 86_400;
    for (let i = 59; i >= 0; i -= 1) {
      const idx = 59 - i;
      const tSec = endDaySec - i * 86_400;
      const c = Number((base + idx * (base * 0.002) + Math.sin(idx * 0.35) * (base * 0.012)).toFixed(2));
      const o = Number((c * 0.995).toFixed(2));
      const h = Number((Math.max(o, c) * 1.012).toFixed(2));
      const l = Number((Math.min(o, c) * 0.988).toFixed(2));
      out.push({
        date: new Date(tSec * 1_000).toISOString().slice(0, 10),
        o,
        h,
        l,
        c,
        v: 650_000 + idx * 5_000,
      });
    }
    return out;
  };

  const ggalHist = buildArHist(7_200);
  const bondHist = buildArHist(82_000);
  const cerSeries = Array.from({ length: 60 }, (_, idx) => {
    const d = new Date(Math.floor(quoteUtcSec / 86_400) * 86_400_000 - (60 - idx) * 86_400_000);
    return { fecha: d.toISOString().slice(0, 10), valor: Number((540 * Math.exp(0.0008 * idx)).toFixed(4)) };
  });

  const optionRows: Record<string, unknown>[] = [];
  const optionBooks: Record<string, unknown> = {};
  for (const strike of [7000, 7200, 7500, 7800, 8100]) {
    for (const ct of ['call', 'put'] as const) {
      const sym = `GFG${ct === 'call' ? 'C' : 'V'}${String(strike)}DI`;
      const fair = priceBsm({
        spot: spotArs,
        strike,
        timeToExpiry: tFront,
        rate: 0.30,
        dividendYield: 0,
        volatility: 0.52,
        contractType: ct,
      });
      const px = Number(Math.max(18, fair).toFixed(2));
      const bid = Number((px * 0.992).toFixed(2));
      const ask = Number((px * 1.008).toFixed(2));
      optionRows.push({
        symbol: sym,
        c: px,
        px_bid: bid,
        px_ask: ask,
        q_bid: 30,
        q_ask: 30,
        v: 180_000,
        v_ars: 180_000 * px,
        open_interest: 180_000,
        date: isoDate,
      });
      optionBooks[sym] = {
        symbol: sym,
        settlement: '24hs',
        asOfUtcSec: quoteUtcSec,
        bids: [
          { price: bid, size: 12 },
          { price: Number((bid - 1.5).toFixed(2)), size: 10 },
          { price: Number((bid - 3.0).toFixed(2)), size: 8 },
          { price: Number((bid - 4.5).toFixed(2)), size: 6 },
          { price: Number((bid - 6.0).toFixed(2)), size: 5 },
        ],
        asks: [
          { price: ask, size: 12 },
          { price: Number((ask + 1.5).toFixed(2)), size: 10 },
          { price: Number((ask + 3.0).toFixed(2)), size: 8 },
          { price: Number((ask + 4.5).toFixed(2)), size: 6 },
          { price: Number((ask + 6.0).toFixed(2)), size: 5 },
        ],
      };
    }
  }

  return (url) => {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const p = parsed.pathname;

    if (options.enableBmbL2 === true && host === '127.0.0.1' && parsed.port === '8788' && p === '/snapshot') {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'READY',
          pyhomebrokerInstalled: true,
          lastUpdateUtcSec: quoteUtcSec,
          cauciones: [],
          options: [],
          orderBooksBySymbol: {
            GGAL: {
              symbol: 'GGAL',
              settlement: '24hs',
              asOfUtcSec: quoteUtcSec,
              bids: [
                { price: 7498, size: 500 },
                { price: 7496, size: 450 },
                { price: 7494, size: 400 },
                { price: 7492, size: 350 },
                { price: 7490, size: 300 },
              ],
              asks: [
                { price: 7502, size: 500 },
                { price: 7504, size: 450 },
                { price: 7506, size: 400 },
                { price: 7508, size: 350 },
                { price: 7510, size: 300 },
              ],
            },
            ...optionBooks,
          },
        }),
        headers: {},
      });
    }

    if (host.includes('data912')) {
      if (options.eodEmptyLive === true && p.startsWith('/live/')) {
        if (p === '/live/arg_options') {
          return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(optionRows), headers: {} });
        }
        if (p === '/live/cauciones') {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: JSON.stringify([{ symbol: 'PESOS 1D', days: 1, tna: 32.8, c: 32.8, v_ars: 90_000_000_000 }]),
            headers: {},
          });
        }
        return Promise.resolve({ ok: true, status: 200, text: '[]', headers: {} });
      }
      if (p === '/live/arg_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GGAL', c: 7500, o: 7420, h: 7560, l: 7390, v: 650_000, q_bid: 300, px_bid: 7496, px_ask: 7504, q_ask: 320, prev_close: 7400, pct_change: 1.2, date: isoDate },
            { symbol: 'YPFD', c: 37_440, o: 37_200, h: 37_700, l: 37_100, v: 420_000, px_bid: 37_410, px_ask: 37_470, pct_change: 0.9, date: isoDate },
            { symbol: 'PAMP', c: 3_005, o: 2_980, h: 3_020, l: 2_970, v: 310_000, px_bid: 3_001, px_ask: 3_009, pct_change: 0.6, date: isoDate },
            { symbol: 'BMA', c: 8_736, o: 8_700, h: 8_800, l: 8_680, v: 260_000, px_bid: 8_726, px_ask: 8_746, pct_change: 0.7, date: isoDate },
            { symbol: 'CEPU', c: 1_753, o: 1_740, h: 1_760, l: 1_735, v: 210_000, px_bid: 1_751, px_ask: 1_755, pct_change: 0.5, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p === '/live/arg_options') {
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(optionRows), headers: {} });
      }
      if (p === '/live/cauciones') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([{ symbol: 'PESOS 1D', days: 1, tna: 32.8, c: 32.8, v_ars: 90_000_000_000 }]),
          headers: {},
        });
      }
      if (p === '/live/arg_notes') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([{ symbol: 'S31O6', c: 125.5, px_bid: 125.4, px_ask: 125.6, prev_close: 125.1, tna: 34.2, v_ars: 4_000_000_000 }]),
          headers: {},
        });
      }
      if (p === '/live/arg_bonds') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'AL30', c: 82_500, px_bid: 82_400, px_ask: 82_600, prev_close: 82_000, v: 2_000_000, date: isoDate },
            { symbol: 'AL30C', c: 66.0, px_bid: 65.8, px_ask: 66.2, prev_close: 65.5, v: 500_000, date: isoDate },
            { symbol: 'GD30', c: 85_000, px_bid: 84_900, px_ask: 85_100, prev_close: 84_500, v: 1_500_000, date: isoDate },
            { symbol: 'GD30C', c: 68.0, px_bid: 67.8, px_ask: 68.2, prev_close: 67.5, v: 400_000, date: isoDate },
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
            { symbol: 'GGAL', c: 60.0, px_bid: 59.95, px_ask: 60.05, prev_close: 59.2, v: 1_500_000, date: isoDate },
            { symbol: 'YPF', c: 30.0, px_bid: 29.97, px_ask: 30.03, v: 1_200_000, date: isoDate },
            { symbol: 'PAM', c: 60.0, px_bid: 59.94, px_ask: 60.06, v: 800_000, date: isoDate },
            { symbol: 'BMA', c: 70.0, px_bid: 69.92, px_ask: 70.08, v: 600_000, date: isoDate },
            { symbol: 'CEPU', c: 14.0, px_bid: 13.98, px_ask: 14.02, v: 500_000, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p.startsWith('/historical/bonds/')) {
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(bondHist), headers: {} });
      }
      if (p.startsWith('/historical/')) {
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(ggalHist), headers: {} });
      }
      return Promise.resolve({ ok: true, status: 200, text: '[]', headers: {} });
    }

    if (host.includes('bcra.gob.ar')) {
      if (p === '/estadisticas/v4.0/Monetarias/30') {
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify({ results: cerSeries }), headers: {} });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          results: [
            { idVariable: 6, valor: 30.0, fecha: '2026-10-15' },
            { idVariable: 30, valor: 582.4, fecha: '2026-10-15' },
          ],
        }),
        headers: {},
      });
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

    if (host.includes('newyorkfed.org')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({ refRates: [{ percentRate: 4.3, effectiveDate: '2026-10-15' }] }),
        headers: {},
      });
    }

    if (host.includes('open.bymadata')) {
      return Promise.resolve({ ok: true, status: 200, text: '{"data":[]}', headers: {} });
    }

    return Promise.resolve({ ok: false, status: 404, text: '{}', headers: {} });
  };
}

describe('Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist', () => {
  it('1. Paridad <= 1e-9 contra fixtures/ggal_pretrade_sizing_reference.json (9 casos), NaN en memoria, inmutabilidad y determinismo byte-a-byte', () => {
    expect(fixture.schemaVersion).toBe('f32-ggal-pretrade-sizing-reference-v1');
    expect(fixture.tolerance).toBe(TOLERANCE);
    expect(fixture.cases).toHaveLength(9);

    for (const [k, v] of Object.entries(DEFAULT_GGAL_PRETRADE_SIZING_PARAMS)) {
      expect(fixture.defaultParams[k]).toBe(v);
    }

    // Regeneración determinista byte-a-byte con python en tmpdir (sin mutar working tree ni normalizar \r\n)
    const committedBytes = readFileSync(FIXTURE_PATH);
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'qot-f32-'));
    const tmpOut1 = path.join(tmpDir, 'run1.json');
    const tmpOut2 = path.join(tmpDir, 'run2.json');
    try {
      execFileSync('python', [GENERATOR_PATH, '--out', tmpOut1], { cwd: REPO_ROOT, stdio: 'pipe' });
      const run1Buf = readFileSync(tmpOut1);
      execFileSync('python', [GENERATOR_PATH, '--out', tmpOut2], { cwd: REPO_ROOT, stdio: 'pipe' });
      const run2Buf = readFileSync(tmpOut2);
      expect(Buffer.compare(run1Buf, run2Buf)).toBe(0);
      expect(Buffer.compare(committedBytes, run1Buf)).toBe(0);

      const committedSha = createHash('sha256').update(committedBytes).digest('hex');
      const run1Sha = createHash('sha256').update(run1Buf).digest('hex');
      expect(run1Sha).toBe(committedSha);

      const parsedAfter = JSON.parse(run1Buf.toString('utf8')) as SizingReferenceFixture;
      expect(parsedAfter.casesSha256).toBe(fixture.casesSha256);
      expect(run1Sha.length).toBe(64);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    let globalMaxDiff = 0;
    for (const entry of fixture.cases) {
      const tsInput: GgalPreTradeSizingInput = deepFreeze({
        asOfUtcSec: entry.input.asOfUtcSec,
        contractSymbol: entry.input.contractSymbol,
        side: entry.input.side,
        baseLots: entry.input.baseLots,
        ...(entry.input.contractMultiplier !== undefined
          ? { contractMultiplier: entry.input.contractMultiplier }
          : {}),
        optionMidArs: entry.input.optionMidArs ?? Number.NaN,
        marginPerLotArs: entry.input.marginPerLotArs ?? Number.NaN,
        preTradeGuardrail: entry.input.preTradeGuardrail,
        dr7Confluence: entry.input.dr7Confluence,
      });

      const memOut = evaluateGgalPreTradeSizingOverlay(tsInput);
      const dtoOut = toGgalPreTradeSizingOverlayDto(memOut);

      // Verificación de NaN en memoria donde el DTO serializa null
      if (dtoOut.depthCappedLots === null) {
        expect(Number.isNaN(memOut.depthCappedLots)).toBe(true);
      }
      if (dtoOut.adjustedMarginArs === null) {
        expect(Number.isNaN(memOut.adjustedMarginArs)).toBe(true);
      }
      if (dtoOut.estimatedExecutionCostArs === null) {
        expect(Number.isNaN(memOut.estimatedExecutionCostArs)).toBe(true);
      }

      const rawSerialized = JSON.stringify(dtoOut);
      expect(rawSerialized).not.toMatch(JSON_FORBIDDEN_TOKEN);

      const caseMaxDiff = compareDeepWithinTolerance(
        dtoOut,
        entry.expectedDto,
        TOLERANCE,
        entry.caseId,
      );
      if (caseMaxDiff > globalMaxDiff) {
        globalMaxDiff = caseMaxDiff;
      }
    }
    expect(globalMaxDiff).toBeLessThanOrEqual(TOLERANCE);

    // Aserciones específicas de los 9 escenarios canónicos
    const byId = new Map(fixture.cases.map((c) => [c.caseId, c.expectedDto]));
    expect(byId.get('case_1_unconstrained_full_l2')?.sizingStatus).toBe('UNCONSTRAINED');
    expect(byId.get('case_1_unconstrained_full_l2')?.adjustedLots).toBe(12);

    expect(byId.get('case_2_capped_l1_concentration_and_linear_slippage')?.sizingStatus).toBe('CAPPED');
    expect(byId.get('case_2_capped_l1_concentration_and_linear_slippage')?.liquidityHaircut).toBeCloseTo(0.75, 12);
    expect(byId.get('case_2_capped_l1_concentration_and_linear_slippage')?.depthParticipation).toBeCloseTo(0.50, 12);
    expect(byId.get('case_2_capped_l1_concentration_and_linear_slippage')?.adjustedLots).toBe(11);

    expect(byId.get('case_3_blocked_excessive_wtb_slippage')?.sizingStatus).toBe('BLOCKED');
    expect(byId.get('case_3_blocked_excessive_wtb_slippage')?.adjustedLots).toBe(0);
    expect(byId.get('case_3_blocked_excessive_wtb_slippage')?.reasonCodes).toContain(
      'EXCESSIVE_OPTION_WTB_SLIPPAGE',
    );

    expect(byId.get('case_4_capped_unverified_option_l2_depth')?.sizingStatus).toBe('CAPPED');
    expect(byId.get('case_4_capped_unverified_option_l2_depth')?.liquidityHaircut).toBeCloseTo(0.50, 12);
    expect(byId.get('case_4_capped_unverified_option_l2_depth')?.depthCappedLots).toBeNull();
    expect(byId.get('case_4_capped_unverified_option_l2_depth')?.adjustedLots).toBe(10);

    const c5 = byId.get('case_5_capped_ccl_loo_outlier_and_stress_buffer');
    expect(c5?.sizingStatus).toBe('CAPPED');
    expect(c5?.cclHaircut).toBeCloseTo(0.50, 12);
    expect(c5?.adjustedLots).toBe(8);
    expect(c5?.adjustedMarginArs).toBeCloseTo(240_000, 9);
    // robustSigma=18 / median=1200 = 0.015 => 3*0.015 = 0.045 => 240_000 * 0.045 = 10_800
    expect(c5?.marginCclStressBufferArs).toBeCloseTo(10_800, 9);
    expect(c5?.totalStressedMarginArs).toBeCloseTo(250_800, 9);

    const c6 = byId.get('case_6_capped_dr7_contradiction_and_manski_width');
    expect(c6?.sizingStatus).toBe('CAPPED');
    expect(c6?.dr7Haircut).toBeCloseTo(0.4875, 12);
    expect(c6?.adjustedLots).toBe(9);

    expect(byId.get('case_7_blocked_stale_data_lock_and_dr7_abstain')?.sizingStatus).toBe('BLOCKED');
    expect(byId.get('case_7_blocked_stale_data_lock_and_dr7_abstain')?.adjustedLots).toBe(0);

    const c8 = byId.get('case_8_blocked_missing_margin_requirement');
    expect(c8?.sizingStatus).toBe('BLOCKED');
    expect(c8?.adjustedLots).toBe(0);
    expect(c8?.adjustedMarginArs).toBeNull();
    expect(c8?.reasonCodes).toContain('MISSING_MARGIN_REQUIREMENT');

    expect(byId.get('case_9_unavailable_guardrail_null')?.sizingStatus).toBe('UNAVAILABLE');
    expect(byId.get('case_9_unavailable_guardrail_null')?.adjustedLots).toBeNull();

    // Casos borde adicionales: baseLots inválido, baseLots = 0 sin bloqueo, DR-7 ABSTAIN aislado
    const baseValidCase = fixture.cases[0];
    const unverifiedL2Case = fixture.cases[3];
    if (baseValidCase === undefined || unverifiedL2Case === undefined) {
      throw new Error('Expected canonical cases 0 and 3 in fixture');
    }
    const invalidLotsOut = toGgalPreTradeSizingOverlayDto(
      evaluateGgalPreTradeSizingOverlay({
        asOfUtcSec: baseValidCase.input.asOfUtcSec,
        contractSymbol: 'GFGC7500DI',
        side: 'BUY',
        baseLots: -2,
        optionMidArs: 414,
        marginPerLotArs: 22_500,
        preTradeGuardrail: baseValidCase.input.preTradeGuardrail,
        dr7Confluence: baseValidCase.input.dr7Confluence,
      }),
    );
    expect(invalidLotsOut.sizingStatus).toBe('UNAVAILABLE');
    expect(invalidLotsOut.reasonCodes).toContain('INVALID_SIZING_INPUT');
    expect(invalidLotsOut.adjustedLots).toBeNull();

    const zeroLotsUnblocked = toGgalPreTradeSizingOverlayDto(
      evaluateGgalPreTradeSizingOverlay({
        asOfUtcSec: unverifiedL2Case.input.asOfUtcSec,
        contractSymbol: 'GFGC7500DI',
        side: 'SELL',
        baseLots: 0,
        optionMidArs: 414,
        marginPerLotArs: 25_000,
        preTradeGuardrail: unverifiedL2Case.input.preTradeGuardrail,
        dr7Confluence: unverifiedL2Case.input.dr7Confluence,
      }),
    );
    expect(zeroLotsUnblocked.sizingStatus).toBe('UNCONSTRAINED');
    expect(zeroLotsUnblocked.adjustedLots).toBe(0);
    expect(zeroLotsUnblocked.blocked).toBe(false);
  });

  it('2. Auditoría estática y runtime de gobernanza Nivel 1 (cero referencias a src/core/directional/, EXPERIMENT_ONLY ni identificador reservado OU)', () => {
    const f32Files = [
      'src/core/ggal/preTradeSizingOverlay.ts',
      'web/src/components/ggal/ggalPreTradeSizingViewModel.ts',
      'web/src/components/ggal/GgalPreTradeSizingCard.tsx',
      'tools/gen_ggal_pretrade_sizing_fixture.py',
    ];

    for (const rel of f32Files) {
      const content = readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
      expect(content, `${rel} no debe referenciar src/core/directional`).not.toContain('core/directional');
      expect(content, `${rel} no debe contener señales EXPERIMENT_ONLY`).not.toContain('EXPERIMENT_ONLY');
      expect(content, `${rel} no debe consumir L1 OFI / WMid / Lee-Ready CVD / MLOFI / WOBI`).not.toMatch(
        /\b(?:L1 OFI|WMid|Lee-Ready CVD|MLOFI|WOBI)\b/,
      );
      expect(content, `${rel} debe respetar desambiguación conversionRatio`).not.toMatch(/\bkappa\b/i);
    }

    for (const uiRel of [
      'web/src/components/ggal/ggalPreTradeSizingViewModel.ts',
      'web/src/components/ggal/GgalPreTradeSizingCard.tsx',
    ]) {
      const uiContent = readFileSync(path.resolve(REPO_ROOT, uiRel), 'utf8');
      expect(uiContent).not.toContain('backdrop-blur');
      expect(uiContent).not.toContain('animate-pulse');
      expect(uiContent).not.toContain('animate-ping');
      expect(uiContent).not.toMatch(/\b(?:setInterval|setTimeout|fetch|WebSocket)\b/);
    }

    for (const entry of fixture.cases) {
      expect(entry.expectedDto.governance).toEqual({
        level: 'LEVEL_1_PRE_TRADE',
        executionAuthorized: false,
        containsExperimentalSignals: false,
      });
    }
  });

  it('3. Integración HTTP 100 % offline en GET /api/ar/ggal-specialist/margin-risk y GET /api/ar/ggal-specialist/overview (LIVE L2, STALE_DATA_LOCK, MISSING_AFORO y EOD_CIERRE)', async () => {
    const asOfUtcSec = Math.floor(Date.UTC(2026, 9, 15, 15, 30, 0) / 1_000); // Jueves en rueda
    const asOfMs = asOfUtcSec * 1_000;

    // 3a. LIVE con libro L2 de 5 niveles en GGAL y cadena de opciones BYMA
    const usFetchLive = createOfflineUsFetch(asOfUtcSec);
    const arFetchLiveL2 = createOfflineArFetch(asOfUtcSec, { enableBmbL2: true });
    const usRtLive = new MarketRuntime({
      apiKey: FAKE_SECRET,
      secrets: [FAKE_SECRET],
      fetchFn: usFetchLive,
      nowMsFn: () => asOfMs,
      enableWs: false,
    });
    const bmbClientL2 = new BmbBridgeClient({
      env: {
        BMB_PASSWORD: FAKE_SECRET,
        BMB_BRIDGE_URL: 'http://127.0.0.1:8788',
      },
      fetchFn: arFetchLiveL2,
      nowMsFn: () => asOfMs,
      secrets: [FAKE_SECRET],
    });
    const arRtLiveL2 = new ArgentinaMarketRuntime({
      fetchFn: arFetchLiveL2,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
      minData912IntervalMs: 0,
      bmbClient: bmbClientL2,
    });
    const ggalRtLiveL2 = new GgalSpecialistRuntime({
      runtime: usRtLive,
      arRuntime: arRtLiveL2,
      fetchFn: arFetchLiveL2,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
    });
    const srvLive = createHttpWsServer({
      runtime: usRtLive,
      arRuntime: arRtLiveL2,
      ggalRuntime: ggalRtLiveL2,
      secrets: [FAKE_SECRET],
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    activeServers.push(srvLive);
    const addrLive = await srvLive.start();
    const baseUrlLive = `http://${addrLive.host}:${String(addrLive.port)}`;

    const ovRes = await fetch(`${baseUrlLive}/api/ar/ggal-specialist/overview`);
    expect(ovRes.status).toBe(200);
    const ovRaw = await ovRes.text();
    expect(ovRaw).not.toContain(FAKE_SECRET);
    expect(ovRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const ovJson = JSON.parse(ovRaw) as GgalSpecialistOverviewResponse;
    expect(ovJson.dr7Confluence).toBeDefined();
    expect(ovJson.preTradeGuardrail).toBeDefined();
    expect(ovJson.preTradeSizingOverlay).toBeDefined();
    expect(ovJson.preTradeSizingOverlay?.governance.level).toBe('LEVEL_1_PRE_TRADE');
    expect(ovJson.preTradeSizingOverlay?.baseLots).toBe(8);
    expect(ovJson.preTradeSizingOverlay?.marginPerLotArs).not.toBeNull();
    expect((ovJson.preTradeSizingOverlay?.marginPerLotArs ?? 0) > 0).toBe(true);
    expect(ovJson.preTradeSizingOverlay?.totalStressedMarginArs).not.toBeNull();
    expect(ovJson.preTradeSizingOverlay?.estimatedExecutionCostArs).not.toBeNull();

    const mrRes = await fetch(
      `${baseUrlLive}/api/ar/ggal-specialist/margin-risk?desiredLots=16&side=BUY`,
    );
    expect(mrRes.status).toBe(200);
    const mrRaw = await mrRes.text();
    expect(mrRaw).not.toContain(FAKE_SECRET);
    expect(mrRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const mrJson = JSON.parse(mrRaw) as GgalMarginRiskResponse;
    expect(mrJson.marginRisk).not.toBeNull();
    expect(mrJson.preTradeSizingOverlay).toBeDefined();
    expect(mrJson.preTradeSizingOverlay?.baseLots).toBe(16);
    expect(mrJson.preTradeSizingOverlay?.side).toBe('BUY');
    expect(mrJson.preTradeSizingOverlay?.sizingStatus).not.toBe('UNAVAILABLE');
    expect((mrJson.preTradeSizingOverlay?.adjustedLots ?? 0) > 0).toBe(true);
    expect(mrJson.preTradeSizingOverlay?.adjustedMarginArs).not.toBeNull();
    expect(mrJson.preTradeSizingOverlay?.marginCclStressBufferArs).not.toBeNull();
    expect(mrJson.preTradeSizingOverlay?.totalStressedMarginArs).not.toBeNull();
    expect(mrJson.preTradeSizingOverlay?.estimatedExecutionCostArs).not.toBeNull();

    // 3b. MISSING_AFORO (LECAP sin collateralAforo) -> HTTP 200, BLOCKED, MISSING_MARGIN_REQUIREMENT, adjustedMarginArs: null
    const noAforoRes = await fetch(
      `${baseUrlLive}/api/ar/ggal-specialist/margin-risk?strategyKind=RATIO_SPREAD_1X2&collateralKind=LECAP&collateralValueArs=4000000`,
    );
    expect(noAforoRes.status).toBe(200);
    const noAforoRaw = await noAforoRes.text();
    expect(noAforoRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const noAforoJson = JSON.parse(noAforoRaw) as GgalMarginRiskResponse;
    expect(noAforoJson.marginRisk?.collateralStatus).toBe('MISSING_EXPLICIT_AFORO');
    expect(noAforoJson.preTradeSizingOverlay?.sizingStatus).toBe('BLOCKED');
    expect(noAforoJson.preTradeSizingOverlay?.adjustedLots).toBe(0);
    expect(noAforoJson.preTradeSizingOverlay?.reasonCodes).toContain('MISSING_MARGIN_REQUIREMENT');
    expect(noAforoJson.preTradeSizingOverlay?.baseMarginArs).toBeNull();
    expect(noAforoJson.preTradeSizingOverlay?.adjustedMarginArs).toBeNull();
    expect(noAforoJson.preTradeSizingOverlay?.totalStressedMarginArs).toBeNull();

    // 3c. STALE_DATA_LOCK -> HTTP 200, sizingStatus: 'BLOCKED', adjustedLots: 0, cero NaN
    const arFetchL1 = createOfflineArFetch(asOfUtcSec, { enableBmbL2: false });
    const arRtStale = new ArgentinaMarketRuntime({
      fetchFn: arFetchL1,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
      minData912IntervalMs: 0,
    });
    const staleGgalRt = new GgalSpecialistRuntime({
      runtime: usRtLive,
      arRuntime: arRtStale,
      fetchFn: arFetchL1,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs + 1_200_000,
      maxData912StalenessSec: 60,
    });
    const srvStale = createHttpWsServer({
      runtime: usRtLive,
      arRuntime: arRtStale,
      ggalRuntime: staleGgalRt,
      secrets: [FAKE_SECRET],
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    activeServers.push(srvStale);
    const addrStale = await srvStale.start();
    const baseUrlStale = `http://${addrStale.host}:${String(addrStale.port)}`;

    const staleOvRes = await fetch(`${baseUrlStale}/api/ar/ggal-specialist/overview`);
    expect(staleOvRes.status).toBe(200);
    const staleOvRaw = await staleOvRes.text();
    expect(staleOvRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const staleOv = JSON.parse(staleOvRaw) as GgalSpecialistOverviewResponse;
    expect(staleOv.telemetry.feedStatus).toBe('STALE_DATA_LOCK');
    expect(staleOv.preTradeSizingOverlay?.sizingStatus).toBe('BLOCKED');
    expect(staleOv.preTradeSizingOverlay?.adjustedLots).toBe(0);
    expect(staleOv.preTradeSizingOverlay?.reasonCodes).toContain('PRETRADE_GUARDRAIL_BLOCKED');

    const staleMrRes = await fetch(`${baseUrlStale}/api/ar/ggal-specialist/margin-risk`);
    expect(staleMrRes.status).toBe(200);
    const staleMrRaw = await staleMrRes.text();
    expect(staleMrRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const staleMr = JSON.parse(staleMrRaw) as GgalMarginRiskResponse;
    expect(staleMr.telemetry.feedStatus).toBe('STALE_DATA_LOCK');
    expect(staleMr.preTradeSizingOverlay?.sizingStatus).toBe('BLOCKED');
    expect(staleMr.preTradeSizingOverlay?.adjustedLots).toBe(0);
    expect(staleMr.preTradeSizingOverlay?.reasonCodes).toContain('PRETRADE_GUARDRAIL_BLOCKED');

    // 3d. EOD_CIERRE (sábado) -> degradación honesta sin falsos STALE_DATA_LOCK
    const satUtcSec = Math.floor(Date.UTC(2026, 9, 17, 15, 0, 0) / 1_000);
    const satMs = satUtcSec * 1_000;
    const friCloseSec = Math.floor(Date.UTC(2026, 9, 16, 20, 0, 0) / 1_000);
    const weekendArFetch = createOfflineArFetch(friCloseSec, {
      enableBmbL2: false,
      eodEmptyLive: true,
    });
    const weekendUsFetch = createOfflineUsFetch(friCloseSec);
    const weekendUsRt = new MarketRuntime({
      apiKey: FAKE_SECRET,
      secrets: [FAKE_SECRET],
      fetchFn: weekendUsFetch,
      nowMsFn: () => satMs,
      enableWs: false,
    });
    const weekendArRt = new ArgentinaMarketRuntime({
      fetchFn: weekendArFetch,
      secrets: [FAKE_SECRET],
      nowMsFn: () => satMs,
      minData912IntervalMs: 0,
    });
    const weekendGgalRt = new GgalSpecialistRuntime({
      runtime: weekendUsRt,
      arRuntime: weekendArRt,
      fetchFn: weekendArFetch,
      secrets: [FAKE_SECRET],
      nowMsFn: () => satMs,
    });
    const weekendOv = await weekendGgalRt.getOverview(true);
    expect(weekendOv.telemetry.feedStatus).toBe('EOD_CIERRE');
    expect(weekendOv.preTradeGuardrail?.reasonCodes).not.toContain('FEED_STALE_OR_DISCONNECTED');
    expect(weekendOv.preTradeSizingOverlay?.reasonCodes).toContain('UNVERIFIED_OPTION_L2_DEPTH');
    expect(JSON.stringify(weekendOv)).not.toMatch(JSON_FORBIDDEN_TOKEN);

    const weekendMr = await weekendGgalRt.getMarginAndRiskReport({ desiredLots: 16, side: 'SELL' }, false);
    expect(weekendMr.telemetry.feedStatus).toBe('EOD_CIERRE');
    expect(weekendMr.preTradeSizingOverlay?.reasonCodes).toContain('UNVERIFIED_OPTION_L2_DEPTH');
    expect(JSON.stringify(weekendMr)).not.toMatch(JSON_FORBIDDEN_TOKEN);
  }, 20_000);

  it('4. Render SSR (renderToStaticMarkup), higiene UI (tabular-nums, font-mono-num, —) y preservación Perf-3 en mod-ggal', async () => {
    const vmMod = (await import(/* @vite-ignore */ VIEW_MODEL_SPEC)) as SizingViewModelModule;
    const cardMod = (await import(/* @vite-ignore */ CARD_SPEC)) as SizingCardModule;

    // Estado null / UNAVAILABLE
    const nullVm = vmMod.buildGgalPreTradeSizingViewModel(null);
    expect(nullVm.available).toBe(false);
    expect(nullVm.governanceBadge).toBe('Control Pre-Trade Nivel 1');
    expect(nullVm.adjustedLotsLabel).toBe('—');
    expect(nullVm.marginAndFriction.adjustedMarginArsLabel).toBe('—');

    const nullHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(cardMod.GgalPreTradeSizingCard, { overlay: null }),
    );
    assertUiHygiene(nullHtml);
    expect(nullHtml).toContain('Control Pre-Trade Nivel 1');
    expect(nullHtml).toContain('tabular-nums');
    expect(nullHtml).toContain('font-mono-num');
    expect(nullHtml).toContain('—');

    // Renderizar los 9 casos de referencia del fixture y verificar cero NaN y sello Nivel 1
    for (const c of fixture.cases) {
      const html = reactDomServer.renderToStaticMarkup(
        reactRuntime.createElement(cardMod.GgalPreTradeSizingCard, {
          overlay: c.expectedDto,
          sourceContextLabel: 'Motor 6 · Estrategia Activa',
        }),
      );
      assertUiHygiene(html);
      expect(html).toContain('Control Pre-Trade Nivel 1');
      expect(html).toContain('tabular-nums');
      expect(html).toContain('font-mono-num');
    }

    const c5Dto = fixture.cases.find((c) => c.caseId === 'case_5_capped_ccl_loo_outlier_and_stress_buffer')?.expectedDto;
    const c5Html = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(cardMod.GgalPreTradeSizingCard, { overlay: c5Dto }),
    );
    expect(c5Html).toContain('8 / 16 lotes');
    expect(c5Html).toContain('$ 240,000');
    expect(c5Html).toContain('$ 10,800');
    expect(c5Html).toContain('$ 250,800');
    expect(c5Html).toContain('CCL_LOO_OUTLIER_HAIRCUT');

    const c8Dto = fixture.cases.find((c) => c.caseId === 'case_8_blocked_missing_margin_requirement')?.expectedDto;
    const c8Vm = vmMod.buildGgalPreTradeSizingViewModel(c8Dto);
    expect(c8Vm.marginAndFriction.adjustedMarginArsLabel).toBe('—');
    expect(c8Vm.marginAndFriction.totalStressedMarginArsLabel).toBe('—');

    // Verificación Perf-3 sobre web/dist/.vite/manifest.json y marketFeed.worker-*.js
    const distDir = path.resolve(REPO_ROOT, 'web/dist');
    const manifestPath = path.resolve(distDir, '.vite/manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      {
        readonly file: string;
        readonly name?: string;
        readonly imports?: readonly string[];
      }
    >;

    const modGgalEntry = Object.entries(manifest).find(([, rec]) => rec.name === 'mod-ggal');
    expect(modGgalEntry).toBeDefined();
    if (modGgalEntry !== undefined) {
      const [modGgalKey] = modGgalEntry;
      // Clausura estática inicial de index.html NO debe incluir mod-ggal
      const visited = new Set<string>();
      const queue: string[] = ['index.html'];
      while (queue.length > 0) {
        const key = queue.shift();
        if (key === undefined || visited.has(key)) continue;
        visited.add(key);
        for (const imp of manifest[key]?.imports ?? []) {
          if (!visited.has(imp)) queue.push(imp);
        }
      }
      expect(visited.has(modGgalKey)).toBe(false);
    }

    // DAG 100 % acíclico en manifest.json
    const visiting = new Set<string>();
    const done = new Set<string>();
    const assertAcyclic = (key: string): void => {
      visiting.add(key);
      for (const dep of manifest[key]?.imports ?? []) {
        expect(visiting.has(dep)).toBe(false);
        if (!done.has(dep)) assertAcyclic(dep);
      }
      visiting.delete(key);
      done.add(key);
    };
    for (const k of Object.keys(manifest)) {
      if (!done.has(k)) assertAcyclic(k);
    }

    // marketFeed.worker-*.js intacto en 20_000..26_000 B
    const assetsDir = path.resolve(distDir, 'assets');
    const workerAsset = readdirSync(assetsDir).find((f) => f.startsWith('marketFeed.worker-'));
    expect(workerAsset).toBeDefined();
    if (workerAsset !== undefined) {
      const workerBytes = readFileSync(path.resolve(assetsDir, workerAsset)).length;
      expect(workerBytes).toBeGreaterThanOrEqual(20_000);
      expect(workerBytes).toBeLessThanOrEqual(26_000);
    }
  });
});
