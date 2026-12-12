import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ArgentinaMarketRuntime } from '../src/server/argentinaMarketLoader.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { InstrumentSearchServer, type SearchInstrument } from '../src/server/instrumentSearchServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { PrimaryRofexClient } from '../src/server/primaryRofexLoader.js';

const bytes = readFileSync('fixtures/instrumentSearchServer.json');
const fixture = JSON.parse(bytes.toString('utf8')) as {
  primary: unknown[];
  data912: unknown[];
  local: SearchInstrument[];
  massive: { status: string; results: unknown[] };
  ordered: SearchInstrument[];
  normalizedQuery: string;
  ttlMs: number;
};

describe('Instrument search server, offline', () => {
  it('reproduces the independent UTF-8 reference', () => {
    expect(execFileSync('python', ['tools/gen_instrumentSearchServer.py', '--stdout'])).toEqual(bytes);
  });

  it('serves /api/instruments/search without opening a port or starting streams', async () => {
    const requests: URL[] = [];
    const runtime = new MarketRuntime({
      massiveEnv: { MASSIVE_KEY_1: 'unit-only-stock', MASSIVE_API_KEY: 'unit-only-option' },
      enableWs: false, storageDir: null,
      fetchFn: (url) => {
        requests.push(new URL(url));
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(fixture.massive) });
      },
    });
    const primaryClient = new PrimaryRofexClient({
      env: { PRIMARY_USERNAME: 'offline', PRIMARY_PASSWORD: 'offline' },
      fetchFn: (url) => Promise.resolve({
        ok: true, status: 200, headers: { 'x-auth-token': 'offline' },
        text: JSON.stringify(url.endsWith('/rest/instruments/all')
          ? { status: 'OK', instruments: fixture.primary } : { status: 'OK' }),
      }),
    });
    await primaryClient.getAllInstruments();
    const arRuntime = new ArgentinaMarketRuntime({
      env: {}, primaryClient, fetchFn: () => Promise.reject(new Error('No outbound requests allowed')),
    });
    const server = createHttpWsServer({
      env: {}, runtime, arRuntime, startRuntimeWs: false, enableBackgroundWarmup: false,
    });
    const get = (query: string) => new Promise<{ code: number; body: unknown }>((resolve) => {
      const req = { method: 'GET', url: '/api/instruments/search?' + query, headers: {} };
      const res = {
        req, statusCode: 0, setHeader: () => undefined,
        end: (data: string) => { resolve({ code: res.statusCode, body: JSON.parse(data) as unknown }); },
      };
      server.httpServer.emit('request', req, res);
    });
    try {
      for (const invalid of ['', 'q=AR:', 'q=US:X', 'q=US:' + 'x'.repeat(81), 'q=X', 'q=a&q=b', 'q=..', 'q=test%00', 'q=' + 'a'.repeat(81)]) {
        expect((await get(invalid)).code).toBe(400);
      }
      expect(requests).toHaveLength(0);
      expect((await get('q=ar:Q%C3%B3t')).body).toEqual({
        status: 'OK', results: fixture.ordered.filter((item) => item.market === 'AR'),
      });
      expect(requests).toHaveLength(0);
      const responses = await Promise.all([get('q=Q%C3%B3t'), get('q=qot')]);
      for (const response of responses) {
        expect(response).toEqual({ code: 200, body: { status: 'OK', results: fixture.ordered } });
      }
      expect(requests).toHaveLength(1);
      const target = requests[0];
      expect(target?.pathname).toBe('/v3/reference/tickers');
      expect(target?.searchParams.get('market')).toBe('stocks');
      expect(target?.searchParams.get('active')).toBe('true');
      expect(target?.searchParams.get('search')).toBe(fixture.normalizedQuery);
      expect(target?.searchParams.get('apikey')).toBe('unit-only-stock');
      expect(JSON.stringify(responses)).not.toContain('unit-only');
      expect((await get('q=US:qot')).body).toEqual({
        status: 'OK', results: fixture.ordered.filter((item) => item.market === 'US'),
      });
      expect(requests).toHaveLength(2);
      expect(requests[1]?.searchParams.get('search')).toBe('QOT');
      expect((await get('q=AR:' + 'x'.repeat(80))).code).toBe(200);
      expect(requests).toHaveLength(2);
      expect(arRuntime.getInstrumentSearchCatalog()).toEqual(expect.arrayContaining([
        expect.objectContaining({ market: 'AR', symbol: 'NVDA', kind: 'CEDEAR' }),
        expect.objectContaining({ market: 'AR', symbol: 'GGAL', kind: 'STOCK' }),
      ]));
    } finally {
      await server.stop();
    }
  });

  it('discovers and deduplicates Data912-only AR equities with a cold XOMS catalog', async () => {
    const paths: string[] = [];
    const ar = new ArgentinaMarketRuntime({
      env: {},
      fetchFn: (url) => {
        paths.push(new URL(url).pathname);
        return Promise.resolve({ ok: true, status: 200, text: JSON.stringify(fixture.data912) });
      },
    });
    try {
      let usCalls = 0;
      const provider = new InstrumentSearchServer(() => ar.loadInstrumentSearchCatalog(), () => {
        usCalls++;
        return Promise.reject(new Error('No Massive'));
      });
      expect((await provider.search(['US:QZZ'])).body).toEqual({ status: 'UNAVAILABLE', results: [] });
      expect(paths).toHaveLength(0);
      const responses = await Promise.all([provider.search(['AR:QZZ']), provider.search(['AR:GGAL'])]);
      expect(responses[0].body).toEqual({ status: 'OK', results: fixture.local });
      expect(responses[1].body.results).toHaveLength(1);
      expect(responses[1].body.results[0]?.name).toBe('Grupo Financiero Galicia');
      expect((await provider.search(['AR:GD30'])).body.results).toEqual([]);
      expect((await provider.search(['AR:GFGC'])).body.results).toEqual([]);
      expect(paths).toEqual(['/live/arg_stocks']);
      expect(usCalls).toBe(1);
    } finally {
      ar.close();
    }
  });

  it('expires at 15 minutes, throttles unique misses and keeps cache hits available', async () => {
    let now = 0;
    let loads = 0;
    const server = new InstrumentSearchServer(() => [], () => {
      loads += 1;
      return Promise.resolve({ results: [] });
    }, () => now);
    await server.search(['ETF']);
    now = fixture.ttlMs - 1;
    await server.search(['etf']);
    expect(loads).toBe(1);
    now += 1;
    await server.search(['ETF']);
    expect(loads).toBe(2);
    for (let i = 1; i < 30; i++) await server.search(['ETF ' + String(i)]);
    expect((await server.search(['QQQ'])).code).toBe(429);
    expect((await server.search(['ETF'])).code).toBe(200);
    now += 10_000;
    expect((await server.search(['QQQ'])).code).toBe(200);
  });

  it('caps results and expires the oldest cached key under pressure', async () => {
    let now = 0;
    let count = 0;
    const rows = Array.from({ length: 60 }, (_, i) => ({
      ...fixture.massive.results[1] as object, ticker: 'QQ' + String(i),
    }));
    const server = new InstrumentSearchServer(() => [], () => {
      count++;
      return Promise.resolve({ results: rows });
    }, () => now);
    expect((await server.search(['QQ'])).body.results).toHaveLength(40);
    for (let i = 0; i < 128; ++i) {
      now += 1_000;
      await server.search(['QQ' + String(i)]);
    }
    await server.search(['QQ']);
    expect(count).toBe(130);
  });

  it('preserves partial matches without caching malformed results or leaking upstream errors', async () => {
    const local = fixture.ordered.filter((item) => item.market === 'AR');
    let attempts = 0;
    const server = new InstrumentSearchServer(() => local, () => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error('private issue'));
      return Promise.resolve(attempts === 2 ? { status: 'ERROR', results: [] } : fixture.massive);
    });
    for (let i = 0; i < 2; i++) {
      expect((await server.search(['qot'])).body).toEqual({ status: 'PARTIAL', results: local });
    }
    expect((await server.search(['qot'])).body.status).toBe('OK');
    const none = new InstrumentSearchServer(() => { throw new Error('offline'); }, () => Promise.resolve(null));
    expect((await none.search(['qot'])).body).toEqual({ status: 'UNAVAILABLE', results: [] });
  });
});
