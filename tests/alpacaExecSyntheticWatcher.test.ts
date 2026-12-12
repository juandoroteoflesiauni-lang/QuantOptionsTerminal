import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlpacaMlegOrder, EnvMode, ExecWsEventDto } from '../src/core/execution/index.js';
import type { AlpacaStreamEvent } from '../src/server/execution/alpacaBrokerClient.js';
import { loadAlpacaConfig } from '../src/server/execution/alpacaConfig.js';
import { AlpacaPricingService } from '../src/server/execution/alpacaPricingService.js';
import { routeExecution } from '../src/server/execution/executionRouter.js';
import { ExecutionService } from '../src/server/execution/executionService.js';
import { JournalStore } from '../src/server/execution/journalStore.js';
import type { SyntheticRuleInput } from '../src/server/execution/journalStore.js';
import type { RuleNoticeCode } from '../src/server/execution/syntheticWatcher.js';

const spyShort = 'SPY261218C00605000';
const spyLong = 'SPY261218C00610000';
const qqqShort = 'QQQ261218C00505000';
const qqqLong = 'QQQ261218C00510000';
const base = Date.parse('2026-12-11T15:00:00Z');
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function leg(symbol: string, side: 'long' | 'short') {
  return { symbol, asset_class: 'us_option', side, qty: '1', avg_entry_price: '1.50' };
}

const spy = [leg(spyShort, 'short'), leg(spyLong, 'long')];
const qqq = [leg(qqqShort, 'short'), leg(qqqLong, 'long')];
type Bar = { readonly time: number; readonly high: number; readonly close: number };
type Event = ExecWsEventDto & { readonly ruleNotice?: { readonly ruleId: string; readonly code: RuleNoticeCode } };

function candle(openIso: string, close: number): Bar {
  return { time: Date.parse(openIso) / 1000, high: 720, close };
}

