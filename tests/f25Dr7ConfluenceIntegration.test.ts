import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ECONOMIC_FAMILY_IDS,
  VISUAL_PLANES,
  evaluateDr7ConfluenceSnapshot,
  toDr7ConfluenceSnapshotDto,
  type Dr7ConfluenceBridgeInput,
  type Dr7ConfluenceSnapshotDto,
  type MergedVisualZone,
} from '../src/core/confluence/index.js';
import type { FetchFn } from '../src/data/types.js';
import {
  ArgentinaMarketRuntime,
  type ArStockDetailResponse,
} from '../src/server/argentinaMarketLoader.js';
import {
  Dr7ConfluenceRuntime,
  computeEmaRibbonSignedScore,
  evaluateBymaLiteGateFromArBars,
  mapRuntimeFeedStatusToF21FeedState,
} from '../src/server/confluence/dr7ConfluenceRuntime.js';
import {
  GgalSpecialistRuntime,
  type GgalSpecialistOverviewResponse,
} from '../src/server/ggalSpecialistRuntime.js';
import { createHttpWsServer, type HttpWsServerHandle } from '../src/server/httpWsServer.js';
import {
  MarketRuntime,
  type TerminalSnapshotResponse,
} from '../src/server/marketRuntime.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'fixtures', 'dr7_confluence_bridge_reference.json');
const GENERATOR_PATH = resolve(REPO_ROOT, 'tools', 'gen_dr7_confluence_bridge_fixture.py');
const TOL = 1e-9;
const JSON_FORBIDDEN_TOKEN = /\b(?:NaN|Infinity|-Infinity|undefined)\b/;
const FAKE_SECRET = 'F25_TEST_SECRET_DO_NOT_LEAK_98765';

interface BridgeCaseFixture {
  readonly input: Dr7ConfluenceBridgeInput;
  readonly expected: Dr7ConfluenceSnapshotDto;
}

interface Dr7BridgeReferenceFixture {
  readonly schemaVersion: string;
  readonly generator: string;
  readonly tolerance: number;
  readonly payloadSha256: string;
  readonly payload: {
    readonly bridgeCases: Readonly<Record<string, BridgeCaseFixture>>;
  };
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Dr7BridgeReferenceFixture;

const activeServers: HttpWsServerHandle[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      await srv.stop();
    }
  }
});

function expectClose(actual: number, expected: number, tol = TOL): void {
  expect(Number.isFinite(actual)).toBe(true);
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tol);
}

function expectNullableClose(
  actual: number | null,
  expected: number | null,
  tol = TOL,
): void {
  if (expected === null) {
    expect(actual).toBeNull();
  } else {
    expect(actual).not.toBeNull();
    if (actual !== null) {
      expectClose(actual, expected, tol);
    }
  }
}

function assertZoneMatches(actual: MergedVisualZone, expected: MergedVisualZone): void {
  expect(actual.zoneId).toBe(expected.zoneId);
  expect(actual.plane).toBe(expected.plane);
  expect(actual.planes).toEqual(expected.planes);
  expect(actual.tier).toBe(expected.tier);
  expect(actual.memberZoneIds).toEqual(expected.memberZoneIds);
  expect(actual.memberFamilies).toEqual(expected.memberFamilies);
  expect(actual.isStickyFromPrevFrame).toBe(expected.isStickyFromPrevFrame);
  expectClose(actual.priceLow, expected.priceLow);
  expectClose(actual.priceHigh, expected.priceHigh);
  expectClose(actual.centerPrice, expected.centerPrice);
  expectClose(actual.strength01, expected.strength01);
  expectClose(actual.effectiveScore, expected.effectiveScore);
  expectClose(actual.distanceToSpotAtr, expected.distanceToSpotAtr);
}

