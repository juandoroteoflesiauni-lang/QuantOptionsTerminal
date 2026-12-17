import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { parseFmpEarningsCalendar } from '../src/server/fmpClient.js';
import { tradingSessionsToExpiry } from '../src/core/pitCalendar.js';
import { analyzeEmpiricalDistributionP } from '../src/core/options/probabilisticDivergence.js';
import { evaluateCatalystWindow } from '../src/core/options/catalysts.js';
import * as metrics from '../src/core/options/volMetrics.js';
import { buildUsOptionsIntelligenceSnapshot, filterSnapshotByMode, validateSnapshotIntegrity } from '../src/core/options/usOptionsIntelligenceExport.js';
import type { RawUsOptionsSnapshotInput } from '../src/core/options/usOptionsIntelligenceExportTypes.js';
import { renderUsOptionsSnapshotMarkdown } from '../src/core/options/usOptionsSnapshotMarkdown.js';
import { buildExpirySelectorEntries } from '../web/src/data/expiryChainMerge.js';
import type { ArOptionsResponse, UsSnapshotResponseDto } from '../web/src/data/liveTypes.js';

const ref = JSON.parse(readFileSync('fixtures/opt_ingest_3.json', 'utf8')) as {
  asOf: number; date: string; expiry: number; missing: string;
  strikes: number[]; preview: number[]; fullCount: number;
  sessions: { asOf: number; date: string; market: 'US' | 'AR'; count: number; calendar: number }[];
  earnings: { time: 'bmo' | 'dmh' | 'amc'; inside: boolean }[];
};
const bridgePath = '../web/src/data/liveRuntimeBridge';
const bridge = await import(/* @vite-ignore */ bridgePath) as {
  requestOptionsChain(key: string): Promise<void>;
  requestUsOptionExpiry(key: string, date: string): Promise<void>;
  getLiveOptionsSlice(key: string): { options: ArOptionsResponse; expiries: {loaded: boolean}[] };
  getLiveMarketStateSnapshot(): {usSnapshotsBySymbol: Record<string, UsSnapshotResponseDto>};
};
const rows = (strikes: number[]) => strikes.flatMap(strike => ['call', 'put'].map(contractType => ({
  strike, contractType, expirationDate: ref.date, expiryUtcSec: ref.expiry,
  ticker: contractType + String(strike), bid: 1, ask: 2, mid: 1.5, ownIv: 0.25,
})));
const bar = (time: number, close: number) => ({ time, open: close, high: close, low: close, close, volume: 100 });
const meta = { expirationDate: ref.date, daysToExpiry: 3, loaded: false, partialPreview: true };
const snap = {
  symbol: 'SPY', asOfUtcSec: ref.asOf, envelope: { snapshot: { metrics: { spot: 100 } } },
  dailyBars: [bar(ref.asOf - 86400, 99), bar(ref.asOf - 172800, 98)],
  volSurfaceSummary: { iv30d: 0.25, contracts: rows(ref.preview), slices: [] },
  optionsChain: { selectedExpirationDate: '2026-03-13', availableExpirations: [meta] },
  terminalEngines: { volAnalyticsSuite: { status: 'OK', expiriesByCode: {} } },
};
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('keeps the 48-row preview during GET and retains the full chain, exposure and volatility on refresh', async () => {
  const key = 'US:SPY';
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(snap));
  vi.stubGlobal('fetch', fetchMock);
  await bridge.requestOptionsChain(key);
  const before = bridge.getLiveOptionsSlice(key);
  expect(before.options.histMedianIv).toBeNull();
  expect(before.options.historicalCloses).toEqual([98, 99]);
  expect(before.expiries[0]?.loaded).toBe(false);
  const entry = buildExpirySelectorEntries(before.options.expiries)[0];
  expect(entry?.isLoaded).toBe(false);
  const response = { symbol: 'SPY', expirationDate: ref.date, asOfUtcSec: ref.asOf,
    spot: 100, daysToExpiry: 3, contracts: rows(ref.strikes), slice: null,
    expiryMeta: { ...meta, loaded: true, partialPreview: false },
    volAnalyticsExpiry: { status: 'OK' }, exposureSummary: { netGex: 123 } };
  fetchMock.mockResolvedValueOnce(Response.json({ ...response, expiryMeta: meta, contracts: [] }));
  await bridge.requestUsOptionExpiry(key, ref.date);
  expect(bridge.getLiveOptionsSlice(key).options.expiries[0]?.strikes).toEqual(ref.preview);
  fetchMock.mockResolvedValueOnce(Response.json(response));
  const pending = bridge.requestUsOptionExpiry(key, ref.date);
  const preview = bridge.getLiveOptionsSlice(key).options.expiries[0];
  expect(preview?.partialPreview).toBe(true);
  expect([...(preview?.calls ?? []), ...(preview?.puts ?? [])]).toHaveLength(48);
  await pending;
  expect(fetchMock).toHaveBeenLastCalledWith('/api/options/expiry?symbol=SPY&expiration=' + ref.date, expect.anything());
  for (const refresh of [false, true]) {
    if (refresh) {
      fetchMock.mockResolvedValueOnce(Response.json({ ...snap, terminalEngines: { volAnalyticsSuite: null }, asOfUtcSec: ref.asOf + 1 }));
      await bridge.requestOptionsChain(key);
    }
    const result = bridge.getLiveOptionsSlice(key).options;
    expect(result.expiries[0]).toMatchObject({ loaded: true, partialPreview: false, strikes: ref.strikes });
    expect(buildExpirySelectorEntries(result.expiries)[0]?.isLoaded).toBe(true);
    expect(result.exposureSummaryByExpiry?.[ref.date]?.netGex).toBe(123);
    const us = bridge.getLiveMarketStateSnapshot().usSnapshotsBySymbol['SPY'];
    expect(us?.volSurfaceSummary?.contracts).toHaveLength(ref.fullCount);
    expect(us?.terminalEngines?.volAnalyticsSuite?.expiriesByCode[ref.date]).toEqual(response.volAnalyticsExpiry);
  }
});

