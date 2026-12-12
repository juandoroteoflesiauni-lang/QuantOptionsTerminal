import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlpacaMlegOrder, EnvMode, ExecWsEventDto, LimitWalkerConfigDto, OrderIntentRequestDto, PriceType } from '../src/core/execution/index.js';
import { AlpacaHttpError } from '../src/server/execution/alpacaBrokerClient.js';
import type { AlpacaOrderPatch, AlpacaStreamEvent, BrokerRecord } from '../src/server/execution/alpacaBrokerClient.js';
import { loadAlpacaConfig } from '../src/server/execution/alpacaConfig.js';
import { AlpacaPricingService } from '../src/server/execution/alpacaPricingService.js';
import { ExecutionService } from '../src/server/execution/executionService.js';
import { JournalStore } from '../src/server/execution/journalStore.js';
import { prepareWalker } from '../src/server/execution/limitWalker.js';

const timestamp = Date.parse('2026-12-11T16:30:00Z');
const upper = 'SPY261218C00610000';
const lower = 'SPY261218C00605000';
const config = loadAlpacaConfig({ VITEST: 'true', ALPACA_PAPER_KEY_ID: 'PK-fixture', ALPACA_PAPER_SECRET_KEY: 'fixture' });
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(timestamp);
});
afterEach(async () => {
  try { for (const close of cleanup.splice(0)) await close(); }
  finally { vi.useRealTimers(); }
});

