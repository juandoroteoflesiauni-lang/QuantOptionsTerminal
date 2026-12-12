import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serializeAlpacaMlegOrder } from '../src/core/execution/index.js';
import type { LegIntentInput, SyntheticRuleDto } from '../src/core/execution/index.js';
import { loadAlpacaConfig, requireAlpacaProfile, collectAlpacaSecrets } from '../src/server/execution/alpacaConfig.js';
import { AlpacaBrokerClient } from '../src/server/execution/alpacaBrokerClient.js';
import type { AlpacaStreamEvent } from '../src/server/execution/alpacaBrokerClient.js';
import { JournalStore } from '../src/server/execution/journalStore.js';
import type { JournalOrder, JournalStrategy } from '../src/server/execution/journalStore.js';
import { AlpacaPricingService, createMarketRuntimeOpraQuoteProvider } from '../src/server/execution/alpacaPricingService.js';
import type { OpraQuoteProvider } from '../src/server/execution/alpacaPricingService.js';

function urlOf(input: URL | Request | string): URL {
  return new URL(input instanceof Request ? input.url : input.toString());
}

const secrets = Object.freeze({
  ALPACA_PAPER_KEY_ID: 'PK-MOCK/PAPER-ID',
  ALPACA_PAPER_SECRET_KEY: 'mock:paper:secret&value',
  ALPACA_LIVE_KEY_ID: 'AK-MOCK/LIVE-ID',
  ALPACA_LIVE_SECRET_KEY: 'mock:live:secret&value',
});
const t = 1_797_000_000_000;
const sec = 1_797_000_000;
const short = 'SPY261218C00605000';
const long = 'SPY261218C00610000';
const legs = [
  { symbol: short, side: 'sell', ratioQty: 1 }, { symbol: long, side: 'buy', ratioQty: 1 },
] as const satisfies readonly LegIntentInput[];
const clientOrder = serializeAlpacaMlegOrder({
  env: 'PAPER', type: 'limit', priceType: 'CREDIT', limitPriceAbs: '2.00',
  strategyId: 'spy', action: 'OPEN', nonce: 'test', qty: 2,
  legs: [{ ...legs[0], positionIntent: 'sell_to_open' }, { ...legs[1], positionIntent: 'buy_to_open' }],
});

afterEach(() => { vi.useRealTimers(); });

