import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  computeShadowCalibrationReport,
  type ShadowComparisonSample,
  type ShadowVenue,
} from '../src/core/execution/index.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { createDefaultExecutionService } from '../src/server/execution/executionService.js';
import {
  assertLoopbackSidecarUrl,
  floorToTickMicros,
  IbkrAdapterError,
  IbkrBrokerAdapter,
  translateIbkrError,
  type IbkrSidecarEvent,
} from '../src/server/execution/ibkr/ibkrBrokerAdapter.js';
import { ExecStoreV2 } from '../src/server/execution/execStoreV2.js';
import { LivePricingService } from '../src/server/execution/livePricingService.js';
import { ShadowComparator } from '../src/server/execution/calibration/shadowComparator.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PATH = path.resolve(REPO_ROOT, 'fixtures', 'exec_v2_shadow_reference.json');
const GENERATOR_PATH = path.resolve(REPO_ROOT, 'tools', 'gen_exec_v2_shadow_ref.py');

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

interface ShadowFixtureCase {
  readonly input: {
    readonly id: string;
    readonly venueFilter: ShadowVenue | 'ALL';
    readonly samples: readonly {
      readonly comparisonId: string;
      readonly venue: ShadowVenue;
      readonly realState: ShadowComparisonSample['realState'];
      readonly simState: ShadowComparisonSample['simState'];
      readonly realFilledQty: number;
      readonly simFilledQty: number;
      readonly realAvgFillNetDebitMicros: number | null;
      readonly simAvgFillNetDebitMicros: number | null;
      readonly realTotalFeeMicros: number | null;
      readonly simTotalFeeMicros: number | null;
      readonly realTtfMs: number | null;
      readonly simTtfMs: number | null;
    }[];
  };
  readonly expected: {
    readonly id: string;
    readonly status: string;
    readonly breachedMetrics: readonly string[];
    readonly ordersTotal: number;
    readonly realFilledCount: number;
    readonly simFilledCount: number;
    readonly pairedSlippageCount: number;
    readonly pairedFeeCount: number;
    readonly pairedTtfCount: number;
    readonly fillRateReal: number | null;
    readonly fillRateSim: number | null;
    readonly fillRateErrorPp: number | null;
    readonly sumSlippageDiffMicros: number;
    readonly meanSlippageErrorTicks: number | null;
    readonly sumAbsFeeErrorMicros: number;
    readonly meanAbsFeeErrorMicros: number | null;
    readonly meanAbsFeeErrorUsd: number | null;
    readonly medianTtfErrorMs: number | null;
  };
}

function expectCloseOrNaN(actual: number, expected: number | null, tol = 1e-9): void {
  if (expected === null) {
    expect(Number.isNaN(actual)).toBe(true);
  } else {
    expect(Number.isFinite(actual)).toBe(true);
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tol);
  }
}

interface MockSidecarControl {
  readonly baseUrl: string;
  readonly submittedPayloads: Record<string, unknown>[];
  readonly resolvePayloads: Record<string, unknown>[];
  readonly canceledOrderIds: string[];
  positions: Record<string, unknown>[];
  connected: boolean;
  nextSubmitError: { readonly status: number; readonly body: Record<string, unknown> } | null;
  alwaysSubmitError110: boolean;
  refreshedTickMicros: string;
  broadcastWs(envelope: Record<string, unknown>): void;
  close(): Promise<void>;
}

