import { EventEmitter, once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { AlpacaBrokerClient } from '../src/server/execution/alpacaBrokerClient.js';
import { loadAlpacaConfig } from '../src/server/execution/alpacaConfig.js';
import { AlpacaPricingService } from '../src/server/execution/alpacaPricingService.js';
import { ExecutionService } from '../src/server/execution/executionService.js';
import { JournalStore } from '../src/server/execution/journalStore.js';
import type { ExecWsEventDto, LegIntentInput, OrderIntentRequestDto } from '../src/core/execution/index.js';

const origin = 'http://127.0.0.1:5173';
const ts = Date.parse('2026-12-11T16:30:00Z');
const prefix = '/api/v1/exec';
const spyShort = 'SPY261218C00605000';
const spyLong = 'SPY261218C00610000';
const spy: readonly LegIntentInput[] = [
  { symbol: spyShort, side: 'sell', ratioQty: 1 }, { symbol: spyLong, side: 'buy', ratioQty: 1 },
];
const open: OrderIntentRequestDto = {
  env: 'PAPER', action: 'OPEN', strategyType: 'BEAR_CALL_CREDIT', underlying: 'SPY', qty: 1,
  legs: spy, priceType: 'CREDIT', limitPriceAbs: '1.10',
};
type Row = Readonly<Record<string, unknown>>;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
});

function urlOf(input: URL | Request | string): URL {
  return new URL(input instanceof Request ? input.url : input.toString());
}

class OfflineSocket extends EventEmitter {
  public constructor() { super(); queueMicrotask(() => { this.emit('open'); }); }
  public send(raw: string): void {
    const msg = JSON.parse(raw) as Row;
    if (msg['action'] === 'auth') {
      queueMicrotask(() => { this.frame('authorization', { status: 'authorized' }); });
    }
    if (msg['action'] === 'listen') {
      queueMicrotask(() => { this.frame('listening', { streams: ['trade_updates'] }); });
    }
  }
  public close(): void { this.emit('close'); }
  public frame(stream: string, data: Row): void {
    this.emit('message', Buffer.from(JSON.stringify({ stream, data })));
  }
}

function position(symbol: string, qty: number, average: string) {
  return { symbol, asset_class: 'us_option', side: qty < 0 ? 'short' : 'long',
    qty: String(Math.abs(qty)), avg_entry_price: average };
}

const positions = [
  position('GLD261218P00185000', 1, '0.25'), position('GLD261218P00190000', -1, '0.70'),
  position('GLD261218C00205000', -1, '0.65'), position('GLD261218C00210000', 1, '0.25'),
  position(spyShort, -3, '1.75'), position(spyLong, 3, '0.45'),
  { symbol: 'SGOV', asset_class: 'us_equity', side: 'long', qty: '10', avg_entry_price: '100.00' },
  { symbol: 'IEF', asset_class: 'us_equity', side: 'long', qty: '2', avg_entry_price: '92.00' },
] as const;

const book: Readonly<Record<string, readonly [number, number]>> = {
  [spyShort]: [1.50, 1.60], [spyLong]: [0.40, 0.50],
  GLD261218P00185000: [0.20, 0.24], GLD261218P00190000: [0.65, 0.70],
  GLD261218C00205000: [0.58, 0.65], GLD261218C00210000: [0.20, 0.25],
};

async function responseJson(response: Response): Promise<Row> { return await response.json() as Row; }

