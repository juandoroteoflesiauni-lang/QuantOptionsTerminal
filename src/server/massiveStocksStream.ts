/**
 * Full-universe US live quote orchestrator.
 *
 * One authenticated Massive `/stocks` socket supplies trade/minute updates while
 * an independent REST batch refreshes daily baselines and extended-hours trades.
 * The existing MassiveWsClient owns authentication, normalization, redaction,
 * bounded queues and reconnect backoff; this module owns quote state and cadence.
 */

import {
  getMarketParts,
  getUsEquitySessionPhase,
  isExtendedHoursPhase,
  type UsEquitySessionPhase,
} from '../core/sessions.js';
import {
  computeUsExtendedChangePct,
  computeUsQuoteMid,
  computeUsRegularChangePct,
  isValidUtcSeconds,
} from '../core/usQuotePrecedence.js';
import type { FetchFn } from '../data/types.js';
import type {
  MassiveWsClientOptions,
  WsClientError,
  WsClientSnapshot,
  WsConnectionState,
  WsNormalizedEvent,
} from '../data/wsTypes.js';
import {
  RollingFeedTelemetry,
  type FeedTelemetrySnapshot,
} from './feedsHealthMonitor.js';
import { buildMassiveWsChannels } from './wsCoalescerAndStability.js';

export const MASSIVE_RTH_BATCH_INTERVAL_MS = 2_500;
export const MASSIVE_EXTENDED_BATCH_INTERVAL_MS = 5_000;
export const MASSIVE_CLOSED_BATCH_INTERVAL_MS = 30_000;
/** Pieza 35: los batches REST se particionan para rotar el pool y no exceder límites de URL. */
export const MASSIVE_SNAPSHOT_CHUNK_SIZE = 80;

export type UsLiveSession = 'RTH' | 'EXTENDED' | 'CLOSED';

/**
 * Modo de operación del socket `/stocks` de Massive (Pieza WS-MASSIVE-STOCKS-1):
 * - Respeta override explícito `MASSIVE_STOCKS_WS_ENABLED=true|false`.
 * - Sin override, activa `'MASSIVE_STOCKS_ENABLED'` cuando existe clave dedicada de
 *   `/stocks` WS (`MASSIVE_WS_STOCKS_KEY`, `MASSIVE_KEY_2` o `MASSIVE_KEY_3`).
 * - Cae a `'STANDBY_TRADIER_FMP_PRIMARY'` si falta clave dedicada o se forzó `false`.
 */
export type MassiveStocksMode = 'MASSIVE_STOCKS_ENABLED' | 'STANDBY_TRADIER_FMP_PRIMARY';

const MASSIVE_WS_STOCKS_DEDICATED_KEY_ENVS = [
  'MASSIVE_WS_STOCKS_KEY',
  'MASSIVE_KEY_2',
  'MASSIVE_KEY_3',
] as const;

export function resolveMassiveStocksMode(env: NodeJS.ProcessEnv = process.env): MassiveStocksMode {
  const overrideRaw = (env['MASSIVE_STOCKS_WS_ENABLED'] ?? '').trim().toLowerCase();
  if (overrideRaw === 'false') return 'STANDBY_TRADIER_FMP_PRIMARY';
  if (overrideRaw === 'true') return 'MASSIVE_STOCKS_ENABLED';
  for (const name of MASSIVE_WS_STOCKS_DEDICATED_KEY_ENVS) {
    if ((env[name] ?? '').trim() !== '') return 'MASSIVE_STOCKS_ENABLED';
  }
  return 'STANDBY_TRADIER_FMP_PRIMARY';
}

export interface MarketTickQuote {
  readonly market: 'AR' | 'US';
  readonly symbol: string;
  readonly kind: 'stock' | 'index' | 'bond' | 'note' | 'corp';
  readonly currency: 'ARS' | 'USD' | null;
  readonly price: number;
  readonly previousClose: number | null;
  readonly changePct: number | null;
  readonly dayLow: number | null;
  readonly dayHigh: number | null;
  readonly volume: number | null;
  readonly turnover: number | null;
  readonly asOfUtcSec: number | null;
  readonly source: string;
  /** Pieza 41: exchange US real (FMP batch). `null` cuando el proveedor no lo entrega. */
  readonly exchange?: string | null;
  /** Pieza 41: liquidación BYMA cuando el emisor la conoce (`24hs` | `CI`). */
  readonly settlement?: string | null;
  /** Pieza 42: sesión US + precio/variación extendida explícita sin sobrescribir cierre RTH. */
  readonly regularClose?: number | null;
  readonly extendedPrice?: number | null;
  readonly extendedChangePct?: number | null;
  readonly sessionPhase?: UsEquitySessionPhase;
  /** Pieza WS-MASSIVE-STOCKS-1: puntas NBBO vivas para eventos `Q` sin pisar trades `T`. */
  readonly bid?: number | null;
  readonly ask?: number | null;
}

export interface MassiveStreamWsClient {
  connect(): Promise<void>;
  subscribe(channels: string | readonly string[]): void;
  unsubscribe(channels: string | readonly string[]): void;
  close(code?: number, reason?: string): void;
  getSnapshot(): WsClientSnapshot;
}

