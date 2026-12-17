import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { LiveOptionQuoteSnapshot } from '../src/core/opraOptionIntegrity.js';
import type {
  OratsBatchCoreRow,
  OratsHybridClient,
  OratsLiveSummaryRow,
} from '../src/server/oratsHybridClient.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import type { AlpacaBrokerClient } from '../src/server/execution/alpacaBrokerClient.js';
import { loadAlpacaConfig } from '../src/server/execution/alpacaConfig.js';
import type { AlpacaPricingService } from '../src/server/execution/alpacaPricingService.js';
import { ExecutionService } from '../src/server/execution/executionService.js';
import { ExecStoreV2 } from '../src/server/execution/execStoreV2.js';
import { IbkrBrokerAdapter } from '../src/server/execution/ibkr/ibkrBrokerAdapter.js';
import { JournalStore } from '../src/server/execution/journalStore.js';
import {
  LivePricingService,
  type LivePricingRuntimePort,
  type LiveSnapshotFallbackResponse,
  type LiveUnderlyingQuoteObservation,
} from '../src/server/execution/livePricingService.js';
import {
  defaultOptionContractDescriptor,
  LocalSimBroker,
} from '../src/server/execution/sim/localSimBroker.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function toOpra(sym: string): string {
  const clean = sym.trim().toUpperCase();
  return clean.startsWith('O:') ? clean : `O:${clean}`;
}

interface TestHarness {
  readonly baseUrl: string;
  readonly service: ExecutionService;
  readonly store: ExecStoreV2;
  readonly broker: LocalSimBroker;
  readonly fetchFallbackSpy: ReturnType<typeof vi.fn>;
  setNowMs: (ms: number) => void;
  setOptionQuote: (
    symbol: string,
    bid: number,
    ask: number,
    bidSize?: number,
    askSize?: number,
    iv?: number,
  ) => void;
  setUnderlyingQuote: (symbol: string, price: number) => void;
  setOratsCore: (symbol: string, row: Partial<OratsBatchCoreRow>) => void;
  reqJson: (
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ) => Promise<{ readonly status: number; readonly body: Record<string, unknown> }>;
}

