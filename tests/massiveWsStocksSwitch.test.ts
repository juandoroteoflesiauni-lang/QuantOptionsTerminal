import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { getUsEquitySessionPhase, type UsEquitySessionPhase } from '../src/core/sessions.js';
import {
  computeUsExtendedChangePct,
  computeUsQuoteMid,
  computeUsRegularChangePct,
  resolveUsQuotePrecedence,
  validateUtcSecondsOrNaN,
  type UsQuoteCandidate,
} from '../src/core/usQuotePrecedence.js';
import { getWelfordOutput } from '../src/core/welford.js';
import type { Bar } from '../src/core/types.js';
import type { FetchResponse } from '../src/data/types.js';
import { MassiveWsClient } from '../src/data/wsClient.js';
import {
  DEFAULT_CONNECTION_LIMIT_COOLDOWN_MS,
  MIN_RECONNECT_BACKOFF_MS,
  WS_CLUSTER_URLS,
  type MassiveWsClientOptions,
  type WsClientSnapshot,
  type WsNormalizedEvent,
  type WsSocketFactory,
  type WsSocketLike,
} from '../src/data/wsTypes.js';
import { InstitutionalAvwapRuntime, InstitutionalCatalystProvider } from '../src/server/avwap/index.js';
import { FeedsHealthMonitor, emptyFeedTelemetrySnapshot } from '../src/server/feedsHealthMonitor.js';
import { loadFmpConfigFromEnv, type FmpConfig } from '../src/server/fmpClient.js';
import {
  MASSIVE_WS_CORE_SYMBOLS,
  MarketRuntime,
  RuntimeNoDataError,
  parseTerminalSymbol,
  type RuntimeWsBroadcast,
} from '../src/server/marketRuntime.js';
import {
  MASSIVE_WS_EXCLUDED_KEY_ENVS,
  MassiveKeyRouter,
  MassivePoolExhaustedError,
  verifyMassiveEndpointForDomain,
} from '../src/server/massiveKeyPool.js';
import { MassiveStocksStream, resolveMassiveStocksMode } from '../src/server/massiveStocksStream.js';
import {
  TRADIER_WS_BASE,
  resolveTradierConfig,
  type TradierConfig,
} from '../src/server/tradierAdapter.js';
import type { UsHistoricalResult } from '../src/server/usHistoricalService.js';

interface OracleFixture {
  readonly version: number;
  readonly piece: string;
  readonly sourcePriorityOrder: readonly string[];
  readonly sessionCases: readonly {
    readonly label: string;
    readonly utcSec: number;
    readonly expected: UsEquitySessionPhase;
  }[];
  readonly extendedChangeCases: readonly {
    readonly price: number | 'NaN';
    readonly regularClose: number;
    readonly previousClose: number;
    readonly sessionPhase: UsEquitySessionPhase;
    readonly expected: number | 'NaN';
  }[];
  readonly quoteMidCases: readonly {
    readonly bid: number | 'NaN';
    readonly ask: number;
    readonly expected: number | 'NaN';
  }[];
  readonly timestampValidationCases: readonly {
    readonly input: number | 'NaN';
    readonly expected: number | 'NaN';
  }[];
  readonly precedenceCases: readonly {
    readonly id: string;
    readonly sessionPhase: UsEquitySessionPhase;
    readonly regularCandidates: readonly UsQuoteCandidate[];
    readonly extendedCandidates: readonly UsQuoteCandidate[];
    readonly expected: {
      readonly symbol: string;
      readonly price: number;
      readonly previousClose: number | null;
      readonly changePct: number | null;
      readonly dayLow: number | null;
      readonly dayHigh: number | null;
      readonly volume: number | null;
      readonly turnover: number | null;
      readonly asOfUtcSec: number | null;
      readonly source: string;
      readonly exchange?: string | null;
      readonly regularClose: number | null;
      readonly extendedPrice: number | null;
      readonly extendedChangePct: number | null;
      readonly sessionPhase: UsEquitySessionPhase;
      readonly bid: number | null;
      readonly ask: number | null;
    } | null;
  }[];
}

const FIXTURE: OracleFixture = JSON.parse(
  readFileSync(new URL('../fixtures/massive_ws_stocks_switch_reference.json', import.meta.url), 'utf-8'),
) as OracleFixture;

const SYNTH_KEY_1 = 'synth-key-1-never-ws';
const SYNTH_KEY_2 = 'synth-key-2-stocks-ws';
const SYNTH_KEY_3 = 'synth-key-3-stocks-fallback';
const SYNTH_WS_OVERRIDE = 'synth-ws-stocks-dedicated';
const SYNTH_API_KEY = 'synth-options-api-key';
const SYNTH_FUT_KEY = 'synth-futures-key';
const SYNTH_LEGACY_REST = 'synth-legacy-rest';
const SYNTH_TRADIER_TOKEN = 'synth-tradier-token';

const DISABLED_FMP: FmpConfig = {
  apiKey: null,
  quotesApiKey: null,
  marketApiKey: null,
  etfApiKey: null,
  macroApiKey: null,
  configured: false,
  baseUrl: 'https://financialmodelingprep.com/stable',
};

const DISABLED_TRADIER: TradierConfig = {
  accessToken: null,
  tokenEnvName: null,
  apiEnv: 'prod',
  restBaseUrl: 'https://api.tradier.com/v1',
  wsBaseUrl: 'wss://ws.tradier.com/v1/markets/events',
  configured: false,
  tokenIsGeneric: false,
  sandboxFallbackAllowed: false,
};

function jsonOk(payload: unknown): FetchResponse {
  return { ok: true, status: 200, text: JSON.stringify(payload) };
}

function decodeScalar(value: number | 'NaN'): number {
  return value === 'NaN' ? Number.NaN : value;
}