function assertBridgeDtoMatches(
  actual: Dr7ConfluenceSnapshotDto,
  expected: Dr7ConfluenceSnapshotDto,
  label: string,
): void {
  expect(actual.schemaVersion, `${label} schemaVersion`).toBe(expected.schemaVersion);
  expect(actual.registryId, `${label} registryId`).toBe(expected.registryId);
  expect(actual.registryVersion, `${label} registryVersion`).toBe(expected.registryVersion);
  expect(actual.timestampUnit, `${label} timestampUnit`).toBe('UTC_SECONDS');
  expect(actual.symbol, `${label} symbol`).toBe(expected.symbol);
  expect(actual.marketProfile, `${label} marketProfile`).toBe(expected.marketProfile);
  expect(actual.timeframe, `${label} timeframe`).toBe(expected.timeframe);
  expectNullableClose(actual.emitUtcSec, expected.emitUtcSec);
  expect(actual.status, `${label} status`).toBe(expected.status);
  expect(actual.prior, `${label} prior`).toBeNull();
  expect(actual.manskiBoundsScale, `${label} manskiBoundsScale`).toBe('UNIT_0_1');
  expect(actual.governance, `${label} governance`).toEqual({
    level1ControlsOnly: true,
    experimentOnlyExcluded: true,
    executionAuthorized: false,
  });
  expect(actual.pitValid, `${label} pitValid`).toBe(expected.pitValid);
  expect(actual.dagValid, `${label} dagValid`).toBe(expected.dagValid);
  expect(actual.dagFeatureCount, `${label} dagFeatureCount`).toBe(19);
  expect(actual.dagTopologicalOrderLength, `${label} dagTopologicalOrderLength`).toBe(
    expected.dagTopologicalOrderLength,
  );
  expect(actual.feedState, `${label} feedState`).toBe(expected.feedState);
  expectNullableClose(actual.f7EffectiveCostBps, expected.f7EffectiveCostBps);
  expect(actual.reasonCodes, `${label} reasonCodes`).toEqual(expected.reasonCodes);

  // Family vector parity
  const av = actual.familyVector;
  const ev = expected.familyVector;
  expect(av.status, `${label} fv.status`).toBe(ev.status);
  expect(av.prior, `${label} fv.prior`).toBeNull();
  expect(av.manskiBoundsScale, `${label} fv.scale`).toBe('UNIT_0_1');
  expect(av.applicableFamiliesCount).toBe(ev.applicableFamiliesCount);
  expect(av.observedFamiliesCount).toBe(ev.observedFamiliesCount);
  expect(av.bullishFamiliesCount).toBe(ev.bullishFamiliesCount);
  expect(av.bearishFamiliesCount).toBe(ev.bearishFamiliesCount);
  expect(av.reasonCodes, `${label} fv.reasons`).toEqual(ev.reasonCodes);
  expectNullableClose(av.applicableCoverage, ev.applicableCoverage);
  expectNullableClose(av.systemCoverage, ev.systemCoverage);
  expectNullableClose(av.meanAvailableStrength01, ev.meanAvailableStrength01);
  expectNullableClose(av.contradictionIndex, ev.contradictionIndex);
  expectNullableClose(av.manskiBounds01[0], ev.manskiBounds01[0]);
  expectNullableClose(av.manskiBounds01[1], ev.manskiBounds01[1]);
  expectNullableClose(av.manskiWorstCaseBounds[0], ev.manskiWorstCaseBounds[0]);
  expectNullableClose(av.manskiWorstCaseBounds[1], ev.manskiWorstCaseBounds[1]);

  for (const fam of ECONOMIC_FAMILY_IDS) {
    const af = av.familyResults[fam];
    const ef = ev.familyResults[fam];
    expect(af.availability, `${label}.${fam}.availability`).toBe(ef.availability);
    expect(af.dominantFeatureId, `${label}.${fam}.dominantFeatureId`).toBe(ef.dominantFeatureId);
    expect(af.direction, `${label}.${fam}.direction`).toBe(ef.direction);
    expect(af.observedCount, `${label}.${fam}.observedCount`).toBe(ef.observedCount);
    expect(af.applicableCount, `${label}.${fam}.applicableCount`).toBe(ef.applicableCount);
    expectNullableClose(af.hardMaxStrength01, ef.hardMaxStrength01);
  }

  // Redundancy N_eff parity
  const ar = actual.redundancy;
  const er = expected.redundancy;
  expect(ar.status, `${label} red.status`).toBe(er.status);
  expect(ar.sampleSizeT, `${label} red.T`).toBe(er.sampleSizeT);
  expect(ar.featureCountF, `${label} red.F`).toBe(er.featureCountF);
  expect(ar.highamProjected, `${label} red.proj`).toBe(er.highamProjected);
  expect(ar.reasonCodes, `${label} red.reasons`).toEqual(er.reasonCodes);
  expectNullableClose(ar.nEffParticipationRatio, er.nEffParticipationRatio);
  expectNullableClose(ar.nEntropyEffectiveRank, er.nEntropyEffectiveRank);
  expectNullableClose(ar.maxOffDiagAbsCorr, er.maxOffDiagAbsCorr);
  expectNullableClose(ar.ledWolfeShrinkageAlpha, er.ledWolfeShrinkageAlpha);
  expect(ar.eigenvalues.length).toBe(er.eigenvalues.length);
  for (let i = 0; i < er.eigenvalues.length; i += 1) {
    expectNullableClose(ar.eigenvalues[i] ?? null, er.eigenvalues[i] ?? null);
  }

  // Visual 4-plane zones parity
  const az = actual.visualZones;
  const ez = expected.visualZones;
  expect(az.status, `${label} vz.status`).toBe(ez.status);
  expect(az.mergedClusterCount).toBe(ez.mergedClusterCount);
  expect(az.droppedCount).toBe(ez.droppedCount);
  expect(az.reasonCodes).toEqual(ez.reasonCodes);
  expect(az.tacticalZones.length).toBe(ez.tacticalZones.length);
  expect(az.macroZones.length).toBe(ez.macroZones.length);
  for (let i = 0; i < ez.tacticalZones.length; i += 1) {
    const a = az.tacticalZones[i];
    const e = ez.tacticalZones[i];
    if (a !== undefined && e !== undefined) {
      assertZoneMatches(a, e);
    }
  }
  for (let i = 0; i < ez.macroZones.length; i += 1) {
    const a = az.macroZones[i];
    const e = ez.macroZones[i];
    if (a !== undefined && e !== undefined) {
      assertZoneMatches(a, e);
    }
  }

  expect(JSON.stringify(actual)).not.toMatch(JSON_FORBIDDEN_TOKEN);
}

