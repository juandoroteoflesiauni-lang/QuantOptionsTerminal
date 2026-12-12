import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type State = {
  usVolSurfaceStatusBySymbol: Record<string, string>;
  usVolSurfaceBySymbol: Record<string, unknown>;
  usSnapshotsBySymbol: Record<string, unknown>;
};
type Bridge = {
  getLiveMarketStateSnapshot(): State;
  requestUsVolSurface(key: string, force?: boolean, signal?: AbortSignal): Promise<void>;
  requestDetailVolatility(key: string, signal: AbortSignal): Promise<string>;
  requestUsSnapshot(symbol: string, options: {prefetch: false}): Promise<unknown>;
};
const file = '../web/src/data/liveRuntimeBridge';
const fixture = JSON.parse(readFileSync('fixtures/detail_volatility.json','utf8')) as {
  timeline: {age: number; start: number; before: number; boundary: number}[];
  base: object;
  surface: {surface: object};
  routes: [string[],string[]];
  excluded: string[];
  failedSnapshots: {status: number; symbol: string}[];
  failures: [string,string,boolean][];
};

let bridge: Bridge;
let calls: string[];
const signal = () => new AbortController().signal;
function served(url: string, age = 0, extras: object = {}) {
  const parsed = new URL(url,'http://qot-offline.test/');
  const symbol = parsed.searchParams.get('symbol');
  const response = parsed.pathname === '/api/us/vol-surface'
    ? { ...fixture.surface, symbol, cacheAgeMs: age, surface: {...fixture.surface.surface, ticker: symbol}, ...extras }
    : { ...fixture.base, symbol, ...extras };
  return { ok: true, json: () => Promise.resolve(response) };
}
function respond(fn: (url: string, signal: AbortSignal) => unknown) {
  vi.stubGlobal('fetch', (url: string, options: {signal: AbortSignal}) => {
    calls.push(url);
    return fn(url, options.signal);
  });
}