async function startMockIbkrSidecar(opts?: {
  readonly venue?: 'IBKR_PAPER' | 'IBKR_LIVE';
  readonly token?: string;
}): Promise<MockSidecarControl> {
  const venue = opts?.venue ?? 'IBKR_PAPER';
  const expectedToken = opts?.token ?? null;
  const submittedPayloads: Record<string, unknown>[] = [];
  const resolvePayloads: Record<string, unknown>[] = [];
  const canceledOrderIds: string[] = [];
  const ordersById = new Map<string, Record<string, unknown>>();
  const wsClients = new Set<WebSocket>();
  let nextVenueOrderId = 9000;

  const state: {
    connected: boolean;
    nextSubmitError: { readonly status: number; readonly body: Record<string, unknown> } | null;
    alwaysSubmitError110: boolean;
    refreshedTickMicros: string;
    positions: Record<string, unknown>[];
  } = {
    connected: true,
    nextSubmitError: null,
    alwaysSubmitError110: false,
    refreshedTickMicros: '50000',
    positions: [
      {
        symbol: 'SPY261218P00580000',
        assetClass: 'US_OPTION',
        underlying: 'SPY',
        signedQty: '-1',
        multiplier: 100,
        avgNetDebitPerUnitMicros: '-1450000',
        marketValueMicros: null,
        unrealizedPnlMicros: null,
        expiration: '2026-12-18',
        optionType: 'P',
        strikeMicros: '580000000',
        exerciseStyle: 'AMERICAN',
        isStandard: true,
      },
    ],
  };

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw.length === 0 ? {} : (JSON.parse(raw) as Record<string, unknown>);
  };

  const writeJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    void (async () => {
      if (expectedToken !== null && req.headers['x-ibkr-bridge-token'] !== expectedToken) {
        writeJson(res, 401, { code: 'UNAUTHORIZED', message: 'Invalid token' });
        return;
      }
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const p = url.pathname;

      if (method === 'GET' && p === '/health') {
        writeJson(res, 200, {
          ok: state.connected,
          venue,
          host: '127.0.0.1',
          port: venue === 'IBKR_LIVE' ? 4001 : 4002,
          connected: state.connected,
          synchronized: state.connected,
          needsResync: false,
          accountId: 'DU-P6-MOCK',
          lastGatewayTimeUtcSec: 1_797_400_000,
          lastTruthProbeMs: Date.now(),
          truthProbeCount: 1,
          fullResyncCount: 1,
          retainedReconnectCount: 0,
        });
        return;
      }

      if (!state.connected) {
        writeJson(res, 503, {
          code: 'VENUE_UNAVAILABLE',
          venueCode: '1100',
          message: 'IB Gateway disconnected',
          retryable: true,
        });
        return;
      }

      if (method === 'GET' && p === '/account') {
        writeJson(res, 200, {
          venue,
          accountId: 'DU-P6-MOCK',
          asOfUtcMs: Date.now(),
          cashBalanceMicros: '15000000000',
          netLiquidationMicros: '15000000000',
          equityWithLoanMicros: '15000000000',
          initialMarginReqMicros: '500000000',
          maintenanceMarginReqMicros: '500000000',
          openOrderReserveMicros: '0',
          availableFundsMicros: '14500000000',
          excessLiquidityMicros: '14500000000',
          intradayMarginDeficitMicros: '0',
          marginCallActive: false,
        });
        return;
      }

      if (method === 'GET' && p === '/positions') {
        writeJson(res, 200, {
          positions: state.positions,
        });
        return;
      }

      if (method === 'GET' && p === '/orders') {
        writeJson(res, 200, { orders: [...ordersById.values()] });
        return;
      }

      if (method === 'POST' && p === '/contracts/resolve') {
        const body = await readJson(req);
        resolvePayloads.push(body);
        writeJson(res, 200, {
          symbol: body['symbol'],
          assetClass: body['assetClass'] ?? 'US_OPTION',
          underlying: 'SPY',
          ibkrConId: 700101,
          tradingClass: 'SPY',
          exchange: 'SMART',
          currency: 'USD',
          expiration: '2026-12-18',
          optionType: 'P',
          strikeMicros: '580000000',
          multiplier: 100,
          marketRuleId: 67,
          minTickMicros: state.refreshedTickMicros,
          priceIncrements: [{ lowEdgeMicros: '0', incrementMicros: state.refreshedTickMicros }],
          exerciseStyle: 'AMERICAN',
          settlementType: 'PHYSICAL',
          settlementTime: 'PM',
          isStandard: true,
        });
        return;
      }

      if (method === 'POST' && p === '/whatif') {
        writeJson(res, 200, {
          ok: true,
          strategyKind: 'IBKR_2LEG',
          initMarginChangeMicros: '500000000',
          maintMarginChangeMicros: '500000000',
          cashBalanceAfterMicros: '14997900000',
          equityWithLoanAfterMicros: '14997900000',
          initialMarginReqAfterMicros: '1000000000',
          maintenanceMarginReqAfterMicros: '1000000000',
          availableFundsAfterMicros: '13997900000',
          excessLiquidityAfterMicros: '13997900000',
          intradayMarginDeficitAfterMicros: '0',
          commissionEstimateMicros: '2100000',
        });
        return;
      }

      if (method === 'POST' && p === '/orders/submit') {
        const body = await readJson(req);
        submittedPayloads.push(body);
        if (state.alwaysSubmitError110) {
          writeJson(res, 422, {
            code: 'INVALID_TICK_SIZE',
            venueCode: '110',
            message: 'Price does not conform to minimum tick variation',
            retryable: true,
          });
          return;
        }
        if (state.nextSubmitError !== null) {
          const err = state.nextSubmitError;
          state.nextSubmitError = null;
          writeJson(res, err.status, err.body);
          return;
        }
        nextVenueOrderId += 1;
        const orderId =
          typeof body['orderId'] === 'string' ? body['orderId'] : `ib-${String(nextVenueOrderId)}`;
        const clientOrderId = typeof body['clientOrderId'] === 'string' ? body['clientOrderId'] : '';
        const limitNetDebitMicros =
          typeof body['limitNetDebitMicros'] === 'string'
            ? body['limitNetDebitMicros']
            : typeof body['limitNetDebitMicros'] === 'number'
              ? String(body['limitNetDebitMicros'])
              : '0';
        const dto: Record<string, unknown> = {
          orderId,
          clientOrderId,
          venueOrderId: String(nextVenueOrderId),
          venue,
          state: 'WORKING',
          qty: Number(body['qty'] ?? 1),
          filledQty: 0,
          remainingQty: Number(body['qty'] ?? 1),
          limitNetDebitMicros,
          avgFillNetDebitMicros: null,
          totalFeeMicros: null,
          revision: 1,
          updatedAtUtcMs: Date.now(),
        };
        ordersById.set(orderId, dto);
        writeJson(res, 200, dto);
        return;
      }

      const cancelMatch = /^\/orders\/([^/]+)\/cancel$/.exec(p);
      if (method === 'POST' && cancelMatch !== null) {
        const oid = decodeURIComponent(cancelMatch[1] ?? '');
        canceledOrderIds.push(oid);
        const existing = ordersById.get(oid);
        if (existing === undefined) {
          writeJson(res, 404, { code: 'ORDER_NOT_FOUND', message: 'Not found' });
          return;
        }
        const updated = { ...existing, state: 'CANCELED', updatedAtUtcMs: Date.now() };
        ordersById.set(oid, updated);
        writeJson(res, 200, updated);
        return;
      }

      const replaceMatch = /^\/orders\/([^/]+)\/replace$/.exec(p);
      if (method === 'POST' && replaceMatch !== null) {
        const oid = decodeURIComponent(replaceMatch[1] ?? '');
        const body = await readJson(req);
        const existing = ordersById.get(oid);
        if (existing === undefined) {
          writeJson(res, 404, { code: 'ORDER_NOT_FOUND', message: 'Not found' });
          return;
        }
        const updated = {
          ...existing,
          limitNetDebitMicros: String(body['limitNetDebitMicros'] ?? existing['limitNetDebitMicros']),
          revision: Number(existing['revision'] ?? 1) + 1,
          updatedAtUtcMs: Date.now(),
        };
        ordersById.set(oid, updated);
        writeJson(res, 200, updated);
        return;
      }

      writeJson(res, 404, { code: 'NOT_FOUND', message: p });
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws/events') {
      socket.destroy();
      return;
    }
    if (expectedToken !== null && req.headers['x-ibkr-bridge-token'] !== expectedToken) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      wsClients.add(ws);
      ws.on('close', () => {
        wsClients.delete(ws);
      });
      ws.send(
        JSON.stringify({
          type: 'health',
          venue,
          occurredAtUtcMs: Date.now(),
          data: {
            ok: state.connected,
            venue,
            host: '127.0.0.1',
            port: venue === 'IBKR_LIVE' ? 4001 : 4002,
            connected: state.connected,
            synchronized: state.connected,
            needsResync: false,
            accountId: 'DU-P6-MOCK',
            lastGatewayTimeUtcSec: 1_797_400_000,
            lastTruthProbeMs: Date.now(),
            truthProbeCount: 1,
            fullResyncCount: 1,
            retainedReconnectCount: 0,
          },
        }),
      );
    });
  });

  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

  return {
    baseUrl,
    submittedPayloads,
    resolvePayloads,
    canceledOrderIds,
    get positions() {
      return state.positions;
    },
    set positions(val: Record<string, unknown>[]) {
      state.positions = val;
    },
    get connected() {
      return state.connected;
    },
    set connected(val: boolean) {
      state.connected = val;
    },
    get nextSubmitError() {
      return state.nextSubmitError;
    },
    set nextSubmitError(val) {
      state.nextSubmitError = val;
    },
    get alwaysSubmitError110() {
      return state.alwaysSubmitError110;
    },
    set alwaysSubmitError110(val: boolean) {
      state.alwaysSubmitError110 = val;
    },
    get refreshedTickMicros() {
      return state.refreshedTickMicros;
    },
    set refreshedTickMicros(val: string) {
      state.refreshedTickMicros = val;
    },
    broadcastWs(envelope: Record<string, unknown>) {
      const text = JSON.stringify(envelope);
      for (const client of wsClients) {
        if (client.readyState === client.OPEN) client.send(text);
      }
    },
    async close() {
      for (const client of wsClients) {
        client.close();
      }
      await new Promise<void>(resolve => {
        wss.close(() => {
          server.close(() => {
            resolve();
          });
        });
      });
    },
  };
}