// =============================================================================
// Offline Mock Providers (Zero Network) for US + AR + GGAL Specialist HTTP Integration
// =============================================================================

function buildClosedBars(
  count: number,
  endUtcSec: number,
  stepSec: number,
  basePrice: number,
  drift: number,
): readonly {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly v: number;
  readonly vw: number;
}[] {
  const endOpenSec = Math.floor((endUtcSec - stepSec) / stepSec) * stepSec;
  const rows: {
    readonly t: number;
    readonly o: number;
    readonly h: number;
    readonly l: number;
    readonly c: number;
    readonly v: number;
    readonly vw: number;
  }[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const idx = count - 1 - i;
    const tSec = endOpenSec - i * stepSec;
    const mid = basePrice + idx * drift + Math.sin(idx * 0.23) * (basePrice * 0.004);
    const o = Number((mid - basePrice * 0.001).toFixed(4));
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
  const spy5m = buildClosedBars(260, asOfUtcSec, 300, 598, 0.01);
  const qqqDaily = buildClosedBars(260, asOfUtcSec, 86_400, 495, 0.06);
  const ggalAdrDaily = buildClosedBars(120, asOfUtcSec, 86_400, 54, 0.05);
  const vixDaily = buildClosedBars(120, asOfUtcSec, 86_400, 16.5, 0.01);

  return (url) => {
    const parsed = new URL(url);
    const p = parsed.pathname;

    if (p.includes('/v2/aggs/ticker/')) {
      const m = /\/v2\/aggs\/ticker\/([^/]+)\/range\/(\d+)\/(\w+)\//.exec(p);
      const sym = decodeURIComponent(m?.[1] ?? 'SPY').toUpperCase();
      const tf = m?.[3] ?? 'day';
      let results = spyDaily;
      if (sym === 'I:VIX') {
        results = vixDaily;
      } else if (sym === 'QQQ') {
        results = qqqDaily;
      } else if (sym === 'GGAL') {
        results = ggalAdrDaily;
      } else if (tf === 'minute') {
        results = spy5m;
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({ status: 'OK', ticker: sym, resultsCount: results.length, results }),
        headers: {},
      });
    }

    if (p.startsWith('/v3/snapshot/options/')) {
      const sym = p.split('/').pop()?.toUpperCase() ?? 'SPY';
      const spot = sym === 'GGAL' ? 60 : 600;
      const strikes = [spot - 15, spot - 10, spot - 5, spot, spot + 5, spot + 10, spot + 15];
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
              last_quote: { bid: Number(Math.max(0.05, mid - 0.05).toFixed(2)), ask: Number((mid + 0.05).toFixed(2)), bid_size: 40, ask_size: 40, midpoint: mid },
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

    if (p.startsWith('/v3/snapshot')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'OK',
          results: [
            {
              ticker: 'SPY',
              type: 'stocks',
              market_status: 'open',
              session: { close: 600.0, previous_close: 597.5, change: 2.5, change_percent: 0.418, high: 601.2, low: 597.0, volume: 42_000_000 },
              last_quote: { bid: 599.95, ask: 600.05, bid_size: 300, ask_size: 350, last_updated: asOfUtcSec * 1_000_000_000 },
              last_trade: { price: 600.0, size: 100, last_updated: asOfUtcSec * 1_000_000_000 },
            },
            {
              ticker: 'GGAL',
              type: 'stocks',
              market_status: 'open',
              session: { close: 60.0, previous_close: 59.2, change: 0.8, change_percent: 1.35, high: 60.4, low: 59.0, volume: 1_500_000 },
              last_quote: { bid: 59.95, ask: 60.05, bid_size: 200, ask_size: 200, last_updated: asOfUtcSec * 1_000_000_000 },
              last_trade: { price: 60.0, size: 100, last_updated: asOfUtcSec * 1_000_000_000 },
            },
            {
              ticker: 'I:VIX',
              type: 'indices',
              market_status: 'open',
              value: 16.4,
              session: { close: 16.4, previous_close: 16.8, change: -0.4, change_percent: -2.38 },
            },
          ],
        }),
        headers: {},
      });
    }

    if (p.includes('/v2/snapshot/locale/us/markets/stocks/tickers')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          status: 'OK',
          tickers: [
            {
              ticker: 'SPY',
              day: { o: 598.0, h: 601.2, l: 597.0, c: 600.0, v: 42_000_000 },
              prevDay: { o: 595.0, h: 598.5, l: 594.0, c: 597.5, v: 40_000_000 },
              lastQuote: { p: 599.95, P: 600.05, s: 300, S: 350, t: asOfUtcSec * 1_000_000_000 },
              lastTrade: { p: 600.0, s: 100, t: asOfUtcSec * 1_000_000_000 },
            },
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

function createOfflineArFetch(asOfUtcSec: number): FetchFn {
  const isoDate = new Date(asOfUtcSec * 1_000).toISOString();
  const buildArHist = (base: number): readonly Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    const endDaySec = Math.floor((asOfUtcSec - 86_400) / 86_400) * 86_400;
    for (let i = 59; i >= 0; i -= 1) {
      const idx = 59 - i;
      const tSec = endDaySec - i * 86_400;
      const c = Number((base + idx * (base * 0.002) + Math.sin(idx * 0.3) * (base * 0.008)).toFixed(2));
      const o = Number((c * 0.996).toFixed(2));
      const h = Number((Math.max(o, c) * 1.01).toFixed(2));
      const l = Number((Math.min(o, c) * 0.99).toFixed(2));
      out.push({
        date: new Date(tSec * 1_000).toISOString().slice(0, 10),
        o,
        h,
        l,
        c,
        v: 420_000 + idx * 5_000,
      });
    }
    return out;
  };

  const ggalHist = buildArHist(7_200);
  const aluaHist = buildArHist(920);
  const spyCedearHist = buildArHist(36_000);

  return (url) => {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const p = parsed.pathname;

    if (host.includes('data912')) {
      if (p === '/live/arg_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GGAL', c: 7500, o: 7420, h: 7560, l: 7390, v: 650_000, q_bid: 300, px_bid: 7495, px_ask: 7505, q_ask: 320, pct_change: 1.2, date: isoDate },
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
            { symbol: 'GFGC7500DI', c: 420, px_bid: 410, px_ask: 430, q_bid: 50, q_ask: 50, v: 1200, date: isoDate },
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
            { casa: 'oficial', compra: 1050, venta: 1080, fecha: '2026-10-15' },
          ]),
          headers: {},
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: '[]', headers: {} });
    }

    return Promise.resolve({ ok: false, status: 404, text: '{}', headers: {} });
  };
}

