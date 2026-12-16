import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateNetEdge,
  type EvaluateNetEdgeInput,
} from '../src/core/options/netEdgeEvaluator.js';
import {
  US_RADAR_UNIVERSE_SYMBOLS,
  evaluateUsOpportunityRadarRow,
  sortUsRadarRows,
  type UsRadarInputRow,
} from '../src/core/options/usOpportunityRadarCore.js';
import { evaluateMtfStructure } from '../src/core/microstructure/mtfStructure.js';
import type { Bar } from '../src/core/types.js';
import type { V22PromotedBundleDto } from '../src/core/volatility/context/v22PromotedBridge.js';
import { OratsHybridClient } from '../src/server/oratsHybridClient.js';
import { UsOpportunityRadarService } from '../src/server/usOpportunityRadar.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { createDefaultExecutionService } from '../src/server/execution/executionService.js';

const ssrStoreOverride = vi.hoisted(() => ({
  value: null as Record<string, unknown> | null,
}));

vi.mock('../web/src/data/alpacaExecStore.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '../web/src/data/alpacaExecStore.js',
  );
  const actualUse = actual['useAlpacaExec'] as (<T>(select: (view: Record<string, unknown>) => T) => T);
  return {
    ...actual,
    useAlpacaExec: <T>(select: (view: Record<string, unknown>) => T): T =>
      ssrStoreOverride.value !== null ? select(ssrStoreOverride.value) : actualUse(select),
  };
});

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PATH = path.resolve(REPO_ROOT, 'fixtures', 'exec_v2_p5_synergy_reference.json');
const GENERATOR_PATH = path.resolve(REPO_ROOT, 'tools', 'gen_exec_v2_p5_synergy_ref.py');

const BANDS_SPEC: string = '../web/src/components/stock-detail/PanoramicBandsPrimitive.js';
const NET_EDGE_VM_SPEC: string = '../web/src/components/options/netEdgeViewModel.js';
const EXEC_STORE_SPEC: string = '../web/src/data/alpacaExecStore.js';
const RADAR_PANEL_SPEC: string = '../web/src/components/UsOpportunityRadarPanel.tsx';
const SPREAD_WORKSPACE_SPEC: string = '../web/src/components/options/SpreadWorkspace.tsx';
const VOL_TRADES_SPEC: string = '../web/src/components/options/VolatilityTrades.tsx';
const TICKET_BUILDER_SPEC: string = '../web/src/components/execution/AlpacaMlegTicketBuilder.tsx';
const STOCK_DETAIL_SPEC: string = '../web/src/components/StockDetailView.tsx';

const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const reactRuntime = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
};
const reactDomServer = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  ssrStoreOverride.value = null;
  vi.unstubAllGlobals();
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

interface FixtureData {
  readonly schemaVersion: string;
  readonly netEdgeCases: ReadonlyArray<{
    readonly input: Record<string, unknown> & { readonly id: string };
    readonly expected: {
      readonly id: string;
      readonly horizonMatch: string;
      readonly cobActivityAssumed: string;
      readonly v22Regime: string;
      readonly sigmaP: number | null;
      readonly bgkZeroEodTouch: number | null;
      readonly popPhysicalP: number | null;
      readonly popRiskNeutralQ: number | null;
      readonly edgePopDiff: number | null;
      readonly pPassMicros: number;
      readonly pMidMicros: number;
      readonly pNatMicros: number;
      readonly targetExecPriceMicros: number;
      readonly entryFeesMicros: number;
      readonly exitFeesMicros: number;
      readonly roundTripFeesMicros: number;
      readonly expectedSlippageMicros: number;
      readonly evGrossPhysicalMicros: number | null;
      readonly evNetPhysicalMicros: number | null;
      readonly maxRiskPerLotMicros: number;
      readonly feeDragPctOfCredit: number | null;
      readonly feeDragPctOfCredit2Lots: number | null;
      readonly recommendedMinLotsForFeeEfficiency: 0 | 1 | 2;
      readonly fitsAccountBudget: boolean;
    };
  }>;
  readonly radarCases: ReadonlyArray<{
    readonly input: UsRadarInputRow;
    readonly expected: {
      readonly symbol: string;
      readonly spot: number | null;
      readonly spotSource: string;
      readonly vrpNetPts: number | null;
      readonly vrpRegimeV22: string;
      readonly v22AnnualizedVol5d: number | null;
      readonly earningsJumpPts: number | null;
      readonly termContango: number | null;
      readonly daysToExDiv: number | null;
      readonly ivRank1y: number | null;
      readonly estMinSpreadWidthUsd: number | null;
      readonly estMinSpreadRiskUsd: number | null;
      readonly accountFit10k: string;
      readonly playbook: string;
    };
  }>;
}

function expectCloseOrNaN(actual: number, expected: number | null, tol = 1e-9): void {
  if (expected === null) {
    expect(Number.isNaN(actual)).toBe(true);
  } else {
    expect(Number.isFinite(actual)).toBe(true);
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tol);
  }
}

function expectNullableClose(actual: number | null, expected: number | null, tol = 1e-9): void {
  if (expected === null) {
    expect(actual).toBeNull();
  } else {
    expect(actual).not.toBeNull();
    expect(Math.abs((actual ?? Number.NaN) - expected)).toBeLessThanOrEqual(tol);
  }
}

function buildMockV22Bundle(spot: number, annualVol5d: number, regimeLabel: V22PromotedBundleDto['regimeLabel'] = 'ELEVATED_VRP'): V22PromotedBundleDto {
  const dailyVar5 = (annualVol5d ** 2) / 252;
  const sigma5 = Math.sqrt(5 * dailyVar5);
  const dailyVar2 = dailyVar5;
  const sigma2 = Math.sqrt(2 * dailyVar2);
  const qLevels = (sig: number) => [
    { probability: 0.05, log_return: -1.6448536269514729 * sig, price: spot * Math.exp(-1.6448536269514729 * sig) },
    { probability: 0.10, log_return: -1.2815515655446004 * sig, price: spot * Math.exp(-1.2815515655446004 * sig) },
    { probability: 0.25, log_return: -0.6744897501960817 * sig, price: spot * Math.exp(-0.6744897501960817 * sig) },
    { probability: 0.50, log_return: 0, price: spot },
    { probability: 0.75, log_return: 0.6744897501960817 * sig, price: spot * Math.exp(0.6744897501960817 * sig) },
    { probability: 0.90, log_return: 1.2815515655446004 * sig, price: spot * Math.exp(1.2815515655446004 * sig) },
    { probability: 0.95, log_return: 1.6448536269514729 * sig, price: spot * Math.exp(1.6448536269514729 * sig) },
  ];
  const makeDto = (dailyVar: number, sig: number) => ({
    value: dailyVar,
    uncertainty_band: [spot * Math.exp(-1.6448536269514729 * sig), spot * Math.exp(1.6448536269514729 * sig)] as readonly [number, number],
    gauss_quantiles: qLevels(sig),
    bgk_zero_eod_p_touch: 0.21,
    regime_label: regimeLabel,
    as_of_utc: 1_797_400_000,
    pit_lag_policy: 'NEXT_SESSION_OPEN_T_LAG1' as const,
    staleness_flag: false,
    sample_quality_badge: 'FULL_WINDOW_V2' as const,
    model_version: 'v2-2-test',
    governance: {
      stage: 'PROMOTED_SEALED_HOLDOUT' as const,
      reportSha256: 'a'.repeat(64),
      manifestSha256: 'b'.repeat(64),
    },
  });

  return {
    h2: makeDto(dailyVar2, sigma2),
    h5: makeDto(dailyVar5, sigma5),
    symbolLogVarLevel: Math.log(dailyVar5),
    status: 'VALID',
    reasonCode: 'OK',
    universe: 'US_FULL',
    asOfUtc: 1_797_400_000,
    vintageKey: 'V22_PRODUCTION_2026_11_24',
    regimeLabel,
    bgkBarrierSigmaMultiplier: 1.0,
  };
}