beforeEach(async () => {
  vi.resetModules();
  calls = [];
  respond(url => served(url));
  bridge = await import(/* @vite-ignore */ file) as Bridge;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Automatic detail volatility, offline', () => {
  it('never sends local option keys or CEDEARs to the US provider', async () => {
    for (const key of fixture.excluded) expect(await bridge.requestDetailVolatility(key, signal())).toBe('unsupported');
    expect(calls).toEqual([]);
    expect(await bridge.requestDetailVolatility('US:GGAL', signal())).toBe('available');
    expect(calls).toEqual(fixture.routes[1]);
    expect(bridge.getLiveMarketStateSnapshot().usVolSurfaceStatusBySymbol['US:GGAL']).toBe('OK');
    expect(bridge.getLiveMarketStateSnapshot().usSnapshotsBySymbol['GGAL']).toMatchObject({symbol:'GGAL'});
  });
  it.each(fixture.timeline)('honors ten minutes including provider age of $age ms', async row => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(row.start);
    respond(url => served(url, row.age));
    const first = bridge.requestDetailVolatility('US:SPY', signal());
    const second = bridge.requestDetailVolatility('SPY', signal());
    await bridge.requestUsVolSurface('SPY');
    expect(await Promise.all([first, second])).toEqual(['available','available']);
    expect(calls).toEqual(fixture.routes[0]);
    clock.mockReturnValue(row.before);
    await bridge.requestDetailVolatility('SPY', signal());
    await bridge.requestUsVolSurface('US:SPY');
    expect(calls).toEqual(fixture.routes[0]);
    clock.mockReturnValue(row.boundary);
    await bridge.requestDetailVolatility('SPY', signal());
    expect(calls).toEqual([...fixture.routes[0], ...fixture.routes[0]]);
  });
  it('waits for earlier snapshots and then publishes the newly hydrated context', async () => {
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    respond(async url => {
      if (calls.length === 1) { await waiting; return served(url); }
      return served(url, 0, { dr1VolatilityContext: { status: 'VALID' } });
    });
    const cold = bridge.requestUsSnapshot('SPY', {prefetch:false});
    const vol = bridge.requestDetailVolatility('SPY', signal());
    await vi.waitFor(() => { expect(bridge.getLiveMarketStateSnapshot().usVolSurfaceStatusBySymbol['SPY']).toBe('OK'); });
    expect(calls).toEqual([...fixture.routes[0]].reverse());
    finish();
    await Promise.all([cold,vol]);
    expect(calls).toEqual([fixture.routes[0][1], ...fixture.routes[0]]);
    expect(bridge.getLiveMarketStateSnapshot().usSnapshotsBySymbol['SPY']).toMatchObject({dr1VolatilityContext:{status:'VALID'}});
  });
  it('aborts obsolete automatic jobs and rejects late transport results', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let initial!: AbortSignal;
    respond(async (url, active) => {
      if (calls.length === 1) { initial = active; await blocked; }
      return served(url);
    });
    const first = bridge.requestDetailVolatility('SPY', signal());
    await vi.waitFor(() => { expect(calls).toHaveLength(1); });
    const next = bridge.requestDetailVolatility('US:GGAL', signal());
    expect(initial.aborted).toBe(true);
    release();
    expect(await Promise.all([first,next])).toEqual(['unavailable','available']);
    expect(calls).toEqual([fixture.routes[0][0],...fixture.routes[1]]);
    expect(bridge.getLiveMarketStateSnapshot().usVolSurfaceBySymbol['SPY']).toBeUndefined();
    expect(bridge.getLiveMarketStateSnapshot().usVolSurfaceStatusBySymbol['SPY']).toBe('IDLE');
  });
  it('keeps another detail subscriber and a manual waiter alive independently', async () => {
    const first = new AbortController();
    const other = new AbortController();
    const a = bridge.requestDetailVolatility('SPY', first.signal);
    const b = bridge.requestDetailVolatility('US:SPY', other.signal);
    const manual = bridge.requestUsVolSurface('SPY');
    first.abort();
    expect(await Promise.all([a,b])).toEqual(['unavailable','available']);
    await manual;
    expect(calls).toEqual(fixture.routes[0]);
    const canceled = bridge.requestDetailVolatility('US:GGAL', other.signal);
    const kept = bridge.requestUsVolSurface('US:GGAL');
    other.abort();
    await Promise.all([canceled, kept]);
    expect(bridge.getLiveMarketStateSnapshot().usVolSurfaceStatusBySymbol['US:GGAL']).toBe('OK');
    expect(calls).toEqual([...fixture.routes[0],fixture.routes[1][0]]);
  });
  it.each(fixture.failures)('does not treat %s as fresh or throttle a later recovery', async (status, cacheState, stale) => {
    respond(url => served(url, 0, { status, cacheState, stale }));
    expect(await bridge.requestDetailVolatility('SPY', signal())).toBe('unavailable');
    respond(url => served(url));
    expect(await bridge.requestDetailVolatility('SPY', signal())).toBe('available');
    expect(calls.filter(url => url === fixture.routes[0][0])).toHaveLength(2);
  });
  it.each(fixture.failedSnapshots)('rejects a $status/$symbol snapshot for SPY and retries only the read', async row => {
    respond(url => url === fixture.routes[0][1]
      ? row.status === 503 ? { ok: false, status: row.status } : served(url, 0, {symbol:row.symbol})
      : served(url));
    expect(await bridge.requestDetailVolatility('SPY', signal())).toBe('unavailable');
    expect(bridge.getLiveMarketStateSnapshot().usSnapshotsBySymbol).toEqual({});
    expect(calls).toEqual(fixture.routes[0]);
    respond(url => served(url, 0, {dr1VolatilityContext:{status:'VALID'}}));
    expect(await bridge.requestDetailVolatility('US:SPY', signal())).toBe('available');
    expect(bridge.getLiveMarketStateSnapshot().usSnapshotsBySymbol['SPY']).toMatchObject({
      symbol: 'SPY', dr1VolatilityContext: {status:'VALID'},
    });
    expect(calls).toEqual([...fixture.routes[0], fixture.routes[0][1]]);
    expect(await bridge.requestDetailVolatility('SPY', signal())).toBe('available');
    expect(calls).toHaveLength(3);
  });
  it('rejects a surface for a different symbol and tolerates a failed transport', async () => {
    respond(url => served(url, 0, {symbol:'QQQ'}));
    expect(await bridge.requestDetailVolatility('SPY', signal())).toBe('unavailable');
    expect(bridge.getLiveMarketStateSnapshot().usVolSurfaceBySymbol['SPY']).toBeNull();
    respond(() => Promise.reject(new Error('offline')));
    expect(await bridge.requestDetailVolatility('SPY', signal())).toBe('unavailable');
    expect(calls).toEqual([fixture.routes[0][0],fixture.routes[0][0]]);
  });
});