function setup(options: { fallback?: number; status?: string; immediate?: boolean; earlyChild?: string;
  earlyInitialStatus?: string; lostReplace?: boolean; cancelError?: boolean; ambiguousFallback?: boolean } = {}) {
  const journal = new JournalStore(':memory:');
  const events: ExecWsEventDto[] = [];
  let send: (event: AlpacaStreamEvent) => void | Promise<void> = () => {
    throw new Error('BROKER_SUBSCRIPTION_MISSING');
  };
  let active: BrokerRecord = {};
  let holdReplace: Promise<void> | undefined;
  let holdResubmit: Promise<BrokerRecord> | undefined;
  let count = 0;
  const update = async (status: string, fields: BrokerRecord = {}, alpacaEvent = status) => {
    active = { ...active, status, ...fields };
    await send({ env: 'PAPER', type: 'trade_update', synchronized: true,
      data: { event: alpacaEvent, timestamp: new Date().toISOString(), order: active } });
  };
  const health = async (synchronized: boolean) => send(synchronized
    ? { env: 'PAPER', type: 'health', state: 'READY', synchronized: true }
    : { env: 'PAPER', type: 'health', state: 'BACKOFF', synchronized: false });
  const submit = vi.fn(async (_env: EnvMode, order: AlpacaMlegOrder) => {
    const initial = { ...order, id: 'physical-' + String(++count), status: options.status ?? 'new', filled_qty: '0' };
    if (count > 1 && options.ambiguousFallback) throw new Error('POST timeout');
    if (count > 1 && holdResubmit !== undefined) {
      active = { ...initial, ...await holdResubmit };
      return active;
    }
    active = initial;
    if (options.immediate) active = { ...active, status: 'filled', filled_qty: order.qty, filled_avg_price: order.limit_price };
    const response = active;
    if (options.earlyInitialStatus !== undefined) {
      await update(options.earlyInitialStatus);
      vi.setSystemTime(Date.now() + 1);
    }
    return response;
  });
  const cancel = vi.fn((env: EnvMode, id: string) => {
    expect(env).toBe('PAPER');
    expect(id).toMatch(/^physical-/);
    return options.cancelError ? Promise.reject(new AlpacaHttpError(500, null, 'Cancel failed')) : Promise.resolve();
  });
  const replace = vi.fn(async (_env: EnvMode, id: string, patch: AlpacaOrderPatch) => {
    expect(id).toBe(active['id']);
    if (options.fallback !== undefined) throw new AlpacaHttpError(options.fallback, null, 'Replace rejected');
    const previous = active;
    const child = { ...previous, ...patch, id: 'physical-' + String(++count), replaces: id, status: 'pending_replace' };
    active = child;
    if (options.earlyChild !== undefined) {
      await update(options.earlyChild);
      vi.setSystemTime(Date.now() + 1);
    }
    await holdReplace;
    if (options.lostReplace) throw new Error('Lost response');
    return { ...child, status: options.earlyChild === undefined ? child.status : 'new' };
  });
  const cancelAll = vi.fn(async (env: EnvMode) => {
    const id = active['id'];
    if (typeof id === 'string') await cancel(env, id);
    return [{ id, status: 200 }];
  });
  const broker = {
    getAccount: () => Promise.resolve({ equity: '100000.00', buying_power: '90000.00' }),
    listPositions: () => Promise.resolve([]),
    listOpenOrders: () => Promise.resolve([]),
    getOrderByClientOrderId: () => options.ambiguousFallback ? Promise.reject(new Error('GET timeout')) : Promise.resolve(active),
    submitMlegOrder: submit,
    replaceOrder: replace,
    cancelOrder: cancel,
    cancelAllOrders: cancelAll,
    subscribeTradeUpdates: (_env: 'PAPER' | 'LIVE', emit: typeof send) => { send = emit; return () => {}; },
  };
  const pricing = new AlpacaPricingService({
    fetchTradierQuotesSafe: symbols => Promise.resolve({ apiEnv: 'prod',
      quotes: symbols.map(symbol => ({ symbol, bid: symbol === lower ? 1.50 : 0.40,
        ask: symbol === lower ? 1.60 : 0.50, asOfUtcSec: Math.floor(Date.now() / 1000) })) }),
    getSnapshot: () => Promise.resolve({ volSurfaceSummary: null }),
  });
  const service = new ExecutionService({ config, pricing, broker, journal, closeJournal: true });
  service.start();
  service.subscribe(event => events.push(event));
  cleanup.push(() => service.close());
  const walk = async (priceType: PriceType = 'CREDIT', qty = 1, overrides: Partial<LimitWalkerConfigDto> = {}) => {
    const credit = priceType === 'CREDIT';
    const intent: OrderIntentRequestDto = { env: 'PAPER', action: 'OPEN', underlying: 'SPY', qty,
      strategyType: credit ? 'BEAR_CALL_CREDIT' : 'BULL_CALL_DEBIT', priceType, limitPriceAbs: '1.25',
      legs: [{ symbol: lower, side: credit ? 'sell' : 'buy', ratioQty: 1 },
        { symbol: upper, side: credit ? 'buy' : 'sell', ratioQty: 1 }],
      walkerConfig: { enabled: true, startAt: 'MID', stepSize: '0.01', intervalSeconds: 5, maxConcessionFromStart: '0.10',
        hardPriceCapAbs: credit ? '1.00' : '1.20', ...overrides },
    };
    const preview = await service.createDryRunPreview(intent);
    expect(preview.errors).toEqual([]);
    if (preview.previewToken === null) throw new Error('PREVIEW_TOKEN_MISSING');
    return service.submitPreview({ previewToken: preview.previewToken, confirmEnv: 'PAPER' });
  };
  const snapshot = () => send({ env: 'PAPER', type: 'snapshot', synchronized: false, openOrders: [], positions: [] });
  const ticks = () => events.filter(e => e.type === 'walker_tick');
  const step = () => vi.advanceTimersByTimeAsync(5000);
  return { journal, service, update, health, walk, ticks, step, submit, replace, cancel, snapshot,
    setBrokerRow: (row: BrokerRecord) => { active = { ...active, ...row }; },
    hold: (promise: Promise<void>) => { holdReplace = promise; },
    holdFallback: (promise: Promise<BrokerRecord>) => { holdResubmit = promise; } };
}