function createFakeWsFactory() {
  const createdOptions: MassiveWsClientOptions[] = [];
  const subscribedChannels: string[] = [];
  const unsubscribedChannels: string[] = [];
  let connectCount = 0;
  let closeCount = 0;
  let state: WsClientSnapshot['state'] = 'disconnected';
  let onEventsCb: MassiveWsClientOptions['onEvents'];
  let onStateCb: MassiveWsClientOptions['onStateChange'];

  const createWsClientFn = (options: MassiveWsClientOptions) => {
    createdOptions.push(options);
    onEventsCb = options.onEvents;
    onStateCb = options.onStateChange;
    if (options.initialSubscriptions !== undefined) {
      const initList =
        typeof options.initialSubscriptions === 'string'
          ? [options.initialSubscriptions]
          : options.initialSubscriptions;
      subscribedChannels.push(...initList);
    }
    return {
      connect: () => {
        connectCount += 1;
        state = 'ready';
        onStateCb?.('ready');
        return Promise.resolve();
      },
      subscribe: (channels: string | readonly string[]) => {
        const list = typeof channels === 'string' ? [channels] : channels;
        subscribedChannels.push(...list);
      },
      unsubscribe: (channels: string | readonly string[]) => {
        const list = typeof channels === 'string' ? [channels] : channels;
        unsubscribedChannels.push(...list);
      },
      close: () => {
        closeCount += 1;
        state = 'closed';
        onStateCb?.('closed');
      },
      getSnapshot: (): WsClientSnapshot => ({
        cluster: options.cluster,
        url: WS_CLUSTER_URLS[options.cluster],
        state,
        subscriptions: [...subscribedChannels],
        activeQuoteSubscriptionCount: subscribedChannels.filter((c) => c.startsWith('Q.')).length,
        queueDepth: 0,
        droppedQueueMessages: 0,
        reconnectAttempts: 0,
        totalMessagesReceived: 0,
        discardedPayloads: 0,
        lastError: null,
        circuitBreakerOpen: false,
        circuitBreakerReason: null,
        circuitBreakerOpenedAtMs: null,
        circuitBreakerCooldownUntilMs: null,
        pendingReconnectTimers: 0,
      }),
    };
  };

  return {
    createWsClientFn,
    createdOptions,
    subscribedChannels,
    unsubscribedChannels,
    getConnectCount: () => connectCount,
    getCloseCount: () => closeCount,
    emitEvents: (events: readonly WsNormalizedEvent[]) => {
      onEventsCb?.(events);
    },
  };
}

function createMockRawSocketFactory(): {
  readonly factory: WsSocketFactory;
  readonly sockets: Array<{
    readonly socket: WsSocketLike;
    readonly sent: string[];
    triggerOpen: () => void;
    triggerMessage: (payload: unknown) => void;
    triggerClose: (code: number, reason?: string) => void;
  }>;
} {
  const sockets: Array<{
    readonly socket: WsSocketLike;
    readonly sent: string[];
    triggerOpen: () => void;
    triggerMessage: (payload: unknown) => void;
    triggerClose: (code: number, reason?: string) => void;
  }> = [];

  const factory: WsSocketFactory = () => {
    const sent: string[] = [];
    const socket: WsSocketLike = {
      send(data: string) { sent.push(data); },
      close(code?: number, reason?: string) {
        socket.onClose?.({ code: code ?? 1000, reason: reason ?? '', wasClean: true });
      },
      onOpen: null,
      onMessage: null,
      onClose: null,
      onError: null,
    };
    const handle = {
      socket,
      sent,
      triggerOpen: () => socket.onOpen?.(),
      triggerMessage: (payload: unknown) => socket.onMessage?.(JSON.stringify(payload)),
      triggerClose: (code: number, reason?: string) =>
        socket.onClose?.({ code, reason: reason ?? '', wasClean: false }),
    };
    sockets.push(handle);
    return socket;
  };

  return { factory, sockets };
}

function buildDailyBars(startSec: number, count: number, startClose = 120): Bar[] {
  const bars: Bar[] = [];
  for (let i = 0; i < count; i += 1) {
    const close = startClose + i * 0.5;
    bars.push({
      time: startSec + i * 86_400,
      open: close - 0.4,
      high: close + 1.0,
      low: close - 0.9,
      close,
      volume: 1_000_000 + i * 10_000,
    });
  }
  return bars;
}

describe('Pieza WS-MASSIVE-STOCKS-1 — Oráculo Python y precedencia pura (1e-9)', () => {
  it('clasifica sesiones US EDT/EST exactamente igual al oráculo Python', () => {
    for (const c of FIXTURE.sessionCases) {
      expect(getUsEquitySessionPhase(c.utcSec)).toBe(c.expected);
    }
  });

  it('calcula extendedChangePct, midpoint NBBO y rechaza inputs/timestamps inválidos con NaN', () => {
    for (const c of FIXTURE.extendedChangeCases) {
      const actual = computeUsExtendedChangePct(
        decodeScalar(c.price),
        c.regularClose,
        c.previousClose,
        c.sessionPhase,
      );
      if (c.expected === 'NaN') {
        expect(Number.isNaN(actual)).toBe(true);
      } else {
        expect(actual).toBeCloseTo(c.expected, 9);
      }
    }

    for (const c of FIXTURE.quoteMidCases) {
      const actual = computeUsQuoteMid(decodeScalar(c.bid), c.ask);
      if (c.expected === 'NaN') {
        expect(Number.isNaN(actual)).toBe(true);
      } else {
        expect(actual).toBeCloseTo(c.expected, 9);
      }
    }

    for (const c of FIXTURE.timestampValidationCases) {
      const actual = validateUtcSecondsOrNaN(decodeScalar(c.input));
      if (c.expected === 'NaN') {
        expect(Number.isNaN(actual)).toBe(true);
      } else {
        expect(actual).toBe(c.expected);
      }
    }

    expect(Number.isNaN(computeUsRegularChangePct(100, 0))).toBe(true);
    expect(Number.isNaN(computeUsRegularChangePct(Number.NaN, 100))).toBe(true);
  });

  it('resuelve precedencia regular/extendida y tie-breakers con tolerancia 1e-9', () => {
    for (const c of FIXTURE.precedenceCases) {
      const actual = resolveUsQuotePrecedence({
        regularCandidates: c.regularCandidates,
        extendedCandidates: c.extendedCandidates,
        sessionPhase: c.sessionPhase,
      });
      if (c.expected === null) {
        expect(actual).toBeNull();
        continue;
      }
      expect(actual).not.toBeNull();
      expect(actual?.symbol).toBe(c.expected.symbol);
      expect(actual?.source).toBe(c.expected.source);
      expect(actual?.sessionPhase).toBe(c.expected.sessionPhase);
      expect(actual?.asOfUtcSec).toBe(c.expected.asOfUtcSec);
      expect(actual?.price).toBeCloseTo(c.expected.price, 9);
      expect(actual?.exchange ?? null).toBe(c.expected.exchange ?? null);
      expect(actual?.volume ?? null).toBe(c.expected.volume);
      expect(actual?.bid ?? null).toBe(c.expected.bid);
      expect(actual?.ask ?? null).toBe(c.expected.ask);
      if (c.expected.previousClose === null) expect(actual?.previousClose).toBeNull();
      else expect(actual?.previousClose).toBeCloseTo(c.expected.previousClose, 9);
      if (c.expected.changePct === null) expect(actual?.changePct).toBeNull();
      else expect(actual?.changePct).toBeCloseTo(c.expected.changePct, 9);
      if (c.expected.regularClose === null) expect(actual?.regularClose).toBeNull();
      else expect(actual?.regularClose).toBeCloseTo(c.expected.regularClose, 9);
      if (c.expected.extendedPrice === null) expect(actual?.extendedPrice).toBeNull();
      else expect(actual?.extendedPrice).toBeCloseTo(c.expected.extendedPrice, 9);
      if (c.expected.extendedChangePct === null) expect(actual?.extendedChangePct).toBeNull();
      else expect(actual?.extendedChangePct).toBeCloseTo(c.expected.extendedChangePct, 9);
    }
  });
});

