/**
 * Decoupled ORATS hybrid options surface client (Pieza 28).
 *
 * Strictly decouples US ADR spot/OHLC bars (sourced from Massive NBBO/bars +
 * Yang-Zhang realized vol estimator) from ORATS options surface analytics
 * using exact ORATS field names:
 * `smvVol`, `callValue`, `putValue`, `annIdiv`, `impliedNextDiv`, `borrow30`,
 * `yieldRate`, `impliedMove`, `iv10d`..`iv1y`, `exErnIv*`, `fwd30_20`, `fwd60_30`, `fwd90_60`.
 *
 * Zero Silent Fallbacks: when `ORATS_API_KEY` is absent or requests fail, returns
 * explicit `UNAVAILABLE` payload with secret redaction.
 */

import './envBootstrap.js';
import { getMarketParts } from '../core/sessions.js';
import { parseRetryAfterSeconds } from '../data/retry.js';

import type {
  OratsHybridSurfaceOperational,
  OratsHybridSurfacePayload,
  OratsSurfaceStrikeRow,
} from '../core/ggal/institutionalContracts.js';

export type { OratsHybridSurfacePayload };
import {
  RollingFeedTelemetry,
  type FeedTelemetrySnapshot,
} from './feedsHealthMonitor.js';
import {
  aggregateOratsGlobalHealth, createEndpointHealth, evaluateEndpointCircuitBeforeCall, extractStrictOratsRows,
  parseOratsTradeDate, parseOratsUpdatedAtUtcSec, recordEndpointOutcome, type EndpointOutcome, type OratsEndpoint,
  type OratsEndpointHealth, type OratsEndpoints, type OratsError, type OratsMetadata,
} from '../core/oratsIntegrity.js';
import { parseOccSymbol } from '../core/execution/occ.js';
import {
  normalizeOratsSignedRateToDecimal,
  normalizeOratsVolToDecimal,
} from '../core/options/zeroDteFixes.js';

export { normalizeOratsSignedRateToDecimal, normalizeOratsVolToDecimal };

export type OratsEffectiveTier = 'LIVE' | 'DELAYED';

export interface OratsQuotaTelemetry {
  readonly rateLimitLimit: number | null;
  readonly rateLimitRemaining: number | null;
  readonly monthlyQuotaLimit: number | null;
  readonly monthlyQuotaRemaining: number | null;
}

export interface OratsLiveSummaryRow {
  readonly ticker: string;
  readonly tradeDate: string | null;
  readonly updatedAtUtcSec: number | null;
  readonly stockPrice: number;
  readonly smvVol: number;
  readonly iv10d: number;
  readonly iv20d: number;
  readonly iv30d: number;
  readonly iv60d: number;
  readonly iv90d: number;
  readonly exErnIv30d: number;
  readonly riskFree30: number;
  readonly yieldRate: number;
  readonly impliedMove: number;
  readonly contango: number;
  readonly betaToSpy: number;
}

export interface OratsLiveSummaryPayload extends OratsMetadata {
  readonly status: 'OPERATIONAL' | 'UNAVAILABLE';
  readonly ticker: string;
  readonly effectiveTier: OratsEffectiveTier | null;
  readonly row: OratsLiveSummaryRow | null;
  readonly quota: OratsQuotaTelemetry;
  readonly reason: string | null;
}

export interface OratsLiveStrikeRow extends OratsSurfaceStrikeRow {
  readonly callOpenInterest: number;
  readonly putOpenInterest: number;
  readonly callVolume: number;
  readonly putVolume: number;
  readonly riskFree30: number;
  readonly yieldRate: number;
  readonly stockPrice: number;
  readonly callBidPrice: number;
  readonly callAskPrice: number;
  readonly putBidPrice: number;
  readonly putAskPrice: number;
  readonly updatedAtUtcSec: number | null;
}

export interface OratsLiveStrikesPayload extends OratsMetadata {
  readonly status: 'OPERATIONAL' | 'UNAVAILABLE';
  readonly ticker: string;
  readonly effectiveTier: OratsEffectiveTier | null;
  readonly rows: readonly OratsLiveStrikeRow[];
  readonly quota: OratsQuotaTelemetry;
  readonly reason: string | null;
}

export interface OratsLiveOptionQuoteRow {
  readonly occSymbol: string;
  readonly ticker: string;
  readonly expirDate: string;
  readonly strike: number;
  readonly optionType: 'C' | 'P';
  readonly dte: number;
  readonly smvVol: number;
  readonly iv: number;
  readonly bidPrice: number;
  readonly askPrice: number;
  readonly theoreticalValue: number;
  readonly delta: number;
  readonly gamma: number;
  readonly theta: number;
  readonly vega: number;
  readonly openInterest: number;
  readonly volume: number;
  readonly riskFree30: number;
  readonly yieldRate: number;
  readonly stockPrice: number;
  readonly updatedAtUtcSec: number | null;
}

export interface OratsLiveOptionQuotesPayload extends OratsMetadata {
  readonly status: 'OPERATIONAL' | 'PARTIAL_FAILURE' | 'UNAVAILABLE';
  readonly effectiveTier: OratsEffectiveTier | null;
  readonly splitCollisionDetected: boolean;
  readonly requestsIssued: number;
  readonly quotesByOcc: Readonly<Record<string, OratsLiveOptionQuoteRow>>;
  readonly rows: readonly OratsLiveOptionQuoteRow[];
  readonly quota: OratsQuotaTelemetry;
  readonly reason: string | null;
}

export interface OratsBatchIvRankRow {
  readonly ticker: string;
  readonly tradeDate: string | null;
  readonly iv: number;
  readonly ivRank1m: number;
  readonly ivPct1m: number;
  readonly ivRank1y: number;
  readonly ivPct1y: number;
  readonly updatedAtUtcSec: number | null;
}

export interface OratsBatchIvRankPayload {
  readonly status: 'OPERATIONAL' | 'UNAVAILABLE';
  readonly fetchedAtMs: number;
  readonly rows: readonly OratsBatchIvRankRow[];
  readonly byTicker: Readonly<Record<string, OratsBatchIvRankRow>>;
  readonly quota: OratsQuotaTelemetry;
  readonly reason: string | null;
}

export interface OratsBatchCoreRow {
  readonly ticker: string;
  readonly tradeDate: string | null;
  readonly updatedAtUtcSec: number | null;
  readonly stockPrice: number;
  readonly divDate: string | null;
  readonly divAmt: number;
  readonly divFreq: number;
  readonly nextDiv: number;
  readonly impliedNextDiv: number;
  readonly earnDate: string | null;
  readonly daysToNextErn: number;
  readonly iv30d: number;
  readonly exErnIv30d: number;
  readonly iv10d: number;
  readonly contango: number;
  readonly mktWidthVol: number;
  readonly riskFree30: number;
  readonly iRate5wk: number;
  readonly yieldRate: number;
  readonly borrow30: number;
  readonly betaToSpy: number;
}

export interface OratsBatchCoresPayload {
  readonly status: 'OPERATIONAL' | 'UNAVAILABLE';
  readonly fetchedAtMs: number;
  readonly rows: readonly OratsBatchCoreRow[];
  readonly byTicker: Readonly<Record<string, OratsBatchCoreRow>>;
  readonly quota: OratsQuotaTelemetry;
  readonly reason: string | null;
}

interface OratsHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: Pick<Headers, 'get'>;
  readonly json: () => Promise<unknown>;
  readonly text: () => Promise<string>;
}

export type OratsHttpFn = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
  },
) => Promise<OratsHttpResponse>;

export interface OratsHybridClientDeps {
  readonly apiKey: string | null;
  readonly baseUrl: string;
  readonly fetchFn: OratsHttpFn;
  readonly nowMsFn: () => number;
  readonly cacheTtlMs: number;
  readonly liveCacheTtlMs: number;
  readonly batchCacheTtlMs: number;
  readonly secrets: readonly string[];
}

export interface FetchOratsHybridInput {
  readonly ticker: string;
  readonly massiveSpotPrice: number | null;
  readonly massiveSpotSourceMode: 'MASSIVE_NBBO' | 'MASSIVE_BARS' | 'UNAVAILABLE';
  readonly yangZhangAdrVol: number;
  readonly forceRefresh: boolean;
}

const DEFAULT_ORATS_BASE_URL = 'https://api.orats.io/datav2';
const DEFAULT_ORATS_CACHE_TTL_MS = 30_000;
const DEFAULT_ORATS_LIVE_TTL_MS = 5_000;
const DEFAULT_ORATS_BATCH_TTL_MS = 60_000;
async function defaultOratsFetch(
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
  },
): Promise<OratsHttpResponse> {
  const controller = new AbortController();
  const timeoutMs = init?.timeoutMs ?? 10_000;
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const reqInit: RequestInit = {
      method: init?.method ?? 'GET',
      signal: controller.signal,
    };
    if (init?.headers !== undefined) {
      reqInit.headers = init.headers;
    }
    const resp = await fetch(url, reqInit);
    const body = resp.ok ? await resp.text() : null;
    return {
      ok: resp.ok,
      status: resp.status,
      headers: resp.headers,
      json: () => Promise.resolve(JSON.parse(body ?? '') as unknown),
      text: () => Promise.resolve(body ?? ''),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Pieza 46.1/50.3: volatilidades ORATS siempre en decimal (0.3582 = 35.82 %), nunca en % (evita 3.582 %). */
function readVol(row: Record<string, unknown>, key: string): number {
  return normalizeOratsVolToDecimal(readNum(row, key));
}

function readNum(row: Record<string, unknown>, key: string): number {
  const v = row[key];
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v;
  }
  if (typeof v === 'string' && v.trim().length > 0) {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Number.NaN;
}

function readStr(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  return typeof v === 'string' ? v.trim() : '';
}

function readPctDecimalStrict(row: Record<string, unknown>, key: string, signed = false): number {
  const n = readNum(row, key);
  if (!Number.isFinite(n)) return Number.NaN;
  if (!signed && n < 0) return Number.NaN;
  return n / 100;
}

function parseOratsNullableDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '0000-00-00') return null;
  return parseOratsTradeDate(trimmed);
}

