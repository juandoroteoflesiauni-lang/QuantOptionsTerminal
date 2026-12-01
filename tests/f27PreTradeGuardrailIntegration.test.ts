import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluatePreTradeGuardrailSnapshot,
  toPreTradeGuardrailSnapshotDto,
  type PreTradeGuardrailBridgeInput,
  type PreTradeGuardrailSnapshotDto,
} from '../src/core/econometrics/index.js';
import type { FetchFn } from '../src/data/types.js';
import {
  ArgentinaMarketRuntime,
  type ArStockDetailResponse,
} from '../src/server/argentinaMarketLoader.js';
import {
  GgalSpecialistRuntime,
  type GgalSpecialistOverviewResponse,
} from '../src/server/ggalSpecialistRuntime.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { BmbBridgeClient } from '../src/server/primaryRofexLoader.js';

type RunningHttpWsServer = ReturnType<typeof createHttpWsServer>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PATH = path.resolve(REPO_ROOT, 'fixtures/pretrade_guardrail_reference.json');
const GENERATOR_PATH = path.resolve(REPO_ROOT, 'tools/gen_pretrade_guardrail_fixture.py');
const TOLERANCE = 1e-9;
const FAKE_SECRET = 'QOT_F27_SECRET_TOKEN_88421';
const JSON_FORBIDDEN_TOKEN = /\bNaN\b|\bInfinity\b|-Infinity/;

const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const reactRuntime = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
};
const reactDomServer = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

interface FixtureCaseEntry {
  readonly input: PreTradeGuardrailBridgeInput;
  readonly expected: PreTradeGuardrailSnapshotDto;
}

interface PreTradeReferenceFixture {
  readonly schemaVersion: 'pretrade-guardrail-reference-v1';
  readonly generator: string;
  readonly tolerance: number;
  readonly payloadSha256: string;
  readonly payload: {
    readonly guardrailCases: Readonly<Record<string, FixtureCaseEntry>>;
  };
}

interface ViewModelModule {
  buildPreTradeGuardrailViewModel(dto: PreTradeGuardrailSnapshotDto | null | undefined): {
    readonly available: boolean;
    readonly emptyMessage: string | null;
    readonly overallStatus: string | null;
    readonly governanceBadge: string;
    readonly governanceLevel: string;
    readonly executionAuthorized: boolean;
    readonly containsExperimentalSignals: boolean;
    readonly walkTheBook: {
      readonly status: string | null;
      readonly hasOptionRow: boolean;
      readonly optionMultiplierBadge: string | null;
      readonly buy: {
        readonly vwapPriceLabel: string;
        readonly coveragePctLabel: string;
        readonly executionBadge: string;
        readonly level1ConcentrationPctLabel: string;
        readonly level1ConcentrationAlert: boolean;
        readonly level1AlertBadge: string | null;
      };
    };
    readonly cclLoo: {
      readonly status: string | null;
      readonly weightedMedianCclMidLabel: string;
      readonly targetLogBasisBpsLabel: string;
      readonly targetIsOutlier: boolean;
      readonly outlierBadgeLabel: string | null;
    };
    readonly bymaLiteGate: {
      readonly gateStatus: string | null;
      readonly tradedDaysPctLabel: string;
      readonly sigmaTimeScaledAnnualPctLabel: string;
      readonly yangZhangAnnualPctLabel: string;
      readonly historicalVpNote: string;
    };
  };
}

interface PanelModule {
  PreTradeGuardrailPanel: unknown;
}

const VIEW_MODEL_SPEC = '../web/src/components/stock-detail/preTradeGuardrailViewModel.ts';
const PANEL_SPEC = '../web/src/components/stock-detail/PreTradeGuardrailPanel.tsx';

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as PreTradeReferenceFixture;
const activeServers: RunningHttpWsServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      await srv.stop();
    }
  }
});

interface DiffStats {
  wtbMaxDiff: number;
  cclMaxDiff: number;
  gateMaxDiff: number;
  totalScalars: number;
}