describe('Pieza WS-MASSIVE-STOCKS-1 — Enrutamiento WS `/stocks`, aislamiento y guardia 403 STOCKS_REST', () => {
  it('resuelve WS_STOCKS como MASSIVE_WS_STOCKS_KEY -> MASSIVE_KEY_2 -> MASSIVE_KEY_3 -> MASSIVE_API_KEY y excluye KEY_1/FUTURES/LEGACY', () => {
    const rOverride = new MassiveKeyRouter({
      env: {
        MASSIVE_WS_STOCKS_KEY: SYNTH_WS_OVERRIDE,
        MASSIVE_KEY_2: SYNTH_KEY_2,
        MASSIVE_KEY_3: SYNTH_KEY_3,
        MASSIVE_API_KEY: SYNTH_API_KEY,
        MASSIVE_KEY_1: SYNTH_KEY_1,
      },
      fileValues: new Map(),
    });
    expect(rOverride.getStocksWsKey().envName).toBe('MASSIVE_WS_STOCKS_KEY');
    expect(rOverride.status().wsStocks.policyState).toBe('MASSIVE_STOCKS_ENABLED');
    expect(rOverride.status().wsOptions.envName).toBe('MASSIVE_API_KEY');

    const rKey2 = new MassiveKeyRouter({
      env: {
        MASSIVE_KEY_2: SYNTH_KEY_2,
        MASSIVE_KEY_3: SYNTH_KEY_3,
        MASSIVE_API_KEY: SYNTH_API_KEY,
        MASSIVE_KEY_1: SYNTH_KEY_1,
      },
      fileValues: new Map(),
    });
    expect(rKey2.getStocksWsKey()).toMatchObject({ envName: 'MASSIVE_KEY_2', key: SYNTH_KEY_2 });
    expect(rKey2.status().wsStocks.policyState).toBe('MASSIVE_STOCKS_ENABLED');
    expect(rKey2.getOptionsWsKey()).toMatchObject({ envName: 'MASSIVE_API_KEY', key: SYNTH_API_KEY });

    const rKey3 = new MassiveKeyRouter({
      env: {
        MASSIVE_KEY_3: SYNTH_KEY_3,
        MASSIVE_API_KEY: SYNTH_API_KEY,
        MASSIVE_KEY_1: SYNTH_KEY_1,
      },
      fileValues: new Map(),
    });
    expect(rKey3.getStocksWsKey()).toMatchObject({ envName: 'MASSIVE_KEY_3', key: SYNTH_KEY_3 });
    expect(rKey3.status().wsStocks.policyState).toBe('MASSIVE_STOCKS_ENABLED');

    // Espejo: sin claves dedicadas de stocks WS -> STANDBY_TRADIER_FMP_PRIMARY (MASSIVE_API_KEY solo último recurso WS y aislada para opciones)
    const rApiOnly = new MassiveKeyRouter({
      env: { MASSIVE_API_KEY: SYNTH_API_KEY, MASSIVE_KEY_1: SYNTH_KEY_1 },
      fileValues: new Map(),
    });
    expect(rApiOnly.getStocksWsKey().envName).toBe('MASSIVE_API_KEY');
    expect(rApiOnly.status().wsStocks.policyState).toBe('STANDBY_TRADIER_FMP_PRIMARY');

    // Espejo: MASSIVE_STOCKS_WS_ENABLED=true fuerza MASSIVE_STOCKS_ENABLED incluso sin clave dedicada
    const rForcedTrue = new MassiveKeyRouter({
      env: { MASSIVE_API_KEY: SYNTH_API_KEY, MASSIVE_STOCKS_WS_ENABLED: 'true' },
      fileValues: new Map(),
    });
    expect(rForcedTrue.status().wsStocks.policyState).toBe('MASSIVE_STOCKS_ENABLED');

    // Espejo: MASSIVE_STOCKS_WS_ENABLED=false fuerza STANDBY aunque exista MASSIVE_KEY_2
    const rForcedFalse = new MassiveKeyRouter({
      env: { MASSIVE_KEY_2: SYNTH_KEY_2, MASSIVE_STOCKS_WS_ENABLED: 'false' },
      fileValues: new Map(),
    });
    expect(rForcedFalse.status().wsStocks.policyState).toBe('STANDBY_TRADIER_FMP_PRIMARY');
    expect(resolveMassiveStocksMode({ MASSIVE_KEY_2: SYNTH_KEY_2, MASSIVE_STOCKS_WS_ENABLED: 'false' })).toBe(
      'STANDBY_TRADIER_FMP_PRIMARY',
    );
    expect(resolveMassiveStocksMode({ MASSIVE_KEY_2: SYNTH_KEY_2 })).toBe('MASSIVE_STOCKS_ENABLED');
    expect(resolveMassiveStocksMode({ MASSIVE_API_KEY: SYNTH_API_KEY })).toBe('STANDBY_TRADIER_FMP_PRIMARY');

    // Exclusión permanente de MASSIVE_KEY_1 / FUTURES / REST_KEY / REST_KEYS incluso si faltan todas las demás
    expect(MASSIVE_WS_EXCLUDED_KEY_ENVS).toEqual([
      'MASSIVE_KEY_1',
      'MASSIVE_REST_KEY',
      'MASSIVE_REST_KEYS',
      'MASSIVE_KEY_FUTURES',
    ]);
    const rExcludedOnly = new MassiveKeyRouter({
      env: {
        MASSIVE_KEY_1: SYNTH_KEY_1,
        MASSIVE_KEY_FUTURES: SYNTH_FUT_KEY,
        MASSIVE_REST_KEY: SYNTH_LEGACY_REST,
        MASSIVE_REST_KEYS: SYNTH_LEGACY_REST,
      },
      fileValues: new Map(),
    });
    expect(rExcludedOnly.getStocksWsKey()).toMatchObject({ key: '', envName: '', poolSize: 0 });
    expect(rExcludedOnly.status().wsStocks.configured).toBe(false);
  });

  it('bloquea fugas de contratos O:... codificados (%3A) y snapshot de opciones hacia STOCKS_REST y en parseTerminalSymbol', async () => {
    expect(verifyMassiveEndpointForDomain('/v2/aggs/ticker/O%3ASPY260116C00600000/range/1/day/2026-01-01/2026-01-10', 'STOCKS_REST')).toBe(false);
    expect(verifyMassiveEndpointForDomain('/v2/aggs/ticker/O%3ASPY260116C00600000/range/1/day/2026-01-01/2026-01-10', 'OPTIONS_REST')).toBe(true);
    expect(verifyMassiveEndpointForDomain('/v3/trades/O%3ASPY260116C00600000', 'STOCKS_REST')).toBe(false);
    expect(verifyMassiveEndpointForDomain('/v3/quotes/O%3ASPY260116C00600000', 'STOCKS_REST')).toBe(false);
    expect(verifyMassiveEndpointForDomain('/v3/snapshot?ticker=O:SPY260116C00600000', 'STOCKS_REST')).toBe(false);
    expect(verifyMassiveEndpointForDomain('/v3/snapshot?ticker.any_of=SPY,O:SPY260116C00600000', 'STOCKS_REST')).toBe(false);
    expect(verifyMassiveEndpointForDomain('/v3/snapshot?type=options', 'STOCKS_REST')).toBe(false);
    expect(verifyMassiveEndpointForDomain('/v3/snapshot?ticker=O:SPY260116C00600000', 'OPTIONS_REST')).toBe(true);
    expect(verifyMassiveEndpointForDomain('/v3/snapshot?ticker=I:VIX', 'STOCKS_REST')).toBe(true);

    const router = new MassiveKeyRouter({
      env: { MASSIVE_KEY_2: SYNTH_KEY_2, MASSIVE_API_KEY: SYNTH_API_KEY },
      fileValues: new Map(),
    });
    const fetchSpy = vi.fn(() => Promise.resolve(jsonOk({})));
    await expect(
      router.executeRest({
        domain: 'STOCKS_REST',
        url: 'https://api.massive.com/v2/aggs/ticker/O%3ASPY260116C00600000/range/1/day/2026-01-01/2026-01-05',
        fetchFn: fetchSpy,
      }),
    ).rejects.toBeInstanceOf(MassivePoolExhaustedError);
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(() => parseTerminalSymbol('O:SPY260116C00600000')).toThrow(RuntimeNoDataError);
    try {
      parseTerminalSymbol('O:SPY260116C00600000');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(RuntimeNoDataError);
      expect((err as RuntimeNoDataError).reason).toBe('INVALID_SYMBOL');
      expect((err as RuntimeNoDataError).httpStatus).toBe(400);
    }
    expect(parseTerminalSymbol('O').canonicalSymbol).toBe('O');
  });

  it('recupera circuit breaker de /stocks tras cooldown pero sigue bloqueando durante cooldown activo y conserva backoff >= 15s', async () => {
    let nowMs = 1_700_000_000_000;
    const sleepDelays: number[] = [];
    const sleepResolvers: Array<() => void> = [];
    const { factory, sockets } = createMockRawSocketFactory();

    const client = new MassiveWsClient({
      apiKey: SYNTH_KEY_2,
      cluster: 'stocks',
      autoReconnect: true,
      nowMsFn: () => nowMs,
      connectionLimitCooldownMs: DEFAULT_CONNECTION_LIMIT_COOLDOWN_MS,
      socketFactory: factory,
      sleep: (ms) => {
        sleepDelays.push(ms);
        return new Promise<void>((resolve) => {
          sleepResolvers.push(resolve);
        });
      },
    });

    const p = client.connect();
    sockets[0]?.triggerOpen();
    sockets[0]?.triggerMessage([
      { ev: 'status', status: 'max_connections', message: 'Maximum number of connections exceeded' },
    ]);
    await expect(p).rejects.toThrow();

    expect(client.getSnapshot().circuitBreakerOpen).toBe(true);
    expect(() => {
      client.authorizeCircuitRecovery();
    }).toThrow(/cooldown/i);

    nowMs += DEFAULT_CONNECTION_LIMIT_COOLDOWN_MS + 1;
    client.authorizeCircuitRecovery();
    expect(client.getSnapshot().circuitBreakerOpen).toBe(false);

    const p2 = client.connect();
    sockets[1]?.triggerOpen();
    sockets[1]?.triggerMessage([
      { ev: 'status', status: 'connected' },
      { ev: 'status', status: 'auth_success' },
    ]);
    await p2;
    sockets[1]?.triggerClose(1006, 'midnight_et_reset');
    expect(sleepDelays[0]).toBeGreaterThanOrEqual(MIN_RECONNECT_BACKOFF_MS);
    client.close();
    while (sleepResolvers.length > 0) {
      sleepResolvers.shift()?.();
    }
  });
});