function setup({ path = ':memory:', positions = spy, initial = base } = {}) {
  let now = initial;
  let rows = positions;
  let debit: number | null = 1.50;
  let bars: readonly Bar[] = [];
  let snapshotTime: number | undefined;
  let quoteBarrier: Promise<void> | undefined;
  let accountBarrier: Promise<void> | undefined;
  let accountEntered: (() => void) | undefined;
  let quotesEntered: (() => void) | undefined;
  let tradeUpdates: ((event: AlpacaStreamEvent) => void | Promise<void>) | undefined;
  const config = loadAlpacaConfig({ VITEST: 'true', EXEC_SQLITE_PATH: path,
    ALPACA_PAPER_KEY_ID: 'PK-fixture', ALPACA_PAPER_SECRET_KEY: 'fixture' });
  const journal = new JournalStore(path);
  const submitMlegOrder = vi.fn((env: EnvMode, order: AlpacaMlegOrder) => {
    expect(env).toBe('PAPER');
    return Promise.resolve({ ...order, id: 'auto-close', status: 'new', filled_qty: '0' });
  });
  const getAccount = vi.fn(async () => {
    accountEntered?.();
    await accountBarrier;
    return { equity: '100000.00', buying_power: '90000.00' };
  });
  const broker = {
    getAccount,
    listPositions: () => Promise.resolve(rows),
    listOpenOrders: () => Promise.resolve([]),
    getOrderByClientOrderId: () => Promise.resolve({}),
    submitMlegOrder,
    replaceOrder: () => Promise.resolve({}),
    cancelOrder: () => Promise.resolve(),
    cancelAllOrders: () => Promise.resolve([]),
    subscribeTradeUpdates: (env: EnvMode, listener: typeof tradeUpdates) => {
      expect(env).toBe('PAPER');
      tradeUpdates = listener;
      return () => { tradeUpdates = undefined; };
    },
  };
  const quoteRequests = vi.fn(async (symbols: readonly string[]) => {
    quotesEntered?.();
    await quoteBarrier;
    const value = debit;
    return { apiEnv: 'prod' as const, quotes: value === null ? [] : symbols.map(symbol => {
      const isShort = symbol === spyShort || symbol === qqqShort;
      const bid = isShort ? Number((value + 0.20).toFixed(2)) : 0.30;
      const ask = isShort ? Number((value + 0.30).toFixed(2)) : 0.40;
      return { symbol, bid, ask, asOfUtcSec: Math.floor(now / 1000) };
    }) };
  });
  const pricing = new AlpacaPricingService({
    fetchTradierQuotesSafe: quoteRequests,
    getSnapshot: () => Promise.resolve({ volSurfaceSummary: null }),
  }, () => Math.floor(now / 1000));
  const closedBars = vi.fn(() => Promise.resolve({ bars, asOfUtcSec: snapshotTime ?? Math.floor(now / 1000) }));
  const service = new ExecutionService({ config, journal, broker, pricing, nowMs: () => now, closedBars,
    watcherIntervalMs: 3000, closeJournal: true });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await service.close();
  };
  cleanup.push(close);
  const events: Event[] = [];
  service.subscribe(event => { events.push(event); });
  service.start();
  const health = async (synchronized: boolean) => {
    if (tradeUpdates === undefined) throw new Error('TEST_SUBSCRIPTION_MISSING');
    await tradeUpdates(synchronized ? { env: 'PAPER', type: 'health', synchronized: true, state: 'READY' }
      : { env: 'PAPER', type: 'health', synchronized: false, state: 'BACKOFF' });
  };
  const strategy = async (underlying = 'SPY') => {
    const { combos } = await service.getGroupedPositions();
    const combo = combos.find(item => item.underlying === underlying);
    if (combo === undefined) throw new Error('TEST_COMBO_MISSING');
    return combo.strategyId;
  };
  const tick = async (at: number, premium?: number | null) => {
    now = at;
    if (premium !== undefined) debit = premium;
    await service.tickSyntheticWatcher(at);
  };
  const triggered = () => events.filter(event => event.type === 'rule_triggered');
  const notices = () => events.flatMap(event => event.ruleNotice === undefined ? [] : [event.ruleNotice]);
  const rule = (strategyId: string, options: Partial<SyntheticRuleInput> = {}): SyntheticRuleInput => ({
    ruleId: 'rule-1', strategyId, env: 'PAPER', enabled: true, mode: 'ALERT_ONLY',
    tpCloseDebitAbs: null, slCloseDebitAbs: '2.70', structural: null, debounceSeconds: 10,
    autoExecConfirmedAtUtcMs: null, ...options,
  });
  return { service, journal, submitMlegOrder, quoteRequests, getAccount, closedBars, strategy, tick, rule, triggered,
    notices, health, close, events, setBars: (value: readonly Bar[], asOf?: number) => { bars = value; snapshotTime = asOf; },
    setNow: (value: number) => { now = value; },
    setPositions: (value: typeof rows) => { rows = value; },
    holdQuotes: (promise: Promise<void>, entered?: () => void) => { quoteBarrier = promise; quotesEntered = entered; },
    holdAccount: (promise: Promise<void>, entered?: () => void) => { accountBarrier = promise; accountEntered = entered; } };
}