describe('F2-5 · Paridad Numérica <= 1e-9 del Puente DR-7 contra Oráculo Independiente Python stdlib', () => {
  it('iguala <= 1e-9 en los 13 casos (US, BYMA_LITE, GGAL_DUAL L2 WTB, STALE, BBO cruzado, PIT ms/futuro, histéresis 4 planos y N_eff)', () => {
    for (const [caseName, entry] of Object.entries(fixture.payload.bridgeCases)) {
      const snapshotBefore = JSON.stringify(entry.input);
      const result = evaluateDr7ConfluenceSnapshot(entry.input);
      const dto = toDr7ConfluenceSnapshotDto(result);
      assertBridgeDtoMatches(dto, entry.expected, caseName);
      expect(JSON.stringify(entry.input)).toBe(snapshotBefore);
    }

    // Invariantes explícitas clave del mandato F2-5
    const usCase = fixture.payload.bridgeCases['usFull8FamiliesValid'];
    expect(usCase).toBeDefined();
    if (usCase !== undefined) {
      const usDto = toDr7ConfluenceSnapshotDto(evaluateDr7ConfluenceSnapshot(usCase.input));
      expect(usDto.status).toBe('VALID');
      expect(usDto.prior).toBeNull();
      expect(usDto.manskiBoundsScale).toBe('UNIT_0_1');
      expect(usDto.familyVector.observedFamiliesCount).toBe(8);
      expect(usDto.familyVector.applicableCoverage).toBe(1.0);
      expect(usDto.redundancy.status).toBe('INSUFFICIENT_SAMPLE');
      expect(usDto.redundancy.nEffParticipationRatio).toBeNull();
      const planes = new Set(usDto.visualZones.allSelectedZones.flatMap((z) => z.planes));
      expect(planes.size).toBeGreaterThanOrEqual(3);
      expect(usDto.visualZones.tacticalZones.length).toBeLessThanOrEqual(4);
      expect(usDto.visualZones.macroZones.length).toBeLessThanOrEqual(2);
    }

    const bymaLiteCase = fixture.payload.bridgeCases['bymaLiteDerivativesUnsupportedDegradedGate'];
    expect(bymaLiteCase).toBeDefined();
    if (bymaLiteCase !== undefined) {
      const dto = toDr7ConfluenceSnapshotDto(evaluateDr7ConfluenceSnapshot(bymaLiteCase.input));
      expect(dto.familyVector.familyResults.F4B_DERIVATIVES_POSITIONING.availability).toBe('NOT_SUPPORTED');
      expect(dto.familyVector.applicableFamiliesCount).toBe(7);
      expect(dto.familyVector.applicableCoverage).toBe(1.0);
      expect(dto.familyVector.systemCoverage).toBe(0.875);
      expect(dto.reasonCodes).toContain('F7_BYMA_LITE_DEGRADED');
      expect(dto.familyVector.familyResults.F7_MICROSTRUCTURE_LIQUIDITY.hardMaxStrength01).toBeLessThanOrEqual(0.5);
    }

    const pitMs = fixture.payload.bridgeCases['pitSpuriousMillisecondBlocked'];
    expect(pitMs).toBeDefined();
    if (pitMs !== undefined) {
      const dto = toDr7ConfluenceSnapshotDto(evaluateDr7ConfluenceSnapshot(pitMs.input));
      expect(dto.status).toBe('ABSTAIN');
      expect(dto.pitValid).toBe(false);
      expect(dto.emitUtcSec).toBeNull();
      expect(dto.reasonCodes).toContain('NON_UTC_SECONDS_TIMESTAMP');
      expect(dto.reasonCodes).toContain('PIT_CAUSALITY_BLOCKED');
      expect(dto.familyVector.manskiWorstCaseBounds).toEqual([0, 1]);
      expect(dto.visualZones.allSelectedZones).toEqual([]);
    }
  });
});