async function setup(opts: { readonly timeout?: boolean; readonly live?: boolean; readonly earlyFill?: boolean;
  readonly badLiveCredentials?: boolean; readonly holdPost?: Promise<void> } = {}) {
  let now = ts;
  const requests: [string, string, string][] = [];
  const brokerOrders = new Map<string, Row>();
  const itemList = [...positions];
  const sockets: OfflineSocket[] = [];
  const fetchFn = vi.fn<typeof fetch>((input, init) => {
    const url = urlOf(input);
    const method = init?.method ?? 'GET';
    const path = url.pathname;
    requests.push([url.hostname, method, path]);
    if (path === '/v2/account') {
      if (opts.badLiveCredentials && url.hostname === 'api.alpaca.markets') return Promise.resolve(Response.json({}, { status: 401 }));
      return Promise.resolve(Response.json({ equity: '100000.00', buying_power: '90000.00' }));
    }
    if (path === '/v2/positions') return Promise.resolve(Response.json(itemList));
    if (path === '/v2/orders:by_client_order_id') {
      const order = brokerOrders.get(url.searchParams.get('client_order_id') ?? '');
      return Promise.resolve(order === undefined ? Response.json({ code: 404 }, { status: 404 }) : Response.json(order));
    }
    if (path === '/v2/orders' && method === 'GET') return Promise.resolve(Response.json([...brokerOrders.values()]));
    if (path === '/v2/orders' && method === 'POST' && typeof init?.body === 'string') {
      const payload = JSON.parse(init.body) as Row;
      const clientId = String(payload['client_order_id']);
      const order = { ...payload, id: 'broker-' + String(brokerOrders.size + 1), status: 'new', filled_qty: '0' };
      brokerOrders.set(clientId, order);
      if (opts.earlyFill) {
        sockets[0]?.frame('trade_updates', { event: 'filled', timestamp: new Date(now).toISOString(),
          order: { ...order, filled_qty: '1', filled_avg_price: '-1.10' } });
      }
      if (opts.timeout) return Promise.reject(new Error('mock lost response'));
      return (opts.holdPost ?? Promise.resolve()).then(() => Response.json(order));
    }
    if (path === '/v2/orders' && method === 'DELETE') return Promise.resolve(Response.json([]));
    if (path.startsWith('/v2/orders/') && method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(Response.json({ code: 404 }, { status: 404 }));
  });
  const config = loadAlpacaConfig({
    VITEST: 'true', EXEC_ALLOW_LIVE: String(opts.live ?? false),
    ALPACA_PAPER_KEY_ID: 'PK-fixture', ALPACA_PAPER_SECRET_KEY: 'test-paper-only',
    ALPACA_LIVE_KEY_ID: 'AK-fixture', ALPACA_LIVE_SECRET_KEY: 'test-live-only',
  });
  const journal = new JournalStore(':memory:');
  const broker = new AlpacaBrokerClient(config, { fetchFn, wsFactory: () => {
    const socket = new OfflineSocket(); sockets.push(socket); return socket;
  } });
  const pricing = new AlpacaPricingService({
    fetchTradierQuotesSafe: symbols => Promise.resolve({ apiEnv: 'prod', quotes: symbols.flatMap(symbol => {
      const quote = book[symbol];
      return quote === undefined ? [] : [{ symbol, bid: quote[0], ask: quote[1], asOfUtcSec: Math.floor(now / 1000) }];
    }) }),
    getSnapshot: () => Promise.resolve({ volSurfaceSummary: null }),
  }, () => Math.floor(now / 1000));
  const service = new ExecutionService({ config, broker, pricing, journal, nowMs: () => now, closeJournal: true });
  const runtime = new MarketRuntime({ apiKey: '', enableWs: false });
  const server = createHttpWsServer({
    host: '127.0.0.1', port: 0, executionService: service, env: { ALLOWED_ORIGINS: origin },
    runtime, startRuntimeWs: false, enableBackgroundWarmup: false,
  });
  cleanups.push(() => server.stop());
  const addr = await server.start();
  const base = 'http://127.0.0.1:' + String(addr.port);
  const request = (path: string, method = 'GET', body?: object, suppliedOrigin = origin): Promise<Response> =>
    fetch(base + path, { method, headers: { origin: suppliedOrigin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const client = async () => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/exec', { origin });
    const events: ExecWsEventDto[] = [];
    ws.on('message', (raw: Buffer) => { events.push(JSON.parse(raw.toString()) as ExecWsEventDto); });
    await once(ws, 'open');
    return { ws, events };
  };
  return { request, base, requests, client, service, journal, sockets,
    advance: (ms: number) => { now += ms; }, items: itemList };
}

function rows(input: unknown): Row[] {
  if (!Array.isArray(input)) throw new Error('Expected array');
  return input as Row[];
}
function idOf(input: unknown): string {
  if (typeof input !== 'string') throw new Error('Expected id');
  return input;
}

describe('Alpaca execution HTTP and dedicated WebSocket', () => {
  it('groups the live shapes, prices closes, promotes metadata and persists rules', async () => {
    const { request, client, service } = await setup();
    const { events } = await client();
    const grouped = await responseJson(await request(prefix + '/positions/grouped'));
    expect(grouped['env']).toBe('PAPER');
    expect(grouped['collateral']).toMatchObject([{ symbol: 'IEF' }, { symbol: 'SGOV' }]);
    expect(grouped['combos']).toMatchObject([
      { underlying: 'GLD', strategyType: 'IRON_CONDOR', openQty: 1 },
      { underlying: 'SPY', strategyType: 'BEAR_CALL_CREDIT', openQty: 3, currentNaturalCloseDebit: '1.20' },
    ]);
    const combos = rows(grouped['combos']);
    const gldId = idOf(combos[0]?.['strategyId']);
    const spyId = idOf(combos[1]?.['strategyId']);
    const close = (id: string, closePct: 50 | 100) =>
      request(prefix + '/combos/' + id + '/close-preview', 'POST', { closePct, priceMode: 'NATURAL' });
    for (const [percent, expectedQty, action] of [[50, 1, 'REDUCE'], [100, 3, 'CLOSE']] as const) {
      const preview = await responseJson(await close(spyId, percent));
      expect(preview).toMatchObject({ isValid: true, qty: expectedQty, action, signedAlpacaLimit: '1.20' });
      expect(rows(preview['resolvedLegs']).map(leg => leg['positionIntent']).sort()).toEqual(['buy_to_close', 'sell_to_close']);
    }
    const partialOne = await close(gldId, 50);
    expect(partialOne.status).toBe(400);
    expect(await responseJson(partialOne)).toEqual({ code: 'CLOSE_50_PCT_REQUIRES_MIN_QTY_2' });
    const patch = await responseJson(await request(prefix + '/combos/' + spyId + '/metadata', 'PATCH',
      { label: 'Reviewed', entryNetPriceSigned: '1.25' }));
    expect(patch).toMatchObject({ strategyId: spyId, label: 'Reviewed', source: 'LEDGER' });
    const next = await responseJson(await request(prefix + '/positions/grouped'));
    expect(rows(next['combos']).find(x => x['strategyId'] === spyId))
      .toMatchObject({ label: 'Reviewed', source: 'LEDGER', entryNetPriceSigned: '1.25' });

    const rule = { ruleId: 'test_tp', strategyId: spyId, mode: 'ALERT_ONLY', enabled: true,
      tpCloseDebitAbs: '0.50', debounceSeconds: 4 };
    const newRules = await Promise.all([request(prefix + '/rules', 'POST', rule), request(prefix + '/rules', 'POST', rule)]);
    expect(newRules.map(res => res.status).sort()).toEqual([201, 409]);
    expect((await request(prefix + '/rules/test_tp', 'PATCH', { debounceSeconds: 7 })).status).toBe(200);
    expect(await responseJson(await request(prefix + '/rules'))).toMatchObject({ rules: [{ debounce_seconds: 7 }] });
    expect(service.reportRuleTrigger('test_tp', 'TP', null)).toBe(true);
    expect(service.reportRuleTrigger('test_tp', 'TP', null)).toBe(false);
    service.walkerRegistry.set('test-walker', () => undefined);
    service.reportWalkerTick({ env: 'PAPER', orderId: 'test-walker', step: 1, currentLimitPriceAbs: '1.10',
      nextStepAtUtcMs: null, deferredReason: null });
    await vi.waitFor(() => { expect(events.map(event => event.type))
      .toEqual(expect.arrayContaining(['system_health','combo_pnl_tick','rule_triggered','walker_tick'])); });
    expect((await request(prefix + '/rules/test_tp?env=LIVE', 'DELETE')).status).toBe(409);
    expect((await request(prefix + '/rules', 'GET')).status).toBe(200);
    expect((await request(prefix + '/rules/test_tp', 'DELETE')).status).toBe(204);

    expect(await responseJson(await request(prefix + '/rules'))).toMatchObject({ rules: [] });
    expect(await responseJson(await request(prefix + '/account'))).toMatchObject({ buyingPower: '90000.00', wsConnected: true });
  });

  it('blocks naked shorts, expired previews, unarmed LIVE and unrelated route methods', async () => {
    const { request, advance, requests } = await setup({ live: true });
    const naked = await responseJson(await request(prefix + '/preview', 'POST', {
      ...open, legs: [{ symbol: spyShort, side: 'sell', ratioQty: 2 }, spy[1]],
    }));
    expect(naked).toMatchObject({ isValid: false, previewToken: null, errors: ['NAKED_SHORT_OR_UNPROTECTED_WING'] });
    const valid = await responseJson(await request(prefix + '/preview', 'POST', open));
    expect(valid).toMatchObject({ isValid: true, maxLoss: '390.00', signedAlpacaLimit: '-1.10' });
    advance(30_001);
    const expiry = await request(prefix + '/submit', 'POST', { previewToken: valid['previewToken'], confirmEnv: 'PAPER' });
    expect(expiry.status).toBe(409);
    expect(await responseJson(expiry)).toMatchObject({ code: 'INVALID_OR_EXPIRED_PREVIEW' });
    const live = await request(prefix + '/preview', 'POST', { ...open, env: 'LIVE' });
    expect(await responseJson(live)).toMatchObject({ code: 'ALPACA_LIVE_NOT_ARMED' });
    expect((await request(prefix + '/session/mode', 'POST', { env: 'LIVE' })).status).toBe(409);
    expect((await request('/api/health', 'PATCH', {})).status).toBe(405);
    expect((await request('/api/v1/execute/preview', 'POST', {})).status).toBe(405);
    expect((await request(prefix + '/account', 'PUT', {})).status).toBe(405);
    expect((await request(prefix + '/kill-switch', 'POST', undefined, 'https://outside.invalid')).status).toBe(403);
    expect(requests.some(([, method]) => method === 'POST' || method === 'DELETE')).toBe(false);
  });

  it.each([false, true])('uses one POST for concurrent retries, including a lost response (%s)', async (timeout) => {
    const { request, requests, client, sockets } = await setup({ timeout });
    const { events } = await client();
    const preview = await responseJson(await request(prefix + '/preview', 'POST', open));
    const body = { previewToken: preview['previewToken'], confirmEnv: 'PAPER', idempotencyKey: 'submission' };
    const results = await Promise.all([request(prefix + '/submit', 'POST', body), request(prefix + '/submit', 'POST', body)]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    const first = await responseJson(results[0]);
    expect(await responseJson(results[1])).toEqual(first);
    expect(requests.filter(([, method, path]) => method === 'POST' && path === '/v2/orders')).toHaveLength(1);
    expect(requests.filter(([, , path]) => path === '/v2/orders:by_client_order_id')).toHaveLength(timeout ? 1 : 0);
    await vi.waitFor(() => { expect(events.some(event => event.type === 'order_update')).toBe(true); });
    const socket = sockets[0];
    if (socket === undefined) throw new Error('Expected offline broker socket');
    socket.frame('trade_updates', { event: 'filled', timestamp: new Date(ts + 1).toISOString(), order: {
      id: first['alpacaOrderId'], client_order_id: first['clientOrderId'], filled_qty: '1', filled_avg_price: '-1.10',
    } });
    await vi.waitFor(() => { expect(events.some(event => event.type === 'order_update' && event.status === 'filled')).toBe(true); });
    expect(await responseJson(await request(prefix + '/journal?limit=1'))).toMatchObject({ total: 1, entries: [{ filled_qty: 1 }] });
    const cancel = await request(prefix + '/orders/' + idOf(first['orderId']), 'DELETE');
    expect(cancel.status).toBe(204);
    expect((await request(prefix + '/kill-switch', 'POST')).status).toBe(200);
    await vi.waitFor(() => { expect(events.some(event => event.type === 'system_health' && event.isKillSwitchActive)).toBe(true); });
    expect(requests.filter(([, method, path]) => method === 'DELETE' && path === '/v2/orders')).toHaveLength(1);
  });

  it('cancels immediately and sweeps again when a POST is already in flight', async () => {
    let release: (() => void) | undefined;
    const holdPost = new Promise<void>(resolve => { release = resolve; });
    const { request, requests } = await setup({ holdPost });
    const preview = await responseJson(await request(prefix + '/preview', 'POST', open));
    const submit = request(prefix + '/submit', 'POST', { previewToken: preview['previewToken'], confirmEnv: 'PAPER' });
    try {
      await vi.waitFor(() => { expect(requests).toContainEqual(['paper-api.alpaca.markets','POST','/v2/orders']); });
      const kill = request(prefix + '/kill-switch', 'POST');
      const sweeps = () => requests.filter(([, method, route]) => method === 'DELETE' && route === '/v2/orders');
      await vi.waitFor(() => { expect(sweeps()).toHaveLength(1); });
      release?.();
      expect((await submit).status).toBe(200);
      expect((await kill).status).toBe(200);
      expect(sweeps()).toHaveLength(2);
    } finally { release?.(); }
  });

  it('journals a broker fill emitted before the POST response', async () => {
    const { request } = await setup({ earlyFill: true });
    const preview = await responseJson(await request(prefix + '/preview', 'POST', open));
    const result = await request(prefix + '/submit', 'POST', { previewToken: preview['previewToken'], confirmEnv: 'PAPER' });
    expect(result.status).toBe(200);
    expect(await responseJson(await request(prefix + '/journal'))).toMatchObject({ total: 1, entries: [{ filled_qty: 1 }] });
  });

  it('binds the close legs to the strategy and verifies LIVE credentials before arming', async () => {
    const { request, requests } = await setup({ live: true, badLiveCredentials: true });
    const grouped = await responseJson(await request(prefix + '/positions/grouped'));
    const gldId = idOf(rows(grouped['combos'])[0]?.['strategyId']);
    const fakeClose = await responseJson(await request(prefix + '/preview', 'POST', {
      ...open, action: 'REDUCE', strategyId: gldId, priceType: 'DEBIT',
      legs: [{ symbol: spyShort, side: 'buy', ratioQty: 1 }, { symbol: spyLong, side: 'sell', ratioQty: 1 }],
    }));
    expect(fakeClose).toMatchObject({ isValid: false, previewToken: null, errors: ['COMBO_CHANGED'] });
    const arm = await request(prefix + '/session/mode', 'POST', { env: 'LIVE', confirmPhrase: 'ENABLE_LIVE_TRADING' });
    expect(await responseJson(arm)).toEqual({ code: 'ALPACA_LIVE_PROFILE_INVALID' });
    expect(requests).toContainEqual(['api.alpaca.markets','GET','/v2/account']);
    expect(await responseJson(await request(prefix + '/account'))).toMatchObject({ env: 'PAPER' });
  });

  it('uses the same origin rejection on both WebSocket paths', async () => {
    const { base } = await setup();
    for (const path of ['/ws','/ws/exec']) {
      const ws = new WebSocket(base.replace('http:', 'ws:') + path, { origin: 'https://outside.invalid' });
      ws.on('error', () => { /* The status is asserted below. */ });
      const response = await new Promise<number>(resolve => {
        ws.on('unexpected-response', (_req, res) => {
          res.resume();
          ws.terminate();
          resolve(res.statusCode ?? 0);
        });
      });
      expect(response).toBe(403);
    }
  });
});