describe('Alpaca configuration and REST', () => {
  it('starts in paper and isolates credentials, endpoints and test storage', () => {
    const cfg = loadAlpacaConfig({ ...secrets, VITEST: 'true', EXEC_ALLOW_LIVE: ' TRUE ' });
    expect(cfg).toMatchObject({ activeMode: 'PAPER', allowLiveEnv: true, sqlitePath: ':memory:',
      maxRiskPctPaper: 5, maxRiskPctLive: 2, minBpBufferPctWarn: 10, maxComboSpreadWarnUsd: '0.15' });
    expect(collectAlpacaSecrets(cfg)).toEqual(Object.values(secrets));
    expect(requireAlpacaProfile(cfg, 'PAPER').baseUrl).toBe('https://paper-api.alpaca.markets');
    expect(requireAlpacaProfile(cfg, 'LIVE').wsUrl).toBe('wss://api.alpaca.markets/stream');
    expect(loadAlpacaConfig({ VITEST: 'true', EXEC_SQLITE_PATH: 'explicit.sqlite' }).sqlitePath).toBe('explicit.sqlite');
    expect(loadAlpacaConfig({}).sqlitePath).toBe('data/execution/alpaca_exec.sqlite');
    expect(() => loadAlpacaConfig({ EXEC_MAX_RISK_PCT_PAPER: 'NaN' })).toThrow('INVALID_EXEC_RISK_LIMIT');
  });

  it.each([
    [{ EXEC_ALLOW_LIVE: 'false' }, 'ALPACA_LIVE_DISABLED'],
    [{ ALPACA_LIVE_KEY_ID: '' }, 'ALPACA_CREDENTIALS_MISSING'],
    [{ ALPACA_LIVE_SECRET_KEY: '' }, 'ALPACA_CREDENTIALS_MISSING'],
    [{ ALPACA_LIVE_KEY_ID: 'PKwrong' }, 'ALPACA_PROFILE_CROSSOVER'],
    [{ ALPACA_LIVE_KEY_ID: secrets.ALPACA_PAPER_KEY_ID }, 'ALPACA_PROFILE_CROSSOVER'],
    [{ ALPACA_PAPER_BASE_URL: 'https://api.alpaca.markets' }, 'ALPACA_PROFILE_CROSSOVER'],
    [{ ALPACA_LIVE_WS_URL: 'wss://paper-api.alpaca.markets/stream' }, 'INVALID_ALPACA_ENDPOINT'],
    [{ ALPACA_LIVE_BASE_URL: 'https://key:secret@api.alpaca.markets' }, 'INVALID_ALPACA_ENDPOINT'],
  ])('blocks invalid live configuration %j', (extra, reason) => {
    const cfg = loadAlpacaConfig({ ...secrets, EXEC_ALLOW_LIVE: 'true', ...extra });
    expect(() => requireAlpacaProfile(cfg, 'LIVE')).toThrow(reason);
  });

  it('routes account, positions and order lifecycle without mixing credentials or following redirects', async () => {
    const fetchFn = vi.fn<typeof fetch>((input, init) => {
      const url = urlOf(input);
      const list = url.pathname === '/v2/positions' || (url.pathname === '/v2/orders' && init?.method !== 'POST');
      return Promise.resolve(init?.method === 'DELETE' && url.pathname.endsWith('/ticket-1')
        ? new Response(null, { status: 204 }) : Response.json(list ? [] : { id: 'ticket-1' }));
    });
    const broker = new AlpacaBrokerClient(loadAlpacaConfig({ ...secrets, EXEC_ALLOW_LIVE: 'true' }), { fetchFn });
    await broker.getAccount('PAPER');
    await broker.listPositions('LIVE');
    await broker.listOpenOrders('PAPER');
    await broker.getOrderByClientOrderId('PAPER', 'a + ?');
    await broker.submitMlegOrder('PAPER', clientOrder);
    await broker.replaceOrder('PAPER', 'ticket-1', { limit_price: '-1.90' });
    await broker.cancelOrder('PAPER', 'ticket-1');
    await broker.cancelAllOrders('PAPER');
    const calls = fetchFn.mock.calls;
    expect(calls.map(([input, init]) => [urlOf(input).pathname, init?.method])).toEqual([
      ['/v2/account', 'GET'], ['/v2/positions', 'GET'], ['/v2/orders', 'GET'], ['/v2/orders:by_client_order_id', 'GET'],
      ['/v2/orders', 'POST'], ['/v2/orders/ticket-1', 'PATCH'], ['/v2/orders/ticket-1', 'DELETE'], ['/v2/orders', 'DELETE'],
    ]);
    expect(urlOf(calls[2]?.[0] ?? '').searchParams.get('nested')).toBe('true');
    expect(urlOf(calls[3]?.[0] ?? '').searchParams.get('client_order_id')).toBe('a + ?');
    expect(calls[4]?.[1]?.body).toBe(JSON.stringify(clientOrder));
    for (const [i, [input, init]] of calls.entries()) {
      const live = i === 1;
      expect(urlOf(input).hostname).toBe(live ? 'api.alpaca.markets' : 'paper-api.alpaca.markets');
      expect(init).toMatchObject({ redirect: 'error', headers: {
        'APCA-API-KEY-ID': live ? secrets.ALPACA_LIVE_KEY_ID : secrets.ALPACA_PAPER_KEY_ID,
        'APCA-API-SECRET-KEY': live ? secrets.ALPACA_LIVE_SECRET_KEY : secrets.ALPACA_PAPER_SECRET_KEY,
      } });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it.each([401, 500])('redacts literal and URL-encoded credentials in HTTP %s errors', async statusCode => {
    const cfg = loadAlpacaConfig(secrets);
    const all = collectAlpacaSecrets(cfg);
    const lowerEscape = encodeURIComponent(secrets.ALPACA_PAPER_SECRET_KEY).replace(/%[0-9A-F]{2}/g, part => part.toLowerCase());
    const fullyEscaped = Array.from(Buffer.from(secrets.ALPACA_PAPER_SECRET_KEY), byte => '%' + byte.toString(16)).join('');
    const fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({
      code: secrets.ALPACA_LIVE_KEY_ID,
      message: all.join(' ') + ' ' + lowerEscape + ' ' + fullyEscaped + ' https://example.invalid/?secret=' + lowerEscape,
    }, { status: statusCode })));
    const broker = new AlpacaBrokerClient(cfg, { fetchFn });
    const failure: unknown = await broker.getAccount('PAPER').catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'AlpacaHttpError', statusCode });
    for (const secret of all) {
      const output = JSON.stringify(failure) + String(failure instanceof Error ? failure.stack : '');
      expect(output).not.toContain(secret);
      expect(output).not.toContain(encodeURIComponent(secret));
      expect(output).not.toContain(lowerEscape);
      expect(output.toLowerCase()).not.toContain(fullyEscaped.toLowerCase());
    }
  });

  it('blocks environment mismatches and credentials in URLs before sending requests', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const cfg = loadAlpacaConfig({ ...secrets, EXEC_ALLOW_LIVE: 'true',
      ALPACA_PAPER_BASE_URL: 'https://paper-api.alpaca.markets/' + encodeURIComponent(secrets.ALPACA_PAPER_SECRET_KEY) });
    const broker = new AlpacaBrokerClient(cfg, { fetchFn });
    expect(() => broker.submitMlegOrder('LIVE', clientOrder)).toThrow('ALPACA_ORDER_ENV_MISMATCH');
    await expect(broker.getAccount('PAPER')).rejects.toThrow('ALPACA_UNSAFE_URL');
    const ordinary = new AlpacaBrokerClient(loadAlpacaConfig(secrets), { fetchFn });
    await expect(ordinary.getOrderByClientOrderId('PAPER', secrets.ALPACA_LIVE_KEY_ID)).rejects.toThrow('ALPACA_UNSAFE_URL');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('turns a canceled or failed transport into a safe error', async () => {
    const fetchFn = vi.fn<typeof fetch>((_, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new Error(secrets.ALPACA_PAPER_SECRET_KEY)); }, { once: true });
    }));
    const broker = new AlpacaBrokerClient(loadAlpacaConfig(secrets), { fetchFn });
    const cancel = new AbortController();
    const result = broker.listPositions('PAPER', cancel.signal);
    cancel.abort();
    await expect(result).rejects.toMatchObject({ statusCode: 0, safeMessage: 'ALPACA_REQUEST_ABORTED' });
  });
});

