import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import fixture from '../fixtures/live_adapters_integrity_reference.json' with { type: 'json' };
import probeSelectionFixture from '../fixtures/probe_byma_selection_reference.json' with { type: 'json' };
import {
  evaluateCclContemporaneity,
  type CclMarketRegime,
} from '../src/core/temporalFeedIntegrity.js';
import {
  resolveTradierConfig,
  TradierLiveManager,
  type TradierStreamTick,
  type WsSocketLike,
} from '../src/server/tradierAdapter.js';
import {
  classifyPrimaryBboIntegrity,
  mergePrimaryMarketData,
  parsePrimaryMarketDataFrame,
  type OrderBookLevel,
  type ParsedPrimaryMarketData,
} from '../src/server/primaryRofexLoader.js';
import {
  ArgentinaMarketRuntime,
  extractData912HttpTelemetry,
  mergeBmbOptionQuotes,
  normalizeData912Rows,
  type ArHttpFn,
} from '../src/server/argentinaMarketLoader.js';
import { GgalSpecialistRuntime, parseData912OhlcvBars } from '../src/server/ggalSpecialistRuntime.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import type { BmbBridgeSnapshotDto } from '../src/server/primaryRofexLoader.js';
import {
  parseProbeCliArgs,
  runLiveFeedDiagnosticProbe,
  selectProbeBymaProducts,
  validateSessionLabel,
  type ProbeWsSocketLike,
} from '../tools/liveFeedDiagnosticProbe.js';

const TRADIER_CFG = resolveTradierConfig(
  { TRADIER_TOKEN: 'test-tradier-token', TRADIER_ENV: 'prod' },
  'tests/.env-not-present',
);

async function createConnectedTradierHarness(symbols: readonly string[], nowMsFn: () => number) {
  const ticks: TradierStreamTick[] = [];
  const sockets: WsSocketLike[] = [];
  const manager = new TradierLiveManager({
    config: TRADIER_CFG,
    nowMsFn,
    onTick: (tick) => {
      ticks.push(tick);
    },
    httpFn: () =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: JSON.stringify({
          stream: { sessionid: 'sess-integrity-1', url: 'wss://ws.tradier.com/v1/markets/events' },
        }),
      }),
    createSocketFn: () => {
      const sock: WsSocketLike = {
        onOpen: null,
        onMessage: null,
        onClose: null,
        onError: null,
        send: () => undefined,
        close: () => undefined,
      };
      sockets.push(sock);
      return sock;
    },
  });
  await manager.start(symbols);
  const socket = sockets[0];
  if (socket === undefined) {
    throw new Error('Expected Tradier WebSocket stub to be created');
  }
  socket.onOpen?.();
  const sendEvent = (payload: Record<string, unknown>) => {
    socket.onMessage?.(JSON.stringify(payload));
  };
  return { manager, ticks, sendEvent };
}

function makeBmbReadySnapshot(
  nowUtcSec: number,
  options: BmbBridgeSnapshotDto['options'],
): BmbBridgeSnapshotDto {
  return {
    health: {
      status: 'CONNECTED_L2',
      brokerId: 153,
      accountLabel: null,
      pyhomebrokerInstalled: true,
      passwordConfigured: true,
      connected: true,
      lastUpdateUtcSec: nowUtcSec,
      counts: { cauciones: 0, orderBooks: 0, options: options.length },
      error: null,
    },
    cauciones: [],
    orderBooksBySymbol: {},
    options,
  };
}