describe('F2-5 · Guarda de Gobernanza Nivel 1 vs Nivel 3, Política Online N_eff e Histéresis LRU', () => {
  it('prohíbe estrictamente señales EXPERIMENT_ONLY (OFI/WMid/Lee-Ready/MLOFI/WOBI) y escritura F2-3 en bridge y runtime', () => {
    const bridgeSrc = readFileSync(resolve(REPO_ROOT, 'src/core/confluence/bridge.ts'), 'utf8');
    const runtimeSrc = readFileSync(
      resolve(REPO_ROOT, 'src/server/confluence/dr7ConfluenceRuntime.ts'),
      'utf8',
    );
    const forbiddenSymbols = [
      'computeL1OfiStep',
      'computeWeightedMidPrice',
      'classifyLeeReadyStrict',
      'computePriceAlignedMlofi',
      'computeWobiEconomicDistance',
      'f7_l1_ofi_experiment',
      'f7_byma_l2_mlofi_experiment',
      'EventTriggeredMicrostructureLogger',
      'eventTriggeredLogger',
    ];
    for (const sym of forbiddenSymbols) {
      expect(bridgeSrc).not.toContain(sym);
      expect(runtimeSrc).not.toContain(sym);
    }
  });

  it('mantiene histéresis determinista secuencial por símbolo sin parpadeo, aísla símbolos y protege memoria ante bloqueo PIT', () => {
    const rt = new Dr7ConfluenceRuntime({ maxHysteresisKeys: 2 });
    const f1Case = fixture.payload.bridgeCases['hysteresisFrame1Initial'];
    const f2Case = fixture.payload.bridgeCases['hysteresisFrame2StickyRetained'];
    const f3Case = fixture.payload.bridgeCases['hysteresisFrame3ChallengerWins'];
    expect(f1Case).toBeDefined();
    expect(f2Case).toBeDefined();
    expect(f3Case).toBeDefined();
    if (f1Case === undefined || f2Case === undefined || f3Case === undefined) {
      return;
    }

    const { prevSelectedZoneIds: p2Prev, ...f2NoPrev } = f2Case.input;
    const { prevSelectedZoneIds: p3Prev, ...f3NoPrev } = f3Case.input;
    expect(p2Prev).toBeDefined();
    expect(p3Prev).toBeDefined();

    // Frame 1: selecciona f3_tactical_avwap + f3_session_pdh
    const out1 = rt.evaluate(f1Case.input);
    expect(out1.visualZones.tacticalZones.map((z) => z.zoneId)).toEqual([
      'f3_tactical_avwap',
      'f3_session_pdh',
    ]);

    // Frame 2: el runtime inyecta automáticamente prevSelectedZoneIds -> retiene f3_session_pdh (sticky!)
    const out2 = rt.evaluate(f2NoPrev);
    expect(out2.visualZones.tacticalZones.map((z) => z.zoneId)).toEqual([
      'f3_tactical_avwap',
      'f3_session_pdh',
    ]);
    expect(out2.visualZones.tacticalZones[1]?.isStickyFromPrevFrame).toBe(true);

    // Frame PIT inválido intermedio (milisegundos espurios): bloquea fail-closed SIN borrar la memoria sticky previa
    const blocked = rt.evaluate({ ...f2NoPrev, emitUtcSec: f2NoPrev.emitUtcSec * 1_000 });
    expect(blocked.status).toBe('ABSTAIN');
    expect(blocked.pitValid).toBe(false);
    expect(rt.getPrevSelectedZoneIds('US_EQUITY_OPTIONS', 'NVDA', '1D')).toContain('f3_session_pdh');

    // Frame 3: challenger f3_session_pdl supera umbral de histéresis -> reemplaza f3_session_pdh determinísticamente
    const out3 = rt.evaluate(f3NoPrev);
    expect(out3.visualZones.tacticalZones.map((z) => z.zoneId)).toEqual([
      'f3_tactical_avwap',
      'f3_session_pdl',
    ]);
    expect(out3.visualZones.tacticalZones[1]?.isStickyFromPrevFrame).toBe(false);

    // Aislamiento de símbolos + tope LRU (maxHysteresisKeys = 2)
    rt.evaluate({ ...f1Case.input, symbol: 'AAPL' });
    rt.evaluate({ ...f1Case.input, symbol: 'MSFT' });
    expect(rt.getTrackedKeyCount()).toBe(2);
    expect(rt.getPrevSelectedZoneIds('US_EQUITY_OPTIONS', 'NVDA', '1D')).toEqual([]);
    expect(rt.getPrevSelectedZoneIds('US_EQUITY_OPTIONS', 'AAPL', '1D').length).toBeGreaterThan(0);
    expect(rt.getPrevSelectedZoneIds('US_EQUITY_OPTIONS', 'MSFT', '1D').length).toBeGreaterThan(0);
  });

  it('verifica helpers puros de Dr7ConfluenceRuntime (EMA ribbon, FeedState F2-1 y compuerta BYMA_LITE)', () => {
    expect(computeEmaRibbonSignedScore(120, [115, 110, 100])).toBe(1);
    expect(computeEmaRibbonSignedScore(90, [100, 110, 120])).toBe(-1);
    expect(computeEmaRibbonSignedScore(100, [100])).toBeNull();

    expect(mapRuntimeFeedStatusToF21FeedState('LIVE')).toBe('HEALTHY');
    expect(mapRuntimeFeedStatusToF21FeedState('OPERATIONAL')).toBe('HEALTHY');
    expect(mapRuntimeFeedStatusToF21FeedState('STALE_DATA_LOCK')).toBe('STALE');
    expect(mapRuntimeFeedStatusToF21FeedState('LIVE', { isStale: true })).toBe('STALE');
    expect(mapRuntimeFeedStatusToF21FeedState('EOD_CIERRE')).toBe('DEGRADED');
    expect(mapRuntimeFeedStatusToF21FeedState('NO_DATA')).toBe('DISCONNECTED');

    expect(evaluateBymaLiteGateFromArBars([], 1250)).toBeNull();
    expect(evaluateBymaLiteGateFromArBars([{ time: 1_764_432_000, open: 100, high: 102, low: 99, close: 101, volume: 1000 }], 0)).toBeNull();
  });
});