export interface MassiveStocksStreamDeps {
  readonly apiKey: string;
  readonly symbols: readonly string[];
  readonly fetchFn: FetchFn;
  readonly createWsClientFn: (options: MassiveWsClientOptions) => MassiveStreamWsClient;
  readonly nowMsFn?: () => number;
  readonly baseUrl?: string;
  readonly onEvents?: (events: readonly WsNormalizedEvent[]) => void;
  readonly onStateChange?: (state: WsConnectionState) => void;
  readonly onError?: (message: string) => void;
  /**
   * Pieza 32: clave REST para los batches de snapshot (round-robin del pool).
   * Inyección explícita; si no se provee, los batches REST usan `apiKey`.
   */
  readonly restApiKeyFn?: () => string;
  /**
   * Pieza 40: núcleo líquido suscripto por WS. El universo completo sigue
   * alimentando los batches REST, pero el socket ya no usa wildcards.
   */
  readonly coreSymbols?: readonly string[];
  /** Pieza 40: inyectable para tests del cierre acotado en reconexión. */
  readonly sleepFn?: (ms: number) => Promise<void>;
}

interface MutableQuote {
  market: 'AR' | 'US';
  symbol: string;
  kind: 'stock' | 'index';
  currency: 'USD';
  price: number;
  previousClose: number | null;
  changePct: number | null;
  dayLow: number | null;
  dayHigh: number | null;
  volume: number | null;
  turnover: number | null;
  asOfUtcSec: number | null;
  source: string;
  regularClose: number | null;
  extendedPrice: number | null;
  extendedChangePct: number | null;
  sessionPhase?: UsEquitySessionPhase;
  bid: number | null;
  ask: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Number.NaN;
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : Number.NaN;
}

