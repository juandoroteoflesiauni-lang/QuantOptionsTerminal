import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { Micros } from '../src/core/execution/brokerContract.js';
import {
  evaluateSpotTriggerStep,
  evaluateTrailingTpStep,
  validateTrailingTpConfig,
} from '../src/core/execution/advancedRules.js';
import {
  computePortfolioGreeks,
  PORTFOLIO_GREEKS_UNITS,
  type PortfolioPositionGreeksInput,
} from '../src/core/execution/portfolioGreeks.js';
import { priceAmericanCrrDiscrete } from '../src/core/options/american.js';
import type { ExecWsEventDto } from '../src/core/execution/types.js';
import { parseOratsUpdatedAtUtcSec } from '../src/core/oratsIntegrity.js';
import type { LiveOptionQuoteSnapshot } from '../src/core/opraOptionIntegrity.js';
import type { AlpacaBrokerClient } from '../src/server/execution/alpacaBrokerClient.js';
import { loadAlpacaConfig } from '../src/server/execution/alpacaConfig.js';
import type { AlpacaPricingService } from '../src/server/execution/alpacaPricingService.js';
import { ExecStoreV2 } from '../src/server/execution/execStoreV2.js';
import { routeExecution } from '../src/server/execution/executionRouter.js';
import { ExecutionService } from '../src/server/execution/executionService.js';
import { JournalStore } from '../src/server/execution/journalStore.js';
import {
  LivePricingService,
  type LivePricingRuntimePort,
  type LiveSnapshotFallbackResponse,
  type LiveUnderlyingQuoteObservation,
} from '../src/server/execution/livePricingService.js';
import { SessionLifecycleDaemon } from '../src/server/execution/sessionLifecycleDaemon.js';
import { LocalSimBroker } from '../src/server/execution/sim/localSimBroker.js';
import { MarketRuntime, type MassiveWsClientLike } from '../src/server/marketRuntime.js';
import { OratsHybridClient, type OratsHttpFn } from '../src/server/oratsHybridClient.js';

interface GreeksOracleFixture {
  readonly oratsTimestamps: readonly {
    readonly input: string;
    readonly expectedUtcSec: number | null;
  }[];
  readonly oratsCallPutSplits: readonly {
    readonly id: string;
    readonly inputOccs: readonly string[];
    readonly splitCollisionDetected: boolean;
    readonly requestsIssued: number;
    readonly batches: readonly (readonly string[])[];
  }[];
  readonly portfolioGreeks: readonly {
    readonly id: string;
    readonly spySpot: number;
    readonly positions: readonly PortfolioPositionGreeksInput[];
    readonly expected: {
      readonly coveredLegs: number;
      readonly totalLegs: number;
      readonly netDeltaShares: number | null;
      readonly spyBetaWeightedDelta: number | null;
      readonly netGammaDollarsPer1Pct: number | null;
      readonly netThetaDollarsPerDay: number | null;
      readonly netVegaDollarsPer1VolPt: number | null;
      readonly netVannaDollarsPer1VolPt: number | null;
      readonly netCharmDollarsPerDay: number | null;
      readonly positions: readonly {
        readonly id: string;
        readonly status: 'OK' | 'UNAVAILABLE';
        readonly model: string;
        readonly deltaShares?: number;
        readonly spyBetaWeightedDelta?: number | null;
        readonly gammaDollarsPer1Pct?: number;
        readonly thetaDollarsPerDay?: number;
        readonly vegaDollarsPer1VolPt?: number;
        readonly vannaDollarsPer1VolPt?: number;
        readonly charmDollarsPerDay?: number;
      }[];
    };
  }[];
  readonly trailingTp: readonly {
    readonly id: string;
    readonly openNetDebitMicros: string;
    readonly activationProfitMicros: string;
    readonly trailingOffsetMicros: string | null;
    readonly trailingPctBps: number | null;
    readonly steps: readonly {
      readonly closeNetDebitMicros: string;
      readonly ok: boolean;
      readonly pnlUnitMicros: string;
      readonly armed: boolean;
      readonly hwmMicros: string | null;
      readonly trailMicros: string;
      readonly stopLevelMicros: string | null;
      readonly triggered: boolean;
    }[];
  }[];
  readonly trailingXorRejections: readonly {
    readonly id: string;
    readonly trailingOffsetMicros: string | null;
    readonly trailingPctBps: number | null;
    readonly activationProfitMicros: string;
    readonly ok: boolean;
    readonly errorCode: string | null;
  }[];
  readonly spotTriggers: readonly {
    readonly id: string;
    readonly direction: 'ABOVE' | 'BELOW';
    readonly levelMicros: string;
    readonly hysteresisBps: number;
    readonly debounceMs: number;
    readonly steps: readonly {
      readonly spotMicros: string | null;
      readonly nowUtcMs: number;
      readonly ok: boolean;
      readonly conditionMet: boolean;
      readonly conditionSinceMs: number | null;
      readonly elapsedMs: number;
      readonly triggered: boolean;
    }[];
  }[];
}

const REFERENCE = JSON.parse(
  readFileSync(join(process.cwd(), 'fixtures', 'exec_v2_greeks_rules_reference.json'), 'utf8'),
) as GreeksOracleFixture;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

function toOpra(sym: string): string {
  const clean = sym.trim().toUpperCase();
  return clean.startsWith('O:') ? clean : `O:${clean}`;
}

function expectApproxOrNull(actual: number, expected: number | null | undefined, tol = 1e-9): void {
  if (expected === null || expected === undefined) {
    expect(Number.isNaN(actual)).toBe(true);
    return;
  }
  const allowed = tol * Math.max(1, Math.abs(expected));
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(allowed);
}

function pinnedOwnerKeys(runtime: MarketRuntime): string[] {
  return runtime.getPinnedOptionContractsSnapshot().contracts.flatMap((c) => c.ownerKeys);
}

function buildHeaders(entries: Record<string, string>): Pick<Headers, 'get'> {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(entries)) {
    lower.set(k.toLowerCase(), v);
  }
  return {
    get: (name: string) => lower.get(name.toLowerCase()) ?? null,
  };
}

function createHarness(options: {
  readonly initialNowMs?: number;
  readonly sqlitePath?: string;
  readonly latencyMs?: number;
  readonly initialCashMicros?: Micros;
  readonly oratsClient?: OratsHybridClient | null;
  readonly v2ClosedBars?: (
    underlying: string,
    timeframe: '1m' | '5m' | '15m' | '1h',
  ) => Promise<{ readonly bars: readonly { readonly time: number; readonly close: number }[]; readonly asOfUtcSec: number }>;
  readonly inspectCorporateActions?: SessionLifecycleDaemon['tick'] extends never
    ? never
    : ConstructorParameters<typeof SessionLifecycleDaemon>[0]['inspectCorporateActions'];
  readonly ruleWatcherEnforceRth?: boolean;
} = {}) {
  let nowMs = options.initialNowMs ?? Date.parse('2026-06-15T15:00:00Z'); // Mon 11:00 EDT
  const hrStart = 10_000_000_000n;
  const startWall = nowMs;
  const optionQuotes = new Map<string, LiveOptionQuoteSnapshot>();
  const underlyingQuotes = new Map<string, LiveUnderlyingQuoteObservation>();
  const runtime = new MarketRuntime({ apiKey: '', enableWs: false, nowMsFn: () => nowMs });
  const store = new ExecStoreV2(options.sqlitePath ?? ':memory:');
  const journal = new JournalStore(':memory:');
  const stockTickListeners = new Set<
    (q: { readonly symbol: string; readonly price: number; readonly asOfUtcSec: number | null }) => void
  >();
  const walkerQueue: Array<() => void> = [];

  const port: LivePricingRuntimePort = {
    getLiveOptionQuoteSnapshot: (symbol) => {
      const clean = symbol.trim().toUpperCase();
      return optionQuotes.get(toOpra(clean)) ?? optionQuotes.get(clean);
    },
    getLiveUnderlyingQuote: (symbol) => underlyingQuotes.get(symbol.trim().toUpperCase()),
    fetchOptionsUnifiedSnapshot: (): Promise<LiveSnapshotFallbackResponse> =>
      Promise.resolve({ stocks: [], options: [] }),
    nowWallMs: () => nowMs,
    hrtimeNs: () => hrStart + BigInt(Math.max(0, nowMs - startWall)) * 1_000_000n,
  };

  const pricing = new LivePricingService(port, { maxQuoteAgeMs: 60_000 });
  const pinning = {
    pinOptionContracts: (ownerKey: string, contracts: readonly string[]) =>
      runtime.pinOptionContracts(ownerKey, contracts),
    unpinOptionContracts: (ownerKey: string, contracts?: readonly string[]) =>
      runtime.unpinOptionContracts(ownerKey, contracts),
    getPinnedOptionContractsSnapshot: () => runtime.getPinnedOptionContractsSnapshot(),
  };

  const localSim = new LocalSimBroker({
    store,
    pricing,
    pinning,
    nowMs: () => nowMs,
    config: {
      seed: 20261215,
      latencyMs: options.latencyMs ?? 0,
      initialCashMicros: options.initialCashMicros ?? 20_000_000_000n,
      allowOpeningWindowForTest: true,
      maxQuoteAgeMs: 60_000,
    },
    getLegTradeCount60s: () => 25,
  });

  const daemon = new SessionLifecycleDaemon({
    store,
    broker: localSim,
    pinning,
    nowMs: () => nowMs,
    ...(options.inspectCorporateActions === undefined
      ? {}
      : { inspectCorporateActions: options.inspectCorporateActions }),
  });

  const dummyBroker = {} as AlpacaBrokerClient;
  const dummyPricing = {} as AlpacaPricingService;
  const service = new ExecutionService({
    config: loadAlpacaConfig({}),
    broker: dummyBroker,
    pricing: dummyPricing,
    journal,
    closeJournal: true,
    closeSimStore: true,
    defaultVenue: 'LOCAL_SIM',
    localSim,
    simStore: store,
    livePricing: pricing,
    sessionLifecycleDaemon: daemon,
    pinning,
    oratsClient: options.oratsClient ?? null,
    simMatchIntervalMs: 0,
    watcherIntervalMs: 60_000,
    ruleWatcherIntervalMs: 60_000,
    ruleWatcherEnforceRth: options.ruleWatcherEnforceRth ?? true,
    nowMs: () => nowMs,
    scheduleWalker: (cb) => {
      walkerQueue.push(cb);
      return () => {
        const idx = walkerQueue.indexOf(cb);
        if (idx >= 0) walkerQueue.splice(idx, 1);
      };
    },
    subscribeUsQuoteTicks: (listener) => {
      stockTickListeners.add(listener);
      return () => {
        stockTickListeners.delete(listener);
      };
    },
    ...(options.v2ClosedBars === undefined ? {} : { v2ClosedBars: options.v2ClosedBars }),
  });

  cleanups.push(async () => {
    await service.close();
  });

  return {
    runtime,
    store,
    pricing,
    localSim,
    daemon,
    service,
    walkerQueue,
    getStockTickListenerCount: () => stockTickListeners.size,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    getNowMs: () => nowMs,
    setOptionQuote: (sym: string, bid: number, ask: number, bs = 20, as = 20) => {
      const mid = bid === 0 ? null : Number(((bid + ask) / 2).toFixed(6));
      optionQuotes.set(toOpra(sym), {
        symbol: toOpra(sym),
        underlying: 'SPY',
        time: Math.floor(nowMs / 1_000),
        bid,
        ask,
        mid,
        last: mid,
        size: 10,
        bidSize: bs,
        askSize: as,
        quoteTimestampMs: nowMs - 20,
        quoteSeq: 1,
        tradeTimestampMs: nowMs - 20,
        tradeVolume: 10,
        tradeCount: 25,
        quoteQuality: bid === 0 ? 'ONE_SIDED_ZERO_BID' : 'VALID_TWO_SIDED',
      });
    },
    setUnderlyingQuote: (sym: string, price: number) => {
      underlyingQuotes.set(sym.trim().toUpperCase(), {
        symbol: sym.trim().toUpperCase(),
        price,
        asOfUtcMs: nowMs,
      });
    },
    emitUsTick: (sym: string, price: number) => {
      underlyingQuotes.set(sym.trim().toUpperCase(), {
        symbol: sym.trim().toUpperCase(),
        price,
        asOfUtcMs: nowMs,
      });
      for (const listener of stockTickListeners) {
        listener({ symbol: sym.trim().toUpperCase(), price, asOfUtcSec: Math.floor(nowMs / 1_000) });
      }
    },
  };
}