async function createLocalSimHttpHarness(opts?: {
  readonly ibkrPaper?: IbkrBrokerAdapter;
  readonly defaultVenue?: 'LOCAL_SIM' | 'ALPACA_PAPER' | 'IBKR_PAPER';
  readonly latencyMs?: number;
  readonly initialCashMicros?: bigint;
  readonly autoEvaluateOnSubmit?: boolean;
}): Promise<TestHarness> {
  let nowMs = Date.parse('2026-12-11T15:30:00Z'); // 10:30 ET weekday (outside opening auction)
  const hrStart = 10_000_000_000n;
  const startWall = nowMs;
  const optionQuotes = new Map<string, LiveOptionQuoteSnapshot>();
  const underlyingQuotes = new Map<string, LiveUnderlyingQuoteObservation>();
  const oratsCores = new Map<string, OratsBatchCoreRow>();
  const oratsSummaries = new Map<string, OratsLiveSummaryRow>();
  const fetchFallbackSpy = vi.fn(
    (): Promise<LiveSnapshotFallbackResponse> => Promise.reject(new Error('EXTERNAL_HTTP_FORBIDDEN_ON_HOT_PATH')),
  );

  const runtime = new MarketRuntime({ apiKey: '', enableWs: false, nowMsFn: () => nowMs });
  const store = new ExecStoreV2(':memory:');
  const journal = new JournalStore(':memory:');
  cleanups.push(() => {
    store.close();
    journal.close();
  });

  const port: LivePricingRuntimePort = {
    getLiveOptionQuoteSnapshot: (symbol) => {
      const clean = symbol.trim().toUpperCase();
      return optionQuotes.get(toOpra(clean)) ?? optionQuotes.get(clean);
    },
    getLiveUnderlyingQuote: (symbol) => underlyingQuotes.get(symbol.trim().toUpperCase()),
    fetchOptionsUnifiedSnapshot: fetchFallbackSpy,
    nowWallMs: () => nowMs,
    hrtimeNs: () => hrStart + BigInt(Math.max(0, nowMs - startWall)) * 1_000_000n,
  };

  const pricing = new LivePricingService(port, { maxQuoteAgeMs: 60_000 });
  const broker = new LocalSimBroker({
    store,
    pricing,
    pinning: {
      pinOptionContracts: (ownerKey, contracts) => runtime.pinOptionContracts(ownerKey, contracts),
      unpinOptionContracts: (ownerKey, contracts) => runtime.unpinOptionContracts(ownerKey, contracts),
      getPinnedOptionContractsSnapshot: () => runtime.getPinnedOptionContractsSnapshot(),
    },
    nowMs: () => nowMs,
    config: {
      seed: 20261211,
      latencyMs: opts?.latencyMs ?? 0,
      initialCashMicros: opts?.initialCashMicros ?? 10_000_000_000n,
      allowOpeningWindowForTest: true,
      autoEvaluateOnSubmit: opts?.autoEvaluateOnSubmit ?? false,
      matchingPolicy: 'CALIBRATED_COB',
      maxQuoteAgeMs: 60_000,
    },
    contractDescriptorResolver: (sym) => defaultOptionContractDescriptor(sym),
    getLegTradeCount60s: () => 25,
  });

  const mockOrats = {
    getCachedBatchCoreRow: (ticker: string) => oratsCores.get(ticker.trim().toUpperCase()),
    getCachedLiveSummarySnapshot: (ticker: string) => {
      const row = oratsSummaries.get(ticker.trim().toUpperCase());
      return row === undefined ? undefined : { row, fetchedAtMs: nowMs };
    },
    getCachedLiveStrikesSnapshot: () => undefined,
    getCachedLiveOptionQuote: (sym: string) => {
      const clean = sym.trim().toUpperCase();
      const q = optionQuotes.get(toOpra(clean)) ?? optionQuotes.get(clean);
      if (q?.iv === undefined) return undefined;
      return {
        symbol: clean,
        smvVol: q.iv,
        iv: q.iv,
        riskFree30: 0.045,
        yieldRate: 0.0,
        stockPrice: underlyingQuotes.get(q.underlying)?.price ?? null,
      };
    },
    getCachedHybridSurface: () => undefined,
  } as unknown as OratsHybridClient;

  const dummyAlpacaBroker = {
    getAccount: () => Promise.resolve({ equity: '10000.00', buying_power: '8000.00' }),
    listPositions: () => Promise.resolve([]),
    listOpenOrders: () => Promise.resolve([]),
    getOrderByClientOrderId: () => Promise.resolve(null),
    submitMlegOrder: () => Promise.reject(new Error('ALPACA_UNUSED')),
    replaceOrder: () => Promise.reject(new Error('ALPACA_UNUSED')),
    cancelOrder: () => Promise.resolve(),
    cancelAllOrders: () => Promise.resolve([]),
    subscribeTradeUpdates: () => () => undefined,
  } as unknown as AlpacaBrokerClient;

  const dummyAlpacaPricing = {
    priceCombo: () => Promise.resolve({ pricing: { ok: false, reason: 'NO_QUOTES' }, quotes: [] }),
  } as unknown as AlpacaPricingService;

  const cfg = loadAlpacaConfig({
    ALPACA_PAPER_KEY_ID: 'PKTESTPAPERKEY',
    ALPACA_PAPER_SECRET_KEY: 'test-paper-secret',
    EXEC_SQLITE_PATH: ':memory:',
    EXEC_MAX_RISK_PCT_PAPER: '25',
  });

  const service = new ExecutionService({
    config: cfg,
    broker: dummyAlpacaBroker,
    pricing: dummyAlpacaPricing,
    journal,
    nowMs: () => nowMs,
    defaultVenue: opts?.defaultVenue ?? 'LOCAL_SIM',
    localSim: broker,
    simStore: store,
    livePricing: pricing,
    oratsClient: mockOrats,
    ...(opts?.ibkrPaper === undefined ? {} : { ibkrPaper: opts.ibkrPaper }),
    ruleWatcherEnforceRth: false,
    ruleWatcherIntervalMs: 60_000,
    simMatchIntervalMs: 60_000,
    closeJournal: false,
    closeSimStore: false,
  });
  service.start();
  cleanups.push(() => service.close());

  const origin = 'http://127.0.0.1:5173';
  const httpServer = createHttpWsServer({
    host: '127.0.0.1',
    port: 0,
    runtime,
    executionService: service,
    env: { ALLOWED_ORIGINS: origin },
    startRuntimeWs: false,
    enableBackgroundWarmup: false,
  });
  cleanups.push(() => httpServer.stop());
  const addr = await httpServer.start();
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

  const setOptionQuote = (
    symbol: string,
    bid: number,
    ask: number,
    bidSize = 40,
    askSize = 40,
    iv = 0.35,
  ): void => {
    const clean = symbol.trim().toUpperCase().replace(/^O:/, '');
    const underlying = /^([A-Z]{1,6})/.exec(clean)?.[1] ?? 'SPY';
    const snap: LiveOptionQuoteSnapshot = {
      symbol: toOpra(clean),
      underlying,
      time: Math.floor(nowMs / 1000),
      bid,
      ask,
      mid: (bid + ask) / 2,
      last: (bid + ask) / 2,
      size: Math.min(bidSize, askSize),
      iv,
      bidSize,
      askSize,
      quoteTimestampMs: nowMs,
      tradeTimestampMs: nowMs,
      tradeCount: 25,
      quoteQuality: bid === 0 && ask > 0 ? 'ONE_SIDED_ZERO_BID' : 'VALID_TWO_SIDED',
    };
    optionQuotes.set(toOpra(clean), snap);
    optionQuotes.set(clean, snap);
  };

  const setUnderlyingQuote = (symbol: string, price: number): void => {
    const u = symbol.trim().toUpperCase();
    underlyingQuotes.set(u, {
      symbol: u,
      price,
      asOfUtcMs: nowMs,
    });
  };

  const setOratsCore = (symbol: string, row: Partial<OratsBatchCoreRow>): void => {
    const u = symbol.trim().toUpperCase();
    const base: OratsBatchCoreRow = {
      ticker: u,
      tradeDate: '2026-12-10',
      stockPrice: underlyingQuotes.get(u)?.price ?? 100,
      betaToSpy: row.betaToSpy ?? Number.NaN,
      riskFree30: row.riskFree30 ?? 0.045,
      yieldRate: row.yieldRate ?? 0,
      divAmt: row.divAmt ?? 0,
      divDate: row.divDate ?? null,
      ...row,
    } as OratsBatchCoreRow;
    oratsCores.set(u, base);
  };

  const reqJson = async (
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        origin,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const parsed = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { status: res.status, body: parsed };
  };

  return {
    baseUrl,
    service,
    store,
    broker,
    fetchFallbackSpy,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    setOptionQuote,
    setUnderlyingQuote,
    setOratsCore,
    reqJson,
  };
}