describe('P0-1 · Tradier WebSocket deterministic integrity (TR-01..TR-15)', () => {
  const t0 = fixture.tradier.baseUtcSec;

  it('TR-01: monotonic cvol sequence updates cumulativeVolume, computes exact dV, and flags regressions without fictitious increments', async () => {
    let clockMs = (t0 + 5) * 1_000;
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(['GGAL'], () => clockMs);
    try {
      for (const ev of fixture.tradier.tr01.events) {
        sendEvent({ symbol: 'GGAL', type: ev.event, ...ev });
      }
      expect(ticks).toHaveLength(fixture.tradier.tr01.expected.length);
      fixture.tradier.tr01.expected.forEach((exp, idx) => {
        expect(ticks[idx]?.cumulativeVolume).toBe(exp.cumulativeVolume);
        expect(ticks[idx]?.dV).toBe(exp.dV);
        expect(ticks[idx]?.cumulativeVolumeObserved).toBe(exp.observed);
      });

      // Volume regression must never produce a positive or negative dV increment
      clockMs = (t0 + 10) * 1_000;
      sendEvent({
        symbol: 'GGAL',
        type: 'trade',
        date: t0 + 4,
        price: 52.4,
        size: 30,
        cvol: 900,
      });
      const lastTick = ticks.at(-1);
      const diag = manager.getSymbolDiagnostics('GGAL');
      expect(lastTick?.dV).toBeNull();
      expect(lastTick?.volumeAnomaly).toBe('CUMULATIVE_VOLUME_REGRESSION');
      expect(diag?.volumeRegressionCount).toBe(1);
      expect(diag?.lastVolumeAnomaly).toBe('CUMULATIVE_VOLUME_REGRESSION');
      expect(diag?.cumulativeVolume).toBe(1_100);
    } finally {
      manager.stop();
    }
  });

  it('TR-02 & TR-03: enforces strict valid priority cvol > cumvol > cumsize and skips invalid aliases', async () => {
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(
      fixture.tradier.aliasPriority.map((_, idx) => `SYM${String(idx)}`),
      () => (t0 + 30) * 1_000,
    );
    try {
      fixture.tradier.aliasPriority.forEach((sample, idx) => {
        const symbol = `SYM${String(idx)}`;
        sendEvent({
          symbol,
          type: 'trade',
          date: t0 + idx,
          price: 100 + idx,
          size: 55,
          ...sample.payload,
        });
        const diag = manager.getSymbolDiagnostics(symbol);
        expect(diag?.cumulativeVolume, sample.id).toBe(sample.expected);
        expect(diag?.cumulativeVolumeSource, sample.id).toBe(sample.source);
        const tick = ticks[idx];
        if (sample.expected === null) {
          expect(tick?.cumulativeVolume, sample.id).toBeNaN();
        } else {
          expect(tick?.cumulativeVolume, sample.id).toBe(sample.expected);
        }
      });
    } finally {
      manager.stop();
    }
  });

  it('TR-04: trade without cumulative volume or prior summary keeps cumulativeVolume = null (never trade.size)', async () => {
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(['SPY'], () => (t0 + 5) * 1_000);
    try {
      sendEvent({ symbol: 'SPY', type: 'trade', date: t0, price: 590.25, size: 125 });
      expect(ticks).toHaveLength(1);
      expect(ticks[0]?.size).toBe(125);
      expect(ticks[0]?.cumulativeVolume).toBeNaN();
      expect(ticks[0]?.dV).toBeNull();
      expect(ticks[0]?.cumulativeVolumeObserved).toBe(false);
      const diag = manager.getSymbolDiagnostics('SPY');
      expect(diag?.cumulativeVolume).toBeNull();
      expect(diag?.lastDeltaVolume).toBeNull();
      expect(diag?.lastCumulativeVolumeObserved).toBe(false);
    } finally {
      manager.stop();
    }
  });

  it('TR-05: preserves prior cumulativeVolume when trade omits cumulative fields without fabricating an increment or observed update', async () => {
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(['MELI'], () => (t0 + 10) * 1_000);
    try {
      sendEvent({ symbol: 'MELI', type: 'summary', date: t0, last: 2100, prevclose: 2080, volume: 15_000 });
      sendEvent({ symbol: 'MELI', type: 'trade', date: t0 + 1, price: 2105, size: 40 });
      expect(ticks).toHaveLength(2);
      expect(ticks[1]?.cumulativeVolume).toBe(15_000);
      expect(ticks[1]?.cumulativeVolumeObserved).toBe(false);
      expect(ticks[1]?.dV).toBeNull();
      const diag = manager.getSymbolDiagnostics('MELI');
      expect(diag?.cumulativeVolume).toBe(15_000);
      expect(diag?.lastCumulativeVolumeObserved).toBe(false);
      expect(diag?.lastDeltaVolume).toBeNull();
    } finally {
      manager.stop();
    }
  });

  it('TR-06: recognizes an explicit zero cumulativeVolume as valid', async () => {
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(['GGAL'], () => (t0 + 5) * 1_000);
    try {
      sendEvent({ symbol: 'GGAL', type: 'trade', date: t0, price: 50.0, size: 0, cvol: 0 });
      expect(ticks).toHaveLength(1);
      expect(ticks[0]?.cumulativeVolume).toBe(0);
      expect(ticks[0]?.cumulativeVolumeObserved).toBe(true);
      const diag = manager.getSymbolDiagnostics('GGAL');
      expect(diag?.cumulativeVolume).toBe(0);
      expect(diag?.cumulativeVolumeSource).toBe('cvol');
    } finally {
      manager.stop();
    }
  });

  it('TR-07: processes valid quote independently after a more recent trade without dropping NBBO updates', async () => {
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(['GGAL'], () => (t0 + 20) * 1_000);
    try {
      // Initial quote at t0
      sendEvent({
        symbol: 'GGAL',
        type: 'quote',
        bid: 50.0,
        ask: 50.2,
        bidsz: 10,
        asksz: 12,
        biddate: t0 * 1_000,
        askdate: t0 * 1_000,
      });
      // Trade arrives at t0 + 10
      sendEvent({
        symbol: 'GGAL',
        type: 'trade',
        date: (t0 + 10) * 1_000,
        price: 50.15,
        size: 5,
        cvol: 500,
      });
      // Subsequent quote where bid stayed at t0 and ask updated at t0 + 8 (< trade t0 + 10, but > last quote t0)
      sendEvent({
        symbol: 'GGAL',
        type: 'quote',
        bid: 50.0,
        ask: 50.18,
        bidsz: 10,
        asksz: 8,
        biddate: t0 * 1_000,
        askdate: (t0 + 8) * 1_000,
      });

      expect(ticks).toHaveLength(3);
      expect(ticks[2]).toMatchObject({
        event: 'quote',
        bid: 50.0,
        ask: 50.18,
        asOfUtcSec: t0 + 8,
      });
      const diag = manager.getSymbolDiagnostics('GGAL');
      expect(diag?.lastQuoteAsOfUtcSec).toBe(t0 + 8);
      expect(diag?.lastTradeAsOfUtcSec).toBe(t0 + 10);
      expect(diag?.outOfOrderQuoteDrops).toBe(0);
    } finally {
      manager.stop();
    }
  });

  it('TR-08, TR-09 & TR-10: selects max valid side timestamp, single valid side timestamp, and rejects when both are invalid without Date.now()', async () => {
    const wallClockMs = (t0 + 999) * 1_000;
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(['SPY'], () => wallClockMs);
    try {
      for (const qc of fixture.tradier.quoteTimestamps) {
        sendEvent({
          symbol: 'SPY',
          type: 'quote',
          bid: 590.0,
          ask: 590.1,
          bidsz: 5,
          asksz: 5,
          biddate: qc.biddate,
          askdate: qc.askdate,
        });
      }
      const validExpected = fixture.tradier.quoteTimestamps.filter((q) => q.expectedAsOfUtcSec !== null);
      expect(ticks).toHaveLength(validExpected.length);
      validExpected.forEach((exp, idx) => {
        expect(ticks[idx]?.eventTimeMs, exp.id).toBe(exp.expectedEventTimeMs);
        expect(ticks[idx]?.asOfUtcSec, exp.id).toBe(exp.expectedAsOfUtcSec);
        expect(ticks[idx]?.asOfUtcSec, exp.id).not.toBe(Math.floor(wallClockMs / 1_000));
      });
      const diag = manager.getSymbolDiagnostics('SPY');
      expect(diag?.invalidTimestampDrops).toBe(1);
    } finally {
      manager.stop();
    }
  });

  it('TR-11: preserves per-domain monotonicity protection against out-of-order quotes while allowing equal timestamps', async () => {
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(['GGAL'], () => (t0 + 50) * 1_000);
    try {
      sendEvent({
        symbol: 'GGAL',
        type: 'quote',
        bid: 50.0,
        ask: 50.2,
        bidsz: 4,
        asksz: 4,
        biddate: (t0 + 20) * 1_000,
        askdate: (t0 + 20) * 1_000,
      });
      // Equal timestamp must be accepted
      sendEvent({
        symbol: 'GGAL',
        type: 'quote',
        bid: 50.05,
        ask: 50.2,
        bidsz: 6,
        asksz: 4,
        biddate: (t0 + 20) * 1_000,
        askdate: (t0 + 20) * 1_000,
      });
      // Out-of-order quote (< t0 + 20) must be rejected and traced
      sendEvent({
        symbol: 'GGAL',
        type: 'quote',
        bid: 49.8,
        ask: 50.0,
        bidsz: 9,
        asksz: 9,
        biddate: (t0 + 18) * 1_000,
        askdate: (t0 + 19) * 1_000,
      });

      expect(ticks).toHaveLength(2);
      expect(ticks[1]?.bid).toBe(50.05);
      expect(manager.getLatestQuotes()[0]?.bid).toBe(50.05);
      expect(manager.getSymbolDiagnostics('GGAL')?.outOfOrderQuoteDrops).toBe(1);
    } finally {
      manager.stop();
    }
  });

  it('TR-12, TR-13, TR-14 & TR-15: discards cancel/correction timesales, preserves raw flag/exch, and marks quote sizeUnit UNVERIFIED', async () => {
    const { manager, ticks, sendEvent } = await createConnectedTradierHarness(['GGAL'], () => (t0 + 30) * 1_000);
    try {
      // TR-12: cancel === true
      sendEvent({
        symbol: 'GGAL',
        type: 'timesale',
        date: (t0 + 1) * 1_000,
        price: 51.0,
        size: 100,
        cancel: true,
        flag: 'C',
        exch: 'Q',
      });
      // TR-13: correction === true
      sendEvent({
        symbol: 'GGAL',
        type: 'timesale',
        date: (t0 + 2) * 1_000,
        price: 51.1,
        size: 100,
        correction: true,
        flag: 'W',
        exch: 'N',
      });
      // TR-14: valid timesale with raw flag & exch
      sendEvent({
        symbol: 'GGAL',
        type: 'timesale',
        date: (t0 + 3) * 1_000,
        price: 51.25,
        size: 37,
        flag: 'ISO_SWEEP',
        exch: 'Q',
      });
      // TR-15: quote sizes preserve raw numbers with sizeUnit: UNVERIFIED
      sendEvent({
        symbol: 'GGAL',
        type: 'quote',
        bid: 51.2,
        ask: 51.3,
        bidsz: 13,
        asksz: 27,
        biddate: (t0 + 4) * 1_000,
        askdate: (t0 + 4) * 1_000,
      });

      expect(ticks).toHaveLength(2);
      expect(ticks[0]).toMatchObject({
        event: 'timesale',
        price: 51.25,
        size: 37,
        opaqueExchangeFlag: 'ISO_SWEEP',
        exchange: 'Q',
      });
      expect(ticks[1]).toMatchObject({
        event: 'quote',
        bidSize: 13,
        askSize: 27,
        sizeUnit: 'UNVERIFIED',
      });

      const diag = manager.getSymbolDiagnostics('GGAL');
      expect(diag?.canceledTimesaleDrops).toBe(1);
      expect(diag?.correctedTimesaleDrops).toBe(1);
      expect(diag?.lastTimesaleMeta).toEqual({ opaqueExchangeFlag: 'ISO_SWEEP', exchange: 'Q' });
      expect(diag?.sizeUnit).toBe('UNVERIFIED');
    } finally {
      manager.stop();
    }
  });
});