const strategy: JournalStrategy = {
  env: 'PAPER', strategyId: 'spy', source: 'LEDGER', underlying: 'SPY', expiration: '2026-12-18',
  initialQty: 2, openQty: 0, openedAtUtcMs: t, status: 'PENDING_OPEN',
  entryPriceSigned: null, strategyType: 'BEAR_CALL_CREDIT', legs,
  contextSnapshot: { spot: '605.00', gammaRegime: null, zeroGamma: null, callWall: null, putWall: null,
    sma200_1h: null, dr1VrpSpreadPts: null, v22VrpRegime: null, v22Sigma2dPct: null },
};
const order: JournalOrder = {
  env: 'PAPER', orderId: 'opening', alpacaOrderId: 'root', clientOrderId: 'client1', strategyId: 'spy',
  action: 'OPEN', qty: 2, submittedAtUtcMs: t, midAtClickSigned: '-1.95',
  naturalAtClickSigned: '-1.80', initialLimitSigned: '-1.95', legs,
};
const rule: SyntheticRuleDto = {
  env: 'PAPER', ruleId: 'rule1', strategyId: 'spy', mode: 'ALERT_ONLY', enabled: true,
  autoExecConfirmedAtUtcMs: null, debounceSeconds: 5, tpCloseDebitAbs: '0.60', slCloseDebitAbs: '3.20',
  structural: { anchor: 'CALL_WALL', timeframe: '1h', direction: 'ABOVE' },
};