async function startMockIbkrSidecar() {
  const submittedPayloads: Record<string, unknown>[] = [];
  const wsClients = new Set<WebSocket>();
  let nextVenueOrderId = 5000;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
      const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
      const url = req.url ?? '/';
      res.setHeader('content-type', 'application/json');

      if (url === '/health') {
        res.end(
          JSON.stringify({
            ok: true,
            venue: 'IBKR_PAPER',
            host: '127.0.0.1',
            port: 4002,
            connected: true,
            synchronized: true,
            needsResync: false,
            accountId: 'DU123456',
          }),
        );
        return;
      }
      if (url === '/account') {
        res.end(
          JSON.stringify({
            accountId: 'DU123456',
            asOfUtcMs: Date.now(),
            cashBalanceMicros: '10000000000',
            netLiquidationMicros: '10000000000',
            equityWithLoanMicros: '10000000000',
            initialMarginReqMicros: '0',
            maintenanceMarginReqMicros: '0',
            openOrderReserveMicros: '0',
            availableFundsMicros: '10000000000',
            excessLiquidityMicros: '10000000000',
            intradayMarginDeficitMicros: '0',
            marginCallActive: false,
          }),
        );
        return;
      }
      if (url === '/positions') {
        res.end(
          JSON.stringify({
            positions: [
              {
                symbol: 'NVDA261218P00114000',
                assetClass: 'US_OPTION',
                underlying: 'NVDA',
                signedQty: '-2',
                multiplier: 100,
                avgNetDebitPerUnitMicros: '-2000000',
                marketValueMicros: '-240000000',
                unrealizedPnlMicros: '0',
                expiration: '2026-12-18',
                optionType: 'P',
                strikeMicros: '114000000',
                exerciseStyle: 'AMERICAN',
                isStandard: true,
              },
              {
                symbol: 'NVDA261218P00110000',
                assetClass: 'US_OPTION',
                underlying: 'NVDA',
                signedQty: '2',
                multiplier: 100,
                avgNetDebitPerUnitMicros: '800000',
                marketValueMicros: '92000000',
                unrealizedPnlMicros: '0',
                expiration: '2026-12-18',
                optionType: 'P',
                strikeMicros: '110000000',
                exerciseStyle: 'AMERICAN',
                isStandard: true,
              },
            ],
          }),
        );
        return;
      }
      if (url === '/whatif') {
        res.end(
          JSON.stringify({
            ok: true,
            strategyKind: 'IBKR_MLEG',
            initMarginChangeMicros: '0',
            maintMarginChangeMicros: '0',
            cashBalanceAfterMicros: '10000000000',
            equityWithLoanAfterMicros: '10000000000',
            initialMarginReqAfterMicros: '800000000',
            maintenanceMarginReqAfterMicros: '800000000',
            availableFundsAfterMicros: '9200000000',
            excessLiquidityAfterMicros: '9200000000',
            intradayMarginDeficitAfterMicros: '0',
            commissionEstimateMicros: '4160000',
          }),
        );
        return;
      }
      if (url === '/orders/submit') {
        submittedPayloads.push(body);
        const vid = String(nextVenueOrderId++);
        res.end(
          JSON.stringify({
            orderId: body['orderId'],
            clientOrderId: body['clientOrderId'],
            venueOrderId: vid,
            state: 'WORKING',
            qty: body['qty'],
            filledQty: 0,
            remainingQty: body['qty'],
            avgFillNetDebitMicros: null,
            revision: 1,
            updatedAtUtcMs: Date.now(),
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 'NOT_FOUND' }));
    })();
  });

  const wss = new WebSocketServer({ server, path: '/ws/events' });
  wss.on('connection', (ws) => {
    wsClients.add(ws);
    ws.on('close', () => wsClients.delete(ws));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    for (const ws of wsClients) ws.close();
    await new Promise<void>((resolve) => {
      wss.close(() => {
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    submittedPayloads,
    broadcast(envelope: Record<string, unknown>): void {
      const data = JSON.stringify(envelope);
      for (const ws of wsClients) {
        if (ws.readyState === ws.OPEN) ws.send(data);
      }
    },
  };
}

describe('EXEC-V3-P2 — Atomic Auto-Arm, K-of-N Tranches, Atomic ROLL & In-Memory Portfolio Analytics', () => {
  it('1. Persists stagedExitRules on OPEN and atomically arms them on fill (LOCAL_SIM credit & debit, strictly idempotent)', async () => {
    const h = await createLocalSimHttpHarness({ autoEvaluateOnSubmit: false });
    h.setUnderlyingQuote('NVDA', 120);
    h.setOptionQuote('NVDA261218P00114000', 2.00, 2.04);
    h.setOptionQuote('NVDA261218P00110000', 0.44, 0.48);

    const preview = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 4,
      legs: [
        { symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA261218P00110000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '1.52',
      stagedExitRules: [
        {
          ruleId: 'staged-tp1',
          enabled: true,
          mode: 'SEMI_AUTO',
          ruleKind: 'BRACKET',
          triggerMode: 'COMBO_MARK',
          ruleQty: 2,
          tpCloseDebitAbs: '0.75',
          slCloseDebitAbs: '2.80',
        },
        {
          ruleId: 'staged-runner',
          enabled: true,
          mode: 'SEMI_AUTO',
          ruleKind: 'TRAILING_TP',
          triggerMode: 'COMBO_MARK',
          ruleQty: 2,
          activationProfitUsd: '0.60',
          trailingPctBps: 1500,
        },
      ],
    });
    expect(preview.status).toBe(200);
    expect(preview.body['isValid']).toBe(true);
    expect(preview.body['stagedExitRulesCount']).toBe(2);

    const submit = await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: preview.body['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(submit.status).toBe(200);
    const orderId = String(submit.body['orderId']);
    const orderBefore = h.store.getOrder(orderId);
    expect(orderBefore?.state).toBe('WORKING');
    expect(orderBefore?.stagedExitRules?.length).toBe(2);
    // Rules must NOT be armed before the OPEN order actually fills
    expect(h.store.listRulesV2({ venue: 'LOCAL_SIM' })).toHaveLength(0);

    // Match the working order at natural credit (-1.52) -> fills & arms staged rules atomically
    await h.broker.evaluateWorkingOrders(Date.parse('2026-12-11T15:30:01Z'));
    const orderAfter = h.store.getOrder(orderId);
    expect(orderAfter?.state).toBe('FILLED');
    expect(orderAfter?.stagedRulesArmedAtUtcMs).not.toBeNull();

    const armedRules = h.store.listRulesV2({ venue: 'LOCAL_SIM', status: 'ARMED' });
    expect(armedRules).toHaveLength(2);
    expect(armedRules.find((r) => r.ruleId === 'staged-tp1')?.ruleQty).toBe(2);
    expect(armedRules.find((r) => r.ruleId === 'staged-runner')?.ruleQty).toBe(2);
    expect(armedRules.find((r) => r.ruleId === 'staged-runner')?.ruleKind).toBe('TRAILING_TP');

    // Re-evaluating working orders must never duplicate armed rules
    await h.broker.evaluateWorkingOrders(Date.parse('2026-12-11T15:30:05Z'));
    expect(h.store.listRulesV2({ venue: 'LOCAL_SIM' })).toHaveLength(2);
  });

  it('2. Supports exact K-of-N closeQty reduction and tranche ruleQty (TP1 closes 2 lots -> Runner closes remaining 1 lot)', async () => {
    const h = await createLocalSimHttpHarness({ autoEvaluateOnSubmit: true });
    h.setUnderlyingQuote('NVDA', 120);
    h.setOptionQuote('NVDA261218P00114000', 2.00, 2.04);
    h.setOptionQuote('NVDA261218P00110000', 0.44, 0.48);

    // Open 4 lots immediately at natural
    const openPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 4,
      legs: [
        { symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA261218P00110000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '1.52',
    });
    expect(openPrev.body['isValid']).toBe(true);
    const strategyId = String(openPrev.body['strategyId']);
    await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: openPrev.body['previewToken'],
      confirmEnv: 'PAPER',
    });

    // Reject out-of-range closeQty
    const badClose = await h.reqJson('POST', `/api/v1/exec/combos/${strategyId}/close-preview`, {
      closeQty: 5,
      priceMode: 'NATURAL',
    });
    expect(badClose.status).toBe(400);
    expect(badClose.body['code']).toBe('REDUCE_EXCEEDS_OPEN_QTY');

    // Exact K=1 of 4 lots reduction
    const reduce1 = await h.reqJson('POST', `/api/v1/exec/combos/${strategyId}/close-preview`, {
      closeQty: 1,
      priceMode: 'NATURAL',
    });
    expect(reduce1.status).toBe(200);
    expect(reduce1.body['action']).toBe('REDUCE');
    expect(reduce1.body['qty']).toBe(1);
    expect(reduce1.body['isValid']).toBe(true);

    await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: reduce1.body['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(h.store.getStrategy(strategyId)?.openQty).toBe(3);

    // Create 2-tranche rules on remaining 3 lots: TP1 closes 2 lots (SEMI_AUTO), Runner handles remaining 1 lot
    const r1 = await h.reqJson('POST', '/api/v1/exec/rules', {
      ruleId: 'tranche-tp1',
      strategyId,
      enabled: true,
      mode: 'SEMI_AUTO',
      ruleKind: 'BRACKET',
      triggerMode: 'COMBO_MARK',
      ruleQty: 2,
      tpCloseDebitAbs: '0.70',
      slCloseDebitAbs: '3.00',
      debounceMs: 0,
    });
    expect(r1.status).toBe(201);
    expect(r1.body['ruleQty']).toBe(2);

    const events: Record<string, unknown>[] = [];
    const unsub = h.service.subscribe((ev) => events.push(ev as unknown as Record<string, unknown>));
    cleanups.push(unsub);

    // Move quotes favorably so natural close debit = 0.60 <= 0.70
    h.setOptionQuote('NVDA261218P00114000', 0.80, 0.84);
    h.setOptionQuote('NVDA261218P00110000', 0.24, 0.28);
    await h.service.tickSyntheticWatcher(Date.parse('2026-12-11T15:35:00Z'));

    const triggered = events.find((e) => e['type'] === 'rule_triggered' && e['ruleId'] === 'tranche-tp1');
    expect(triggered).toBeDefined();
    const trigPreview = triggered?.['preview'] as Record<string, unknown> | null;
    expect(trigPreview?.['action']).toBe('REDUCE');
    expect(trigPreview?.['qty']).toBe(2);
  });

  it('3. Executes atomic 4-leg action="ROLL" on LOCAL_SIM (vertical out, IC untested wing, EVEN $0.00) and blocks Alpaca with 409', async () => {
    const h = await createLocalSimHttpHarness({ autoEvaluateOnSubmit: true });

    // Check atomicRollSupported capability on LOCAL_SIM
    const acct = await h.reqJson('GET', '/api/v1/exec/account');
    expect(acct.body['atomicRollSupported']).toBe(true);

    // Setup open 2-lot NVDA Bull Put Dec 114/110
    h.setUnderlyingQuote('NVDA', 120);
    h.setOptionQuote('NVDA261218P00114000', 1.20, 1.24);
    h.setOptionQuote('NVDA261218P00110000', 0.44, 0.48);
    h.setOptionQuote('NVDA270115P00114000', 2.36, 2.40);
    h.setOptionQuote('NVDA270115P00110000', 1.18, 1.22);

    const openPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 2,
      legs: [
        { symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA261218P00110000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '0.72',
    });
    const strategyId = String(openPrev.body['strategyId']);
    await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: openPrev.body['previewToken'],
      confirmEnv: 'PAPER',
    });

    // Atomic 4-leg ROLL Out Dec -> Jan for natural net credit:
    // Close Dec: buy 114P @1.24, sell 110P @0.44 -> +0.80 debit
    // Open Jan: sell 114P @2.36, buy 110P @1.22 -> -1.14 credit
    // Net roll natural = -0.34 credit
    const rollPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'ROLL',
      strategyId,
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 2,
      legs: [
        { symbol: 'NVDA261218P00114000', side: 'buy', ratioQty: 1 },
        { symbol: 'NVDA261218P00110000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00114000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00110000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '0.34',
    });
    expect(rollPrev.status).toBe(200);
    expect(rollPrev.body['isValid']).toBe(true);
    const resolvedLegs = rollPrev.body['resolvedLegs'] as readonly Record<string, unknown>[];
    expect(resolvedLegs.map((l) => l['positionIntent'])).toEqual([
      'buy_to_close',
      'sell_to_close',
      'sell_to_open',
      'buy_to_open',
    ]);

    const rollSub = await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: rollPrev.body['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(rollSub.status).toBe(200);
    expect(rollSub.body['status']).toBe('filled');

    // Verify Dec lots closed, Jan lots open, and strategy legs migrated cleanly
    const openLots = h.store.listPositionLots({ venue: 'LOCAL_SIM', status: 'OPEN' });
    expect(openLots.map((l) => l.symbol).sort()).toEqual([
      'NVDA270115P00110000',
      'NVDA270115P00114000',
    ]);
    const updatedStrat = h.store.getStrategy(strategyId);
    expect(updatedStrat?.openQty).toBe(2);
    expect(updatedStrat?.legs.map((l) => l.symbol).sort()).toEqual([
      'NVDA270115P00110000',
      'NVDA270115P00114000',
    ]);

    // Verify EVEN ($0.00) roll strike shift works cleanly
    h.setOptionQuote('NVDA270115P00114000', 2.36, 2.40);
    h.setOptionQuote('NVDA270115P00110000', 1.18, 1.22);
    h.setOptionQuote('NVDA270115P00113000', 2.00, 2.04);
    h.setOptionQuote('NVDA270115P00109000', 0.74, 0.78);
    // Natural: +2.40 - 1.18 - 2.00 + 0.78 = 0.00 EVEN!
    const evenRollPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'ROLL',
      strategyId,
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 2,
      legs: [
        { symbol: 'NVDA270115P00114000', side: 'buy', ratioQty: 1 },
        { symbol: 'NVDA270115P00110000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00113000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00109000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'DEBIT',
      limitPriceAbs: '0.00',
    });
    expect(evenRollPrev.status).toBe(200);
    expect(evenRollPrev.body['isValid']).toBe(true);

    // Switch to ALPACA_PAPER and confirm atomicRollSupported=false & ROLL returns 409
    const switchAlpaca = await h.reqJson('POST', '/api/v1/exec/session/venue', { venue: 'ALPACA_PAPER' });
    expect(switchAlpaca.status).toBe(200);
    const alpacaAcct = await h.reqJson('GET', '/api/v1/exec/account');
    expect(alpacaAcct.body['atomicRollSupported']).toBe(false);
    const alpacaRoll = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'ROLL',
      strategyId,
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 2,
      legs: [
        { symbol: 'NVDA270115P00114000', side: 'buy', ratioQty: 1 },
        { symbol: 'NVDA270115P00110000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00113000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00109000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '0.10',
    });
    expect(alpacaRoll.status).toBe(409);
    expect(alpacaRoll.body['code']).toBe('ATOMIC_ROLL_UNSUPPORTED_ON_VENUE');
  });

  it('4. Routes atomic 4-leg ROLL and auto-armed stagedExitRule cleanly through IBKR_PAPER sidecar', async () => {
    const sidecar = await startMockIbkrSidecar();
    const ibkrAdapter = new IbkrBrokerAdapter({
      venue: 'IBKR_PAPER',
      baseUrl: sidecar.baseUrl,
    });
    const h = await createLocalSimHttpHarness({
      ibkrPaper: ibkrAdapter,
      defaultVenue: 'IBKR_PAPER',
    });

    h.setUnderlyingQuote('NVDA', 120);
    h.setOptionQuote('NVDA261218P00114000', 1.20, 1.24);
    h.setOptionQuote('NVDA261218P00110000', 0.44, 0.48);
    h.setOptionQuote('NVDA270115P00114000', 2.36, 2.40);
    h.setOptionQuote('NVDA270115P00110000', 1.18, 1.22);

    // Seed matching IBKR strategy in ExecStoreV2
    h.store.upsertStrategy({
      strategyId: 'ibkr-nvda-1',
      venue: 'IBKR_PAPER',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      multiplier: 100,
      openQty: 2,
      openNetDebitMicros: -1_200_000n,
      realizedPnlMicros: 0n,
      status: 'OPEN',
      legs: [
        { symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
        { symbol: 'NVDA261218P00110000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
      ],
      openedAtUtcMs: Date.parse('2026-12-10T15:00:00Z'),
      updatedAtUtcMs: Date.parse('2026-12-10T15:00:00Z'),
    });

    const rollPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'ROLL',
      strategyId: 'ibkr-nvda-1',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 2,
      legs: [
        { symbol: 'NVDA261218P00114000', side: 'buy', ratioQty: 1 },
        { symbol: 'NVDA261218P00110000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00114000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00110000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '0.34',
    });
    expect(rollPrev.status).toBe(200);
    expect(rollPrev.body['isValid']).toBe(true);

    const rollSub = await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: rollPrev.body['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(rollSub.status).toBe(200);
    expect(sidecar.submittedPayloads).toHaveLength(1);
    const bagPayload = sidecar.submittedPayloads[0] as Record<string, unknown>;
    expect(bagPayload['nonGuaranteed']).toBe(false);
    expect(bagPayload['limitNetDebitMicros']).toBe('-340000');
    expect((bagPayload['legs'] as readonly Record<string, unknown>[]).map((l) => l['positionIntent'])).toEqual([
      'buy_to_close',
      'sell_to_close',
      'sell_to_open',
      'buy_to_open',
    ]);

    // Also test IBKR OPEN with stagedExitRule -> arms in rules_v2 on WS FILLED event
    const openPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 1,
      legs: [
        { symbol: 'NVDA270115P00114000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA270115P00110000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '1.14',
      stagedExitRule: {
        ruleId: 'ibkr-auto-bracket',
        enabled: true,
        mode: 'ALERT_ONLY',
        ruleKind: 'BRACKET',
        triggerMode: 'COMBO_MARK',
        tpCloseDebitAbs: '0.55',
        slCloseDebitAbs: '2.20',
      },
    });
    expect(openPrev.body['isValid']).toBe(true);
    const openSub = await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: openPrev.body['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(openSub.status).toBe(200);
    const openOrderId = String(openSub.body['orderId']);
    expect(h.store.getRuleV2('ibkr-auto-bracket')).toBeUndefined();

    // Wait briefly for WS listener connection then broadcast FILLED
    await new Promise((r) => setTimeout(r, 80));
    sidecar.broadcast({
      type: 'orderStatus',
      venue: 'IBKR_PAPER',
      occurredAtUtcMs: Date.now(),
      data: {
        orderId: openOrderId,
        clientOrderId: String(openSub.body['clientOrderId']),
        venueOrderId: '5001',
        state: 'FILLED',
        qty: 1,
        filledQty: 1,
        remainingQty: 0,
        avgFillNetDebitMicros: '-1140000',
        revision: 2,
        updatedAtUtcMs: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    const ibkrRule = h.store.getRuleV2('ibkr-auto-bracket');
    expect(ibkrRule).toBeDefined();
    expect(ibkrRule?.venue).toBe('IBKR_PAPER');
    expect(ibkrRule?.status).toBe('ARMED');
  });

  it('5. Serves GET /api/v1/exec/portfolio/analytics strictly from memory (0 external HTTP calls), supports ?mutedIds= and honest NaN -> null for missing beta', async () => {
    const h = await createLocalSimHttpHarness({ autoEvaluateOnSubmit: true });
    h.setUnderlyingQuote('SPY', 600);
    h.setUnderlyingQuote('NVDA', 120);
    h.setUnderlyingQuote('IREN', 14.5);
    h.setOratsCore('SPY', { betaToSpy: 1.0, stockPrice: 600 });
    h.setOratsCore('NVDA', { betaToSpy: 1.75, stockPrice: 120 });
    // Intentionally omit betaToSpy for IREN (must stay NaN -> null on SPY spot shocks)

    h.setOptionQuote('NVDA261218P00114000', 1.60, 1.64, 40, 40, 0.42);
    h.setOptionQuote('NVDA261218P00110000', 0.44, 0.48, 40, 40, 0.44);
    h.setOptionQuote('IREN261218C00015000', 0.80, 0.84, 40, 40, 0.85);

    // Open NVDA Bull Put (2 lots)
    const nvdaPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'NVDA',
      qty: 2,
      legs: [
        { symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1 },
        { symbol: 'NVDA261218P00110000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '1.12',
    });
    await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: nvdaPrev.body['previewToken'],
      confirmEnv: 'PAPER',
    });

    // Open IREN Long Call (1 lot, missing betaToSpy)
    const irenPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'CUSTOM_DEFINED',
      underlying: 'IREN',
      qty: 1,
      legs: [{ symbol: 'IREN261218C00015000', side: 'buy', ratioQty: 1 }],
      priceType: 'DEBIT',
      limitPriceAbs: '0.84',
    });
    await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: irenPrev.body['previewToken'],
      confirmEnv: 'PAPER',
    });

    // Tighten NVDA quote so it enters harvest zone (>70% captured)
    h.setOptionQuote('NVDA261218P00114000', 0.30, 0.34, 40, 40, 0.38);
    h.setOptionQuote('NVDA261218P00110000', 0.08, 0.12, 40, 40, 0.40);

    const analyticsPartial = await h.reqJson('GET', '/api/v1/exec/portfolio/analytics');
    expect(analyticsPartial.status).toBe(200);
    expect(h.fetchFallbackSpy).not.toHaveBeenCalled();

    const stressPartial = analyticsPartial.body['stressMatrix'] as Record<string, unknown>;
    expect(stressPartial['coverageStatus']).toBe('PARTIAL');
    expect(stressPartial['missingBetaSymbols']).toEqual(['IREN261218C00015000']);
    const cellsPartial = stressPartial['cells'] as readonly Record<string, unknown>[];
    expect(cellsPartial).toHaveLength(28); // 7 SPY shocks x 4 IV shocks
    const nonZeroSpotCell = cellsPartial.find((c) => c['spyShockPct'] === -0.03 && c['ivShockPts'] === 0);
    expect(nonZeroSpotCell?.['totalPnlUsd']).toBeNull();
    expect(typeof nonZeroSpotCell?.['coveredPnlUsd']).toBe('number');

    const harvest = analyticsPartial.body['thetaHarvest'] as readonly Record<string, unknown>[];
    expect(harvest.length).toBeGreaterThanOrEqual(1);
    expect(harvest[0]?.['signal']).toBe('HARVEST_NOW');

    const riskBudget = analyticsPartial.body['riskBudget'] as Record<string, unknown>;
    expect(typeof riskBudget['openDefinedRiskPctOfNlv']).toBe('number');
    expect(riskBudget['byDteBucket']).toBeDefined();

    // Mute the IREN lot -> coverage becomes COMPLETE and totalPnlUsd becomes finite!
    const irenLot = h.store
      .listPositionLots({ venue: 'LOCAL_SIM', status: 'OPEN' })
      .find((l) => l.underlying === 'IREN');
    expect(irenLot).toBeDefined();
    const analyticsMuted = await h.reqJson(
      'GET',
      `/api/v1/exec/portfolio/analytics?mutedIds=${encodeURIComponent(irenLot?.lotId ?? '')}`,
    );
    expect(analyticsMuted.status).toBe(200);
    const stressComplete = analyticsMuted.body['stressMatrix'] as Record<string, unknown>;
    expect(stressComplete['coverageStatus']).toBe('COMPLETE');
    const cellsComplete = stressComplete['cells'] as readonly Record<string, unknown>[];
    const shockComplete = cellsComplete.find((c) => c['spyShockPct'] === -0.03 && c['ivShockPts'] === 0);
    expect(typeof shockComplete?.['totalPnlUsd']).toBe('number');
    expect(h.fetchFallbackSpy).not.toHaveBeenCalled();
  });

  it('6. Executes atomic 4-leg Iron Condor untested Put Wing roll on LOCAL_SIM (staggered expiry Reg-T margin & lot accounting)', async () => {
    const h = await createLocalSimHttpHarness({ autoEvaluateOnSubmit: true });
    h.setUnderlyingQuote('SPY', 600);
    // Open 2-lot Dec Iron Condor: Put 585/580 + Call 615/620
    h.setOptionQuote('SPY261218P00585000', 1.50, 1.54);
    h.setOptionQuote('SPY261218P00580000', 0.68, 0.72);
    h.setOptionQuote('SPY261218C00615000', 1.40, 1.44);
    h.setOptionQuote('SPY261218C00620000', 0.58, 0.62);
    // Jan Put Wing target: 585/580
    h.setOptionQuote('SPY270115P00585000', 2.80, 2.84);
    h.setOptionQuote('SPY270115P00580000', 1.66, 1.70);

    // Open natural credit = -1.50 + 0.72 - 1.40 + 0.62 = -1.56
    const openIc = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'IRON_CONDOR',
      underlying: 'SPY',
      qty: 2,
      legs: [
        { symbol: 'SPY261218P00580000', side: 'buy', ratioQty: 1 },
        { symbol: 'SPY261218P00585000', side: 'sell', ratioQty: 1 },
        { symbol: 'SPY261218C00615000', side: 'sell', ratioQty: 1 },
        { symbol: 'SPY261218C00620000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '1.56',
    });
    expect(openIc.body['isValid']).toBe(true);
    const strategyId = String(openIc.body['strategyId']);
    const openSub = await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: openIc.body['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(openSub.body['status']).toBe('filled');

    // Atomic 4-leg ROLL of Put Wing Dec -> Jan (Call Wing stays open in Dec):
    // Close Dec Put Wing: buy 585P @1.54, sell 580P @0.68 -> +0.86 debit
    // Open Jan Put Wing: sell 585P @2.80, buy 580P @1.70 -> -1.10 credit
    // Net roll natural credit = -0.24
    const rollWing = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'ROLL',
      strategyId,
      strategyType: 'IRON_CONDOR',
      underlying: 'SPY',
      qty: 2,
      legs: [
        { symbol: 'SPY261218P00585000', side: 'buy', ratioQty: 1 },
        { symbol: 'SPY261218P00580000', side: 'sell', ratioQty: 1 },
        { symbol: 'SPY270115P00585000', side: 'sell', ratioQty: 1 },
        { symbol: 'SPY270115P00580000', side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '0.24',
    });
    expect(rollWing.status).toBe(200);
    expect(rollWing.body['isValid']).toBe(true);

    const rollSub = await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: rollWing.body['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(rollSub.status).toBe(200);
    expect(rollSub.body['status']).toBe('filled');

    // Strategy now holds staggered Jan Put Wing + Dec Call Wing (4 legs), both wings defined-risk
    const updatedStrat = h.store.getStrategy(strategyId);
    expect(updatedStrat?.openQty).toBe(2);
    expect(updatedStrat?.legs.map((l) => l.symbol).sort()).toEqual([
      'SPY261218C00615000',
      'SPY261218C00620000',
      'SPY270115P00580000',
      'SPY270115P00585000',
    ]);
    // Under FINRA 4210 staggered expiries: Put Wing ($5*200 = $1000) + Call Wing ($5*200 = $1000) = $2000 margin req
    const acct = await h.broker.getAccount();
    expect(acct.initialMarginReqMicros).toBe(2_000_000_000n);
  });

  it('7. Arms and triggers signed negative tpCloseNetDebit/slCloseNetDebit staged bracket on Debit Vertical spread', async () => {
    const h = await createLocalSimHttpHarness({ autoEvaluateOnSubmit: true });
    h.setUnderlyingQuote('AAPL', 220);
    h.setOptionQuote('AAPL261218C00220000', 4.40, 4.44);
    h.setOptionQuote('AAPL261218C00225000', 2.20, 2.24);
    // Bull Call Debit 220/225: buy 220C @4.44, sell 225C @2.20 -> natural debit = +2.24
    const openPrev = await h.reqJson('POST', '/api/v1/exec/preview', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_CALL_DEBIT',
      underlying: 'AAPL',
      qty: 2,
      legs: [
        { symbol: 'AAPL261218C00220000', side: 'buy', ratioQty: 1 },
        { symbol: 'AAPL261218C00225000', side: 'sell', ratioQty: 1 },
      ],
      priceType: 'DEBIT',
      limitPriceAbs: '2.24',
      stagedExitRule: {
        ruleId: 'debit-bracket-tp-sl',
        enabled: true,
        mode: 'SEMI_AUTO',
        ruleKind: 'BRACKET',
        triggerMode: 'COMBO_MARK',
        tpCloseNetDebit: '-3.40',
        slCloseNetDebit: '-1.05',
        debounceMs: 0,
      },
    });
    expect(openPrev.status).toBe(200);
    expect(openPrev.body['isValid']).toBe(true);
    expect(openPrev.body['stagedExitRulesCount']).toBe(1);

    const openSub = await h.reqJson('POST', '/api/v1/exec/submit', {
      previewToken: openPrev.body['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(openSub.body['status']).toBe('filled');
    const armed = h.store.getRuleV2('debit-bracket-tp-sl');
    expect(armed?.tpCloseDebitMicros).toBe(-3_400_000n);
    expect(armed?.slCloseDebitMicros).toBe(-1_050_000n);

    const events: Record<string, unknown>[] = [];
    const unsub = h.service.subscribe((ev) => events.push(ev as unknown as Record<string, unknown>));
    cleanups.push(unsub);

    // Underlying rallies -> closing debit spread receives credit -3.50 (<= -3.40 TP target!)
    // Close: sell 220C @5.90, buy 225C @2.40 -> close net debit = -3.50
    h.setOptionQuote('AAPL261218C00220000', 5.90, 5.94);
    h.setOptionQuote('AAPL261218C00225000', 2.36, 2.40);
    await h.service.tickSyntheticWatcher(Date.parse('2026-12-11T15:40:00Z'));

    const triggered = events.find((e) => e['type'] === 'rule_triggered' && e['ruleId'] === 'debit-bracket-tp-sl');
    expect(triggered).toBeDefined();
    expect(triggered?.['branch']).toBe('TP');
    const trigPreview = triggered?.['preview'] as Record<string, unknown> | null;
    expect(trigPreview?.['priceType']).toBe('CREDIT');
    expect(trigPreview?.['action']).toBe('CLOSE');
    expect(trigPreview?.['qty']).toBe(2);
  });
});