describe('Pieza WS-MASSIVE-STOCKS-1 — Activación en vivo, leases en caliente, NBBO quote, PRE/AH y AVWAP', () => {
  it('activa MassiveStocksStream con MASSIVE_KEY_2, deja Tradier WS en standby con OPRA REST operativo y maneja leases en caliente sin reconectar', async () => {
    const rthMs = Date.UTC(2026, 0, 14, 15, 30, 0); // 10:30 EST -> RTH
    const wsHarness = createFakeWsFactory();
    const tradierHttpSpy = vi.fn(async (url: string) => {
      await Promise.resolve();
      if (url.includes('/markets/options/chains')) {
        return { ok: true, status: 200, text: JSON.stringify({ options: { option: [] } }) };
      }
      if (url.includes('/markets/quotes')) {
        return {
          ok: true,
          status: 200,
          text: JSON.stringify({
            quotes: {
              quote: {
                symbol: 'GGAL',
                bid: 62.1,
                bidsize: 10,
                ask: 62.3,
                asksize: 12,
                last: 62.2,
                prevclose: 61.5,
                volume: 1000,
              },
            },
          }),
        };
      }
      return { ok: true, status: 200, text: JSON.stringify({ quotes: { quote: [] } }) };
    });
    const tradierSocketSpy = vi.fn(() => {
      throw new Error('Tradier WS socket must stay in standby when MASSIVE_KEY_2 is active');
    });

    const runtime = new MarketRuntime({
      massiveEnv: { MASSIVE_KEY_2: SYNTH_KEY_2, MASSIVE_API_KEY: SYNTH_API_KEY, MASSIVE_KEY_1: SYNTH_KEY_1 },
      nowMsFn: () => rthMs,
      enableWs: true,
      createWsClientFn: wsHarness.createWsClientFn,
      fetchFn: () => Promise.resolve(jsonOk({ status: 'OK', tickers: [] })),
      fmpConfig: DISABLED_FMP,
      tradierConfig: resolveTradierConfig({ TRADIER_LIVE_TOKEN: SYNTH_TRADIER_TOKEN }, 'tests/.env-not-present'),
      tradierHttpFn: tradierHttpSpy,
      tradierCreateSocketFn: tradierSocketSpy,
    });

    try {
      await runtime.startWs();
      expect(wsHarness.createdOptions).toHaveLength(1);
      expect(wsHarness.createdOptions[0]?.cluster).toBe('stocks');
      expect(wsHarness.createdOptions[0]?.apiKey).toBe(SYNTH_KEY_2);
      expect(wsHarness.getConnectCount()).toBe(1);
      expect(wsHarness.getCloseCount()).toBe(0);
      expect(tradierSocketSpy).not.toHaveBeenCalled();

      // Suscripción inicial acotada al núcleo (cero wildcards Q.* o AM.*)
      expect(wsHarness.subscribedChannels).not.toContain('Q.*');
      expect(wsHarness.subscribedChannels).not.toContain('AM.*');
      for (const coreSym of MASSIVE_WS_CORE_SYMBOLS) {
        if (!coreSym.startsWith('I:')) {
          expect(wsHarness.subscribedChannels).toContain(`T.${coreSym}`);
        }
      }

      // Leases dinámicos en caliente sin cerrar ni reconectar el socket
      expect(runtime.acquireMassiveStockSymbol('PLTR', 'client-a')).toBe(true);
      expect(runtime.acquireMassiveStockSymbol('PLTR', 'client-b')).toBe(true);
      expect(wsHarness.subscribedChannels).toContain('T.PLTR');
      expect(wsHarness.subscribedChannels).toContain('Q.PLTR');
      expect(wsHarness.getConnectCount()).toBe(1);
      expect(wsHarness.getCloseCount()).toBe(0);

      runtime.releaseMassiveStockSymbol('PLTR', 'client-a');
      expect(wsHarness.unsubscribedChannels).toEqual([]);
      runtime.releaseMassiveStockSymbol('PLTR', 'client-b');
      expect(wsHarness.unsubscribedChannels).toContain('T.PLTR');
      expect(wsHarness.getCloseCount()).toBe(0);

      // Tradier REST para cotizaciones/OPRA sigue operativo mientras Tradier WS está en standby
      const tradierRest = await runtime.fetchTradierQuotesSafe(['GGAL']);
      expect(tradierRest?.quotes[0]?.last).toBe(62.2);

      // Salud de feeds reporta MASSIVE_WS_STOCKS activo y TRADIER_LIVE_WS en STANDBY_MASSIVE_PRIMARY con degradedCount=0
      const monitor = new FeedsHealthMonitor({
        nowMsFn: () => rthMs,
        getMassiveWs: () => ({
          ...runtime.getMassiveWsFeedHealth(),
          telemetry: {
            ...emptyFeedTelemetrySnapshot(),
            messagesPerMinute: 120,
            lastTickAtMs: rthMs - 500,
          },
          lastWsMessageAgeMs: 500,
        }),
        getMassiveRest: () => ({ ...runtime.getMassiveRestFeedHealth() }),
        getTradier: () => runtime.getTradierFeedHealth(),
        getOrats: () => ({
          configured: false,
          connected: false,
          lastFetchAtUtcSec: null,
          lastStatus: null,
          planTier: null,
          quotaRemaining: null,
          quotaLimit: null,
          quotaResetAtUtcSec: null,
          circuitBreaker: { state: 'CLOSED', consecutiveFailures: 0, openedAtMs: null },
          telemetry: emptyFeedTelemetrySnapshot(),
        }),
        getPrimary: () => ({
          configured: false,
          authenticated: false,
          wsConnected: false,
          tokenValidUntilUtcSec: null,
          tokenRenewCount: 0,
          wsEnvironment: 'PRIMARY_ECO_XOMS_WS',
          dlrSubscribedCount: 0,
          liveDlrCount: 0,
          liveDlrLastUpdateUtcSec: null,
          lastError: null,
          telemetry: emptyFeedTelemetrySnapshot(),
        }),
        getBmb: () => ({
          configured: false,
          healthStatus: 'DISABLED_NO_PASSWORD',
          connected: false,
          lastUpdateUtcSec: null,
          orderBookCount: 0,
          caucionCount: 0,
          optionCount: 0,
          lastError: null,
          signalRMode: false,
          telemetry: emptyFeedTelemetrySnapshot(),
        }),
        getIol: () => ({
          configured: false,
          connected: false,
          authMethod: null,
          passwordAuthCount: 0,
          refreshAuthCount: 0,
          tokenExpiresAtUtcSec: null,
          lastAuthAtUtcSec: null,
          quoteCount: 0,
          lastError: null,
          telemetry: emptyFeedTelemetrySnapshot(),
        }),
        reconnectMassiveWs: () => runtime.reconnectMassiveStocksWs(),
        resyncMassiveRest: () => Promise.resolve('ok'),
        reconnectTradier: () => Promise.resolve('ok'),
        resyncOrats: () => Promise.resolve('ok'),
        reconnectPrimary: () => Promise.resolve('ok'),
        reconnectBmb: () => Promise.resolve('ok'),
        reconnectIol: () => Promise.resolve('ok'),
        secrets: [],
      });
      const snap = monitor.getSnapshot();
      const massiveProvider = snap.providers.find((p) => p.id === 'MASSIVE_WS_STOCKS');
      const tradierProvider = snap.providers.find((p) => p.id === 'TRADIER_LIVE_WS');
      expect(massiveProvider?.role).toBe('Spot NBBO / Trades US');
      expect(massiveProvider?.reconnectable).toBe(true);
      expect(massiveProvider?.state).toBe('CONNECTED');
      expect(tradierProvider?.state).toBe('STANDBY_MASSIVE_PRIMARY');
      expect(tradierProvider?.connected).toBeNull();
      expect(snap.summary.standbyCount).toBe(1);
      expect(snap.summary.degradedCount).toBe(0);
    } finally {
      runtime.stopWs();
    }
  });

  it('evita que FMP sobrescriba un tick MASSIVE_WS más fresco, emite quote/trade/bar_update y alimenta InstitutionalAvwapRuntime', async () => {
    let nowMs = Date.UTC(2026, 0, 14, 15, 0, 0); // 10:00 EST -> RTH
    const nowSec = Math.floor(nowMs / 1_000);
    const wsHarness = createFakeWsFactory();
    const broadcasts: RuntimeWsBroadcast[] = [];

    const rev = 1;
    const catalystProvider = new InstitutionalCatalystProvider({
      oratsApiKeys: ['synth-orats'],
      oratsFetchFn: () => Promise.reject(new Error('OFFLINE')),
      fmpFetchFn: () => Promise.reject(new Error('OFFLINE')),
      stocksMassiveFetchFn: () => Promise.resolve({ ok: false, status: 500, text: '', headers: {} }),
      optionsMassiveFetchFn: () => Promise.resolve({ ok: false, status: 500, text: '', headers: {} }),
      nowMsFn: () => nowMs,
    });
    const avwapRuntime = new InstitutionalAvwapRuntime({
      historicalService: {
        load: () => Promise.resolve({} as UsHistoricalResult),
        adjustmentRevision: () => rev,
      },
      catalystProvider,
      nowMsFn: () => nowMs,
      projectionThrottleMs: 0,
    });
    const bars1d = buildDailyBars(Date.UTC(2026, 0, 2, 14, 30, 0) / 1_000, 10, 180);
    await avwapRuntime.hydrateSymbol('AAPL', { bars1d });
    const initialAnchor = avwapRuntime.getSymbolDiagnostics('AAPL').committedAnchors[0];
    expect(initialAnchor).toBeDefined();

    const runtime = new MarketRuntime({
      massiveEnv: { MASSIVE_KEY_2: SYNTH_KEY_2, MASSIVE_API_KEY: SYNTH_API_KEY },
      nowMsFn: () => nowMs,
      enableWs: true,
      createWsClientFn: wsHarness.createWsClientFn,
      fmpConfig: loadFmpConfigFromEnv({ FMP_API_KEY: 'synth-fmp-key' }),
      tradierConfig: DISABLED_TRADIER,
      institutionalAvwapRuntime: avwapRuntime,
      fetchFn: async (url) => {
        await Promise.resolve();
        if (url.includes('/stable/batch-quote')) {
          return jsonOk([
            {
              symbol: 'AAPL',
              price: 184.9,
              previousClose: 182.0,
              changePercentage: 1.59,
              volume: 10_000_000,
              dayLow: 181.8,
              dayHigh: 185.1,
              exchange: 'NASDAQ',
              timestamp: nowSec - 5,
            },
          ]);
        }
        return jsonOk({ status: 'OK', tickers: [] });
      },
    });
    runtime.addWsListener((ev) => broadcasts.push(ev));

    try {
      await runtime.startWs();
      await runtime.resyncFmpEnterpriseBatch();

      // Emitir Trade `T` fresco en Massive WS -> NO debe ser pisado por FMP (más viejo)
      wsHarness.emitEvents([
        {
          ev: 'T',
          sym: 'AAPL',
          price: 185.4,
          size: 500,
          timeSec: nowSec + 10,
          eventTimeMs: (nowSec + 10) * 1_000,
          sequence: 1,
        },
        // Quote `Q` válido poco después (<2s): conserva bid/ask y emite bus `quote`, sin pisar price `185.4`
        {
          ev: 'Q',
          sym: 'AAPL',
          bidPrice: 185.38,
          askPrice: 185.44,
          bidSize: 200,
          askSize: 300,
          timeSec: nowSec + 11,
          eventTimeMs: (nowSec + 11) * 1_000,
          sequence: 2,
        },
        // Quote `Q` inválido/cruzado debe descartarse sin emitir evento ni mutar precio
        {
          ev: 'Q',
          sym: 'AAPL',
          bidPrice: 185.5,
          askPrice: 185.4,
          bidSize: 100,
          askSize: 100,
          timeSec: nowSec + 12,
          eventTimeMs: (nowSec + 12) * 1_000,
          sequence: 3,
        },
        {
          ev: 'AM',
          sym: 'AAPL',
          bar: { time: nowSec, open: 184.8, high: 185.5, low: 184.7, close: 185.4, volume: 25_000 },
          startMs: nowSec * 1_000,
          endMs: (nowSec + 60) * 1_000,
          accumulatedVolume: 10_025_000,
        },
      ]);

      const quote = runtime.getLiveUsQuotes().find((q) => q.symbol === 'AAPL');
      expect(quote?.source).toBe('MASSIVE_WS');
      expect(quote?.price).toBeCloseTo(185.4, 9);
      expect(quote?.previousClose).toBeCloseTo(182.0, 9);
      expect(quote?.exchange).toBe('NASDAQ');
      expect(quote?.bid).toBeCloseTo(185.38, 9);
      expect(quote?.ask).toBeCloseTo(185.44, 9);
      expect(runtime.getUsLiveSourceMode()).toBe('MASSIVE_WS');

      expect(broadcasts.some((b) => b.type === 'trade' && b.cluster === 'stocks' && b.symbol === 'AAPL')).toBe(true);
      expect(
        broadcasts.some(
          (b) =>
            b.type === 'quote' &&
            b.cluster === 'stocks' &&
            b.symbol === 'AAPL' &&
            b.bid === 185.38 &&
            b.ask === 185.44 &&
            b.mid !== null &&
            Math.abs(b.mid - 185.41) < 1e-9,
        ),
      ).toBe(true);
      expect(
        broadcasts.filter((b) => b.type === 'quote' && b.cluster === 'stocks' && b.symbol === 'AAPL'),
      ).toHaveLength(1);
      expect(broadcasts.some((b) => b.type === 'bar_update' && b.cluster === 'stocks' && b.symbol === 'AAPL')).toBe(true);

      // AVWAP live continuity alimentada por MASSIVE_WS y paridad 1e-9 vs ingestTradierTick
      const avwapDiag = avwapRuntime.getSymbolDiagnostics('AAPL');
      expect(avwapDiag.liveAccumulator?.source).toBe('MASSIVE_WS');
      expect(avwapDiag.liveAccumulator?.tickCount).toBe(1);
      expect(avwapDiag.liveAccumulator?.welford.cumWeight).toBeCloseTo(500, 9);
      expect(avwapDiag.projectionEmitCount).toBeGreaterThanOrEqual(1);
      const projAnchor = avwapDiag.latestProjections[initialAnchor?.anchorId ?? ''];
      expect(projAnchor).toBeDefined();

      // Espejo AVWAP O(1) con ingestTradierTick idéntico (tolerancia 1e-9)
      const tradierRefRuntime = new InstitutionalAvwapRuntime({
        historicalService: {
          load: () => Promise.resolve({} as UsHistoricalResult),
          adjustmentRevision: () => rev,
        },
        catalystProvider,
        nowMsFn: () => nowMs,
        projectionThrottleMs: 0,
      });
      await tradierRefRuntime.hydrateSymbol('AAPL', { bars1d });
      tradierRefRuntime.ingestTradierTick({
        symbol: 'AAPL',
        event: 'trade',
        price: 185.4,
        size: 500,
        bid: 185.38,
        bidSize: 100,
        ask: 185.44,
        askSize: 100,
        open: 184.8,
        high: 185.5,
        low: 184.7,
        cumulativeVolume: 1_000_000,
        previousClose: 182.0,
        asOfUtcSec: nowSec + 10,
        provider: 'TRADIER',
      });
      const tradierDiag = tradierRefRuntime.getSymbolDiagnostics('AAPL');
      expect(avwapDiag.liveAccumulator?.welford.cumWeight).toBeCloseTo(
        tradierDiag.liveAccumulator?.welford.cumWeight ?? -1,
        9,
      );
      const massiveProj = avwapDiag.latestProjections[initialAnchor?.anchorId ?? ''];
      const tradierProj = tradierDiag.latestProjections[initialAnchor?.anchorId ?? ''];
      expect(massiveProj?.avwap).toBeCloseTo(tradierProj?.avwap ?? -1, 9);
      expect(massiveProj?.cumWeight).toBeCloseTo(tradierProj?.cumWeight ?? -1, 9);

      const firstCommittedBefore = initialAnchor?.committedState;
      expect(firstCommittedBefore).toBeDefined();

      // Siguiente minuto confirma rollover en AVWAP igual a O(1) Tradier
      nowMs += 65_000;
      wsHarness.emitEvents([
        {
          ev: 'T',
          sym: 'AAPL',
          price: 186.0,
          size: 300,
          timeSec: nowSec + 70,
          eventTimeMs: (nowSec + 70) * 1_000,
          sequence: 3,
        },
      ]);
      const avwapAfterRoll = avwapRuntime.getSymbolDiagnostics('AAPL');
      expect(avwapAfterRoll.minuteRolloverCommits).toBe(1);
      const rolledAnchor = avwapAfterRoll.committedAnchors[0]?.committedState;
      expect(rolledAnchor?.cumWeight).toBeCloseTo((firstCommittedBefore?.cumWeight ?? 0) + 500, 9);
      expect(Number.isFinite(getWelfordOutput(rolledAnchor as NonNullable<typeof rolledAnchor>).vwap)).toBe(true);

      // En After-Hours sin EARNINGS_BLOWOUT activo, un trade `MASSIVE_WS` se ignora en AVWAP
      const ahSec = Math.floor(Date.UTC(2026, 0, 14, 22, 30, 0) / 1_000); // 17:30 EST -> AFTER_HOURS
      expect(
        avwapRuntime.ingestLiveTradeTick({
          symbol: 'AAPL',
          price: 187.0,
          size: 100,
          asOfUtcSec: ahSec,
          source: 'MASSIVE_WS',
        }),
      ).toBe(false);

      // Con ancla EARNINGS_BLOWOUT + shadow ETH habilitado, ingesta `MASSIVE_WS` en AFTER_HOURS igual que Tradier
      const ethNowMs = Date.UTC(2026, 10, 24, 22, 30, 0); // 17:30 EST -> AFTER_HOURS
      const ethAhSec = Math.floor(ethNowMs / 1_000);
      const ethProvider = new InstitutionalCatalystProvider({
        oratsApiKeys: ['synth-orats'],
        oratsFetchFn: (url) => {
          const u = new URL(url);
          if (u.pathname.endsWith('/hist/earnings')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ data: [{ ticker: 'MELI', earnDate: '2026-11-04', anncTod: '1630' }] }),
              text: () => Promise.resolve(''),
              headers: {},
            });
          }
          if (u.pathname.endsWith('/hist/summaries')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ data: [{ ticker: 'MELI', tradeDate: '2026-11-04', impliedEarningsMove: 0.0683, iv30d: 0.47 }] }),
              text: () => Promise.resolve(''),
              headers: {},
            });
          }
          if (u.pathname.endsWith('/live/summaries')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ data: [{ ticker: 'MELI', tradeDate: '2026-11-24', impliedEarningsMove: 0.0, iv30d: 0.42 }] }),
              text: () => Promise.resolve(''),
              headers: {},
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: [] }),
            text: () => Promise.resolve(''),
            headers: {},
          });
        },
        fmpFetchFn: () =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve([]),
            text: () => Promise.resolve('[]'),
            headers: {},
          }),
        stocksMassiveFetchFn: () => Promise.resolve({ ok: false, status: 500, text: '', headers: {} }),
        optionsMassiveFetchFn: () => Promise.resolve({ ok: false, status: 500, text: '', headers: {} }),
        nowMsFn: () => ethNowMs,
      });
      const ethAvwapRuntime = new InstitutionalAvwapRuntime({
        historicalService: null,
        catalystProvider: ethProvider,
        nowMsFn: () => ethNowMs,
        projectionThrottleMs: 0,
        enableEthEarningsShadow: true,
      });
      const meliBars: Bar[] = [
        { time: Date.UTC(2026, 0, 2, 14, 30, 0) / 1000, open: 1700, high: 1720, low: 1690, close: 1710, volume: 300_000 },
        { time: Date.UTC(2026, 10, 4, 14, 30, 0) / 1000, open: 1735, high: 1750, low: 1720, close: 1739.88, volume: 400_000 },
        { time: Date.UTC(2026, 10, 5, 14, 30, 0) / 1000, open: 1550, high: 1560, low: 1510, close: 1530.28, volume: 900_000 },
        { time: Date.UTC(2026, 10, 24, 14, 30, 0) / 1000, open: 1495, high: 1510, low: 1480, close: 1500.0, volume: 450_000 },
      ];
      const ethDiag = await ethAvwapRuntime.hydrateSymbol('MELI', { bars1d: meliBars, forceRefresh: true });
      expect(ethDiag.committedAnchors.some((a) => a.family === 'EARNINGS_BLOWOUT')).toBe(true);
      expect(
        ethAvwapRuntime.ingestLiveTradeTick({
          symbol: 'MELI',
          price: 1512.5,
          size: 100,
          asOfUtcSec: ethAhSec + 10,
          source: 'MASSIVE_WS',
        }),
      ).toBe(true);
      expect(ethAvwapRuntime.getSymbolDiagnostics('MELI').liveAccumulator?.source).toBe('MASSIVE_WS');
    } finally {
      runtime.stopWs();
    }
  });

  it('separa PRE_MARKET y AFTER_HOURS de regularClose y evita que day.c congelado del batch REST pise ticks vivos extendidos', async () => {
    let nowMs = Date.UTC(2026, 6, 15, 22, 30, 0); // 18:30 EDT -> AFTER_HOURS
    const ahSec = Math.floor(nowMs / 1_000);
    const wsHarness = createFakeWsFactory();

    const stream = new MassiveStocksStream({
      apiKey: SYNTH_KEY_2,
      symbols: ['AAPL'],
      coreSymbols: ['AAPL'],
      createWsClientFn: wsHarness.createWsClientFn,
      nowMsFn: () => nowMs,
      fetchFn: () =>
        Promise.resolve(
          jsonOk({
            status: 'OK',
            tickers: [
              {
                ticker: 'AAPL',
                day: { c: 349.21, v: 40_000_000, l: 346.47, h: 355.28, vw: 350.0, t: ahSec - 9_000 },
                prevDay: { c: 352.45, t: ahSec - 95_000 },
                min: { c: 349.21, t: ahSec - 9_000 },
                lastTrade: { p: 349.21, t: (ahSec - 9_000) * 1_000 },
              },
            ],
          }),
        ),
    });

    await stream.start();
    await vi.waitFor(() => {
      expect(stream.getQuote('AAPL')).not.toBeNull();
    });

    // Tick vivo WS en After-Hours
    wsHarness.emitEvents([
      {
        ev: 'T',
        sym: 'AAPL',
        price: 355.4,
        size: 120,
        timeSec: ahSec + 30,
        eventTimeMs: (ahSec + 30) * 1_000,
        sequence: 1,
      },
    ]);

    const extQuote = stream.getQuote('AAPL');
    expect(extQuote?.source).toBe('MASSIVE_WS');
    expect(extQuote?.sessionPhase).toBe('AFTER_HOURS');
    expect(extQuote?.price).toBeCloseTo(355.4, 9);
    expect(extQuote?.extendedPrice).toBeCloseTo(355.4, 9);
    expect(extQuote?.regularClose).toBeCloseTo(349.21, 9);
    expect(extQuote?.extendedChangePct).toBeCloseTo(((355.4 - 349.21) / 349.21) * 100, 9);

    // Expirar ventana >15s y ejecutar nuevo REST batch congelado: NO pisa tick vivo After-Hours
    nowMs += 20_000;
    stream.stop();
    await stream.start();
    await vi.waitFor(() => {
      expect(stream.getDiagnostics().lastBatchAtMs).toBe(nowMs);
    });

    const afterFrozenBatch = stream.getQuote('AAPL');
    expect(afterFrozenBatch?.source).toBe('MASSIVE_WS');
    expect(afterFrozenBatch?.price).toBeCloseTo(355.4, 9);
    expect(afterFrozenBatch?.extendedPrice).toBeCloseTo(355.4, 9);
    expect(afterFrozenBatch?.regularClose).toBeCloseTo(349.21, 9);
    stream.stop();

    // Pre-Market EDT (08:30 EDT): referencia es previousClose y conserva extendedPrice sin ser pisada por day.c
    const preMs = Date.UTC(2026, 6, 15, 12, 30, 0);
    const preSec = Math.floor(preMs / 1_000);
    const preWs = createFakeWsFactory();
    const preStream = new MassiveStocksStream({
      apiKey: SYNTH_KEY_2,
      symbols: ['NVDA'],
      coreSymbols: ['NVDA'],
      createWsClientFn: preWs.createWsClientFn,
      nowMsFn: () => preMs,
      fetchFn: () =>
        Promise.resolve(
          jsonOk({
            status: 'OK',
            tickers: [
              {
                ticker: 'NVDA',
                day: { c: 120.0, v: 0, l: 0, h: 0, vw: 0, t: preSec - 50_000 },
                prevDay: { c: 120.0, t: preSec - 50_000 },
              },
            ],
          }),
        ),
    });
    await preStream.start();
    await vi.waitFor(() => {
      expect(preStream.getQuote('NVDA')).not.toBeNull();
    });
    preWs.emitEvents([
      {
        ev: 'T',
        sym: 'NVDA',
        price: 123.6,
        size: 80,
        timeSec: preSec + 10,
        eventTimeMs: (preSec + 10) * 1_000,
        sequence: 1,
      },
    ]);
    const preQuote = preStream.getQuote('NVDA');
    expect(preQuote?.sessionPhase).toBe('PRE_MARKET');
    expect(preQuote?.extendedPrice).toBeCloseTo(123.6, 9);
    expect(preQuote?.regularClose).toBeCloseTo(120.0, 9);
    expect(preQuote?.extendedChangePct).toBeCloseTo(((123.6 - 120.0) / 120.0) * 100, 9);
    preStream.stop();
  });

  it('conservar espejo: con MASSIVE_STOCKS_WS_ENABLED=false arranca Tradier WS y mantiene MASSIVE_API_KEY aislada en /options', async () => {
    const rthMs = Date.UTC(2026, 0, 14, 15, 30, 0);
    const wsHarness = createFakeWsFactory();
    const tradierSocketSend: string[] = [];
    const runtime = new MarketRuntime({
      massiveEnv: {
        MASSIVE_KEY_2: SYNTH_KEY_2,
        MASSIVE_API_KEY: SYNTH_API_KEY,
        MASSIVE_STOCKS_WS_ENABLED: 'false',
      },
      nowMsFn: () => rthMs,
      enableWs: true,
      createWsClientFn: wsHarness.createWsClientFn,
      fmpConfig: DISABLED_FMP,
      tradierConfig: resolveTradierConfig({ TRADIER_LIVE_TOKEN: SYNTH_TRADIER_TOKEN }, 'tests/.env-not-present'),
      tradierHttpFn: async () => {
        await Promise.resolve();
        return {
          ok: true,
          status: 200,
          text: JSON.stringify({ stream: { sessionid: 'standby-tradier', url: TRADIER_WS_BASE } }),
        };
      },
      tradierCreateSocketFn: () => ({
        send: (data: string) => tradierSocketSend.push(data),
        close: () => undefined,
        onOpen: null,
        onMessage: null,
        onClose: null,
        onError: null,
      }),
      fetchFn: () => Promise.resolve(jsonOk({ status: 'OK', results: [] })),
    });

    try {
      await runtime.startWs();
      await new Promise<void>((r) => setTimeout(r, 15));
      expect(wsHarness.createdOptions.some((c) => c.cluster === 'stocks')).toBe(false);
      expect(runtime.getMassiveKeyRouterStatus().wsStocks.policyState).toBe('STANDBY_TRADIER_FMP_PRIMARY');
      expect(runtime.getMassiveKeyRouterStatus().wsOptions.envName).toBe('MASSIVE_API_KEY');
      expect(() => runtime.reconnectMassiveStocksWs()).toThrow(/MASSIVE_WS_STOCKS_STANDBY_TRADIER_FMP_PRIMARY/);
    } finally {
      runtime.stopWs();
    }
  });
});