describe('P0-1 · Primary / Eco XOMS WebSocket book integrity (XM-01..XM-07)', () => {
  const symbol = 'MERV - XMEV - GGAL - 24hs';
  const marketId = 'MERV';

  const makeInitialBook = (): ParsedPrimaryMarketData => {
    const { snapshot, present } = parsePrimaryMarketDataFrame(symbol, marketId, {
      BI: fixture.xoms.initialBids,
      OF: fixture.xoms.initialAsks,
      LA: { price: 6400, size: 50, date: 1_795_185_000_000 },
    });
    return mergePrimaryMarketData(null, snapshot, present);
  };

  it('XM-01 & XM-02: BI: [] clears previous bids while absent BI (or malformed BI) preserves previous bids', () => {
    const initial = makeInitialBook();
    expect(initial.bids).toHaveLength(2);

    // XM-02: BI absent -> preserve previous.bids
    const noBi = parsePrimaryMarketDataFrame(symbol, marketId, {
      LA: { price: 6402, size: 10, date: 1_795_185_001_000 },
    });
    const afterAbsentBi = mergePrimaryMarketData(initial, noBi.snapshot, noBi.present);
    expect(afterAbsentBi.bids).toEqual(initial.bids);
    expect(afterAbsentBi.asks).toEqual(initial.asks);

    // Malformed BI payload must not silently cancel the book
    const malformedBi = parsePrimaryMarketDataFrame(symbol, marketId, {
      BI: 'corrupted-depth-payload',
    });
    const afterMalformedBi = mergePrimaryMarketData(afterAbsentBi, malformedBi.snapshot, malformedBi.present);
    expect(afterMalformedBi.bids).toEqual(initial.bids);
    expect(afterMalformedBi.integrityFlags).toContain('MALFORMED_BID_PAYLOAD');

    // XM-01: explicit BI: [] -> clear bids to []
    const emptyBi = parsePrimaryMarketDataFrame(symbol, marketId, {
      BI: [],
    });
    const afterEmptyBi = mergePrimaryMarketData(afterAbsentBi, emptyBi.snapshot, emptyBi.present);
    expect(afterEmptyBi.bids).toEqual([]);
    expect(afterEmptyBi.asks).toEqual(initial.asks);
  });

  it('XM-03 & XM-04: OF: [] clears previous asks while absent OF (or malformed OF) preserves previous asks', () => {
    const initial = makeInitialBook();
    expect(initial.asks).toHaveLength(2);

    // XM-04: OF absent -> preserve previous.asks
    const noOf = parsePrimaryMarketDataFrame(symbol, marketId, {
      LA: { price: 6398, size: 15, date: 1_795_185_002_000 },
    });
    const afterAbsentOf = mergePrimaryMarketData(initial, noOf.snapshot, noOf.present);
    expect(afterAbsentOf.asks).toEqual(initial.asks);
    expect(afterAbsentOf.bids).toEqual(initial.bids);

    // Malformed OF payload must not silently cancel the book
    const malformedOf = parsePrimaryMarketDataFrame(symbol, marketId, {
      OF: [{ price: 'NaN', size: -20 }],
    });
    const afterMalformedOf = mergePrimaryMarketData(afterAbsentOf, malformedOf.snapshot, malformedOf.present);
    expect(afterMalformedOf.asks).toEqual(initial.asks);
    expect(afterMalformedOf.integrityFlags).toContain('MALFORMED_ASK_PAYLOAD');

    // XM-03: explicit OF: [] -> clear asks to []
    const emptyOf = parsePrimaryMarketDataFrame(symbol, marketId, {
      OF: [],
    });
    const afterEmptyOf = mergePrimaryMarketData(afterAbsentOf, emptyOf.snapshot, emptyOf.present);
    expect(afterEmptyOf.asks).toEqual([]);
    expect(afterEmptyOf.bids).toEqual(initial.bids);
  });

  it('XM-05, XM-06 & XM-07: marks locked and crossed BBO explicitly without mutating levels, and never misclassifies unilateral books', () => {
    for (const c of fixture.xoms.bboCases) {
      const bids: readonly OrderBookLevel[] = c.bids;
      const asks: readonly OrderBookLevel[] = c.asks;
      const direct = classifyPrimaryBboIntegrity(bids, asks);
      expect(direct, c.id).toEqual(c.expected);

      const frame = parsePrimaryMarketDataFrame(symbol, marketId, { BI: bids, OF: asks });
      const merged = mergePrimaryMarketData(makeInitialBook(), frame.snapshot, frame.present);
      expect(merged.bids, `${c.id} preserves observed bids`).toEqual(bids);
      expect(merged.asks, `${c.id} preserves observed asks`).toEqual(asks);
      expect(merged.bboState, c.id).toBe(c.expected.bboState);
      expect(merged.isLocked, c.id).toBe(c.expected.isLocked);
      expect(merged.isCrossed, c.id).toBe(c.expected.isCrossed);
      expect(merged.integrityFlags, c.id).toEqual(c.expected.integrityFlags);
    }
  });
});