function compareDeepWithinTolerance(
  actual: unknown,
  expected: unknown,
  pathLabel: string,
  stats: DiffStats,
): void {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number') {
      expect(typeof actual, pathLabel).toBe('number');
      const actNum = actual as number;
      expect(Number.isFinite(actNum), pathLabel).toBe(true);
      const diff = Math.abs(actNum - expected);
      stats.totalScalars += 1;
      if (pathLabel.includes('.walkTheBook.')) {
        stats.wtbMaxDiff = Math.max(stats.wtbMaxDiff, diff);
      } else if (pathLabel.includes('.cclLoo.')) {
        stats.cclMaxDiff = Math.max(stats.cclMaxDiff, diff);
      } else if (pathLabel.includes('.bymaLiteGate.')) {
        stats.gateMaxDiff = Math.max(stats.gateMaxDiff, diff);
      }
      expect(diff, `${pathLabel}: actual=${String(actNum)} expected=${String(expected)}`).toBeLessThanOrEqual(
        TOLERANCE,
      );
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

function assertAllNullableMetricsAreNull(obj: unknown, pathLabel: string): void {
  const allowedIntegerCountKeys = new Set([
    'basketSizeEligible',
    'basketSizeValid',
    'windowSessions',
    'tradedDaysCount',
    'missingCalendarBarsCount',
  ]);
  if (obj === null || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      assertAllNullableMetricsAreNull(item, `${pathLabel}[${String(idx)}]`);
    });
    return;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'number') {
      expect(allowedIntegerCountKeys.has(k), `${pathLabel}.${k} expected null, got ${String(v)}`).toBe(
        true,
      );
      expect(v, `${pathLabel}.${k}`).toBe(0);
    } else if (v !== null && typeof v === 'object') {
      assertAllNullableMetricsAreNull(v, `${pathLabel}.${k}`);
    }
  }
}

function buildClosedBars(
  count: number,
  endSec: number,
  stepSec: number,
  basePrice: number,
  driftPerBar: number,
): readonly Record<string, number>[] {
  const rows: Record<string, number>[] = [];
  const startSec = endSec - count * stepSec;
  for (let idx = 0; idx < count; idx += 1) {
    const tSec = startSec + idx * stepSec;
    const wave = Math.sin(idx * 0.23) * (basePrice * 0.008);
    const mid = basePrice + idx * driftPerBar + wave;
    const o = Number((mid - basePrice * 0.0015).toFixed(4));
    const c = Number(mid.toFixed(4));
    const h = Number((Math.max(o, c) + basePrice * 0.004).toFixed(4));
    const l = Number((Math.min(o, c) - basePrice * 0.004).toFixed(4));
    const v = Math.round(150_000 + (idx % 13) * 12_500);
    rows.push({
      t: tSec * 1_000,
      o,
      h,
      l,
      c,
      v,
      vw: Number(((h + l + c) / 3).toFixed(4)),
    });
  }
  return rows;
}

function createOfflineUsFetch(asOfUtcSec: number): FetchFn {
  const spyDaily = buildClosedBars(260, asOfUtcSec, 86_400, 580, 0.08);
  const ggalAdrDaily = buildClosedBars(120, asOfUtcSec, 86_400, 54, 0.05);
  const vixDaily = buildClosedBars(120, asOfUtcSec, 86_400, 16.5, 0.01);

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

    return Promise.resolve({ ok: false, status: 404, text: '{"error":"not_found"}', headers: {} });
  };
}