describe('EXEC-V2-P5 — Net-EV Physics/Costs, US_FULL Radar, Canvas Execution Overlay & Bridge', () => {
  it('verifies Python oracle fixture determinism (2 consecutive runs, pure LF) and 1e-9 / 0n parity across all netEdgeCases & radarCases', () => {
    const beforeBytes = readFileSync(FIXTURE_PATH);
    execFileSync('python', [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });
    const run1Bytes = readFileSync(FIXTURE_PATH);
    execFileSync('python', [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });
    const run2Bytes = readFileSync(FIXTURE_PATH);

    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    expect(sha(run1Bytes)).toBe(sha(run2Bytes));
    expect(sha(beforeBytes)).toBe(sha(run1Bytes));
    expect(run1Bytes.includes('\r\n')).toBe(false);

    const fixture = JSON.parse(run1Bytes.toString('utf8')) as FixtureData;
    expect(fixture.schemaVersion).toBe('exec-v2-p5-synergy-ref-v1');

    for (const { input, expected } of fixture.netEdgeCases) {
      const normalizedInput: EvaluateNetEdgeInput = {
        ...(input as unknown as EvaluateNetEdgeInput),
        ...(input['limitNetDebitMicros'] !== undefined && input['limitNetDebitMicros'] !== null
          ? { limitNetDebitMicros: BigInt(input['limitNetDebitMicros'] as number) }
          : {}),
      };
      const actual = evaluateNetEdge(normalizedInput);

      expect(actual.horizonMatch, `${expected.id}.horizonMatch`).toBe(expected.horizonMatch);
      expect(actual.cobActivityAssumed, `${expected.id}.cobActivity`).toBe(expected.cobActivityAssumed);
      expect(actual.v22Regime, `${expected.id}.v22Regime`).toBe(expected.v22Regime);
      expectCloseOrNaN(actual.sigmaP, expected.sigmaP);
      expectCloseOrNaN(actual.bgkZeroEodTouch, expected.bgkZeroEodTouch);
      expectNullableClose(actual.popPhysicalP, expected.popPhysicalP);
      expectNullableClose(actual.popRiskNeutralQ, expected.popRiskNeutralQ);
      expectNullableClose(actual.edgePopDiff, expected.edgePopDiff);

      expect(actual.pPassMicros).toBe(BigInt(expected.pPassMicros));
      expect(actual.pMidMicros).toBe(BigInt(expected.pMidMicros));
      expect(actual.pNatMicros).toBe(BigInt(expected.pNatMicros));
      expect(actual.targetExecPriceMicros).toBe(BigInt(expected.targetExecPriceMicros));
      expect(actual.entryFeesMicros).toBe(BigInt(expected.entryFeesMicros));
      expect(actual.exitFeesMicros).toBe(BigInt(expected.exitFeesMicros));
      expect(actual.roundTripFeesMicros).toBe(BigInt(expected.roundTripFeesMicros));
      expect(actual.expectedSlippageMicros).toBe(BigInt(expected.expectedSlippageMicros));
      expect(actual.evGrossPhysicalMicros).toBe(
        expected.evGrossPhysicalMicros === null ? null : BigInt(expected.evGrossPhysicalMicros),
      );
      expect(actual.evNetPhysicalMicros).toBe(
        expected.evNetPhysicalMicros === null ? null : BigInt(expected.evNetPhysicalMicros),
      );
      expect(actual.maxRiskPerLotMicros).toBe(BigInt(expected.maxRiskPerLotMicros));
      expectCloseOrNaN(actual.feeDragPctOfCredit, expected.feeDragPctOfCredit);
      expectCloseOrNaN(actual.feeDragPctOfCredit2Lots, expected.feeDragPctOfCredit2Lots);
      expect(actual.recommendedMinLotsForFeeEfficiency).toBe(expected.recommendedMinLotsForFeeEfficiency);
      expect(actual.fitsAccountBudget).toBe(expected.fitsAccountBudget);
    }

    // Explicit Call vs Put zero-bias & sigma_P === sigma_Q invariance
    const callNeutral = evaluateNetEdge({
      strategyKind: 'LONG_SINGLE',
      spot: 100,
      tradeDate: '2026-12-10',
      rate: 0,
      dividendYield: 0,
      marketIvAtm: 0.25,
      v22: { annualizedVol5d: 0.25, regimeLabel: 'NEUTRAL_VRP' },
      legs: [{
        contractType: 'C', side: 'buy', ratioQty: 1, strike: 100, expiration: '2027-01-15',
        dte: 30, bid: 2.8, ask: 2.9, bidSize: 10, askSize: 10, iv: 0.25,
      }],
    });
    const putNeutral = evaluateNetEdge({
      strategyKind: 'LONG_SINGLE',
      spot: 100,
      tradeDate: '2026-12-10',
      rate: 0,
      dividendYield: 0,
      marketIvAtm: 0.25,
      v22: { annualizedVol5d: 0.25, regimeLabel: 'NEUTRAL_VRP' },
      legs: [{
        contractType: 'P', side: 'buy', ratioQty: 1, strike: 100, expiration: '2027-01-15',
        dte: 30, bid: 2.8, ask: 2.9, bidSize: 10, askSize: 10, iv: 0.25,
      }],
    });
    expect(Math.abs(callNeutral.edgePopDiff ?? 1)).toBeLessThanOrEqual(1e-12);
    expect(Math.abs(putNeutral.edgePopDiff ?? 1)).toBeLessThanOrEqual(1e-12);

    // Radar cases exact parity + sentinel quarantine verification
    for (const { input, expected } of fixture.radarCases) {
      const actual = evaluateUsOpportunityRadarRow(input);
      expect(actual.symbol).toBe(expected.symbol);
      expectCloseOrNaN(actual.spot, expected.spot);
      expect(actual.spotSource).toBe(expected.spotSource);
      expectCloseOrNaN(actual.vrpNetPts, expected.vrpNetPts);
      expect(actual.vrpRegimeV22).toBe(expected.vrpRegimeV22);
      expectCloseOrNaN(actual.v22AnnualizedVol5d, expected.v22AnnualizedVol5d);
      expectCloseOrNaN(actual.earningsJumpPts, expected.earningsJumpPts);
      expectCloseOrNaN(actual.termContango, expected.termContango);
      expectCloseOrNaN(actual.daysToExDiv, expected.daysToExDiv);
      expectCloseOrNaN(actual.ivRank1y, expected.ivRank1y);
      expectCloseOrNaN(actual.estMinSpreadWidthUsd, expected.estMinSpreadWidthUsd);
      expectCloseOrNaN(actual.estMinSpreadRiskUsd, expected.estMinSpreadRiskUsd);
      expect(actual.accountFit10k).toBe(expected.accountFit10k);
      expect(actual.playbook).toBe(expected.playbook);
    }

    // NaN sort pushes invalid rows strictly to bottom in both asc & desc modes
    const iwmCase = fixture.radarCases.find((r) => r.input.symbol === 'IWM');
    const firstCase = fixture.radarCases[0];
    if (!iwmCase || !firstCase) throw new Error('Expected radar fixture rows');
    const iwmQuarantined = evaluateUsOpportunityRadarRow(iwmCase.input);
    const spyOk = evaluateUsOpportunityRadarRow(firstCase.input);
    const emptyRow = evaluateUsOpportunityRadarRow({
      symbol: 'AAPL', spot: null, spotSource: 'UNAVAILABLE', todayEtDate: '2026-12-18',
      oratsCore: null, oratsIvRank: null, v22: null,
    });
    expect(Number.isNaN(iwmQuarantined.termContango)).toBe(true);
    expect(iwmQuarantined.playbook).toBe('SHORT_VRP_DEFINED');
    const sortedDesc = sortUsRadarRows([emptyRow, spyOk], 'vrpNetPts', 'desc');
    expect(sortedDesc.map((r) => r.symbol)).toEqual(['SPY', 'AAPL']);
    const sortedAsc = sortUsRadarRows([emptyRow, spyOk], 'vrpNetPts', 'asc');
    expect(sortedAsc.map((r) => r.symbol)).toEqual(['SPY', 'AAPL']);
  });

  it('computes mtf.sma200_1h without look-ahead bias on closed 1h bars only', () => {
    const startSec = 1_700_000_000;
    const mkBars = (count: number, step: number, base: number): Bar[] =>
      Array.from({ length: count }, (_, i) => ({
        time: startSec + i * step,
        open: base + i,
        high: base + i + 1,
        low: base + i - 1,
        close: base + i + 0.5,
        volume: 1000,
      }));

    const bars1d = mkBars(205, 86_400, 100);
    const bars4h = mkBars(60, 14_400, 290);
    const bars1h = mkBars(200, 3_600, 100);
    const asOfClosedAll = startSec + 199 * 3_600 + 3_600;
    const bars15m = mkBars(30, 900, 295).map((b, i) => ({ ...b, time: asOfClosedAll - (30 - i) * 900 }));
    const bars5m = mkBars(65, 300, 295).map((b, i) => ({ ...b, time: asOfClosedAll - (65 - i) * 300 }));

    // With 200th bar still forming (asOf < close of bar 199) => only 199 closed 1h bars => sma200_1h is NaN!
    const unclosedRes = evaluateMtfStructure(
      { bars1d, bars4h, bars1h, bars15m, bars5m },
      { asOfUtcSec: asOfClosedAll - 1 },
    );
    expect(Number.isNaN(unclosedRes.sma200_1h ?? Number.NaN)).toBe(true);

    // Once 200th bar closes => exact average of close prices [100.5 .. 299.5] = 200.0
    const closedRes = evaluateMtfStructure(
      { bars1d, bars4h, bars1h, bars15m, bars5m },
      { asOfUtcSec: asOfClosedAll },
    );
    expect(closedRes.sma200_1h).toBeCloseTo(200.0, 9);
  });

  it('serves GET /api/us/opportunity-radar offline across all 44 US_FULL symbols using strictly 2 batch ORATS calls', async () => {
    const requestedUrls: string[] = [];
    const nowMs = Date.parse('2026-12-18T15:30:00Z');
    const buildHeaders = (map: Record<string, string>) => ({
      get: (name: string) => map[name.toLowerCase()] ?? null,
    });
    const oratsClient = new OratsHybridClient({
      env: { ORATS_API_KEY: 'test-orats-radar' },
      nowMsFn: () => nowMs,
      fetchFn: (url) => {
        requestedUrls.push(url);
        const u = new URL(url);
        const tickers = (u.searchParams.get('ticker') ?? '').split(',').filter(Boolean);
        if (u.pathname.endsWith('/ivrank')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: buildHeaders({ 'x-ratelimit-remaining': '99' }),
            json: () => Promise.resolve({
              data: tickers.map((t, idx) => ({
                ticker: t,
                tradeDate: '2026-12-18',
                updatedAt: '2026-12-18 15:25:00',
                iv: 20 + (idx % 10),
                ivRank1m: 50,
                ivPct1m: 55,
                ivRank1y: 65,
                ivPct1y: 68,
              })),
            }),
            text: () => Promise.resolve(''),
          });
        }
        if (u.pathname.endsWith('/cores')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: buildHeaders({ 'x-ratelimit-remaining': '98' }),
            json: () => Promise.resolve({
              data: tickers.map((t) => ({
                ticker: t,
                tradeDate: '2026-12-18',
                updatedAt: '2026-12-18 15:25:00',
                stockPrice: t === 'SPY' ? 685 : 180,
                divDate: t === 'SPY' ? '2026-12-19' : '0000-00-00',
                divAmt: 1.2,
                divFreq: 4,
                nextDiv: 1.2,
                impliedNextDiv: 1.2,
                nextErn: '0000-00-00',
                daysToNextErn: t === 'NVDA' ? 3 : 45,
                iv30d: 24,
                exErnIv30d: 22,
                iv10d: t === 'NVDA' ? 40 : 21,
                contango: 0.03,
                mktWidthVol: 1.5,
                riskFree30: 4.3,
                iRate5wk: 4.2,
                yieldRate: 1.1,
                borrow30: 0.2,
                betaToSpy: 1.0,
              })),
            }),
            text: () => Promise.resolve(''),
          });
        }
        return Promise.reject(new Error(`Unexpected ORATS call: ${url}`));
      },
    });

    const radarService = new UsOpportunityRadarService({
      oratsClient,
      getLiveQuotes: () => [{
        market: 'US', symbol: 'SPY', kind: 'stock', currency: 'USD',
        price: 686.5, previousClose: 684, changePct: 0.36, dayLow: 683, dayHigh: 688,
        volume: 10_000_000, turnover: null, asOfUtcSec: Math.floor(nowMs / 1000), source: 'MASSIVE_WS',
      }],
      getCachedV22: (sym) => sym === 'SPY' ? buildMockV22Bundle(686.5, 0.14, 'ELEVATED_VRP') : null,
      nowMsFn: () => nowMs,
    });

    // Wire end-to-end HTTP endpoint via createHttpWsServer with spy on MarketRuntime
    const runtime = new MarketRuntime({
      oratsClient,
      nowMsFn: () => nowMs,
      fetchFn: () => Promise.resolve({ ok: false, status: 503, text: '' }),
    });
    expect(runtime.getCachedUsV22PromotedVolatility('SPY')).toBeNull();
    const executionService = createDefaultExecutionService(
      { EXEC_DB_PATH: ':memory:', EXEC_DEFAULT_VENUE: 'LOCAL_SIM' },
      runtime,
    );
    const server = createHttpWsServer({
      host: '127.0.0.1',
      port: 0,
      runtime,
      executionService,
      env: { ALLOWED_ORIGINS: 'http://127.0.0.1' },
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    cleanups.push(() => server.stop());
    const addr = await server.start();
    const base = `http://127.0.0.1:${String(addr.port)}`;

    const res1 = await fetch(`${base}/api/us/opportunity-radar`, { headers: { origin: 'http://127.0.0.1' } });
    expect(res1.status).toBe(200);
    const body1 = await res1.json() as {
      universeCount: number; oratsActiveCount: number; v22HydratedCount: number;
      cacheState: string; rows: readonly { symbol: string }[];
    };
    expect(US_RADAR_UNIVERSE_SYMBOLS.length).toBe(44);
    expect(body1.universeCount).toBe(44);
    expect(body1.rows.length).toBe(44);
    expect(body1.oratsActiveCount).toBe(44);
    expect(body1.cacheState).toBe('MISS');
    // Strictly 2 ORATS batch requests for all 44 symbols!
    expect(requestedUrls.length).toBe(2);
    expect(requestedUrls[0]).toContain('/ivrank');
    expect(requestedUrls[1]).toContain('/cores');

    // Second GET hits 60s SWR cache -> STILL 2 HTTP requests!
    const res2 = await fetch(`${base}/api/us/opportunity-radar`, { headers: { origin: 'http://127.0.0.1' } });
    const body2 = await res2.json() as { cacheState: string };
    expect(body2.cacheState).toBe('HIT');
    expect(requestedUrls.length).toBe(2);

    // Direct service check confirms hydrated SPY v2-2 + MASSIVE_WS + NVDA EVENT_VOL
    const serviceSnap = await radarService.getRadar(true);
    expect(serviceSnap.v22HydratedCount).toBe(1);
    const spyRow = serviceSnap.rows.find((r) => r.symbol === 'SPY');
    const nvdaRow = serviceSnap.rows.find((r) => r.symbol === 'NVDA');
    expect(spyRow).toBeDefined();
    expect(nvdaRow).toBeDefined();
    expect(spyRow?.spot).toBe(686.5);
    expect(spyRow?.spotSource).toBe('MASSIVE_WS');
    expect(spyRow?.playbook).toBe('SHORT_VRP_DEFINED');
    expect(spyRow?.accountFit10k).toBe('FIT');
    expect(spyRow?.daysToExDiv).toBe(1);
    expect(nvdaRow?.playbook).toBe('EVENT_VOL');
    expect(requestedUrls.length).toBe(4);
  });

  it('preserves autoscaleInfo(): null in PanoramicBandsPrimitive with executionOverlay & computes Cono [p05, p95] strike suggestions', async () => {
    const bandsMod = await import(/* @vite-ignore */ BANDS_SPEC) as {
      PanoramicBandsPrimitive: new () => {
        autoscaleInfo(): null;
        setState(s: Record<string, unknown>): void;
        patchState(s: Record<string, unknown>): void;
        attached(p: unknown): void;
        paneViews(): readonly { renderer(): { draw(t: unknown): void } }[];
      };
    };
    const vmMod = await import(/* @vite-ignore */ NET_EDGE_VM_SPEC) as {
      suggestStrikesOutsideV22Cone: (p: unknown) => {
        shortPutStrike: number; longPutStrike: number; shortCallStrike: number; longCallStrike: number;
      } | null;
      buildExecutionOverlayFromState: (p: unknown) => {
        enabled: boolean; ticker: string; levels: readonly { price: number; kind: string; label: string }[];
      } | null;
      suggestOcoDraftPreset: (t: 'CREDIT' | 'DEBIT', prem: number) => {
        tpLimitAbs: string; slTriggerAbs: string; label: string;
      } | null;
    };

    const primitive = new bandsMod.PanoramicBandsPrimitive();
    const calls: string[] = [];
    const mockSeries = { priceToCoordinate: (p: number) => 200 - (p - 580) * 5 };
    primitive.attached({ series: mockSeries, chart: { timeScale: () => null }, requestUpdate: () => calls.push('upd') });
    primitive.patchState({
      executionOverlay: {
        enabled: true,
        ticker: 'SPY',
        levels: [
          { id: 's1', price: 580, kind: 'SHORT_STRIKE', label: 'SHORT P $580 · 1.45σ', sigmaDistance: 1.45 },
          { id: 's2', price: 575, kind: 'LONG_STRIKE', label: 'LONG P $575' },
          { id: 'be1', price: 578.5, kind: 'BREAKEVEN', label: 'BE $578.50' },
          { id: 'tr1', price: 590, kind: 'SPOT_TRIGGER', label: 'SPOT TRIG $590.00' },
        ],
      },
    });
    expect(primitive.autoscaleInfo()).toBeNull();
    const views = primitive.paneViews();
    expect(views.length).toBe(1);
    const noopCtx = {
      save: () => undefined, restore: () => undefined, beginPath: () => undefined,
      moveTo: () => undefined, lineTo: () => undefined, stroke: () => undefined,
      fillRect: () => undefined, strokeRect: () => undefined, fillText: () => undefined,
      setLineDash: () => undefined, measureText: () => ({ width: 50 }),
      font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1,
    };
    views[0]?.renderer().draw({
      useMediaCoordinateSpace: (fn: (s: { context: typeof noopCtx; mediaSize: { width: number; height: number } }) => void) => {
        fn({ context: noopCtx, mediaSize: { width: 800, height: 400 } });
      },
    });
    expect(primitive.autoscaleInfo()).toBeNull();

    // Cono v2-2 [p05, p95] outside-cone strike selector
    const v22 = buildMockV22Bundle(600, 0.20, 'ELEVATED_VRP');
    const mockExpiry = {
      id: '2026-12-23', label: '2026-12-23', expiryDate: '2026-12-23', daysToExpiry: 5,
      callSharePct: 50, putSharePct: 50, totalVolumeM: 1, atmIV: 22, syntheticRateTNA: 4.3,
      oneSigmaLow: 585, oneSigmaHigh: 615,
      rows: [560, 565, 570, 575, 580, 585, 595, 605, 615, 620, 625, 630, 635, 640].map((k) => ({
        strike: k, callTicker: `SPY261223C00${String(k)}000`, putTicker: `SPY261223P00${String(k)}000`,
        callBid: 0.4, callAsk: 0.5, callLast: 0.45, putBid: 0.4, putAsk: 0.5, putLast: 0.45,
        callIV: 22, putIV: 22, distancePct: 0, inOneSigma: true, callDeltaPct: 20, callDelta: 0.2,
        callGamma: 0.01, callTheta: -0.05, callVega: 0.1, callTimeValue: 0.4, callTimeValuePct: 1,
        callValRank: 'rango' as const, callVolumeLots: 100, callOpenInterest: 500,
        putDeltaPct: 20, putDelta: -0.2, putGamma: 0.01, putTheta: -0.05, putVega: 0.1,
        putTimeValue: 0.4, putTimeValuePct: 1, putValRank: 'rango' as const, putVolumeLots: 100, putOpenInterest: 500,
      })),
    };
    const sug = vmMod.suggestStrikesOutsideV22Cone({ v22, expiry: mockExpiry, spot: 600 });
    expect(sug).not.toBeNull();
    if (!sug) throw new Error('Expected cone suggestion');
    const q05Price = v22.h5.gauss_quantiles[0]?.price;
    const q95Price = v22.h5.gauss_quantiles[6]?.price;
    if (q05Price == null || q95Price == null) throw new Error('Expected p05/p95 prices');
    expect(sug.shortPutStrike).toBeLessThanOrEqual(q05Price);
    expect(sug.longPutStrike).toBeLessThan(sug.shortPutStrike);
    expect(sug.shortCallStrike).toBeGreaterThanOrEqual(q95Price);
    expect(sug.longCallStrike).toBeGreaterThan(sug.shortCallStrike);

    const oco = vmMod.suggestOcoDraftPreset('CREDIT', 1.20);
    expect(oco?.tpLimitAbs).toBe('0.60');
    expect(oco?.slTriggerAbs).toBe('2.40');

    const overlay = vmMod.buildExecutionOverlayFromState({
      enabled: true,
      ticker: 'SPY',
      spot: 600,
      horizonSigma: 0.025,
      positions: {
        env: 'PAPER',
        combos: [{
          strategyId: 'st-1', source: 'LEDGER', strategyType: 'BULL_PUT_CREDIT', underlying: 'SPY',
          expiration: '2026-12-23', openQty: 1, entryNetPriceSigned: '0.80',
          legs: [
            { symbol: 'SPY261223P00575000', side: 'buy', ratioQty: 1 },
            { symbol: 'SPY261223P00580000', side: 'sell', ratioQty: 1 },
          ],
        }],
        collateral: [],
        ungroupedOptions: [],
      },
      orders: [],
      rules: [],
    });
    expect(overlay?.levels.some((l) => l.kind === 'SHORT_STRIKE' && l.label.includes('580'))).toBe(true);
    expect(overlay?.levels.some((l) => l.kind === 'BREAKEVEN' && l.label.includes('579.20'))).toBe(true);
  });

  it('renders P5 UI views cleanly via SSR (Radar, SpreadWorkspace Net-EV, Tab5, Ticket OCO Preset, StockDetail Bridge) & keeps Perf-3 isolated', async () => {
    const radarPanelMod = await import(/* @vite-ignore */ RADAR_PANEL_SPEC) as {
      UsOpportunityRadarPanel: unknown;
    };
    const spreadMod = await import(/* @vite-ignore */ SPREAD_WORKSPACE_SPEC) as {
      SpreadWorkspace: unknown;
    };
    const tradesMod = await import(/* @vite-ignore */ VOL_TRADES_SPEC) as {
      Tab5EstructurasCosto: unknown;
    };
    const ticketMod = await import(/* @vite-ignore */ TICKET_BUILDER_SPEC) as {
      AlpacaMlegTicketBuilder: unknown;
    };
    const stockMod = await import(/* @vite-ignore */ STOCK_DETAIL_SPEC) as {
      AlpacaStockTicketBridge: unknown;
    };

    // 1. Radar panel SSR
    const radarHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(radarPanelMod.UsOpportunityRadarPanel, {
        onSelectStock: () => undefined,
        onOpenOptions: () => undefined,
        initialRadar: {
          status: 'OK',
          asOfUtcSec: 1_797_400_000,
          generatedAtMs: 1_797_400_000_000,
          todayEtDate: '2026-12-18',
          cacheState: 'MISS',
          stale: false,
          universeCount: 44,
          oratsActiveCount: 44,
          v22HydratedCount: 2,
          oratsStatus: 'OPERATIONAL',
          quota: null,
          reason: null,
          rows: [
            {
              symbol: 'SPY', spot: 685.2, spotSource: 'MASSIVE_WS', vrpNetPts: 5.1, vrpRegimeV22: 'ELEVATED_VRP',
              v22AnnualizedVol5d: 0.141, iv30d: 0.195, exErnIv30d: 0.192, iv10d: 0.188,
              ivRank1m: 62, ivRank1y: 71, ivPct1y: 74, termContango: 0.04, earningsJumpPts: -0.4,
              daysToEarnings: null, earnDate: null, divDate: '2026-12-19', daysToExDiv: 1, divAmt: 1.78,
              betaToSpy: 1.0, mktWidthVol: 0.012, estMinSpreadWidthUsd: 1, estMinSpreadRiskUsd: 100,
              accountFit10k: 'FIT', playbook: 'SHORT_VRP_DEFINED',
            },
            {
              symbol: 'AAPL', spot: null, spotSource: 'UNAVAILABLE', vrpNetPts: null, vrpRegimeV22: 'UNAVAILABLE',
              v22AnnualizedVol5d: null, iv30d: null, exErnIv30d: null, iv10d: null,
              ivRank1m: null, ivRank1y: null, ivPct1y: null, termContango: null, earningsJumpPts: null,
              daysToEarnings: null, earnDate: null, divDate: null, daysToExDiv: null, divAmt: null,
              betaToSpy: null, mktWidthVol: null, estMinSpreadWidthUsd: null, estMinSpreadRiskUsd: null,
              accountFit10k: 'UNAVAILABLE', playbook: 'NEUTRAL_WAIT',
            },
          ],
        },
      }),
    );
    expect(radarHtml).toContain('SHORT_VRP_DEFINED');
    expect(radarHtml).toContain('Ver Cono');
    expect(radarHtml).toContain('Estructurar');
    expect(radarHtml).toContain('—');
    expect(radarHtml).not.toContain('NaN');

    // 2. SpreadWorkspace Net-EV + 2-lot fee warning
    const v22 = buildMockV22Bundle(190, 0.22, 'ELEVATED_VRP');
    const mockRows = [
      { strike: 178, putTicker: 'NVDA270115P00178000', callTicker: 'NVDA270115C00178000', putBid: 1.15, putAsk: 1.25, putIV: 37, callBid: 12, callAsk: 12.5, callIV: 35 },
      { strike: 180, putTicker: 'NVDA270115P00180000', callTicker: 'NVDA270115C00180000', putBid: 1.45, putAsk: 1.55, putIV: 36, callBid: 10.5, callAsk: 11, callIV: 34 },
    ];
    const spreadHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(spreadMod.SpreadWorkspace, {
        protection: { spot: 190, atr14: 4, zones: [], avwap: [], putWall: 175, callWall: 205, forecasts: null },
        netEdgeContext: {
          expiration: '2027-01-15', daysToExpiry: 14, rows: mockRows, v22Bundle: v22,
          atmIvDec: 0.36, rateDec: 0, divYieldDec: 0, tradeDate: '2026-12-10',
        },
        mode: 'CREDIT',
        currency: 'USD',
        spot: 190,
        multiplier: 100,
        midAtClose: false,
        credits: {
          status: 'OK',
          bullPutSpreads: [{
            id: 'bp-180-178', kind: 'BULL_PUT_SPREAD', label: 'Bull Put 180/178',
            legs: [
              { contractType: 'put', strike: 178, side: 'BUY', quantity: 1, bid: 1.15, ask: 1.25, executionPrice: 1.25, bidAskPctOfMid: 8, iv: 0.37, delta: -0.2, gamma: 0.02, thetaDaily: -0.05, vegaPer1Pct: 0.1 },
              { contractType: 'put', strike: 180, side: 'SELL', quantity: 1, bid: 1.45, ask: 1.55, executionPrice: 1.45, bidAskPctOfMid: 6, iv: 0.36, delta: -0.28, gamma: 0.025, thetaDaily: -0.06, vegaPer1Pct: 0.12 },
            ],
            widthPerShare: 2, netCreditPerShare: 0.30, maxLossPerShare: 1.70, maxProfitPerShare: 0.30,
            rewardToRisk: 0.176, creditPctOfWidth: 15, breakevens: [179.70], probabilityOfProfit: 0.77,
            popSource: 'LOGNORMAL', expectedValuePerShare: 0.12, maxLegBidAskPctOfMid: 8,
            liquiditySemaphore: 'GREEN', netDelta: 0.08, netGamma: -0.005, netThetaDaily: 0.01, netVegaPer1Pct: -0.02,
            absThetaToVegaRatio: 0.5, compositeScore: 0.8, eligibleForAutoRanking: true,
          }],
          bearCallSpreads: [], ironCondors: [],
          allCandidates: [{
            id: 'bp-180-178', kind: 'BULL_PUT_SPREAD', label: 'Bull Put 180/178',
            legs: [
              { contractType: 'put', strike: 178, side: 'BUY', quantity: 1, bid: 1.15, ask: 1.25, executionPrice: 1.25, bidAskPctOfMid: 8, iv: 0.37, delta: -0.2, gamma: 0.02, thetaDaily: -0.05, vegaPer1Pct: 0.1 },
              { contractType: 'put', strike: 180, side: 'SELL', quantity: 1, bid: 1.45, ask: 1.55, executionPrice: 1.45, bidAskPctOfMid: 6, iv: 0.36, delta: -0.28, gamma: 0.025, thetaDaily: -0.06, vegaPer1Pct: 0.12 },
            ],
            widthPerShare: 2, netCreditPerShare: 0.30, maxLossPerShare: 1.70, maxProfitPerShare: 0.30,
            rewardToRisk: 0.176, creditPctOfWidth: 15, breakevens: [179.70], probabilityOfProfit: 0.77,
            popSource: 'LOGNORMAL', expectedValuePerShare: 0.12, maxLegBidAskPctOfMid: 8,
            liquiditySemaphore: 'GREEN', netDelta: 0.08, netGamma: -0.005, netThetaDaily: 0.01, netVegaPer1Pct: -0.02,
            absThetaToVegaRatio: 0.5, compositeScore: 0.8, eligibleForAutoRanking: true,
          }],
          bestBullPut: null, bestBearCall: null, bestIronCondor: null,
          liquidContractsCount: 2, skippedContractsCount: 0,
        },
        debits: new Map(),
        initialDebit: null,
        bestCall: null,
        bestPut: null,
        renderExecution: () => null,
        onPlan: () => undefined,
        onTrade: () => undefined,
        renderScenarios: () => null,
        debitFilters: null,
        renderMatrix: () => null,
      }),
    );
    expect(spreadHtml).toContain('EV Neto Físico (v2-2)');
    expect(spreadHtml).toContain('PoP_P');
    expect(spreadHtml).toContain('Fees I/V');
    expect(spreadHtml).toContain('2 lotes sugeridos');

    // 3. Tab5EstructurasCosto Net-Edge summary
    const tab5Html = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(tradesMod.Tab5EstructurasCosto, {
        currencyPrefix: 'US$ ',
        spot: 190,
        multiplier: 100,
        rateDec: 0,
        divYieldDec: 0,
        v22Bundle: v22,
        active: {
          id: '2027-01-15', label: '2027-01-15', expiryDate: '2027-01-15', daysToExpiry: 14,
          callSharePct: 50, putSharePct: 50, totalVolumeM: 1, atmIV: 36, syntheticRateTNA: 0,
          oneSigmaLow: 175, oneSigmaHigh: 205, rows: mockRows,
        },
        raw: {
          expiryCode: '2027-01-15', expirationDate: '2027-01-15', days: 14,
          calls: [
            { expiryCode: '2027-01-15', symbol: 'NVDA270115C00178000', strike: 178, bid: 12.0, ask: 12.5, mark: 12.25, last: 12.2 },
            { expiryCode: '2027-01-15', symbol: 'NVDA270115C00180000', strike: 180, bid: 10.5, ask: 11.0, mark: 10.75, last: 10.8 },
          ],
          puts: [],
        },
        expirySuite: {
          expiryCode: '2027-01-15',
          daysToExpiry: 14,
          ratiosAndStructures: {
            status: 'OK',
            structures: [{
              id: 'BULL_CALL_5', name: 'Bull Call 178/180', priceSource: 'ASK/BID',
              legsLabel: 'C 178 / -C 180', strikes: [178, 180], netDebit: 2.0,
              maxProfit: 0.0, maxRisk: 2.0, rewardRiskRatio: 0.0, width: 2.0,
              costPctOfWidth: 100, costPctOfMaxProfit: 100, breakevenLow: 180, breakevenHigh: Number.NaN,
              bs2002HistoricalPercentile: 42, bs2002HistoricalObs: 25,
              bs2002HistoricalMinPct: 20, bs2002HistoricalMedianPct: 45, bs2002HistoricalMaxPct: 80,
            }],
            callRatios: [],
            putRatios: [],
          },
        },
        onSendToBuilder: () => undefined,
      }),
    );
    expect(tab5Html).toContain('PoP_P (v2-2):');
    expect(tab5Html).toContain('Fees IBKR I/V:');

    // 4. Ticket OCO preset + StockDetail bridge σ_v2-2 & Pin Risk
    ssrStoreOverride.value = {
      env: 'PAPER',
      venue: 'LOCAL_SIM',
      venueCapabilities: { localSim: true, alpacaPaper: false, alpacaLive: false, ibkrPaper: false, ibkrLive: false },
      simConfig: null,
      account: null,
      greeks: null,
      riskAlerts: [{
        alertId: 'pin-spy', kind: 'PIN_RISK_CRITICAL', severity: 'CRITICAL',
        underlying: 'SPY', strategyId: 'st-spy-1', message: 'Pin near 600', occurredAtUtcMs: 1_797_400_000_000,
      }],
      oratsQuota: null,
      orders: [],
      cobByOrderId: {},
      journalRevision: 0,
      walkers: {},
      rules: [],
      ruleTriggers: [],
      positions: {
        env: 'PAPER',
        venue: 'LOCAL_SIM',
        combos: [{
          strategyId: 'st-spy-1', source: 'LEDGER', strategyType: 'BULL_PUT_CREDIT',
          underlying: 'SPY', expiration: '2026-12-23', openQty: 1, entryNetPriceSigned: '0.80',
          unrealizedPnlNatural: '+12.00',
          legs: [
            { symbol: 'SPY261223P00575000', side: 'buy', ratioQty: 1 },
            { symbol: 'SPY261223P00580000', side: 'sell', ratioQty: 1 },
          ],
        }],
        collateral: [],
        ungroupedOptions: [],
      },
      rest: 'online',
      ws: 'connected',
      health: { type: 'system_health', env: 'PAPER', occurredAtUtcMs: 1_797_400_000_000, isSynchronized: true, isLiveArmed: false, isKillSwitchActive: false, venue: 'LOCAL_SIM' },
      windowMode: 'EXPANDED',
      ticketRequest: 1,
      position: { x: 24, y: 72 },
      draftTicket: {
        underlying: 'SPY', expiration: '2026-12-23', strategyType: 'BULL_PUT_CREDIT', ticketPreset: null,
        legs: [
          { symbol: 'SPY261223P00575000', side: 'buy', ratioQty: 1 },
          { symbol: 'SPY261223P00580000', side: 'sell', ratioQty: 1 },
        ],
        qty: 1, priceType: 'CREDIT', limitPriceAbs: '1.20', timeInForce: 'DAY', expireAtUtcMs: null,
        ocaGroupId: null,
        ocoPreset: { tpLimitAbs: '0.60', slTriggerAbs: '2.40', label: 'TP 50% crédito ($0.60) · SL 2× crédito ($2.40)' },
        walkerConfig: null,
        contextSnapshot: null,
      },
      preview: null, busy: null, error: null, notice: null,
    };

    const ticketHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(ticketMod.AlpacaMlegTicketBuilder, { showPreview: false }),
    );
    expect(ticketHtml).toContain('Sugerencia OCO');
    expect(ticketHtml).toContain('Asignar Grupo OCO');

    const bridgeHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(stockMod.AlpacaStockTicketBridge, {
        ticker: 'SPY',
        spot: 600,
        v22Snapshot: buildMockV22Bundle(600, 0.20, 'ELEVATED_VRP'),
        contextSnapshot: () => ({
          spot: '600.00', gammaRegime: null, zeroGamma: null, callWall: null, putWall: null,
          sma200_1h: '592.10', dr1VrpSpreadPts: '3.20', v22VrpRegime: 'ELEVATED_VRP', v22Sigma2dPct: '1.78',
        }),
      }),
    );
    expect(bridgeHtml).toContain('Pin Risk');
    expect(bridgeHtml).toContain('σ v2-2');
    expect(bridgeHtml).toContain('Sugerir Strikes fuera del Cono v2-2 [p05, p95]');

    // 5. Perf-3 guard: MarketModules & UsOpportunityRadarPanel & PanoramicBandsPrimitive must NOT import alpacaExecStore
    for (const rel of [
      'web/src/components/MarketModules.tsx',
      'web/src/components/UsOpportunityRadarPanel.tsx',
      'web/src/components/stock-detail/PanoramicBandsPrimitive.ts',
    ]) {
      const src = readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
      expect(src, `${rel} must not import alpacaExecStore`).not.toMatch(/alpacaExecStore|alpacaExecClient/);
    }
  });

  it('verifies EXEC-V2-P5-fix surgical invariants: temporal monotonicity, allowlist, Calendar honest null, COB without L1 sizes, Condor/Debit BEs, cone sorting, and ocoPreset strip', async () => {
    // 1. Temporal scaling monotonicity + zero edgePopDiff parity + strict VALID|DEGRADED allowlist
    const makeSingleEval = (dte: number, status: V22PromotedBundleDto['status'] = 'VALID') => {
      const baseBundle = buildMockV22Bundle(100, 0.25, 'NEUTRAL_VRP');
      const bundle: V22PromotedBundleDto = { ...baseBundle, status };
      return evaluateNetEdge({
        strategyKind: 'LONG_SINGLE',
        spot: 100,
        tradeDate: '2026-12-10',
        rate: 0,
        dividendYield: 0,
        marketIvAtm: 0.25,
        v22: { bundle, regimeLabel: 'NEUTRAL_VRP' },
        legs: [{
          contractType: 'C',
          side: 'buy',
          ratioQty: 1,
          strike: 100,
          expiration: '2026-12-23',
          dte,
          bid: 2.0,
          ask: 2.1,
          bidSize: 20,
          askSize: 20,
          iv: 0.25,
        }],
      });
    };

    const res3 = makeSingleEval(3);
    const res5 = makeSingleEval(5);
    const res6 = makeSingleEval(6);
    const res7 = makeSingleEval(7);
    const res14 = makeSingleEval(14);
    expect(res3.horizonMatch).toBe('EXACT_2D');
    expect(res5.horizonMatch).toBe('TIME_SCALED_FROM_5D');
    expect(res6.horizonMatch).toBe('TIME_SCALED_FROM_5D');
    expect(res7.horizonMatch).toBe('EXACT_5D');
    expect(res14.horizonMatch).toBe('TIME_SCALED_FROM_5D');
    expect(res3.sigmaP).toBeLessThan(res5.sigmaP);
    expect(res5.sigmaP).toBeLessThan(res6.sigmaP);
    expect(res6.sigmaP).toBeLessThan(res7.sigmaP);
    expect(res7.sigmaP).toBeLessThan(res14.sigmaP);
    expect(Math.abs(res3.edgePopDiff ?? 1)).toBeLessThanOrEqual(1e-12);
    expect(Math.abs(res7.edgePopDiff ?? 1)).toBeLessThanOrEqual(1e-12);
    expect(Math.abs(res14.edgePopDiff ?? 1)).toBeLessThanOrEqual(1e-12);

    const rejectedHist = makeSingleEval(7, 'INSUFFICIENT_HISTORY');
    expect(rejectedHist.horizonMatch).toBe('UNAVAILABLE');
    expect(Number.isNaN(rejectedHist.sigmaP)).toBe(true);
    expect(rejectedHist.popPhysicalP).toBeNull();
    expect(rejectedHist.evNetPhysicalMicros).toBeNull();

    const rejectedLevel = makeSingleEval(7, 'PRE_HOLDOUT_ABSTAIN');
    expect(rejectedLevel.horizonMatch).toBe('UNAVAILABLE');
    expect(Number.isNaN(rejectedLevel.sigmaP)).toBe(true);

    const rejectedNotSupported = makeSingleEval(7, 'NOT_SUPPORTED');
    expect(rejectedNotSupported.horizonMatch).toBe('UNAVAILABLE');
    expect(Number.isNaN(rejectedNotSupported.sigmaP)).toBe(true);

    const acceptedDegraded = makeSingleEval(7, 'DEGRADED');
    expect(acceptedDegraded.horizonMatch).toBe('EXACT_5D');
    expect(Number.isFinite(acceptedDegraded.sigmaP)).toBe(true);

    const radarRejected = evaluateUsOpportunityRadarRow({
      symbol: 'SPY',
      spot: 600,
      spotSource: 'MASSIVE_WS',
      todayEtDate: '2026-12-18',
      oratsCore: {
        iv30d: 0.24, exErnIv30d: 0.23, iv10d: 0.22, contango: 0.02, mktWidthVol: 0.015,
        daysToNextErn: 40, earnDate: null, divDate: null, divAmt: 1.5, nextDiv: 0,
        betaToSpy: 1.0, riskFree30: 0.04, yieldRate: 0.01, stockPrice: 600,
      },
      oratsIvRank: { iv: 0.24, ivRank1m: 50, ivPct1m: 50, ivRank1y: 55, ivPct1y: 55 },
      v22: { status: 'INSUFFICIENT_HISTORY', regimeLabel: 'ELEVATED_VRP', h5AnnualizedVol: 0.16, h5StalenessFlag: false },
    });
    expect(Number.isNaN(radarRejected.vrpNetPts)).toBe(true);
    expect(radarRejected.vrpRegimeV22).toBe('UNAVAILABLE');

    // 2. Unconditional CALENDAR_DEBIT honest null EV/PoP even when backLegIvAtFrontExpiry is provided
    const calRes = evaluateNetEdge({
      strategyKind: 'CALENDAR_DEBIT',
      spot: 410,
      tradeDate: '2026-12-10',
      marketIvAtm: 0.25,
      backLegIvAtFrontExpiry: 0.25,
      v22: { bundle: buildMockV22Bundle(410, 0.20, 'COMPRESSED_VRP'), regimeLabel: 'COMPRESSED_VRP' },
      legs: [
        { contractType: 'C', side: 'sell', ratioQty: 1, strike: 415, expiration: '2027-01-15', dte: 10, bid: 4.10, ask: 4.20, bidSize: 15, askSize: 15, iv: 0.24 },
        { contractType: 'C', side: 'buy', ratioQty: 1, strike: 415, expiration: '2027-02-19', dte: 45, bid: 8.40, ask: 8.56, bidSize: 15, askSize: 15, iv: 0.26 },
      ],
    });
    expect(calRes.popPhysicalP).toBeNull();
    expect(calRes.popRiskNeutralQ).toBeNull();
    expect(calRes.edgePopDiff).toBeNull();
    expect(calRes.evGrossPhysicalMicros).toBeNull();
    expect(calRes.evNetPhysicalMicros).toBeNull();
    expect(calRes.netReturnOnRiskPct).toBeNull();
    expect(calRes.roundTripFeesMicros).toBeGreaterThan(0n);
    expect(calRes.expectedSlippageMicros).toBeGreaterThanOrEqual(0n);

    // 3. Active COB without L1 sizes (bidSize/askSize = null) vs explicit zero size blocking COB
    const vmMod = await import(/* @vite-ignore */ NET_EDGE_VM_SPEC) as {
      evaluateSpreadRowNetEdge: (
        row: Record<string, unknown>,
        spot: number,
        multiplier: number,
        ctx: Record<string, unknown>,
      ) => ReturnType<typeof evaluateNetEdge> | null;
      sortExpiriesForV22Cone: (
        expiries: readonly Record<string, unknown>[],
        v22: V22PromotedBundleDto | null,
      ) => readonly (Record<string, unknown> & { readonly daysToExpiry: number })[];
      suggestStrikesOutsideV22Cone: (p: unknown) => {
        shortPutStrike: number; longPutStrike: number; shortCallStrike: number; longCallStrike: number;
      } | null;
      buildExecutionOverlayFromState: (p: unknown) => {
        enabled: boolean; ticker: string; levels: readonly { id: string; price: number; kind: string; label: string }[];
      } | null;
    };

    const mkChainRow = (
      strike: number,
      putBid: number,
      putAsk: number,
      callBid: number,
      callAsk: number,
      tickerPrefix = 'SPY261223',
    ) => ({
      strike,
      callTicker: `${tickerPrefix}C00${String(strike)}000`,
      putTicker: `${tickerPrefix}P00${String(strike)}000`,
      callBid,
      callAsk,
      callLast: (callBid + callAsk) / 2,
      putBid,
      putAsk,
      putLast: (putBid + putAsk) / 2,
      callIV: 24,
      putIV: 24,
      distancePct: 0,
      inOneSigma: true,
      callDeltaPct: 20,
      callDelta: 0.2,
      callGamma: 0.01,
      callTheta: -0.05,
      callVega: 0.1,
      callTimeValue: 0.4,
      callTimeValuePct: 1,
      callValRank: 'rango' as const,
      callVolumeLots: 100,
      callOpenInterest: 500,
      putDeltaPct: 20,
      putDelta: -0.2,
      putGamma: 0.01,
      putTheta: -0.05,
      putVega: 0.1,
      putTimeValue: 0.4,
      putTimeValuePct: 1,
      putValRank: 'rango' as const,
      putVolumeLots: 100,
      putOpenInterest: 500,
    });

    const spreadRowEval = vmMod.evaluateSpreadRowNetEdge(
      {
        id: 'bp-180-175',
        mode: 'CREDIT',
        kind: 'BULL_PUT_SPREAD',
        label: 'Bull Put 180/175',
        legs: [
          { strike: 175, quantity: 1, contractType: 'put', price: 1.20 },
          { strike: 180, quantity: -1, contractType: 'put', price: 1.40 },
        ],
        multiplier: 100,
        premium: 0.20,
        risk: 4.80,
        gain: 0.20,
        ev: 0.10,
        breakevens: [179.80],
        probPct: 75,
        rewardRisk: 0.04,
        bidAskPct: 10,
        eligibleForAutoRanking: true,
      },
      190,
      100,
      {
        expiration: '2027-01-15',
        daysToExpiry: 14,
        rows: [
          mkChainRow(175, 1.00, 1.20, 16.0, 16.4, 'NVDA270115'),
          mkChainRow(180, 1.40, 1.60, 12.0, 12.4, 'NVDA270115'),
        ],
        v22Bundle: buildMockV22Bundle(190, 0.22, 'ELEVATED_VRP'),
        atmIvDec: 0.32,
        rateDec: 0,
        divYieldDec: 0,
        tradeDate: '2026-12-10',
      },
    );
    if (spreadRowEval === null || spreadRowEval.targetExecPriceMicros === null || spreadRowEval.pNatMicros === null) {
      throw new Error('Expected spreadRowEval target and pNat not to be null');
    }
    expect(spreadRowEval.cobActivityAssumed).toBe('CONSERVATIVE_ZERO_NU60');
    expect(spreadRowEval.targetExecPriceMicros).toBeLessThan(spreadRowEval.pNatMicros);

    const explicitZeroBlocked = evaluateNetEdge({
      strategyKind: 'VERTICAL_CREDIT',
      spot: 190,
      multiplier: 100,
      qty: 1,
      tradeDate: '2026-12-10',
      marketIvAtm: 0.32,
      v22: { bundle: buildMockV22Bundle(190, 0.22, 'ELEVATED_VRP'), regimeLabel: 'ELEVATED_VRP' },
      legs: [
        { symbol: 'NVDA270115P00175000', contractType: 'P', side: 'buy', ratioQty: 1, strike: 175, expiration: '2027-01-15', dte: 14, bid: 1.00, ask: 1.20, bidSize: 20, askSize: 20, iv: 0.34 },
        { symbol: 'NVDA270115P00180000', contractType: 'P', side: 'sell', ratioQty: 1, strike: 180, expiration: '2027-01-15', dte: 14, bid: 1.40, ask: 1.60, bidSize: 0, askSize: 20, iv: 0.33 },
      ],
    });
    expect(explicitZeroBlocked.targetExecPriceMicros).toBe(explicitZeroBlocked.pNatMicros);

    // 4. Iron Condor 2 breakevens, Debit breakeven, and exact strategy_id matching ('A' vs 'strat-AAPL-1')
    const icOverlay = vmMod.buildExecutionOverlayFromState({
      enabled: true,
      ticker: 'SPY',
      spot: 600,
      horizonSigma: 0.025,
      positions: {
        env: 'PAPER',
        combos: [{
          strategyId: 'ic-spy-1', source: 'LEDGER', strategyType: 'IRON_CONDOR', underlying: 'SPY',
          expiration: '2026-12-23', openQty: 1, entryNetPriceSigned: '1.40',
          legs: [
            { symbol: 'SPY261223P00570000', side: 'buy', ratioQty: 1 },
            { symbol: 'SPY261223P00575000', side: 'sell', ratioQty: 1 },
            { symbol: 'SPY261223C00625000', side: 'sell', ratioQty: 1 },
            { symbol: 'SPY261223C00630000', side: 'buy', ratioQty: 1 },
          ],
        }],
        collateral: [],
        ungroupedOptions: [],
      },
      orders: [],
      rules: [],
    });
    expect(icOverlay?.levels.some((l) => l.kind === 'BREAKEVEN' && l.label.includes('BE Inf') && l.label.includes('573.60'))).toBe(true);
    expect(icOverlay?.levels.some((l) => l.kind === 'BREAKEVEN' && l.label.includes('BE Sup') && l.label.includes('626.40'))).toBe(true);

    const tickerAOverlay = vmMod.buildExecutionOverlayFromState({
      enabled: true,
      ticker: 'A',
      spot: 105,
      horizonSigma: 0.025,
      positions: {
        env: 'PAPER',
        combos: [{
          strategyId: 'strat-A-1', source: 'LEDGER', strategyType: 'BULL_CALL_DEBIT', underlying: 'A',
          expiration: '2026-12-23', openQty: 1, entryNetPriceSigned: '-2.10',
          legs: [
            { symbol: 'A261223C00100000', side: 'buy', ratioQty: 1 },
            { symbol: 'A261223C00110000', side: 'sell', ratioQty: 1 },
          ],
        }],
        collateral: [],
        ungroupedOptions: [],
      },
      orders: [],
      rules: [
        {
          env: 'PAPER', rule_id: 'rule-aapl', strategy_id: 'strat-AAPL-1', enabled: 1,
          mode: 'ALERT_ONLY', ruleKind: 'SPOT_TRIGGER', tp_close_debit_abs: null, sl_close_debit_abs: null,
          debounce_seconds: 5, structural_anchor: 'CALL_WALL', structural_timeframe: '15m',
          structural_direction: 'ABOVE', structural_level: '220.00', auto_exec_confirmed_at_utc_ms: null,
          walker_config_json: null, triggered_branch: null, triggered_at_utc_ms: null, last_notice_code: null,
        },
        {
          env: 'PAPER', rule_id: 'rule-a-exact', strategy_id: 'strat-A-1', enabled: 1,
          mode: 'ALERT_ONLY', ruleKind: 'SPOT_TRIGGER', tp_close_debit_abs: null, sl_close_debit_abs: null,
          debounce_seconds: 5, structural_anchor: 'CALL_WALL', structural_timeframe: '15m',
          structural_direction: 'ABOVE', structural_level: '112.50', auto_exec_confirmed_at_utc_ms: null,
          walker_config_json: null, triggered_branch: null, triggered_at_utc_ms: null, last_notice_code: null,
        },
      ],
    });
    expect(tickerAOverlay?.levels.some((l) => l.kind === 'BREAKEVEN' && l.label.includes('102.10'))).toBe(true);
    expect(tickerAOverlay?.levels.some((l) => l.id.includes('rule-a-exact') && l.label.includes('112.50'))).toBe(true);
    expect(tickerAOverlay?.levels.some((l) => l.id.includes('rule-aapl') || l.label.includes('220.00'))).toBe(false);

    // 5. Cone expiry sorting (7 DTE priority, skip 0 DTE; H2 fallback 3 DTE), positive short bids + zero-bid OTM long wings, and ocoPreset stripped in previewExecDraft
    const v22Cone = buildMockV22Bundle(600, 0.20, 'ELEVATED_VRP');
    const mkExp = (daysToExpiry: number, rows: readonly ReturnType<typeof mkChainRow>[]) => ({
      id: `dte-${String(daysToExpiry)}`, label: `dte-${String(daysToExpiry)}`, expiryDate: '2026-12-23',
      daysToExpiry, callSharePct: 50, putSharePct: 50, totalVolumeM: 1, atmIV: 22, syntheticRateTNA: 4.3,
      oneSigmaLow: 585, oneSigmaHigh: 615, rows,
    });
    const sortedH5 = vmMod.sortExpiriesForV22Cone(
      [mkExp(0, []), mkExp(1, []), mkExp(30, []), mkExp(7, [])],
      v22Cone,
    );
    expect(sortedH5.map((e) => e.daysToExpiry)).toEqual([7, 1, 30]);

    const h2OnlyV22: V22PromotedBundleDto = {
      ...v22Cone,
      h5: { ...v22Cone.h5, staleness_flag: true },
    };
    const sortedH2 = vmMod.sortExpiriesForV22Cone(
      [mkExp(0, []), mkExp(1, []), mkExp(14, []), mkExp(3, [])],
      h2OnlyV22,
    );
    expect(sortedH2.map((e) => e.daysToExpiry)).toEqual([3, 1, 14]);

    const coneExpRows = [
      mkChainRow(560, 0.0, 0.05, 42.0, 42.5),  // OTM zero-bid long put wing allowed
      mkChainRow(565, 0.35, 0.45, 37.0, 37.5), // positive bid short put (<= p05 ~572.83)
      mkChainRow(570, 0.0, 0.40, 32.0, 32.5),  // <= p05 (~572.83), zero-bid short MUST be skipped!
      mkChainRow(630, 31.0, 31.5, 0.0, 0.40),  // >= p95 (~628.45), zero-bid short MUST be skipped!
      mkChainRow(635, 36.0, 36.5, 0.35, 0.45), // positive bid short call (>= p95 ~628.45)
      mkChainRow(640, 41.0, 41.5, 0.0, 0.05),  // OTM zero-bid long call wing allowed
    ];
    const coneZeroWingSug = vmMod.suggestStrikesOutsideV22Cone({
      v22: v22Cone,
      expiry: mkExp(7, coneExpRows),
      spot: 600,
    });
    if (coneZeroWingSug === null) throw new Error('Expected valid cone suggestion skipping zero-bid shorts');
    expect(coneZeroWingSug.shortPutStrike).toBe(565);
    expect(coneZeroWingSug.longPutStrike).toBe(560);
    expect(coneZeroWingSug.shortCallStrike).toBe(635);
    expect(coneZeroWingSug.longCallStrike).toBe(640);

    // HTTP payload test: previewExecDraft strips ocoPreset cleanly
    const captured: { previewBody: string | null } = { previewBody: null };
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/v1/exec/account')) {
        return Promise.resolve(new Response(JSON.stringify({
          env: 'PAPER', venue: 'LOCAL_SIM', equity: '10000.00', cash: '10000.00',
          buyingPower: '10000.00', openDefinedRiskUsd: '0.00', openDefinedRiskPct: 0, wsConnected: true,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (url.includes('/api/v1/exec/positions')) {
        return Promise.resolve(new Response(JSON.stringify({
          env: 'PAPER', venue: 'LOCAL_SIM', combos: [], collateral: [], ungroupedOptions: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (url.includes('/api/v1/exec/orders')) {
        return Promise.resolve(new Response(JSON.stringify({
          env: 'PAPER', venue: 'LOCAL_SIM', orders: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (url.includes('/api/v1/exec/risk-alerts')) {
        return Promise.resolve(new Response(JSON.stringify({
          env: 'PAPER', venue: 'LOCAL_SIM', alerts: [], oratsQuota: null,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (url.includes('/api/v1/exec/greeks')) {
        return Promise.resolve(new Response(JSON.stringify({
          env: 'PAPER', venue: 'LOCAL_SIM', computedAtUtcMs: 1_797_400_000_000, spySpot: 600,
          coveredLegs: 0, totalLegs: 0, summaryStatus: 'EMPTY', units: {},
          netDeltaShares: 0, spyBetaWeightedDelta: 0, netGammaDollarsPer1Pct: 0,
          netThetaDollarsPerDay: 0, netVegaDollarsPer1VolPt: 0, netVannaDollarsPer1VolPt: 0,
          netCharmDollarsPerDay: 0, positions: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (url.includes('/api/v1/exec/preview')) {
        captured.previewBody = typeof init?.body === 'string' ? init.body : null;
        return Promise.resolve(new Response(JSON.stringify({
          env: 'PAPER', venue: 'LOCAL_SIM', action: 'OPEN', strategyId: 'st-preview-1',
          resolvedLegs: [], qty: 1, priceType: 'CREDIT', limitPriceAbs: '1.20',
          maxLoss: '380.00', maxProfit: '120.00', unlimitedProfit: false, breakevens: ['578.80'],
          buyingPowerAfter: '9620.00', riskPctOfEquity: 3.8, warnings: [], errors: [],
          isValid: true, previewToken: 'tok-1', expiresAtUtcMs: Date.now() + 60_000,
          signedAlpacaLimit: '1.20',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    }));

    const execStoreMod = await import(/* @vite-ignore */ EXEC_STORE_SPEC) as {
      refreshAlpacaExec: () => Promise<void>;
      setExecDraft: (patch: Record<string, unknown>) => void;
      previewExecDraft: () => Promise<void>;
    };
    await execStoreMod.refreshAlpacaExec();
    execStoreMod.setExecDraft({
      underlying: 'SPY',
      expiration: '2026-12-23',
      strategyType: 'BULL_PUT_CREDIT',
      legs: [
        { symbol: 'SPY261223P00575000', side: 'buy', ratioQty: 1 },
        { symbol: 'SPY261223P00580000', side: 'sell', ratioQty: 1 },
      ],
      qty: 1,
      priceType: 'CREDIT',
      limitPriceAbs: '1.20',
      ocoPreset: { tpLimitAbs: '0.60', slTriggerAbs: '2.40', label: 'TP 50%' },
    });
    await execStoreMod.previewExecDraft();
    expect(captured.previewBody).not.toBeNull();
    if (captured.previewBody === null) throw new Error('Expected captured /api/v1/exec/preview body');
    const parsedPreviewPayload = JSON.parse(captured.previewBody) as Record<string, unknown>;
    expect(Object.hasOwn(parsedPreviewPayload, 'ocoPreset')).toBe(false);
    expect(parsedPreviewPayload['underlying']).toBe('SPY');
  });
});