async function routerFor(service: ExecutionService) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    void routeExecution(req, res, url, service);
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => { if (error === undefined) resolve(); else reject(error); });
  }));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TEST_SERVER_MISSING_ADDRESS');
  const send = (method: 'POST' | 'PATCH', body: Record<string, unknown>, id?: string) => fetch(
    'http://127.0.0.1:' + String(address.port) + '/api/v1/exec/rules' + (id === undefined ? '' : '/' + id),
    { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return send;
}

function latch() {
  let release = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

const structural = { timeframe: '1h', anchor: 'ZERO_GAMMA', direction: 'ABOVE', level: '717.10' } as const;
const walker = { enabled: true, startAt: 'MID', stepSize: '0.01', intervalSeconds: 20,
  maxConcessionFromStart: '0.05', hardPriceCapAbs: '2.30' } as const;

// The timestamps, closed-bar boundaries and premium streaks were checked against a Python reference.
describe('SyntheticWatcher', () => {
  it('requires a sustained premium beyond SL and resets on a healthy or unavailable quote', async () => {
    const run = setup();
    const strategyId = await run.strategy();
    await run.service.upsertRule(run.rule(strategyId), 'create');
    await run.health(true);
    for (const sec of [0, 3, 6]) await run.tick(base + sec * 1000, 3.10);
    await run.tick(base + 9000, 1.50);
    expect(run.triggered()).toHaveLength(0);
    for (const sec of [12, 15, 18]) await run.tick(base + sec * 1000, 3.10);
    await run.tick(base + 21000, null);
    expect(run.notices()).toEqual([{ ruleId: 'rule-1', strategyId, code: 'QUOTE_UNAVAILABLE' }]);
    for (const sec of [24, 27, 30, 33]) await run.tick(base + sec * 1000, 3.10);
    expect(run.triggered()).toHaveLength(0);
    await run.tick(base + 36000, 3.10);
    expect(run.triggered()).toEqual([expect.objectContaining({ branch: 'SL', preview: null })]);
    expect(run.service.getRule('rule-1')).toMatchObject({ triggered_at_utc_ms: base + 36000 });
  });

  it('starts the debounce at quote observation time even when the first request is slow', async () => {
    const run = setup();
    await run.service.upsertRule(run.rule(await run.strategy()), 'create');
    await run.health(true);
    const quote = latch();
    const entered = latch();
    run.holdQuotes(quote.promise, entered.release);
    const evaluation = run.tick(base, 3.10);
    await entered.promise;
    run.setNow(base + 5000);
    quote.release();
    await evaluation;
    for (const sec of [6, 9, 12]) await run.tick(base + sec * 1000, 3.10);
    expect(run.triggered()).toHaveLength(0);
    await run.tick(base + 15000, 3.10);
    expect(run.triggered()).toEqual([expect.objectContaining({ branch: 'SL' })]);
    expect(run.service.getRule('rule-1')).toMatchObject({ triggered_at_utc_ms: base + 15000 });
  });

  it('claims TP before publication and permanently disarms SL', async () => {
    const run = setup();
    const rule = run.rule(await run.strategy(), { tpCloseDebitAbs: '0.92', debounceSeconds: 0 });
    await run.service.upsertRule(rule, 'create');
    let atEmission: unknown;
    run.service.subscribe(event => {
      if (event.type === 'rule_triggered') atEmission = run.service.getRule(rule.ruleId);
    });
    await run.health(true);
    await Promise.all([run.tick(base, 0.92), run.tick(base, 0.92)]);
    await run.tick(base + 3000, 3.10);
    expect(run.triggered()).toEqual([expect.objectContaining({ branch: 'TP', preview: null })]);
    expect(atEmission).toMatchObject({ enabled: 0, triggered_branch: 'TP' });
    expect(run.submitMlegOrder).not.toHaveBeenCalled();
  });

  it('ignores 1h wicks and forming bars, then evaluates each completed close once', async () => {
    const run = setup();
    await run.service.upsertRule(run.rule(await run.strategy(), { structural, slCloseDebitAbs: null }), 'create');
    await run.health(true);
    const first = candle('2026-12-11T14:30:00Z', 716.50);
    const second = candle('2026-12-11T15:30:00Z', 717.45);
    run.setBars([second, first]);
    await run.tick(first.time * 1000 + 3_599_000);
    expect(run.service.getRule('rule-1')).toMatchObject({ last_evaluated_bar_open_sec: null });
    await run.tick(first.time * 1000 + 3_600_000);
    await run.tick(second.time * 1000 + 3_599_000);
    expect(run.service.getRule('rule-1')).toMatchObject({ last_evaluated_bar_open_sec: first.time });
    expect(run.triggered()).toHaveLength(0);
    await run.tick(second.time * 1000 + 3_600_000);
    await run.tick(second.time * 1000 + 3_603_000);
    expect(run.triggered()).toEqual([expect.objectContaining({ branch: 'STRUCTURAL' })]);
    expect(run.service.getRule('rule-1')).toMatchObject({ last_evaluated_bar_open_sec: second.time, enabled: 0 });
  });

  it('requires that a cached bar snapshot was taken after the candle closed', async () => {
    const run = setup();
    await run.service.upsertRule(run.rule(await run.strategy(), { structural, slCloseDebitAbs: null }), 'create');
    await run.health(true);
    const bar = candle('2026-12-11T14:30:00Z', 717.45);
    const close = bar.time + 3600;
    run.setBars([bar], close - 1);
    await run.tick(close * 1000);
    expect(run.service.getRule('rule-1')).toMatchObject({ last_evaluated_bar_open_sec: null, enabled: 1 });
    expect(run.triggered()).toHaveLength(0);
    run.setBars([bar], close + 2);
    await run.tick((close + 3) * 1000);
    expect(run.triggered()).toEqual([expect.objectContaining({ branch: 'STRUCTURAL' })]);
  });

  it('pauses outside RTH, on reconnection and on Kill Switch', async () => {
    const run = setup();
    await run.service.upsertRule(run.rule(await run.strategy(), { debounceSeconds: 0 }), 'create');
    const initialQuotes = run.quoteRequests.mock.calls.length;
    await run.health(true);
    await run.tick(Date.parse('2026-12-11T14:29:59Z'), 3.10);
    await run.tick(Date.parse('2026-12-11T21:00:00Z'), 3.10);
    expect(run.service.syntheticWatcherStatus).toBe('PAUSED_OFF_HOURS');
    await run.health(false);
    await run.tick(base + 3000);
    expect(run.service.syntheticWatcherStatus).toBe('WAITING_FOR_BROKER');
    await run.health(true);
    await run.service.triggerKillSwitch();
    await run.tick(base + 6000);
    expect(run.service.syntheticWatcherStatus).toBe('STOPPED');
    expect(run.triggered()).toHaveLength(0);
    expect(run.quoteRequests).toHaveBeenCalledTimes(initialQuotes);
  });

  it.each([
    ['2026-11-27T17:30:00Z', '2026-11-27T18:00:00Z', '2026-11-30T14:30:00Z'],
    ['2026-12-10T20:30:00Z', '2026-12-10T21:00:00Z', '2026-12-11T14:30:00Z'],
  ])('evaluates a truncated final candle at the next RTH opening (%s)', async (open, close, next) => {
    const closeMs = Date.parse(close);
    const run = setup({ initial: closeMs - 60_000 });
    await run.service.upsertRule(run.rule(await run.strategy(), { structural, slCloseDebitAbs: null }), 'create');
    await run.health(true);
    const last = candle(open, 717.45);
    run.setBars([last]);
    await run.tick(closeMs - 1000);
    await run.tick(closeMs);
    expect(run.service.syntheticWatcherStatus).toBe('PAUSED_OFF_HOURS');
    expect(run.triggered()).toHaveLength(0);
    await run.tick(Date.parse(next));
    expect(run.triggered()).toEqual([expect.objectContaining({ branch: 'STRUCTURAL' })]);
    expect(run.service.getRule('rule-1')).toMatchObject({ last_evaluated_bar_open_sec: last.time });
  });

  it('reconciles persisted rules at restart and again on reconnect', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'qot-watcher-'));
    cleanup.push(() => { rmSync(directory, { recursive: true, force: true }); return Promise.resolve(); });
    const path = join(directory, 'journal.sqlite');
    const first = setup({ path, positions: [...spy, ...qqq] });
    const spyId = await first.strategy('SPY');
    const qqqId = await first.strategy('QQQ');
    await first.service.upsertRule(first.rule(spyId), 'create');
    await first.service.upsertRule(first.rule(qqqId, { ruleId: 'rule-2' }), 'create');
    await first.close();
    const next = setup({ path, positions: qqq });
    await next.health(true);
    expect(next.service.getRule('rule-1')).toMatchObject({ enabled: 0, disabled_reason: 'AUTO_DISABLED_NO_OPEN_POSITION' });
    expect(next.service.getRule('rule-2')).toMatchObject({ enabled: 1 });
    expect(next.notices()).toEqual([{ ruleId: 'rule-1', strategyId: spyId, code: 'AUTO_DISABLED_NO_OPEN_POSITION' }]);
    await next.health(false);
    next.setPositions([]);
    await next.health(true);
    expect(next.service.getRule('rule-2')).toMatchObject({ enabled: 0, disabled_reason: 'AUTO_DISABLED_NO_OPEN_POSITION' });
    expect(next.notices().at(-1)).toEqual({ ruleId: 'rule-2', strategyId: qqqId, code: 'AUTO_DISABLED_NO_OPEN_POSITION' });
  });

  it('does not disable protection for an externally reduced combo with remaining legs', async () => {
    const run = setup({ positions: spy.map(row => ({ ...row, qty: '2' })) });
    const strategyId = await run.strategy();
    await run.service.upsertRule(run.rule(strategyId, { debounceSeconds: 0 }), 'create');
    await run.health(true);
    await run.health(false);
    run.setPositions(spy);
    await run.health(true);
    await run.tick(base, 3.10);
    expect(run.service.getRule('rule-1')).toMatchObject({ enabled: 1, disabled_reason: null });
    expect(run.notices()).toEqual([{ ruleId: 'rule-1', strategyId, code: 'OPEN_POSITION_ATTRIBUTION_UNCERTAIN' }]);
    expect(run.triggered()).toHaveLength(0);
  });

  it('emits a usable SEMI_AUTO preview over the execution event stream without submitting', async () => {
    const run = setup();
    await run.service.upsertRule(run.rule(await run.strategy(), { mode: 'SEMI_AUTO', tpCloseDebitAbs: '0.92',
      debounceSeconds: 0, walkerConfig: walker }), 'create');
    await run.health(true);
    await run.tick(base, 0.92);
    const event = run.triggered()[0];
    expect(event).toMatchObject({ branch: 'TP', preview: { action: 'CLOSE', qty: 1, isValid: true } });
    expect(run.submitMlegOrder).not.toHaveBeenCalled();
    if (event?.preview?.previewToken == null) throw new Error('TEST_PREVIEW_NOT_EMITTED');
    const result = await run.service.submitPreview({ previewToken: event.preview.previewToken, confirmEnv: 'PAPER' });
    expect(result.walkerId).toBe(result.orderId);
  });

  it('requires consent on POST and PATCH and submits an authorized AUTO_EXEC close with LimitWalker', async () => {
    const run = setup();
    const request = await routerFor(run.service);
    const rule = run.rule(await run.strategy(), { mode: 'AUTO_EXEC', tpCloseDebitAbs: '0.92', debounceSeconds: 0 });
    const missingConsent = await request('POST', { ...rule, walkerConfig: walker });
    expect(missingConsent.status).toBe(400);
    expect(await missingConsent.json()).toEqual({ code: 'AUTO_EXEC_REQUIRES_CONFIRMATION' });
    const created = await request('POST', { ...rule, autoExecConfirmedAtUtcMs: base - 1, walkerConfig: walker });
    expect(created.status).toBe(201);
    const removeConsent = await request('PATCH', { autoExecConfirmedAtUtcMs: null }, rule.ruleId);
    expect(removeConsent.status).toBe(400);
    await run.health(true);
    await run.tick(base, 0.92);
    expect(run.submitMlegOrder).toHaveBeenCalledTimes(1);
    const sent = run.submitMlegOrder.mock.calls[0]?.[1];
    expect(sent).toMatchObject({ qty: '1', type: 'limit' });
    expect(Object.fromEntries(sent?.legs.map(leg => [leg.symbol, leg.position_intent]) ?? [])).toEqual({
      [spyShort]: 'buy_to_close', [spyLong]: 'sell_to_close',
    });
    expect(run.events).toContainEqual(expect.objectContaining({ type: 'walker_tick', status: 'SUBMITTED' }));
    expect(run.triggered()).toEqual([expect.objectContaining({ branch: 'TP', preview: null })]);
  });

  it('uses rule revisions to reject an evaluation whose inputs were edited during quote IO', async () => {
    const run = setup();
    const rule = run.rule(await run.strategy(), { debounceSeconds: 0 });
    await run.service.upsertRule(rule, 'create');
    await run.health(true);
    const quote = latch();
    const entered = latch();
    run.holdQuotes(quote.promise, entered.release);
    const evaluation = run.tick(base, 3.10);
    await entered.promise;
    await run.service.upsertRule({ ...rule, slCloseDebitAbs: '4.00' }, 'update');
    quote.release();
    await evaluation;
    expect(run.triggered()).toHaveLength(0);
    expect(run.service.getRule(rule.ruleId)).toMatchObject({ enabled: 1, sl_close_debit_abs: '4.00' });
  });

  it('blocks an automatic POST if broker synchronization is lost during submit preflight', async () => {
    const run = setup();
    await run.service.upsertRule(run.rule(await run.strategy(), { mode: 'AUTO_EXEC', tpCloseDebitAbs: '0.92',
      debounceSeconds: 0, walkerConfig: walker, autoExecConfirmedAtUtcMs: base - 1 }), 'create');
    await run.health(true);
    const account = latch();
    const entered = latch();
    const unsub = run.service.subscribe(event => {
      if (event.type === 'rule_triggered') run.holdAccount(account.promise, entered.release);
    });
    const evaluation = run.tick(base, 0.92);
    try {
      await entered.promise;
      expect(run.getAccount).toHaveBeenCalledTimes(2);
      await run.health(false);
    } finally { account.release(); unsub(); }
    await evaluation;
    expect(run.submitMlegOrder).not.toHaveBeenCalled();
    expect(run.service.getRule('rule-1')).toMatchObject({ enabled: 0, last_notice_code: 'RULE_ACTION_FAILED' });
  });
});