// Numeric expectations were cross-checked with an independent Python Fraction/Decimal fixture.
describe('Alpaca LimitWalker', () => {
  it('records an immediate fill at MID with zero steps and zero slippage', async () => {
    const run = setup({ immediate: true });
    await run.health(true);
    const order = await run.walk();
    expect(order.walkerId).toBe(order.orderId);
    expect(run.submit.mock.calls[0]?.[1].limit_price).toBe('-1.10');
    expect(run.service.getJournal(10, 0)).toMatchObject({
      entries: [{ status: 'FILLED', walker_steps: 0, slippage_vs_mid_usd: '0.00' }],
      metrics: { totalFilledOrders: 1, netSlippageVsMidUsd: '0.00', meanSlippageBps: '0.00',
        avgWalkerSteps: 0, pctFilledAtOrBetterThanMid: 100 },
    });
    await run.step();
    expect(run.replace).not.toHaveBeenCalled();
  });

  it.each([
    ['CREDIT', '1.08', '0.10', ['-1.09', '-1.08'], '1.08'],
    ['DEBIT', '1.20', '0.02', ['1.11', '1.12'], '1.12'],
  ] as const)('walks %s one cent per interval and halts at the first cap',
    async (priceType, hardPriceCapAbs, maxConcessionFromStart, prices, last) => {
      const run = setup();
      await run.health(true);
      await run.walk(priceType, 1, { hardPriceCapAbs, maxConcessionFromStart });
      expect(run.ticks().at(-1)?.nextStepAtUtcMs).toBe(timestamp + 5000);
      for (const price of prices) {
        await run.step();
        expect(run.replace.mock.calls.at(-1)?.[2]).toEqual({ limit_price: price });
        await run.update('new');
      }
      await run.step();
      expect(run.ticks().at(-1)).toMatchObject({ status: 'MAX_CAP_REACHED', step: 2,
        currentLimitPriceAbs: last, startPriceAbs: '1.10', hardPriceCapAbs, nextStepAtUtcMs: null });
      expect(run.ticks().filter(tick => tick.status === 'WALKING').length).toBeGreaterThanOrEqual(2);
      await run.step();
      expect(run.replace).toHaveBeenCalledTimes(2);
      expect(run.cancel).not.toHaveBeenCalled();
    });

  it('does not PATCH pending states or a disconnected broker', async () => {
    const run = setup({ status: 'pending_new' });
    await run.health(true);
    await run.walk();
    for (const status of ['pending_new', 'accepted', 'pending_replace', 'pending_cancel']) {
      await run.update(status);
      await run.step();
      expect(run.ticks().at(-1)?.deferredReason).toBe('WAITING_FOR_STABLE_ORDER');
    }
    await run.update('pending_cancel', { filled_qty: '0' }, 'partial_fill');
    await run.step();
    expect(run.replace).not.toHaveBeenCalled();
    run.setBrokerRow({ status: undefined });
    await run.snapshot();
    await run.health(true);
    await run.step();
    expect(run.replace).not.toHaveBeenCalled();
    await run.health(false);
    await run.update('new');
    await run.step();
    expect(run.ticks().at(-1)?.deferredReason).toBe('BROKER_NOT_SYNCHRONIZED');
    expect(run.replace).not.toHaveBeenCalled();
    await run.health(true);
    await run.step();
    expect(run.replace).toHaveBeenCalledTimes(1);
    await run.step();
    expect(run.replace).toHaveBeenCalledTimes(1);
  });

  it('tracks three PATCH successors (including early WS updates) for Kill Switch', async () => {
    const run = setup({ earlyChild: 'new' });
    await run.health(true);
    const order = await run.walk();
    for (let i = 0; i < 3; i++) await run.step();
    expect(run.replace.mock.calls.map(call => call[1])).toEqual(['physical-1', 'physical-2', 'physical-3']);
    expect(run.journal.listOrderEvents(order.orderId).map(e => e['alpaca_order_id']))
      .toEqual(['physical-1', 'physical-2', 'physical-3', 'physical-4']);
    await run.service.triggerKillSwitch();
    expect(run.cancel).toHaveBeenCalledExactlyOnceWith('PAPER', 'physical-4');
    await run.step();
    expect(run.replace).toHaveBeenCalledTimes(3);
  });

  it('waits for cancel acknowledgment before reposting exactly the unfilled contracts', async () => {
    const run = setup({ fallback: 422 });
    await run.health(true);
    const order = await run.walk('CREDIT', 3);
    await run.update('partially_filled', { filled_qty: '1', filled_avg_price: '-1.11' }, 'partial_fill');
    await run.step();
    expect(run.ticks().at(-1)).toMatchObject({ status: 'FALLBACK_CANCELING', filledQty: 1, totalQty: 3 });
    expect(run.cancel).toHaveBeenCalledExactlyOnceWith('PAPER', 'physical-1');
    expect(run.submit).toHaveBeenCalledTimes(1);
    expect(run.service.getJournal(1, 0).metrics.totalFilledOrders).toBe(0);
    await run.update('canceled');
    await vi.advanceTimersByTimeAsync(0);
    expect(run.submit).toHaveBeenCalledTimes(2);
    expect(run.submit.mock.calls[1]?.[1]).toMatchObject({ qty: '2', limit_price: '-1.09',
      client_order_id: 'qot_PAPER_' + order.orderId + '_w1' });
    await run.update('filled', { filled_qty: '2', filled_avg_price: '-1.08' }, 'fill');
    expect(run.ticks().at(-1)).toMatchObject({ status: 'FILLED', step: 1, filledQty: 3 });
    expect(run.service.getJournal(1, 0)).toMatchObject({ entries: [{ status: 'FILLED', filled_qty: 3, walker_steps: 1,
      avg_fill_price_signed: '-1.09', slippage_vs_mid_usd: '-3.00', slippage_vs_mid_bps: '-90.909091' }],
      metrics: { totalFilledOrders: 1, netSlippageVsMidUsd: '-3.00', meanSlippageBps: '-90.909091',
        avgWalkerSteps: 1, pctFilledAtOrBetterThanMid: 0 } });
    await run.step();
    expect(run.replace).toHaveBeenCalledTimes(1);
  });

  it('does not repost when the original order fills while fallback is waiting', async () => {
    const run = setup({ fallback: 403 });
    await run.health(true);
    await run.walk('CREDIT', 3);
    await run.step();
    expect(run.cancel).toHaveBeenCalledExactlyOnceWith('PAPER', 'physical-1');
    await run.update('filled', { filled_qty: '3', filled_avg_price: '-1.11' }, 'fill');
    await run.update('canceled');
    await run.step();
    expect(run.submit).toHaveBeenCalledTimes(1);
    expect(run.ticks().at(-1)?.status).toBe('FILLED');
    expect(run.service.getJournal(1, 0).metrics).toMatchObject({
      netSlippageVsMidUsd: '3.00', meanSlippageBps: '90.909091', pctFilledAtOrBetterThanMid: 100 });
  });

  it('uses a single cumulative fill stream across PATCH successors', async () => {
    const run = setup();
    await run.health(true);
    await run.walk('DEBIT', 3);
    await run.update('partially_filled', { filled_qty: '1', filled_avg_price: '1.10' });
    await run.step();
    await run.update('partially_filled');
    await run.update('filled', { filled_qty: '3', filled_avg_price: '1.12' });
    expect(run.service.getJournal(1, 0).entries[0]).toMatchObject({
      filled_qty: 3, avg_fill_price_signed: '1.12', slippage_vs_mid_usd: '-6.00', status: 'FILLED',
    });
  });

  it('reconciles a missed cancel before resuming and honors the synchronization guard', async () => {
    const run = setup({ fallback: 422 });
    await run.health(true);
    await run.walk();
    await run.step();
    await run.health(false);
    run.setBrokerRow({ status: 'canceled' });
    await run.snapshot();
    expect(run.submit).toHaveBeenCalledTimes(1);
    await run.health(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.submit).toHaveBeenCalledTimes(2);
  });

  it('waits for an in-flight PATCH before cancelling by logical order ID', async () => {
    const run = setup();
    let release = () => {};
    run.hold(new Promise<void>(resolve => { release = resolve; }));
    await run.health(true);
    const order = await run.walk();
    await run.step();
    const cancel = run.service.cancelActiveOrder(order.orderId);
    expect(run.cancel).not.toHaveBeenCalled();
    release();
    await cancel;
    expect(run.cancel).toHaveBeenCalledExactlyOnceWith('PAPER', 'physical-2');
    await run.step();
    expect(run.replace).toHaveBeenCalledTimes(1);
  });

  it('keeps earlier pending WS states when newer REST receipts report new', async () => {
    const run = setup({ earlyInitialStatus: 'pending_new', earlyChild: 'pending_replace' });
    await run.health(true);
    await run.walk();
    await run.step();
    expect(run.replace).not.toHaveBeenCalled();
    await run.update('new');
    await run.step();
    expect(run.replace).toHaveBeenCalledTimes(1);
    await run.step();
    expect(run.replace).toHaveBeenCalledTimes(1);
    expect(run.ticks().at(-1)?.deferredReason).toBe('WAITING_FOR_STABLE_ORDER');
  });

  it('adopts a WS-confirmed child if the PATCH response is lost', async () => {
    const run = setup({ earlyChild: 'new', lostReplace: true });
    await run.health(true);
    const order = await run.walk();
    await run.step();
    expect(run.journal.getOrder('PAPER', order.orderId)).toMatchObject({ active_alpaca_order_id: 'physical-2' });
    await run.service.cancelActiveOrder(order.orderId);
    expect(run.cancel).toHaveBeenCalledExactlyOnceWith('PAPER', 'physical-2');
  });

  it('holds the fallback POST until the broker reports quantity and average together', async () => {
    const run = setup({ fallback: 422 });
    await run.health(true);
    await run.walk('CREDIT', 3);
    await run.step();
    await run.update('canceled', { filled_qty: undefined });
    await run.update('canceled', { filled_qty: '1', filled_avg_price: null });
    await run.step();
    expect(run.submit).toHaveBeenCalledTimes(1);
    run.setBrokerRow({ status: 'canceled', filled_qty: '1', filled_avg_price: '-1.10' });
    await run.step();
    expect(run.submit).toHaveBeenCalledTimes(2);
    expect(run.submit.mock.calls[1]?.[1].qty).toBe('2');
  });

  it('cancels a late fallback child after an ambiguous POST and explicit cancel', async () => {
    const run = setup({ fallback: 422, ambiguousFallback: true });
    await run.health(true);
    const order = await run.walk();
    await run.step();
    await run.update('canceled');
    await vi.advanceTimersByTimeAsync(0);
    await run.service.cancelActiveOrder(order.orderId);
    await expect(run.service.setSessionEnv('PAPER')).rejects.toMatchObject({ code: 'EXECUTION_BUSY' });
    const child = run.submit.mock.calls[1]?.[1];
    expect(child).toBeDefined();
    await run.update('new', { ...child, id: 'physical-2', filled_qty: '0' });
    expect(run.cancel.mock.calls.map(call => call[1])).toEqual(['physical-1', 'physical-2']);
  });

  it('records a conflicting terminal child without retrying the fallback POST', async () => {
    const run = setup({ fallback: 422 });
    let release: (row: BrokerRecord) => void = () => {};
    run.holdFallback(new Promise<BrokerRecord>(resolve => { release = resolve; }));
    await run.health(true);
    const order = await run.walk('CREDIT', 3);
    await run.step();
    await run.update('canceled');
    await vi.advanceTimersByTimeAsync(0);
    await run.update('canceled', { filled_qty: '1', filled_avg_price: '-1.10' });
    release({ status: 'filled', filled_qty: '3', filled_avg_price: '-1.09' });
    await run.step();
    expect(run.submit).toHaveBeenCalledTimes(2);
    expect(run.ticks().at(-1)?.status).toBe('FAILED');
    expect(run.journal.listOrderEvents(order.orderId).at(-1)).toMatchObject({
      event_type: 'successor_conflict', alpaca_order_id: 'physical-2', alpaca_status: 'filled', filled_qty: 3,
    });
  });

  it('reports an explicit cancel rejection and leaves the order unreposted', async () => {
    const run = setup({ fallback: 422 });
    await run.health(true);
    await run.walk();
    await run.step();
    await run.update('new', {}, 'order_cancel_rejected');
    await run.step();
    expect(run.submit).toHaveBeenCalledTimes(1);
    expect(run.ticks().at(-1)).toMatchObject({ status: 'FAILED', deferredReason: 'FALLBACK_CANCEL_REJECTED' });
  });

  it('reports a failed cancel-on-cap request', async () => {
    const run = setup({ cancelError: true });
    await run.health(true);
    await run.walk('CREDIT', 1, { hardPriceCapAbs: '1.10', cancelOnCap: true });
    await run.step();
    expect(run.cancel).toHaveBeenCalledExactlyOnceWith('PAPER', 'physical-1');
    expect(run.ticks().at(-1)).toMatchObject({ status: 'MAX_CAP_REACHED', deferredReason: 'CAP_CANCEL_FAILED' });
  });

  it('rounds MID to the configured tick and keeps a legal CUSTOM price', () => {
    const config: LimitWalkerConfigDto = { enabled: true, startAt: 'MID', intervalSeconds: 20, stepSize: '0.05',
      maxConcessionFromStart: '0.20', hardPriceCapAbs: '1.00' };
    expect(prepareWalker(config, 'CREDIT', '1.25', -1_125_000n, 50_000n).start).toBe(1_100_000n);
    expect(prepareWalker({ ...config, startAt: 'CUSTOM' }, 'CREDIT', '1.25', -1_125_000n, 50_000n).start).toBe(1_250_000n);
    expect(() => prepareWalker({ ...config, startAt: 'CUSTOM' }, 'CREDIT', '1.26', -1_125_000n, 50_000n))
      .toThrow('INVALID_LIMIT_WALKER');
  });
});