function parseQuotaHeaderInt(headers: Pick<Headers, 'get'> | undefined, name: string): number | null {
  if (headers === undefined) return null;
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function extractQuotaTelemetry(headers: Pick<Headers, 'get'> | undefined): OratsQuotaTelemetry {
  const monthlyAllowed = parseQuotaHeaderInt(headers, 'x-monthly-quota-allowed');
  const monthlyLimit = monthlyAllowed ?? parseQuotaHeaderInt(headers, 'x-monthly-quota-limit');
  return {
    rateLimitLimit: parseQuotaHeaderInt(headers, 'x-ratelimit-limit'),
    rateLimitRemaining: parseQuotaHeaderInt(headers, 'x-ratelimit-remaining'),
    monthlyQuotaLimit: monthlyLimit,
    monthlyQuotaRemaining: parseQuotaHeaderInt(headers, 'x-monthly-quota-remaining'),
  };
}

function resolveBetaToSpy(row: Record<string, unknown>): number {
  for (const key of ['beta', 'beta1y', 'beta30', 'beta1m', 'betaToSpy']) {
    const val = readNum(row, key);
    if (Number.isFinite(val)) return val;
  }
  return Number.NaN;
}

const SINGLE_TICKER_RE = /^[A-Z0-9./-]{1,12}$/;

export function loadOratsClientConfigFromEnv(env: NodeJS.ProcessEnv): {
  readonly apiKey: string | null;
  readonly baseUrl: string;
} {
  const key = env['ORATS_API_KEY']?.trim() ?? null;
  const baseUrlRaw = env['ORATS_BASE_URL']?.trim();
  const baseUrl =
    baseUrlRaw !== undefined && baseUrlRaw.length > 0
      ? baseUrlRaw.replace(/\/+$/, '')
      : DEFAULT_ORATS_BASE_URL;
  return {
    apiKey: key !== null && key.length > 0 ? key : null,
    baseUrl,
  };
}

export function parseOratsStrikeRow(row: Record<string, unknown>): OratsSurfaceStrikeRow | null {
  const strike = readNum(row, 'strike');
  const expirDate = readStr(row, 'expirDate');
  const dte = readNum(row, 'dte');
  if (!Number.isFinite(strike) || strike <= 0 || expirDate.length === 0 || !Number.isFinite(dte)) {
    return null;
  }
  return {
    strike,
    expirDate,
    dte,
    smvVol: readVol(row, 'smvVol'),
    callValue: readNum(row, 'callValue'),
    putValue: readNum(row, 'putValue'),
    callMidIv: readVol(row, 'callMidIv'),
    putMidIv: readVol(row, 'putMidIv'),
    delta: readNum(row, 'delta'),
    gamma: readNum(row, 'gamma'),
    theta: readNum(row, 'theta'),
    vega: readNum(row, 'vega'),
  };
}

export interface OratsIvRankRow {
  readonly ticker: string;
  readonly tradeDate: string | null;
  readonly iv: number;
  readonly ivRank1m: number;
  readonly ivPct1m: number;
  readonly ivRank1y: number;
  readonly ivPct1y: number;
  readonly updatedAtUtcSec: number;
}

export type OratsIvRankPayload = OratsMetadata & (
  | ({
      readonly status: 'OPERATIONAL';
      readonly reason?: null;
      readonly source: 'ORATS_IV_RANK';
      readonly row: OratsIvRankRow;
    })
  | { readonly status: 'STALE_CACHE' | 'PARTIAL_FAILURE'; readonly source: 'ORATS_IV_RANK'; readonly row: OratsIvRankRow; readonly reason: string }
  | {
      readonly status: 'UNAVAILABLE';
      readonly source: 'ORATS_IV_RANK';
      readonly ticker: string;
      readonly reason: string;
    });

export function parseOratsIvRankRow(row: Record<string, unknown>): OratsIvRankRow | null {
  const ticker = readStr(row, 'ticker').toUpperCase();
  const tradeDate = parseOratsTradeDate(row['tradeDate']);
  const iv = readVol(row, 'iv');
  const ivRank1y = readNum(row, 'ivRank1y');
  const ivPct1y = readNum(row, 'ivPct1y');
  if (
    ticker === '' ||
    !Number.isFinite(iv) ||
    !Number.isFinite(ivRank1y) ||
    !Number.isFinite(ivPct1y)
  ) {
    return null;
  }
  return {
    ticker,
    tradeDate,
    iv,
    ivRank1m: readNum(row, 'ivRank1m'),
    ivPct1m: readNum(row, 'ivPct1m'),
    ivRank1y,
    ivPct1y,
    updatedAtUtcSec: parseOratsUpdatedAtUtcSec(row['updatedAt']) ?? Number.NaN,
  };
}

export interface OratsV22HistoryRow {
  readonly tradeDate: string;
  readonly updatedAtUtcSec: number | null;
  readonly orIvXern20dDec: number;
  readonly contango: number;
  readonly rSlp30: number;
  readonly skewing: number;
}

export interface OratsV22History {
  readonly fetchedAtMs: number;
  readonly rows: readonly OratsV22HistoryRow[];
}

export const ORATS_V22_HISTORY_TTL_MS = 10 * 60 * 1_000;
const ORATS_V22_HISTORY_SESSIONS = 120;
const ORATS_V22_RETRY_MS = 30_000;

function indexHistoryRows(rows: readonly Record<string, unknown>[]) {
  const byDate = new Map<string, Record<string, unknown> | null>();
  for (const row of rows) {
    const date = parseOratsTradeDate(row['tradeDate']);
    if (date !== null) byDate.set(date, byDate.has(date) ? null : row);
  }
  return byDate;
}

function mergeV22History(
  cores: readonly Record<string, unknown>[],
  summaries: readonly Record<string, unknown>[],
): readonly OratsV22HistoryRow[] {
  const coreByDate = indexHistoryRows(cores);
  const summaryByDate = indexHistoryRows(summaries);
  const dates = [...new Set([...coreByDate.keys(), ...summaryByDate.keys()])].sort();
  return dates.slice(-ORATS_V22_HISTORY_SESSIONS).map(tradeDate => {
    const core = coreByDate.get(tradeDate) ?? {};
    const summaryRow = summaryByDate.get(tradeDate);
    const summary = summaryRow ?? {};
    const rawIv = readNum(core, 'orIvXern20d');
    const updatedAt = [parseOratsUpdatedAtUtcSec(core['updatedAt']), parseOratsUpdatedAtUtcSec(summary['updatedAt'])]
      .filter(value => value !== null);
    return {
      tradeDate,
      updatedAtUtcSec: updatedAt.length === 0 ? null : Math.max(...updatedAt),
      orIvXern20dDec: Number.isFinite(rawIv) && rawIv > 0 && rawIv <= 1e6 ? rawIv / 100 : Number.NaN,
      contango: summaryRow === null || summaryRow === undefined ? Number.NaN : readNum(summaryRow, 'contango'),
      rSlp30: readNum(summary, 'rSlp30'),
      skewing: readNum(summary, 'skewing'),
    };
  });
}

export class OratsHybridClient {
  private readonly deps: OratsHybridClientDeps;
  private readonly surfaceCache = new Map<
    string,
    { readonly fetchedAtMs: number; readonly payload: OratsHybridSurfaceOperational }
  >();
  private readonly ivRankCache = new Map<
    string,
    { readonly fetchedAtMs: number; readonly row: OratsIvRankRow }
  >();
  private readonly liveSummaryCache = new Map<
    string,
    { readonly fetchedAtMs: number; readonly payload: OratsLiveSummaryPayload }
  >();
  private readonly liveStrikesCache = new Map<
    string,
    { readonly fetchedAtMs: number; readonly payload: OratsLiveStrikesPayload }
  >();
  private readonly liveOptionQuoteCache = new Map<
    string,
    { readonly fetchedAtMs: number; readonly row: OratsLiveOptionQuoteRow }
  >();
  private readonly batchIvRankCache = new Map<
    string,
    { readonly fetchedAtMs: number; readonly payload: OratsBatchIvRankPayload }
  >();
  private readonly batchCoresCache = new Map<
    string,
    { readonly fetchedAtMs: number; readonly payload: OratsBatchCoresPayload }
  >();
  private readonly batchCoreByTicker = new Map<
    string,
    { readonly fetchedAtMs: number; readonly row: OratsBatchCoreRow }
  >();
  private readonly v22HistoryCache = new Map<string, {
    readonly asOfEtDate: string;
    readonly history: OratsV22History;
    readonly lastGood: OratsV22History | undefined;
    readonly retryAfterMs: number;
  }>();
  private readonly v22HistoryInFlight = new Map<string, Promise<OratsV22History>>();
  private readonly ivRankInFlight = new Map<string, Promise<OratsIvRankPayload>>();
  private readonly telemetry = new RollingFeedTelemetry({
    latencyKind: 'HTTP_ROUND_TRIP',
  });
  private readonly endpoints: Record<OratsEndpoint, OratsEndpointHealth> = {
    cores: createEndpointHealth('cores'), strikes: createEndpointHealth('strikes'), ivrank: createEndpointHealth('ivrank'),
  };
  private readonly servingStale = new Set<OratsEndpoint>();
  private readonly jitterUnit: number;
  private latestQuota: OratsQuotaTelemetry = {
    rateLimitLimit: null,
    rateLimitRemaining: null,
    monthlyQuotaLimit: null,
    monthlyQuotaRemaining: null,
  };
  private latestEffectiveTier: OratsEffectiveTier | null = null;

  public constructor(opts?: {
    readonly jitterUnit?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchFn?: OratsHttpFn;
    readonly nowMsFn?: () => number;
    readonly cacheTtlMs?: number;
    readonly liveCacheTtlMs?: number;
    readonly batchCacheTtlMs?: number;
    readonly secrets?: readonly string[];
  }) {
    this.jitterUnit = opts?.jitterUnit ?? 0;
    const env = opts?.env ?? {};
    const cfg = loadOratsClientConfigFromEnv(env);
    const secrets = [...(opts?.secrets ?? [])];
    if (cfg.apiKey !== null && !secrets.includes(cfg.apiKey)) {
      secrets.push(cfg.apiKey);
    }
    this.deps = {
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      fetchFn: opts?.fetchFn ?? defaultOratsFetch,
      nowMsFn: opts?.nowMsFn ?? (() => Date.now()),
      cacheTtlMs: opts?.cacheTtlMs ?? DEFAULT_ORATS_CACHE_TTL_MS,
      liveCacheTtlMs: opts?.liveCacheTtlMs ?? DEFAULT_ORATS_LIVE_TTL_MS,
      batchCacheTtlMs: opts?.batchCacheTtlMs ?? DEFAULT_ORATS_BATCH_TTL_MS,
      secrets,
    };
  }

  public isConfigured(): boolean {
    return this.deps.apiKey !== null;
  }

  public getFeedTelemetrySnapshot(nowMs: number): FeedTelemetrySnapshot {
    return this.telemetry.snapshot(nowMs);
  }

  public getQuotaTelemetrySnapshot(): OratsQuotaTelemetry & { readonly effectiveTier: OratsEffectiveTier | null } {
    return {
      ...this.latestQuota,
      effectiveTier: this.latestEffectiveTier,
    };
  }

  public getCachedLiveSummarySnapshot(rawTicker: string): OratsLiveSummaryPayload | undefined {
    return this.liveSummaryCache.get(rawTicker.trim().toUpperCase())?.payload;
  }

  public getCachedLiveStrikesSnapshot(rawTicker: string): OratsLiveStrikesPayload | undefined {
    return this.liveStrikesCache.get(rawTicker.trim().toUpperCase())?.payload;
  }

  public getCachedLiveOptionQuote(rawOcc: string): OratsLiveOptionQuoteRow | undefined {
    const clean = rawOcc.trim().toUpperCase().replace(/^O:/, '');
    return this.liveOptionQuoteCache.get(clean)?.row;
  }

  public getCachedBatchCoreRow(rawTicker: string): OratsBatchCoreRow | undefined {
    return this.batchCoreByTicker.get(rawTicker.trim().toUpperCase())?.row;
  }

  public getCachedHybridSurface(rawTicker: string): OratsHybridSurfaceOperational | undefined {
    return this.surfaceCache.get(rawTicker.trim().toUpperCase())?.payload;
  }

  public getCircuitBreaker(nowMs: number) {
    const endpoints: OratsEndpoints = { ...this.endpoints };
    const all = Object.values(endpoints);
    const open = all.filter(e => e.circuitState === 'OPEN');
    const state = open.some(e => e.nextRetryAtMs !== null && nowMs < e.nextRetryAtMs) ? 'OPEN' as const
      : open.length || all.some(e => e.halfOpenProbeInFlight) ? 'HALF_OPEN' as const : 'CLOSED' as const;
    const started = all.flatMap(e => e.circuitOpenedAtMs === null ? [] : [e.circuitOpenedAtMs]);
    return { state, consecutiveFailures: Math.max(...all.map(e => e.consecutiveFailures)), openedAtMs: started.length ? Math.min(...started) : null, endpoints };
  }

  public getHealthSnapshot(now = this.deps.nowMsFn()) {
    const circuitBreaker = this.getCircuitBreaker(now);
    const endpoints = circuitBreaker.endpoints;
    const healthStatus = aggregateOratsGlobalHealth(endpoints, this.servingStale.size > 0);
    const all = Object.values(endpoints).sort((a, b) => (b.receivedAtMs ?? 0) - (a.receivedAtMs ?? 0));
    const received = all[0]?.receivedAtMs;
    const configured = this.isConfigured();
    const quotaRemaining = this.latestQuota.monthlyQuotaRemaining ?? this.latestQuota.rateLimitRemaining;
    const quotaLimit = this.latestQuota.monthlyQuotaLimit ?? this.latestQuota.rateLimitLimit;
    return {
      configured,
      healthStatus,
      connected: configured && received == null ? null : healthStatus === 'OPERATIONAL',
      providerTradeDate: endpoints.cores.providerTradeDate ?? endpoints.ivrank.providerTradeDate,
      endpoints,
      circuitBreaker,
      lastError: all.find(e => e.ok === false)?.errorMessage ?? null,
      lastFetchAtUtcSec: received == null ? null : Math.floor(received / 1000),
      lastStatus: received == null ? null : healthStatus,
      planTier: this.latestEffectiveTier,
      effectiveTier: this.latestEffectiveTier,
      quotaRemaining,
      quotaLimit,
      rateLimitLimit: this.latestQuota.rateLimitLimit,
      rateLimitRemaining: this.latestQuota.rateLimitRemaining,
      monthlyQuotaLimit: this.latestQuota.monthlyQuotaLimit,
      monthlyQuotaRemaining: this.latestQuota.monthlyQuotaRemaining,
      quotaResetAtUtcSec: null,
      telemetry: this.telemetry.snapshot(now),
    };
  }

  private async fetchEndpoint(endpoint: OratsEndpoint, ticker: string) {
    const start = this.deps.nowMsFn();
    const gate = evaluateEndpointCircuitBeforeCall(this.endpoints[endpoint], start);
    let rows: Record<string, unknown>[] = [];
    if (gate.blocked) {
      const health = { ...gate.state, ok: false, errorKind: gate.blocked, errorMessage: `ORATS_${endpoint.toUpperCase()}_${gate.blocked}` };
      return { rows, health };
    }
    this.endpoints[endpoint] = gate.state;
    let httpStatus: number | null = null;
    let errorKind: OratsError | null = null;
    try {
      const url = new URL(this.deps.baseUrl + '/' + endpoint);
      url.searchParams.set('token', this.deps.apiKey ?? '');
      url.searchParams.set('ticker', ticker);
      const resp = await this.timedFetch(url.href, 10_000);
      httpStatus = resp.status;
      if (!resp.ok) errorKind = resp.status === 429 ? 'HTTP_429' : resp.status >= 500 ? 'HTTP_5XX' : 'HTTP_4XX';
      else {
        const json = await resp.json();
        const parsed = extractStrictOratsRows(json, row => {
          if (row['ticker'] !== undefined && readStr(row, 'ticker').toUpperCase() !== ticker) return false;
          if (endpoint === 'ivrank') return parseOratsIvRankRow(row) !== null;
          if (endpoint === 'strikes') return parseOratsStrikeRow(row) !== null;
          return ['stockPrice', 'smvVol', 'iv10d', 'iv20d', 'iv30d', 'iv60d', 'iv90d', 'iv6m', 'iv1y', 'exErnIv30d'].some(key => Number.isFinite(readNum(row, key)));
        });
        if (parsed === null) errorKind = 'INVALID_SCHEMA';
        else if (!parsed.length && endpoint !== 'strikes') errorKind = 'UNEXPECTED_EMPTY';
        else rows = parsed;
      }
    } catch (err) {
      errorKind = err instanceof Error && err.name === 'AbortError' ? 'TIMEOUT'
        : httpStatus !== null ? 'INVALID_JSON' : 'NETWORK_ERROR';
    }
    const providerTradeDate = parseOratsTradeDate(rows[0]?.['tradeDate']);
    if (!errorKind && endpoint !== 'strikes' && !providerTradeDate) errorKind = 'INVALID_SCHEMA';
    const outcome: EndpointOutcome = { httpStatus, errorKind, providerTradeDate, asOf: parseOratsUpdatedAtUtcSec(rows[0]?.['updatedAt']),
      payloadState: errorKind ? 'ERROR' : rows.length ? 'VALID_DATA' : 'EMPTY_VALID' };
    const health = recordEndpointOutcome(this.endpoints[endpoint], outcome, start, this.deps.nowMsFn(), this.jitterUnit);
    // Requests already in flight when the circuit opened cannot act as recovery probes.
    if (gate.state.halfOpenProbeInFlight || this.endpoints[endpoint].circuitState === 'CLOSED') {
      this.endpoints[endpoint] = health;
      if (health.ok) this.servingStale.delete(endpoint);
    }
    return { rows, health };
  }

  private async timedFetch(
    url: string,
    timeoutMs: number,
  ): Promise<OratsHttpResponse> {
    const startedAtMs = this.deps.nowMsFn();
    try {
      const response = await this.deps.fetchFn(url, { timeoutMs });
      const extractedQuota = extractQuotaTelemetry(response.headers);
      this.latestQuota = {
        rateLimitLimit: extractedQuota.rateLimitLimit ?? this.latestQuota.rateLimitLimit,
        rateLimitRemaining: extractedQuota.rateLimitRemaining ?? this.latestQuota.rateLimitRemaining,
        monthlyQuotaLimit: extractedQuota.monthlyQuotaLimit ?? this.latestQuota.monthlyQuotaLimit,
        monthlyQuotaRemaining:
          extractedQuota.monthlyQuotaRemaining ?? this.latestQuota.monthlyQuotaRemaining,
      };
      this.telemetry.record({
        atMs: this.deps.nowMsFn(),
        latencyMs: this.deps.nowMsFn() - startedAtMs,
        httpStatus: response.status,
      });
      return response;
    } catch (err: unknown) {
      this.telemetry.record({
        atMs: this.deps.nowMsFn(),
        latencyMs: this.deps.nowMsFn() - startedAtMs,
      });
      throw err;
    }
  }

  /**
   * Pieza 36: IV Rank/Percentile oficial de ORATS (`GET /datav2/ivrank`).
   * Solo se invoca desde la carga on-demand de Volatilidad; los errores son
   * `UNAVAILABLE` explícitos y no se cachean.
   */
  public async fetchIvRank(rawTicker: string, forceRefresh = false): Promise<OratsIvRankPayload> {
    const ticker = rawTicker.trim().toUpperCase();
    const nowMs = this.deps.nowMsFn();
    if (this.deps.apiKey === null) {
      return {
        status: 'UNAVAILABLE',
        source: 'ORATS_IV_RANK',
        ticker,
        reason: 'ORATS_API_KEY_NOT_CONFIGURED',
      };
    }
    if (ticker === '') {
      return {
        status: 'UNAVAILABLE',
        source: 'ORATS_IV_RANK',
        ticker,
        reason: 'ORATS_IV_RANK_EMPTY_TICKER',
      };
    }

    if (!forceRefresh) {
      const cached = this.ivRankCache.get(ticker);
      if (this.endpoints.ivrank.ok && cached !== undefined && nowMs - cached.fetchedAtMs < this.deps.cacheTtlMs) {
        return { status: 'OPERATIONAL', source: 'ORATS_IV_RANK', row: cached.row, providerTradeDate: cached.row.tradeDate,
          tradeDateVerified: true, cachedAtUtcSec: Math.floor(cached.fetchedAtMs / 1000), cacheAgeMs: nowMs - cached.fetchedAtMs };
      }
      const inflight = this.ivRankInFlight.get(ticker);
      if (inflight !== undefined) {
        return inflight;
      }
    }

    const request = (async (): Promise<OratsIvRankPayload> => {
      const { rows, health } = await this.fetchEndpoint('ivrank', ticker);
      const row = rows[0] && parseOratsIvRankRow(rows[0]);
      const source = 'ORATS_IV_RANK' as const;
      const receivedMs = this.deps.nowMsFn();
      const meta = { receivedAtUtcSec: Math.floor(receivedMs / 1000), endpoints: { ...this.endpoints, ivrank: health } };
      if (health.ok && row) {
        this.ivRankCache.set(ticker, { fetchedAtMs: receivedMs, row });
        return { ...meta, source, row, status: 'OPERATIONAL', providerTradeDate: row.tradeDate, tradeDateVerified: true };
      }
      const reason = health.errorMessage ?? 'ORATS_IVRANK_INVALID_SCHEMA';
      const cached = this.ivRankCache.get(ticker);
      if (cached) {
        this.servingStale.add('ivrank');
        return { ...meta, source, status: 'STALE_CACHE', dataProvenance: 'STALE_CACHE', stale: true, row: cached.row,
          providerTradeDate: cached.row.tradeDate, cacheAgeMs: receivedMs - cached.fetchedAtMs, reason };
      }
      return row ? { ...meta, source, status: 'PARTIAL_FAILURE', row, tradeDateVerified: false, reason }
        : { ...meta, source, status: 'UNAVAILABLE', ticker, reason };
    })();

    if (!forceRefresh) {
      this.ivRankInFlight.set(ticker, request);
    }
    try { return await request; }
    finally { if (this.ivRankInFlight.get(ticker) === request) this.ivRankInFlight.delete(ticker); }
  }

  private async fetchV22HistoryRows(
    endpoint: '/hist/cores' | '/hist/summaries', ticker: string, asOfMs: number, asOfEtDate: string,
  ): Promise<{ readonly rows: readonly Record<string, unknown>[]; readonly retryAfterMs: number }> {
    try {
      const url = new URL(this.deps.baseUrl + endpoint);
      url.searchParams.set('token', this.deps.apiKey ?? '');
      url.searchParams.set('ticker', ticker);
      url.searchParams.set('fields', endpoint === '/hist/cores'
        ? 'ticker,tradeDate,updatedAt,orIvXern20d' : 'ticker,tradeDate,updatedAt,contango,rSlp30,skewing');
      const response = await this.timedFetch(url.href, 10_000);
      if (response.status === 429) {
        const now = this.deps.nowMsFn();
        const seconds = parseRetryAfterSeconds(response.headers?.get('retry-after'), now);
        const delay = (seconds ?? 0) * 1_000;
        return { rows: [], retryAfterMs: now + Math.max(60_000, Number.isFinite(delay) ? delay : 0) };
      }
      if (!response.ok) return { rows: [], retryAfterMs: this.deps.nowMsFn() + ORATS_V22_RETRY_MS };

      const rows = extractStrictOratsRows(await response.json(), row => {
        const date = parseOratsTradeDate(row['tradeDate']);
        const updatedAt = parseOratsUpdatedAtUtcSec(row['updatedAt']);
        return date !== null && date < asOfEtDate
          && (updatedAt === null || updatedAt * 1_000 <= asOfMs)
          && (row['ticker'] === undefined || readStr(row, 'ticker').toUpperCase() === ticker);
      }) ?? [];
      return { rows, retryAfterMs: rows.length === 0 ? this.deps.nowMsFn() + ORATS_V22_RETRY_MS : 0 };
    } catch {
      return { rows: [], retryAfterMs: this.deps.nowMsFn() + ORATS_V22_RETRY_MS };
    }
  }

  /** Optional on-demand history. Its failures do not update the hybrid surface circuit. */
  public async fetchHistSummariesForV22(rawTicker: string, forceRefresh = false): Promise<OratsV22History> {
    const ticker = rawTicker.trim().toUpperCase();
    const now = this.deps.nowMsFn();
    const empty = { fetchedAtMs: now, rows: [] };
    if (!this.isConfigured() || ticker === '') return empty;
    const asOfEtDate = getMarketParts(Math.floor(now / 1_000), 'EQUITY').dateKey;
    const cached = this.v22HistoryCache.get(ticker);
    const visible = cached !== undefined && cached.history.fetchedAtMs <= now && cached.asOfEtDate <= asOfEtDate;
    if (visible && now < cached.retryAfterMs) return cached.history;
    if (!forceRefresh && visible && cached.retryAfterMs === 0 && cached.asOfEtDate === asOfEtDate
        && now - cached.history.fetchedAtMs < ORATS_V22_HISTORY_TTL_MS) return cached.history;
    const inFlight = this.v22HistoryInFlight.get(ticker);
    if (inFlight !== undefined) return inFlight;

    const request = Promise.all([
      this.fetchV22HistoryRows('/hist/cores', ticker, now, asOfEtDate),
      this.fetchV22HistoryRows('/hist/summaries', ticker, now, asOfEtDate),
    ]).then(([cores, summaries]) => {
      const fetchedAtMs = this.deps.nowMsFn();
      const rows = mergeV22History(cores.rows, summaries.rows);
      const complete = rows.some(row => [row.orIvXern20dDec, row.contango, row.rSlp30, row.skewing].every(Number.isFinite));
      const lastGood = complete ? { fetchedAtMs, rows } : visible ? cached.lastGood : undefined;
      const history = lastGood ?? { fetchedAtMs, rows };
      const retryAfterMs = complete ? 0
        : Math.max(cores.retryAfterMs, summaries.retryAfterMs, fetchedAtMs + ORATS_V22_RETRY_MS);
      this.v22HistoryCache.set(ticker, { asOfEtDate, history, lastGood, retryAfterMs });
      if (this.v22HistoryCache.size > 256) {
        const oldest = this.v22HistoryCache.keys().next().value;
        if (oldest !== undefined) this.v22HistoryCache.delete(oldest);
      }
      return history;
    }).finally(() => this.v22HistoryInFlight.delete(ticker));
    this.v22HistoryInFlight.set(ticker, request);
    return request;
  }

  public async fetchHybridSurface(
    input: FetchOratsHybridInput,
  ): Promise<OratsHybridSurfacePayload> {
    const ticker = input.ticker.trim().toUpperCase();
    const nowMs = this.deps.nowMsFn();
    const receivedAtUtcSecOnEntry = Math.floor(nowMs / 1000);

    if (this.deps.apiKey === null) {
      return {
        status: 'UNAVAILABLE',
        source: 'ORATS_DELAYED_CORE',
        ticker,
        asOfUtcSec: Number.NaN, receivedAtUtcSec: receivedAtUtcSecOnEntry, providerTradeDate: null, healthStatus: 'UNAVAILABLE',
        reason: 'ORATS_API_KEY_NOT_CONFIGURED',
        massiveSpotPrice: input.massiveSpotPrice,
        massiveSpotSourceMode: input.massiveSpotSourceMode,
        yangZhangAdrVol: input.yangZhangAdrVol,
      };
    }

    const cached = this.surfaceCache.get(ticker);
    if (!input.forceRefresh && this.endpoints.cores.ok && this.endpoints.strikes.ok && cached !== undefined && nowMs - cached.fetchedAtMs < this.deps.cacheTtlMs) {
      return {
        ...cached.payload,
        massiveSpotPrice: input.massiveSpotPrice,
        massiveSpotSourceMode: input.massiveSpotSourceMode,
        yangZhangAdrVol: input.yangZhangAdrVol,
      };
    }

    // Each request classifies its own transport, JSON and schema failures.
    const results = await Promise.allSettled([this.fetchEndpoint('cores', ticker), this.fetchEndpoint('strikes', ticker)]);
    const resultFor = (result: (typeof results)[number], endpoint: OratsEndpoint) => {
      if (result.status === 'fulfilled') return result.value;
      const now = this.deps.nowMsFn();
      const health = recordEndpointOutcome(this.endpoints[endpoint], {
        httpStatus: null, errorKind: 'NETWORK_ERROR', asOf: null, providerTradeDate: null, payloadState: 'ERROR',
      }, nowMs, now, this.jitterUnit);
      this.endpoints[endpoint] = health;
      return { rows: [], health };
    };
    const cores = resultFor(results[0], 'cores');
    const strikes = resultFor(results[1], 'strikes');
    const endpoints = { ...this.endpoints, cores: cores.health, strikes: strikes.health };
    const receivedMs = this.deps.nowMsFn();
    const receivedAtUtcSec = Math.floor(receivedMs / 1000);
    const coreRow = cores.rows[0];
    const failure = !cores.health.ok ? cores.health : !strikes.health.ok ? strikes.health : null;
    const reason = failure?.errorMessage ?? 'ORATS_INVALID_SCHEMA';
    const lastHealthy = this.surfaceCache.get(ticker);
    if (failure && lastHealthy) {
      this.servingStale.add(failure.endpoint);
      return { ...lastHealthy.payload, status: 'STALE_CACHE', healthStatus: 'STALE_CACHE', dataProvenance: 'STALE_CACHE',
        surfaceCompleteness: 'STALE_CACHE_SERVED', stale: true, endpoints, reason, receivedAtUtcSec,
        cacheAgeMs: receivedMs - lastHealthy.fetchedAtMs };
    }
    if (coreRow === undefined) return {
      status: 'UNAVAILABLE', healthStatus: 'UNAVAILABLE', source: 'ORATS_DELAYED_CORE', dataProvenance: 'UNAVAILABLE', ticker,
      asOfUtcSec: Number.NaN, receivedAtUtcSec, providerTradeDate: null, tradeDateVerified: false, endpoints, reason,
      massiveSpotPrice: input.massiveSpotPrice, massiveSpotSourceMode: input.massiveSpotSourceMode, yangZhangAdrVol: input.yangZhangAdrVol,
    };
    const tradeDate = cores.health.providerTradeDate;
    const exErnIv20d = readVol(coreRow, 'exErnIv20d');
    const operational: OratsHybridSurfaceOperational = {
      status: 'OPERATIONAL', healthStatus: 'OPERATIONAL', source: 'ORATS_DELAYED_CORE', ticker,
      tradeDate, providerTradeDate: tradeDate, tradeDateVerified: tradeDate !== null, providerUpdatedAtUtcSec: cores.health.asOf,
      asOfUtcSec: cores.health.asOf ?? Number.NaN, receivedAtUtcSec, endpoints, stale: false, dataProvenance: 'LIVE',
      surfaceCompleteness: strikes.rows.length ? 'COMPLETE' : 'EMPTY_STRIKES_VALID',
      stockPrice: readNum(coreRow, 'stockPrice'),
      massiveSpotPrice: input.massiveSpotPrice,
      massiveSpotSourceMode: input.massiveSpotSourceMode,
      smvVol: readVol(coreRow, 'smvVol'),
      iv10d: readVol(coreRow, 'iv10d'),
      iv20d: readVol(coreRow, 'iv20d'),
      iv30d: readVol(coreRow, 'iv30d'),
      iv60d: readVol(coreRow, 'iv60d'),
      iv90d: readVol(coreRow, 'iv90d'),
      iv6m: readVol(coreRow, 'iv6m'),
      iv1y: readVol(coreRow, 'iv1y'),
      exErnIv10d: readVol(coreRow, 'exErnIv10d'),
      exErnIv20d: Number.isFinite(exErnIv20d) ? exErnIv20d : readVol(coreRow, 'orIvXern20d'),
      exErnIv30d: readVol(coreRow, 'exErnIv30d'),
      exErnIv60d: readVol(coreRow, 'exErnIv60d'),
      exErnIv90d: readVol(coreRow, 'exErnIv90d'),
      fwd30_20: readVol(coreRow, 'fwd30_20'),
      fwd60_30: readVol(coreRow, 'fwd60_30'),
      fwd90_60: readVol(coreRow, 'fwd90_60'),
      impliedMove: readVol(coreRow, 'impliedMove'),
      annIdiv: readNum(coreRow, 'annIdiv'),
      impliedNextDiv: readNum(coreRow, 'impliedNextDiv'),
      borrow30: normalizeOratsSignedRateToDecimal(readNum(coreRow, 'borrow30')),
      yieldRate: readVol(coreRow, 'yieldRate'),
      yangZhangAdrVol: input.yangZhangAdrVol,
      strikes: strikes.rows.map(parseOratsStrikeRow).filter((row): row is OratsSurfaceStrikeRow => row !== null),
      reason: null,
    };

    if (failure) return { ...operational, status: 'PARTIAL_FAILURE', healthStatus: 'PARTIAL_FAILURE', reason,
      dataProvenance: 'LIVE_PARTIAL', surfaceCompleteness: !strikes.health.ok ? 'INCOMPLETE_STRIKES_ERROR' : 'UNVERIFIED_DATE' };
    const healthy = { ...operational, cachedAtUtcSec: receivedAtUtcSec };
    this.surfaceCache.set(ticker, { fetchedAtMs: receivedMs, payload: healthy });
    return healthy;
  }

  private async fetchJsonWithTierFallback(
    livePath: string,
    delayedPath: string | null,
    params: Readonly<Record<string, string>>,
    trackLiveTier = true,
  ): Promise<{
    readonly ok: boolean;
    readonly status: number | null;
    readonly effectiveTier: OratsEffectiveTier | null;
    readonly quota: OratsQuotaTelemetry;
    readonly json: unknown;
    readonly reason: string | null;
  }> {
    const buildUrl = (path: string): string => {
      const url = new URL(`${this.deps.baseUrl}${path}`);
      url.searchParams.set('token', this.deps.apiKey ?? '');
      for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, v);
      }
      return url.href;
    };

    const callSingle = async (path: string) => {
      try {
        const resp = await this.timedFetch(buildUrl(path), 10_000);
        const quota = extractQuotaTelemetry(resp.headers);
        if (!resp.ok) {
          return {
            ok: false,
            status: resp.status,
            quota,
            json: null,
            reason: resp.status === 429 ? 'HTTP_429' : resp.status >= 500 ? 'HTTP_5XX' : `HTTP_${String(resp.status)}`,
          };
        }
        try {
          const json = await resp.json();
          return { ok: true, status: resp.status, quota, json, reason: null };
        } catch {
          return { ok: false, status: resp.status, quota, json: null, reason: 'INVALID_JSON' };
        }
      } catch (err) {
        const reason = err instanceof Error && err.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR';
        return {
          ok: false,
          status: null,
          quota: this.latestQuota,
          json: null,
          reason,
        };
      }
    };

    const first = await callSingle(livePath);
    if (first.ok) {
      if (trackLiveTier) {
        this.latestEffectiveTier = 'LIVE';
      }
      return { ...first, effectiveTier: 'LIVE' };
    }
    if (delayedPath !== null && (first.status === 403 || first.status === 404)) {
      const second = await callSingle(delayedPath);
      if (trackLiveTier && second.ok) {
        this.latestEffectiveTier = 'DELAYED';
      }
      return {
        ...second,
        effectiveTier: second.ok ? 'DELAYED' : null,
      };
    }
    return { ...first, effectiveTier: null };
  }

  /**
   * Velocity 1 (`ORATS LIVE` ~3-12s, decimal scale): single-ticker summary with explicit fallback
   * to `/datav2/summaries` ONLY on HTTP 403/404. Rejects multi-ticker strings cleanly.
   */
  public async fetchLiveSummary(
    rawTicker: string,
    forceRefresh = false,
  ): Promise<OratsLiveSummaryPayload> {
    const ticker = rawTicker.trim().toUpperCase();
    const nowMs = this.deps.nowMsFn();
    const receivedAtUtcSec = Math.floor(nowMs / 1_000);

    if (this.deps.apiKey === null) {
      return {
        status: 'UNAVAILABLE',
        ticker,
        effectiveTier: null,
        row: null,
        quota: this.latestQuota,
        receivedAtUtcSec,
        reason: 'ORATS_API_KEY_NOT_CONFIGURED',
      };
    }
    if (!SINGLE_TICKER_RE.test(ticker)) {
      return {
        status: 'UNAVAILABLE',
        ticker,
        effectiveTier: null,
        row: null,
        quota: this.latestQuota,
        receivedAtUtcSec,
        reason: 'INVALID_SINGLE_TICKER',
      };
    }

    if (!forceRefresh) {
      const cached = this.liveSummaryCache.get(ticker);
      if (cached !== undefined && nowMs - cached.fetchedAtMs < this.deps.liveCacheTtlMs) {
        return {
          ...cached.payload,
          cachedAtUtcSec: Math.floor(cached.fetchedAtMs / 1_000),
          cacheAgeMs: nowMs - cached.fetchedAtMs,
        };
      }
    }

    const res = await this.fetchJsonWithTierFallback('/live/summaries', '/summaries', { ticker });
    const doneMs = this.deps.nowMsFn();
    const doneSec = Math.floor(doneMs / 1_000);
    if (!res.ok || res.effectiveTier === null) {
      return {
        status: 'UNAVAILABLE',
        ticker,
        effectiveTier: res.effectiveTier,
        row: null,
        quota: res.quota,
        receivedAtUtcSec: doneSec,
        reason: res.reason ?? 'ORATS_LIVE_SUMMARY_ERROR',
      };
    }

    const rows = extractStrictOratsRows(
      res.json,
      (row) => row['ticker'] === undefined || readStr(row, 'ticker').toUpperCase() === ticker,
    );
    const raw = rows?.[0];
    if (raw === undefined) {
      return {
        status: 'UNAVAILABLE',
        ticker,
        effectiveTier: res.effectiveTier,
        row: null,
        quota: res.quota,
        receivedAtUtcSec: doneSec,
        reason: 'ORATS_LIVE_SUMMARY_EMPTY_OR_INVALID',
      };
    }

    const readRate = (key: string): number => readNum(raw, key);
    const readIv = (key: string): number => readVol(raw, key);
    const betaVal = resolveBetaToSpy(raw);

    const parsed: OratsLiveSummaryRow = {
      ticker,
      tradeDate: parseOratsTradeDate(raw['tradeDate']),
      updatedAtUtcSec: parseOratsUpdatedAtUtcSec(raw['updatedAt']),
      stockPrice: readNum(raw, 'stockPrice'),
      smvVol: readIv('smvVol'),
      iv10d: readIv('iv10d'),
      iv20d: readIv('iv20d'),
      iv30d: readIv('iv30d'),
      iv60d: readIv('iv60d'),
      iv90d: readIv('iv90d'),
      exErnIv30d: readIv('exErnIv30d'),
      riskFree30: readRate('riskFree30'),
      yieldRate: readRate('yieldRate'),
      impliedMove: readIv('impliedMove'),
      contango: readNum(raw, 'contango'),
      betaToSpy: betaVal,
    };

    const payload: OratsLiveSummaryPayload = {
      status: 'OPERATIONAL',
      ticker,
      effectiveTier: res.effectiveTier,
      row: parsed,
      quota: res.quota,
      providerTradeDate: parsed.tradeDate,
      providerUpdatedAtUtcSec: parsed.updatedAtUtcSec,
      receivedAtUtcSec: doneSec,
      cachedAtUtcSec: doneSec,
      stale: false,
      reason: null,
    };
    this.liveSummaryCache.set(ticker, { fetchedAtMs: doneMs, payload });
    return payload;
  }

  /**
   * Velocity 1 (`ORATS LIVE` ~3-12s, decimal scale): single-ticker strikes chain with
   * OI, volume, `smvVol`, `riskFree30` and `yieldRate`, falling back to `/datav2/strikes`
   * strictly on HTTP 403/404.
   */
  public async fetchLiveStrikes(
    rawTicker: string,
    forceRefresh = false,
  ): Promise<OratsLiveStrikesPayload> {
    const ticker = rawTicker.trim().toUpperCase();
    const nowMs = this.deps.nowMsFn();
    const receivedAtUtcSec = Math.floor(nowMs / 1_000);

    if (this.deps.apiKey === null) {
      return {
        status: 'UNAVAILABLE',
        ticker,
        effectiveTier: null,
        rows: [],
        quota: this.latestQuota,
        receivedAtUtcSec,
        reason: 'ORATS_API_KEY_NOT_CONFIGURED',
      };
    }
    if (!SINGLE_TICKER_RE.test(ticker)) {
      return {
        status: 'UNAVAILABLE',
        ticker,
        effectiveTier: null,
        rows: [],
        quota: this.latestQuota,
        receivedAtUtcSec,
        reason: 'INVALID_SINGLE_TICKER',
      };
    }

    if (!forceRefresh) {
      const cached = this.liveStrikesCache.get(ticker);
      if (cached !== undefined && nowMs - cached.fetchedAtMs < this.deps.liveCacheTtlMs) {
        return {
          ...cached.payload,
          cachedAtUtcSec: Math.floor(cached.fetchedAtMs / 1_000),
          cacheAgeMs: nowMs - cached.fetchedAtMs,
        };
      }
    }

    const res = await this.fetchJsonWithTierFallback('/live/strikes', '/strikes', { ticker });
    const doneMs = this.deps.nowMsFn();
    const doneSec = Math.floor(doneMs / 1_000);
    if (!res.ok || res.effectiveTier === null) {
      return {
        status: 'UNAVAILABLE',
        ticker,
        effectiveTier: res.effectiveTier,
        rows: [],
        quota: res.quota,
        receivedAtUtcSec: doneSec,
        reason: res.reason ?? 'ORATS_LIVE_STRIKES_ERROR',
      };
    }

    const rawRows = extractStrictOratsRows(
      res.json,
      (row) => row['ticker'] === undefined || readStr(row, 'ticker').toUpperCase() === ticker,
    );
    if (rawRows === null) {
      return {
        status: 'UNAVAILABLE',
        ticker,
        effectiveTier: res.effectiveTier,
        rows: [],
        quota: res.quota,
        receivedAtUtcSec: doneSec,
        reason: 'ORATS_LIVE_STRIKES_INVALID_SCHEMA',
      };
    }

    const rows: OratsLiveStrikeRow[] = [];
    for (const row of rawRows) {
      const strike = readNum(row, 'strike');
      const expirDate = readStr(row, 'expirDate');
      const dte = readNum(row, 'dte');
      if (!Number.isFinite(strike) || strike <= 0 || expirDate === '' || !Number.isFinite(dte)) {
        continue;
      }
      const readIv = (k: string) => readVol(row, k);
      const readRate = (k: string) => readNum(row, k);
      const rf = Number.isFinite(readRate('riskFree30'))
        ? readRate('riskFree30')
        : readRate('iRate');
      rows.push({
        strike,
        expirDate,
        dte,
        smvVol: readIv('smvVol'),
        callValue: readNum(row, 'callValue'),
        putValue: readNum(row, 'putValue'),
        callMidIv: readIv('callMidIv'),
        putMidIv: readIv('putMidIv'),
        delta: readNum(row, 'delta'),
        gamma: readNum(row, 'gamma'),
        theta: readNum(row, 'theta'),
        vega: readNum(row, 'vega'),
        callOpenInterest: readNum(row, 'callOpenInterest'),
        putOpenInterest: readNum(row, 'putOpenInterest'),
        callVolume: readNum(row, 'callVolume'),
        putVolume: readNum(row, 'putVolume'),
        riskFree30: rf,
        yieldRate: readRate('yieldRate'),
        stockPrice: readNum(row, 'stockPrice'),
        callBidPrice: readNum(row, 'callBidPrice'),
        callAskPrice: readNum(row, 'callAskPrice'),
        putBidPrice: readNum(row, 'putBidPrice'),
        putAskPrice: readNum(row, 'putAskPrice'),
        updatedAtUtcSec: parseOratsUpdatedAtUtcSec(row['updatedAt']),
      });
    }

    const payload: OratsLiveStrikesPayload = {
      status: 'OPERATIONAL',
      ticker,
      effectiveTier: res.effectiveTier,
      rows,
      quota: res.quota,
      providerTradeDate: parseOratsTradeDate(rawRows[0]?.['tradeDate']),
      receivedAtUtcSec: doneSec,
      cachedAtUtcSec: doneSec,
      stale: false,
      reason: null,
    };
    this.liveStrikesCache.set(ticker, { fetchedAtMs: doneMs, payload });
    return payload;
  }

  /**
   * Velocity 1 (`GET /datav2/live/strikes/options?tickers=...`):
   * Automatically splits requests into 2 separate queries (Calls vs Puts) whenever both a Call
   * and a Put appear on the same `(expirDate, strike)` (prevents the ORATS bug that drops Calls in straddles/iron butterflies).
   */
  public async fetchLiveOptionQuotesByOcc(
    rawTickers: readonly string[],
    forceRefresh = false,
  ): Promise<OratsLiveOptionQuotesPayload> {
    const nowMs = this.deps.nowMsFn();
    const receivedAtUtcSec = Math.floor(nowMs / 1_000);
    if (this.deps.apiKey === null) {
      return {
        status: 'UNAVAILABLE',
        effectiveTier: null,
        splitCollisionDetected: false,
        requestsIssued: 0,
        quotesByOcc: {},
        rows: [],
        quota: this.latestQuota,
        receivedAtUtcSec,
        reason: 'ORATS_API_KEY_NOT_CONFIGURED',
      };
    }

    const normalizedList: Array<{
      readonly compactSymbol: string;
      readonly underlying: string;
      readonly expirDate: string;
      readonly strikeMicros: bigint;
      readonly optionType: 'C' | 'P';
    }> = [];
    const seenOcc = new Set<string>();
    for (const raw of rawTickers) {
      const stripped = raw.trim().toUpperCase().replace(/^O:/, '');
      const parsed = parseOccSymbol(stripped);
      if (parsed === null || seenOcc.has(parsed.compactSymbol)) continue;
      seenOcc.add(parsed.compactSymbol);
      normalizedList.push({
        compactSymbol: parsed.compactSymbol,
        underlying: parsed.underlying,
        expirDate: parsed.expiration,
        strikeMicros: parsed.strikeMicros,
        optionType: parsed.optionType,
      });
    }

    if (normalizedList.length === 0) {
      return {
        status: 'UNAVAILABLE',
        effectiveTier: null,
        splitCollisionDetected: false,
        requestsIssued: 0,
        quotesByOcc: {},
        rows: [],
        quota: this.latestQuota,
        receivedAtUtcSec,
        reason: 'INVALID_OCC_TICKERS',
      };
    }

    if (!forceRefresh) {
      const cachedRows: OratsLiveOptionQuoteRow[] = [];
      let allCached = true;
      for (const item of normalizedList) {
        const hit = this.liveOptionQuoteCache.get(item.compactSymbol);
        if (hit === undefined || nowMs - hit.fetchedAtMs >= this.deps.liveCacheTtlMs) {
          allCached = false;
          break;
        }
        cachedRows.push(hit.row);
      }
      if (allCached) {
        const byOcc: Record<string, OratsLiveOptionQuoteRow> = {};
        for (const r of cachedRows) byOcc[r.occSymbol] = r;
        return {
          status: 'OPERATIONAL',
          effectiveTier: this.latestEffectiveTier,
          splitCollisionDetected: false,
          requestsIssued: 0,
          quotesByOcc: byOcc,
          rows: cachedRows,
          quota: this.latestQuota,
          receivedAtUtcSec,
          stale: false,
          reason: null,
        };
      }
    }

    const pairSides = new Map<string, Set<'C' | 'P'>>();
    for (const item of normalizedList) {
      const key = `${item.underlying}|${item.expirDate}|${item.strikeMicros.toString()}`;
      const set = pairSides.get(key) ?? new Set<'C' | 'P'>();
      set.add(item.optionType);
      pairSides.set(key, set);
    }
    const splitCollisionDetected = [...pairSides.values()].some(
      (s) => s.has('C') && s.has('P'),
    );

    const batches: readonly (readonly typeof normalizedList[number][])[] = splitCollisionDetected
      ? [
          normalizedList.filter((x) => x.optionType === 'C'),
          normalizedList.filter((x) => x.optionType === 'P'),
        ].filter((b) => b.length > 0)
      : [normalizedList];

    const responses = await Promise.all(
      batches.map((batch) =>
        this.fetchJsonWithTierFallback('/live/strikes/options', '/strikes/options', {
          tickers: batch.map((b) => b.compactSymbol).join(','),
        }),
      ),
    );

    const doneMs = this.deps.nowMsFn();
    const doneSec = Math.floor(doneMs / 1_000);
    const byOcc: Record<string, OratsLiveOptionQuoteRow> = {};
    const rows: OratsLiveOptionQuoteRow[] = [];
    let effectiveTier: OratsEffectiveTier | null = null;
    let lastQuota = this.latestQuota;
    let failures = 0;
    let lastError: string | null = null;

    for (const res of responses) {
      lastQuota = res.quota;
      if (res.effectiveTier !== null) effectiveTier = res.effectiveTier;
      if (!res.ok || res.effectiveTier === null) {
        failures += 1;
        lastError = res.reason ?? 'ORATS_LIVE_OPTION_QUOTES_ERROR';
        continue;
      }
      const parsedRows = extractStrictOratsRows(res.json, (row) => {
        const occ = readStr(row, 'optionSymbol') || readStr(row, 'occSymbol') || readStr(row, 'ticker');
        return occ.length > 0 || Number.isFinite(readNum(row, 'strike'));
      });
      if (parsedRows === null) {
        failures += 1;
        lastError = 'ORATS_LIVE_OPTION_QUOTES_INVALID_SCHEMA';
        continue;
      }

      for (const row of parsedRows) {
        const rawSym = (readStr(row, 'optionSymbol') || readStr(row, 'occSymbol')).replace(/^O:/i, '').toUpperCase();
        const occParsed = parseOccSymbol(rawSym);
        const strike = readNum(row, 'strike');
        const expirDate = readStr(row, 'expirDate') || occParsed?.expiration || '';
        const tickerSym = (readStr(row, 'ticker') || occParsed?.underlying || '').toUpperCase();
        const optTypeRaw = readStr(row, 'putCall').toUpperCase() || readStr(row, 'optionType').toUpperCase();
        const inferredSide: 'C' | 'P' | null =
          occParsed?.optionType ??
          (optTypeRaw === 'C' || optTypeRaw === 'CALL'
            ? 'C'
            : optTypeRaw === 'P' || optTypeRaw === 'PUT'
              ? 'P'
              : null);
        if (rawSym === '' || inferredSide === null) continue;

        const readIv = (k: string) => readVol(row, k);
        const readRate = (k: string) => readNum(row, k);
        const smvVol = readIv('smvVol');
        const midIvDirect = readIv('midIv');
        const sideMidIv = readIv(inferredSide === 'C' ? 'callMidIv' : 'putMidIv');
        const iv = Number.isFinite(midIvDirect)
          ? midIvDirect
          : Number.isFinite(sideMidIv)
            ? sideMidIv
            : smvVol;
        const optValueDirect = readNum(row, 'optValue');
        const sideOptValue = readNum(row, inferredSide === 'C' ? 'callValue' : 'putValue');
        const rfRaw = readRate('riskFree30');
        const riskFree30 = Number.isFinite(rfRaw) ? rfRaw : readRate('iRate');
        const quoteRow: OratsLiveOptionQuoteRow = {
          occSymbol: rawSym,
          ticker: tickerSym,
          expirDate,
          strike: Number.isFinite(strike) ? strike : occParsed ? Number(occParsed.strikeMicros) / 1e6 : Number.NaN,
          optionType: inferredSide,
          dte: readNum(row, 'dte'),
          smvVol,
          iv,
          bidPrice: readNum(
            row,
            inferredSide === 'C'
              ? (row['callBidPrice'] !== undefined ? 'callBidPrice' : 'bidPrice')
              : (row['putBidPrice'] !== undefined ? 'putBidPrice' : 'bidPrice'),
          ),
          askPrice: readNum(
            row,
            inferredSide === 'C'
              ? (row['callAskPrice'] !== undefined ? 'callAskPrice' : 'askPrice')
              : (row['putAskPrice'] !== undefined ? 'putAskPrice' : 'askPrice'),
          ),
          theoreticalValue: Number.isFinite(optValueDirect) ? optValueDirect : sideOptValue,
          delta: readNum(row, 'delta'),
          gamma: readNum(row, 'gamma'),
          theta: readNum(row, 'theta'),
          vega: readNum(row, 'vega'),
          openInterest: readNum(
            row,
            inferredSide === 'C'
              ? (row['callOpenInterest'] !== undefined ? 'callOpenInterest' : 'openInterest')
              : (row['putOpenInterest'] !== undefined ? 'putOpenInterest' : 'openInterest'),
          ),
          volume: readNum(
            row,
            inferredSide === 'C'
              ? (row['callVolume'] !== undefined ? 'callVolume' : 'volume')
              : (row['putVolume'] !== undefined ? 'putVolume' : 'volume'),
          ),
          riskFree30,
          yieldRate: readRate('yieldRate'),
          stockPrice: readNum(row, 'stockPrice'),
          updatedAtUtcSec: parseOratsUpdatedAtUtcSec(row['updatedAt']),
        };
        byOcc[rawSym] = quoteRow;
        rows.push(quoteRow);
        this.liveOptionQuoteCache.set(rawSym, { fetchedAtMs: doneMs, row: quoteRow });
      }
    }

    if (failures === responses.length) {
      return {
        status: 'UNAVAILABLE',
        effectiveTier,
        splitCollisionDetected,
        requestsIssued: responses.length,
        quotesByOcc: {},
        rows: [],
        quota: lastQuota,
        receivedAtUtcSec: doneSec,
        reason: lastError ?? 'ORATS_LIVE_OPTION_QUOTES_ERROR',
      };
    }

    return {
      status: failures > 0 ? 'PARTIAL_FAILURE' : 'OPERATIONAL',
      effectiveTier,
      splitCollisionDetected,
      requestsIssued: responses.length,
      quotesByOcc: byOcc,
      rows,
      quota: lastQuota,
      receivedAtUtcSec: doneSec,
      stale: false,
      reason: failures > 0 ? lastError : null,
    };
  }

  /**
   * Velocity 2 (Radar batch, `~60s` TTL): fetches `/datav2/ivrank?ticker=A,B,...` across N symbols
   * in a single HTTP request, converting `iv` strictly to decimal (`/ 100`) and keeping rank/pct in `[0, 100]`.
   */
  public async fetchBatchIvRank(
    rawTickers: readonly string[],
    forceRefresh = false,
  ): Promise<OratsBatchIvRankPayload> {
    const tickers = [...new Set(rawTickers.map((t) => t.trim().toUpperCase()).filter((t) => SINGLE_TICKER_RE.test(t)))].sort();
    const nowMs = this.deps.nowMsFn();
    if (this.deps.apiKey === null) {
      return {
        status: 'UNAVAILABLE',
        fetchedAtMs: nowMs,
        rows: [],
        byTicker: {},
        quota: this.latestQuota,
        reason: 'ORATS_API_KEY_NOT_CONFIGURED',
      };
    }
    if (tickers.length === 0) {
      return {
        status: 'UNAVAILABLE',
        fetchedAtMs: nowMs,
        rows: [],
        byTicker: {},
        quota: this.latestQuota,
        reason: 'EMPTY_BATCH_TICKERS',
      };
    }
    const cacheKey = tickers.join(',');
    if (!forceRefresh) {
      const cached = this.batchIvRankCache.get(cacheKey);
      if (cached !== undefined && nowMs - cached.fetchedAtMs < this.deps.batchCacheTtlMs) {
        return cached.payload;
      }
    }

    const res = await this.fetchJsonWithTierFallback('/ivrank', null, { ticker: cacheKey }, false);
    const doneMs = this.deps.nowMsFn();
    if (!res.ok) {
      return {
        status: 'UNAVAILABLE',
        fetchedAtMs: doneMs,
        rows: [],
        byTicker: {},
        quota: res.quota,
        reason: res.reason ?? 'ORATS_BATCH_IVRANK_ERROR',
      };
    }

    const rawRows = extractStrictOratsRows(res.json, (row) => readStr(row, 'ticker') !== '');
    if (rawRows === null) {
      return {
        status: 'UNAVAILABLE',
        fetchedAtMs: doneMs,
        rows: [],
        byTicker: {},
        quota: res.quota,
        reason: 'ORATS_BATCH_IVRANK_INVALID_SCHEMA',
      };
    }

    const rows: OratsBatchIvRankRow[] = [];
    const byTicker: Record<string, OratsBatchIvRankRow> = {};
    for (const row of rawRows) {
      const sym = readStr(row, 'ticker').toUpperCase();
      if (sym === '') continue;
      const parsed: OratsBatchIvRankRow = {
        ticker: sym,
        tradeDate: parseOratsTradeDate(row['tradeDate']),
        iv: readPctDecimalStrict(row, 'iv', false),
        ivRank1m: readNum(row, 'ivRank1m'),
        ivPct1m: readNum(row, 'ivPct1m'),
        ivRank1y: readNum(row, 'ivRank1y'),
        ivPct1y: readNum(row, 'ivPct1y'),
        updatedAtUtcSec: parseOratsUpdatedAtUtcSec(row['updatedAt']),
      };
      rows.push(parsed);
      byTicker[sym] = parsed;
    }

    const payload: OratsBatchIvRankPayload = {
      status: 'OPERATIONAL',
      fetchedAtMs: doneMs,
      rows,
      byTicker,
      quota: res.quota,
      reason: null,
    };
    this.batchIvRankCache.set(cacheKey, { fetchedAtMs: doneMs, payload });
    return payload;
  }

  /**
   * Velocity 2 (Radar batch, `~60s` TTL): fetches `/datav2/cores?ticker=A,B,...` across N symbols
   * in 1 call, dividing all `% x 100` vols/rates strictly by `100` and sanitizing `'0000-00-00' -> null`.
   */
  public async fetchBatchCores(
    rawTickers: readonly string[],
    forceRefresh = false,
  ): Promise<OratsBatchCoresPayload> {
    const tickers = [...new Set(rawTickers.map((t) => t.trim().toUpperCase()).filter((t) => SINGLE_TICKER_RE.test(t)))].sort();
    const nowMs = this.deps.nowMsFn();
    if (this.deps.apiKey === null) {
      return {
        status: 'UNAVAILABLE',
        fetchedAtMs: nowMs,
        rows: [],
        byTicker: {},
        quota: this.latestQuota,
        reason: 'ORATS_API_KEY_NOT_CONFIGURED',
      };
    }
    if (tickers.length === 0) {
      return {
        status: 'UNAVAILABLE',
        fetchedAtMs: nowMs,
        rows: [],
        byTicker: {},
        quota: this.latestQuota,
        reason: 'EMPTY_BATCH_TICKERS',
      };
    }
    const cacheKey = tickers.join(',');
    if (!forceRefresh) {
      const cached = this.batchCoresCache.get(cacheKey);
      if (cached !== undefined && nowMs - cached.fetchedAtMs < this.deps.batchCacheTtlMs) {
        return cached.payload;
      }
    }

    const res = await this.fetchJsonWithTierFallback('/cores', null, { ticker: cacheKey }, false);
    const doneMs = this.deps.nowMsFn();
    if (!res.ok) {
      return {
        status: 'UNAVAILABLE',
        fetchedAtMs: doneMs,
        rows: [],
        byTicker: {},
        quota: res.quota,
        reason: res.reason ?? 'ORATS_BATCH_CORES_ERROR',
      };
    }

    const rawRows = extractStrictOratsRows(res.json, (row) => readStr(row, 'ticker') !== '');
    if (rawRows === null) {
      return {
        status: 'UNAVAILABLE',
        fetchedAtMs: doneMs,
        rows: [],
        byTicker: {},
        quota: res.quota,
        reason: 'ORATS_BATCH_CORES_INVALID_SCHEMA',
      };
    }

    const rows: OratsBatchCoreRow[] = [];
    const byTicker: Record<string, OratsBatchCoreRow> = {};
    for (const row of rawRows) {
      const sym = readStr(row, 'ticker').toUpperCase();
      if (sym === '') continue;
      const earnDateRaw = row['nextErn'] !== undefined ? row['nextErn'] : row['earnDate'];
      const daysToNextErn = Number.isFinite(readNum(row, 'daysToNextErn'))
        ? readNum(row, 'daysToNextErn')
        : readNum(row, 'ernDaysTo');
      const betaVal = resolveBetaToSpy(row);

      const parsed: OratsBatchCoreRow = {
        ticker: sym,
        tradeDate: parseOratsTradeDate(row['tradeDate']),
        updatedAtUtcSec: parseOratsUpdatedAtUtcSec(row['updatedAt']),
        stockPrice: readNum(row, 'stockPrice'),
        divDate: parseOratsNullableDate(row['divDate']),
        divAmt: readNum(row, 'divAmt'),
        divFreq: readNum(row, 'divFreq'),
        nextDiv: readNum(row, 'nextDiv'),
        impliedNextDiv: readNum(row, 'impliedNextDiv'),
        earnDate: parseOratsNullableDate(earnDateRaw),
        daysToNextErn,
        iv30d: readPctDecimalStrict(row, 'iv30d', false),
        exErnIv30d: readPctDecimalStrict(row, 'exErnIv30d', false),
        iv10d: readPctDecimalStrict(row, 'iv10d', false),
        contango: readNum(row, 'contango'),
        mktWidthVol: readPctDecimalStrict(row, 'mktWidthVol', false),
        riskFree30: readPctDecimalStrict(row, 'riskFree30', false),
        iRate5wk: readPctDecimalStrict(row, 'iRate5wk', false),
        yieldRate: readPctDecimalStrict(row, 'yieldRate', false),
        borrow30: readPctDecimalStrict(row, 'borrow30', true),
        betaToSpy: betaVal,
      };
      rows.push(parsed);
      byTicker[sym] = parsed;
      this.batchCoreByTicker.set(sym, { fetchedAtMs: doneMs, row: parsed });
    }

    const payload: OratsBatchCoresPayload = {
      status: 'OPERATIONAL',
      fetchedAtMs: doneMs,
      rows,
      byTicker,
      quota: res.quota,
      reason: null,
    };
    this.batchCoresCache.set(cacheKey, { fetchedAtMs: doneMs, payload });
    return payload;
  }
}