describe('F2-5 · Integración HTTP 100 % Offline en los 3 Endpoints Productivos (US, BYMA/AR y GGAL Specialist)', () => {
  it('sirve dr7Confluence aditivo y JSON-safe en GET /api/snapshot, GET /api/ar/stock (GGAL + BYMA_LITE) y GET /api/ar/ggal-specialist/overview (LIVE y STALE_DATA_LOCK)', async () => {
    const asOfUtcSec = Math.floor(Date.UTC(2026, 9, 15, 15, 30, 0) / 1_000);
    const asOfMs = asOfUtcSec * 1_000;
    const usFetch = createOfflineUsFetch(asOfUtcSec);
    const arFetch = createOfflineArFetch(asOfUtcSec);

    const runtime = new MarketRuntime({
      apiKey: FAKE_SECRET,
      secrets: [FAKE_SECRET],
      fetchFn: usFetch,
      nowMsFn: () => asOfMs,
      enableWs: false,
    });
    const arRuntime = new ArgentinaMarketRuntime({
      fetchFn: arFetch,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
      minData912IntervalMs: 0,
    });
    const ggalRuntime = new GgalSpecialistRuntime({
      runtime,
      arRuntime,
      fetchFn: arFetch,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs,
    });

    const server = createHttpWsServer({
      runtime,
      arRuntime,
      ggalRuntime,
      secrets: [FAKE_SECRET],
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    activeServers.push(server);
    const { host, port } = await server.start();
    const baseUrl = `http://${host}:${String(port)}`;

    // 1. GET /api/snapshot?symbol=SPY
    const snapRes = await fetch(`${baseUrl}/api/snapshot?symbol=SPY&prefetch=0`);
    expect(snapRes.status).toBe(200);
    const snapRaw = await snapRes.text();
    expect(snapRaw).not.toContain(FAKE_SECRET);
    expect(snapRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const snap = JSON.parse(snapRaw) as TerminalSnapshotResponse;
    expect(snap.envelope).toBeDefined();
    expect(snap.terminalEngines?.confluenceClusters).toBeDefined();
    expect(snap.dr7Confluence).toBeDefined();
    expect(snap.dr7Confluence).not.toBeNull();
    if (snap.dr7Confluence !== undefined && snap.dr7Confluence !== null) {
      expect(snap.dr7Confluence.schemaVersion).toBe('dr7-confluence-snapshot-v1');
      expect(snap.dr7Confluence.marketProfile).toBe('US_EQUITY_OPTIONS');
      expect(snap.dr7Confluence.timestampUnit).toBe('UTC_SECONDS');
      expect(snap.dr7Confluence.prior).toBeNull();
      expect(snap.dr7Confluence.manskiBoundsScale).toBe('UNIT_0_1');
      expect(snap.dr7Confluence.governance).toEqual({
        level1ControlsOnly: true,
        experimentOnlyExcluded: true,
        executionAuthorized: false,
      });
      expect(snap.dr7Confluence.pitValid).toBe(true);
      expect(snap.dr7Confluence.dagValid).toBe(true);
      expect(snap.dr7Confluence.dagFeatureCount).toBe(19);
      expect(snap.dr7Confluence.redundancy.status).toBe('INSUFFICIENT_SAMPLE');
      expect(snap.dr7Confluence.redundancy.nEffParticipationRatio).toBeNull();
      expect(snap.dr7Confluence.familyVector.observedFamiliesCount).toBeGreaterThanOrEqual(4);
      expect(snap.dr7Confluence.visualZones.tacticalZones.length).toBeLessThanOrEqual(4);
      expect(snap.dr7Confluence.visualZones.macroZones.length).toBeLessThanOrEqual(2);
      const allPlanes = new Set(snap.dr7Confluence.visualZones.allSelectedZones.flatMap((z) => z.planes));
      for (const p of allPlanes) {
        expect(VISUAL_PLANES).toContain(p);
      }
    }

    // 2A. GET /api/ar/stock?symbol=GGAL (con opciones BYMA -> BYMA_FULL)
    const arGgalRes = await fetch(`${baseUrl}/api/ar/stock?symbol=GGAL`);
    expect(arGgalRes.status).toBe(200);
    const arGgalRaw = await arGgalRes.text();
    expect(arGgalRaw).not.toContain(FAKE_SECRET);
    expect(arGgalRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const arGgal = JSON.parse(arGgalRaw) as ArStockDetailResponse;
    expect(arGgal.institutionalEngines?.confluenceClusters).toBeDefined();
    expect(arGgal.dr7Confluence).toBeDefined();
    expect(arGgal.dr7Confluence?.prior).toBeNull();
    expect(arGgal.dr7Confluence?.manskiBoundsScale).toBe('UNIT_0_1');
    expect(arGgal.dr7Confluence?.timestampUnit).toBe('UTC_SECONDS');
    expect(arGgal.dr7Confluence?.pitValid).toBe(true);
    expect(arGgal.dr7Confluence?.redundancy.status).toBe('INSUFFICIENT_SAMPLE');

    // 2B. GET /api/ar/stock?symbol=ALUA (sin opciones -> BYMA_LITE, F4B NOT_SUPPORTED sin shrinkage)
    const arAluaRes = await fetch(`${baseUrl}/api/ar/stock?symbol=ALUA`);
    expect(arAluaRes.status).toBe(200);
    const arAluaRaw = await arAluaRes.text();
    expect(arAluaRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const arAlua = JSON.parse(arAluaRaw) as ArStockDetailResponse;
    expect(arAlua.dr7Confluence).toBeDefined();
    expect(arAlua.dr7Confluence?.marketProfile).toBe('BYMA_LITE');
    expect(
      arAlua.dr7Confluence?.familyVector.familyResults.F4B_DERIVATIVES_POSITIONING.availability,
    ).toBe('NOT_SUPPORTED');
    expect(arAlua.dr7Confluence?.familyVector.prior).toBeNull();
    expect(arAlua.dr7Confluence?.familyVector.manskiBoundsScale).toBe('UNIT_0_1');

    // 3A. GET /api/ar/ggal-specialist/overview (operativo)
    const ggalOvRes = await fetch(`${baseUrl}/api/ar/ggal-specialist/overview`);
    expect(ggalOvRes.status).toBe(200);
    const ggalOvRaw = await ggalOvRes.text();
    expect(ggalOvRaw).not.toContain(FAKE_SECRET);
    expect(ggalOvRaw).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const ggalOv = JSON.parse(ggalOvRaw) as GgalSpecialistOverviewResponse;
    expect(ggalOv.telemetry).toBeDefined();
    expect(ggalOv.spot).toBeDefined();
    expect(ggalOv.structure).toBeDefined();
    expect(ggalOv.dr7Confluence).toBeDefined();
    expect(ggalOv.dr7Confluence?.marketProfile).toBe('GGAL_DUAL');
    expect(ggalOv.dr7Confluence?.prior).toBeNull();
    expect(ggalOv.dr7Confluence?.manskiBoundsScale).toBe('UNIT_0_1');
    expect(ggalOv.dr7Confluence?.pitValid).toBe(true);
    expect(ggalOv.dr7Confluence?.redundancy.status).toBe('INSUFFICIENT_SAMPLE');

    // 3B. GgalSpecialistRuntime bajo STALE_DATA_LOCK -> F7 degradada honestamente con F7_FEED_STALE
    const staleGgalRuntime = new GgalSpecialistRuntime({
      runtime,
      arRuntime,
      fetchFn: arFetch,
      secrets: [FAKE_SECRET],
      nowMsFn: () => asOfMs + 1_200_000, // +20m sobre feeds -> STALE_DATA_LOCK
      maxData912StalenessSec: 60,
    });
    const staleOverview = await staleGgalRuntime.getOverview(true);
    expect(staleOverview.dr7Confluence).toBeDefined();
    expect(staleOverview.dr7Confluence?.feedState).toBe('STALE');
    expect(staleOverview.dr7Confluence?.reasonCodes).toContain('F7_FEED_STALE');
    expect(
      staleOverview.dr7Confluence?.familyVector.familyResults.F7_MICROSTRUCTURE_LIQUIDITY
        .availability,
    ).toBe('STALE');
    expect(JSON.stringify(staleOverview)).not.toMatch(JSON_FORBIDDEN_TOKEN);
  });
});

describe('F2-5 · Reproducibilidad Determinista Byte-a-Byte e Independencia del Oráculo Python stdlib', () => {
  it('regenera fixtures/dr7_confluence_bridge_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False', () => {
    const scriptSource = readFileSync(GENERATOR_PATH, 'utf8');
    expect(scriptSource).toContain('allow_nan=False');
    expect(scriptSource).not.toMatch(
      /^\s*(?:import|from)\s+(?!__future__|hashlib|json|math|pathlib|typing)\w+/m,
    );
    expect(scriptSource).not.toMatch(/subprocess|os\.system|src\/core|src\/server/);

    const beforeBytes = readFileSync(FIXTURE_PATH);
    const beforeHash = createHash('sha256').update(beforeBytes).digest('hex');

    execFileSync('python', [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });

    const afterBytes = readFileSync(FIXTURE_PATH);
    const afterHash = createHash('sha256').update(afterBytes).digest('hex');
    expect(afterHash).toBe(beforeHash);

    const rawText = afterBytes.toString('utf8');
    expect(rawText).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const parsed = JSON.parse(rawText) as Dr7BridgeReferenceFixture;
    expect(parsed.schemaVersion).toBe('dr7-confluence-bridge-reference-v1');
    expect(parsed.tolerance).toBe(1e-9);
    expect(parsed.payloadSha256).toBe(fixture.payloadSha256);
  });
});