function createOfflineArFetch(
  quoteUtcSec: number,
  options: { readonly enableBmbL2?: boolean; readonly eodEmptyLive?: boolean } = {},
): FetchFn {
  const isoDate = new Date(quoteUtcSec * 1_000).toISOString();
  const buildArHist = (base: number, highVol = true): readonly Record<string, unknown>[] => {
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
        v: highVol ? 450_000 + idx * 5_000 : 190_000 + idx * 1_000,
      });
    }
    return out;
  };

  const ggalHist = buildArHist(7_200, true);
  const aluaHist = buildArHist(920, false);
  const spyCedearHist = buildArHist(36_000, true);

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
          options: [
            {
              symbol: 'GFGC7500DI',
              underlying: 'GGAL',
              strike: 7500,
              expirationDate: '2026-12-18',
              bid: 412,
              bidSize: 12,
              ask: 416,
              askSize: 12,
              last: 414,
            },
          ],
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
            GFGC7500DI: {
              symbol: 'GFGC7500DI',
              settlement: '24hs',
              asOfUtcSec: quoteUtcSec,
              bids: [
                { price: 412, size: 12 },
                { price: 410, size: 10 },
                { price: 408, size: 8 },
                { price: 406, size: 6 },
                { price: 404, size: 5 },
              ],
              asks: [
                { price: 416, size: 12 },
                { price: 418, size: 10 },
                { price: 420, size: 8 },
                { price: 422, size: 6 },
                { price: 424, size: 5 },
              ],
            },
          },
        }),
        headers: {},
      });
    }

    if (host.includes('data912')) {
      if (options.eodEmptyLive === true && p.startsWith('/live/')) {
        return Promise.resolve({ ok: true, status: 200, text: '[]', headers: {} });
      }
      if (p === '/live/arg_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GGAL', c: 7500, o: 7420, h: 7560, l: 7390, v: 650_000, q_bid: 300, px_bid: 7495, px_ask: 7505, q_ask: 320, pct_change: 1.2, date: isoDate },
            { symbol: 'YPFD', c: 37_440, o: 37_200, h: 37_700, l: 37_100, v: 420_000, px_bid: 37_410, px_ask: 37_470, pct_change: 0.9, date: isoDate },
            { symbol: 'PAMP', c: 3_005, o: 2_980, h: 3_020, l: 2_970, v: 310_000, px_bid: 3_001, px_ask: 3_009, pct_change: 0.6, date: isoDate },
            { symbol: 'BMA', c: 8_736, o: 8_700, h: 8_800, l: 8_680, v: 260_000, px_bid: 8_726, px_ask: 8_746, pct_change: 0.7, date: isoDate },
            { symbol: 'CEPU', c: 1_753, o: 1_740, h: 1_760, l: 1_735, v: 210_000, px_bid: 1_751, px_ask: 1_755, pct_change: 0.5, date: isoDate },
            { symbol: 'ALUA', c: 950, o: 940, h: 960, l: 935, v: 180_000, q_bid: 500, px_bid: 948, px_ask: 952, q_ask: 500, pct_change: 0.8, date: isoDate },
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
            { symbol: 'AL30D', c: 66.5, px_bid: 66.3, px_ask: 66.7, v: 600_000, date: isoDate },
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
            { symbol: 'CEPU', c: 14.0, px_bid: 13.98, px_ask: 14.02, v: 500_000, date: isoDate },
            { symbol: 'SPY', c: 600.0, px_bid: 599.9, px_ask: 600.1, v: 40_000_000, date: isoDate },
          ]),
          headers: {},
        });
      }
      if (p.startsWith('/historical/stocks/')) {
        const sym = p.split('/').pop()?.toUpperCase() ?? '';
        const hist = sym === 'ALUA' ? aluaHist : ggalHist;
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(hist), headers: {} });
      }
      if (p.startsWith('/historical/cedears/')) {
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(spyCedearHist), headers: {} });
      }
      if (p.startsWith('/historical/bonds/')) {
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(buildArHist(82_000)), headers: {} });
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

function assertPanelUiHygiene(html: string): void {
  expect(html).not.toMatch(JSON_FORBIDDEN_TOKEN);
  expect(html).not.toMatch(/backdrop-blur/);
  expect(html).not.toMatch(/animate-pulse/);
  expect(html).not.toMatch(/animate-ping/);
  expect(html).not.toContain('EXPERIMENT_ONLY');
}