describe('EXEC-V2-P6 — IBKR Sidecar Adapter, Error Mapping/Retry, Shadow Calibration & Router', () => {
  it('verifies Python shadow oracle determinism (2 runs, pure LF) and <= 1e-9 / 0n parity across all 8 cases', () => {
    const beforeBytes = readFileSync(FIXTURE_PATH);
    execFileSync('python', [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });
    const run1Bytes = readFileSync(FIXTURE_PATH);
    execFileSync('python', [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });
    const run2Bytes = readFileSync(FIXTURE_PATH);

    const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
    expect(sha(run1Bytes)).toBe(sha(run2Bytes));
    expect(sha(beforeBytes)).toBe(sha(run1Bytes));
    expect(run1Bytes.includes('\r\n')).toBe(false);

    const fixture = JSON.parse(run1Bytes.toString('utf8')) as {
      readonly schemaVersion: string;
      readonly cases: readonly ShadowFixtureCase[];
    };
    expect(fixture.schemaVersion).toBe('exec-v2-p6-shadow-ref-v1');
    expect(fixture.cases.length).toBeGreaterThanOrEqual(8);

    for (const { input, expected } of fixture.cases) {
      const samples: ShadowComparisonSample[] = input.samples.map(s => ({
        comparisonId: s.comparisonId,
        venue: s.venue,
        realState: s.realState,
        simState: s.simState,
        realFilledQty: s.realFilledQty,
        simFilledQty: s.simFilledQty,
        realAvgFillNetDebitMicros: s.realAvgFillNetDebitMicros === null ? null : BigInt(s.realAvgFillNetDebitMicros),
        simAvgFillNetDebitMicros: s.simAvgFillNetDebitMicros === null ? null : BigInt(s.simAvgFillNetDebitMicros),
        realTotalFeeMicros: s.realTotalFeeMicros === null ? null : BigInt(s.realTotalFeeMicros),
        simTotalFeeMicros: s.simTotalFeeMicros === null ? null : BigInt(s.simTotalFeeMicros),
        realTtfMs: s.realTtfMs,
        simTtfMs: s.simTtfMs,
      }));

      const actual = computeShadowCalibrationReport(samples, { venueFilter: input.venueFilter });
      expect(actual.status, `${expected.id}.status`).toBe(expected.status);
      expect(actual.breachedMetrics, `${expected.id}.breached`).toEqual(expected.breachedMetrics);
      expect(actual.ordersTotal).toBe(expected.ordersTotal);
      expect(actual.realFilledCount).toBe(expected.realFilledCount);
      expect(actual.simFilledCount).toBe(expected.simFilledCount);
      expect(actual.pairedSlippageCount).toBe(expected.pairedSlippageCount);
      expect(actual.pairedFeeCount).toBe(expected.pairedFeeCount);
      expect(actual.pairedTtfCount).toBe(expected.pairedTtfCount);
      expectCloseOrNaN(actual.fillRateReal, expected.fillRateReal);
      expectCloseOrNaN(actual.fillRateSim, expected.fillRateSim);
      expectCloseOrNaN(actual.fillRateErrorPp, expected.fillRateErrorPp);
      expect(actual.sumSlippageDiffMicros).toBe(BigInt(expected.sumSlippageDiffMicros));
      expectCloseOrNaN(actual.meanSlippageErrorTicks, expected.meanSlippageErrorTicks);
      expect(actual.sumAbsFeeErrorMicros).toBe(BigInt(expected.sumAbsFeeErrorMicros));
      expect(actual.meanAbsFeeErrorMicros).toBe(
        expected.meanAbsFeeErrorMicros === null ? null : BigInt(expected.meanAbsFeeErrorMicros),
      );
      expectCloseOrNaN(actual.meanAbsFeeErrorUsd, expected.meanAbsFeeErrorUsd);
      expectCloseOrNaN(actual.medianTtfErrorMs, expected.medianTtfErrorMs);
    }
  });

  it('enforces loopback URL guard, conservative FLOOR rounding, IBKR error mapping (110/201/202/103/1100), and strictly 1 retry on error 110', async () => {
    expect(() => assertLoopbackSidecarUrl('http://10.0.0.5:8789')).toThrow(IbkrAdapterError);
    expect(() => assertLoopbackSidecarUrl('https://evil.example.com:8789')).toThrow(IbkrAdapterError);
    expect(() => assertLoopbackSidecarUrl('ftp://127.0.0.1:8789')).toThrow(IbkrAdapterError);
    expect(assertLoopbackSidecarUrl('http://127.0.0.1:8789').hostname).toBe('127.0.0.1');
    expect(assertLoopbackSidecarUrl('http://localhost:8789').hostname).toBe('localhost');
    expect(assertLoopbackSidecarUrl('http://[::1]:8789').hostname).toBe('[::1]');

    expect(floorToTickMicros(1_234_000n, 50_000n)).toBe(1_200_000n);
    expect(floorToTickMicros(-1_234_000n, 50_000n)).toBe(-1_250_000n);
    expect(floorToTickMicros(-1_250_000n, 50_000n)).toBe(-1_250_000n);

    expect(translateIbkrError({ venueCode: 110 }).code).toBe('INVALID_TICK_SIZE');
    expect(translateIbkrError({ venueCode: 201 }).code).toBe('INSUFFICIENT_BUYING_POWER');
    expect(translateIbkrError({ venueCode: 202 }).code).toBe('CANCELED');
    expect(translateIbkrError({ venueCode: 103 }).code).toBe('DUPLICATE_CLIENT_ORDER_ID');
    expect(translateIbkrError({ venueCode: 1100 }).code).toBe('VENUE_UNAVAILABLE');

    const secret = 'p6-loopback-secret';
    const sidecar = await startMockIbkrSidecar({ venue: 'IBKR_PAPER', token: secret });
    cleanups.push(() => sidecar.close());

    const adapter = new IbkrBrokerAdapter({
      venue: 'IBKR_PAPER',
      baseUrl: sidecar.baseUrl,
      bridgeToken: secret,
    });

    const baseIntent = {
      orderId: 'ord-110-retry',
      clientOrderId: 'cid-110-retry',
      venue: 'IBKR_PAPER' as const,
      action: 'OPEN' as const,
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: 'SPY261218P00580000', side: 'sell' as const, ratioQty: 1, assetClass: 'US_OPTION' as const, positionIntent: 'sell_to_open' as const },
        { symbol: 'SPY261218P00575000', side: 'buy' as const, ratioQty: 1, assetClass: 'US_OPTION' as const, positionIntent: 'buy_to_open' as const },
      ],
      limitNetDebitMicros: -1_234_000n,
      timeInForce: 'DAY' as const,
      routingPolicy: {
        matchingPolicy: 'CALIBRATED_COB' as const,
        algorithm: 'DIRECT_COB' as const,
        exchangeProfile: 'PRO_RATA_NEUTRAL' as const,
      },
      submittedAtUtcMs: 1_797_400_000_000,
    };

    // 1. Error 110 triggers forceRefresh on marketRule (tick 50_000) + conservative floor -1_250_000 + 1 retry
    sidecar.nextSubmitError = {
      status: 422,
      body: { code: 'INVALID_TICK_SIZE', venueCode: '110', message: 'Invalid tick', retryable: true },
    };
    const retried = await adapter.submitOrder(baseIntent);
    expect(retried.state).toBe('WORKING');
    expect(sidecar.resolvePayloads.length).toBe(2);
    expect(sidecar.resolvePayloads.every(p => p['forceRefresh'] === true)).toBe(true);
    expect(sidecar.submittedPayloads.length).toBe(2);
    expect(sidecar.submittedPayloads[0]?.['limitNetDebitMicros']).toBe('-1234000');
    expect(sidecar.submittedPayloads[1]?.['limitNetDebitMicros']).toBe('-1250000');

    // 2. Persistent error 110 stops strictly after 1 retry (2 total calls, never infinite loop)
    sidecar.submittedPayloads.length = 0;
    sidecar.alwaysSubmitError110 = true;
    await expect(
      adapter.submitOrder({ ...baseIntent, orderId: 'ord-110-fail', clientOrderId: 'cid-110-fail' }),
    ).rejects.toMatchObject({ code: 'INVALID_TICK_SIZE', httpStatus: 422 });
    expect(sidecar.submittedPayloads.length).toBe(2);
    sidecar.alwaysSubmitError110 = false;

    // 3. Error 201 and 103 propagate normalized codes without retrying
    sidecar.nextSubmitError = {
      status: 409,
      body: { code: 'INSUFFICIENT_BUYING_POWER', venueCode: '201', message: 'Margin rejected' },
    };
    await expect(
      adapter.submitOrder({ ...baseIntent, orderId: 'ord-201', clientOrderId: 'cid-201' }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_BUYING_POWER', venueCode: '201', httpStatus: 409 });

    sidecar.nextSubmitError = {
      status: 409,
      body: { code: 'DUPLICATE_CLIENT_ORDER_ID', venueCode: '103', message: 'Duplicate order' },
    };
    await expect(
      adapter.submitOrder({ ...baseIntent, orderId: 'ord-103', clientOrderId: 'cid-103' }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_CLIENT_ORDER_ID', venueCode: '103', httpStatus: 409 });

    // 4. Error 1100 (disconnected) -> 503 VENUE_UNAVAILABLE
    sidecar.connected = false;
    await expect(adapter.getAccount()).rejects.toMatchObject({
      code: 'VENUE_UNAVAILABLE',
      httpStatus: 503,
    });
    sidecar.connected = true;

    // 5. WS stream delivers health & execDetails over loopback with auth header
    const receivedEvents: IbkrSidecarEvent[] = [];
    const stopWs = adapter.connectEventStream(ev => {
      receivedEvents.push(ev);
    });
    cleanups.push(stopWs);
    await new Promise(resolve => setTimeout(resolve, 120));
    sidecar.broadcastWs({
      type: 'commissionReport',
      venue: 'IBKR_PAPER',
      occurredAtUtcMs: 1_797_400_001_000,
      data: {
        executionId: 'exec-ws-1',
        orderId: 'ord-110-retry',
        clientOrderId: 'cid-110-retry',
        commissionMicros: '2050000',
        orderTotalFeeMicros: '2050000',
        currency: 'USD',
      },
    });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(receivedEvents.some(e => e.type === 'health')).toBe(true);
    expect(receivedEvents.some(e => e.type === 'commissionReport' && e.data.commissionMicros === 2_050_000n)).toBe(true);
  });

  it('wires IBKR_PAPER end-to-end in ExecutionService/Router with passive ShadowComparator, 503 VENUE_UNAVAILABLE when down, and GET /api/v1/exec/shadow/report', async () => {
    const origin = 'http://127.0.0.1:5173';
    const tsMs = Date.now();
    const put575 = 'SPY261218P00575000';
    const put580 = 'SPY261218P00580000';
    const secret = 'p6-router-token';

    const sidecar = await startMockIbkrSidecar({ venue: 'IBKR_PAPER', token: secret });
    cleanups.push(() => sidecar.close());

    const runtime = new MarketRuntime({
      apiKey: 'massive-p6-key',
      enableWs: false,
      nowMsFn: () => tsMs,
      fetchFn: url => {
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
                  session: { close: 600.0 },
                  last_quote: { P: 600.05, p: 599.95 },
                  last_trade: { p: 600.0 },
                },
                {
                  ticker: `O:${put575}`,
                  type: 'options',
                  last_quote: { bid: 0.45, ask: 0.50, bid_size: 40, ask_size: 40, last_updated: Date.now() * 1_000_000 },
                },
                {
                  ticker: `O:${put580}`,
                  type: 'options',
                  last_quote: { bid: 1.75, ask: 1.85, bid_size: 40, ask_size: 40, last_updated: Date.now() * 1_000_000 },
                },
              ],
            }),
            headers: {},
          });
        }
        return Promise.resolve({ ok: false, status: 404, text: '{}', headers: {} });
      },
    });

    const service = createDefaultExecutionService(
      {
        VITEST: 'true',
        IBKR_BRIDGE_URL: sidecar.baseUrl,
        IBKR_BRIDGE_TOKEN: secret,
        EXEC_ALLOW_LIVE: 'false',
      },
      runtime,
    );
    cleanups.push(() => service.close());

    const httpServer = createHttpWsServer({
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
      runtime,
      executionService: service,
    });
    const started = await httpServer.start();
    cleanups.push(() => httpServer.stop());
    const base = `http://127.0.0.1:${String(started.port)}`;

    const reqJson = async (pathname: string, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: object) => {
      const r = await fetch(`${base}${pathname}`, {
        method,
        headers: {
          origin,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await r.text();
      return {
        status: r.status,
        data: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
      };
    };

    // 1. Starts on LOCAL_SIM with ibkrPaper=true, ibkrLive=false
    const acctInitial = await reqJson('/api/v1/exec/account');
    expect(acctInitial.status).toBe(200);
    expect(acctInitial.data['venue']).toBe('LOCAL_SIM');
    expect(acctInitial.data['venueCapabilities']).toMatchObject({
      localSim: true,
      ibkrPaper: true,
      ibkrLive: false,
    });

    // 2. Sidecar disconnected -> 503 VENUE_UNAVAILABLE without affecting LOCAL_SIM
    sidecar.connected = false;
    const switchDown = await reqJson('/api/v1/exec/session/venue', 'POST', { venue: 'IBKR_PAPER' });
    expect(switchDown.status).toBe(503);
    expect(switchDown.data['code']).toBe('VENUE_UNAVAILABLE');
    expect(service.venue).toBe('LOCAL_SIM');

    // IBKR_LIVE without EXEC_ALLOW_LIVE -> 409 LIVE_NOT_ARMED
    const switchLive = await reqJson('/api/v1/exec/session/venue', 'POST', { venue: 'IBKR_LIVE' });
    expect(switchLive.status).toBe(409);
    expect(switchLive.data['code']).toBe('LIVE_NOT_ARMED');

    // 3. Sidecar online -> switch cleanly to IBKR_PAPER
    sidecar.connected = true;
    const switchOk = await reqJson('/api/v1/exec/session/venue', 'POST', { venue: 'IBKR_PAPER' });
    expect(switchOk.status).toBe(200);
    expect(switchOk.data['venue']).toBe('IBKR_PAPER');

    const ibkrAcct = await reqJson('/api/v1/exec/account');
    expect(ibkrAcct.status).toBe(200);
    expect(ibkrAcct.data['venue']).toBe('IBKR_PAPER');
    expect(ibkrAcct.data['netLiquidationUsd']).toBe('15000.00');

    const ibkrPos = await reqJson('/api/v1/exec/positions/grouped');
    expect(ibkrPos.status).toBe(200);
    expect(ibkrPos.data['venue']).toBe('IBKR_PAPER');
    expect((ibkrPos.data['ungroupedOptions'] as unknown[]).length).toBe(1);

    // 4. Preview + Submit credit spread on IBKR_PAPER (1 order sent to IBKR, passively mirrored to ShadowComparator)
    const prev = await reqJson('/api/v1/exec/preview', 'POST', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: put575, side: 'buy', ratioQty: 1 },
        { symbol: put580, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '1.15', // marketable past natural -$1.25 (-1.15 > -1.25) so shadow sim fills deterministically
      timeInForce: 'DAY',
    });
    expect(prev.status).toBe(200);
    expect(prev.data['venue']).toBe('IBKR_PAPER');
    expect(prev.data['isValid']).toBe(true);

    const sub = await reqJson('/api/v1/exec/submit', 'POST', {
      previewToken: prev.data['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(sub.status).toBe(200);
    const realOrderId = String(sub.data['orderId']);
    // Strictly ONE order sent to mock IBKR (never duplicated by ShadowComparator!)
    expect(sidecar.submittedPayloads.length).toBe(1);

    // Give passive shadow mirror a moment to persist, then evaluate shadow simulator on same ticks
    await new Promise(resolve => setTimeout(resolve, 60));
    const fillEvalMs = Date.now() + 500;
    await service.shadowComparator?.evaluateShadowWorkingOrders(fillEvalMs);

    // Simulate real IBKR fill + commission via sidecar WS
    sidecar.broadcastWs({
      type: 'execDetails',
      venue: 'IBKR_PAPER',
      occurredAtUtcMs: fillEvalMs - 40,
      data: {
        executionId: 'exec-ibkr-p6-1',
        orderId: realOrderId,
        clientOrderId: String(sub.data['clientOrderId']),
        venueOrderId: String(sub.data['alpacaOrderId']),
        symbol: 'SPY',
        side: 'buy',
        filledQty: 1,
        fillNetDebitMicros: '-1250000',
        totalFeeMicros: null,
        occurredAtUtcMs: fillEvalMs - 40,
      },
    });
    sidecar.broadcastWs({
      type: 'commissionReport',
      venue: 'IBKR_PAPER',
      occurredAtUtcMs: fillEvalMs - 20,
      data: {
        executionId: 'exec-ibkr-p6-1',
        orderId: realOrderId,
        clientOrderId: String(sub.data['clientOrderId']),
        commissionMicros: '2050000',
        orderTotalFeeMicros: '2050000',
        currency: 'USD',
      },
    });
    await new Promise(resolve => setTimeout(resolve, 120));

    // 5. GET /api/v1/exec/shadow/report returns calibrated paired metrics
    const shadowReport = await reqJson('/api/v1/exec/shadow/report?venue=IBKR_PAPER');
    expect(shadowReport.status).toBe(200);
    expect(shadowReport.data['venue']).toBe('IBKR_PAPER');
    expect(shadowReport.data['ordersTotal']).toBe(1);
    expect(shadowReport.data['realFilledCount']).toBe(1);
    expect(shadowReport.data['simFilledCount']).toBe(1);
    expect(shadowReport.data['pairedSlippageCount']).toBe(1);
    expect(shadowReport.data['pairedFeeCount']).toBe(1);
    expect(shadowReport.data['pairedTtfCount']).toBe(1);
    expect(shadowReport.data['status']).toBe('CALIBRATED');

    // Invalid venue query -> HTTP 400
    const badShadow = await reqJson('/api/v1/exec/shadow/report?venue=LOCAL_SIM');
    expect(badShadow.status).toBe(400);

    // 6. Verify LOCAL_SIM ledger was NEVER touched by IBKR trading or ShadowComparator!
    const backToSim = await reqJson('/api/v1/exec/session/venue', 'POST', { venue: 'LOCAL_SIM' });
    expect(backToSim.status).toBe(200);
    const localAcctAfter = await reqJson('/api/v1/exec/account');
    expect(localAcctAfter.status).toBe(200);
    expect(localAcctAfter.data['netLiquidationUsd']).toBe('10000.00');
    const localJournal = await reqJson('/api/v1/exec/journal?venue=LOCAL_SIM');
    expect(localJournal.status).toBe(200);
    expect(localJournal.data['total']).toBe(0);
    const ibkrJournal = await reqJson('/api/v1/exec/journal?venue=IBKR_PAPER');
    expect(ibkrJournal.status).toBe(200);
    expect(ibkrJournal.data['total']).toBe(1);
  });

  it('isolates ShadowComparator faults without disrupting caller and detects DRIFT_DETECTED on persistent fill-rate divergence', async () => {
    const store = new ExecStoreV2(':memory:');
    cleanups.push(() => { store.close(); });
    let nowMs = 1_797_400_000_000;
    const pricing = new LivePricingService({
      getLiveOptionQuoteSnapshot: () => undefined,
      getLiveUnderlyingQuote: () => undefined,
      fetchOptionsUnifiedSnapshot: () => Promise.resolve({ stocks: [], options: [] }),
      nowWallMs: () => nowMs,
      hrtimeNs: () => BigInt(nowMs) * 1_000_000n,
    });
    const comparator = new ShadowComparator({
      store,
      pricing,
      nowMs: () => nowMs,
    });
    cleanups.push(() => { comparator.close(); });

    // Mirror 3 orders where OPRA quotes are missing (sim rejects / 0 fills), while real IBKR fills all 3 -> DRIFT_DETECTED
    for (let i = 0; i < 3; i += 1) {
      nowMs += 1_000;
      const oid = `real-drift-${String(i)}`;
      await comparator.mirrorSubmittedOrder({
        orderId: oid,
        clientOrderId: `cid-drift-${String(i)}`,
        venue: 'IBKR_PAPER',
        action: 'OPEN',
        underlying: 'SPY',
        qty: 1,
        legs: [
          { symbol: 'SPY261218P00575000', side: 'buy', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'buy_to_open' },
          { symbol: 'SPY261218P00580000', side: 'sell', ratioQty: 1, assetClass: 'US_OPTION', positionIntent: 'sell_to_open' },
        ],
        limitNetDebitMicros: -1_250_000n,
        timeInForce: 'DAY',
        routingPolicy: {
          matchingPolicy: 'CALIBRATED_COB',
          algorithm: 'DIRECT_COB',
          exchangeProfile: 'PRO_RATA_NEUTRAL',
        },
        submittedAtUtcMs: nowMs,
      });
      comparator.recordRealOrderUpdate({
        realOrderId: oid,
        state: 'FILLED',
        filledQty: 1,
        avgFillNetDebitMicros: -1_250_000n,
        totalFeeMicros: 2_050_000n,
        occurredAtUtcMs: nowMs + 300,
      });
    }

    const rep = comparator.computeReport('IBKR_PAPER');
    expect(rep.ordersTotal).toBe(3);
    expect(rep.realFilledCount).toBe(3);
    expect(rep.simFilledCount).toBe(0);
    expect(rep.pairedSlippageCount).toBe(0);
    expect(rep.fillRateErrorPp).toBeCloseTo(100.0, 9);
    expect(rep.status).toBe('DRIFT_DETECTED');
    expect(rep.breachedMetrics).toEqual(['FILL_RATE']);
  });

  it('enforces IBKR Defined-Risk Gate, preserves null fee before commissionReport, ignores OPT leg execDetails, cancels shadow on TWS cancel, and closes LEDGER combos on IBKR_PAPER without touching Alpaca', async () => {
    const origin = 'http://127.0.0.1:5173';
    const tsMs = Date.now();
    const put575 = 'SPY261218P00575000';
    const put580 = 'SPY261218P00580000';
    const call620 = 'SPY261218C00620000';
    const secret = 'p6-fix-token';

    const sidecar = await startMockIbkrSidecar({ venue: 'IBKR_PAPER', token: secret });
    cleanups.push(() => sidecar.close());

    const runtime = new MarketRuntime({
      apiKey: 'massive-p6-fix-key',
      enableWs: false,
      nowMsFn: () => tsMs,
      fetchFn: url => {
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
                  session: { close: 600.0 },
                  last_quote: { P: 600.05, p: 599.95 },
                  last_trade: { p: 600.0 },
                },
                {
                  ticker: `O:${put575}`,
                  type: 'options',
                  last_quote: { bid: 0.45, ask: 0.50, bid_size: 40, ask_size: 40, last_updated: Date.now() * 1_000_000 },
                },
                {
                  ticker: `O:${put580}`,
                  type: 'options',
                  last_quote: { bid: 1.75, ask: 1.85, bid_size: 40, ask_size: 40, last_updated: Date.now() * 1_000_000 },
                },
                {
                  ticker: `O:${call620}`,
                  type: 'options',
                  last_quote: { bid: 1.10, ask: 1.20, bid_size: 40, ask_size: 40, last_updated: Date.now() * 1_000_000 },
                },
              ],
            }),
            headers: {},
          });
        }
        return Promise.resolve({ ok: false, status: 404, text: '{}', headers: {} });
      },
    });

    const service = createDefaultExecutionService(
      {
        VITEST: 'true',
        IBKR_BRIDGE_URL: sidecar.baseUrl,
        IBKR_BRIDGE_TOKEN: secret,
        EXEC_ALLOW_LIVE: 'false',
      },
      runtime,
    );
    cleanups.push(() => service.close());

    const httpServer = createHttpWsServer({
      host: '127.0.0.1',
      port: 0,
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
      runtime,
      executionService: service,
    });
    const started = await httpServer.start();
    cleanups.push(() => httpServer.stop());
    const base = `http://127.0.0.1:${String(started.port)}`;

    const reqJson = async (pathname: string, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: object) => {
      const r = await fetch(`${base}${pathname}`, {
        method,
        headers: {
          origin,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await r.text();
      return {
        status: r.status,
        data: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
      };
    };

    const sw = await reqJson('/api/v1/exec/session/venue', 'POST', { venue: 'IBKR_PAPER' });
    expect(sw.status).toBe(200);

    // 1a. 1-leg naked short OPEN rejected on IBKR_PAPER
    const naked1Leg = await reqJson('/api/v1/exec/preview', 'POST', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'CUSTOM_DEFINED',
      underlying: 'SPY',
      qty: 1,
      legs: [{ symbol: put580, side: 'sell', ratioQty: 1 }],
      priceType: 'CREDIT',
      limitPriceAbs: '1.75',
      timeInForce: 'DAY',
    });
    expect(naked1Leg.status).toBe(200);
    expect(naked1Leg.data['isValid']).toBe(false);
    expect(naked1Leg.data['previewToken']).toBeNull();
    expect(naked1Leg.data['errors']).toContain('NAKED_SHORT_OPTION');

    // 1b. 2-leg uncovered short strangle OPEN rejected on IBKR_PAPER
    const nakedStrangle = await reqJson('/api/v1/exec/preview', 'POST', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'CUSTOM_DEFINED',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: put580, side: 'sell', ratioQty: 1 },
        { symbol: call620, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '2.85',
      timeInForce: 'DAY',
    });
    expect(nakedStrangle.status).toBe(200);
    expect(nakedStrangle.data['isValid']).toBe(false);
    expect(nakedStrangle.data['previewToken']).toBeNull();
    expect(nakedStrangle.data['errors']).toContain('NAKED_SHORT_OR_UNPROTECTED_WING');

    // Rules endpoint stays isolated on simStore for IBKR_PAPER (never Alpaca journal)
    const rulesResp = await reqJson('/api/v1/exec/rules');
    expect(rulesResp.status).toBe(200);
    expect(rulesResp.data['venue']).toBe('IBKR_PAPER');
    expect(rulesResp.data['rules']).toEqual([]);

    // 2. Submit valid defined-risk Bull Put Credit Spread -> fill WITHOUT commissionReport + OPT leg noise
    const openPrev = await reqJson('/api/v1/exec/preview', 'POST', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: put575, side: 'buy', ratioQty: 1 },
        { symbol: put580, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '1.15',
      timeInForce: 'DAY',
    });
    expect(openPrev.status).toBe(200);
    expect(openPrev.data['isValid']).toBe(true);
    const strategyId = String(openPrev.data['strategyId']);

    const openSub = await reqJson('/api/v1/exec/submit', 'POST', {
      previewToken: openPrev.data['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(openSub.status).toBe(200);
    const openOrderId = String(openSub.data['orderId']);
    const openClientId = String(openSub.data['clientOrderId']);
    const openVenueOrderId = String(openSub.data['alpacaOrderId']);

    await new Promise(resolve => setTimeout(resolve, 60));
    const fillTs = Date.now() + 500;
    await service.shadowComparator?.evaluateShadowWorkingOrders(fillTs);

    // BAG fill followed by 2 OPT leg execDetails and orderStatus(FILLED) with totalFeeMicros: null
    sidecar.broadcastWs({
      type: 'execDetails',
      venue: 'IBKR_PAPER',
      occurredAtUtcMs: fillTs - 30,
      data: {
        executionId: 'exec-fix-bag-1',
        orderId: openOrderId,
        clientOrderId: openClientId,
        venueOrderId: openVenueOrderId,
        symbol: 'SPY',
        side: 'buy',
        filledQty: 1,
        fillNetDebitMicros: '-1250000',
        isComboLegFill: false,
        cumulativeFilledQty: 1,
        avgFillNetDebitMicros: '-1250000',
        totalFeeMicros: null,
        occurredAtUtcMs: fillTs - 30,
      },
    });
    sidecar.broadcastWs({
      type: 'execDetails',
      venue: 'IBKR_PAPER',
      occurredAtUtcMs: fillTs - 25,
      data: {
        executionId: 'exec-fix-leg-short',
        orderId: openOrderId,
        clientOrderId: openClientId,
        venueOrderId: openVenueOrderId,
        symbol: put580,
        side: 'sell',
        filledQty: 1,
        fillNetDebitMicros: '1800000',
        isComboLegFill: true,
        cumulativeFilledQty: 1,
        avgFillNetDebitMicros: '-1250000',
        totalFeeMicros: null,
        occurredAtUtcMs: fillTs - 25,
      },
    });
    sidecar.broadcastWs({
      type: 'orderStatus',
      venue: 'IBKR_PAPER',
      occurredAtUtcMs: fillTs - 10,
      data: {
        orderId: openOrderId,
        clientOrderId: openClientId,
        venueOrderId: openVenueOrderId,
        venue: 'IBKR_PAPER',
        state: 'FILLED',
        qty: 1,
        filledQty: 1,
        remainingQty: 0,
        limitNetDebitMicros: '-1150000',
        avgFillNetDebitMicros: '-1250000',
        totalFeeMicros: null,
        revision: 1,
        updatedAtUtcMs: fillTs - 10,
      },
    });
    await new Promise(resolve => setTimeout(resolve, 120));

    // Without commissionReport -> realTotalFeeUsd is null, pairedFeeCount === 0, status === INSUFFICIENT_DATA (NOT DRIFT_DETECTED!)
    const shadowNoComm = await reqJson('/api/v1/exec/shadow/report?venue=IBKR_PAPER');
    expect(shadowNoComm.status).toBe(200);
    expect(shadowNoComm.data['ordersTotal']).toBe(1);
    expect(shadowNoComm.data['realFilledCount']).toBe(1);
    expect(shadowNoComm.data['simFilledCount']).toBe(1);
    expect(shadowNoComm.data['pairedSlippageCount']).toBe(1);
    expect(shadowNoComm.data['pairedFeeCount']).toBe(0);
    expect(shadowNoComm.data['meanAbsFeeErrorUsd']).toBeNull();
    expect(shadowNoComm.data['status']).toBe('INSUFFICIENT_DATA');
    expect(shadowNoComm.data['breachedMetrics']).toEqual([]);
    const compList1 = shadowNoComm.data['comparisons'] as Array<Record<string, unknown>>;
    const openComp = compList1.find(c => c['realOrderId'] === openOrderId);
    expect(openComp?.['realTotalFeeUsd']).toBeNull();
    expect(openComp?.['realAvgFillNetDebitUsd']).toBe('-1.25');
    expect(openComp?.['realFilledQty']).toBe(1);

    // 3. OPEN fill promoted strategies_v2 -> OPEN -> getGroupedPositions groups LEDGER combo -> close-preview works 100% on IBKR_PAPER
    sidecar.positions = [
      {
        symbol: put575,
        assetClass: 'US_OPTION',
        underlying: 'SPY',
        signedQty: '1',
        multiplier: 100,
        avgNetDebitPerUnitMicros: '500000',
        marketValueMicros: null,
        unrealizedPnlMicros: null,
        expiration: '2026-12-18',
        optionType: 'P',
        strikeMicros: '575000000',
        exerciseStyle: 'AMERICAN',
        isStandard: true,
      },
      {
        symbol: put580,
        assetClass: 'US_OPTION',
        underlying: 'SPY',
        signedQty: '-1',
        multiplier: 100,
        avgNetDebitPerUnitMicros: '-1750000',
        marketValueMicros: null,
        unrealizedPnlMicros: null,
        expiration: '2026-12-18',
        optionType: 'P',
        strikeMicros: '580000000',
        exerciseStyle: 'AMERICAN',
        isStandard: true,
      },
    ];

    const grouped = await reqJson('/api/v1/exec/positions/grouped');
    expect(grouped.status).toBe(200);
    expect(grouped.data['venue']).toBe('IBKR_PAPER');
    const combos = grouped.data['combos'] as Array<Record<string, unknown>>;
    expect(combos.length).toBe(1);
    expect(combos[0]?.['strategyId']).toBe(strategyId);
    expect(combos[0]?.['source']).toBe('LEDGER');
    expect(combos[0]?.['openQty']).toBe(1);
    expect((grouped.data['ungroupedOptions'] as unknown[]).length).toBe(0);

    const closePrev = await reqJson(`/api/v1/exec/combos/${encodeURIComponent(strategyId)}/close-preview`, 'POST', {
      closePct: 100,
      priceMode: 'MID',
    });
    expect(closePrev.status).toBe(200);
    expect(closePrev.data['venue']).toBe('IBKR_PAPER');
    expect(closePrev.data['action']).toBe('CLOSE');
    expect(closePrev.data['strategyId']).toBe(strategyId);
    expect(closePrev.data['isValid']).toBe(true);
    expect(closePrev.data['previewToken']).not.toBeNull();

    // 4. Asynchronous cancel from TWS cancels mirrored open shadow order in ShadowComparator
    const passivePrev = await reqJson('/api/v1/exec/preview', 'POST', {
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: put575, side: 'buy', ratioQty: 1 },
        { symbol: put580, side: 'sell', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '1.38', // passive inside spread (natural -$1.25, passive -$1.40) -> stays WORKING in shadow sim
      timeInForce: 'DAY',
    });
    expect(passivePrev.status).toBe(200);
    expect(passivePrev.data['isValid']).toBe(true);

    const passiveSub = await reqJson('/api/v1/exec/submit', 'POST', {
      previewToken: passivePrev.data['previewToken'],
      confirmEnv: 'PAPER',
    });
    expect(passiveSub.status).toBe(200);
    const passiveOrderId = String(passiveSub.data['orderId']);

    await new Promise(resolve => setTimeout(resolve, 60));

    // TWS cancels asynchronously without going through HTTP cancel endpoint
    sidecar.broadcastWs({
      type: 'orderStatus',
      venue: 'IBKR_PAPER',
      occurredAtUtcMs: Date.now() + 1_000,
      data: {
        orderId: passiveOrderId,
        clientOrderId: String(passiveSub.data['clientOrderId']),
        venueOrderId: String(passiveSub.data['alpacaOrderId']),
        venue: 'IBKR_PAPER',
        state: 'CANCELED',
        qty: 1,
        filledQty: 0,
        remainingQty: 1,
        limitNetDebitMicros: '-1380000',
        avgFillNetDebitMicros: null,
        totalFeeMicros: null,
        revision: 1,
        updatedAtUtcMs: Date.now() + 1_000,
      },
    });
    await new Promise(resolve => setTimeout(resolve, 120));
    await service.shadowComparator?.evaluateShadowWorkingOrders(Date.now() + 5_000);

    const shadowAfterCancel = await reqJson('/api/v1/exec/shadow/report?venue=IBKR_PAPER');
    expect(shadowAfterCancel.status).toBe(200);
    const compList2 = shadowAfterCancel.data['comparisons'] as Array<Record<string, unknown>>;
    const canceledComp = compList2.find(c => c['realOrderId'] === passiveOrderId);
    expect(canceledComp?.['realState']).toBe('CANCELED');
    expect(canceledComp?.['simState']).toBe('CANCELED');
    expect(canceledComp?.['realFilledQty']).toBe(0);
    expect(canceledComp?.['simFilledQty']).toBe(0);
  });
});