it.each(ref.sessions)('$market $date uses actual trading sessions for P', test => {
  const horizon = tradingSessionsToExpiry(test.asOf, test.date, test.market);
  expect(horizon).toBe(test.count);
  const bars = [92, 95, 94, 98, 97, 99, 100].map((close, i) => bar(test.asOf - (7 - i) * 86400, close));
  const result = analyzeEmpiricalDistributionP(bars, { asOfUtcSec: test.asOf, spot: 100,
    horizonTradingSessions: horizon, dteCalendar: test.calendar, dailyRiskFreeRate: 0, minHistoryBars: 5 });
  expect(result.horizonSamplesCount).toBe(test.count ? bars.length - test.count : 0);
});
it('rejects uncovered calendars and honors additional BYMA holidays', () => {
  expect(tradingSessionsToExpiry(ref.asOf, '2030-01-01', 'US')).toBeNaN();
  expect(tradingSessionsToExpiry(ref.asOf, ref.date, 'AR', [ref.date])).toBe(0);
});
it.each(ref.earnings)('resolves $time even when provider only timestamps the date', ({ time, inside }) => {
  const parsed = parseFmpEarningsCalendar([{ date: ref.date, time }], 'SPY', ref.asOf);
  expect(parsed.nextEarnings?.timeOfDay).toBe(time);
  const input = { asOfUtcSec: ref.asOf, activeExpiryUtcSec: ref.expiry, macroEvents: [],
    nextEarnings: { date: ref.date, utcSec: ref.expiry - 7200, timeOfDay: time } };
  const result = evaluateCatalystWindow(input);
  expect(result.earningsInsideExpiry).toBe(inside);
  expect(result.status === 'EARNINGS_IN_EXPIRY').toBe(inside);
  expect(evaluateCatalystWindow({ ...input, activeExpiryUtcSec: ref.expiry + 86400 }).earningsInsideExpiry).toBe(true);
});

it('passes missing rates and dividends as NaN and never substitutes strike counts for DTE', () => {
  const skew = vi.spyOn(metrics, 'computeActiveExpirySkewAndIvRegime');
  const raw = {
    request: { ticker: 'SPY', expirations: [ref.date, '2026-03-13'], mode: 'swing', format: 'markdown', includeCharts: false },
    capturedAtUtcSec: ref.asOf, usSnapshot: snap, barsTimeframe: '15m', barsAsOfUtcSec: ref.asOf,
    barsResponse: { bars: [bar(ref.asOf, 100)], overlays: { sessionVwapSupported: true, sessionVwap: [] } },
    expiries: [{ expirationDate: ref.date, daysToExpiry: 3, expiryUtcSec: ref.expiry,
      contracts: rows(ref.preview), exposureSummary: null, volSlice: null, volAnalyticsExpiry: null,
      sourceKind: 'EXPIRY_ENDPOINT' }],
    additionalRequestsCount: 0, usVolSurface: null, liveSpotQuote: null,
  } as unknown as RawUsOptionsSnapshotInput;
  const built = buildUsOptionsIntelligenceSnapshot(raw);
  expect(skew).toHaveBeenCalledWith(expect.objectContaining({ rate: Number.NaN, dividendYield: Number.NaN }));
  expect(built.technical.sessionVwap.value).toBeNaN();
  const expiry = raw.expiries[0];
  if (!expiry) throw new Error('Missing expiry');
  const slice = { rate: 0, dividendYield: 0, dividendYieldSource: 'UNVERIFIED_ZERO_FALLBACK' };
  for (const verified of [false, true]) {
    const volSlice = { ...slice, ...(verified ? { dividendYieldSource: 'PARITY_IMPLIED' } : {}) };
    buildUsOptionsIntelligenceSnapshot({ ...raw, expiries: [{ ...expiry,
      volSlice: volSlice as typeof expiry.volSlice }] });
    expect(skew).toHaveBeenLastCalledWith(expect.objectContaining({ rate: 0, dividendYield: verified ? 0 : Number.NaN }));
  }
  expect(built.flowByExpiry[ref.date]?.allStrikes.length).toBeGreaterThan(0);
  const incomplete = { ...built, volatility: { ...built.volatility, byExpiry: {} } };
  const filtered = filterSnapshotByMode(incomplete);
  expect(filtered.expiryComparison[0]?.daysToExpiry).toBeNaN();
  const { markdown } = renderUsOptionsSnapshotMarkdown(filtered, validateSnapshotIntegrity(incomplete));
  expect(markdown).toContain('| ' + ref.date + ' | ' + ref.missing + ' |');
  expect(markdown).not.toContain('NaN');
});