function nullable(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function providerTimeSec(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return Number.NaN;
  if (value >= 1e17) return Math.floor(value / 1e9);
  if (value >= 1e11) return Math.floor(value / 1e3);
  return Math.floor(value);
}

function changePct(price: number, previousClose: number | null): number | null {
  return previousClose !== null && previousClose > 0 && Number.isFinite(price)
    ? ((price - previousClose) / previousClose) * 100
    : null;
}

function withAuth(rawUrl: string, apiKey: string): string {
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase();
  url.searchParams.set(host === 'api.massive.com' || host.endsWith('.massive.com') ? 'apikey' : 'apiKey', apiKey);
  return url.toString();
}

export function getUsLiveSession(nowMs: number): UsLiveSession {
  const parts = getMarketParts(Math.floor(nowMs / 1_000), 'EQUITY');
  if (parts.weekday < 1 || parts.weekday > 5) return 'CLOSED';
  const minutes = parts.minutesOfDay;
  if (minutes >= 9 * 60 + 30 && minutes < 16 * 60) return 'RTH';
  if ((minutes >= 4 * 60 && minutes < 9 * 60 + 30) || (minutes >= 16 * 60 && minutes < 20 * 60)) {
    return 'EXTENDED';
  }
  return 'CLOSED';
}

export function getMassiveBatchIntervalMs(nowMs: number): number {
  const session = getUsLiveSession(nowMs);
  return session === 'RTH'
    ? MASSIVE_RTH_BATCH_INTERVAL_MS
    : session === 'EXTENDED'
      ? MASSIVE_EXTENDED_BATCH_INTERVAL_MS
      : MASSIVE_CLOSED_BATCH_INTERVAL_MS;
}

/**
 * Select a real snapshot price without hiding missing values. In RTH `day.c` is
 * authoritative for the REST baseline; in extended hours a genuinely timestamped
 * last trade wins. A trade newer than prevDay is also accepted when day.c is absent.
 */
export function extractSnapshotPrice(input: {
  readonly dayClose: number;
  readonly minuteClose: number;
  readonly lastTradePrice: number;
  readonly lastTradeTimeSec: number;
  readonly previousDayTimeSec: number;
  readonly session: UsLiveSession;
}): number {
  const validTrade = Number.isFinite(input.lastTradePrice) && input.lastTradePrice > 0;
  const tradeIsNewer =
    validTrade &&
    Number.isFinite(input.lastTradeTimeSec) &&
    (!Number.isFinite(input.previousDayTimeSec) || input.lastTradeTimeSec > input.previousDayTimeSec);
  if (input.session === 'EXTENDED' && tradeIsNewer) return input.lastTradePrice;
  if (input.session === 'RTH' && Number.isFinite(input.dayClose) && input.dayClose > 0) {
    return input.dayClose;
  }
  if (tradeIsNewer) return input.lastTradePrice;
  for (const candidate of [input.dayClose, input.minuteClose]) {
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return Number.NaN;
}

export class MassiveStocksStream {
  private readonly apiKey: string;
  private readonly restApiKeyFn: (() => string) | null;
  private readonly symbols: ReadonlySet<string>;
  private readonly stockSymbols: readonly string[];
  private readonly coreSymbols: ReadonlySet<string>;
  private readonly dynamicSymbols = new Set<string>();
  private readonly fetchFn: FetchFn;
  private readonly createWsClientFn: MassiveStocksStreamDeps['createWsClientFn'];
  private readonly nowMsFn: () => number;
  private readonly baseUrl: string;
  private readonly onEventsCb: MassiveStocksStreamDeps['onEvents'];
  private readonly telemetry = new RollingFeedTelemetry({
    latencyKind: 'PROVIDER_EVENT_AGE',
  });
  private readonly onStateChangeCb: MassiveStocksStreamDeps['onStateChange'];
  private readonly onErrorCb: MassiveStocksStreamDeps['onError'];
  private readonly quotes = new Map<string, MutableQuote>();
  private readonly wsTickAtMs = new Map<string, number>();
  private readonly wsTradeAtMs = new Map<string, number>();
  private readonly wsQuoteAtSec = new Map<string, number>();
  private readonly sleepFn: (ms: number) => Promise<void>;
  private client: MassiveStreamWsClient | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private polling = false;
  private lastWsMessageMs: number | null = null;
  private lastBatchAtMs: number | null = null;
  private lastError: string | null = null;

  public constructor(deps: MassiveStocksStreamDeps) {
    this.apiKey = deps.apiKey;
    this.restApiKeyFn = deps.restApiKeyFn ?? null;
    this.symbols = new Set(deps.symbols.map((symbol) => symbol.trim().toUpperCase()).filter((s) => s !== ''));
    this.stockSymbols = [...this.symbols].filter((symbol) => !symbol.startsWith('I:')).sort();
    const requestedCore = deps.coreSymbols ?? this.stockSymbols;
    const coreCandidates = new Set([...requestedCore.map((symbol) => symbol.trim().toUpperCase()), 'GGAL']);
    this.coreSymbols = new Set(
      [...coreCandidates].filter(
        (symbol) => symbol !== '' && (this.symbols.has(symbol) || symbol === 'GGAL'),
      ),
    );
    this.fetchFn = deps.fetchFn;
    this.createWsClientFn = deps.createWsClientFn;
    this.nowMsFn = deps.nowMsFn ?? (() => Date.now());
    this.baseUrl = (deps.baseUrl ?? 'https://api.massive.com').replace(/\/+$/, '');
    this.onEventsCb = deps.onEvents;
    this.onStateChangeCb = deps.onStateChange;
    this.onErrorCb = deps.onError;
    this.sleepFn =
      deps.sleepFn ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        }));
  }

  public start(): Promise<void> {
    if (this.started) return Promise.resolve();
    this.started = true;
    try {
      // Pieza 40: suscripción explícita del núcleo líquido. Se eliminan los
      // wildcards Q.*/AM.* porque traían el universo completo y anulaban el
      // ahorro del batching. Los símbolos dinámicos se agregan bajo demanda.
      const coreStocks = [...this.coreSymbols].filter((symbol) => !symbol.startsWith('I:')).sort();
      const channels = coreStocks.flatMap((symbol) => buildMassiveWsChannels(symbol));
      this.client = this.createWsClientFn({
        apiKey: this.apiKey,
        cluster: 'stocks',
        initialSubscriptions: [...new Set(channels)],
        autoReconnect: true,
        onEvents: (events) => {
          const configuredEvents = events.filter(
            (event) =>
              (event.ev === 'T' || event.ev === 'Q' || event.ev === 'A' || event.ev === 'AM') &&
              this.isWsSymbolAllowed(event.sym.toUpperCase()),
          );
          if (configuredEvents.length === 0) return;
          this.lastWsMessageMs = this.nowMsFn();
          for (const event of configuredEvents) {
            const providerAtMs =
              event.ev === 'T' || event.ev === 'Q'
                ? event.timeSec * 1_000
                : event.ev === 'A' || event.ev === 'AM'
                  ? event.endMs
                  : Number.NaN;
            this.telemetry.record({
              atMs: this.lastWsMessageMs,
              latencyMs:
                Number.isFinite(providerAtMs) && providerAtMs > 0
                  ? this.lastWsMessageMs - providerAtMs
                  : null,
              isValidTick: true,
            });
          }
          this.ingestWsEvents(configuredEvents);
          this.onEventsCb?.(configuredEvents);
        },
        onStateChange: (state) => {
          this.onStateChangeCb?.(state);
        },
        onError: (error: WsClientError) => {
          this.reportError(error.message);
        },
      });
    } catch (error: unknown) {
      this.reportError(error instanceof Error ? error.message : String(error));
    }
    void this.pollLoop();
    if (this.client !== null) {
      // REST fallback remains active even if authentication never completes.
      void this.client.connect().catch((error: unknown) => {
        this.reportError(error instanceof Error ? error.message : String(error));
      });
    }
    return Promise.resolve();
  }

  /** Pieza 40: suscripción dinámica bajo demanda (lease del cliente enfocado). */
  public subscribeSymbols(symbols: readonly string[]): void {
    const added: string[] = [];
    for (const raw of symbols) {
      const symbol = raw.trim().toUpperCase();
      if (
        symbol === '' ||
        symbol.startsWith('I:') ||
        !/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol) ||
        this.coreSymbols.has(symbol) ||
        this.dynamicSymbols.has(symbol)
      ) {
        continue;
      }
      this.dynamicSymbols.add(symbol);
      added.push(symbol);
    }
    if (added.length === 0 || this.client === null) return;
    this.client.subscribe(added.flatMap((symbol) => buildMassiveWsChannels(symbol)));
  }

  /** Pieza 40: libera un lease dinámico cuando ya no lo necesita ningún cliente. */
  public unsubscribeSymbols(symbols: readonly string[]): void {
    const removed: string[] = [];
    for (const raw of symbols) {
      const symbol = raw.trim().toUpperCase();
      if (!this.dynamicSymbols.has(symbol)) continue;
      this.dynamicSymbols.delete(symbol);
      removed.push(symbol);
    }
    if (removed.length === 0 || this.client === null) return;
    this.client.unsubscribe(removed.flatMap((symbol) => buildMassiveWsChannels(symbol)));
  }

  public getSubscribedSymbols(): readonly string[] {
    return [...new Set([...this.coreSymbols, ...this.dynamicSymbols])].sort();
  }

  public getDynamicSubscribedSymbols(): readonly string[] {
    return [...this.dynamicSymbols].sort();
  }

  public stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const current = this.client;
    this.client = null;
    current?.close(1000, 'stream_reconnect');
  }

  /** Pieza 40: cierre acotado para reconexión manual; nunca cuelga el caller. */
  public async stopAndWait(closeTimeoutMs = 4_000): Promise<void> {
    const current = this.client;
    this.stop();
    const attempts = Math.max(1, Math.ceil(closeTimeoutMs / 25));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (current === null || current.getSnapshot().state === 'closed') return;
      await this.sleepFn(25);
    }
  }

  public getQuotes(): readonly MarketTickQuote[] {
    return [...this.quotes.values()].map((quote) => ({ ...quote }));
  }

  public getQuote(symbol: string): MarketTickQuote | null {
    const quote = this.quotes.get(symbol.trim().toUpperCase());
    return quote === undefined ? null : { ...quote };
  }

  public getWsSnapshot(): WsClientSnapshot | null {
    return this.client?.getSnapshot() ?? null;
  }

  public getFeedTelemetrySnapshot(): FeedTelemetrySnapshot {
    return this.telemetry.snapshot(this.nowMsFn());
  }

  public getDiagnostics(): {
    readonly quoteCount: number;
    readonly lastWsMessageMs: number | null;
    readonly lastBatchAtMs: number | null;
    readonly lastError: string | null;
    readonly sourceMode: 'MASSIVE_WS' | 'MASSIVE_BATCH' | 'NO_DATA';
  } {
    const nowMs = this.nowMsFn();
    const wsFresh =
      this.lastWsMessageMs !== null &&
      nowMs >= this.lastWsMessageMs &&
      nowMs - this.lastWsMessageMs <= 15_000;
    const batchWindowMs = getMassiveBatchIntervalMs(nowMs) * 2 + 5_000;
    const batchFresh =
      this.lastBatchAtMs !== null &&
      nowMs >= this.lastBatchAtMs &&
      nowMs - this.lastBatchAtMs <= batchWindowMs &&
      this.quotes.size > 0;
    const sourceMode = wsFresh ? 'MASSIVE_WS' : batchFresh ? 'MASSIVE_BATCH' : 'NO_DATA';
    return {
      quoteCount: this.quotes.size,
      lastWsMessageMs: this.lastWsMessageMs,
      lastBatchAtMs: this.lastBatchAtMs,
      lastError: this.lastError,
      sourceMode,
    };
  }

  private isWsSymbolAllowed(symbol: string): boolean {
    return this.coreSymbols.has(symbol) || this.dynamicSymbols.has(symbol);
  }

  private reportError(message: string): void {
    this.lastError = message;
    this.onErrorCb?.(message);
  }

  private ingestWsEvents(events: readonly WsNormalizedEvent[]): void {
    const nowMs = this.nowMsFn();
    for (const event of events) {
      if (event.ev !== 'T' && event.ev !== 'Q' && event.ev !== 'A' && event.ev !== 'AM') continue;
      const symbol = event.sym.toUpperCase();
      if (!this.isWsSymbolAllowed(symbol)) continue;
      const existing = this.quotes.get(symbol);

      if (event.ev === 'Q') {
        const quoteMid = computeUsQuoteMid(event.bidPrice, event.askPrice);
        if (!Number.isFinite(quoteMid) || !isValidUtcSeconds(event.timeSec)) continue;
        const prevQuoteSec = this.wsQuoteAtSec.get(symbol) ?? 0;
        if (event.timeSec < prevQuoteSec) continue;
        this.wsQuoteAtSec.set(symbol, event.timeSec);
        this.wsTickAtMs.set(symbol, nowMs);

        const tradeAtMs = this.wsTradeAtMs.get(symbol);
        const hasRecentTrade =
          existing !== undefined &&
          existing.source === 'MASSIVE_WS' &&
          tradeAtMs !== undefined &&
          nowMs >= tradeAtMs &&
          nowMs - tradeAtMs < 2_000;
        const hasNewerStoredTick =
          existing !== undefined && existing.asOfUtcSec !== null && event.timeSec < existing.asOfUtcSec;

        if (existing !== undefined && (hasRecentTrade || hasNewerStoredTick)) {
          // Conserva puntas NBBO vivas sin sobrescribir el precio de último trade `T` reciente.
          this.quotes.set(symbol, {
            ...existing,
            bid: event.bidPrice,
            ask: event.askPrice,
          });
          continue;
        }

        const phase = getUsEquitySessionPhase(event.timeSec);
        const prevClose = existing?.previousClose ?? null;
        const regClose =
          phase === 'PRE_MARKET'
            ? (prevClose ??
              existing?.regularClose ??
              (existing !== undefined &&
              existing.extendedPrice === null &&
              (existing.sessionPhase === 'RTH' || existing.source === 'MASSIVE_BATCH')
                ? existing.price
                : null))
            : phase === 'RTH'
              ? (existing?.regularClose ?? prevClose)
              : (existing?.regularClose ??
                (existing !== undefined &&
                existing.extendedPrice === null &&
                (existing.sessionPhase === 'RTH' || existing.source === 'MASSIVE_BATCH')
                  ? existing.price
                  : null) ??
                prevClose);
        const isExt = isExtendedHoursPhase(phase);
        const extPctNum = isExt
          ? computeUsExtendedChangePct(quoteMid, regClose ?? Number.NaN, prevClose ?? Number.NaN, phase)
          : Number.NaN;
        const extendedChangePct = Number.isFinite(extPctNum) ? extPctNum : null;
        const regPctNum = computeUsRegularChangePct(quoteMid, prevClose ?? Number.NaN);
        const nextChangePct =
          phase === 'PRE_MARKET'
            ? extendedChangePct
            : phase === 'RTH'
              ? (Number.isFinite(regPctNum) ? regPctNum : null)
              : (existing?.changePct ?? (Number.isFinite(regPctNum) ? regPctNum : null));

        this.quotes.set(symbol, {
          market: 'US',
          symbol,
          kind: existing?.kind ?? 'stock',
          currency: 'USD',
          price: quoteMid,
          previousClose: prevClose,
          changePct: nextChangePct,
          dayLow: existing?.dayLow ?? null,
          dayHigh: existing?.dayHigh ?? null,
          volume: existing?.volume ?? null,
          turnover: existing?.turnover ?? null,
          asOfUtcSec: event.timeSec,
          source: 'MASSIVE_WS_QUOTE',
          regularClose: regClose,
          extendedPrice: isExt ? quoteMid : phase === 'CLOSED' ? (existing?.extendedPrice ?? null) : null,
          extendedChangePct: isExt ? extendedChangePct : phase === 'CLOSED' ? (existing?.extendedChangePct ?? null) : null,
          sessionPhase: phase,
          bid: event.bidPrice,
          ask: event.askPrice,
        });
        continue;
      }

      const price = event.ev === 'T' ? event.price : event.bar.close;
      const asOfUtcSec = event.ev === 'T' ? event.timeSec : Math.floor(event.endMs / 1_000);
      if (!Number.isFinite(price) || price <= 0 || !isValidUtcSeconds(asOfUtcSec)) continue;
      if (existing !== undefined && existing.asOfUtcSec !== null && asOfUtcSec < existing.asOfUtcSec) continue;

      const phase = getUsEquitySessionPhase(asOfUtcSec);
      const isExt = isExtendedHoursPhase(phase);
      const prevClose = existing?.previousClose ?? null;
      const regularClose =
        phase === 'PRE_MARKET'
          ? (prevClose ??
            existing?.regularClose ??
            (existing !== undefined &&
            existing.extendedPrice === null &&
            (existing.sessionPhase === 'RTH' || existing.source === 'MASSIVE_BATCH')
              ? existing.price
              : null))
          : phase === 'RTH'
            ? (existing?.regularClose ?? prevClose)
            : (existing?.regularClose ??
              (existing !== undefined &&
              existing.extendedPrice === null &&
              (existing.sessionPhase === 'RTH' || existing.source === 'MASSIVE_BATCH')
                ? existing.price
                : null) ??
              prevClose);

      // Volumen de sesión: solo datos reales. Un trade incrementa el acumulado
      // únicamente cuando existe una baseline previa (REST o `accumulatedVolume`);
      // si no existe, permanece `null` (nunca se infiere desde un único trade).
      // En agregados `A`/`AM`, `accumulatedVolume` del proveedor es autoritativo.
      const tradeSize =
        event.ev === 'T' && Number.isFinite(event.size) && event.size >= 0 ? event.size : null;
      let volume: number | null;
      if (event.ev === 'A' || event.ev === 'AM') {
        const accumulated = event.accumulatedVolume;
        volume =
          typeof accumulated === 'number' && Number.isFinite(accumulated) && accumulated >= 0
            ? accumulated
            : existing?.volume ?? null;
      } else if (tradeSize !== null) {
        volume =
          existing?.volume !== null && existing?.volume !== undefined
            ? existing.volume + tradeSize
            : null;
      } else {
        volume = existing?.volume ?? null;
      }

      // Turnover (monto monetario "operado"): notional real del trade acumulado
      // sobre la baseline existente; nunca se estima desde precio sin baseline.
      const turnover =
        tradeSize !== null && existing?.turnover !== null && existing?.turnover !== undefined
          ? existing.turnover + price * tradeSize
          : existing?.turnover ?? null;

      // Extremos del día: los trades solo expanden una observación previa; los
      // agregados `A`/`AM` aportan low/high reales de la vela (semilla honesta).
      const nextLow = event.ev === 'A' || event.ev === 'AM' ? event.bar.low : price;
      const nextHigh = event.ev === 'A' || event.ev === 'AM' ? event.bar.high : price;
      const prevLow = existing?.dayLow ?? null;
      const prevHigh = existing?.dayHigh ?? null;
      const nextLowFinite = Number.isFinite(nextLow) && nextLow > 0 ? nextLow : null;
      const nextHighFinite = Number.isFinite(nextHigh) && nextHigh > 0 ? nextHigh : null;
      const dayLow =
        prevLow !== null
          ? nextLowFinite !== null
            ? Math.min(prevLow, nextLowFinite)
            : prevLow
          : event.ev === 'A' || event.ev === 'AM'
            ? nextLowFinite
            : null;
      const dayHigh =
        prevHigh !== null
          ? nextHighFinite !== null
            ? Math.max(prevHigh, nextHighFinite)
            : prevHigh
          : event.ev === 'A' || event.ev === 'AM'
            ? nextHighFinite
            : null;

      const extPctNum = isExt
        ? computeUsExtendedChangePct(price, regularClose ?? Number.NaN, prevClose ?? Number.NaN, phase)
        : Number.NaN;
      const extendedChangePct = Number.isFinite(extPctNum) ? extPctNum : null;
      const regPctNum = computeUsRegularChangePct(price, prevClose ?? Number.NaN);
      const nextChangePct =
        phase === 'PRE_MARKET'
          ? extendedChangePct
          : phase === 'RTH'
            ? (Number.isFinite(regPctNum) ? regPctNum : null)
            : existing !== undefined && existing.extendedPrice === null && existing.changePct !== null
              ? existing.changePct
              : (Number.isFinite(regPctNum) ? regPctNum : null);

      const extendedPrice = isExt
        ? price
        : phase === 'CLOSED'
          ? (existing?.extendedPrice ?? null)
          : null;
      const closedExtPctNum =
        phase === 'CLOSED' && extendedPrice !== null
          ? computeUsExtendedChangePct(extendedPrice, regularClose ?? Number.NaN, prevClose ?? Number.NaN, 'CLOSED')
          : Number.NaN;
      const resolvedExtPct = isExt
        ? extendedChangePct
        : phase === 'CLOSED'
          ? (Number.isFinite(closedExtPctNum) ? closedExtPctNum : (existing?.extendedChangePct ?? null))
          : null;

      this.quotes.set(symbol, {
        market: 'US',
        symbol,
        kind: existing?.kind ?? 'stock',
        currency: 'USD',
        price,
        previousClose: prevClose,
        changePct: nextChangePct,
        dayLow,
        dayHigh,
        volume: volume !== null && Number.isFinite(volume) ? volume : null,
        turnover: turnover !== null && Number.isFinite(turnover) ? turnover : null,
        asOfUtcSec,
        source: 'MASSIVE_WS',
        regularClose,
        extendedPrice,
        extendedChangePct: resolvedExtPct,
        sessionPhase: phase,
        bid: existing?.bid ?? null,
        ask: existing?.ask ?? null,
      });
      this.wsTickAtMs.set(symbol, nowMs);
      this.wsTradeAtMs.set(symbol, nowMs);
    }
  }

  private isStarted(): boolean {
    return this.started;
  }

  private async pollLoop(): Promise<void> {
    if (!this.started || this.polling) return;
    this.polling = true;
    try {
      await this.pollBatch();
    } catch (error: unknown) {
      this.reportError(error instanceof Error ? error.message : String(error));
    } finally {
      this.polling = false;
      if (this.isStarted()) {
        this.timer = setTimeout(() => {
          void this.pollLoop();
        }, getMassiveBatchIntervalMs(this.nowMsFn()));
        this.timer.unref();
      }
    }
  }

  private async pollBatch(): Promise<void> {
    const stockRequested = this.stockSymbols.length > 0;
    const vixRequested = this.symbols.has('I:VIX');
    const [stockOk, vixOk] = await Promise.all([
      stockRequested ? this.fetchStockBatch() : Promise.resolve(false),
      vixRequested ? this.fetchVixBatch() : Promise.resolve(false),
    ]);
    if ((stockRequested && stockOk) || (vixRequested && vixOk)) {
      this.lastBatchAtMs = this.nowMsFn();
    }
  }

  private restBatchApiKey(): string {
    return this.restApiKeyFn !== null ? this.restApiKeyFn() : this.apiKey;
  }

  private async fetchStockBatch(): Promise<boolean> {
    const chunks: string[][] = [];
    for (let i = 0; i < this.stockSymbols.length; i += MASSIVE_SNAPSHOT_CHUNK_SIZE) {
      const chunk = this.stockSymbols.slice(i, i + MASSIVE_SNAPSHOT_CHUNK_SIZE);
      if (chunk.length > 0) {
        chunks.push(chunk);
      }
    }
    const chunkResults = await Promise.all(chunks.map((chunk) => this.fetchStockBatchChunk(chunk)));
    return chunkResults.some(Boolean);
  }

  private async fetchStockBatchChunk(chunk: readonly string[]): Promise<boolean> {
    const url = `${this.baseUrl}/v2/snapshot/locale/us/markets/stocks/tickers?tickers=${encodeURIComponent(chunk.join(','))}`;
    const response = await this.fetchFn(withAuth(url, this.restBatchApiKey()));
    if (!response.ok) {
      this.reportError(`Massive stock batch HTTP ${String(response.status)}`);
      return false;
    }
    const body: unknown = JSON.parse(response.text);
    if (!isRecord(body) || !Array.isArray(body['tickers'])) {
      this.reportError('Massive stock batch returned no tickers array');
      return false;
    }
    const session = getUsLiveSession(this.nowMsFn());
    const nowMs = this.nowMsFn();
    const currentEtDate = getMarketParts(Math.floor(nowMs / 1_000), 'EQUITY').dateKey;
    let updated = 0;
    for (const raw of body['tickers']) {
      if (!isRecord(raw) || typeof raw['ticker'] !== 'string') continue;
      const symbol = raw['ticker'].toUpperCase();
      if (!this.symbols.has(symbol)) continue;
      const day = isRecord(raw['day']) ? raw['day'] : {};
      const prevDay = isRecord(raw['prevDay']) ? raw['prevDay'] : {};
      const minute = isRecord(raw['min']) ? raw['min'] : {};
      const lastTrade = isRecord(raw['lastTrade']) ? raw['lastTrade'] : {};
      const lastTradeTimeSec = providerTimeSec(lastTrade['t']);
      const hasCurrentSessionTrade =
        Number.isFinite(lastTradeTimeSec) &&
        getMarketParts(lastTradeTimeSec, 'EQUITY').dateKey === currentEtDate;
      const price = extractSnapshotPrice({
        dayClose: positive(day['c']),
        minuteClose: positive(minute['c']),
        lastTradePrice: hasCurrentSessionTrade ? positive(lastTrade['p']) : Number.NaN,
        lastTradeTimeSec,
        previousDayTimeSec: providerTimeSec(prevDay['t']),
        session,
      });
      if (!Number.isFinite(price) || price <= 0) continue;
      const previousClose = nullable(positive(prevDay['c']));
      const dayTimeSec = providerTimeSec(day['t']);
      const minuteTimeSec = providerTimeSec(minute['t']);
      const observationTimeSec = hasCurrentSessionTrade
        ? lastTradeTimeSec
        : Number.isFinite(dayTimeSec)
          ? dayTimeSec
          : minuteTimeSec;
      const existing = this.quotes.get(symbol);
      const wsTickAt = this.wsTickAtMs.get(symbol);
      const wsFresh =
        (existing?.source === 'MASSIVE_WS' || existing?.source === 'MASSIVE_WS_QUOTE') &&
        wsTickAt !== undefined &&
        nowMs >= wsTickAt &&
        nowMs - wsTickAt < 10_000;
      const sameEtSession =
        existing !== undefined &&
        existing.asOfUtcSec !== null &&
        getMarketParts(existing.asOfUtcSec, 'EQUITY').dateKey === currentEtDate;
      const existingHasExtendedWs =
        existing !== undefined &&
        (existing.source === 'MASSIVE_WS' || existing.source === 'MASSIVE_WS_QUOTE') &&
        existing.sessionPhase !== undefined &&
        isExtendedHoursPhase(existing.sessionPhase) &&
        existing.extendedPrice !== null &&
        Number.isFinite(existing.extendedPrice) &&
        existing.extendedPrice > 0 &&
        sameEtSession;
      const restExtendedTradeNewer =
        hasCurrentSessionTrade &&
        isValidUtcSeconds(lastTradeTimeSec) &&
        isExtendedHoursPhase(getUsEquitySessionPhase(lastTradeTimeSec)) &&
        (existing?.asOfUtcSec === null || existing?.asOfUtcSec === undefined || lastTradeTimeSec > existing.asOfUtcSec);
      const preserveExtendedWsFromFrozenBatch =
        session !== 'RTH' && existingHasExtendedWs && !restExtendedTradeNewer;
      const keepWsState = wsFresh || preserveExtendedWsFromFrozenBatch;

      const restVolume = nullable(nonNegative(day['v']));
      const vwap = positive(day['vw']);
      const restTurnover = restVolume !== null && Number.isFinite(vwap) ? restVolume * vwap : null;
      const restLow = nullable(positive(day['l']));
      const restHigh = nullable(positive(day['h']));
      const restDayClose = nullable(positive(day['c']));
      const effectivePrice = keepWsState ? existing.price : price;
      const effectivePrevClose = previousClose ?? existing?.previousClose ?? null;
      // Volumen/turnover: el batch REST no puede pisar lo acumulado por WS en la
      // sesión. Con tick WS fresco manda el acumulado local (con baseline REST
      // solo si aún no existe); si no hay tick fresco, el mayor del día actual gana.
      const mergeCumulative = (wsValue: number | null, restValue: number | null): number | null => {
        if (keepWsState) return wsValue ?? restValue;
        if (wsValue !== null && restValue !== null) return sameEtSession ? Math.max(wsValue, restValue) : restValue;
        return restValue ?? wsValue;
      };
      const volume = mergeCumulative(existing?.volume ?? null, restVolume);
      const turnover = mergeCumulative(existing?.turnover ?? null, restTurnover);
      // Extremos del día: unión de observaciones reales (REST y WS) dentro de la
      // misma rueda ET; ante cambio de rueda manda el valor REST vigente y no se
      // arrastran extremos de la sesión anterior.
      const mergeExtreme = (
        restExtreme: number | null,
        wsExtreme: number | null,
        op: (a: number, b: number) => number,
      ): number | null => {
        if (restExtreme !== null && wsExtreme !== null) return op(restExtreme, wsExtreme);
        return restExtreme ?? wsExtreme;
      };
      const dayLow =
        sameEtSession || keepWsState ? mergeExtreme(restLow, existing.dayLow, Math.min) : restLow;
      const dayHigh =
        sameEtSession || keepWsState ? mergeExtreme(restHigh, existing.dayHigh, Math.max) : restHigh;

      const nowPhase = getUsEquitySessionPhase(Math.floor(nowMs / 1_000));
      const resolvedPhase: UsEquitySessionPhase = keepWsState
        ? (existing.sessionPhase ?? nowPhase)
        : restExtendedTradeNewer
          ? getUsEquitySessionPhase(lastTradeTimeSec)
          : session === 'RTH'
            ? 'RTH'
            : nowPhase;
      const regularClose =
        resolvedPhase === 'PRE_MARKET'
          ? (effectivePrevClose ?? existing?.regularClose ?? restDayClose ?? null)
          : session === 'RTH'
            ? (existing?.regularClose ?? effectivePrevClose)
            : (restDayClose ?? existing?.regularClose ?? effectivePrevClose);
      const extendedPrice = keepWsState
        ? (existing.extendedPrice ?? null)
        : restExtendedTradeNewer && isExtendedHoursPhase(resolvedPhase)
          ? price
          : null;
      const computedExtPct =
        extendedPrice !== null
          ? computeUsExtendedChangePct(
              extendedPrice,
              regularClose ?? Number.NaN,
              effectivePrevClose ?? Number.NaN,
              resolvedPhase,
            )
          : Number.NaN;
      const extendedChangePct = Number.isFinite(computedExtPct)
        ? computedExtPct
        : keepWsState
          ? (existing.extendedChangePct ?? null)
          : null;
      const regularBasisPrice =
        resolvedPhase === 'PRE_MARKET'
          ? effectivePrice
          : keepWsState && isExtendedHoursPhase(resolvedPhase)
            ? (regularClose ?? effectivePrice)
            : effectivePrice;
      const computedRegChg = computeUsRegularChangePct(
        regularBasisPrice,
        effectivePrevClose ?? Number.NaN,
      );
      const effectiveChangePct =
        resolvedPhase === 'PRE_MARKET' && extendedChangePct !== null
          ? extendedChangePct
          : Number.isFinite(computedRegChg)
            ? computedRegChg
            : changePct(effectivePrice, effectivePrevClose);

      this.quotes.set(symbol, {
        market: 'US',
        symbol,
        kind: 'stock',
        currency: 'USD',
        price: effectivePrice,
        previousClose: effectivePrevClose,
        changePct: effectiveChangePct,
        dayLow,
        dayHigh,
        volume,
        turnover,
        asOfUtcSec: keepWsState
          ? existing.asOfUtcSec
          : Number.isFinite(observationTimeSec)
            ? observationTimeSec
            : existing !== undefined && existing.price === price
              ? existing.asOfUtcSec
              : null,
        source: keepWsState ? existing.source : 'MASSIVE_BATCH',
        regularClose,
        extendedPrice,
        extendedChangePct,
        sessionPhase: resolvedPhase,
        bid: existing?.bid ?? null,
        ask: existing?.ask ?? null,
      });
      updated += 1;
    }
    return updated > 0;
  }

  private async fetchVixBatch(): Promise<boolean> {
    const url = `${this.baseUrl}/v3/snapshot?ticker=${encodeURIComponent('I:VIX')}`;
    const response = await this.fetchFn(withAuth(url, this.restBatchApiKey()));
    if (!response.ok) {
      this.reportError(`Massive VIX batch HTTP ${String(response.status)}`);
      return false;
    }
    const body: unknown = JSON.parse(response.text);
    if (!isRecord(body) || !Array.isArray(body['results'])) return false;
    let updated = 0;
    for (const raw of body['results']) {
      if (!isRecord(raw) || raw['ticker'] !== 'I:VIX') continue;
      const sessionRaw = isRecord(raw['session']) ? raw['session'] : {};
      const lastTrade = isRecord(raw['last_trade']) ? raw['last_trade'] : {};
      const price = [positive(raw['value']), positive(sessionRaw['price']), positive(lastTrade['price'])].find(
        (value) => Number.isFinite(value) && value > 0,
      );
      if (price === undefined) continue;
      const previousClose = nullable(positive(sessionRaw['previous_close']));
      const asOfUtcSec = providerTimeSec(raw['last_updated']);
      this.quotes.set('I:VIX', {
        market: 'US',
        symbol: 'I:VIX',
        kind: 'index',
        currency: 'USD',
        price,
        previousClose,
        changePct: changePct(price, previousClose),
        dayLow: nullable(positive(sessionRaw['low'])),
        dayHigh: nullable(positive(sessionRaw['high'])),
        volume: null,
        turnover: null,
        asOfUtcSec: Number.isFinite(asOfUtcSec) ? asOfUtcSec : null,
        source: 'MASSIVE_BATCH',
        regularClose: previousClose,
        extendedPrice: null,
        extendedChangePct: null,
        sessionPhase: getUsEquitySessionPhase(Math.floor(this.nowMsFn() / 1_000)),
        bid: null,
        ask: null,
      });
      updated += 1;
    }
    return updated > 0;
  }
}