describe('SQLite execution journal', () => {
  it('persists WAL state across reopen, reconciles partial fills and allows concurrent readonly access', () => {
    const folder = mkdtempSync(join(tmpdir(), 'qot-alpaca-journal-'));
    const dbPath = join(folder, 'execution', 'journal.sqlite');
    let store: JournalStore | undefined;
    let reader: DatabaseSync | undefined;
    try {
      store = new JournalStore(dbPath);
      reader = new DatabaseSync(dbPath, { readOnly: true });
      expect(reader.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
      expect(reader.prepare("SELECT strict FROM pragma_table_list WHERE name LIKE 'exec_%'").all())
        .toEqual([{ strict: 1 }, { strict: 1 }, { strict: 1 }, { strict: 1 }]);
      store.upsertStrategy(strategy);
      store.upsertStrategy({ ...strategy, env: 'LIVE' });
      store.registerOrder(order);
      store.recordFill('opening', { alpacaOrderId: 'root', filledQty: 1, occurredAtUtcMs: t + 1, avgFillPriceSigned: '-2.00' });
      store.replaceOrderChain('opening', 'child', '-2.05', 1, t + 2);
      expect(() => { store?.replaceOrderChain('opening', 'root', '-2.06', 2, t + 2); }).toThrow('DUPLICATE_BROKER_ORDER_ID');
      const openingFinal = { alpacaOrderId: 'child', filledQty: 1, occurredAtUtcMs: t + 3, avgFillPriceSigned: '-2.20' };
      expect(store.recordFill('opening', openingFinal)).toBe(true);
      expect(store.recordFill('opening', openingFinal)).toBe(false);
      expect(reader.prepare('SELECT open_qty FROM exec_strategies WHERE env=?').get('PAPER')).toMatchObject({ open_qty: 2 });
      store.registerOrder({ ...order, orderId: 'reduction', alpacaOrderId: 'close', clientOrderId: 'client2',
        action: 'REDUCE', qty: 1, submittedAtUtcMs: t + 4, midAtClickSigned: '0.70',
        naturalAtClickSigned: '0.80', initialLimitSigned: '0.70' });
      store.recordFill('reduction', { alpacaOrderId: 'close', filledQty: 1, occurredAtUtcMs: t + 5, avgFillPriceSigned: '0.65' });
      store.upsertRule(rule, t + 6);
      expect(store.markRuleBarEvaluated('PAPER', rule.ruleId, sec)).toBe(true);
      expect(store.markRuleBarEvaluated('PAPER', rule.ruleId, sec)).toBe(false);
      expect(() => store?.markRuleBarEvaluated('PAPER', rule.ruleId, t)).toThrow('INVALID_RULE_BAR_SECONDS');
      expect(store.claimRuleTriggerAtomic('PAPER', rule.ruleId, 'TP', t + 7)).toBe(true);
      store.close();
      store = new JournalStore(dbPath);
      expect(store.claimRuleTriggerAtomic('PAPER', rule.ruleId, 'SL', t + 8)).toBe(false);
      expect(store.getRule('PAPER', rule.ruleId)).toMatchObject({
        enabled: 0, last_evaluated_bar_open_sec: sec, triggered_branch: 'TP', triggered_at_utc_ms: t + 7,
      });
      // Independent Decimal oracle: (2.10 - .65)*100 = 145 USD,
      // (-1.95 - (-2.10))*2*100 + (.70 - .65)*100 = 35 USD.
      expect(store.getStrategy('PAPER', 'spy')).toMatchObject({
        open_qty: 1, entry_price_signed: '2.10', exit_price_signed: '-0.65', realized_pnl_usd: '145.00',
        status: 'PARTIALLY_CLOSED', context_json: JSON.stringify(strategy.contextSnapshot),
      });
      expect(store.getStrategy('LIVE', 'spy')).toMatchObject({ open_qty: 0, realized_pnl_usd: null });
      expect(store.listOrderEvents('opening').map(event => event['event_type'])).toEqual([
        'submitted', 'partial_fill', 'replaced', 'filled',
      ]);
      expect(store.listJournal('PAPER', { limit: 1, offset: 1 })).toMatchObject({
        total: 2, metrics: { ordersWithFills: 2, slippageTotalUsd: '35.00', slippageMeanBps: '741.758242' },
        entries: [{ order_id: 'opening', root_alpaca_order_id: 'root', active_alpaca_order_id: 'child',
          final_limit_signed: '-2.05', avg_fill_price_signed: '-2.10', walker_steps: 1, slippage_vs_mid_usd: '30.00' }],
      });
      expect(store.listJournal('LIVE', { limit: 1, offset: 0 }).entries).toEqual([]);
      expect(store.deleteRule('PAPER', rule.ruleId)).toBe(true);
    } finally {
      reader?.close();
      store?.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('records late fills after replacement and never reopens a canceled remainder', () => {
    const store = new JournalStore(':memory:');
    try {
      store.upsertStrategy({ ...strategy, initialQty: 4 });
      store.registerOrder({ ...order, qty: 4 });
      store.recordFill('opening', { alpacaOrderId: 'root', filledQty: 1, occurredAtUtcMs: t + 1, avgFillPriceSigned: '-2.00' });
      store.replaceOrderChain('opening', 'child', '-2.05', 1, t + 3);
      store.appendOrderEvent('opening', { eventType: 'canceled', alpacaOrderId: 'child', occurredAtUtcMs: t + 4 });
      expect(store.recordFill('opening', {
        alpacaOrderId: 'root', filledQty: 2, occurredAtUtcMs: t + 2, avgFillPriceSigned: '-2.05',
      })).toBe(true);
      expect(store.listJournal('PAPER', { limit: 10, offset: 0 }).entries[0])
        .toMatchObject({ status: 'CANCELED', filled_qty: 2, avg_fill_price_signed: '-2.05' });
      expect(() => { store.replaceOrderChain('opening', 'another', '-2.02', 2); }).toThrow('INVALID_ORDER_REPLACEMENT');
      expect(() => { store.registerOrder({ ...order, orderId: 'dup', clientOrderId: 'dup' }); })
        .toThrow('DUPLICATE_BROKER_ORDER_ID');
      const snapshot = { ...strategy, openQty: 2, source: 'HEURISTIC', entryPriceSigned: '5.00' } as const;
      store.upsertStrategy(snapshot);
      store.upsertStrategy(snapshot);
      expect(store.getStrategy('PAPER', 'spy')).toMatchObject({ open_qty: 2, source: 'LEDGER', entry_price_signed: '2.05' });
      store.upsertRule({ ...rule, structural: null }, t);
      expect(store.claimRuleTriggerAtomic('PAPER', rule.ruleId, 'STRUCTURAL', t + 1)).toBe(false);
      expect(store.claimRuleTriggerAtomic('PAPER', rule.ruleId, 'TP', t + 1)).toBe(true);
    } finally { store.close(); }
  });

  it('replays late fills by broker time and protects broker-confirmed basis from heuristic refreshes', () => {
    const store = new JournalStore(':memory:');
    try {
      store.upsertStrategy(strategy);
      store.registerOrder(order);
      store.recordFill('opening', { alpacaOrderId: 'root', filledQty: 1, occurredAtUtcMs: t + 1, avgFillPriceSigned: '-2.00' });
      store.replaceOrderChain('opening', 'child', '-4.00', 1, t + 3);
      store.registerOrder({ ...order, orderId: 'reducing', alpacaOrderId: 'reducing', clientOrderId: 'client2',
        action: 'REDUCE', qty: 1, submittedAtUtcMs: t + 4 });
      store.recordFill('reducing', { alpacaOrderId: 'reducing', filledQty: 1, occurredAtUtcMs: t + 5, avgFillPriceSigned: '1.00' });
      store.recordFill('opening', { alpacaOrderId: 'root', filledQty: 2, occurredAtUtcMs: t + 2, avgFillPriceSigned: '-3.00' });
      store.upsertStrategy({ ...strategy, source: 'HEURISTIC', openQty: 1, entryPriceSigned: '5.00' });
      expect(store.getStrategy('PAPER', 'spy')).toMatchObject({
        entry_price_signed: '3.00', open_qty: 1, realized_pnl_usd: '200.00', source: 'LEDGER',
      });
    } finally { store.close(); }
  });

  it.each([{ fills: [2] }, { fills: [1, 2] }])('rounds cumulative realized P&L once for $fills', ({ fills }) => {
    const store = new JournalStore(':memory:');
    try {
      store.upsertStrategy({ ...strategy, initialQty: 6 });
      store.registerOrder({ ...order, qty: 6 });
      store.recordFill('opening', { alpacaOrderId: 'root', filledQty: 5, occurredAtUtcMs: t + 1, avgFillPriceSigned: '-1.00' });
      // Use a separate physical broker ID so $700 of entry basis is fully representable.
      store.replaceOrderChain('opening', 'child', '-2.00', 1, t + 2);
      store.recordFill('opening', { alpacaOrderId: 'child', filledQty: 1, occurredAtUtcMs: t + 3, avgFillPriceSigned: '-2.00' });
      store.registerOrder({ ...order, action: 'REDUCE', orderId: 'closing', alpacaOrderId: 'close', clientOrderId: 'client2',
        submittedAtUtcMs: t + 4 });
      for (const qty of fills) {
        store.recordFill('closing', { alpacaOrderId: 'close', filledQty: qty,
          occurredAtUtcMs: t + 4 + qty, avgFillPriceSigned: '0.50' });
      }
      expect(store.getStrategy('PAPER', 'spy')).toMatchObject({ open_qty: 4, realized_pnl_usd: '133.333333' });
    } finally { store.close(); }
  });

  it('rolls back a fill that exceeds the position and requires confirmation for AUTO_EXEC', () => {
    const store = new JournalStore(':memory:');
    try {
      store.upsertStrategy({ ...strategy, source: 'HEURISTIC', openQty: 1, status: 'OPEN', entryPriceSigned: '2.00' });
      store.upsertStrategy({ ...strategy, openQty: 1, status: 'OPEN', entryPriceSigned: '2.10', label: 'Confirmed' });
      store.registerOrder({ ...order, action: 'CLOSE' });
      expect(() => store.recordFill('opening', {
        alpacaOrderId: 'root', filledQty: 2, occurredAtUtcMs: t + 1, avgFillPriceSigned: '0.65',
      })).toThrow('FILL_EXCEEDS_STRATEGY_QTY');
      expect(store.listOrderEvents('opening')).toHaveLength(1);
      expect(store.getStrategy('PAPER', 'spy')).toMatchObject({ open_qty: 1, source: 'LEDGER' });
      expect(store.recordFill('opening', {
        alpacaOrderId: 'root', filledQty: 1, occurredAtUtcMs: t + 2, avgFillPriceSigned: '0.65',
      })).toBe(true);
      expect(store.getStrategy('PAPER', 'spy')).toMatchObject({ open_qty: 0, realized_pnl_usd: '145.00', status: 'CLOSED' });
      expect(() => { store.upsertRule({ ...rule, mode: 'AUTO_EXEC' }, t); }).toThrow('AUTO_EXEC_REQUIRES_CONFIRMATION');
      expect(store.getRule('PAPER', rule.ruleId)).toBeUndefined();
    } finally { store.close(); }
  });
});

class MockSocket extends EventEmitter {
  readonly sent: string[] = [];
  public send(frame: string): void { this.sent.push(frame); }
  public close(): void { this.emit('close'); }
  public frame(stream: string, data: object, kind: 'buffer' | 'string' | 'array' = 'buffer'): void {
    const body = JSON.stringify({ stream, data });
    this.emit('message', kind === 'string' ? body : kind === 'array' ? new TextEncoder().encode(body) : Buffer.from(body));
  }
}

function listening(socket: MockSocket): void {
  socket.emit('open');
  socket.frame('authorization', { status: 'authorized' });
  socket.frame('listening', { streams: ['trade_updates'] }, 'string');
}

describe('Alpaca trade_updates stream', () => {
  it('authenticates before subscribing and reconciles snapshots before emitting buffered and reconnect events', async () => {
    vi.useFakeTimers();
    const sockets: MockSocket[] = [];
    const stream: AlpacaStreamEvent[] = [];
    const wsFactory = vi.fn(() => {
      const socket = new MockSocket();
      sockets.push(socket);
      return socket;
    });
    const complete: ((response: Response) => void)[] = [];
    const fetchFn = vi.fn<typeof fetch>(() => new Promise<Response>(resolve => { complete.push(resolve); }));
    const broker = new AlpacaBrokerClient(loadAlpacaConfig(secrets), {
      wsFactory, fetchFn, reconnectInitialMs: 40, reconnectMaxMs: 160, timeoutMs: 1_000,
    });
    const stop = broker.subscribeTradeUpdates('PAPER', event => { stream.push(event); });
    const first = sockets[0];
    if (first === undefined) throw new Error('Missing initial socket');
    first.emit('open');
    expect(first.sent).toEqual([JSON.stringify({
      action: 'auth', key: secrets.ALPACA_PAPER_KEY_ID, secret: secrets.ALPACA_PAPER_SECRET_KEY,
    })]);
    first.frame('trade_updates', { event: 'new' });
    expect(fetchFn).not.toHaveBeenCalled();
    first.frame('authorization', { status: 'authorized' });
    expect(first.sent[1]).toBe(JSON.stringify({ action: 'listen', data: { streams: ['trade_updates'] } }));
    first.frame('listening', { streams: ['trade_updates'] }, 'string');
    first.frame('trade_updates', { event: 'new', seq: 1 }, 'array');
    complete[0]?.(Response.json([{ id: 'order-original' }]));
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.map(event => event.type)).toEqual(['health']);
    complete[1]?.(Response.json([{ symbol: short }]));
    await vi.advanceTimersByTimeAsync(0);
    first.frame('trade_updates', { event: 'partial_fill' });
    first.frame('trade_updates', { event: 'replaced' });
    first.emit('close');
    expect(stream.at(-1)).toMatchObject({ type: 'health', state: 'BACKOFF', synchronized: false });
    await vi.advanceTimersByTimeAsync(39);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const second = sockets[1];
    if (second === undefined) throw new Error('Missing reconnected socket');
    listening(second);
    first.frame('trade_updates', { event: 'stale' });
    second.frame('trade_updates', { event: 'filled' });
    complete[2]?.(Response.json([]));
    complete[3]?.(Response.json([]));
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.map(event => [event.type === 'trade_update' ? event.data['event'] :
      event.type === 'health' ? event.state : 'snapshot', event.synchronized])).toEqual([
      ['CONNECTING', false], ['snapshot', false], ['new', false], ['READY', true],
      ['partial_fill', true], ['replaced', true], ['BACKOFF', false], ['CONNECTING', false],
      ['snapshot', false], ['filled', false], ['READY', true],
    ]);
    expect(fetchFn.mock.calls.map(([url]) => urlOf(url).pathname))
      .toEqual(['/v2/orders', '/v2/positions', '/v2/orders', '/v2/positions']);
    stop();
    expect(stream.at(-1)).toMatchObject({ type: 'health', state: 'STOPPED' });
  });

  it('awaits an asynchronous backlog subscriber before announcing READY', async () => {
    vi.useFakeTimers();
    const socket = new MockSocket();
    const events: AlpacaStreamEvent[] = [];
    let complete: (() => void) | undefined;
    const hold = new Promise<void>(resolve => { complete = resolve; });
    const broker = new AlpacaBrokerClient(loadAlpacaConfig(secrets), {
      wsFactory: () => socket, fetchFn: () => Promise.resolve(Response.json([])),
    });
    const stop = broker.subscribeTradeUpdates('PAPER', async event => {
      if (event.type === 'trade_update') await hold;
      events.push(event);
    });
    listening(socket);
    socket.frame('trade_updates', { event: 'filled' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.some(event => event.synchronized)).toBe(false);
    complete?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.map(event => event.type === 'health' ? event.state : event.type))
      .toEqual(['CONNECTING', 'snapshot', 'trade_update', 'READY']);
    stop();
  });

  it('stops on auth failure without leaking broker text or retrying', async () => {
    vi.useFakeTimers();
    const socket = new MockSocket();
    const wsFactory = vi.fn(() => socket);
    const fetchFn = vi.fn<typeof fetch>();
    const events: AlpacaStreamEvent[] = [];
    const broker = new AlpacaBrokerClient(loadAlpacaConfig(secrets), { wsFactory, fetchFn });
    const stop = broker.subscribeTradeUpdates('PAPER', event => { events.push(event); });
    socket.emit('open');
    socket.frame('authorization', { status: 'unauthorized', message: secrets.ALPACA_PAPER_SECRET_KEY });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.at(-1)).toEqual({ type: 'health', env: 'PAPER', state: 'AUTH_FAILED', synchronized: false });
    expect(JSON.stringify(events)).not.toContain(secrets.ALPACA_PAPER_SECRET_KEY);
    expect(socket.sent).toHaveLength(1);
    expect(wsFactory).toHaveBeenCalledTimes(1);
    expect(fetchFn).not.toHaveBeenCalled();
    stop();
  });
});

describe('strict OPRA combo pricing', () => {
  const row = { ticker: 'O:' + long, bid: 0.40, ask: 0.45, quoteQuality: 'LIVE_VALID',
    quoteSource: 'OPRA_NBBO', quoteTimestampUtcSec: sec - 1 };
  const snapshot = {
    quoteMode: 'LIVE_NBBO', volSurfaceSummary: { contracts: [row] },
  } as const;
  const primary = { symbol: 'SPY   261218C00605000', bid: 1.95, ask: 2.05, asOfUtcSec: sec };

  it('normalizes OCC, batches Tradier and selects a verified Massive BBO', async () => {
    const emptyBid = { ...primary, symbol: long, bid: 0, last: 0.5 };
    const provider = {
      fetchTradierQuotesSafe: vi.fn<OpraQuoteProvider['fetchTradierQuotesSafe']>().mockResolvedValue({
        apiEnv: 'prod', quotes: [primary, emptyBid],
      }),
      getSnapshot: vi.fn<OpraQuoteProvider['getSnapshot']>().mockResolvedValue(snapshot),
    };
    const result = await new AlpacaPricingService(provider, () => sec).priceCombo(legs);
    expect(provider.fetchTradierQuotesSafe).toHaveBeenCalledExactlyOnceWith([short, long]);
    expect(provider.getSnapshot).toHaveBeenCalledExactlyOnceWith('SPY', { expiration: '2026-12-18', prefetch: false });
    expect(result.quotes).toMatchObject([
      { quoteTimestampSec: sec, quoteSource: 'TRADIER_OPRA' }, { quoteTimestampSec: sec - 1, quoteSource: 'MASSIVE_OPRA' },
    ]);
    expect(result.pricing).toMatchObject({ ok: true, naturalSigned: 1_500_000n, passiveSigned: 1_650_000n });
  });

  it('rejects sandbox batches and stale or asynchronous primary sides', async () => {
    const fetchTradierQuotesSafe = vi.fn<OpraQuoteProvider['fetchTradierQuotesSafe']>().mockResolvedValue({
      apiEnv: 'prod', quotes: [{ ...primary, bidTimeUtcSec: sec - 900, askTimeUtcSec: sec + 60 }],
    });
    const getSnapshot = vi.fn<OpraQuoteProvider['getSnapshot']>().mockResolvedValue({
      ...snapshot, volSurfaceSummary: { contracts: [row, { ...row, ticker: short }] },
    });
    const sandbox = new AlpacaPricingService({
      fetchTradierQuotesSafe: () => Promise.resolve({ apiEnv: 'sandbox', quotes: [primary] }), getSnapshot,
    }, () => sec);
    expect((await sandbox.priceCombo(legs)).quotes.map(quote => quote?.quoteSource)).toEqual(['MASSIVE_OPRA', 'MASSIVE_OPRA']);
    expect(fetchTradierQuotesSafe).not.toHaveBeenCalled();
    const live = new AlpacaPricingService({
      fetchTradierQuotesSafe, getSnapshot,
    }, () => sec);
    expect((await live.priceCombo(legs)).quotes.map(quote => quote?.quoteSource)).toEqual(['MASSIVE_OPRA', 'MASSIVE_OPRA']);
    expect(fetchTradierQuotesSafe).toHaveBeenCalledTimes(1);
  });

  it('prevents Tradier sandbox retry after a production auth error', async () => {
    const httpFn = vi.fn((url: string) => Promise.resolve({ ok: false, status: 401, text: url }));
    const provider = createMarketRuntimeOpraQuoteProvider({
      getSnapshot: () => Promise.resolve(snapshot),
    }, { config: { configured: true, apiEnv: 'prod', accessToken: 'test-token', tokenEnvName: 'TRADIER_TOKEN',
      tokenIsGeneric: true, sandboxFallbackAllowed: true, wsBaseUrl: 'wss://ws.tradier.com/v1/markets/events',
      restBaseUrl: 'https://api.tradier.com/v1' }, httpFn });
    await expect(provider.fetchTradierQuotesSafe([short])).rejects.toThrow();
    expect(httpFn).toHaveBeenCalledTimes(1);
    expect(String(httpFn.mock.lastCall?.[0])).toContain('api.tradier.com');
  });

  it('checks all legs at a common timestamp after a slow fallback', async () => {
    let now = sec;
    const service = new AlpacaPricingService({
      fetchTradierQuotesSafe: () => Promise.resolve({ apiEnv: 'prod', quotes: [primary] }),
      getSnapshot: () => {
        now = sec + 21;
        return Promise.resolve({ ...snapshot, volSurfaceSummary: { contracts: [{ ...row, quoteTimestampUtcSec: now }] } });
      },
    }, () => now);
    expect((await service.priceCombo(legs)).pricing).toEqual({
      ok: false, reason: 'MISSING_OR_CROSSED_OPRA_QUOTE', invalidLegIndices: [0],
    });
  });

  it.each([
    { ...row, ticker: long, bid: 0, last: 0.5 },
    { ...row, ticker: long, ask: 0.3 },
    { ...row, ticker: long, quoteSource: 'INDICATIVE' },
    { ...row, ticker: long, quoteQuality: 'STALE_QUOTE' },
    { ...row, ticker: long, quoteTimestampUtcSec: t },
  ])('rejects incomplete or non-OPRA fallback quotes (%j)', async candidate => {
    const provider: OpraQuoteProvider = {
      fetchTradierQuotesSafe: () => Promise.resolve({ apiEnv: 'prod', quotes: [primary] }),
      getSnapshot: () => Promise.resolve({ ...snapshot, volSurfaceSummary: { contracts: [candidate] } }),
    };
    const result = await new AlpacaPricingService(provider, () => sec).priceCombo(legs);
    expect(result.pricing).toEqual({ ok: false, reason: 'MISSING_OR_CROSSED_OPRA_QUOTE', invalidLegIndices: [1] });
  });
});
