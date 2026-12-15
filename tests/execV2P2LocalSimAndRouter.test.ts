import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type {
  BrokerOrderStatusResult,
  ContractDescriptor,
  Micros,
  NormalizedOrderIntent,
} from '../src/core/execution/brokerContract.js';
import { formatMicrosToDecimal, parseDecimalToMicros } from '../src/core/execution/decimalMicros.js';
import type { ExecWsEventDto } from '../src/core/execution/types.js';
import type { LiveOptionQuoteSnapshot } from '../src/core/opraOptionIntegrity.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { ExecStoreV2 } from '../src/server/execution/execStoreV2.js';
import type { AlpacaBrokerClient } from '../src/server/execution/alpacaBrokerClient.js';
import { loadAlpacaConfig } from '../src/server/execution/alpacaConfig.js';
import type { AlpacaPricingService } from '../src/server/execution/alpacaPricingService.js';
import { createDefaultExecutionService, ExecutionService } from '../src/server/execution/executionService.js';
import { JournalStore } from '../src/server/execution/journalStore.js';
import {
  LivePricingService,
  type LivePricingRuntimePort,
  type LiveSnapshotFallbackResponse,
  type LiveUnderlyingQuoteObservation,
} from '../src/server/execution/livePricingService.js';
import { ExpirationRiskDaemon, type ExDivCalendarEntry } from '../src/server/execution/sim/expirationDaemon.js';
import {
  defaultOptionContractDescriptor,
  LocalSimBroker,
  OPENING_AUCTION_GUARD_MESSAGE,
} from '../src/server/execution/sim/localSimBroker.js';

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

interface MockFeedHarness {
  readonly runtime: MarketRuntime;
  readonly store: ExecStoreV2;
  readonly pricing: LivePricingService;
  readonly broker: LocalSimBroker;
  readonly optionQuotes: Map<string, LiveOptionQuoteSnapshot>;
  readonly underlyingQuotes: Map<string, LiveUnderlyingQuoteObservation>;
  setNowMs: (ms: number) => void;
  advanceMs: (deltaMs: number) => void;
  getNowMs: () => number;
  setOptionQuote: (
    symbol: string,
    bid: number,
    ask: number,
    bidSize: number,
    askSize: number,
    tradeCountDelta?: number,
  ) => void;
  setUnderlyingQuote: (symbol: string, price: number) => void;
}

function createHarness(options: {
  readonly initialNowMs?: number;
  readonly seed?: number;
  readonly latencyMs?: number;
  readonly initialCashMicros?: Micros;
  readonly allowOpeningWindowForTest?: boolean;
  readonly descriptorOverrides?: Readonly<Record<string, Partial<ContractDescriptor>>>;
  readonly getLegTradeCount60s?: (symbol: string, nowUtcMs: number) => number | null | undefined;
} = {}): MockFeedHarness {
  let nowMs = options.initialNowMs ?? Date.parse('2026-12-15T15:00:00Z'); // 10:00 ET weekday
  const hrStart = 10_000_000_000n;
  const startWall = nowMs;
  const optionQuotes = new Map<string, LiveOptionQuoteSnapshot>();
  const underlyingQuotes = new Map<string, LiveUnderlyingQuoteObservation>();
  const runtime = new MarketRuntime({ apiKey: '', enableWs: false, nowMsFn: () => nowMs });
  const store = new ExecStoreV2(':memory:');
  cleanups.push(() => {
    store.close();
  });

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
      seed: options.seed ?? 20261215,
      latencyMs: options.latencyMs ?? 250,
      initialCashMicros: options.initialCashMicros ?? 10_000_000_000n,
      allowOpeningWindowForTest: options.allowOpeningWindowForTest ?? false,
      maxQuoteAgeMs: 60_000,
    },
    contractDescriptorResolver: (sym) => {
      const base = defaultOptionContractDescriptor(sym);
      const override = options.descriptorOverrides?.[base.symbol];
      return override === undefined ? base : { ...base, ...override };
    },
    ...(options.getLegTradeCount60s !== undefined
      ? { getLegTradeCount60s: options.getLegTradeCount60s }
      : {}),
  });

  const setOptionQuote = (
    symbol: string,
    bid: number,
    ask: number,
    bidSize: number,
    askSize: number,
    tradeCountDelta = 0,
  ): void => {
    const opra = toOpra(symbol);
    const prev = optionQuotes.get(opra);
    const nextTradeCount = (prev?.tradeCount ?? 0) + tradeCountDelta;
    const isZeroBid = bid === 0;
    optionQuotes.set(opra, {
      symbol: opra,
      underlying: defaultOptionContractDescriptor(symbol).underlying,
      time: Math.floor(nowMs / 1_000),
      bid,
      ask,
      mid: isZeroBid ? null : 0.5 * (bid + ask),
      last: ask,
      size: askSize,
      bidSize: isZeroBid ? 0 : bidSize,
      askSize,
      quoteTimestampMs: nowMs,
      quoteTimestamp: Math.floor(nowMs / 1_000),
      quoteSeq: (prev?.quoteSeq ?? 0) + 1,
      quoteQuality: isZeroBid ? 'ONE_SIDED_ZERO_BID' : bid === ask ? 'LOCKED_QUOTE' : 'VALID_TWO_SIDED',
      tradeTimestampMs: nowMs,
      tradeTimestamp: Math.floor(nowMs / 1_000),
      tradeVolume: (prev?.tradeVolume ?? 0) + tradeCountDelta,
      tradeCount: nextTradeCount,
    });
  };

  const setUnderlyingQuote = (symbol: string, price: number): void => {
    underlyingQuotes.set(symbol.trim().toUpperCase(), {
      symbol: symbol.trim().toUpperCase(),
      price,
      asOfUtcMs: nowMs,
    });
  };

  return {
    runtime,
    store,
    pricing,
    broker,
    optionQuotes,
    underlyingQuotes,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    getNowMs: () => nowMs,
    setOptionQuote,
    setUnderlyingQuote,
  };
}