describe('P0-1 · Data912 REST integrity and BMB BBO isolation (D9-01..D9-07, BM-01..BM-03)', () => {
  const nowSec = fixture.data912AndBmb.nowUtcSec;
  const nowMs = nowSec * 1_000;

  async function runSpecialistParityWithStockRow(
    ggalStockRow: Record<string, unknown>,
    responseHeaders: Record<string, string> = {},
  ) {
    const dailyBars = Array.from({ length: 80 }, (_, idx) => {
      const daySec = nowSec - (80 - idx) * 86_400;
      const dateStr = new Date(daySec * 1_000).toISOString().slice(0, 10);
      return { date: dateStr, o: 6300, h: 6450, l: 6250, c: 6400, v: 900_000 };
    });

    const arFetch: ArHttpFn = (url) => {
      const u = new URL(url);
      if (u.hostname.includes('data912')) {
        if (u.pathname === '/live/arg_stocks') {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: JSON.stringify([ggalStockRow]),
            headers: responseHeaders,
          });
        }
        if (u.pathname === '/live/arg_bonds') {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: JSON.stringify([
              { symbol: 'AL30', c: 77_000, px_bid: 76_950, px_ask: 77_050, v: 5_000_000 },
              { symbol: 'AL30C', c: 63.9, px_bid: 63.85, px_ask: 63.95, v: 2_000_000 },
            ]),
            headers: responseHeaders,
          });
        }
        if (u.pathname.startsWith('/historical/')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: JSON.stringify(dailyBars),
            headers: responseHeaders,
          });
        }
        return Promise.resolve({ ok: true, status: 200, text: '[]', headers: responseHeaders });
      }
      if (u.hostname.includes('bcra.gob.ar')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify({ results: [{ idVariable: 7, descripcion: 'BADLAR TNA', valor: 34.0, fecha: '2026-10-15' }] }),
          headers: {},
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: '[]', headers: {} });
    };

    const usFetch = (url: string) => {
      const p = new URL(url).pathname;
      if (p === '/v3/snapshot') {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: {},
          text: JSON.stringify({
            status: 'OK',
            results: [
              {
                ticker: 'GGAL',
                type: 'stocks',
                market_status: 'open',
                session: { price: 53.0, close: 53.0, previous_close: 52.5, volume: 1_200_000 },
                last_trade: { price: 53.0, size: 100, sip_timestamp: String(nowSec * 1_000_000_000) },
                last_quote: { bid: 52.95, ask: 53.05, midpoint: 53.0, last_updated: nowSec * 1_000_000_000 },
              },
            ],
          }),
        });
      }
      if (p.startsWith('/v2/aggs/ticker/')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: {},
          text: JSON.stringify({
            status: 'OK',
            results: dailyBars.map((b) => ({
              t: Date.parse(`${b.date}T14:30:00Z`),
              o: 52.0,
              h: 54.0,
              l: 51.5,
              c: 53.0,
              v: 500_000,
              vw: 53.0,
            })),
          }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, headers: {}, text: JSON.stringify({ status: 'OK', results: [] }) });
    };

    const runtime = new MarketRuntime({
      apiKey: 'test-massive-key',
      enableWs: false,
      fetchFn: usFetch,
      nowMsFn: () => nowMs,
    });
    const arRuntime = new ArgentinaMarketRuntime({
      fetchFn: arFetch,
      nowMsFn: () => nowMs,
      minData912IntervalMs: 0,
      usRuntime: runtime,
    });
    const specialist = new GgalSpecialistRuntime({
      runtime,
      arRuntime,
      fetchFn: arFetch,
      nowMsFn: () => nowMs,
      env: {},
    });
    const parity = await specialist.getParityGap(true);
    return { parity, specialist, arRuntime };
  }

  it('D9-01 & D9-02: sets bymaTimestampSec = null when Data912 omits date/updated_at or sends an invalid date (never HTTP receive time or cache headers)', async () => {
    // D9-01: missing date/updated_at even when HTTP cache headers are fresh
    const missingDate = await runSpecialistParityWithStockRow(
      { symbol: 'GGAL', c: 6400, px_bid: 6396, px_ask: 6404, prev_close: 6320, v: 900_000 },
      { 'cf-cache-status': 'MISS', age: '0', 'last-modified': 'Thu, 15 Oct 2026 15:30:00 GMT' },
    );
    expect(missingDate.parity.telemetry.data912TimestampSec).toBeNull();
    expect(missingDate.parity.telemetry.data912AgeSec).toBeNull();
    expect(missingDate.parity.result.feedStalenessSec.data912).toBeNull();

    // D9-02: invalid date strings and out-of-range epoch
    for (const invalidDate of ['not-a-date', '2026-10-15', 0]) {
      const invalidRes = await runSpecialistParityWithStockRow({
        symbol: 'GGAL',
        c: 6400,
        px_bid: 6396,
        px_ask: 6404,
        v: 900_000,
        date: invalidDate,
      });
      expect(invalidRes.parity.telemetry.data912TimestampSec, String(invalidDate)).toBeNull();
      expect(invalidRes.parity.telemetry.data912AgeSec, String(invalidDate)).toBeNull();
    }
  });

  it('D9-03: CCL contemporaneity never produces CONTEMPORANEOUS when bymaTimestampSec is null across all regimes', async () => {
    const regimes: readonly CclMarketRegime[] = [
      'OVERLAP',
      'BYMA_ONLY',
      'NASDAQ_SOLO_17_18',
      'PREMARKET_REPRICE',
      'EXTENDED_US',
      'CLOSED',
    ];
    for (const marketRegime of regimes) {
      for (const isEodMode of [false, true]) {
        const val = evaluateCclContemporaneity({
          byma: { price: 6400, timeSec: null, receivedAtSec: nowSec },
          adr: { price: 53.0, timeSec: nowSec, receivedAtSec: nowSec },
          evaluationNowSec: nowSec,
          marketRegime,
          isEodMode,
        });
        expect(val.cclQuality).not.toBe('CONTEMPORANEOUS');
        expect(val.cclQuality).toBe('MISSING_LEG');
        expect(val.livePublishable).toBe(false);
        expect(val.rejectReason).toBe('INVALID_TIMESTAMP');
      }
    }

    const { parity } = await runSpecialistParityWithStockRow({
      symbol: 'GGAL',
      c: 6400,
      px_bid: 6396,
      px_ask: 6404,
      v: 900_000,
    });
    expect(parity.result.cclTemporal.cclQuality).not.toBe('CONTEMPORANEOUS');
    expect(parity.result.cclTemporal.livePublishable).toBe(false);
    expect(parity.telemetry.feedStatus).toBe('STALE_DATA_LOCK');
    expect(parity.telemetry.feedStatus).not.toBe('DIFERIDO_20M');
    expect(
      parity.telemetry.sourceDiagnostics?.some((msg) => msg.includes('UNVERIFIABLE_FRESHNESS')),
    ).toBe(true);
  });

  it('D9-04: payload with only q_op produces nominalVolume = null (never trade count as volume)', async () => {
    const normalized = normalizeData912Rows(
      [{ symbol: 'GFGC6400DI', c: 410, px_bid: 405, px_ask: 415, q_op: 37 }],
      'DATA912',
      true,
    );
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.nominalVol).toBeNull();
    expect(normalized[0]?.volumeArs).toBeNull();
    expect(normalized[0]?.tradeCount).toBe(37);
    expect(normalized[0]?.fieldProvenance?.volume).toMatchObject({
      value: null,
      quality: 'MISSING',
    });

    const { specialist } = await runSpecialistParityWithStockRow({
      symbol: 'GGAL',
      c: 6400,
      px_bid: 6396,
      px_ask: 6404,
      q_op: 142,
      date: nowSec,
    });
    await specialist.recordSnapshotNow();
    expect(specialist.getRecorderStatus().flowPointsCount).toBe(0);
  });

  it('D9-05 & D9-06: OHLCV history parser never substitutes missing open with close or missing volume with 0', () => {
    const parsed = parseData912OhlcvBars(fixture.data912AndBmb.ohlcvRows);
    const validFixtureRows = fixture.data912AndBmb.ohlcvRows.filter((r) => r.valid);
    const invalidFixtureRows = fixture.data912AndBmb.ohlcvRows.filter((r) => !r.valid);

    expect(parsed.bars).toHaveLength(validFixtureRows.length);
    expect(parsed.discarded).toHaveLength(invalidFixtureRows.length);
    expect(parsed.discarded.map((d) => d.reason)).toEqual(invalidFixtureRows.map((r) => r.reason));

    // Explicit v: 0 is preserved as 0, while missing open and missing v (even with q_op) were discarded
    expect(parsed.bars[0]).toMatchObject({ open: 6200, close: 6300, volume: 1_200_000 });
    expect(parsed.bars[1]).toMatchObject({ open: 6450, close: 6480, volume: 0 });
  });

  it('D9-07: captures Data912 HTTP cache headers (distinguishing age "0" from absent), strips auth/cookies, and leaves DTO intact', async () => {
    const secret = 'SUPER_SECRET_BEARER_999';
    const withZeroAge = extractData912HttpTelemetry(
      '/live/arg_stocks',
      200,
      {
        'CF-Cache-Status': 'HIT',
        Age: '0',
        'Last-Modified': 'Thu, 15 Oct 2026 15:29:50 GMT',
        ETag: '"abc-123"',
        Authorization: `Bearer ${secret}`,
        Cookie: `sid=${secret}`,
        'Set-Cookie': `tok=${secret}`,
      },
      nowMs,
      [secret],
    );
    expect(withZeroAge).toEqual({
      endpoint: '/live/arg_stocks',
      status: 200,
      receivedAtMs: nowMs,
      receivedAtUtcSec: nowSec,
      cfCacheStatus: 'HIT',
      ageRaw: '0',
      ageSec: 0,
      lastModified: 'Thu, 15 Oct 2026 15:29:50 GMT',
      etag: '"abc-123"',
    });
    expect(JSON.stringify(withZeroAge)).not.toContain(secret);

    const withAbsentHeaders = extractData912HttpTelemetry('/live/arg_options', 200, {}, nowMs, [secret]);
    expect(withAbsentHeaders).toEqual({
      endpoint: '/live/arg_options',
      status: 200,
      receivedAtMs: nowMs,
      receivedAtUtcSec: nowSec,
      cfCacheStatus: null,
      ageRaw: null,
      ageSec: null,
      lastModified: null,
      etag: null,
    });

    const { parity, specialist, arRuntime } = await runSpecialistParityWithStockRow(
      { symbol: 'GGAL', c: 6400, px_bid: 6396, px_ask: 6404, v: 500_000, date: nowSec },
      {
        'cf-cache-status': 'DYNAMIC',
        age: '18',
        etag: 'W/"d912-etag"',
        'last-modified': 'Thu, 15 Oct 2026 15:29:42 GMT',
        authorization: 'Bearer leaked-header',
      },
    );
    expect('cfCacheStatus' in parity).toBe(false);
    const specTelemetry = specialist.getData912HttpTelemetry('/live/arg_stocks');
    const arTelemetry = arRuntime.getData912HttpTelemetry('/live/arg_stocks');
    expect(specTelemetry).toMatchObject({
      cfCacheStatus: 'DYNAMIC',
      ageRaw: '18',
      ageSec: 18,
      etag: 'W/"d912-etag"',
    });
    expect(arTelemetry).toMatchObject({
      cfCacheStatus: 'DYNAMIC',
      ageRaw: '18',
      ageSec: 18,
      etag: 'W/"d912-etag"',
    });
    expect(JSON.stringify(specTelemetry)).not.toContain('leaked-header');
  });

  it('BM-01, BM-02 & BM-03: enforces atomic single-vendor BBO selection without cross-vendor bid/ask hybrids', () => {
    const baseInputRows = normalizeData912Rows(
      [
        {
          symbol: fixture.data912AndBmb.baseData912OptionRow.symbol,
          c: fixture.data912AndBmb.baseData912OptionRow.last,
          px_bid: fixture.data912AndBmb.baseData912OptionRow.bid,
          q_bid: fixture.data912AndBmb.baseData912OptionRow.bidSize,
          px_ask: fixture.data912AndBmb.baseData912OptionRow.ask,
          q_ask: fixture.data912AndBmb.baseData912OptionRow.askSize,
          v: fixture.data912AndBmb.baseData912OptionRow.nominalVol,
          open_interest: fixture.data912AndBmb.baseData912OptionRow.openInterest,
          timestamp: fixture.data912AndBmb.baseData912OptionRow.quoteAsOfUtcSec,
        },
      ],
      'DATA912',
      true,
    );

    for (const scenario of fixture.data912AndBmb.bmbIsolationCases) {
      const merged = mergeBmbOptionQuotes({
        rows: baseInputRows,
        underlying: 'GGAL',
        spotHint: 6400,
        nowUtcSec: nowSec,
        trackFieldProvenance: true,
        bmbSnapshot: makeBmbReadySnapshot(nowSec, [scenario.bmbQuote]),
      });
      expect(merged).toHaveLength(1);
      const row = merged[0];
      expect(row?.bid, scenario.id).toBe(scenario.expected.bid);
      expect(row?.bidSize, scenario.id).toBe(scenario.expected.bidSize);
      expect(row?.ask, scenario.id).toBe(scenario.expected.ask);
      expect(row?.askSize, scenario.id).toBe(scenario.expected.askSize);
      expect(row?.mark, scenario.id).toBe(scenario.expected.mark);
      expect(row?.quoteSource, scenario.id).toBe(scenario.expected.quoteSource);
      expect(row?.quoteAsOfUtcSec, scenario.id).toBe(scenario.expected.quoteAsOfUtcSec);
      expect(row?.fieldProvenance?.bid.source, scenario.id).toBe(scenario.expected.provenanceBidSource);
      expect(row?.fieldProvenance?.ask.source, scenario.id).toBe(scenario.expected.provenanceAskSource);
    }

    // Fallback when BMB has no BBO on either side: Data912 BBO remains an atomic DATA912 unit
    const fallbackMerged = mergeBmbOptionQuotes({
      rows: baseInputRows,
      underlying: 'GGAL',
      spotHint: 6400,
      nowUtcSec: nowSec,
      trackFieldProvenance: true,
      bmbSnapshot: makeBmbReadySnapshot(nowSec, [
        {
          symbol: 'GFGC6400DI',
          underlying: 'GGAL',
          bid: null,
          bidSize: null,
          ask: null,
          askSize: null,
          last: 406,
          volume: 280,
          turnover: null,
          varPct: null,
          asOfUtcSec: nowSec - 1,
        },
      ]),
    });
    expect(fallbackMerged[0]).toMatchObject({
      bid: 395,
      bidSize: 10,
      ask: 405,
      askSize: 12,
      quoteSource: 'DATA912',
      quoteAsOfUtcSec: nowSec - 15,
    });
    expect(fallbackMerged[0]?.fieldProvenance?.bid.source).toBe('DATA912');
    expect(fallbackMerged[0]?.fieldProvenance?.ask.source).toBe('DATA912');
  });
});