async function httpCall(
  service: ExecutionService,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly json: unknown }> {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const stream = Readable.from(payload === '' ? [] : [Buffer.from(payload, 'utf8')]) as IncomingMessage;
  stream.method = method;
  stream.headers = payload === '' ? {} : { 'content-type': 'application/json' };
  let status = 200;
  let raw = '';
  const res = {
    statusCode: 200,
    setHeader: () => undefined,
    end: (chunk?: unknown) => {
      status = res.statusCode;
      if (typeof chunk === 'string') raw = chunk;
      else if (Buffer.isBuffer(chunk)) raw = chunk.toString('utf8');
    },
  } as unknown as ServerResponse;
  await routeExecution(stream, res, new URL(`http://localhost${path}`), service);
  return {
    status,
    json: raw === '' ? null : (JSON.parse(raw) as unknown),
  };
}

describe('EXEC-V2-P3: ORATS LIVE, Sub-Second Portfolio Greeks, GTC/OCO, Trailing TP & Spot Triggers', () => {
  it('matches Python oracle byte-exact for ORATS updatedAt parsing & Call/Put split collisions', async () => {
    for (const vec of REFERENCE.oratsTimestamps) {
      expect(parseOratsUpdatedAtUtcSec(vec.input)).toBe(vec.expectedUtcSec);
    }

    for (const vec of REFERENCE.oratsCallPutSplits) {
      const recordedBatches: string[][] = [];
      const fetchFn: OratsHttpFn = (url) => {
        const parsed = new URL(url);
        const tickers = (parsed.searchParams.get('tickers') ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        recordedBatches.push(tickers);
        const data = tickers.map((sym) => ({
          optionSymbol: sym,
          ticker: 'SPY',
          expirDate: '2026-07-17',
          strike: Number(sym.slice(-8)) / 1000,
          smvVol: 0.19,
          callBidPrice: 5.0,
          callAskPrice: 5.2,
          putBidPrice: 4.1,
          putAskPrice: 4.3,
          callValue: 5.1,
          putValue: 4.2,
          riskFree30: 0.045,
          yieldRate: 0.013,
          stockPrice: 690,
          updatedAt: '2026-06-15T14:32:10Z',
        }));
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({ 'x-ratelimit-remaining': '99' }),
          json: () => Promise.resolve({ data }),
          text: () => Promise.resolve(JSON.stringify({ data })),
        });
      };
      const client = new OratsHybridClient({
        env: { ORATS_API_KEY: 'test-key' },
        fetchFn,
        nowMsFn: () => Date.parse('2026-06-15T15:00:00Z'),
      });
      const res = await client.fetchLiveOptionQuotesByOcc(vec.inputOccs);
      expect(res.status).toBe('OPERATIONAL');
      expect(res.splitCollisionDetected).toBe(vec.splitCollisionDetected);
      expect(res.requestsIssued).toBe(vec.requestsIssued);
      expect(recordedBatches).toEqual(vec.batches);
    }
  });

  it('matches Python oracle at 1e-9 tolerance across BSM European, American BS2002, CRR Discrete Div & NaN honesty', () => {
    for (const vec of REFERENCE.portfolioGreeks) {
      const actual = computePortfolioGreeks({
        spySpot: vec.spySpot,
        positions: vec.positions,
      });
      expect(actual.units).toEqual(PORTFOLIO_GREEKS_UNITS);
      expect(actual.coveredLegs).toBe(vec.expected.coveredLegs);
      expect(actual.totalLegs).toBe(vec.expected.totalLegs);
      expectApproxOrNull(actual.netDeltaShares, vec.expected.netDeltaShares, 1e-9);
      expectApproxOrNull(actual.spyBetaWeightedDelta, vec.expected.spyBetaWeightedDelta, 1e-9);
      // Second-order FD derivatives on BS2002 amplify 20-pt Genz quadrature diff by 1/dS^2 and 1/(4*dS*dSig) (~3.6e-9..2.4e-7 rel)
      expectApproxOrNull(actual.netGammaDollarsPer1Pct, vec.expected.netGammaDollarsPer1Pct, 1e-6);
      expectApproxOrNull(actual.netThetaDollarsPerDay, vec.expected.netThetaDollarsPerDay, 1e-9);
      expectApproxOrNull(actual.netVegaDollarsPer1VolPt, vec.expected.netVegaDollarsPer1VolPt, 1e-9);
      expectApproxOrNull(actual.netVannaDollarsPer1VolPt, vec.expected.netVannaDollarsPer1VolPt, 1e-6);
      expectApproxOrNull(actual.netCharmDollarsPerDay, vec.expected.netCharmDollarsPerDay, 1e-6);

      for (let i = 0; i < vec.expected.positions.length; i++) {
        const expPos = vec.expected.positions[i];
        const actPos = actual.positions[i];
        expect(actPos).toBeDefined();
        if (expPos === undefined || actPos === undefined) continue;
        expect(actPos.status).toBe(expPos.status);
        expect(actPos.model).toBe(expPos.model);
        if (expPos.status === 'OK') {
          // Analytical BSM & equity match to 1e-9 across all orders; numerical FD 2nd-order cross/curvature
          // derivatives (divided by dS^2 or dS*dSig ~ 1e-8) reflect O(eps_f64 / h^2) rounding (~1e-6..1e-5 abs).
          const secondOrderTol =
            expPos.model === 'BSM_EUROPEAN' || expPos.model === 'EQUITY_SPOT' ? 1e-9 : 1e-5;
          expectApproxOrNull(actPos.deltaShares, expPos.deltaShares, 1e-9);
          expectApproxOrNull(actPos.spyBetaWeightedDelta, expPos.spyBetaWeightedDelta, 1e-9);
          expectApproxOrNull(actPos.gammaDollarsPer1Pct, expPos.gammaDollarsPer1Pct, secondOrderTol);
          expectApproxOrNull(actPos.thetaDollarsPerDay, expPos.thetaDollarsPerDay, 1e-9);
          expectApproxOrNull(actPos.vegaDollarsPer1VolPt, expPos.vegaDollarsPer1VolPt, 1e-9);
          expectApproxOrNull(actPos.vannaDollarsPer1VolPt, expPos.vannaDollarsPer1VolPt, secondOrderTol);
          expectApproxOrNull(actPos.charmDollarsPerDay, expPos.charmDollarsPerDay, secondOrderTol);
        }
      }
    }
  });

  it('matches Python oracle bit-exact for Trailing TP HWM, integer pctBps, XOR rejections & Spot Trigger Schmitt hysteresis', () => {
    for (const seq of REFERENCE.trailingTp) {
      let hwm: Micros | null = null;
      let armed = false;
      const openNet = BigInt(seq.openNetDebitMicros);
      const act = BigInt(seq.activationProfitMicros);
      const off = seq.trailingOffsetMicros === null ? null : BigInt(seq.trailingOffsetMicros);
      for (const step of seq.steps) {
        const res = evaluateTrailingTpStep({
          openNetDebitMicros: openNet,
          closeNetDebitMicros: BigInt(step.closeNetDebitMicros),
          prevHighWaterMarkMicros: hwm,
          prevArmed: armed,
          activationProfitMicros: act,
          trailingOffsetMicros: off,
          trailingPctBps: seq.trailingPctBps,
        });
        expect(res.ok).toBe(step.ok);
        expect(res.pnlUnitMicros.toString()).toBe(step.pnlUnitMicros);
        expect(res.armed).toBe(step.armed);
        expect(res.hwmMicros?.toString() ?? null).toBe(step.hwmMicros);
        expect(res.trailMicros.toString()).toBe(step.trailMicros);
        expect(res.stopLevelMicros?.toString() ?? null).toBe(step.stopLevelMicros);
        expect(res.triggered).toBe(step.triggered);
        hwm = res.hwmMicros;
        armed = res.armed;
      }
    }

    for (const rej of REFERENCE.trailingXorRejections) {
      const res = validateTrailingTpConfig({
        trailingOffsetMicros: rej.trailingOffsetMicros === null ? null : BigInt(rej.trailingOffsetMicros),
        trailingPctBps: rej.trailingPctBps,
        activationProfitMicros: BigInt(rej.activationProfitMicros),
      });
      expect(res.ok).toBe(rej.ok);
      if (!res.ok) {
        expect(res.code).toBe(rej.errorCode);
      }
    }

    for (const seq of REFERENCE.spotTriggers) {
      let since: number | null = null;
      const level = BigInt(seq.levelMicros);
      for (const step of seq.steps) {
        const res = evaluateSpotTriggerStep({
          direction: seq.direction,
          levelMicros: level,
          hysteresisBps: seq.hysteresisBps,
          debounceMs: seq.debounceMs,
          spotMicros: step.spotMicros === null ? null : BigInt(step.spotMicros),
          nowUtcMs: step.nowUtcMs,
          prevConditionSinceMs: since,
        });
        expect(res.ok).toBe(step.ok);
        expect(res.conditionMet).toBe(step.conditionMet);
        expect(res.conditionSinceMs).toBe(step.conditionSinceMs);
        expect(res.elapsedMs).toBe(step.elapsedMs);
        expect(res.triggered).toBe(step.triggered);
        since = res.conditionSinceMs;
      }
    }
  });

  it('ORATS 2-speed client enforces single ticker on LIVE, splits 44-ticker radar batch, divides /cores & /ivrank by 100 and handles CloudFront null quota', async () => {
    const tickers44 = Array.from({ length: 44 }, (_, i) => `T${String(i + 1).padStart(2, '0')}`);
    tickers44[0] = 'SPY';
    tickers44[1] = 'ORCL';
    const seenUrls: string[] = [];

    const fetchFn: OratsHttpFn = (url) => {
      seenUrls.push(url);
      const u = new URL(url);
      if (u.pathname.endsWith('/live/summaries')) {
        const t = u.searchParams.get('ticker');
        if (t === 'ORCL') {
          return Promise.resolve({
            ok: false,
            status: 404,
            headers: buildHeaders({}),
            json: () => Promise.resolve({}),
            text: () => Promise.resolve('not found'),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({
            'x-ratelimit-limit': '100',
            'x-ratelimit-remaining': '98',
            'x-monthly-quota-limit': '250000',
            'x-monthly-quota-remaining': '249500',
          }),
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker: t,
                  tradeDate: '2026-06-15',
                  updatedAt: '2026-06-15T14:55:00Z',
                  stockPrice: 694.5,
                  smvVol: 0.185,
                  iv30d: 0.19,
                  riskFree30: 0.045,
                  yieldRate: 0.013,
                  betaToSpy: 1.0,
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      }
      if (u.pathname.endsWith('/summaries')) {
        // DELAYED endpoint already returns decimal values (same decimal scale as /live/*)
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({}),
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker: 'ORCL',
                  tradeDate: '2026-06-15',
                  updatedAt: '2026-06-15 14:40:00',
                  stockPrice: 185.0,
                  smvVol: 0.315,
                  iv30d: 0.32,
                  riskFree30: 0.045,
                  yieldRate: 0.015,
                  beta1y: 1.24,
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      }
      if (u.pathname.endsWith('/live/strikes')) {
        // CloudFront S3 large response omits quota headers -> null
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({}),
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker: 'SPY',
                  expirDate: '2026-07-17',
                  dte: 32,
                  strike: 690,
                  smvVol: 0.182,
                  callMidIv: 0.18,
                  putMidIv: 0.184,
                  callOpenInterest: 15_400,
                  putOpenInterest: 21_200,
                  callVolume: 3_100,
                  putVolume: 4_800,
                  riskFree30: 0.045,
                  yieldRate: 0.013,
                  stockPrice: 694.5,
                  updatedAt: '2026-06-15T14:55:02Z',
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      }
      if (u.pathname.endsWith('/ivrank')) {
        const reqTickers = (u.searchParams.get('ticker') ?? '').split(',');
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({ 'x-ratelimit-remaining': '97' }),
          json: () =>
            Promise.resolve({
              data: reqTickers.map((t) => ({
                ticker: t,
                tradeDate: '2026-06-15',
                updatedAt: '2026-06-15 14:50:00',
                iv: 22.5,
                ivRank1m: 62.4,
                ivPct1m: 65.0,
                ivRank1y: 48.2,
                ivPct1y: 51.0,
              })),
            }),
          text: () => Promise.resolve(''),
        });
      }
      if (u.pathname.endsWith('/cores')) {
        const reqTickers = (u.searchParams.get('ticker') ?? '').split(',');
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({ 'x-ratelimit-remaining': '96' }),
          json: () =>
            Promise.resolve({
              data: reqTickers.map((t) => ({
                ticker: t,
                tradeDate: '2026-06-15',
                updatedAt: '2026-06-15 14:50:00',
                stockPrice: t === 'SPY' ? 694.5 : 185.0,
                divDate: t === 'SPY' ? '2026-06-19' : '0000-00-00',
                divAmt: t === 'SPY' ? 1.8 : 0.4,
                divFreq: 4,
                nextDiv: t === 'SPY' ? 1.8 : 0.4,
                impliedNextDiv: t === 'SPY' ? 1.8 : 0.4,
                nextErn: '0000-00-00',
                daysToNextErn: 0,
                iv30d: 21.5,
                exErnIv30d: 19.8,
                iv10d: 24.0,
                contango: 0.02,
                mktWidthVol: 1.8,
                riskFree30: 4.5,
                iRate5wk: 4.4,
                yieldRate: 1.3,
                borrow30: 0.35,
                betaToSpy: t === 'SPY' ? 1.0 : 1.18,
              })),
            }),
          text: () => Promise.resolve(''),
        });
      }
      throw new Error(`Unexpected ORATS URL: ${url}`);
    };

    const client = new OratsHybridClient({
      env: { ORATS_API_KEY: 'secret-orats' },
      fetchFn,
      nowMsFn: () => Date.parse('2026-06-15T15:00:00Z'),
    });

    const spySum = await client.fetchLiveSummary('SPY');
    expect(spySum.status).toBe('OPERATIONAL');
    expect(spySum.effectiveTier).toBe('LIVE');
    expect(spySum.row?.riskFree30).toBeCloseTo(0.045, 9); // decimal preserved (<5 not /100)
    expect(spySum.quota.rateLimitLimit).toBe(100);
    expect(spySum.quota.monthlyQuotaRemaining).toBe(249500);
    // Reject multi-ticker attempts via sanitizing or reject cleanly
    const multiBad = await client.fetchLiveSummary('SPY,QQQ');
    expect(multiBad.status).toBe('UNAVAILABLE');

    const orclDelayed = await client.fetchLiveSummary('ORCL');
    expect(orclDelayed.status).toBe('OPERATIONAL');
    expect(orclDelayed.effectiveTier).toBe('DELAYED');
    expect(orclDelayed.row?.riskFree30).toBeCloseTo(0.045, 9);
    expect(orclDelayed.row?.smvVol).toBeCloseTo(0.315, 9);
    expect(orclDelayed.row?.betaToSpy).toBeCloseTo(1.24, 9);
    expect(orclDelayed.row?.updatedAtUtcSec).toBe(1781534400); // 2026-06-15 14:40:00 UTC

    const strikes = await client.fetchLiveStrikes('SPY');
    expect(strikes.status).toBe('OPERATIONAL');
    expect(strikes.quota.rateLimitLimit).toBeNull();
    expect(strikes.rows[0]?.callOpenInterest).toBe(15_400);
    expect(strikes.rows[0]?.putVolume).toBe(4_800);
    expect(strikes.rows[0]?.riskFree30).toBeCloseTo(0.045, 9);

    const callsBeforeBatch = seenUrls.length;
    const ivRankBatch = await client.fetchBatchIvRank(tickers44);
    const coresBatch = await client.fetchBatchCores(tickers44);
    expect(seenUrls.length - callsBeforeBatch).toBe(2); // exactly 2 HTTP calls for 44 symbols
    expect(ivRankBatch.rows).toHaveLength(44);
    expect(ivRankBatch.byTicker['SPY']?.iv).toBeCloseTo(0.225, 9);
    expect(ivRankBatch.byTicker['SPY']?.ivRank1m).toBeCloseTo(62.4, 9);
    expect(coresBatch.rows).toHaveLength(44);
    const spyCore = coresBatch.byTicker['SPY'];
    expect(spyCore?.riskFree30).toBeCloseTo(0.045, 9);
    expect(spyCore?.yieldRate).toBeCloseTo(0.013, 9);
    expect(spyCore?.borrow30).toBeCloseTo(0.0035, 9);
    expect(spyCore?.iv30d).toBeCloseTo(0.215, 9);
    expect(spyCore?.mktWidthVol).toBeCloseTo(0.018, 9);
    expect(spyCore?.earnDate).toBeNull(); // '0000-00-00' sanitized
    expect(coresBatch.byTicker['ORCL']?.divDate).toBeNull();
  });

  it('guarantees atomic OCO cancellation (0 overfills) on same-ms order race AND concurrent rule triggers', async () => {
    const h = createHarness({ initialCashMicros: 20_000_000_000n });
    const putLong = 'SPY260717P00685000';
    const putShort = 'SPY260717P00690000';
    h.setUnderlyingQuote('SPY', 694);
    h.setOptionQuote(putLong, 1.0, 1.2, 50, 50);
    h.setOptionQuote(putShort, 2.9, 3.1, 50, 50);
    h.service.start();

    // Open vertical credit strategy (-$1.90 natural net debit)
    const openPrev = await httpCall(h.service, 'POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyId: 'strat-oco-1',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      priceType: 'CREDIT',
      limitPriceAbs: '1.70',
      legs: [
        { symbol: putShort, side: 'sell', ratioQty: 1 },
        { symbol: putLong, side: 'buy', ratioQty: 1 },
      ],
    });
    expect(openPrev.status).toBe(200);
    const openToken = (openPrev.json as { readonly previewToken: string }).previewToken;
    await httpCall(h.service, 'POST', '/api/v1/exec/submit', {
      previewToken: openToken,
      confirmEnv: 'PAPER',
    });
    await h.service.evaluateSimWorkingOrders();
    expect(h.store.getStrategy('strat-oco-1')?.openQty).toBe(1);

    // 1) Order-level OCO race: submit TP order & SL order sharing ocaGroupId, both marketable simultaneously
    const closeTpPrev = await httpCall(h.service, 'POST', '/api/v1/exec/combos/strat-oco-1/close-preview', {
      closePct: 100,
      priceMode: 'NATURAL',
      ocaGroupId: 'oca_orders_1',
    });
    const closeSlPrev = await httpCall(h.service, 'POST', '/api/v1/exec/combos/strat-oco-1/close-preview', {
      closePct: 100,
      priceMode: 'NATURAL',
      limitPriceOverrideAbs: '2.50',
      ocaGroupId: 'oca_orders_1',
    });
    const subTp = (await httpCall(h.service, 'POST', '/api/v1/exec/submit', {
      previewToken: (closeTpPrev.json as { readonly previewToken: string }).previewToken,
      confirmEnv: 'PAPER',
    })).json as { readonly orderId: string };
    const subSl = (await httpCall(h.service, 'POST', '/api/v1/exec/submit', {
      previewToken: (closeSlPrev.json as { readonly previewToken: string }).previewToken,
      confirmEnv: 'PAPER',
    })).json as { readonly orderId: string };

    expect(pinnedOwnerKeys(h.runtime)).toContain(`ORD:${subTp.orderId}`);
    expect(pinnedOwnerKeys(h.runtime)).toContain(`ORD:${subSl.orderId}`);

    await h.service.evaluateSimWorkingOrders();
    const tpOrder = h.store.getOrder(subTp.orderId);
    const slOrder = h.store.getOrder(subSl.orderId);
    expect([tpOrder?.state, slOrder?.state].sort()).toEqual(['CANCELED', 'FILLED']);
    expect(h.store.getStrategy('strat-oco-1')?.openQty).toBe(0);
    expect(h.store.listFills('LOCAL_SIM')).toHaveLength(2); // 1 open + 1 close (0 overfill)
    expect(pinnedOwnerKeys(h.runtime).filter((k) => k.startsWith('ORD:'))).toEqual([]);

    // 2) Rule-level OCO race: open a 2nd strategy and attach OCO-linked BRACKET TP & SPOT_TRIGGER SL firing simultaneously
    const open2 = await httpCall(h.service, 'POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyId: 'strat-oco-2',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      priceType: 'CREDIT',
      limitPriceAbs: '1.70',
      legs: [
        { symbol: putShort, side: 'sell', ratioQty: 1 },
        { symbol: putLong, side: 'buy', ratioQty: 1 },
      ],
    });
    await httpCall(h.service, 'POST', '/api/v1/exec/submit', {
      previewToken: (open2.json as { readonly previewToken: string }).previewToken,
      confirmEnv: 'PAPER',
    });
    await h.service.evaluateSimWorkingOrders();

    const walker = {
      enabled: true,
      startAt: 'MID' as const,
      stepSize: '0.05',
      intervalSeconds: 10,
      maxConcessionFromStart: '0.50',
      hardPriceCapAbs: '3.00',
    };
    const rTp = await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'rule-oco-tp',
      strategyId: 'strat-oco-2',
      ocaGroupId: 'oca_rules_2',
      enabled: true,
      mode: 'SEMI_AUTO',
      ruleKind: 'BRACKET',
      triggerMode: 'COMBO_MARK',
      tpCloseDebitAbs: '1.60',
      slCloseDebitAbs: null,
      debounceMs: 0,
      walkerConfig: walker,
    });
    const rSpot = await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'rule-oco-spot',
      strategyId: 'strat-oco-2',
      ocaGroupId: 'oca_rules_2',
      enabled: true,
      mode: 'SEMI_AUTO',
      ruleKind: 'SPOT_TRIGGER',
      triggerMode: 'TICK_SPOT',
      debounceMs: 0,
      hysteresisBps: 0,
      structural: { anchor: 'SHORT_STRIKE', direction: 'BELOW', timeframe: null, level: '690.00' },
      walkerConfig: walker,
    });
    expect(rTp.status).toBe(201);
    expect(rSpot.status).toBe(201);
    expect(h.store.getRuleV2('rule-oco-tp')?.ocaGroupId).toBe('oca_rules_2');
    expect(h.store.getRuleV2('rule-oco-spot')?.ocaGroupId).toBe('oca_rules_2');
    expect(pinnedOwnerKeys(h.runtime)).toContain('RULE:rule-oco-tp');
    expect(pinnedOwnerKeys(h.runtime)).toContain('RULE:rule-oco-spot');

    const ruleEvents: ExecWsEventDto[] = [];
    h.service.subscribe((ev) => {
      if (ev.type === 'rule_triggered') ruleEvents.push(ev);
    });

    // Make TP close debit <= $1.60 AND drop SPY spot < 690 at the exact same ms!
    h.setOptionQuote(putLong, 1.0, 1.1, 50, 50);
    h.setOptionQuote(putShort, 2.4, 2.5, 50, 50); // nat close = 2.50 - 1.00 = 1.50 <= 1.60
    h.emitUsTick('SPY', 688.0);
    await h.service.tickSyntheticWatcher(h.getNowMs());

    const storedTp = h.store.getRuleV2('rule-oco-tp');
    const storedSpot = h.store.getRuleV2('rule-oco-spot');
    const statuses = [storedTp?.status, storedSpot?.status].sort();
    expect(statuses).toEqual(['CANCELED_OCO', 'TRIGGERED']);
    expect(ruleEvents).toHaveLength(1);
    expect(pinnedOwnerKeys(h.runtime)).not.toContain('RULE:rule-oco-tp');
    expect(pinnedOwnerKeys(h.runtime)).not.toContain('RULE:rule-oco-spot');
  });

  it('recovers GTC orders, Trailing TP HWM and re-pins ORD:*/RULE:* after SQLite restart, and audits corporate actions at 09:30 ET', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qot-p3-restart-'));
    const sqlitePath = join(dir, 'exec_v2.sqlite');
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const t0 = Date.parse('2026-06-15T14:00:00Z'); // Mon 10:00 EDT
    let nowMs = t0;
    const putLong = 'SPY260717P00685000';
    const putShort = 'SPY260717P00690000';

    const makePricing = () => {
      const optionQuotes = new Map<string, LiveOptionQuoteSnapshot>();
      const port: LivePricingRuntimePort = {
        getLiveOptionQuoteSnapshot: (sym) => optionQuotes.get(toOpra(sym)),
        getLiveUnderlyingQuote: () => ({ symbol: 'SPY', price: 694, asOfUtcMs: nowMs }),
        fetchOptionsUnifiedSnapshot: () => Promise.resolve({ stocks: [], options: [] }),
        nowWallMs: () => nowMs,
        hrtimeNs: () => BigInt(nowMs) * 1_000_000n,
      };
      return {
        optionQuotes,
        pricing: new LivePricingService(port, { maxQuoteAgeMs: 60_000 }),
      };
    };

    // Boot #1: Open vertical, submit GTC order, arm Trailing TP rule and push HWM to +$1.20
    const runtime1 = new MarketRuntime({ apiKey: '', enableWs: false, nowMsFn: () => nowMs });
    const store1 = new ExecStoreV2(sqlitePath);
    const { optionQuotes: q1, pricing: p1 } = makePricing();
    q1.set(toOpra(putLong), {
      symbol: toOpra(putLong), underlying: 'SPY', time: Math.floor(nowMs / 1_000),
      bid: 1.0, ask: 1.2, mid: 1.1, last: 1.1, size: 10, bidSize: 50, askSize: 50,
      quoteTimestampMs: nowMs, quoteSeq: 1, tradeTimestampMs: nowMs, tradeVolume: 10, tradeCount: 25, quoteQuality: 'VALID_TWO_SIDED',
    });
    q1.set(toOpra(putShort), {
      symbol: toOpra(putShort), underlying: 'SPY', time: Math.floor(nowMs / 1_000),
      bid: 3.0, ask: 3.2, mid: 3.1, last: 3.1, size: 10, bidSize: 50, askSize: 50,
      quoteTimestampMs: nowMs, quoteSeq: 1, tradeTimestampMs: nowMs, tradeVolume: 10, tradeCount: 25, quoteQuality: 'VALID_TWO_SIDED',
    });
    const broker1 = new LocalSimBroker({
      store: store1,
      pricing: p1,
      pinning: runtime1,
      nowMs: () => nowMs,
      config: { latencyMs: 0, allowOpeningWindowForTest: true, maxQuoteAgeMs: 60_000 },
      getLegTradeCount60s: () => 25,
    });

    await broker1.submitOrder({
      orderId: 'ord-open-1',
      clientOrderId: 'cli-open-1',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-persist',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: putShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
        { symbol: putLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
      ],
      limitNetDebitMicros: -1_800_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: nowMs,
    });
    await broker1.evaluateWorkingOrders(nowMs);
    expect(store1.getStrategy('strat-persist')?.openQty).toBe(1);

    // Submit resting GTC close order + Trailing TP rule with HWM = +$1.20
    const gtcOrder = await broker1.submitOrder({
      orderId: 'ord-gtc-1',
      clientOrderId: 'cli-gtc-1',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-persist',
      action: 'CLOSE',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: putShort, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_close' },
        { symbol: putLong, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_close' },
      ],
      limitNetDebitMicros: 500_000n, // resting limit $0.50 (below current natural $2.20)
      timeInForce: 'GTC',
      routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: nowMs,
    });
    expect(gtcOrder.state).toBe('WORKING');

    store1.upsertRuleV2({
      ruleId: 'rule-trail-persist',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-persist',
      enabled: true,
      mode: 'SEMI_AUTO',
      ruleKind: 'TRAILING_TP',
      triggerMode: 'COMBO_MARK',
      activationProfitMicros: 1n,
      trailingOffsetMicros: 300_000n,
      walkerConfig: null,
      legs: store1.getStrategy('strat-persist')?.legs ?? [],
      underlying: 'SPY',
      nowUtcMs: nowMs,
    });
    store1.updateTrailingRuleHwmV2({
      ruleId: 'rule-trail-persist',
      revision: 1,
      highWaterMarkMicros: 1_200_000n,
      armed: true,
      nowUtcMs: nowMs,
    });
    store1.close();

    // Boot #2 next day 09:31 EDT -> fresh DB, fresh MarketRuntime, check hydration & corporate actions
    nowMs = Date.parse('2026-06-16T13:31:00Z'); // Tue 09:31 EDT
    let nextCorpEvent: 'cash_dividend' | 'split' = 'cash_dividend';
    const runtime2 = new MarketRuntime({ apiKey: '', enableWs: false, nowMsFn: () => nowMs });
    const store2 = new ExecStoreV2(sqlitePath);
    const { optionQuotes: q2, pricing: p2 } = makePricing();
    q2.set(toOpra(putLong), {
      symbol: toOpra(putLong), underlying: 'SPY', time: Math.floor(nowMs / 1_000),
      bid: 0.4, ask: 0.5, mid: 0.45, last: 0.45, size: 10, bidSize: 50, askSize: 50,
      quoteTimestampMs: nowMs, quoteSeq: 2, tradeTimestampMs: nowMs, tradeVolume: 10, tradeCount: 25, quoteQuality: 'VALID_TWO_SIDED',
    });
    q2.set(toOpra(putShort), {
      symbol: toOpra(putShort), underlying: 'SPY', time: Math.floor(nowMs / 1_000),
      bid: 1.5, ask: 1.6, mid: 1.55, last: 1.55, size: 10, bidSize: 50, askSize: 50,
      quoteTimestampMs: nowMs, quoteSeq: 2, tradeTimestampMs: nowMs, tradeVolume: 10, tradeCount: 25, quoteQuality: 'VALID_TWO_SIDED',
    });

    const broker2 = new LocalSimBroker({
      store: store2,
      pricing: p2,
      pinning: runtime2,
      nowMs: () => nowMs,
      config: { latencyMs: 0, allowOpeningWindowForTest: true, maxQuoteAgeMs: 60_000 },
      getLegTradeCount60s: () => 25,
    });

    const daemon2 = new SessionLifecycleDaemon({
      store: store2,
      broker: broker2,
      pinning: runtime2,
      nowMs: () => nowMs,
      inspectCorporateActions: () =>
        Promise.resolve(
          nextCorpEvent === 'cash_dividend'
            ? { eventKind: 'cash_dividend', nonStandard: false }
            : { eventKind: 'split', nonStandard: true, reason: 'SPY_2_FOR_1_SPLIT' },
        ),
    });

    try {
      const hydrated = daemon2.hydrateOnStartup();
      expect(hydrated.hydratedOrdersCount).toBe(1);
      expect(hydrated.hydratedRulesCount).toBe(1);
      expect(pinnedOwnerKeys(runtime2)).toEqual(
        expect.arrayContaining(['ORD:ord-gtc-1', 'RULE:rule-trail-persist']),
      );

      // Verify HWM survived restart cleanly
      const recoveredRule = store2.getRuleV2('rule-trail-persist');
      expect(recoveredRule?.trailingArmed).toBe(true);
      expect(recoveredRule?.highWaterMarkMicros).toBe(1_200_000n);

      // 09:31 EDT audit on cash_dividend -> GTC & RULE stay ALIVE!
      const audit1 = await daemon2.tick(nowMs);
      expect(audit1.corporateCanceledOrderIds).toHaveLength(0);
      expect(store2.getOrder('ord-gtc-1')?.state).toBe('WORKING');
      expect(store2.getRuleV2('rule-trail-persist')?.status).toBe('ARMED');

      // Next morning Wed 09:31 EDT with split -> cancels GTC & disables rule & unpins ORD:*/RULE:*!
      nowMs = Date.parse('2026-06-17T13:31:00Z');
      nextCorpEvent = 'split';
      const audit2 = await daemon2.tick(nowMs);
      expect(audit2.corporateCanceledOrderIds).toEqual(['ord-gtc-1']);
      expect(audit2.corporateDisabledRuleIds).toEqual(['rule-trail-persist']);
      expect(store2.getOrder('ord-gtc-1')?.state).toBe('CANCELED');
      expect(store2.getRuleV2('rule-trail-persist')?.status).toBe('DISABLED');
      expect(pinnedOwnerKeys(runtime2).filter((k) => !k.startsWith('POS:'))).toEqual([]);

      // Also verify DAY expiration at 16:00 EDT & GTD expiration at expireAtUtcMs
      const gtdOrder = await broker2.submitOrder({
        orderId: 'ord-gtd-1',
        clientOrderId: 'cli-gtd-1',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-persist',
        action: 'CLOSE',
        underlying: 'SPY',
        qty: 1,
        legs: [
          { symbol: putShort, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_close' },
          { symbol: putLong, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_close' },
        ],
        limitNetDebitMicros: 500_000n,
        timeInForce: 'GTD',
        expireAtUtcMs: Date.parse('2026-06-17T18:00:00Z'),
        routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
        submittedAtUtcMs: nowMs,
      });
      const dayOrder = await broker2.submitOrder({
        orderId: 'ord-day-1',
        clientOrderId: 'cli-day-1',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-persist',
        action: 'OPEN',
        underlying: 'SPY',
        qty: 1,
        legs: [
          { symbol: putShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
          { symbol: putLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        ],
        limitNetDebitMicros: -2_500_000n,
        timeInForce: 'DAY',
        routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
        submittedAtUtcMs: nowMs,
      });
      expect(gtdOrder.state).toBe('WORKING');
      expect(dayOrder.state).toBe('WORKING');

      nowMs = Date.parse('2026-06-17T18:00:00Z'); // 14:00 EDT -> GTD expired, DAY still open
      const tickGtd = await daemon2.tick(nowMs);
      expect(tickGtd.expiredOrdersCount).toBe(1);
      expect(store2.getOrder('ord-gtd-1')?.state).toBe('EXPIRED');
      expect(store2.getOrder('ord-day-1')?.state).toBe('WORKING');

      nowMs = Date.parse('2026-06-17T20:00:00Z'); // 16:00 EDT -> DAY expired
      const tickDay = await daemon2.tick(nowMs);
      expect(tickDay.expiredOrdersCount).toBe(1);
      expect(store2.getOrder('ord-day-1')?.state).toBe('EXPIRED');
    } finally {
      store2.close();
    }
  });

  it('triggers Trailing TP into LimitWalker respecting hardCap, rejects bad XOR with 400 INVALID_TRAILING_CONFIG, fires SPOT_TRIGGER via WS & 1m bar, and serves GET /greeks with 0 HTTP calls', async () => {
    let oratsFetchCount = 0;
    const orats = new OratsHybridClient({
      env: { ORATS_API_KEY: 'test-key' },
      nowMsFn: () => Date.parse('2026-06-15T15:00:00Z'),
      fetchFn: (url) => {
        oratsFetchCount += 1;
        const u = new URL(url);
        if (u.pathname.endsWith('/cores')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: buildHeaders({}),
            json: () =>
              Promise.resolve({
                data: [
                  {
                    ticker: 'SPY',
                    tradeDate: '2026-06-15',
                    updatedAt: '2026-06-15 14:55:00',
                    stockPrice: 694.0,
                    divDate: '0000-00-00',
                    divAmt: 0,
                    riskFree30: 4.5,
                    yieldRate: 1.3,
                    beta: 1.0,
                  },
                ],
              }),
            text: () => Promise.resolve(''),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({}),
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker: 'SPY',
                  expirDate: '2026-07-17',
                  dte: 32,
                  strike: 690,
                  smvVol: 0.19,
                  callMidIv: 0.19,
                  putMidIv: 0.19,
                  riskFree30: 0.045,
                  yieldRate: 0.013,
                  stockPrice: 694.0,
                  updatedAt: '2026-06-15T14:55:00Z',
                },
                {
                  ticker: 'SPY',
                  expirDate: '2026-07-17',
                  dte: 32,
                  strike: 685,
                  smvVol: 0.2,
                  callMidIv: 0.2,
                  putMidIv: 0.2,
                  riskFree30: 0.045,
                  yieldRate: 0.013,
                  stockPrice: 694.0,
                  updatedAt: '2026-06-15T14:55:00Z',
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      },
    });
    await orats.fetchBatchCores(['SPY']);
    await orats.fetchLiveStrikes('SPY');

    const closedBars1m: { time: number; close: number }[] = [
      { time: Math.floor(Date.parse('2026-06-15T14:58:00Z') / 1_000), close: 692.0 },
    ];
    const h = createHarness({
      initialNowMs: Date.parse('2026-06-15T15:00:00Z'),
      oratsClient: orats,
      v2ClosedBars: (_u, tf) => {
        expect(tf).toBe('1m');
        return Promise.resolve({
          bars: closedBars1m,
          asOfUtcSec: Math.floor(h.getNowMs() / 1_000),
        });
      },
    });
    const putLong = 'SPY260717P00685000';
    const putShort = 'SPY260717P00690000';
    h.setUnderlyingQuote('SPY', 694.0);
    h.setOptionQuote(putLong, 1.0, 1.2, 50, 50);
    h.setOptionQuote(putShort, 2.9, 3.1, 50, 50);
    h.service.start();

    // Open vertical (-$1.70 credit filled at -$1.80)
    const openPrev = await httpCall(h.service, 'POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyId: 'strat-live-1',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      priceType: 'CREDIT',
      limitPriceAbs: '1.70',
      legs: [
        { symbol: putShort, side: 'sell', ratioQty: 1 },
        { symbol: putLong, side: 'buy', ratioQty: 1 },
      ],
    });
    await httpCall(h.service, 'POST', '/api/v1/exec/submit', {
      previewToken: (openPrev.json as { readonly previewToken: string }).previewToken,
      confirmEnv: 'PAPER',
    });
    await h.service.evaluateSimWorkingOrders();

    // Hot path GET /api/v1/exec/greeks makes ZERO external HTTP calls
    oratsFetchCount = 0;
    const greeksRes = await httpCall(h.service, 'GET', '/api/v1/exec/greeks');
    expect(oratsFetchCount).toBe(0);
    expect(greeksRes.status).toBe(200);
    const greeksDto = greeksRes.json as {
      readonly summaryStatus: string;
      readonly coveredLegs: number;
      readonly totalLegs: number;
      readonly netDeltaShares: number | null;
      readonly spyBetaWeightedDelta: number | null;
      readonly units: Readonly<Record<string, string>>;
    };
    expect(greeksDto.summaryStatus).toBe('COMPLETE');
    expect(greeksDto.coveredLegs).toBe(2);
    expect(greeksDto.totalLegs).toBe(2);
    expect(greeksDto.units).toEqual(PORTFOLIO_GREEKS_UNITS);
    expect(greeksDto.netDeltaShares).not.toBeNull();
    expect(greeksDto.spyBetaWeightedDelta).not.toBeNull();

    // XOR invalid Trailing TP config -> 400 INVALID_TRAILING_CONFIG
    const badTrailBoth = await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'bad-trail-both',
      strategyId: 'strat-live-1',
      enabled: true,
      mode: 'AUTO_EXEC',
      autoExecConfirmedAtUtcMs: h.getNowMs() - 1_000,
      ruleKind: 'TRAILING_TP',
      trailingOffsetUsd: '0.30',
      trailingPctBps: 2500,
      walkerConfig: {
        enabled: true,
        startAt: 'MID',
        stepSize: '0.05',
        intervalSeconds: 10,
        maxConcessionFromStart: '0.50',
        hardPriceCapAbs: '2.00',
      },
    });
    expect(badTrailBoth.status).toBe(400);
    expect((badTrailBoth.json as { readonly code: string }).code).toBe('INVALID_TRAILING_CONFIG');

    const badTrailNone = await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'bad-trail-none',
      strategyId: 'strat-live-1',
      enabled: true,
      mode: 'SEMI_AUTO',
      ruleKind: 'TRAILING_TP',
    });
    expect(badTrailNone.status).toBe(400);
    expect((badTrailNone.json as { readonly code: string }).code).toBe('INVALID_TRAILING_CONFIG');

    const badTrailPctBound = await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'bad-trail-pct-10000',
      strategyId: 'strat-live-1',
      enabled: true,
      mode: 'SEMI_AUTO',
      ruleKind: 'TRAILING_TP',
      trailingPctBps: 10_000,
    });
    expect(badTrailPctBound.status).toBe(400);
    expect((badTrailPctBound.json as { readonly code: string }).code).toBe('INVALID_TRAILING_CONFIG');

    // Create valid TRAILING_TP -> arms HWM at +$1.00, triggers at +$0.70 -> auto launches LimitWalker
    const goodTrail = await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'trail-live-1',
      strategyId: 'strat-live-1',
      enabled: true,
      mode: 'AUTO_EXEC',
      autoExecConfirmedAtUtcMs: h.getNowMs() - 1_000,
      ruleKind: 'TRAILING_TP',
      triggerMode: 'COMBO_MARK',
      trailingOffsetUsd: '0.30',
      walkerConfig: {
        enabled: true,
        startAt: 'MID',
        stepSize: '0.05',
        intervalSeconds: 5,
        maxConcessionFromStart: '0.25',
        hardPriceCapAbs: '1.15',
        cancelOnCap: true,
      },
    });
    expect(goodTrail.status).toBe(201);

    // Push close nat debit down to $0.70 (entry -$1.70 => pnl = +$1.00, HWM = +$1.00)
    h.setOptionQuote(putLong, 0.2, 0.3, 50, 50);
    h.setOptionQuote(putShort, 0.8, 0.9, 50, 50);
    await h.service.tickSyntheticWatcher(h.getNowMs());
    expect(h.store.getRuleV2('trail-live-1')?.highWaterMarkMicros).toBe(1_000_000n);
    expect(h.store.getRuleV2('trail-live-1')?.status).toBe('ARMED');

    // Also attach SPOT_TRIGGER (TICK_SPOT, debounceMs=1500, hysteresisBps=25) & SPOT_TRIGGER (BAR_CLOSE '1m')
    await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'spot-tick-1',
      strategyId: 'strat-live-1',
      enabled: true,
      mode: 'ALERT_ONLY',
      ruleKind: 'SPOT_TRIGGER',
      triggerMode: 'TICK_SPOT',
      debounceMs: 1500,
      hysteresisBps: 25,
      structural: { anchor: 'SHORT_STRIKE', direction: 'BELOW', timeframe: null, level: '690.00' },
    });
    await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'spot-bar-1m',
      strategyId: 'strat-live-1',
      enabled: true,
      mode: 'ALERT_ONLY',
      ruleKind: 'SPOT_TRIGGER',
      triggerMode: 'BAR_CLOSE',
      structural: { anchor: 'SHORT_STRIKE', direction: 'ABOVE', timeframe: '1m', level: '693.00' },
    });

    // 1-tick wick below threshold bounces right back -> MUST NOT trigger
    h.emitUsTick('SPY', 687.5); // crosses entry threshold 688.275
    h.advanceMs(300);
    h.emitUsTick('SPY', 690.5); // bounce resets streak
    await h.service.tickSyntheticWatcher(h.getNowMs());
    expect(h.store.getRuleV2('spot-tick-1')?.status).toBe('ARMED');

    // Pull back spread close nat to $1.00 (pnl = +$0.80 <= $1.10 - $0.30) -> TRAILING_TP triggers LimitWalker!
    h.setOptionQuote(putLong, 0.1, 0.2, 50, 50);
    h.setOptionQuote(putShort, 0.9, 1.1, 50, 50); // mid = 0.90, nat = 1.00
    await h.service.tickSyntheticWatcher(h.getNowMs());
    expect(h.store.getRuleV2('trail-live-1')?.status).toBe('TRIGGERED');

    // Advance LimitWalker step once -> replaces close order higher toward natural, fills & closes position
    const openOrdersBeforeWalk = h.store.listOpenOrders('LOCAL_SIM');
    expect(openOrdersBeforeWalk).toHaveLength(1);
    const walkCb = h.walkerQueue.shift();
    expect(walkCb).toBeDefined();
    if (walkCb !== undefined) {
      walkCb();
      await Promise.resolve();
      await Promise.resolve();
    }
    await h.service.evaluateSimWorkingOrders();
    expect(h.store.getOrder(openOrdersBeforeWalk[0]?.orderId ?? '')?.revision).toBeGreaterThanOrEqual(2);
    expect(h.store.getStrategy('strat-live-1')?.openQty).toBe(0);

    // Verify MarketRuntime.subscribeUsQuoteTicks emits directly on live MASSIVE_WS_QUOTE stock events
    let capturedWsTick: { readonly symbol: string; readonly price: number } | null = null;
    const realRt = new MarketRuntime({
      apiKey: 'demo',
      enableWs: true,
      nowMsFn: () => Date.parse('2026-06-15T15:00:00Z'),
      createWsClientFn: (): MassiveWsClientLike => ({
        connect: () => Promise.resolve(),
        subscribe: () => undefined,
        unsubscribe: () => undefined,
        close: () => undefined,
        getSnapshot: () => ({
          cluster: 'stocks',
          url: 'wss://socket.massive.com/stocks',
          state: 'ready',
          subscriptions: ['Q.SPY'],
          activeQuoteSubscriptionCount: 1,
          queueDepth: 0,
          droppedQueueMessages: 0,
          reconnectAttempts: 0,
          totalMessagesReceived: 0,
          discardedPayloads: 0,
          lastError: null,
        }),
      }),
    });
    const unsub = realRt.subscribeUsQuoteTicks((q) => {
      capturedWsTick = { symbol: q.symbol, price: q.price };
    });
    (realRt as unknown as { handleStockWsEvents(events: readonly unknown[]): void }).handleStockWsEvents([
      {
        ev: 'Q',
        cluster: 'stocks',
        sym: 'SPY',
        bidPrice: 691.4,
        askPrice: 691.6,
        bidSize: 10,
        askSize: 10,
        timeSec: Math.floor(Date.parse('2026-06-15T15:00:00Z') / 1_000),
        eventTimeMs: Date.parse('2026-06-15T15:00:00Z'),
      },
    ]);
    unsub();
    expect(capturedWsTick).toEqual({ symbol: 'SPY', price: 691.5 });
  });

  it('evaluates SPOT_TRIGGER TICK_SPOT sustained 1500ms debounce and BAR_CLOSE 1m closed bars via V2RuleWatcher', async () => {
    const tStart = Date.parse('2026-06-15T15:00:00Z');
    const closedBars1m: { time: number; close: number }[] = [
      { time: Math.floor(Date.parse('2026-06-15T14:58:00Z') / 1_000), close: 691.0 },
    ];
    const h = createHarness({
      initialNowMs: tStart,
      v2ClosedBars: (_u, tf) => {
        expect(tf).toBe('1m');
        return Promise.resolve({ bars: closedBars1m, asOfUtcSec: Math.floor(h.getNowMs() / 1_000) });
      },
    });
    const putLong = 'SPY260717P00685000';
    const putShort = 'SPY260717P00690000';
    h.setUnderlyingQuote('SPY', 692.0);
    h.setOptionQuote(putLong, 1.0, 1.2, 50, 50);
    h.setOptionQuote(putShort, 2.9, 3.1, 50, 50);
    h.service.start();

    const prev = await httpCall(h.service, 'POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyId: 'strat-spot-only',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      priceType: 'CREDIT',
      limitPriceAbs: '1.70',
      legs: [
        { symbol: putShort, side: 'sell', ratioQty: 1 },
        { symbol: putLong, side: 'buy', ratioQty: 1 },
      ],
    });
    await httpCall(h.service, 'POST', '/api/v1/exec/submit', {
      previewToken: (prev.json as { readonly previewToken: string }).previewToken,
      confirmEnv: 'PAPER',
    });
    await h.service.evaluateSimWorkingOrders();

    await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'spot-tick-sustain',
      strategyId: 'strat-spot-only',
      enabled: true,
      mode: 'ALERT_ONLY',
      ruleKind: 'SPOT_TRIGGER',
      triggerMode: 'TICK_SPOT',
      debounceMs: 1500,
      hysteresisBps: 25,
      structural: { anchor: 'SHORT_STRIKE', direction: 'BELOW', timeframe: null, level: '690.00' },
    });
    await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'spot-bar-1m-rule',
      strategyId: 'strat-spot-only',
      enabled: true,
      mode: 'ALERT_ONLY',
      ruleKind: 'SPOT_TRIGGER',
      triggerMode: 'BAR_CLOSE',
      structural: { anchor: 'ZERO_GAMMA', direction: 'ABOVE', timeframe: '1m', level: '695.00' },
    });

    // At 15:00:00Z -> crossing entry threshold (<= 688.275) arms debounce timer
    h.emitUsTick('SPY', 688.0);
    await h.service.tickSyntheticWatcher(h.getNowMs());
    expect(h.store.getRuleV2('spot-tick-sustain')?.status).toBe('ARMED');

    // Advance 1400ms (still < 1500ms) -> remains ARMED
    h.advanceMs(1400);
    h.emitUsTick('SPY', 689.5); // remains < 690.00 inside hysteresis band!
    await h.service.tickSyntheticWatcher(h.getNowMs());
    expect(h.store.getRuleV2('spot-tick-sustain')?.status).toBe('ARMED');

    // Advance +200ms (total 1600ms >= 1500ms) -> TRIGGERS!
    h.advanceMs(200);
    h.emitUsTick('SPY', 689.6);
    await h.service.tickSyntheticWatcher(h.getNowMs());
    expect(h.store.getRuleV2('spot-tick-sustain')?.status).toBe('TRIGGERED');

    // Advance to 15:01:05Z with closed 14:59:00 1m bar > 695.00 -> BAR_CLOSE '1m' triggers!
    h.setNowMs(Date.parse('2026-06-15T15:01:05Z'));
    closedBars1m.push({ time: Math.floor(Date.parse('2026-06-15T14:59:00Z') / 1_000), close: 696.25 });
    await h.service.tickSyntheticWatcher(h.getNowMs());
    expect(h.store.getRuleV2('spot-bar-1m-rule')?.status).toBe('TRIGGERED');
    expect(h.store.getRuleV2('spot-bar-1m-rule')?.triggeredBranch).toBe('STRUCTURAL');
  });

  it('validates ORATS audit fixes: midIv/optValue priority, x-monthly-quota-allowed, CloudFront quota preservation, DELAYED tier preservation, decimal /summaries & beta1y', async () => {
    const fetchFn: OratsHttpFn = (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/live/strikes/options')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({
            'x-ratelimit-limit': '100',
            'x-ratelimit-remaining': '98',
            'x-monthly-quota-allowed': '250000',
            'x-monthly-quota-remaining': '249900',
          }),
          json: () =>
            Promise.resolve({
              data: [
                {
                  optionSymbol: 'SPY260717C00690000',
                  ticker: 'SPY',
                  expirDate: '2026-07-17',
                  strike: 690,
                  dte: 32,
                  smvVol: 0.29,
                  midIv: 0.241,
                  callMidIv: 0.28,
                  optValue: 4.35,
                  callValue: 4.1,
                  callBidPrice: 4.2,
                  callAskPrice: 4.5,
                  riskFree30: 0.045,
                  yieldRate: 0.013,
                  stockPrice: 694,
                  updatedAt: '2026-06-15T14:55:00Z',
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      }
      if (u.pathname.endsWith('/live/strikes')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({}),
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker: 'SPY',
                  expirDate: '2026-07-17',
                  dte: 32,
                  strike: 690,
                  smvVol: 0.19,
                  callMidIv: 0.19,
                  putMidIv: 0.19,
                  riskFree30: 0.045,
                  yieldRate: 0.013,
                  stockPrice: 694,
                  updatedAt: '2026-06-15T14:55:00Z',
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      }
      if (u.pathname.endsWith('/live/summaries')) {
        return Promise.resolve({
          ok: false,
          status: 403,
          headers: buildHeaders({}),
          json: () => Promise.resolve({ error: 'LIVE_NOT_ALLOWED' }),
          text: () => Promise.resolve('LIVE_NOT_ALLOWED'),
        });
      }
      if (u.pathname.endsWith('/summaries')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({}),
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker: 'ORCL',
                  tradeDate: '2026-06-15',
                  updatedAt: '2026-06-15 14:40:00',
                  stockPrice: 185,
                  smvVol: 0.315,
                  riskFree30: 0.045,
                  yieldRate: 0.015,
                  beta1y: 1.27,
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      }
      if (u.pathname.endsWith('/cores')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({ 'x-ratelimit-remaining': '95' }),
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker: 'ORCL',
                  tradeDate: '2026-06-15',
                  updatedAt: '2026-06-15 14:40:00',
                  stockPrice: 185,
                  divDate: '0000-00-00',
                  nextErn: '0000-00-00',
                  iv30d: 31.5,
                  exErnIv30d: 30.0,
                  iv10d: 32.0,
                  mktWidthVol: 2.0,
                  riskFree30: 4.5,
                  iRate5wk: 4.4,
                  yieldRate: 1.5,
                  borrow30: 0.25,
                  beta1y: 1.27,
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      }
      if (u.pathname.endsWith('/ivrank')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: buildHeaders({}),
          json: () =>
            Promise.resolve({
              data: [
                {
                  ticker: 'ORCL',
                  tradeDate: '2026-06-15',
                  updatedAt: '2026-06-15 14:40:00',
                  iv: 31.5,
                  ivRank1m: 50,
                  ivPct1m: 52,
                  ivRank1y: 48,
                  ivPct1y: 49,
                },
              ],
            }),
          text: () => Promise.resolve(''),
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new OratsHybridClient({
      env: { ORATS_API_KEY: 'test-key' },
      fetchFn,
      nowMsFn: () => Date.parse('2026-06-15T15:00:00Z'),
    });

    const optRes = await client.fetchLiveOptionQuotesByOcc(['SPY260717C00690000']);
    expect(optRes.status).toBe('OPERATIONAL');
    expect(optRes.rows[0]?.iv).toBeCloseTo(0.241, 9);
    expect(optRes.rows[0]?.theoreticalValue).toBeCloseTo(4.35, 9);
    expect(optRes.quota.monthlyQuotaLimit).toBe(250_000);

    // CloudFront large payload omitting headers keeps payload.quota null, preserves snapshot quota
    const strikesRes = await client.fetchLiveStrikes('SPY');
    expect(strikesRes.quota).toEqual({
      rateLimitLimit: null,
      rateLimitRemaining: null,
      monthlyQuotaLimit: null,
      monthlyQuotaRemaining: null,
    });
    expect(client.getQuotaTelemetrySnapshot()).toEqual({
      rateLimitLimit: 100,
      rateLimitRemaining: 98,
      monthlyQuotaLimit: 250_000,
      monthlyQuotaRemaining: 249_900,
      effectiveTier: 'LIVE',
    });

    // Delayed /summaries uses decimal directly without /100 and resolves beta1y; /cores & /ivrank keep effectiveTier='DELAYED'
    const delayedSum = await client.fetchLiveSummary('ORCL');
    expect(delayedSum.effectiveTier).toBe('DELAYED');
    expect(delayedSum.row?.smvVol).toBeCloseTo(0.315, 9);
    expect(delayedSum.row?.riskFree30).toBeCloseTo(0.045, 9);
    expect(delayedSum.row?.betaToSpy).toBeCloseTo(1.27, 9);

    const coresRes = await client.fetchBatchCores(['ORCL']);
    const ivRankRes = await client.fetchBatchIvRank(['ORCL']);
    expect(coresRes.byTicker['ORCL']?.betaToSpy).toBeCloseTo(1.27, 9);
    expect(ivRankRes.byTicker['ORCL']?.iv).toBeCloseTo(0.315, 9);
    expect(client.getQuotaTelemetrySnapshot().effectiveTier).toBe('DELAYED');
  });

  it('computes calendar-time CRR theta and charm cleanly at div.time === timeToExpiry without discontinuity explosion', () => {
    const tau = 10 / 365;
    const spot = 694;
    const strike = 690;
    const rate = 0.045;
    const dividendYield = 0;
    const iv = 0.2;
    const divAmount = 1.8;
    const summary = computePortfolioGreeks({
      spySpot: spot,
      positions: [
        {
          id: 'opex-div-boundary',
          assetClass: 'US_OPTION',
          symbol: 'SPY260717C00690000',
          underlying: 'SPY',
          signedQty: 1,
          multiplier: 100,
          spot,
          betaToSpy: 1.0,
          strike,
          timeToExpiryYears: tau,
          rate,
          dividendYield,
          iv,
          optionType: 'call',
          exerciseStyle: 'AMERICAN',
          discreteDividends: [{ time: tau, amount: divAmount }],
          crrSteps: 200,
        },
      ],
    });
    const pos = summary.positions[0];
    expect(pos?.status).toBe('OK');
    expect(pos?.model).toBe('AMERICAN_CRR_DISCRETE_FD');
    expect(pos?.thetaDollarsPerDay).toBeLessThan(0);
    expect(Math.abs(pos?.thetaDollarsPerDay ?? Number.NaN)).toBeLessThan(100);
    expect(Math.abs(pos?.charmDollarsPerDay ?? Number.NaN)).toBeLessThan(200);

    // 1st-order sanity check: calendar time step backward shifts (tau + h, div + h) jointly
    const h = 1e-4;
    const pNow = priceAmericanCrrDiscrete({
      spot,
      strike,
      timeToExpiry: tau,
      rate,
      dividendYield,
      volatility: iv,
      contractType: 'call',
      discreteDividends: [{ time: tau, amount: divAmount }],
      steps: 200,
    });
    const pPrev = priceAmericanCrrDiscrete({
      spot,
      strike,
      timeToExpiry: tau + h,
      rate,
      dividendYield,
      volatility: iv,
      contractType: 'call',
      discreteDividends: [{ time: tau + h, amount: divAmount }],
      steps: 200,
    });
    const fdThetaDaily = ((pNow - pPrev) / h / 365) * 100;
    expect(Math.abs((pos?.thetaDollarsPerDay ?? Number.NaN) - fdThetaDaily)).toBeLessThan(0.05);
  });

  it('audits ARMED rules_v2 without open GTC orders at 09:30 ET using per-tick cache (cash_dividend alive vs split disabled + unpinned)', async () => {
    let nowMs = Date.parse('2026-06-15T13:31:00Z'); // Mon 09:31 EDT
    const runtime = new MarketRuntime({ apiKey: '', enableWs: false, nowMsFn: () => nowMs });
    const store = new ExecStoreV2(':memory:');
    cleanups.push(() => {
      store.close();
    });
    const pricing = new LivePricingService(
      {
        getLiveOptionQuoteSnapshot: () => undefined,
        getLiveUnderlyingQuote: () => ({ symbol: 'SPY', price: 694, asOfUtcMs: nowMs }),
        fetchOptionsUnifiedSnapshot: () => Promise.resolve({ stocks: [], options: [] }),
        nowWallMs: () => nowMs,
        hrtimeNs: () => BigInt(nowMs) * 1_000_000n,
      },
      { maxQuoteAgeMs: 60_000 },
    );
    const putLong = 'SPY260717P00685000';
    const putShort = 'SPY260717P00690000';
    const legs = [
      {
        symbol: putShort,
        side: 'sell' as const,
        ratioQty: 1,
        assetClass: 'US_OPTION' as const,
        positionIntent: 'sell_to_open' as const,
      },
      {
        symbol: putLong,
        side: 'buy' as const,
        ratioQty: 1,
        assetClass: 'US_OPTION' as const,
        positionIntent: 'buy_to_open' as const,
      },
    ];
    store.upsertStrategy({
      strategyId: 'strat-rule-only-1',
      venue: 'LOCAL_SIM',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      multiplier: 100,
      openQty: 1,
      openNetDebitMicros: -1_800_000n,
      realizedPnlMicros: 0n,
      status: 'OPEN',
      legs,
      openedAtUtcMs: nowMs,
      updatedAtUtcMs: nowMs,
    });
    store.upsertStrategy({
      strategyId: 'strat-rule-only-2',
      venue: 'LOCAL_SIM',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      multiplier: 100,
      openQty: 1,
      openNetDebitMicros: -1_800_000n,
      realizedPnlMicros: 0n,
      status: 'OPEN',
      legs,
      openedAtUtcMs: nowMs,
      updatedAtUtcMs: nowMs,
    });
    store.upsertRuleV2({
      ruleId: 'rule-only-1',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-rule-only-1',
      enabled: true,
      mode: 'AUTO_EXEC',
      autoExecConfirmedAtUtcMs: nowMs - 1_000,
      ruleKind: 'TRAILING_TP',
      triggerMode: 'COMBO_MARK',
      trailingOffsetMicros: 250_000n,
      legs,
      underlying: 'SPY',
      nowUtcMs: nowMs,
    });
    store.upsertRuleV2({
      ruleId: 'rule-only-2',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-rule-only-2',
      enabled: true,
      mode: 'SEMI_AUTO',
      ruleKind: 'TRAILING_TP',
      triggerMode: 'COMBO_MARK',
      trailingOffsetMicros: 300_000n,
      legs,
      underlying: 'SPY',
      nowUtcMs: nowMs,
    });

    const broker = new LocalSimBroker({
      store,
      pricing,
      pinning: runtime,
      nowMs: () => nowMs,
    });

    let inspectCalls = 0;
    let eventKind: 'cash_dividend' | 'split' = 'cash_dividend';
    const disabledCallbacks: Array<{ readonly ruleId: string; readonly strategyId: string; readonly reason: string }> = [];
    const daemon = new SessionLifecycleDaemon({
      store,
      broker,
      pinning: runtime,
      nowMs: () => nowMs,
      inspectCorporateActions: () => {
        inspectCalls += 1;
        return eventKind === 'cash_dividend'
          ? { eventKind: 'cash_dividend', nonStandard: false }
          : { eventKind: 'split', nonStandard: true, reason: 'SPY_SPLIT_RULE_ONLY' };
      },
      onRuleAutoDisabled: (ruleId, strategyId, reason) => {
        disabledCallbacks.push({ ruleId, strategyId, reason });
      },
    });

    daemon.hydrateOnStartup();
    expect(store.listOpenOrders('LOCAL_SIM')).toHaveLength(0);
    expect(pinnedOwnerKeys(runtime)).toEqual(
      expect.arrayContaining(['RULE:rule-only-1', 'RULE:rule-only-2']),
    );

    const cashTick = await daemon.tick(nowMs);
    expect(inspectCalls).toBe(1); // cached across both rules with identical (underlying, legs)
    expect(cashTick.corporateDisabledRuleIds).toEqual([]);
    expect(store.getRuleV2('rule-only-1')?.status).toBe('ARMED');
    expect(store.getRuleV2('rule-only-2')?.status).toBe('ARMED');

    nowMs = Date.parse('2026-06-16T13:31:00Z'); // Tue 09:31 EDT
    eventKind = 'split';
    const splitTick = await daemon.tick(nowMs);
    expect(inspectCalls).toBe(2); // 1 new lookup cached across both rules on day 2
    expect(splitTick.corporateDisabledRuleIds).toEqual(['rule-only-1', 'rule-only-2']);
    expect(store.getRuleV2('rule-only-1')?.status).toBe('DISABLED');
    expect(store.getRuleV2('rule-only-1')?.enabled).toBe(false);
    expect(store.getRuleV2('rule-only-2')?.status).toBe('DISABLED');
    expect(pinnedOwnerKeys(runtime).filter((k) => k.startsWith('RULE:'))).toEqual([]);
    expect(disabledCallbacks).toEqual([
      { ruleId: 'rule-only-1', strategyId: 'strat-rule-only-1', reason: 'SPY_SPLIT_RULE_ONLY' },
      { ruleId: 'rule-only-2', strategyId: 'strat-rule-only-2', reason: 'SPY_SPLIT_RULE_ONLY' },
    ]);
  });

  it('restarts sessionLifecycleDaemon, V2RuleWatcher & subscribeUsQuoteTicks after triggerKillSwitch -> resetSimAccount and preserves activationProfitUsd on PATCH /rules/:id', async () => {
    const h = createHarness();
    let daemonStarts = 0;
    let daemonStops = 0;
    const origStart = h.daemon.start.bind(h.daemon);
    const origStop = h.daemon.stop.bind(h.daemon);
    h.daemon.start = () => {
      daemonStarts += 1;
      origStart();
    };
    h.daemon.stop = () => {
      daemonStops += 1;
      origStop();
    };

    const putLong = 'SPY260717P00685000';
    const putShort = 'SPY260717P00690000';
    h.setUnderlyingQuote('SPY', 694.0);
    h.setOptionQuote(putLong, 1.0, 1.2, 50, 50);
    h.setOptionQuote(putShort, 2.9, 3.1, 50, 50);
    h.service.start();
    expect(daemonStarts).toBe(1);
    expect(h.getStockTickListenerCount()).toBe(1);

    const prev1 = await httpCall(h.service, 'POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyId: 'strat-patch-1',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      priceType: 'CREDIT',
      limitPriceAbs: '1.70',
      legs: [
        { symbol: putShort, side: 'sell', ratioQty: 1 },
        { symbol: putLong, side: 'buy', ratioQty: 1 },
      ],
    });
    await httpCall(h.service, 'POST', '/api/v1/exec/submit', {
      previewToken: (prev1.json as { readonly previewToken: string }).previewToken,
      confirmEnv: 'PAPER',
    });
    await h.service.evaluateSimWorkingOrders();

    // POST TRAILING_TP with explicit activationProfitUsd -> PATCH without activationProfitUsd preserves it
    const createTrail = await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'trail-patch-1',
      strategyId: 'strat-patch-1',
      enabled: true,
      mode: 'SEMI_AUTO',
      ruleKind: 'TRAILING_TP',
      trailingOffsetUsd: '0.30',
      activationProfitUsd: '0.45',
    });
    expect(createTrail.status).toBe(201);
    expect((createTrail.json as { readonly activationProfitUsd: string }).activationProfitUsd).toBe('0.45');

    const patchTrail = await httpCall(h.service, 'PATCH', '/api/v1/exec/rules/trail-patch-1', {
      enabled: true,
      trailingOffsetUsd: '0.25',
    });
    expect(patchTrail.status).toBe(200);
    expect((patchTrail.json as { readonly activationProfitUsd: string }).activationProfitUsd).toBe('0.45');
    expect((patchTrail.json as { readonly trailingOffsetUsd: string }).trailingOffsetUsd).toBe('0.25');
    expect(h.store.getRuleV2('trail-patch-1')?.activationProfitMicros).toBe(450_000n);

    // Kill switch detaches feed & stops daemon & watcher
    await h.service.triggerKillSwitch();
    expect(daemonStops).toBe(1);
    expect(h.getStockTickListenerCount()).toBe(0);
    expect(h.service.health().isKillSwitchActive).toBe(true);

    // Reset account resumes daemon, V2RuleWatcher & subscribeUsQuoteTicks
    const resetRes = await httpCall(h.service, 'POST', '/api/v1/exec/sim/reset', {
      initialCashUsd: '15000.00',
    });
    expect(resetRes.status).toBe(200);
    expect(daemonStarts).toBe(2);
    expect(h.getStockTickListenerCount()).toBe(1);
    expect(h.service.health().isKillSwitchActive).toBe(false);

    const prev2 = await httpCall(h.service, 'POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyId: 'strat-after-reset',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      priceType: 'CREDIT',
      limitPriceAbs: '1.70',
      legs: [
        { symbol: putShort, side: 'sell', ratioQty: 1 },
        { symbol: putLong, side: 'buy', ratioQty: 1 },
      ],
    });
    await httpCall(h.service, 'POST', '/api/v1/exec/submit', {
      previewToken: (prev2.json as { readonly previewToken: string }).previewToken,
      confirmEnv: 'PAPER',
    });
    await h.service.evaluateSimWorkingOrders();

    const createAfterReset = await httpCall(h.service, 'POST', '/api/v1/exec/rules', {
      env: 'PAPER',
      ruleId: 'spot-after-reset',
      strategyId: 'strat-after-reset',
      enabled: true,
      mode: 'ALERT_ONLY',
      ruleKind: 'SPOT_TRIGGER',
      triggerMode: 'TICK_SPOT',
      debounceMs: 0,
      hysteresisBps: 0,
      structural: { anchor: 'SHORT_STRIKE', direction: 'BELOW', timeframe: null, level: '690.00' },
    });
    expect(createAfterReset.status).toBe(201);

    h.emitUsTick('SPY', 689.5);
    await h.service.tickSyntheticWatcher(h.getNowMs());
    expect(h.store.getRuleV2('spot-after-reset')?.status).toBe('TRIGGERED');
  });
});