async function run500CycleReplay(): Promise<{
  readonly cashBalanceMicros: bigint;
  readonly realizedPnlMicros: bigint;
  readonly totalFeesMicros: bigint;
  readonly driftMicros: bigint;
  readonly fillSignatures: readonly string[];
  readonly pinnedCountAfter: number;
  readonly openReserveAfter: bigint;
  readonly initMarginAfter: bigint;
  readonly maintMarginAfter: bigint;
  readonly modifiedFillFeeCommissionMicros: bigint;
}> {
  const h = createHarness({
    initialNowMs: Date.parse('2026-12-15T15:00:00Z'), // 10:00 ET
    seed: 987654321,
    latencyMs: 250,
    initialCashMicros: 10_000_000_000n,
  });

  // Setup contracts: debit vertical, credit vertical, and Iron Condor with ONE_SIDED_ZERO_BID wing
  const debLong = 'SPY261218C00600000';
  const debShort = 'SPY261218C00605000';
  const credShort = 'SPY261218P00595000';
  const credLong = 'SPY261218P00590000';
  const icPutLong = 'QQQ261218P00500000';
  const icPutShort = 'QQQ261218P00505000';
  const icCallShort = 'QQQ261218C00525000';
  const icCallLong = 'QQQ261218C00530000';

  const feedSymbols = [
    debLong,
    debShort,
    credShort,
    credLong,
    icPutLong,
    icPutShort,
    icCallShort,
    icCallLong,
  ];

  const markMap = (): {
    optionMidBySymbol: ReadonlyMap<string, Micros>;
    stockSpotBySymbol: ReadonlyMap<string, Micros>;
  } => {
    const optionMidBySymbol = new Map<string, Micros>();
    for (const sym of feedSymbols) {
      const snap = h.optionQuotes.get(toOpra(sym));
      if (snap !== undefined && snap.bid !== null && snap.ask !== null) {
        const midVal = snap.bid === 0 ? 0 : 0.5 * (snap.bid + snap.ask);
        const m = parseDecimalToMicros(midVal.toFixed(6));
        if (m !== null) optionMidBySymbol.set(sym, m);
      }
    }
    const stockSpotBySymbol = new Map<string, Micros>();
    for (const [k, v] of h.underlyingQuotes.entries()) {
      if (v.price !== null) {
        const m = parseDecimalToMicros(v.price.toFixed(6));
        if (m !== null) stockSpotBySymbol.set(k, m);
      }
    }
    return { optionMidBySymbol, stockSpotBySymbol };
  };

  const assertZeroDrift = (cycle: number): void => {
    const report = h.broker.computeAccountingLedgerReport(markMap());
    expect(report.driftMicros, `0n drift violated at cycle ${String(cycle)}`).toBe(0n);
  };

  h.setUnderlyingQuote('SPY', 602.0);
  h.setUnderlyingQuote('QQQ', 515.0);

  const seedInitialQuotes = (tradeDelta: number): void => {
    h.setOptionQuote(debLong, 3.4, 3.5, 25, 25, tradeDelta);
    h.setOptionQuote(debShort, 1.35, 1.45, 25, 25, tradeDelta);
    h.setOptionQuote(credShort, 1.85, 1.95, 20, 20, tradeDelta);
    h.setOptionQuote(credLong, 0.7, 0.8, 20, 20, tradeDelta);
    h.setOptionQuote(icPutLong, 0.3, 0.4, 15, 15, tradeDelta);
    h.setOptionQuote(icPutShort, 1.1, 1.2, 15, 15, tradeDelta);
    h.setOptionQuote(icCallShort, 0.0, 0.05, 0, 40, tradeDelta); // ONE_SIDED_ZERO_BID wing
    h.setOptionQuote(icCallLong, 0.1, 0.15, 15, 15, tradeDelta);
  };
  seedInitialQuotes(10);

  let ordDebitStatus: BrokerOrderStatusResult | undefined;
  let ordCreditStatus: BrokerOrderStatusResult | undefined;
  let ordIcStatus: BrokerOrderStatusResult | undefined;
  let partialModifyApplied = false;
  let modifiedFillFeeCommissionMicros = 0n;

  for (let cycle = 1; cycle <= 500; cycle += 1) {
    h.advanceMs(200);
    // Keep OPRA quotes fresh with deterministic small oscillation
    const wobble = (cycle % 5 === 0 ? 0.02 : cycle % 3 === 0 ? -0.01 : 0);
    // Preserve askSize = 1 on debLong until ord-rep-deb triggers partial fill & replacement
    const debLongAskSize = ordDebitStatus !== undefined && !partialModifyApplied ? 1 : 25;
    h.setOptionQuote(debLong, 3.4 + wobble, 3.5 + wobble, 25, debLongAskSize, 1);
    h.setOptionQuote(debShort, 1.35, 1.45, 25, 25, 1);
    h.setOptionQuote(credShort, 1.85, 1.95, 20, 20, 1);
    h.setOptionQuote(credLong, 0.7, 0.8, 20, 20, 1);
    h.setOptionQuote(icPutLong, 0.3, 0.4, 15, 15, 1);
    h.setOptionQuote(icPutShort, 1.1, 1.2, 15, 15, 1);
    h.setOptionQuote(icCallShort, 0.0, 0.05, 0, 40, 1);
    h.setOptionQuote(icCallLong, 0.1, 0.15, 15, 15, 1);

    if (cycle === 1) {
      // Order 1: Debit spread qty=3 where q_avail initially=1 -> triggers partial fill, then we replace remainder!
      h.setOptionQuote(debLong, 3.4, 3.5, 25, 1, 1); // askSize=1 -> Q_avail=1 for partial fill
      const debitIntent: NormalizedOrderIntent = {
        orderId: 'ord-rep-deb',
        clientOrderId: 'cli-rep-deb',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-rep-deb',
        action: 'OPEN',
        underlying: 'SPY',
        qty: 3,
        legs: [
          { symbol: debLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
          { symbol: debShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
        ],
        limitNetDebitMicros: 2_200_000n, // aggressively marketable >= P_nat ($2.15)
        timeInForce: 'DAY',
        routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
        submittedAtUtcMs: h.getNowMs(),
      };
      ordDebitStatus = await h.broker.submitOrder(debitIntent);
      expect(ordDebitStatus.state).toBe('WORKING');
      expect(h.runtime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(2);
    }

    // Wait >= 250ms latency before cycle 3 fills partial qty=1 on ord-rep-deb
    if (cycle >= 2 && cycle <= 10 && !partialModifyApplied) {
      const prevFills = h.store.listFillsByOrder('ord-rep-deb').length;
      await h.broker.evaluateWorkingOrders(h.getNowMs());
      const st = await h.broker.getOrderStatus('ord-rep-deb');
      if (st.state === 'PARTIALLY_FILLED') {
        partialModifyApplied = true;
        expect(st.filledQty).toBe(1);
        // Widen askSize and modify remaining 2 contracts
        h.setOptionQuote(debLong, 3.4, 3.5, 25, 25, 1);
        const rep = await h.broker.replaceOrder('ord-rep-deb', { limitNetDebitMicros: 2_250_000n });
        expect(rep.revision).toBe(2);
        // Next pulse (>= 250ms later) fills remainder cleanly and triggers re-floored commission ($1.00 min * 2 legs)
        h.advanceMs(300);
        await h.broker.evaluateWorkingOrders(h.getNowMs());
        const fillsAfter = h.store.listFillsByOrder('ord-rep-deb');
        expect(fillsAfter.length).toBeGreaterThan(prevFills);
        const lastFill = fillsAfter.at(-1);
        expect(lastFill).toBeDefined();
        modifiedFillFeeCommissionMicros = lastFill?.fees.commissionBaseMicros ?? 0n;
        // 2 contracts * $0.65/ct = $1.30/leg, or check >= 2_000_000n ($1.00 * 2 legs independent re-floor!)
        expect(modifiedFillFeeCommissionMicros).toBeGreaterThanOrEqual(2_000_000n);
      }
    }

    if (cycle === 50) {
      // Order 2: Bull Put Credit Spread
      const creditIntent: NormalizedOrderIntent = {
        orderId: 'ord-rep-cred',
        clientOrderId: 'cli-rep-cred',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-rep-cred',
        action: 'OPEN',
        underlying: 'SPY',
        qty: 2,
        legs: [
          { symbol: credShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
          { symbol: credLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        ],
        limitNetDebitMicros: -1_000_000n, // natural close/open at P_nat (-$1.05 credit) -> limit -1.00 >= -1.05 fills!
        timeInForce: 'DAY',
        routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'CONSERVATIVE_TAKER' },
        submittedAtUtcMs: h.getNowMs(),
      };
      ordCreditStatus = await h.broker.submitOrder(creditIntent);
      expect(ordCreditStatus.state).toBe('WORKING');
    }

    if (cycle === 100) {
      // Order 3: 4-leg Iron Condor where Short Call is ONE_SIDED_ZERO_BID (`bid=0, bs=0, ask=0.05`)
      // Note opening at conservative price (`sell credPut 1.10/0.40 -> -0.70`, `sell icCallShort 0.00/0.15 -> +0.15` => P_nat=-0.55)
      const icIntent: NormalizedOrderIntent = {
        orderId: 'ord-rep-ic',
        clientOrderId: 'cli-rep-ic',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-rep-ic',
        action: 'OPEN',
        underlying: 'QQQ',
        qty: 1,
        legs: [
          { symbol: icPutLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
          { symbol: icPutShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
          { symbol: icCallShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
          { symbol: icCallLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        ],
        limitNetDebitMicros: -500_000n,
        timeInForce: 'DAY',
        routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PASSIVE_MAKER' },
        submittedAtUtcMs: h.getNowMs(),
      };
      ordIcStatus = await h.broker.submitOrder(icIntent);
      expect(ordIcStatus.state).toBe('WORKING');
    }

    // Close all 3 strategies systematically late in replay (cycles 350, 400, 450)
    if (cycle === 350) {
      await h.broker.submitOrder({
        orderId: 'ord-close-deb',
        clientOrderId: 'cli-close-deb',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-rep-deb',
        action: 'CLOSE',
        underlying: 'SPY',
        qty: 3,
        legs: [
          { symbol: debLong, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_close' },
          { symbol: debShort, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_close' },
        ],
        limitNetDebitMicros: -1_800_000n, // natural close credit is -(3.40 - 1.45) = -1.95
        timeInForce: 'DAY',
        routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
        submittedAtUtcMs: h.getNowMs(),
      });
    }

    if (cycle === 400) {
      await h.broker.submitOrder({
        orderId: 'ord-close-cred',
        clientOrderId: 'cli-close-cred',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-rep-cred',
        action: 'CLOSE',
        underlying: 'SPY',
        qty: 2,
        legs: [
          { symbol: credShort, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_close' },
          { symbol: credLong, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_close' },
        ],
        limitNetDebitMicros: 1_300_000n, // P_nat = 1.95 - 0.70 = 1.25; +eps_slip 0.02 = 1.27
        timeInForce: 'DAY',
        routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
        submittedAtUtcMs: h.getNowMs(),
      });
    }

    if (cycle === 450) {
      await h.broker.submitOrder({
        orderId: 'ord-close-ic',
        clientOrderId: 'cli-close-ic',
        venue: 'LOCAL_SIM',
        strategyId: 'strat-rep-ic',
        action: 'CLOSE',
        underlying: 'QQQ',
        qty: 1,
        legs: [
          { symbol: icPutLong, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_close' },
          { symbol: icPutShort, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_close' },
          { symbol: icCallShort, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_close' },
          { symbol: icCallLong, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_close' },
        ],
        limitNetDebitMicros: 1_100_000n,
        timeInForce: 'DAY',
        routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
        submittedAtUtcMs: h.getNowMs(),
      });
    }

    await h.broker.evaluateWorkingOrders(h.getNowMs());
    assertZeroDrift(cycle);
  }

  expect(partialModifyApplied).toBe(true);
  const report = h.broker.computeAccountingLedgerReport(markMap());
  const acct = await h.broker.getAccount();
  const fills = h.store.listFills('LOCAL_SIM');
  return {
    cashBalanceMicros: report.cashBalanceMicros,
    realizedPnlMicros: report.realizedPnlMicros,
    totalFeesMicros: report.totalFeesMicros,
    driftMicros: report.driftMicros,
    fillSignatures: fills.map(
      (f) => `${f.orderId}:${String(f.filledQty)}:${f.fillNetDebitMicros.toString()}:${f.fees.totalFeeMicros.toString()}`,
    ),
    pinnedCountAfter: h.runtime.getPinnedOptionContractsSnapshot().pinnedCount,
    openReserveAfter: acct.openOrderReserveMicros,
    initMarginAfter: acct.initialMarginReqMicros,
    maintMarginAfter: acct.maintenanceMarginReqMicros,
    modifiedFillFeeCommissionMicros,
  };
}

describe('EXEC-V2-P2 — LocalSimBroker, ExpirationRiskDaemon & Multi-Venue Router', () => {
  it('completes deterministic 500-cycle OPRA replay with exact 0n drift, ONE_SIDED_ZERO_BID IC close, and zero dangling pins', async () => {
    const run1 = await run500CycleReplay();
    const run2 = await run500CycleReplay();

    expect(run1).toEqual(run2);
    expect(run1.driftMicros).toBe(0n);
    expect(run1.pinnedCountAfter).toBe(0);
    expect(run1.openReserveAfter).toBe(0n);
    expect(run1.initMarginAfter).toBe(0n);
    expect(run1.maintMarginAfter).toBe(0n);
    expect(run1.totalFeesMicros).toBeGreaterThan(0n);
    expect(run1.fillSignatures.length).toBeGreaterThanOrEqual(7);
  });

  it('enforces 09:30-09:35 ET opening guard (OPEN blocked, CLOSE permitted), binary/non-standard rejection, and openOrderReserve isolation', async () => {
    // 14:32:00Z = 09:32:00 EST on Dec 15 2026
    const h = createHarness({
      initialNowMs: Date.parse('2026-12-15T14:32:00Z'),
      latencyMs: 0,
      initialCashMicros: 10_000_000_000n,
      descriptorOverrides: {
        BIN261218C00100000: { isBinary: true },
        ADJ261218C00100000: { isStandard: false, additionalUnderlyings: [{ ticker: 'XYZ', shares: 5 }] },
      },
    });
    h.setOptionQuote('SPY261218C00600000', 2.0, 2.2, 20, 20, 5);
    h.setOptionQuote('SPY261218C00605000', 0.8, 0.9, 20, 20, 5);

    const blockedOpen = await h.broker.submitOrder({
      orderId: 'ord-open-0932',
      clientOrderId: 'cli-open-0932',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: 'SPY261218C00600000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: 'SPY261218C00605000', side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 1_500_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(blockedOpen.state).toBe('REJECTED');
    expect(blockedOpen.error?.code).toBe('STALE_OR_MISSING_QUOTES');
    expect(blockedOpen.error?.message).toBe(OPENING_AUCTION_GUARD_MESSAGE);
    expect(h.runtime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(0);

    // Move to 09:36:00 ET -> OPEN allowed & openOrderReserve prevents two simultaneous large orders > $10k
    h.setNowMs(Date.parse('2026-12-15T14:36:00Z'));
    h.setOptionQuote('SPY261218C00600000', 6.0, 6.2, 20, 20, 5);
    h.setOptionQuote('SPY261218C00605000', 0.8, 0.9, 20, 20, 5);

    const openLarge1 = await h.broker.submitOrder({
      orderId: 'ord-open-r1',
      clientOrderId: 'cli-open-r1',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-r1',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 10,
      legs: [
        { symbol: 'SPY261218C00600000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: 'SPY261218C00605000', side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 5_500_000n, // $5,500 reserve + fees
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(openLarge1.state).toBe('WORKING');
    expect((await h.broker.getAccount()).openOrderReserveMicros).toBeGreaterThan(5_500_000_000n);

    const openLarge2 = await h.broker.submitOrder({
      orderId: 'ord-open-r2',
      clientOrderId: 'cli-open-r2',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 10,
      legs: [
        { symbol: 'SPY261218C00600000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: 'SPY261218C00605000', side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 5_500_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(openLarge2.state).toBe('REJECTED');
    expect(openLarge2.error?.code).toBe('INSUFFICIENT_BUYING_POWER');

    // Fill order 1 at 09:36:00 ET, then return to next day 09:32:00 ET -> CLOSE is permitted!
    await h.broker.evaluateWorkingOrders(h.getNowMs());
    expect((await h.broker.getOrderStatus('ord-open-r1')).state).toBe('FILLED');
    expect((await h.broker.getAccount()).openOrderReserveMicros).toBe(0n);

    h.setNowMs(Date.parse('2026-12-16T14:32:00Z')); // 09:32 ET next day
    h.setOptionQuote('SPY261218C00600000', 6.0, 6.2, 20, 20, 5);
    h.setOptionQuote('SPY261218C00605000', 0.8, 0.9, 20, 20, 5);

    const closeIn0932 = await h.broker.submitOrder({
      orderId: 'ord-close-0932',
      clientOrderId: 'cli-close-0932',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-r1',
      action: 'CLOSE',
      underlying: 'SPY',
      qty: 10,
      legs: [
        { symbol: 'SPY261218C00600000', side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_close' },
        { symbol: 'SPY261218C00605000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_close' },
      ],
      limitNetDebitMicros: -5_000_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(closeIn0932.state).toBe('WORKING');

    // Binary / non-standard contract rejected
    h.setNowMs(Date.parse('2026-12-16T15:10:00Z'));
    const binReject = await h.broker.submitOrder({
      orderId: 'ord-bin',
      clientOrderId: 'cli-bin',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'BIN',
      qty: 1,
      legs: [
        { symbol: 'BIN261218C00100000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
      ],
      limitNetDebitMicros: 500_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(binReject.state).toBe('REJECTED');
    expect(binReject.error?.code).toBe('NON_STANDARD_OR_BINARY_CONTRACT');

    const adjReject = await h.broker.submitOrder({
      orderId: 'ord-adj',
      clientOrderId: 'cli-adj',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'ADJ',
      qty: 1,
      legs: [
        { symbol: 'ADJ261218C00100000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
      ],
      limitNetDebitMicros: 500_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(adjReject.state).toBe('REJECTED');
    expect(adjReject.error?.code).toBe('NON_STANDARD_OR_BINARY_CONTRACT');

    // Verify DAY order stays open prior to 16:00 ET and expires cleanly at 16:00 ET, freeing reserve and pins
    const dayWaitOrd = await h.broker.submitOrder({
      orderId: 'ord-day-exp',
      clientOrderId: 'cli-day-exp',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: 'SPY261218C00600000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: 'SPY261218C00605000', side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 3_000_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(dayWaitOrd.state).toBe('WORKING');
    expect(h.runtime.getPinnedOptionContractsSnapshot().pinnedCount).toBeGreaterThanOrEqual(2);
    h.setNowMs(Date.parse('2026-12-16T21:00:00Z')); // 16:00:00 EST
    await h.broker.evaluateWorkingOrders(h.getNowMs());
    expect((await h.broker.getOrderStatus('ord-day-exp')).state).toBe('EXPIRED');
    expect((await h.broker.getAccount()).openOrderReserveMicros).toBe(0n);
  });

  it('triggers Pin Risk auto-liquidation in 14:00-15:45 ET on DTE=0 physical spread and avoids false alarm on fully ITM net-zero vertical', async () => {
    // 14:30:00 EST on Dec 15 2026 = 19:30:00Z
    const h = createHarness({
      initialNowMs: Date.parse('2026-12-15T19:00:00Z'),
      latencyMs: 0,
      initialCashMicros: 10_000_000_000n,
    });
    const dte0ShortPut = 'SPY261215P00600000';
    const dte0LongPut = 'SPY261215P00595000';
    h.setOptionQuote(dte0ShortPut, 2.0, 2.2, 10, 10, 5);
    h.setOptionQuote(dte0LongPut, 0.4, 0.5, 10, 10, 5);
    h.setUnderlyingQuote('SPY', 580.0); // both ITM!

    await h.broker.submitOrder({
      orderId: 'ord-dte0-open',
      clientOrderId: 'cli-dte0-open',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-dte0',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: dte0ShortPut, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
        { symbol: dte0LongPut, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
      ],
      limitNetDebitMicros: -1_400_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    await h.broker.evaluateWorkingOrders(h.getNowMs());

    const daemon = new ExpirationRiskDaemon({
      broker: h.broker,
      store: h.store,
      pricing: h.pricing,
      nowMs: () => h.getNowMs(),
      simulateIbkrAutoLiquidation: true,
    });

    // When SPY = $580 (both 600P and 595P ITM even at +-1%), netShares === 0 -> ZERO Pin Risk alert!
    const noPinTick = await daemon.tick(h.getNowMs());
    expect(noPinTick.newAlerts).toEqual([]);
    expect(noPinTick.autoLiquidatedStrategyIds).toEqual([]);

    // Move spot to $602.00 -> 0.99 * 602 = $595.98 (between 595 and 600!) -> projected +100 shares * $600 * 50% = $30,000 >> 0.90 * AvailableFunds!
    h.setNowMs(Date.parse('2026-12-15T19:30:00Z')); // 14:30 EST
    h.setUnderlyingQuote('SPY', 602.0);
    h.setOptionQuote(dte0ShortPut, 0.8, 1.0, 10, 10, 5);
    h.setOptionQuote(dte0LongPut, 0.2, 0.25, 10, 10, 5);

    const pinTick = await daemon.tick(h.getNowMs());
    expect(pinTick.autoLiquidatedStrategyIds).toEqual(['strat-dte0']);
    expect(pinTick.newAlerts.some((a) => a.kind === 'PIN_RISK_CRITICAL' && a.autoLiquidated === true)).toBe(true);
    expect(h.store.listPositionLots({ venue: 'LOCAL_SIM', status: 'OPEN' })).toEqual([]);
    expect(h.runtime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(0);
    // Verify crossed fill P_nat + 1 tick ($0.80 + $0.01 = $0.81 -> $81.00 debit)
    const liqFills = h.store.listFills('LOCAL_SIM').filter((f) => f.orderId.startsWith('liq-'));
    expect(liqFills).toHaveLength(1);
    expect(liqFills[0]?.fillNetDebitMicros).toBe(810_000n);
    const report = h.broker.computeAccountingLedgerReport();
    expect(report.driftMicros).toBe(0n);
  });

  it('executes OCC physical assignment with exact SEC 31 = $1.43 (1_430_000n), AM cash SPX vs SOQ, and T-1 Ex-Div early assignment (-D*M*Q)', async () => {
    // 1. OCC Physical assignment on SPY K=$694 Short Call in Jan 2027 (post-fee-holiday) -> exact SEC 31 = 1_430_000n ($1.43)
    // Open valid defined-risk Bear Call Credit spreads at 09:35 EST (14:35 UTC) on 2027-01-15:
    //   SPY: Short 694C / Long 705C (at $700 close, 694C assigns -100 shares @ $694, 705C expires OTM)
    //   SPX: Short 5900C / Long 5920C (at AM SOQ $5912.50, 5900C settles -$1,250 cash, 5920C expires OTM)
    const h = createHarness({
      initialNowMs: Date.parse('2027-01-15T14:35:00Z'), // 09:35 EST
      latencyMs: 0,
      initialCashMicros: 100_000_000_000n,
    });
    const spyShort694C = 'SPY270115C00694000';
    const spyLong705C = 'SPY270115C00705000';
    const spxAmShort = 'SPX270115C05900000';
    const spxAmLong = 'SPX270115C05920000';
    h.setOptionQuote(spyShort694C, 6.5, 6.7, 10, 10, 5);
    h.setOptionQuote(spyLong705C, 0.2, 0.3, 10, 10, 5);
    h.setOptionQuote(spxAmShort, 20.0, 21.0, 10, 10, 5);
    h.setOptionQuote(spxAmLong, 4.0, 5.0, 10, 10, 5);
    h.setUnderlyingQuote('SPY', 700.0);
    h.setUnderlyingQuote('SPX', 5915.0);

    const spySub = await h.broker.submitOrder({
      orderId: 'ord-spy-694c',
      clientOrderId: 'cli-spy-694c',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-spy-694c',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyShort694C, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
        { symbol: spyLong705C, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
      ],
      limitNetDebitMicros: -6_000_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(spySub.state).toBe('WORKING');

    const spxSub = await h.broker.submitOrder({
      orderId: 'ord-spx-am',
      clientOrderId: 'cli-spx-am',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-spx-am',
      action: 'OPEN',
      underlying: 'SPX',
      qty: 1,
      legs: [
        { symbol: spxAmShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
        { symbol: spxAmLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
      ],
      limitNetDebitMicros: -14_500_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(spxSub.state).toBe('WORKING');
    await h.broker.evaluateWorkingOrders(h.getNowMs());

    const daemon = new ExpirationRiskDaemon({
      broker: h.broker,
      store: h.store,
      pricing: h.pricing,
      nowMs: () => h.getNowMs(),
      getSettlementSpotMicros: (underlying, _exp, settlementTime) => {
        if (underlying === 'SPX' && settlementTime === 'AM') return 5_912_500_000n; // $5912.50 SOQ
        if (underlying === 'SPY' && settlementTime === 'PM') return 700_000_000n; // $700.00 close
        return null;
      },
    });

    // At 09:35 ET (14:35 UTC): AM settles SPX cash (-$12.50 * 100 = -$1250 on 5900C, 5920C expires $0, NO equity lot); PM SPY legs (2) stay open!
    await daemon.tick(h.getNowMs());
    expect(h.store.listPositionLots({ venue: 'LOCAL_SIM', assetClass: 'US_EQUITY' })).toEqual([]);
    expect(h.store.listPositionLots({ venue: 'LOCAL_SIM', assetClass: 'US_OPTION', status: 'OPEN' })).toHaveLength(2);

    // At 16:00 ET (21:00 UTC): PM settles SPY 694C physically -> creates -100 SPY equity lot + SEC 31 = 1_430_000n ($1.43), while 705C expires OTM!
    h.setNowMs(Date.parse('2027-01-15T21:00:00Z'));
    await daemon.tick(h.getNowMs());
    const eqLots = h.store.listPositionLots({ venue: 'LOCAL_SIM', assetClass: 'US_EQUITY', status: 'OPEN' });
    expect(eqLots).toHaveLength(1);
    expect(eqLots[0]?.signedQty).toBe(-100n);
    // Jan 2027 SPY sell 100 shares @ $694 = $69,400: SEC 31 = $1.43 (1_430_000n) + TAF = 100 * 195n = 19_500n
    expect(eqLots[0]?.feesPaidMicros).toBe(1_430_000n + 19_500n);
    expect(h.store.listPositionLots({ venue: 'LOCAL_SIM', assetClass: 'US_OPTION', status: 'OPEN' })).toEqual([]);
    const report1 = h.broker.computeAccountingLedgerReport({
      stockSpotBySymbol: new Map([['SPY', 700_000_000n]]),
    });
    expect(report1.driftMicros).toBe(0n);

    // 2. Ex-Dividend T-1 Detection & Early Assignment (-D * M * Q) via Bear Call Credit (Short 650C / Long 670C)
    const hEx = createHarness({
      initialNowMs: Date.parse('2026-12-17T20:05:00Z'), // 15:05 EST (T-1 before ex-div 2026-12-18)
      latencyMs: 0,
      initialCashMicros: 100_000_000_000n,
    });
    const call650 = 'SPY261228C00650000';
    const call670 = 'SPY261228C00670000';
    hEx.setOptionQuote(call650, 44.1, 44.5, 10, 10, 5);
    hEx.setOptionQuote(call670, 24.5, 24.9, 10, 10, 5);
    hEx.setUnderlyingQuote('SPY', 694.0);
    const exSub = await hEx.broker.submitOrder({
      orderId: 'ord-exdiv',
      clientOrderId: 'cli-exdiv',
      venue: 'LOCAL_SIM',
      strategyId: 'strat-exdiv',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: call650, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
        { symbol: call670, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
      ],
      limitNetDebitMicros: -19_000_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: hEx.getNowMs(),
    });
    expect(exSub.state).toBe('WORKING');
    await hEx.broker.evaluateWorkingOrders(hEx.getNowMs());

    const exDivCal: ExDivCalendarEntry = {
      exDivDate: '2026-12-18',
      dividendMicros: 1_800_000n, // $1.80 dividend -> -$180.00 debit for 1 contract
      dividendAmount: 1.8,
      riskFreeRate: 0.045,
      volatility: 0.2,
      spotMicros: 694_000_000n,
    };
    const exDaemon = new ExpirationRiskDaemon({
      broker: hEx.broker,
      store: hEx.store,
      pricing: hEx.pricing,
      nowMs: () => hEx.getNowMs(),
      getExDivCalendar: (u, tradeDate) => (u === 'SPY' && tradeDate === '2026-12-17' ? exDivCal : null),
    });

    // At 15:05 EST -> alerts CRITICAL without early assigning yet
    const warnTick = await exDaemon.tick(hEx.getNowMs());
    expect(warnTick.newAlerts.some((a) => a.kind === 'EARLY_ASSIGNMENT_CRITICAL' && a.symbol === call650)).toBe(true);
    expect(warnTick.earlyAssignedLotIds).toEqual([]);

    // At 15:58 EST (20:58Z close auction) -> executes early assignment + debits -D * M * Q (-$180.00)
    const cashBeforeAssign = (await hEx.broker.getAccount()).cashBalanceMicros;
    hEx.setNowMs(Date.parse('2026-12-17T20:58:00Z'));
    hEx.setOptionQuote(call650, 44.1, 44.5, 10, 10, 5);
    hEx.setOptionQuote(call670, 24.5, 24.9, 10, 10, 5);
    const closeTick = await exDaemon.tick(hEx.getNowMs());
    expect(closeTick.earlyAssignedLotIds).toHaveLength(1);
    const cashAfterAssign = (await hEx.broker.getAccount()).cashBalanceMicros;
    // +100 * 650 ($65,000 proceeds from short sale) - $180 dividend - Dec 2026 holiday $1.34 SEC 31 (TAF=0n)
    const assignedEqLots = hEx.store.listPositionLots({ venue: 'LOCAL_SIM', assetClass: 'US_EQUITY', status: 'OPEN' });
    expect(assignedEqLots).toHaveLength(1);
    expect(assignedEqLots[0]?.signedQty).toBe(-100n);
    expect(cashAfterAssign - cashBeforeAssign).toBe(
      65_000_000_000n - 180_000_000n - (assignedEqLots[0]?.feesPaidMicros ?? 0n),
    );
    const reportEx = hEx.broker.computeAccountingLedgerReport({
      optionMidBySymbol: new Map([[call670, 24_700_000n]]),
      stockSpotBySymbol: new Map([['SPY', 694_000_000n]]),
    });
    expect(reportEx.driftMicros).toBe(0n);
  });

  it('boots createDefaultExecutionService without ALPACA_* vars in LOCAL_SIM and serves HTTP /api/v1/exec/* + /ws/exec cycle', async () => {
    const origin = 'http://127.0.0.1:5173';
    const tsMs = Date.now();
    const spyCall = 'SPY261218C00600000';
    const spyShort = 'SPY261218C00605000';

    const snapshotRuntime = new MarketRuntime({
      apiKey: 'massive-test-key-v2',
      enableWs: false,
      nowMsFn: () => tsMs,
      fetchFn: (url) => {
        if (url.includes('/v3/snapshot')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: JSON.stringify({
              status: 'OK',
              results: [
                {
                  ticker: 'SPY',
                  type: 'stocks',
                  session: { close: 602.0 },
                  last_quote: { P: 602.05, p: 601.95 },
                  last_trade: { p: 602.0 },
                },
                {
                  ticker: 'O:SPY261218C00600000',
                  type: 'options',
                  last_quote: { bid: 3.4, ask: 3.5, bid_size: 20, ask_size: 20, last_updated: tsMs * 1_000_000 },
                },
                {
                  ticker: 'O:SPY261218C00605000',
                  type: 'options',
                  last_quote: { bid: 1.35, ask: 1.45, bid_size: 20, ask_size: 20, last_updated: tsMs * 1_000_000 },
                },
              ],
            }),
            headers: {},
          });
        }
        return Promise.resolve({ ok: false, status: 404, text: '{}', headers: {} });
      },
    });

    // ZERO ALPACA_* env variables!
    const execService = createDefaultExecutionService(
      { VITEST: 'true', EXEC_ALLOW_LIVE: 'false' },
      snapshotRuntime,
    );
    expect(execService).toBeDefined();
    expect(execService.venue).toBe('LOCAL_SIM');

    const server = createHttpWsServer({
      host: '127.0.0.1',
      port: 0,
      runtime: snapshotRuntime,
      executionService: execService,
      env: { ALLOWED_ORIGINS: origin },
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    cleanups.push(() => server.stop());
    const addr = await server.start();
    const base = `http://127.0.0.1:${String(addr.port)}`;
    const reqJson = async (
      path: string,
      method: 'GET' | 'POST' | 'DELETE' = 'GET',
      body?: unknown,
    ): Promise<{ status: number; data: Record<string, unknown> }> => {
      const res = await fetch(base + path, {
        method,
        headers: {
          origin,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = (res.status === 204 ? {} : await res.json()) as Record<string, unknown>;
      return { status: res.status, data };
    };

    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws/exec`, { origin });
    const events: ExecWsEventDto[] = [];
    ws.on('message', (raw: Buffer) => {
      events.push(JSON.parse(raw.toString()) as ExecWsEventDto);
    });
    await once(ws, 'open');
    cleanups.push(() => {
      ws.close();
    });

    // 1. Account starts at USD 10,000 in LOCAL_SIM
    const acc0 = await reqJson('/api/v1/exec/account');
    expect(acc0.status).toBe(200);
    expect(acc0.data).toMatchObject({
      env: 'PAPER',
      venue: 'LOCAL_SIM',
      equity: '10000.00',
      cash: '10000.00',
      netLiquidationUsd: '10000.00',
      availableFundsUsd: '10000.00',
      wsConnected: true,
    });

    // 2. Configure fast deterministic STRICT_NATURAL fill on HTTP submit
    const cfg = await reqJson('/api/v1/exec/sim/config', 'POST', {
      matchingPolicy: 'STRICT_NATURAL',
      latencyMs: 0,
      autoEvaluateOnSubmit: true,
      allowOpeningWindowForTest: true,
    });
    expect(cfg.status).toBe(200);
    expect(cfg.data).toMatchObject({
      venue: 'LOCAL_SIM',
      simConfig: { matchingPolicy: 'STRICT_NATURAL', latencyMs: 0, autoEvaluateOnSubmit: true },
    });

    // 3. Preview supports 1-leg AND 2-leg AND 0.00 limit under LOCAL_SIM
    const prevSingle = await reqJson('/api/v1/exec/preview', 'POST', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'CUSTOM_DEFINED',
      underlying: 'SPY',
      qty: 1,
      legs: [{ symbol: spyCall, side: 'buy', ratioQty: 1 }],
      priceType: 'DEBIT',
      limitPriceAbs: '3.55',
    });
    expect(prevSingle.status).toBe(200);
    expect(prevSingle.data['isValid']).toBe(true);

    const prevSpread = await reqJson('/api/v1/exec/preview', 'POST', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_CALL_DEBIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyCall, side: 'buy', ratioQty: 1 },
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'DEBIT',
      limitPriceAbs: '2.20',
    });
    expect(prevSpread.status).toBe(200);
    expect(prevSpread.data['isValid']).toBe(true);
    expect(prevSpread.data['venue']).toBe('LOCAL_SIM');
    expect(prevSpread.data['whatIfMargin']).toMatchObject({ ok: true, strategyKind: 'VERTICAL_DEBIT' });

    // 4. Submit open order -> auto-fills via LocalSimBroker + updates positions + WS event
    const sub = await reqJson('/api/v1/exec/submit', 'POST', {
      previewToken: prevSpread.data['previewToken'],
      confirmEnv: 'PAPER',
      idempotencyKey: 'http-sim-open-1',
    });
    expect(sub.status).toBe(200);
    expect(sub.data['status']).toBe('filled');
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'order_update' && e.status === 'filled')).toBe(true);
    });

    const grouped = await reqJson('/api/v1/exec/positions/grouped');
    expect(grouped.status).toBe(200);
    const combos = grouped.data['combos'] as Array<Record<string, unknown>>;
    expect(combos).toHaveLength(1);
    const strategyId = String(combos[0]?.['strategyId']);
    expect(snapshotRuntime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(2);

    // 5. Close combo preview without slippage concession waits WORKING under STRICT_NATURAL;
    //    verify GET /orders/active + DELETE /orders/:id, then cross eps_slip ($0.02 -> 1.93) to FILL & unpin all!
    const closeWaitPrev = await reqJson(`/api/v1/exec/combos/${strategyId}/close-preview`, 'POST', {
      closePct: 100,
      priceMode: 'NATURAL',
    });
    expect(closeWaitPrev.status).toBe(200);
    expect(closeWaitPrev.data['isValid']).toBe(true);

    const closeWaitSub = await reqJson('/api/v1/exec/submit', 'POST', {
      previewToken: closeWaitPrev.data['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(closeWaitSub.status).toBe(200);
    expect(closeWaitSub.data['status']).toBe('working');

    const active = await reqJson('/api/v1/exec/orders/active');
    expect(active.status).toBe(200);
    expect(active.data['venue']).toBe('LOCAL_SIM');
    expect(active.data['orders'] as unknown[]).toHaveLength(1);

    const delOrder = await reqJson(`/api/v1/exec/orders/${String(closeWaitSub.data['orderId'])}`, 'DELETE');
    expect(delOrder.status).toBe(204);

    const closePrev = await reqJson(`/api/v1/exec/combos/${strategyId}/close-preview`, 'POST', {
      closePct: 100,
      priceMode: 'NATURAL',
      limitPriceOverrideAbs: '1.93',
    });
    expect(closePrev.status).toBe(200);
    expect(closePrev.data['isValid']).toBe(true);

    const closeSub = await reqJson('/api/v1/exec/submit', 'POST', {
      previewToken: closePrev.data['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(closeSub.status).toBe(200);
    expect(closeSub.data['status']).toBe('filled');
    expect(snapshotRuntime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(0);

    // 6. Journal & risk-alerts & session/venue gates
    const journal = await reqJson('/api/v1/exec/journal?limit=10&offset=0');
    expect(journal.status).toBe(200);
    expect(journal.data['venue']).toBe('LOCAL_SIM');
    expect(journal.data['total']).toBe(3);

    const alerts = await reqJson('/api/v1/exec/risk-alerts');
    expect(alerts.status).toBe(200);
    expect(alerts.data['venue']).toBe('LOCAL_SIM');

    const ibkrLive = await reqJson('/api/v1/exec/session/venue', 'POST', { venue: 'IBKR_LIVE' });
    expect(ibkrLive.status).toBe(409);
    expect(ibkrLive.data).toEqual({ code: 'LIVE_NOT_ARMED' });

    const ibkrPaper = await reqJson('/api/v1/exec/session/venue', 'POST', { venue: 'IBKR_PAPER' });
    expect(ibkrPaper.status).toBe(409);
    expect(ibkrPaper.data).toEqual({ code: 'VENUE_NOT_IMPLEMENTED' });

    // 7. Reset sim account cleanly to $25,000
    const resetRes = await reqJson('/api/v1/exec/sim/reset', 'POST', { initialCashUsd: 25_000 });
    expect(resetRes.status).toBe(200);
    expect(resetRes.data).toMatchObject({
      venue: 'LOCAL_SIM',
      equity: '25000.00',
      cash: '25000.00',
      netLiquidationUsd: '25000.00',
    });
    expect(snapshotRuntime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(0);
    expect(formatMicrosToDecimal(25_000_000_000n)).toBe('25000.00');
  });

  it('auto-executes WORKING order after latencyMs via ExecutionService live matching loop without manual evaluateWorkingOrders', async () => {
    const wallNowMs = Date.now();
    const h = createHarness({
      initialNowMs: wallNowMs,
      latencyMs: 25,
    });
    const spyCall = 'SPY261218C00600000';
    h.setUnderlyingQuote('SPY', 600);
    h.setOptionQuote(spyCall, 3.4, 3.5, 10, 10, 5);
    const liveBroker = new LocalSimBroker({
      store: h.store,
      pricing: h.pricing,
      nowMs: () => Date.now(),
      config: {
        matchingPolicy: 'STRICT_NATURAL',
        latencyMs: 25,
        autoEvaluateOnSubmit: false,
        allowOpeningWindowForTest: true,
        maxQuoteAgeMs: 60_000,
      },
    });
    const liveService = new ExecutionService({
      config: loadAlpacaConfig({}),
      broker: {} as unknown as AlpacaBrokerClient,
      pricing: {} as unknown as AlpacaPricingService,
      journal: new JournalStore(':memory:'),
      closeJournal: true,
      defaultVenue: 'LOCAL_SIM',
      localSim: liveBroker,
      simStore: h.store,
      livePricing: h.pricing,
      simMatchIntervalMs: 15,
      nowMs: () => Date.now(),
    });
    cleanups.push(() => liveService.close());
    liveService.start();

    const preview = await liveService.createDryRunPreview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'CUSTOM_DEFINED',
      underlying: 'SPY',
      qty: 1,
      legs: [{ symbol: spyCall, side: 'buy', ratioQty: 1 }],
      priceType: 'DEBIT',
      limitPriceAbs: '3.55',
    });
    expect(preview.isValid).toBe(true);
    if (!preview.previewToken) throw new Error('missing previewToken');
    const submitted = await liveService.submitPreview({
      previewToken: preview.previewToken,
      confirmEnv: 'PAPER',
    });
    expect(submitted.status).toBe('working');

    // No manual evaluateWorkingOrders() call: background loop fills after latencyMs!
    await vi.waitFor(
      async () => {
        const st = await liveBroker.getOrderStatus(submitted.orderId);
        expect(st.state).toBe('FILLED');
      },
      { timeout: 2_000, interval: 15 },
    );
  });

  it('runs real LimitWalker in LOCAL_SIM via replaceOrder, emits walker_tick, and cleans up on fill and cancelOnCap', async () => {
    const h = createHarness({ latencyMs: 0 });
    const spyLong = 'SPY261218C00600000';
    const spyShort = 'SPY261218C00605000';
    h.setUnderlyingQuote('SPY', 602);
    h.setOptionQuote(spyLong, 3.4, 3.5, 20, 20, 5);
    h.setOptionQuote(spyShort, 1.4, 1.5, 20, 20, 5);
    // Mid = (3.45 - 1.45) = 2.00; Natural = (3.50 - 1.40) = 2.10; STRICT_NATURAL needs 2.12
    h.broker.updateConfig({ matchingPolicy: 'STRICT_NATURAL', allowOpeningWindowForTest: true });

    const scheduled: Array<() => void> = [];
    const journal = new JournalStore(':memory:');
    const service = new ExecutionService({
      config: loadAlpacaConfig({}),
      broker: {} as unknown as AlpacaBrokerClient,
      pricing: {} as unknown as AlpacaPricingService,
      journal,
      closeJournal: true,
      defaultVenue: 'LOCAL_SIM',
      localSim: h.broker,
      simStore: h.store,
      livePricing: h.pricing,
      simMatchIntervalMs: 0,
      nowMs: () => h.getNowMs(),
      scheduleWalker: (cb) => {
        scheduled.push(cb);
        return () => {
          const idx = scheduled.indexOf(cb);
          if (idx >= 0) scheduled.splice(idx, 1);
        };
      },
    });
    cleanups.push(() => service.close());

    const ticks: ExecWsEventDto[] = [];
    service.subscribe((ev) => {
      if (ev.type === 'walker_tick') ticks.push(ev);
    });
    service.start();

    // 1. Walk up by $0.10 steps from MID ($2.00 -> $2.10 -> $2.20 >= $2.12) and FILL
    const prevFill = await service.createDryRunPreview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_CALL_DEBIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1 },
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'DEBIT',
      limitPriceAbs: '2.00',
      walkerConfig: {
        enabled: true,
        startAt: 'MID',
        stepSize: '0.10',
        intervalSeconds: 5,
        maxConcessionFromStart: '0.30',
        hardPriceCapAbs: '2.30',
        cancelOnCap: true,
      },
    });
    expect(prevFill.isValid).toBe(true);
    if (!prevFill.previewToken) throw new Error('missing previewToken');
    const subFill = await service.submitPreview({
      previewToken: prevFill.previewToken,
      confirmEnv: 'PAPER',
    });
    expect(subFill.status).toBe('working');
    expect(subFill.walkerId).toBe(subFill.orderId);
    expect(service.walkerRegistry.has(subFill.orderId)).toBe(true);

    // Step 1 -> $2.10 (below $2.12 STRICT_NATURAL threshold -> remains WORKING)
    h.advanceMs(5_000);
    scheduled.shift()?.();
    await vi.waitFor(() => {
      expect(h.store.getOrder(subFill.orderId)?.revision).toBe(2);
    });
    expect(h.store.getOrder(subFill.orderId)?.limitNetDebitMicros).toBe(2_100_000n);
    const fillsStep1 = await service.evaluateSimWorkingOrders(h.getNowMs());
    expect(fillsStep1).toHaveLength(0);

    // Step 2 -> $2.20 (>= $2.12 STRICT_NATURAL threshold -> FILLS & stops walker)
    h.advanceMs(5_000);
    scheduled.shift()?.();
    await vi.waitFor(() => {
      expect(h.store.getOrder(subFill.orderId)?.revision).toBe(3);
    });
    expect(h.store.getOrder(subFill.orderId)?.limitNetDebitMicros).toBe(2_200_000n);
    const fillsStep2 = await service.evaluateSimWorkingOrders(h.getNowMs());
    expect(fillsStep2).toHaveLength(1);
    expect(h.store.getOrder(subFill.orderId)?.state).toBe('FILLED');
    expect(service.walkerRegistry.has(subFill.orderId)).toBe(false);
    expect(ticks.some((t) => t.type === 'walker_tick' && t.orderId === subFill.orderId && t.status === 'FILLED' && t.step === 2)).toBe(true);

    // 2. Cap-out cancelOnCap=true -> cancels cleanly and removes walker
    const prevCap = await service.createDryRunPreview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_CALL_DEBIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1 },
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'DEBIT',
      limitPriceAbs: '1.80',
      walkerConfig: {
        enabled: true,
        startAt: 'CUSTOM',
        stepSize: '0.10',
        intervalSeconds: 5,
        maxConcessionFromStart: '0.10',
        hardPriceCapAbs: '2.00',
        cancelOnCap: true,
      },
    });
    if (!prevCap.previewToken) throw new Error('missing previewToken');
    const subCap = await service.submitPreview({
      previewToken: prevCap.previewToken,
      confirmEnv: 'PAPER',
    });
    h.advanceMs(5_000);
    scheduled.shift()?.();
    await vi.waitFor(() => {
      expect(h.store.getOrder(subCap.orderId)?.revision).toBe(2);
    });
    // Next step ($2.00) breaches maxConcession ($0.10) -> MAX_CAP_REACHED + CANCELED
    h.advanceMs(5_000);
    scheduled.shift()?.();
    await vi.waitFor(() => {
      expect(h.store.getOrder(subCap.orderId)?.state).toBe('CANCELED');
    });
    expect(service.walkerRegistry.has(subCap.orderId)).toBe(false);
    expect(ticks.some((t) => t.type === 'walker_tick' && t.orderId === subCap.orderId && t.status === 'MAX_CAP_REACHED')).toBe(true);
    const walkerJournal = service.getJournal(10, 0);
    const filledWalkerRow = walkerJournal.entries.find((e) => e['order_id'] === subFill.orderId) as Record<string, unknown>;
    expect(filledWalkerRow['walker_steps']).toBe(2);

    // 3. Manual cancelActiveOrder stops active walker cleanly
    const prevCancel = await service.createDryRunPreview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_CALL_DEBIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1 },
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'DEBIT',
      limitPriceAbs: '1.80',
      walkerConfig: {
        enabled: true,
        startAt: 'CUSTOM',
        stepSize: '0.10',
        intervalSeconds: 5,
        maxConcessionFromStart: '0.20',
        hardPriceCapAbs: '2.10',
        cancelOnCap: false,
      },
    });
    if (!prevCancel.previewToken) throw new Error('missing previewToken');
    const subCancel = await service.submitPreview({
      previewToken: prevCancel.previewToken,
      confirmEnv: 'PAPER',
    });
    expect(service.walkerRegistry.has(subCancel.orderId)).toBe(true);
    await service.cancelActiveOrder(subCancel.orderId);
    expect(service.walkerRegistry.has(subCancel.orderId)).toBe(false);
    expect(h.store.getOrder(subCancel.orderId)?.state).toBe('CANCELED');
  });

  it('preserves real US_EQUITY ELV inside replaceOrder for OPEN orders', async () => {
    const h = createHarness({ initialCashMicros: 2_000_000_000n, latencyMs: 0 }); // $2,000 cash
    const spyCall = 'SPY261218C00600000';
    h.setUnderlyingQuote('SPY', 600);
    h.setOptionQuote(spyCall, 1.4, 1.5, 10, 10, 5);
    h.broker.updateConfig({ allowOpeningWindowForTest: true });

    // Assigned 200 SPY shares @ $600 => $120,000 stock MV, InitReq = $60,000, ELV = $122,000, AvailableFunds = $62,000
    h.store.upsertPositionLot({
      lotId: 'eq-assigned-spy-1',
      venue: 'LOCAL_SIM',
      assetClass: 'US_EQUITY',
      symbol: 'SPY',
      underlying: 'SPY',
      signedQty: 200n,
      multiplier: 1,
      avgNetDebitPerUnitMicros: 600_000_000n,
      totalCostMicros: 120_000_000_000n,
      feesPaidMicros: 0n,
      exerciseStyle: 'EQUITY_SPOT',
      isStandard: true,
      strategyId: null,
      status: 'OPEN',
      openedAtUtcMs: h.getNowMs() - 10_000,
      updatedAtUtcMs: h.getNowMs() - 10_000,
    });
    const rawAcc = h.store.getAccount('LOCAL_SIM_DEFAULT');
    if (rawAcc === undefined) throw new Error('missing account');
    h.store.upsertAccount({
      ...rawAcc,
      initialMarginReqMicros: 60_000_000_000n,
      maintenanceMarginReqMicros: 30_000_000_000n,
      updatedAtUtcMs: h.getNowMs(),
    });

    const submitted = await h.broker.submitOrder({
      orderId: 'eq-elv-replace-1',
      clientOrderId: 'qot_eq_elv_replace_1',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 10,
      legs: [{ symbol: spyCall, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' }],
      limitNetDebitMicros: 1_500_000n, // $1,500
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(submitted.state).toBe('WORKING');

    // Increase order debit to $3,000 (exceeds raw $2,000 cash, strictly requires $120,000 US_EQUITY ELV!)
    const replaced = await h.broker.replaceOrder('eq-elv-replace-1', { limitNetDebitMicros: 3_000_000n });
    expect(replaced.revision).toBe(2);
    expect(replaced.state).toBe('WORKING');
  });

  it('CALIBRATED_COB fills deterministically at natural on REST_SNAPSHOT without fabricating nu_60 on intra-spread orders', async () => {
    const nowMs = Date.parse('2026-12-15T15:15:00Z');
    const spyLong = 'SPY261218C00600000';
    const spyShort = 'SPY261218C00605000';
    const port: LivePricingRuntimePort = {
      getLiveOptionQuoteSnapshot: () => undefined, // Force REST_SNAPSHOT!
      getLiveUnderlyingQuote: () => ({ symbol: 'SPY', price: 602, asOfUtcMs: nowMs }),
      fetchOptionsUnifiedSnapshot: (): Promise<LiveSnapshotFallbackResponse> =>
        Promise.resolve({
          stocks: [],
          options: [],
          optionQuoteDetailsByTicker: {
            [toOpra(spyLong)]: {
              ticker: toOpra(spyLong),
              bid: 3.4,
              ask: 3.5,
              bidSize: 20,
              askSize: 20,
              quoteTimestampMs: nowMs,
              subSecondTimestamp: true,
            },
            [toOpra(spyShort)]: {
              ticker: toOpra(spyShort),
              bid: 1.4,
              ask: 1.5,
              bidSize: 20,
              askSize: 20,
              quoteTimestampMs: nowMs,
              subSecondTimestamp: true,
            },
          },
        }),
      nowWallMs: () => nowMs,
      hrtimeNs: () => 50_000_000_000n,
    };
    const pricing = new LivePricingService(port, { maxQuoteAgeMs: 60_000 });
    const store = new ExecStoreV2(':memory:');
    cleanups.push(() => {
      store.close();
    });
    const broker = new LocalSimBroker({
      store,
      pricing,
      nowMs: () => nowMs,
      config: {
        matchingPolicy: 'CALIBRATED_COB',
        latencyMs: 0,
        allowOpeningWindowForTest: true,
        maxQuoteAgeMs: 60_000,
      },
    });

    // Mid = $2.00, Natural = $2.10, W_combo = $0.20 => alphaEff = 0.46 < 1.0 (intra-spread)
    await broker.submitOrder({
      orderId: 'rest-mid-1',
      clientOrderId: 'qot_rest_mid_1',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: spyShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 2_000_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: nowMs,
    });

    // IOC intra-spread without WS must NOT fabricate nu_60 and cancels on pulse
    await broker.submitOrder({
      orderId: 'rest-mid-ioc',
      clientOrderId: 'qot_rest_mid_ioc',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: spyShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 2_000_000n,
      timeInForce: 'IOC',
      routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: nowMs,
    });

    // Crossing natural by > delta0 * W ($2.10 + 0.04 * $0.20 = $2.108 -> $2.12 => alphaEff = 1.06 >= 1.0)
    await broker.submitOrder({
      orderId: 'rest-cross-nat',
      clientOrderId: 'qot_rest_cross_nat',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: spyShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 2_120_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: nowMs,
    });

    const fills = await broker.evaluateWorkingOrders(nowMs);
    expect(fills).toHaveLength(1);
    expect(fills[0]?.orderId).toBe('rest-cross-nat');
    expect(fills[0]?.fillNetDebitMicros).toBe(2_100_000n);
    expect((await broker.getOrderStatus('rest-mid-1')).state).toBe('WORKING');
    expect(store.listOrderEvents('rest-mid-1').some((e) => e.eventType === 'AWAITING_WS_ACTIVITY')).toBe(true);
    expect((await broker.getOrderStatus('rest-mid-ioc')).state).toBe('CANCELED');
  });

  it('segments the $1.00/leg fee floor accurately across fill 1 -> replaceOrder -> fill 2 -> unmodified fill 3', async () => {
    const h = createHarness({ latencyMs: 0 });
    const spyCall = 'SPY261218C00600000';
    h.setUnderlyingQuote('SPY', 600);
    h.setOptionQuote(spyCall, 1.4, 1.5, 1, 1, 5); // askSize = 1 -> partial fill qty 1 at a time ($0.65/ct rate)
    h.broker.updateConfig({ matchingPolicy: 'STRICT_NATURAL', allowOpeningWindowForTest: true });

    await h.broker.submitOrder({
      orderId: 'seg-fee-3',
      clientOrderId: 'qot_seg_fee_3',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 3,
      legs: [{ symbol: spyCall, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' }],
      limitNetDebitMicros: 1_550_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });

    // Fill 1: 1 ct -> $1.00 floor
    const f1 = await h.broker.evaluateWorkingOrders(h.getNowMs());
    expect(f1).toHaveLength(1);
    expect(f1[0]?.fees.commissionBaseMicros).toBe(1_000_000n);

    // Modify remainder -> opens 2nd commission segment
    h.advanceMs(1_000);
    await h.broker.replaceOrder('seg-fee-3', { limitNetDebitMicros: 1_560_000n });

    // Fill 2: 1 ct after replace -> 2nd $1.00 floor
    h.setOptionQuote(spyCall, 1.4, 1.5, 1, 1, 2);
    const f2 = await h.broker.evaluateWorkingOrders(h.getNowMs());
    expect(f2).toHaveLength(1);
    expect(f2[0]?.fees.commissionBaseMicros).toBe(1_000_000n);

    // Fill 3: 1 ct WITHOUT another replace -> cum 2 cts ($1.30) - prior $1.00 = $0.30 (NO 3rd $1.00 floor!)
    h.advanceMs(1_000);
    h.setOptionQuote(spyCall, 1.4, 1.5, 1, 1, 2);
    const f3 = await h.broker.evaluateWorkingOrders(h.getNowMs());
    expect(f3).toHaveLength(1);
    expect(f3[0]?.fees.commissionBaseMicros).toBe(300_000n);
    expect((await h.broker.getOrderStatus('seg-fee-3')).state).toBe('FILLED');
  });

  it('applies conservative MtM for ONE_SIDED_ZERO_BID and rejects adjusted root SPY1 as NON_STANDARD_OR_BINARY_CONTRACT', async () => {
    const h = createHarness({ initialCashMicros: 10_000_000_000n, latencyMs: 0 });
    const longTiny = 'SPY261218C00700000';
    const longMid = 'SPY261218C00690000';
    const shortZero = 'SPY261218C00680000';
    h.setUnderlyingQuote('SPY', 600);
    h.setOptionQuote(longTiny, 0, 0.04, 0, 10, 0); // Long ask $0.04 <= $0.05 -> $0.00
    h.setOptionQuote(longMid, 0, 0.2, 0, 10, 0);   // Long ask $0.20 -> min($0.10, $0.19) = $0.10 ($10/ct)
    h.setOptionQuote(shortZero, 0, 0.2, 0, 10, 0); // Short ask $0.20 -> $0.20 (-$20/ct)

    const insertLot = (lotId: string, symbol: string, signedQty: bigint) => {
      h.store.upsertPositionLot({
        lotId,
        venue: 'LOCAL_SIM',
        assetClass: 'US_OPTION',
        symbol,
        underlying: 'SPY',
        signedQty,
        multiplier: 100,
        avgNetDebitPerUnitMicros: 100_000n,
        totalCostMicros: signedQty * 100n * 100_000n,
        feesPaidMicros: 0n,
        expiration: '2026-12-18',
        optionType: 'C',
        strikeMicros: defaultOptionContractDescriptor(symbol).strikeMicros ?? 600_000_000n,
        exerciseStyle: 'AMERICAN',
        isStandard: true,
        strategyId: null,
        status: 'OPEN',
        openedAtUtcMs: h.getNowMs(),
        updatedAtUtcMs: h.getNowMs(),
      });
    };
    insertLot('lot-tiny', longTiny, 1n);
    insertLot('lot-mid', longMid, 1n);
    insertLot('lot-short', shortZero, -1n);

    const positions = await h.broker.listPositions();
    expect(positions.find((p) => p.symbol === longTiny)?.marketValueMicros).toBe(0n);
    expect(positions.find((p) => p.symbol === longMid)?.marketValueMicros).toBe(10_000_000n);
    expect(positions.find((p) => p.symbol === shortZero)?.marketValueMicros).toBe(-20_000_000n);
    const acc = await h.broker.getAccount();
    expect(acc.netLiquidationMicros).toBe(10_000_000_000n + 10_000_000n - 20_000_000n);

    const adjDesc = defaultOptionContractDescriptor('SPY1261218C00600000');
    expect(adjDesc.isStandard).toBe(false);
    const adjSubmit = await h.broker.submitOrder({
      orderId: 'adj-root-rej',
      clientOrderId: 'qot_adj_root_rej',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY1',
      qty: 1,
      legs: [{ symbol: 'SPY1261218C00600000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' }],
      limitNetDebitMicros: 1_500_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'STRICT_NATURAL', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: h.getNowMs(),
    });
    expect(adjSubmit.state).toBe('REJECTED');
    expect(adjSubmit.error?.code).toBe('NON_STANDARD_OR_BINARY_CONTRACT');
  });

  it('reports real mid_at_click_signed, slippage_vs_mid_usd/bps in getJournal and accurate openDefinedRiskUsd with entry=0 and DIAGONAL_AMERICAN', async () => {
    const h = createHarness({ initialCashMicros: 20_000_000_000n, latencyMs: 0 });
    const spyLong = 'SPY261218C00600000';
    const spyShort = 'SPY261218C00605000';
    const spyDiagLong = 'SPY270115C00610000';
    h.setUnderlyingQuote('SPY', 602);
    // Mid = (3.45 - 1.45) = 2.00; Natural = (3.50 - 1.40) = 2.10; STRICT_NATURAL fills at 2.10 + 0.02 = 2.12
    h.setOptionQuote(spyLong, 3.4, 3.5, 20, 20, 5);
    h.setOptionQuote(spyShort, 1.4, 1.5, 20, 20, 5);
    h.setOptionQuote(spyDiagLong, 5.1, 5.2, 20, 20, 5);
    h.broker.updateConfig({ matchingPolicy: 'STRICT_NATURAL', allowOpeningWindowForTest: true, autoEvaluateOnSubmit: true });

    const service = new ExecutionService({
      config: loadAlpacaConfig({}),
      broker: {} as unknown as AlpacaBrokerClient,
      pricing: {} as unknown as AlpacaPricingService,
      journal: new JournalStore(':memory:'),
      closeJournal: true,
      defaultVenue: 'LOCAL_SIM',
      localSim: h.broker,
      simStore: h.store,
      livePricing: h.pricing,
      simMatchIntervalMs: 0,
      nowMs: () => h.getNowMs(),
    });
    cleanups.push(() => service.close());

    // 1. Filled vertical: mid=2.00, nat=2.10, fill=2.12, qty=2 => slippage = (2.12 - 2.00) * 100 * 2 = +24.00 (+600.00 bps)
    const testCtx = {
      spot: '602.00',
      gammaRegime: 'POSITIVE',
      zeroGamma: '598.00',
      callWall: '610.00',
      putWall: '590.00',
      sma200_1h: '595.00',
      dr1VrpSpreadPts: '2.50',
      v22VrpRegime: 'LOW',
      v22Sigma2dPct: '1.10',
    } as const;
    const prev = await service.createDryRunPreview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_CALL_DEBIT',
      underlying: 'SPY',
      qty: 2,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1 },
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'DEBIT',
      limitPriceAbs: '2.20',
      contextSnapshot: testCtx,
    });
    expect(prev.isValid).toBe(true);
    if (!prev.previewToken) throw new Error('missing previewToken');
    const sub = await service.submitPreview({ previewToken: prev.previewToken, confirmEnv: 'PAPER' });
    expect(sub.status).toBe('filled');

    // 2. Unfilled working order -> must expose slippage_vs_mid_usd: null (never fabricated '0.00')
    h.broker.updateConfig({ autoEvaluateOnSubmit: false });
    const prevWait = await service.createDryRunPreview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_CALL_DEBIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1 },
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'DEBIT',
      limitPriceAbs: '2.00',
    });
    if (!prevWait.previewToken) throw new Error('missing previewToken');
    const subWait = await service.submitPreview({ previewToken: prevWait.previewToken, confirmEnv: 'PAPER' });
    expect(subWait.status).toBe('working');

    const j = service.getJournal(10, 0);
    const filledRow = j.entries.find((e) => e['order_id'] === sub.orderId) as Record<string, unknown>;
    const workingRow = j.entries.find((e) => e['order_id'] === subWait.orderId) as Record<string, unknown>;
    expect(filledRow['mid_at_click_signed']).toBe('2.00');
    expect(filledRow['natural_at_click_signed']).toBe('2.10');
    expect(filledRow['avg_fill_price_signed']).toBe('2.12');
    expect(filledRow['slippage_vs_mid_usd']).toBe('24.00');
    expect(filledRow['slippage_vs_mid_bps']).toBe('600.00');
    expect(filledRow['context_json']).toBe(JSON.stringify(testCtx));

    expect(workingRow['mid_at_click_signed']).toBe('2.00');
    expect(workingRow['slippage_vs_mid_usd']).toBeNull();
    expect(workingRow['slippage_vs_mid_bps']).toBeNull();

    expect(j.metrics).toMatchObject({
      slippageTotalUsd: '24.00',
      netSlippageVsMidUsd: '24.00',
      slippageMeanBps: '600.00',
      meanSlippageBps: '600.00',
      pctFilledAtOrBetterThanMid: 0,
    });

    // 3. DIAGONAL_AMERICAN + entry === 0n strategy in openDefinedRiskUsd (covered diag debit $0 + open debit $424 => $424, not null)
    h.store.upsertStrategy({
      strategyId: 'diag-zero-entry',
      venue: 'LOCAL_SIM',
      strategyType: 'CUSTOM_DEFINED',
      underlying: 'SPY',
      multiplier: 100,
      openQty: 1,
      openNetDebitMicros: 0n,
      realizedPnlMicros: 0n,
      status: 'OPEN',
      legs: [
        { symbol: spyDiagLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: spyShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      openedAtUtcMs: h.getNowMs(),
      updatedAtUtcMs: h.getNowMs(),
    });
    const summary = await service.getAccountSummary();
    expect(summary.openDefinedRiskUsd).toBe('924.00');
  });

  it('supports fractional USD cash balances in EXEC_LOCAL_SIM_INITIAL_CASH_USD and POST /api/v1/exec/sim/reset', async () => {
    const origin = 'http://127.0.0.1:5173';
    const runtime = new MarketRuntime({ apiKey: '', enableWs: false });
    const execService = createDefaultExecutionService(
      { VITEST: 'true', EXEC_LOCAL_SIM_INITIAL_CASH_USD: '11337.86' },
      runtime,
    );
    expect(execService.localSimBroker?.computeAccountingLedgerReport().initialCashMicros).toBe(11_337_860_000n);
    expect(execService.localSimBroker?.computeAccountingLedgerReport().driftMicros).toBe(0n);

    const server = createHttpWsServer({
      host: '127.0.0.1',
      port: 0,
      runtime,
      executionService: execService,
      env: { ALLOWED_ORIGINS: origin },
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    cleanups.push(() => server.stop());
    const addr = await server.start();
    const base = `http://127.0.0.1:${String(addr.port)}`;

    const acc0 = await fetch(`${base}/api/v1/exec/account`, { headers: { origin } });
    expect(acc0.status).toBe(200);
    const accData = (await acc0.json()) as Record<string, unknown>;
    expect(accData['cash']).toBe('11337.86');

    const resetStr = await fetch(`${base}/api/v1/exec/sim/reset`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ initialCashUsd: '11337.86' }),
    });
    expect(resetStr.status).toBe(200);
    const resetData = (await resetStr.json()) as Record<string, unknown>;
    expect(resetData['cash']).toBe('11337.86');
    expect(execService.localSimBroker?.computeAccountingLedgerReport().initialCashMicros).toBe(11_337_860_000n);
    expect(execService.localSimBroker?.computeAccountingLedgerReport().driftMicros).toBe(0n);

    const badReset = await fetch(`${base}/api/v1/exec/sim/reset`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ initialCashUsd: 'not-a-number' }),
    });
    expect(badReset.status).toBe(400);
  });

  it('enforces >=500ms CALIBRATED_COB cooldown and deduplicates AWAITING_WS_ACTIVITY and COB_ATTEMPT_MISSED across rapid pulses', async () => {
    let nowMs = Date.parse('2026-12-15T15:20:00Z');
    const spyLong = 'SPY261218C00600000';
    const spyShort = 'SPY261218C00605000';
    const qqqLong = 'QQQ261218C00500000';
    const qqqShort = 'QQQ261218C00505000';

    const optionQuotes = new Map<string, LiveOptionQuoteSnapshot>();
    const setWsQuote = (symbol: string, bid: number, ask: number): void => {
      const opra = toOpra(symbol);
      const prev = optionQuotes.get(opra);
      optionQuotes.set(opra, {
        symbol: opra,
        underlying: 'SPY',
        time: Math.floor(nowMs / 1_000),
        bid,
        ask,
        mid: 0.5 * (bid + ask),
        last: ask,
        size: 10,
        bidSize: 10,
        askSize: 10,
        quoteTimestampMs: nowMs,
        quoteTimestamp: Math.floor(nowMs / 1_000),
        quoteSeq: (prev?.quoteSeq ?? 0) + 1,
        quoteQuality: 'VALID_TWO_SIDED',
        tradeTimestampMs: nowMs,
        tradeTimestamp: Math.floor(nowMs / 1_000),
        tradeVolume: (prev?.tradeVolume ?? 0) + 1,
        tradeCount: (prev?.tradeCount ?? 0) + 1,
      });
    };

    setWsQuote(spyLong, 3.0, 3.6);
    setWsQuote(spyShort, 1.4, 1.6);

    const port: LivePricingRuntimePort = {
      getLiveOptionQuoteSnapshot: (symbol) => optionQuotes.get(toOpra(symbol)),
      getLiveUnderlyingQuote: (symbol) => ({
        symbol: symbol.trim().toUpperCase(),
        price: symbol.trim().toUpperCase() === 'QQQ' ? 502 : 602,
        asOfUtcMs: nowMs,
      }),
      fetchOptionsUnifiedSnapshot: (): Promise<LiveSnapshotFallbackResponse> =>
        Promise.resolve({
          stocks: [],
          options: [],
          optionQuoteDetailsByTicker: {
            [toOpra(qqqLong)]: {
              ticker: toOpra(qqqLong),
              bid: 3.4,
              ask: 3.5,
              bidSize: 10,
              askSize: 10,
              quoteTimestampMs: nowMs,
              subSecondTimestamp: true,
            },
            [toOpra(qqqShort)]: {
              ticker: toOpra(qqqShort),
              bid: 1.4,
              ask: 1.5,
              bidSize: 10,
              askSize: 10,
              quoteTimestampMs: nowMs,
              subSecondTimestamp: true,
            },
          },
        }),
      nowWallMs: () => nowMs,
      hrtimeNs: () => BigInt(nowMs) * 1_000_000n,
    };

    const pricing = new LivePricingService(port, { maxQuoteAgeMs: 60_000 });
    const store = new ExecStoreV2(':memory:');
    cleanups.push(() => {
      store.close();
    });
    const broker = new LocalSimBroker({
      store,
      pricing,
      nowMs: () => nowMs,
      config: {
        matchingPolicy: 'CALIBRATED_COB',
        latencyMs: 0,
        allowOpeningWindowForTest: true,
        maxQuoteAgeMs: 60_000,
      },
    });

    // Passive WS order: pPass=$1.40, pNat=$2.20, W=$0.80, limit=$1.32 => alpha=-0.10, alphaEff=-0.14
    await broker.submitOrder({
      orderId: 'cooldown-ws-1',
      clientOrderId: 'qot_cooldown_ws_1',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: spyShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 1_320_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: nowMs,
    });

    // Passive REST_SNAPSHOT order: intra-spread without WS
    await broker.submitOrder({
      orderId: 'dedup-rest-1',
      clientOrderId: 'qot_dedup_rest_1',
      venue: 'LOCAL_SIM',
      action: 'OPEN',
      underlying: 'QQQ',
      qty: 1,
      legs: [
        { symbol: qqqLong, side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
        { symbol: qqqShort, side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
      ],
      limitNetDebitMicros: 2_000_000n,
      timeInForce: 'DAY',
      routingPolicy: { matchingPolicy: 'CALIBRATED_COB', algorithm: 'DIRECT_COB', exchangeProfile: 'PRO_RATA_NEUTRAL' },
      submittedAtUtcMs: nowMs,
    });

    // 10 pulses separated by 100ms on identical NBBO (t + 0, +100, ..., +900ms)
    const t0 = nowMs;
    for (let i = 0; i < 10; i++) {
      nowMs = t0 + i * 100;
      const fills = await broker.evaluateWorkingOrders(nowMs);
      expect(fills).toHaveLength(0);
    }

    const restEventsBefore = store.listOrderEvents('dedup-rest-1');
    expect(restEventsBefore.filter((e) => e.eventType === 'AWAITING_WS_ACTIVITY')).toHaveLength(1);

    const wsMissEventsBefore = store
      .listOrderEvents('cooldown-ws-1')
      .filter((e) => e.eventType === 'COB_ATTEMPT_MISSED');
    expect(wsMissEventsBefore).toHaveLength(1);

    // Move WS NBBO favorably by $0.01 (+0.0125 alpha <= 0.02 reset threshold) at t0+1000ms -> logs 2nd miss with attemptCount === 3 (<=2 evaluations in 0..900ms)
    nowMs = t0 + 1_000;
    setWsQuote(spyLong, 2.99, 3.59);
    setWsQuote(spyShort, 1.4, 1.6);
    await broker.evaluateWorkingOrders(nowMs);

    const wsMissEventsAfter = store
      .listOrderEvents('cooldown-ws-1')
      .filter((e) => e.eventType === 'COB_ATTEMPT_MISSED');
    expect(wsMissEventsAfter).toHaveLength(2);
    const secondPayload = JSON.parse(wsMissEventsAfter[1]?.payloadJson ?? '{}') as Record<string, unknown>;
    expect(secondPayload['attemptCount']).toBe(3);
  });
});