describe('Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE', () => {
  it('1. Paridad <= 1e-9 contra fixtures/pretrade_guardrail_reference.json en los 9 casos + determinismo byte-a-byte con python', () => {
    const stats: DiffStats = {
      wtbMaxDiff: 0,
      cclMaxDiff: 0,
      gateMaxDiff: 0,
      totalScalars: 0,
    };

    for (const [caseName, entry] of Object.entries(fixture.payload.guardrailCases)) {
      const beforeJson = JSON.stringify(entry.input);
      const snap = evaluatePreTradeGuardrailSnapshot(entry.input);
      const dto = toPreTradeGuardrailSnapshotDto(snap);
      compareDeepWithinTolerance(dto, entry.expected, caseName, stats);
      expect(JSON.stringify(entry.input)).toBe(beforeJson);
    }

    console.log(
      `[F2-7 PreTrade Fixture Report] scalars=${String(stats.totalScalars)} wtbMaxDiff=${stats.wtbMaxDiff.toExponential(3)} cclMaxDiff=${stats.cclMaxDiff.toExponential(3)} gateMaxDiff=${stats.gateMaxDiff.toExponential(3)}`,
    );

    // Verificaciones explícitas de los 8 escenarios canónicos del mandato
    const c1 = fixture.payload.guardrailCases['case1_ggalSpecialistClear']?.expected;
    expect(c1?.overallStatus).toBe('CLEAR');
    expect(c1?.walkTheBook.status).toBe('VALID');
    expect(c1?.walkTheBook.optionContractMultiplier).toBe(100);
    expect(c1?.cclLoo.targetSymbolExcluded).toBe('GGAL');
    expect(c1?.bymaLiteGate.gateStatus).toBe('ENABLED');

    const c2 = fixture.payload.guardrailCases['case2_ggalSpecialistCautionL1ConcAndPartial74']?.expected;
    expect(c2?.overallStatus).toBe('CAUTION');
    expect(c2?.walkTheBook.buy.coverage).toBeCloseTo(0.74, 12);
    expect(c2?.walkTheBook.buy.isPartialLowerBound).toBe(true);
    expect(c2?.walkTheBook.buy.level1ConcentrationAlert).toBe(true);

    const c3a = fixture.payload.guardrailCases['case3a_ggalSpecialistBlockedCriticalCoverageLt50']?.expected;
    const c3b = fixture.payload.guardrailCases['case3b_ggalSpecialistBlockedStaleFeed']?.expected;
    expect(c3a?.overallStatus).toBe('BLOCKED');
    expect(c3a?.reasonCodes).toContain('WTB_CRITICAL_COVERAGE_LT_50PCT');
    expect(c3b?.overallStatus).toBe('BLOCKED');
    expect(c3b?.reasonCodes).toContain('FEED_STALE_OR_DISCONNECTED');

    const c4 = fixture.payload.guardrailCases['case4_bymaFullCautionBbarOutlierAndData912Rest']?.expected;
    expect(c4?.overallStatus).toBe('CAUTION');
    expect(c4?.cclLoo.targetIsOutlier).toBe(true);
    expect(c4?.cclLoo.targetLogBasisBps).toBeCloseTo(Math.log(1110 / 1210) * 1e4, 12);
    expect(c4?.walkTheBook.status).toBe('DISABLED_UNSUPPORTED');

    const c5 = fixture.payload.guardrailCases['case5_bymaLiteCautionDegraded75PctDays']?.expected;
    expect(c5?.overallStatus).toBe('CAUTION');
    expect(c5?.bymaLiteGate.gateStatus).toBe('DEGRADED');
    expect(c5?.bymaLiteGate.tradedDaysFraction).toBeCloseTo(0.75, 12);
    expect(c5?.bymaLiteGate.yangZhangAnnual).toBeNull();
    expect(c5?.bymaLiteGate.sigmaTimeScaledAnnual).not.toBeNull();
    expect(c5?.bymaLiteGate.historicalVolumeProfileStatus).toBe('NO_INTRADAY_HISTORY');

    const c6 = fixture.payload.guardrailCases['case6_bymaLiteBlockedAbstainIlliquid']?.expected;
    expect(c6?.overallStatus).toBe('BLOCKED');
    expect(c6?.bymaLiteGate.gateStatus).toBe('ABSTAIN');

    const c7 = fixture.payload.guardrailCases['case7_bimonetaryBlockedInsufficientCclBasket']?.expected;
    expect(c7?.overallStatus).toBe('BLOCKED');
    expect(c7?.cclLoo.status).toBe('INVALID');

    const c8Input = fixture.payload.guardrailCases['case8_allAbsentUnavailable']?.input;
    expect(c8Input).toBeDefined();
    if (c8Input !== undefined) {
      const c8Dto = toPreTradeGuardrailSnapshotDto(evaluatePreTradeGuardrailSnapshot(c8Input));
      expect(c8Dto.overallStatus).toBe('UNAVAILABLE');
      assertAllNullableMetricsAreNull(c8Dto, 'case8Dto');
    }

    // Determinismo byte-a-byte al regenerar con python stdlib puro en tmpdir (sin mutar working tree)
    const genSrc = readFileSync(GENERATOR_PATH, 'utf8');
    expect(genSrc).toContain('allow_nan=False');
    expect(genSrc).not.toMatch(
      /^\s*(?:import|from)\s+(?!__future__|argparse|hashlib|json|math|pathlib|statistics|typing)\w+/m,
    );
    expect(genSrc).not.toMatch(/subprocess|os\.system|src\/core|src\/server/);

    const beforeBytes = readFileSync(FIXTURE_PATH);
    const beforeSha = createHash('sha256').update(beforeBytes).digest('hex');
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'qot-f27-'));
    const tmpOutPath = path.join(tmpDir, 'pretrade_guardrail_reference.json');
    try {
      execFileSync('python', [GENERATOR_PATH, '--out', tmpOutPath], { cwd: REPO_ROOT, stdio: 'pipe' });
      const afterBytes = readFileSync(tmpOutPath);
      const afterSha = createHash('sha256').update(afterBytes).digest('hex');
      expect(Buffer.compare(beforeBytes, afterBytes)).toBe(0);
      expect(afterSha).toBe(beforeSha);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. Auditoría estática y runtime de gobernanza Nivel 1 (cero señales EXPERIMENT_ONLY / Nivel 3 ni identificador kappa)', () => {
    const filesToAudit = [
      'src/core/econometrics/preTradeGuardrailBridge.ts',
      'web/src/components/stock-detail/preTradeGuardrailViewModel.ts',
      'web/src/components/stock-detail/PreTradeGuardrailPanel.tsx',
    ];
    const forbiddenTokens = [
      'EXPERIMENT_ONLY',
      'computeL1OfiStep',
      'computeWeightedMidPrice',
      'classifyLeeReadyStrict',
      'computePriceAlignedMlofi',
      'computeWobiEconomicDistance',
      'EventTriggeredMicrostructureLogger',
      'us_l1_ofi_tradier',
      'byma_l2_multilevel_ofi_xoms',
      'byma_l2_wobi_dist',
    ];

    for (const relPath of filesToAudit) {
      const src = readFileSync(path.resolve(REPO_ROOT, relPath), 'utf8');
      for (const token of forbiddenTokens) {
        expect(src, `${relPath} must not reference ${token}`).not.toContain(token);
      }
      expect(src, `${relPath} must disambiguate conversionRatio (no kappa)`).not.toMatch(/\bkappa\b/);
    }

    const c1 = fixture.payload.guardrailCases['case1_ggalSpecialistClear'];
    expect(c1).toBeDefined();
    if (c1 !== undefined) {
      const dto = toPreTradeGuardrailSnapshotDto(evaluatePreTradeGuardrailSnapshot(c1.input));
      expect(dto.governance).toEqual({
        level: 'LEVEL_1_PRE_TRADE',
        executionAuthorized: false,
        containsExperimentalSignals: false,
      });
    }
  });

  it('3. Integración HTTP 100 % offline en GET /api/ar/stock (GGAL, ALUA BYMA_LITE, Data912 L1) y GET /api/ar/ggal-specialist/overview (LIVE L2 + STALE_DATA_LOCK + EOD_CIERRE)', async () => {
    const asOfUtcSec = Math.floor(Date.UTC(2026, 9, 15, 15, 30, 0) / 1_000); // Jueves RTH
    const asOfMs = asOfUtcSec * 1_000;

    // Escenario A: Data912 L1-only en /api/ar/stock (GGAL y ALUA BYMA_LITE)
    const usFetch = createOfflineUsFetch(asOfUtcSec);
    const arFetchL1 = createOfflineArFetch(asOfUtcSec, { enableBmbL2: false });
    const runtimeA = new MarketRuntime({
      apiKey: FAKE_SECRET,
      secrets: [FAKE_SECRET],
      fetchFn: usFetch,
      nowMsFn: () => asOfMs,
      enableWs: false,
    });
    const arRuntimeA = new ArgentinaMarketRuntime({
      fetchFn: arFetchL1,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
      minData912IntervalMs: 0,
    });
    const ggalRuntimeA = new GgalSpecialistRuntime({
      runtime: runtimeA,
      arRuntime: arRuntimeA,
      fetchFn: arFetchL1,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
    });
    const srvA = createHttpWsServer({
      runtime: runtimeA,
      arRuntime: arRuntimeA,
      ggalRuntime: ggalRuntimeA,
      secrets: [FAKE_SECRET],
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    activeServers.push(srvA);
    const addrA = await srvA.start();
    const baseUrlA = `http://${addrA.host}:${String(addrA.port)}`;

    const arGgalRes = await fetch(`${baseUrlA}/api/ar/stock?symbol=GGAL`);
    expect(arGgalRes.status).toBe(200);
    const arGgalText = await arGgalRes.text();
    expect(arGgalText).not.toContain(FAKE_SECRET);
    expect(arGgalText).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const arGgal = JSON.parse(arGgalText) as ArStockDetailResponse;
    expect(arGgal.dr7Confluence).toBeDefined();
    expect(arGgal.institutionalEngines?.confluenceClusters).toBeDefined();
    expect(arGgal.preTradeGuardrail).toBeDefined();
    expect(arGgal.preTradeGuardrail?.marketProfile).toBe('BYMA_FULL');
    expect(arGgal.preTradeGuardrail?.walkTheBook.sourceProvider).toBe('DATA912_REST');
    expect(arGgal.preTradeGuardrail?.walkTheBook.status).toBe('DISABLED_UNSUPPORTED');
    expect(arGgal.preTradeGuardrail?.walkTheBook.reasonCodes).toContain('POLLING_OR_DELAYED_SOURCE');
    expect(arGgal.preTradeGuardrail?.cclLoo.status).toBe('VALID');
    expect(arGgal.preTradeGuardrail?.cclLoo.targetSymbolExcluded).toBe('GGAL');
    expect(arGgal.preTradeGuardrail?.overallStatus).toBe('CAUTION');

    const arAluaRes = await fetch(`${baseUrlA}/api/ar/stock?symbol=ALUA`);
    expect(arAluaRes.status).toBe(200);
    const arAluaText = await arAluaRes.text();
    expect(arAluaText).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const arAlua = JSON.parse(arAluaText) as ArStockDetailResponse;
    expect(arAlua.preTradeGuardrail?.marketProfile).toBe('BYMA_LITE');
    expect(arAlua.preTradeGuardrail?.hasAdr).toBe(false);
    expect(arAlua.preTradeGuardrail?.cclLoo.targetSymbolExcluded).toBeNull();
    expect(arAlua.preTradeGuardrail?.bymaLiteGate.historicalVolumeProfileStatus).toBe(
      'NO_INTRADAY_HISTORY',
    );
    expect(arAlua.preTradeGuardrail?.bymaLiteGate.historicalVolumeProfile).toBeNull();

    // Escenario B: GGAL Specialist LIVE con libro L2 de 5 puntas (GGAL + opción GFGC7500DI mult=100)
    const arFetchL2 = createOfflineArFetch(asOfUtcSec, { enableBmbL2: true });
    const bmbClientL2 = new BmbBridgeClient({
      env: {
        BMB_PASSWORD: FAKE_SECRET,
        BMB_BRIDGE_URL: 'http://127.0.0.1:8788',
      },
      fetchFn: arFetchL2,
      nowMsFn: () => asOfMs,
      secrets: [FAKE_SECRET],
    });
    const arRuntimeB = new ArgentinaMarketRuntime({
      fetchFn: arFetchL2,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
      minData912IntervalMs: 0,
      bmbClient: bmbClientL2,
    });
    const ggalRuntimeB = new GgalSpecialistRuntime({
      runtime: runtimeA,
      arRuntime: arRuntimeB,
      fetchFn: arFetchL2,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
    });
    const srvB = createHttpWsServer({
      runtime: runtimeA,
      arRuntime: arRuntimeB,
      ggalRuntime: ggalRuntimeB,
      secrets: [FAKE_SECRET],
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    activeServers.push(srvB);
    const addrB = await srvB.start();
    const ovRes = await fetch(`http://${addrB.host}:${String(addrB.port)}/api/ar/ggal-specialist/overview`);
    expect(ovRes.status).toBe(200);
    const ovText = await ovRes.text();
    expect(ovText).not.toContain(FAKE_SECRET);
    expect(ovText).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const ov = JSON.parse(ovText) as GgalSpecialistOverviewResponse;
    expect(ov.dr7Confluence).toBeDefined();
    expect(ov.preTradeGuardrail).toBeDefined();
    expect(ov.preTradeGuardrail?.marketProfile).toBe('GGAL_SPECIALIST');
    expect(ov.preTradeGuardrail?.overallStatus).toBe('CLEAR');
    expect(ov.preTradeGuardrail?.walkTheBook.sourceProvider).toBe('PRIMARY_XOMS_WS');
    expect(ov.preTradeGuardrail?.walkTheBook.status).toBe('VALID');
    expect(ov.preTradeGuardrail?.walkTheBook.optionContractSymbol).toBe('GFGC7500DI');
    expect(ov.preTradeGuardrail?.walkTheBook.optionContractMultiplier).toBe(100);
    expect(ov.preTradeGuardrail?.walkTheBook.optionBuy?.executableFull).toBe(true);
    expect(ov.preTradeGuardrail?.cclLoo.status).toBe('VALID');
    expect(ov.preTradeGuardrail?.bymaLiteGate.gateStatus).toBe('ENABLED');

    // Escenario C: STALE_DATA_LOCK -> feedState STALE y overallStatus BLOCKED sin NaN ni 500
    const staleGgalRuntime = new GgalSpecialistRuntime({
      runtime: runtimeA,
      arRuntime: arRuntimeA,
      fetchFn: arFetchL1,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs + 1_200_000,
      maxData912StalenessSec: 60,
    });
    const staleOv = await staleGgalRuntime.getOverview(true);
    expect(staleOv.preTradeGuardrail?.walkTheBook.feedState).toBe('STALE');
    expect(staleOv.preTradeGuardrail?.overallStatus).toBe('BLOCKED');
    expect(staleOv.preTradeGuardrail?.reasonCodes).toContain('FEED_STALE_OR_DISCONNECTED');
    expect(JSON.stringify(staleOv)).not.toMatch(JSON_FORBIDDEN_TOKEN);

    // Escenario D: EOD_CIERRE de fin de semana -> degradación honesta sin falso STALE_DATA_LOCK
    const satUtcSec = Math.floor(Date.UTC(2026, 9, 17, 15, 0, 0) / 1_000); // Sábado
    const satMs = satUtcSec * 1_000;
    const friCloseSec = Math.floor(Date.UTC(2026, 9, 16, 20, 0, 0) / 1_000);
    const weekendArFetch = createOfflineArFetch(friCloseSec, { enableBmbL2: false, eodEmptyLive: true });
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
    expect(weekendOv.preTradeGuardrail?.walkTheBook.feedState).toBe('DEGRADED');
    expect(weekendOv.preTradeGuardrail?.reasonCodes).not.toContain('FEED_STALE_OR_DISCONNECTED');
    expect(JSON.stringify(weekendOv)).not.toMatch(JSON_FORBIDDEN_TOKEN);
  }, 15_000);

  it('4. Render SSR (renderToStaticMarkup), higiene UI y aislamiento DAG de mod-pretrade-guardrail', async () => {
    const vmMod = (await import(/* @vite-ignore */ VIEW_MODEL_SPEC)) as ViewModelModule;
    const panelMod = (await import(/* @vite-ignore */ PANEL_SPEC)) as PanelModule;

    // Caso null / undefined
    const nullVm = vmMod.buildPreTradeGuardrailViewModel(null);
    expect(nullVm.available).toBe(false);
    expect(nullVm.emptyMessage).toBe('Sin guardrail pre-trade disponible');

    const nullHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.PreTradeGuardrailPanel, { snapshot: null }),
    );
    assertPanelUiHygiene(nullHtml);
    expect(nullHtml).toContain('Sin guardrail pre-trade disponible');
    expect(nullHtml).toContain('Control Pre-Trade Nivel 1');
    expect(nullHtml).toContain('tabular-nums');
    expect(nullHtml).toContain('font-mono-num');
    expect(nullHtml).toContain('—');

    // Caso 1: CLEAR con opción BYMA mult 100x
    const c1Dto = fixture.payload.guardrailCases['case1_ggalSpecialistClear']?.expected;
    const clearHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.PreTradeGuardrailPanel, { snapshot: c1Dto }),
    );
    assertPanelUiHygiene(clearHtml);
    expect(clearHtml).toContain('CLEAR');
    expect(clearHtml).toContain('Control Pre-Trade Nivel 1');
    expect(clearHtml).toContain('mult 100x');
    expect(clearHtml).toContain('GFGC6000DI');
    expect(clearHtml).toContain('FULL');
    expect(clearHtml).toContain('Perfil de Volumen histórico: NO_INTRADAY_HISTORY');

    // Caso 2: CAUTION con PARCIAL · COTA INFERIOR y CONC. L1 > 70%
    const c2Dto = fixture.payload.guardrailCases['case2_ggalSpecialistCautionL1ConcAndPartial74']?.expected;
    const cautionWtbHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.PreTradeGuardrailPanel, { snapshot: c2Dto }),
    );
    assertPanelUiHygiene(cautionWtbHtml);
    expect(cautionWtbHtml).toContain('PARCIAL · COTA INFERIOR');
    expect(cautionWtbHtml).toContain('CONC. L1 &gt; 70%');

    // Caso 4: BBAR OUTLIER > 3σ MAD + DATA912_REST
    const c4Dto = fixture.payload.guardrailCases['case4_bymaFullCautionBbarOutlierAndData912Rest']?.expected;
    const bbarHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.PreTradeGuardrailPanel, { snapshot: c4Dto }),
    );
    assertPanelUiHygiene(bbarHtml);
    expect(bbarHtml).toContain('OUTLIER &gt; 3σ MAD');
    expect(bbarHtml).toContain('-862.60 bps');
    expect(bbarHtml).toContain('DISABLED_UNSUPPORTED');

    // Caso 5: BYMA_LITE DEGRADED -> YZ = '—' y sigmaTimeScaled presente
    const c5Dto = fixture.payload.guardrailCases['case5_bymaLiteCautionDegraded75PctDays']?.expected;
    const c5Vm = vmMod.buildPreTradeGuardrailViewModel(c5Dto);
    expect(c5Vm.bymaLiteGate.yangZhangAnnualPctLabel).toBe('—');
    expect(c5Vm.bymaLiteGate.sigmaTimeScaledAnnualPctLabel).not.toBe('—');

    // Verificación del chunk diferido mod-pretrade-guardrail en manifest.json sin ciclos
    const manifestPath = path.resolve(REPO_ROOT, 'web/dist/.vite/manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      {
        readonly file: string;
        readonly name?: string;
        readonly imports?: readonly string[];
      }
    >;
    const ptEntry = Object.entries(manifest).find(([, rec]) => rec.name === 'mod-pretrade-guardrail');
    expect(ptEntry).toBeDefined();
    if (ptEntry !== undefined) {
      const [ptKey, ptRec] = ptEntry;
      const joinedImports = (ptRec.imports ?? []).join('\n');
      expect(joinedImports).not.toContain('mod-stock-detail');
      expect(joinedImports).not.toContain('mod-ggal');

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
      expect(visited.has(ptKey)).toBe(false);
    }
  });
});