describe('P0-1 · Independent Live Diagnostic Probe CLI & summary contract', () => {
  it('validates CLI arguments, blocks path traversal / reserved labels, and parses optional flags', () => {
    expect(
      parseProbeCliArgs([
        '--session',
        'S1_apertura',
        '--duration-min',
        '60',
        '--providers',
        'tradier,xoms,data912',
        '--byma-symbols',
        'MERV - XMEV - GGAL - 24hs,MERV - XMEV - GFGC6400DI - 24hs',
      ]),
    ).toEqual({
      sessionLabel: 'S1_apertura',
      durationMin: 60,
      providers: ['tradier', 'xoms', 'data912'],
      bymaSymbols: ['MERV - XMEV - GGAL - 24hs', 'MERV - XMEV - GFGC6400DI - 24hs'],
    });

    expect(() => validateSessionLabel('../escape')).toThrow();
    expect(() => validateSessionLabel('bad/slash')).toThrow();
    expect(() => validateSessionLabel('CON')).toThrow();
    expect(() => parseProbeCliArgs(['--session', 'S1', '--duration-min', '0'])).toThrow();
    expect(() => parseProbeCliArgs(['--session', 'S1', '--duration-min', '-5'])).toThrow();
    expect(() => parseProbeCliArgs(['--session', 'S1', '--duration-min', 'NaN'])).toThrow();
    expect(() => parseProbeCliArgs(['--session', 'S1', '--duration-min', '10', '--providers', 'unknown'])).toThrow();
  });

  it('supports partial provider execution, prevents overwriting sessions, redacts secrets, and writes compliant summary.json', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'qot-probe-test-'));
    const secretTradier = 'TRADIER_SECRET_TOK_777';
    const secretPrimaryPass = 'PRIMARY_SECRET_PASS_888';
    const secretPrimaryToken = 'XOMS_DYNAMIC_AUTH_999';
    try {
      // 1) All requested providers missing credentials -> exitCode 2, NO_PROVIDERS_AVAILABLE
      const noCredRes = await runLiveFeedDiagnosticProbe(
        {
          sessionLabel: 'S_nocreds',
          durationMin: 0.001,
          providers: ['tradier', 'xoms'],
          bymaSymbols: [],
        },
        {
          env: {},
          skipEnvBootstrap: true,
          baseOutputDir: tempBase,
          nowMsFn: () => 1_795_185_000_000,
          registerSignals: false,
          logFn: () => undefined,
        },
      );
      expect(noCredRes.exitCode).toBe(2);
      expect(noCredRes.summary.terminationReason).toBe('NO_PROVIDERS_AVAILABLE');
      expect(noCredRes.summary.providers.tradier.status).toBe('MISSING_CREDENTIALS');
      expect(noCredRes.summary.providers.xoms.status).toBe('MISSING_CREDENTIALS');

      // Re-running same label on same date must never overwrite silently
      await expect(
        runLiveFeedDiagnosticProbe(
          {
            sessionLabel: 'S_nocreds',
            durationMin: 0.001,
            providers: ['tradier'],
            bymaSymbols: [],
          },
          {
            env: {},
            skipEnvBootstrap: true,
            baseOutputDir: tempBase,
            nowMsFn: () => 1_795_185_000_000,
            registerSignals: false,
            logFn: () => undefined,
          },
        ),
      ).rejects.toThrow(/already exists/);

      // 2) Full 3-provider offline mocked capture with secret redaction & summary schema verification
      const nowMs = 1_795_185_000_000;
      const runRes = await runLiveFeedDiagnosticProbe(
        {
          sessionLabel: 'S1_apertura',
          durationMin: 0.0005, // 30 ms controlled run
          providers: ['tradier', 'xoms', 'data912'],
          bymaSymbols: [],
        },
        {
          env: {
            TRADIER_TOKEN: secretTradier,
            TRADIER_ENV: 'prod',
            PRIMARY_API_URL: 'https://primary.example.test',
            PRIMARY_WS_URL: 'wss://primary.example.test/ws',
            PRIMARY_USERNAME: 'eco_user',
            PRIMARY_PASSWORD: secretPrimaryPass,
            DATA912_BASE_URL: 'https://data912.example.test',
          },
          skipEnvBootstrap: true,
          baseOutputDir: tempBase,
          nowMsFn: () => nowMs,
          registerSignals: false,
          logFn: () => undefined,
          httpFn: (url) => {
            if (url.includes('/markets/events/session')) {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: {},
                text: JSON.stringify({
                  stream: { sessionid: 'ws-sess-secret-123', url: 'wss://ws.tradier.example.test/events' },
                }),
              });
            }
            if (url.includes('/markets/quotes')) {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: {},
                text: JSON.stringify({
                  quotes: {
                    quote: [
                      { symbol: 'SPY', bid: 590.0, ask: 590.1, bidsize: 12, asksize: 15, volume: 1_000 },
                    ],
                  },
                }),
              });
            }
            if (url.endsWith('/auth/getToken')) {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: { 'x-auth-token': secretPrimaryToken },
                text: '{}',
              });
            }
            if (url.endsWith('/rest/instruments/all')) {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: {},
                text: JSON.stringify({
                  instruments: [
                    { instrumentId: { marketId: 'MERV', symbol: 'MERV - XMEV - GGAL - 24hs' } },
                    { instrumentId: { marketId: 'MERV', symbol: 'MERV - XMEV - GFGC6400DI - 24hs' } },
                  ],
                }),
              });
            }
            if (url.includes('/live/arg_options')) {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: { 'cf-cache-status': 'HIT', age: '0', etag: '"opt-1"' },
                text: JSON.stringify([{ symbol: 'GFGC6400DI', c: 410, v: 250, q_op: 14 }]),
              });
            }
            if (url.includes('/historical/cedears/NVDA')) {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: { 'cf-cache-status': 'HIT', age: '120' },
                text: JSON.stringify([
                  { date: '2024-06-07', o: 12000, h: 12200, l: 11900, c: 12100, v: 50000 },
                  { date: '2024-06-10', o: 1215, h: 1250, l: 1200, c: 1220, v: 480000 },
                ]),
              });
            }
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: { 'cf-cache-status': 'MISS' },
              text: JSON.stringify([{ symbol: 'GGAL', c: 6400, px_bid: 6395, px_ask: 6405, v: 500000 }]),
            });
          },
          wsFactory: (url) => {
            const sock: ProbeWsSocketLike = {
              onOpen: null,
              onMessage: null,
              onClose: null,
              onError: null,
              send: () => {
                queueMicrotask(() => {
                  if (url.includes('tradier')) {
                    sock.onMessage?.(
                      JSON.stringify({
                        type: 'quote',
                        symbol: 'SPY',
                        bid: 590.0,
                        ask: 590.1,
                        bidsz: 12,
                        asksz: 15,
                        biddate: nowMs - 20,
                        askdate: nowMs - 10,
                      }),
                    );
                    sock.onMessage?.(
                      JSON.stringify({
                        type: 'timesale',
                        symbol: 'SPY',
                        price: 590.05,
                        size: 25,
                        cvol: 1_000,
                        flag: 'I',
                        exch: 'Q',
                        date: nowMs - 5,
                      }),
                    );
                  } else {
                    sock.onMessage?.(
                      JSON.stringify({
                        type: 'Md',
                        timestamp: nowMs - 8,
                        instrumentId: { marketId: 'MERV', symbol: 'MERV - XMEV - GFGC6400DI - 24hs' },
                        marketData: {
                          BI: [{ price: 408, size: 10 }],
                          OF: [],
                          LA: { price: 410, size: 5, date: nowMs - 8 },
                          NV: 10,
                          EV: 410_000,
                        },
                      }),
                    );
                  }
                });
              },
              ping: () => undefined,
              close: () => undefined,
            };
            queueMicrotask(() => sock.onOpen?.());
            return sock;
          },
        },
      );

      expect(runRes.exitCode).toBe(0);
      expect(runRes.summary.terminationReason).toBe('COMPLETED_DURATION');

      // Mandatory summary.json top-level contract keys
      const rawSummaryText = readFileSync(runRes.summaryPath, 'utf8');
      for (const secret of [secretTradier, secretPrimaryPass, secretPrimaryToken, 'ws-sess-secret-123']) {
        expect(rawSummaryText).not.toContain(secret);
      }
      const parsedSummary = JSON.parse(rawSummaryText) as Record<string, unknown>;
      for (const requiredKey of [
        'schemaVersion',
        'session',
        'configuration',
        'captureQuality',
        'providers',
        'metrics',
        'hypotheses',
        'limitations',
        'errors',
        'terminationReason',
      ]) {
        expect(Object.prototype.hasOwnProperty.call(parsedSummary, requiredKey), requiredKey).toBe(true);
      }
      expect(runRes.summary.hypotheses.length).toBeGreaterThanOrEqual(4);
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it('matches independent Python BYMA catalog selection reference without mutating inputs', () => {
    for (const c of probeSelectionFixture.cases) {
      const catalogSnapshot = JSON.stringify(c.catalog);
      const actual = selectProbeBymaProducts(c.catalog, c.asOfUtcSec, c.spotPriceRef);
      expect(actual, c.id).toEqual(c.expected);
      expect(JSON.stringify(c.catalog), `${c.id} immutability`).toBe(catalogSnapshot);
    }
  });

  it('preserves ROFX marketId for GGAL spot, logs XOMS WS ERROR frames, and retries Tradier REST 401 fallback', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'qot-probe-rofx-test-'));
    const nowMs = 1_796_331_600_000;
    const sentSmdPayloads: unknown[] = [];
    const seenTradierQuoteHosts: string[] = [];

    try {
      const runRes = await runLiveFeedDiagnosticProbe(
        {
          sessionLabel: 'S_rofx_retry',
          durationMin: 0.0005,
          providers: ['tradier', 'xoms'],
          bymaSymbols: [],
        },
        {
          env: {
            TRADIER_TOKEN: 'sandbox-token-xyz',
            TRADIER_ENV: 'prod',
            PRIMARY_API_URL: 'https://primary.example.test',
            PRIMARY_WS_URL: 'wss://primary.example.test/ws',
            PRIMARY_USERNAME: 'eco_user',
            PRIMARY_PASSWORD: 'eco_password',
          },
          skipEnvBootstrap: true,
          baseOutputDir: tempBase,
          nowMsFn: () => nowMs,
          registerSignals: false,
          logFn: () => undefined,
          httpFn: (url) => {
            if (url.includes('/markets/events/session')) {
              const okSandbox = url.includes('sandbox.tradier.com');
              return Promise.resolve({
                ok: okSandbox,
                status: okSandbox ? 200 : 401,
                headers: {},
                text: okSandbox
                  ? JSON.stringify({
                      stream: { sessionid: 'ws-sbx-1', url: 'wss://ws.tradier.example.test/events' },
                    })
                  : 'Unauthorized',
              });
            }
            if (url.includes('/markets/quotes')) {
              seenTradierQuoteHosts.push(new URL(url).host);
              const okSandbox = url.includes('sandbox.tradier.com');
              return Promise.resolve({
                ok: okSandbox,
                status: okSandbox ? 200 : 401,
                headers: {},
                text: okSandbox
                  ? JSON.stringify({
                      quotes: { quote: [{ symbol: 'SPY', bid: 590, ask: 590.1, bidsize: 10, asksize: 10, volume: 100 }] },
                    })
                  : 'Unauthorized',
              });
            }
            if (url.endsWith('/auth/getToken')) {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: { 'x-auth-token': 'xoms-tok-1' },
                text: '{}',
              });
            }
            if (url.endsWith('/rest/instruments/all')) {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: {},
                text: JSON.stringify({
                  instruments: [
                    { instrumentId: { marketId: 'ROFX', symbol: 'MERV - XMEV - GGAL - 24hs' } },
                    { instrumentId: { marketId: 'ROFX', symbol: 'MERV - XMEV - GFGC4600DI - 24hs' } },
                  ],
                }),
              });
            }
            if (url.includes('/rest/marketdata/get')) {
              expect(url).toContain('marketId=ROFX');
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: {},
                text: JSON.stringify({
                  status: 'OK',
                  marketData: { LA: { price: 4625, size: 10 } },
                }),
              });
            }
            throw new Error(`Unexpected URL: ${url}`);
          },
          wsFactory: (url) => {
            const sock: ProbeWsSocketLike = {
              onOpen: null,
              onMessage: null,
              onClose: null,
              onError: null,
              send: (payload) => {
                if (url.includes('primary')) {
                  sentSmdPayloads.push(JSON.parse(payload));
                  queueMicrotask(() => {
                    sock.onMessage?.(
                      JSON.stringify({
                        status: 'ERROR',
                        description: 'Simulated XOMS subscription warning',
                      }),
                    );
                  });
                }
              },
              ping: () => undefined,
              close: () => undefined,
            };
            queueMicrotask(() => sock.onOpen?.());
            return sock;
          },
        },
      );

      expect(runRes.exitCode).toBe(0);
      expect(seenTradierQuoteHosts).toEqual(['api.tradier.com', 'sandbox.tradier.com']);
      expect(runRes.summary.errors.filter((e) => e.provider === 'tradier')).toHaveLength(0);
      expect(sentSmdPayloads[0]).toMatchObject({
        type: 'smd',
        products: [
          { marketId: 'ROFX', symbol: 'MERV - XMEV - GGAL - 24hs' },
          { marketId: 'ROFX', symbol: 'MERV - XMEV - GFGC4600DI - 24hs' },
        ],
      });
      expect(runRes.summary.errors).toContainEqual(
        expect.objectContaining({
          provider: 'xoms',
          phase: 'ws_smd',
          message: 'Simulated XOMS subscription warning',
        }),
      );
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it('sends the exact XOMS subscription and a control ping, captures Md, and bounds sanitized diagnostics', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'qot-xoms-ws-test-'));
    const sessionToken = 'test-xoms-session-secret';
    const unknownToken = 'test-opaque-provider-token';
    const startMs = Date.parse('2026-12-04T15:30:00.000Z');
    const products = [
      { marketId: 'ROFX', symbol: 'MERV - XMEV - GGAL - 24hs' },
      { marketId: 'ROFX', symbol: 'MERV - XMEV - GFGC4600DI - 24hs' },
    ];
    const sent: string[] = [];
    const controlPings: number[] = [];
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(startMs);
    try {
      const probe = runLiveFeedDiagnosticProbe(
        { sessionLabel: 'S_xoms_control', durationMin: 0.4, providers: ['xoms'], bymaSymbols: [] },
        {
          env: {
            PRIMARY_API_URL: 'https://primary.example.test',
            PRIMARY_WS_URL: 'wss://primary.example.test/ws',
            PRIMARY_USERNAME: 'test-username',
            PRIMARY_PASSWORD: 'test-password',
          },
          baseOutputDir: tempBase,
          registerSignals: false,
          logFn: () => undefined,
          httpFn: (url) => {
            const headers = url.endsWith('/auth/getToken') ? { 'x-auth-token': sessionToken } : {};
            const body = url.endsWith('/rest/instruments/all')
              ? { instruments: products.map((instrumentId) => ({ instrumentId })) }
              : { status: 'OK', marketData: { LA: { price: 4625 } } };
            return Promise.resolve({ ok: true, status: 200, headers, text: JSON.stringify(body) });
          },
          wsFactory: () => {
            const receive = (payload: unknown): void => {
              sock.onMessage?.(JSON.stringify(payload));
            };
            const md = (): void => {
              receive({ type: 'Md', timestamp: Date.now(), instrumentId: products[0], marketData: { BI: [{ price: 4620, size: 3 }] } });
            };
            const sock: ProbeWsSocketLike = {
              onOpen: null,
              onMessage: null,
              onClose: null,
              onError: null,
              send: (payload) => {
                sent.push(payload);
                receive({ type: 'Ack', status: 'OK', description: `Subscribed ${sessionToken}`, token: unknownToken });
                receive({ type: 'Notice', status: 'OK', description: 'long notice '.repeat(100) });
                sock.onMessage?.(unknownToken);
                for (let i = 0; i < 40; i += 1) receive({ type: 'Ack', status: 'OK' });
                md();
              },
              ping: () => {
                controlPings.push(Date.now() - startMs);
                md();
              },
              close: () => undefined,
            };
            queueMicrotask(() => sock.onOpen?.());
            return sock;
          },
        },
      );
      await vi.advanceTimersByTimeAsync(19_999);
      const pingsBeforeDeadline = [...controlPings];
      await vi.advanceTimersByTimeAsync(4_001);
      const { summary } = await probe;

      expect(sent.map((payload) => JSON.parse(payload) as unknown)).toEqual([{
        type: 'smd', level: 1, depth: 5, entries: ['BI', 'OF', 'LA', 'OP', 'CL', 'SE', 'HI', 'LO', 'NV', 'OI', 'EV', 'TV'], products,
      }]);
      expect(pingsBeforeDeadline).toEqual([]);
      expect(controlPings).toEqual([20_000]);
      expect(summary.configuration).toMatchObject({ xomsLevel: 1, xomsDepth: 5 });
      expect(summary.providers.xoms.observationsValid).toBe(2);
      expect(summary.captureQuality.recordsByChannel['xoms_ws']).toBe(2);
      expect(summary.errors).toEqual([]);
      expect(summary.providers.xoms.details['wsDiagnostics']).toEqual({ received: 43, recorded: 32, errors: 0, invalidMessages: 0 });

      const eventText = readFileSync(join(summary.session.outputDir, 'probe_events.jsonl'), 'utf8');
      expect(eventText).not.toContain(sessionToken);
      expect(eventText).not.toContain(unknownToken);
      const events = eventText.trim().split('\n').map((line) => JSON.parse(line) as {
        eventType: string; payload: { type: string | null; status: string | null; message: string | null; format: string };
      });
      expect(events).toHaveLength(32);
      expect(events[0]).toMatchObject({ eventType: 'WS_NON_MD', payload: { type: 'Ack', status: 'OK' } });
      expect(events[1]?.payload.message).toHaveLength(192);
      expect(events[2]).toMatchObject({ eventType: 'WS_NON_MD', payload: { format: 'text', message: null } });
      const marketData = readFileSync(join(summary.session.outputDir, 'xoms_ws.jsonl'), 'utf8');
      const mdLines = marketData.trim().split('\n');
      expect(mdLines).toHaveLength(2);
      for (const line of mdLines) {
        expect(JSON.parse(line) as unknown).toMatchObject({ channel: 'ws:smd:level1_depth5', eventType: 'Md' });
      }
    } finally {
      vi.useRealTimers();
      rmSync(tempBase, { recursive: true, force: true });
    }
  });
});
