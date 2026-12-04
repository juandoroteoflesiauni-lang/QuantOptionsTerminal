/**
 * P0-1 — Sonda Diagnóstica Empírica Independiente (Tradier WS+REST, Primary/XOMS WS, Data912 REST).
 *
 * Uso CLI:
 *   npx tsx tools/liveFeedDiagnosticProbe.ts --session <label> --duration-min <N> \
 *     [--providers tradier,xoms,data912] [--byma-symbols <lista-separada-por-comas>]
 *
 * Invariantes operativos y de seguridad:
 * - Solo lectura estricta frente a los proveedores y al runtime productivo.
 * - Independiente de procesos, cachés (`.cache/`) y estado mutable de producción.
 * - No modifica `.env` ni expone credenciales, tokens o URLs firmadas en consola, JSONL o `summary.json`.
 * - Escritura incremental JSONL por proveedor/canal sin acumular todos los frames en memoria.
 * - Métricas no calculables representadas como `null` con razón explícita (jamás `0` por ausencia de muestras).
 */

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, writeFileSync, type WriteStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

import { resolveBymaOptionContract } from '../src/core/ggal/bymaContractResolver.js';
import { getBuenosAiresParts } from '../src/core/ggal/types.js';
import { getMarketParts } from '../src/core/sessions.js';
import { parseTradierTimestamp } from '../src/core/temporalFeedIntegrity.js';
import { extractData912HttpTelemetry } from '../src/server/argentinaMarketLoader.js';
import { bootstrapRootEnv } from '../src/server/envBootstrap.js';
import {
  collectBrokerSecretsFromEnv,
  loadPrimaryConfigFromEnv,
  parseMervInstrumentSymbol,
} from '../src/server/primaryRofexLoader.js';
import { formatRedactedError, redactHeaders, redactSecrets } from '../src/server/runtimeCache.js';
import {
  resolveTradierConfig,
  resolveTradierSessionRetryConfig,
  TRADIER_WS_STREAM_FILTERS,
  type TradierConfig,
} from '../src/server/tradierAdapter.js';

export type ProbeProviderId = 'tradier' | 'xoms' | 'data912';

export type HypothesisVerdict = 'SUPPORTED' | 'CONTRADICTED' | 'INCONCLUSIVE' | 'NOT_TESTED';

export type ProbeTerminationReason =
  | 'COMPLETED_DURATION'
  | 'SIGINT'
  | 'SIGTERM'
  | 'NO_PROVIDERS_AVAILABLE'
  | 'FATAL_ERROR';

export interface ProbeCliOptions {
  readonly sessionLabel: string;
  readonly durationMin: number;
  readonly providers: readonly ProbeProviderId[];
  readonly bymaSymbols: readonly string[];
}

export interface ProbeHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly text: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type ProbeHttpFn = (
  url: string,
  init: {
    readonly method: 'GET' | 'POST';
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  },
) => Promise<ProbeHttpResponse>;

export interface ProbeWsSocketLike {
  onOpen: (() => void) | null;
  onMessage: ((text: string) => void) | null;
  onClose: ((code: number, reason: string) => void) | null;
  onError: ((err: unknown) => void) | null;
  send: (payload: string) => void;
  ping: () => void;
  close: (code?: number, reason?: string) => void;
}

export type ProbeWsFactory = (
  url: string,
  headers?: Readonly<Record<string, string>>,
) => ProbeWsSocketLike;

export interface ProbeRuntimeDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly skipEnvBootstrap?: boolean;
  readonly baseOutputDir?: string;
  readonly nowMsFn?: () => number;
  readonly httpFn?: ProbeHttpFn;
  readonly wsFactory?: ProbeWsFactory;
  readonly tradierRestIntervalMs?: number;
  readonly data912PollIntervalMs?: number;
  readonly logFn?: (line: string) => void;
  readonly registerSignals?: boolean;
}

export interface MetricWithReason<T> {
  readonly value: T | null;
  readonly reasonIfNull: string | null;
}

export interface QuantileSummary {
  readonly count: number;
  readonly min: number | null;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly max: number | null;
  readonly reasonIfNull: string | null;
}

export interface HypothesisEvaluation {
  readonly id: string;
  readonly provider: ProbeProviderId;
  readonly statement: string;
  readonly status: HypothesisVerdict;
  readonly sampleSize: number;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly evidenceRecordSeqs: readonly number[];
  readonly limitations: readonly string[];
}

export interface ProbeSummaryReport {
  readonly schemaVersion: 1;
  readonly session: {
    readonly sessionId: string;
    readonly label: string;
    readonly startedAtMs: number;
    readonly startedAtIsoUtc: string;
    readonly endedAtMs: number;
    readonly endedAtIsoUtc: string;
    readonly elapsedMs: number;
    readonly requestedDurationMs: number;
    readonly artStartWallTime: string;
    readonly usEtStartWallTime: string;
    readonly outputDir: string;
    readonly captureFiles: Readonly<Record<string, string>>;
  };
  readonly configuration: {
    readonly requestedProviders: readonly ProbeProviderId[];
    readonly bymaSymbolsOverride: readonly string[];
    readonly tradierSymbols: readonly string[];
    readonly tradierRestIntervalMs: number;
    readonly data912PollIntervalMs: number;
    readonly data912LiveEndpoints: readonly string[];
    readonly data912HistoricalTargets: readonly string[];
    readonly xomsLevel: typeof XOMS_SMD_LEVEL;
    readonly xomsDepth: typeof XOMS_SMD_DEPTH;
  };
  readonly captureQuality: {
    readonly totalRecordsWritten: number;
    readonly recordsByChannel: Readonly<Record<string, number>>;
    readonly wsDisconnectCount: number;
    readonly reconnectAttemptCount: number;
    readonly captureGaps: readonly {
      readonly provider: ProbeProviderId;
      readonly startedAtMs: number;
      readonly endedAtMs: number | null;
      readonly durationMs: number | null;
      readonly reason: string;
    }[];
    readonly rateLimitBackoffs: number;
    readonly skippedOverlappingPolls: number;
  };
  readonly providers: Readonly<
    Record<
      ProbeProviderId,
      {
        readonly requested: boolean;
        readonly configured: boolean;
        readonly started: boolean;
        readonly status: 'NOT_REQUESTED' | 'MISSING_CREDENTIALS' | 'ACTIVE_COMPLETED' | 'DEGRADED_OR_FAILED';
        readonly statusReason: string | null;
        readonly windowStartMs: number | null;
        readonly windowEndMs: number | null;
        readonly observationsTotal: number;
        readonly observationsValid: number;
        readonly observationsInvalidOrMissing: number;
        readonly details: Readonly<Record<string, unknown>>;
      }
    >
  >;
  readonly metrics: {
    readonly tradier: Readonly<Record<string, unknown>> | null;
    readonly xoms: Readonly<Record<string, unknown>> | null;
    readonly data912: Readonly<Record<string, unknown>> | null;
  };
  readonly hypotheses: readonly HypothesisEvaluation[];
  readonly limitations: readonly string[];
  readonly errors: readonly {
    readonly atMs: number;
    readonly provider: ProbeProviderId | 'system';
    readonly phase: string;
    readonly message: string;
  }[];
  readonly terminationReason: ProbeTerminationReason;
}

const VALID_PROVIDERS: readonly ProbeProviderId[] = ['tradier', 'xoms', 'data912'];
const TRADIER_PROBE_SYMBOLS: readonly string[] = ['SPY', 'GGAL', 'MELI'];
const DATA912_LIVE_ENDPOINTS: readonly string[] = [
  '/live/arg_stocks',
  '/live/arg_options',
  '/live/usa_adrs',
];
const XOMS_DEFAULT_SPOT_SYMBOL = 'MERV - XMEV - GGAL - 24hs';
const XOMS_WS_HEARTBEAT_MS = 20_000;
const XOMS_WS_DIAGNOSTIC_LIMIT = 32;
const XOMS_WS_DIAGNOSTIC_TEXT_LIMIT = 192;
// Eco XOMS published Md at level 1 with depth 5. Level 2 opened but sent no Md.
const XOMS_SMD_LEVEL = 1;
const XOMS_SMD_DEPTH = 5;
const XOMS_SMD_ENTRIES: readonly string[] = [
  'BI',
  'OF',
  'LA',
  'OP',
  'CL',
  'SE',
  'HI',
  'LO',
  'NV',
  'OI',
  'EV',
  'TV',
];

const SESSION_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_LABEL_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const MAX_DURATION_MIN = 1_440;
const MAX_RESERVOIR_SAMPLES = 50_000;
const MAX_EVIDENCE_SEQS = 12;
const MAX_RECONNECT_ATTEMPTS = 6;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFiniteNum(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readNonNegNum(value: unknown): number | null {
  const n = readFiniteNum(value);
  return n !== null && n >= 0 ? n : null;
}

function readPosNum(value: unknown): number | null {
  const n = readFiniteNum(value);
  return n !== null && n > 0 ? n : null;
}

export function validateSessionLabel(rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (trimmed === '') {
    throw new Error('Invalid --session label: label must be non-empty');
  }
  if (trimmed.includes('..') || !SESSION_LABEL_RE.test(trimmed) || WINDOWS_RESERVED_LABEL_RE.test(trimmed)) {
    throw new Error(
      `Invalid --session label "${trimmed}": use 1-64 ASCII alphanumeric, '.', '_' or '-' characters without '..' or reserved device names`,
    );
  }
  return trimmed;
}

export function parseProbeCliArgs(argv: readonly string[]): ProbeCliOptions {
  let sessionLabel: string | null = null;
  let durationMin: number | null = null;
  let providers: readonly ProbeProviderId[] = [...VALID_PROVIDERS];
  let bymaSymbols: readonly string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--session') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('Missing value for --session <label>');
      }
      sessionLabel = validateSessionLabel(next);
      i += 1;
    } else if (arg === '--duration-min') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('Missing value for --duration-min <N>');
      }
      const parsed = Number(next);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_DURATION_MIN) {
        throw new Error(`Invalid --duration-min "${next}": must be a finite number in (0, ${String(MAX_DURATION_MIN)}]`);
      }
      durationMin = parsed;
      i += 1;
    } else if (arg === '--providers') {
      const next = argv[i + 1];
      if (next === undefined || next.trim() === '') {
        throw new Error('Missing value for --providers <tradier,xoms,data912>');
      }
      const tokens = next
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t !== '');
      if (tokens.length === 0) {
        throw new Error('Invalid --providers: at least one provider is required');
      }
      const dedup: ProbeProviderId[] = [];
      for (const tok of tokens) {
        if (tok !== 'tradier' && tok !== 'xoms' && tok !== 'data912') {
          throw new Error(`Unknown provider "${tok}" in --providers (allowed: tradier,xoms,data912)`);
        }
        if (!dedup.includes(tok)) dedup.push(tok);
      }
      providers = dedup;
      i += 1;
    } else if (arg === '--byma-symbols') {
      const next = argv[i + 1];
      if (next === undefined || next.trim() === '') {
        throw new Error('Missing value for --byma-symbols <comma-separated-symbols>');
      }
      const clean = next
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
      if (clean.length === 0) {
        throw new Error('Invalid --byma-symbols: list cannot be empty');
      }
      for (const sym of clean) {
        if (/[\r\n\0]/.test(sym)) {
          throw new Error('Invalid control characters in --byma-symbols');
        }
      }
      bymaSymbols = [...new Set(clean)];
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}"`);
    }
  }

  if (sessionLabel === null) {
    throw new Error('Missing required flag --session <label>');
  }
  if (durationMin === null) {
    throw new Error('Missing required flag --duration-min <N>');
  }

  return {
    sessionLabel,
    durationMin,
    providers,
    bymaSymbols,
  };
}

class BoundedNumericSample {
  private readonly values: number[] = [];
  private totalCount = 0;
  private minVal = Number.POSITIVE_INFINITY;
  private maxVal = Number.NEGATIVE_INFINITY;

  public add(value: number): void {
    if (!Number.isFinite(value)) return;
    this.totalCount += 1;
    if (value < this.minVal) this.minVal = value;
    if (value > this.maxVal) this.maxVal = value;
    if (this.values.length < MAX_RESERVOIR_SAMPLES) {
      this.values.push(value);
    } else {
      // Deterministic stride replacement so summary remains reproducible without RNG
      const slot = this.totalCount % MAX_RESERVOIR_SAMPLES;
      this.values[slot] = value;
    }
  }

  public get count(): number {
    return this.totalCount;
  }

  public summarize(emptyReason: string): QuantileSummary {
    if (this.totalCount === 0 || this.values.length === 0) {
      return {
        count: 0,
        min: null,
        p50: null,
        p95: null,
        p99: null,
        max: null,
        reasonIfNull: emptyReason,
      };
    }
    const sorted = [...this.values].sort((a, b) => a - b);
    const pick = (q: number): number | null => {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
      return sorted[idx] ?? null;
    };
    return {
      count: this.totalCount,
      min: this.minVal,
      p50: pick(0.5),
      p95: pick(0.95),
      p99: pick(0.99),
      max: this.maxVal,
      reasonIfNull: null,
    };
  }
}

function collectAllEnvSecrets(env: NodeJS.ProcessEnv, tradierCfg: TradierConfig): string[] {
  const out = new Set<string>(collectBrokerSecretsFromEnv(env));
  if (tradierCfg.accessToken !== null && tradierCfg.accessToken.trim() !== '') {
    out.add(tradierCfg.accessToken.trim());
  }
  for (const [key, val] of Object.entries(env)) {
    if (typeof val !== 'string' || val.trim().length < 4) continue;
    if (/(?:TOKEN|SECRET|PASSWORD|PASS|API[-_]?KEY|DNI|USER|ACCOUNT)/i.test(key)) {
      out.add(val.trim());
    }
  }
  return [...out];
}

function sanitizePayloadValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 8) return '[MAX_DEPTH]';
  if (value === null || value === undefined || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return redactSecrets(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePayloadValue(item, secrets, depth + 1));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:sessionid|authorization|x-auth-token|access_token|token|password|secret|cookie|set-cookie)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizePayloadValue(v, secrets, depth + 1);
      }
    }
    return out;
  }
  return redactSecrets(String(value), secrets);
}

function defaultProbeHttpFn(): ProbeHttpFn {
  return async (url, init) => {
    const timeoutSignal = AbortSignal.timeout(init.timeoutMs);
    const signal =
      init.signal !== undefined ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(url, {
      method: init.method,
      ...(init.headers !== undefined ? { headers: init.headers } : {}),
      signal,
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    return {
      ok: res.ok,
      status: res.status,
      text: await res.text(),
      headers,
    };
  };
}

function defaultProbeWsFactory(): ProbeWsFactory {
  return (url, headers) => {
    const ws = new WebSocket(url, headers !== undefined ? { headers } : undefined);
    const wrapper: ProbeWsSocketLike = {
      onOpen: null,
      onMessage: null,
      onClose: null,
      onError: null,
      send: (payload) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(payload);
        }
      },
      ping: () => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      },
      close: (code, reason) => {
        try {
          ws.close(code ?? 1000, reason ?? 'probe_shutdown');
        } catch {
          // Ignore close errors during teardown
        }
      },
    };
    ws.on('open', () => wrapper.onOpen?.());
    ws.on('message', (data) => {
      let text: string;
      if (typeof data === 'string') {
        text = data;
      } else if (Array.isArray(data)) {
        text = Buffer.concat(data).toString('utf8');
      } else if (Buffer.isBuffer(data)) {
        text = data.toString('utf8');
      } else if (data instanceof ArrayBuffer) {
        text = Buffer.from(data).toString('utf8');
      } else {
        text = Buffer.from(data as Uint8Array).toString('utf8');
      }
      wrapper.onMessage?.(text);
    });
    ws.on('close', (code, reason) => {
      wrapper.onClose?.(
        typeof code === 'number' ? code : 1006,
        Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason),
      );
    });
    ws.on('error', (err) => wrapper.onError?.(err));
    return wrapper;
  };
}

function parseRetryAfterMs(headers: Readonly<Record<string, string>>, nowMs: number): number | null {
  const raw = headers['retry-after'];
  if (raw === undefined || raw.trim() === '') return null;
  const sec = Number(raw.trim());
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(60_000, Math.ceil(sec * 1_000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.min(60_000, dateMs - nowMs);
  }
  return null;
}

class IncrementalJsonlSink {
  private readonly streams = new Map<string, WriteStream>();
  private readonly counts = new Map<string, number>();
  private readonly filePaths = new Map<string, string>();
  private seqCounter = 0;

  public constructor(
    private readonly outputDir: string,
    private readonly sessionId: string,
    private readonly getSecrets: () => readonly string[],
  ) {}

  public write(entry: {
    readonly fileKey: string;
    readonly provider: ProbeProviderId | 'system';
    readonly channel: string;
    readonly symbol: string | null;
    readonly eventType: string;
    readonly receiveTimeMs: number;
    readonly providerEventTimeMs: number | null;
    readonly providerTimeRaw?: string | number | null;
    readonly httpMeta?: Readonly<Record<string, unknown>> | null;
    readonly payload: unknown;
  }): number {
    this.seqCounter += 1;
    const seq = this.seqCounter;
    const secrets = this.getSecrets();
    let stream = this.streams.get(entry.fileKey);
    if (stream === undefined) {
      const filename = `${entry.fileKey}.jsonl`;
      const fullPath = join(this.outputDir, filename);
      stream = createWriteStream(fullPath, { flags: 'wx', encoding: 'utf8' });
      this.streams.set(entry.fileKey, stream);
      this.filePaths.set(entry.fileKey, fullPath);
    }
    const record = {
      sessionId: this.sessionId,
      seq,
      provider: entry.provider,
      channel: redactSecrets(entry.channel, secrets),
      symbol: entry.symbol,
      eventType: entry.eventType,
      receiveTimeMs: entry.receiveTimeMs,
      receiveTimeIsoUtc: new Date(entry.receiveTimeMs).toISOString(),
      providerEventTimeMs: entry.providerEventTimeMs,
      providerTimeRaw:
        typeof entry.providerTimeRaw === 'string'
          ? redactSecrets(entry.providerTimeRaw, secrets)
          : (entry.providerTimeRaw ?? null),
      httpMeta:
        entry.httpMeta !== undefined && entry.httpMeta !== null
          ? sanitizePayloadValue(entry.httpMeta, secrets)
          : null,
      payload: sanitizePayloadValue(entry.payload, secrets),
    };
    stream.write(`${JSON.stringify(record)}\n`);
    this.counts.set(entry.fileKey, (this.counts.get(entry.fileKey) ?? 0) + 1);
    return seq;
  }

  public get totalWritten(): number {
    return this.seqCounter;
  }

  public get countsByFile(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counts.entries());
  }

  public get pathsByFile(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.filePaths.entries());
  }

  public async closeAll(): Promise<void> {
    const closing = [...this.streams.values()].map(
      (stream) =>
        new Promise<void>((resolveStream) => {
          stream.end(() => resolveStream());
        }),
    );
    this.streams.clear();
    await Promise.all(closing);
  }
}

function rateOrNull(
  numerator: number,
  denominator: number,
  emptyReason: string,
): MetricWithReason<number> & { readonly numerator: number; readonly denominator: number } {
  if (denominator <= 0) {
    return { value: null, reasonIfNull: emptyReason, numerator, denominator };
  }
  return { value: numerator / denominator, reasonIfNull: null, numerator, denominator };
}

function pushBoundedSeq(target: number[], seq: number): void {
  if (target.length < MAX_EVIDENCE_SEQS) {
    target.push(seq);
  }
}

export interface ProbeBymaOptionCandidate {
  readonly marketId: string;
  readonly symbol: string;
  readonly expiry: string;
  readonly strike: number;
}

export interface ProbeSelectedBymaProductsResult {
  readonly spotProduct: { readonly marketId: string; readonly symbol: string };
  readonly optionProducts: readonly { readonly marketId: string; readonly symbol: string }[];
  readonly products: readonly { readonly marketId: string; readonly symbol: string }[];
  readonly discoverySource: 'CATALOG_DISCOVERED' | 'SPOT_ONLY_FALLBACK';
  readonly totalCatalogEntries: number;
}

/**
 * Selecciona determinísticamente el producto spot GGAL (respetando el `marketId`
 * real descubierto en `/rest/instruments/all`) y hasta 5 opciones `GFGC*`/`GFGV*`
 * de vencimiento frontal cercanas a `spotPriceRef` (o centradas por índice si
 * no hay precio spot disponible). Función pura sin mutar argumentos.
 */
export function selectProbeBymaProducts(
  rawCatalogEntries: readonly unknown[],
  asOfUtcSec: number,
  spotPriceRef: number | null,
  spotSymbol: string = XOMS_DEFAULT_SPOT_SYMBOL,
): ProbeSelectedBymaProductsResult {
  const spotTargetUpper = spotSymbol.trim().toUpperCase();
  let discoveredSpotMarketId: string | null = null;
  let discoveredSpotSymbol = spotSymbol;

  const candidates: ProbeBymaOptionCandidate[] = [];
  for (const entry of rawCatalogEntries) {
    if (!isRecord(entry)) continue;
    const idNode = isRecord(entry['instrumentId']) ? entry['instrumentId'] : entry;
    const sym = typeof idNode['symbol'] === 'string' ? idNode['symbol'].trim() : '';
    if (sym === '') continue;
    const rawMkt = typeof idNode['marketId'] === 'string' ? idNode['marketId'].trim() : '';
    const mkt = rawMkt !== '' ? rawMkt : 'MERV';

    if (discoveredSpotMarketId === null && sym.toUpperCase() === spotTargetUpper) {
      discoveredSpotMarketId = mkt;
      discoveredSpotSymbol = sym;
    }

    const merv = parseMervInstrumentSymbol(sym);
    if (merv === null || merv.settlement !== '24hs') continue;
    if (!/^GFG[CV]/i.test(merv.ticker)) continue;

    const resolved = resolveBymaOptionContract({
      rawSymbol: merv.ticker,
      asOfUtcSec,
      includeNearExpiry: true,
    });
    if (resolved.contractualExpiry !== null && resolved.strike !== null && resolved.strike > 0) {
      candidates.push({
        marketId: mkt,
        symbol: sym,
        expiry: resolved.contractualExpiry,
        strike: resolved.strike,
      });
    }
  }

  const spotProduct = {
    marketId: discoveredSpotMarketId ?? 'MERV',
    symbol: discoveredSpotSymbol,
  };

  if (candidates.length === 0) {
    return {
      spotProduct,
      optionProducts: [],
      products: [spotProduct],
      discoverySource: 'SPOT_ONLY_FALLBACK',
      totalCatalogEntries: rawCatalogEntries.length,
    };
  }

  const sortedCandidates = [...candidates].sort(
    (a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike || a.symbol.localeCompare(b.symbol),
  );
  const frontExpiry = sortedCandidates[0]?.expiry;
  const frontSeries = sortedCandidates.filter((c) => c.expiry === frontExpiry);

  const chosenIndices = new Set<number>();
  if (frontSeries.length <= 5) {
    for (let idx = 0; idx < frontSeries.length; idx += 1) {
      chosenIndices.add(idx);
    }
  } else if (spotPriceRef !== null && Number.isFinite(spotPriceRef) && spotPriceRef > 0) {
    const byDistance = frontSeries
      .map((c, idx) => ({ idx, dist: Math.abs(c.strike - spotPriceRef), strike: c.strike, sym: c.symbol }))
      .sort((a, b) => a.dist - b.dist || a.strike - b.strike || a.sym.localeCompare(b.sym));
    for (const item of byDistance.slice(0, 3)) {
      chosenIndices.add(item.idx);
    }
    chosenIndices.add(0);
    chosenIndices.add(frontSeries.length - 1);
    for (const item of byDistance) {
      if (chosenIndices.size >= 5) break;
      chosenIndices.add(item.idx);
    }
  } else {
    const mid = Math.floor(frontSeries.length / 2);
    for (const idx of [0, Math.max(0, mid - 1), mid, Math.min(frontSeries.length - 1, mid + 1), frontSeries.length - 1]) {
      chosenIndices.add(idx);
    }
  }

  const optionProducts = [...chosenIndices]
    .sort((a, b) => a - b)
    .slice(0, 5)
    .map((idx) => {
      const chosen = frontSeries[idx]!;
      return { marketId: chosen.marketId, symbol: chosen.symbol };
    });

  return {
    spotProduct,
    optionProducts,
    products: [spotProduct, ...optionProducts],
    discoverySource: 'CATALOG_DISCOVERED',
    totalCatalogEntries: rawCatalogEntries.length,
  };
}

export async function runLiveFeedDiagnosticProbe(
  options: ProbeCliOptions,
  deps: ProbeRuntimeDeps = {},
): Promise<{ readonly exitCode: number; readonly summaryPath: string; readonly summary: ProbeSummaryReport }> {
  if (deps.skipEnvBootstrap !== true && deps.env === undefined) {
    bootstrapRootEnv();
  }
  const env: NodeJS.ProcessEnv = deps.env ?? process.env;
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());
  const httpFn = deps.httpFn ?? defaultProbeHttpFn();
  const wsFactory = deps.wsFactory ?? defaultProbeWsFactory();
  const log = deps.logFn ?? ((line: string) => console.log(line));
  const tradierRestIntervalMs = deps.tradierRestIntervalMs ?? 60_000;
  const data912PollIntervalMs = deps.data912PollIntervalMs ?? 10_000;

  const startedAtMs = nowMsFn();
  const startedDateUtc = new Date(startedAtMs).toISOString().slice(0, 10);
  const cleanLabel = validateSessionLabel(options.sessionLabel);
  const sessionId = `${startedDateUtc}_${cleanLabel}`;
  const rootDir = resolve(deps.baseOutputDir ?? resolve(process.cwd(), 'research/empirical_audit/live_probe'));
  const outputDir = resolve(rootDir, sessionId);
  if (!outputDir.startsWith(rootDir)) {
    throw new Error('Resolved session path escaped base probe directory');
  }
  if (existsSync(outputDir)) {
    throw new Error(`Session directory already exists and will not be overwritten: ${outputDir}`);
  }
  mkdirSync(outputDir, { recursive: true });

  let tradierCfg = resolveTradierConfig(env, 'probe/.env-already-loaded');
  const primaryCfg = loadPrimaryConfigFromEnv(env);
  const data912BaseUrl = (env['DATA912_BASE_URL']?.trim() || 'https://data912.com').replace(/\/+$/, '');

  const dynamicSecrets = new Set<string>(collectAllEnvSecrets(env, tradierCfg));
  const getSecrets = (): readonly string[] => [...dynamicSecrets];

  const sink = new IncrementalJsonlSink(outputDir, sessionId, getSecrets);
  const errors: ProbeSummaryReport['errors'][number][] = [];
  const limitations: string[] = [
    'Observed WebSocket inter-arrival cadence reflects network + provider emission timing and cannot by itself identify internal upstream conflation policies.',
    'A constant price in REST polling does not prove market staleness when an instrument has no new trades or book changes.',
    'Historical CEDEAR ARS series embed both underlying USD moves and implicit CCL FX moves; corporate splits of the US underlying do not necessarily map 1:1 to local Comafi ratio changes.',
  ];
  const captureGaps: {
    provider: ProbeProviderId;
    startedAtMs: number;
    endedAtMs: number | null;
    durationMs: number | null;
    reason: string;
  }[] = [];
  let wsDisconnectCount = 0;
  let reconnectAttemptCount = 0;
  let rateLimitBackoffs = 0;
  let skippedOverlappingPolls = 0;

  const recordError = (provider: ProbeProviderId | 'system', phase: string, err: unknown): void => {
    const msg = formatRedactedError(err, getSecrets(), 'probe_error');
    const atMs = nowMsFn();
    errors.push({ atMs, provider, phase, message: msg });
    sink.write({
      fileKey: 'probe_events',
      provider,
      channel: `lifecycle:${phase}`,
      symbol: null,
      eventType: 'ERROR',
      receiveTimeMs: atMs,
      providerEventTimeMs: null,
      payload: { phase, message: msg },
    });
  };

  const abortController = new AbortController();
  const activeTimers = new Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>();
  const activeSockets = new Set<ProbeWsSocketLike>();
  let stopping = false;
  let terminationReason: ProbeTerminationReason = 'COMPLETED_DURATION';
  let resolveStopPromise: (() => void) | null = null;
  const stopPromise = new Promise<void>((res) => {
    resolveStopPromise = res;
  });

  const triggerStop = (reason: ProbeTerminationReason): void => {
    if (stopping) return;
    stopping = true;
    terminationReason = reason;
    abortController.abort();
    for (const timer of activeTimers) {
      clearTimeout(timer as ReturnType<typeof setTimeout>);
      clearInterval(timer as ReturnType<typeof setInterval>);
    }
    activeTimers.clear();
    for (const sock of activeSockets) {
      sock.close(1000, 'probe_stop');
    }
    activeSockets.clear();
    resolveStopPromise?.();
  };

  const onSigInt = (): void => triggerStop('SIGINT');
  const onSigTerm = (): void => triggerStop('SIGTERM');
  if (deps.registerSignals !== false) {
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  }

  const requestedDurationMs = Math.round(options.durationMin * 60_000);
  const deadlineMs = startedAtMs + requestedDurationMs;

  const providerTracking: Record<
    ProbeProviderId,
    {
      requested: boolean;
      configured: boolean;
      started: boolean;
      status: 'NOT_REQUESTED' | 'MISSING_CREDENTIALS' | 'ACTIVE_COMPLETED' | 'DEGRADED_OR_FAILED';
      statusReason: string | null;
      windowStartMs: number | null;
      windowEndMs: number | null;
      observationsTotal: number;
      observationsValid: number;
      observationsInvalidOrMissing: number;
      details: Record<string, unknown>;
    }
  > = {
    tradier: {
      requested: options.providers.includes('tradier'),
      configured: tradierCfg.configured && tradierCfg.accessToken !== null,
      started: false,
      status: options.providers.includes('tradier') ? 'MISSING_CREDENTIALS' : 'NOT_REQUESTED',
      statusReason: options.providers.includes('tradier') ? null : 'Provider not selected in --providers',
      windowStartMs: null,
      windowEndMs: null,
      observationsTotal: 0,
      observationsValid: 0,
      observationsInvalidOrMissing: 0,
      details: {},
    },
    xoms: {
      requested: options.providers.includes('xoms'),
      configured: primaryCfg.configured,
      started: false,
      status: options.providers.includes('xoms') ? 'MISSING_CREDENTIALS' : 'NOT_REQUESTED',
      statusReason: options.providers.includes('xoms') ? null : 'Provider not selected in --providers',
      windowStartMs: null,
      windowEndMs: null,
      observationsTotal: 0,
      observationsValid: 0,
      observationsInvalidOrMissing: 0,
      details: {},
    },
    data912: {
      requested: options.providers.includes('data912'),
      configured: true,
      started: false,
      status: options.providers.includes('data912') ? 'DEGRADED_OR_FAILED' : 'NOT_REQUESTED',
      statusReason: options.providers.includes('data912') ? null : 'Provider not selected in --providers',
      windowStartMs: null,
      windowEndMs: null,
      observationsTotal: 0,
      observationsValid: 0,
      observationsInvalidOrMissing: 0,
      details: { baseUrl: data912BaseUrl },
    },
  };

  // =========================================================================
  // 1) TRADIER WS + REST ACCUMULATORS
  // =========================================================================
  const tradierMetricsState = {
    cvolPresent: 0,
    cvolValid: 0,
    cumvolPresent: 0,
    cumvolValid: 0,
    cumsizePresent: 0,
    cumsizeValid: 0,
    cumIncrements: 0,
    cumEqualRepeats: 0,
    cumRegressions: 0,
    cumRegressionSeqs: [] as number[],
    wsVsRestVolumeDiffs: new BoundedNumericSample(),
    wsVsRestVolumeComparableSeqs: [] as number[],
    bidSizeSample: new BoundedNumericSample(),
    askSizeSample: new BoundedNumericSample(),
    tradeSizeSample: new BoundedNumericSample(),
    bidSizeLt100: 0,
    bidSizeDiv100: 0,
    askSizeLt100: 0,
    askSizeDiv100: 0,
    tradeSizeLt100: 0,
    tradeSizeDiv100: 0,
    wsToRestSizeComparableCount: 0,
    wsToRestRatioApprox1: 0,
    wsToRestRatioApprox001: 0,
    wsToRestRatioApprox100: 0,
    wsToRestRatioOther: 0,
    wsToRestSizeSeqs: [] as number[],
    flagFreq: new Map<string, number>(),
    exchFreq: new Map<string, number>(),
    flagMissingByEvent: new Map<string, number>(),
    exchMissingByEvent: new Map<string, number>(),
    eventCounts: new Map<string, number>(),
    latencyMsSample: new BoundedNumericSample(),
    missingTimestampCount: 0,
    negativeLatencyCount: 0,
    negativeLatencySample: new BoundedNumericSample(),
    bilateralQuotesValid: 0,
    lockedQuotes: 0,
    crossedQuotes: 0,
    outOfOrderQuotes: 0,
    outOfOrderTrades: 0,
    perSymbolLastCum: new Map<string, { value: number; receiveMs: number }>(),
    perSymbolLastQuote: new Map<
      string,
      { bid: number; ask: number; bidSize: number; askSize: number; asOfSec: number; receiveMs: number }
    >(),
    perSymbolLastTradeSec: new Map<string, number>(),
  };

  const ingestTradierWsEvent = (rawObj: Record<string, unknown>, receiveMs: number): void => {
    const rawType = typeof rawObj['type'] === 'string' ? rawObj['type'].trim().toLowerCase() : '';
    if (rawType === 'ok' || rawType === 'heartbeat') return;
    const evKind =
      typeof rawObj['event'] === 'string' && rawObj['event'].trim() !== ''
        ? rawObj['event'].trim().toLowerCase()
        : rawType;
    if (evKind !== 'quote' && evKind !== 'trade' && evKind !== 'timesale' && evKind !== 'summary') {
      return;
    }
    const symbol = typeof rawObj['symbol'] === 'string' ? rawObj['symbol'].trim().toUpperCase() : null;
    providerTracking.tradier.observationsTotal += 1;
    tradierMetricsState.eventCounts.set(evKind, (tradierMetricsState.eventCounts.get(evKind) ?? 0) + 1);

    const dateParsed = parseTradierTimestamp(rawObj['date'], 'STREAM_EVENT_DATE');
    const bidDateParsed = parseTradierTimestamp(rawObj['biddate'], 'BID_DATE');
    const askDateParsed = parseTradierTimestamp(rawObj['askdate'], 'ASK_DATE');
    const hasSideDate = rawObj['biddate'] !== undefined || rawObj['askdate'] !== undefined;
    const eventTimeMs =
      evKind === 'quote'
        ? bidDateParsed.ok && askDateParsed.ok
          ? Math.max(bidDateParsed.nativeMs, askDateParsed.nativeMs)
          : bidDateParsed.ok
            ? bidDateParsed.nativeMs
            : askDateParsed.ok
              ? askDateParsed.nativeMs
              : !hasSideDate && dateParsed.ok
                ? dateParsed.nativeMs
                : null
        : dateParsed.ok
          ? dateParsed.nativeMs
          : null;

    const seq = sink.write({
      fileKey: 'tradier_ws',
      provider: 'tradier',
      channel: 'ws:markets/events',
      symbol,
      eventType: evKind,
      receiveTimeMs: receiveMs,
      providerEventTimeMs: eventTimeMs,
      providerTimeRaw:
        (rawObj['date'] as string | number | undefined) ??
        (rawObj['askdate'] as string | number | undefined) ??
        (rawObj['biddate'] as string | number | undefined) ??
        null,
      payload: rawObj,
    });

    if (eventTimeMs === null) {
      tradierMetricsState.missingTimestampCount += 1;
      providerTracking.tradier.observationsInvalidOrMissing += 1;
    } else {
      providerTracking.tradier.observationsValid += 1;
      const deltaMs = receiveMs - eventTimeMs;
      tradierMetricsState.latencyMsSample.add(deltaMs);
      if (deltaMs < 0) {
        tradierMetricsState.negativeLatencyCount += 1;
        tradierMetricsState.negativeLatencySample.add(deltaMs);
      }
    }

    // Flags & exchange tracking
    if (rawObj['flag'] === undefined || rawObj['flag'] === null || rawObj['flag'] === '') {
      tradierMetricsState.flagMissingByEvent.set(
        evKind,
        (tradierMetricsState.flagMissingByEvent.get(evKind) ?? 0) + 1,
      );
    } else {
      const key = `${typeof rawObj['flag']}:${String(rawObj['flag'])}`;
      tradierMetricsState.flagFreq.set(key, (tradierMetricsState.flagFreq.get(key) ?? 0) + 1);
    }
    if (rawObj['exch'] === undefined || rawObj['exch'] === null || rawObj['exch'] === '') {
      tradierMetricsState.exchMissingByEvent.set(
        evKind,
        (tradierMetricsState.exchMissingByEvent.get(evKind) ?? 0) + 1,
      );
    } else {
      const key = `${typeof rawObj['exch']}:${String(rawObj['exch'])}`;
      tradierMetricsState.exchFreq.set(key, (tradierMetricsState.exchFreq.get(key) ?? 0) + 1);
    }

    if (symbol === null) return;
    const eventSec = eventTimeMs !== null ? Math.floor(eventTimeMs / 1_000) : null;

    if (evKind === 'quote') {
      const bid = readPosNum(rawObj['bid']);
      const ask = readPosNum(rawObj['ask']);
      const bidsz = readNonNegNum(rawObj['bidsz']);
      const asksz = readNonNegNum(rawObj['asksz']);
      if (bidsz !== null) {
        tradierMetricsState.bidSizeSample.add(bidsz);
        if (bidsz > 0 && bidsz < 100) tradierMetricsState.bidSizeLt100 += 1;
        if (bidsz > 0 && bidsz % 100 === 0) tradierMetricsState.bidSizeDiv100 += 1;
      }
      if (asksz !== null) {
        tradierMetricsState.askSizeSample.add(asksz);
        if (asksz > 0 && asksz < 100) tradierMetricsState.askSizeLt100 += 1;
        if (asksz > 0 && asksz % 100 === 0) tradierMetricsState.askSizeDiv100 += 1;
      }
      if (bid !== null && ask !== null) {
        tradierMetricsState.bilateralQuotesValid += 1;
        if (bid === ask) tradierMetricsState.lockedQuotes += 1;
        if (bid > ask) tradierMetricsState.crossedQuotes += 1;
      }
      const prevQuote = tradierMetricsState.perSymbolLastQuote.get(symbol);
      if (eventSec !== null) {
        if (prevQuote !== undefined && eventSec < prevQuote.asOfSec) {
          tradierMetricsState.outOfOrderQuotes += 1;
        } else if (bid !== null && ask !== null && bidsz !== null && asksz !== null) {
          tradierMetricsState.perSymbolLastQuote.set(symbol, {
            bid,
            ask,
            bidSize: bidsz,
            askSize: asksz,
            asOfSec: eventSec,
            receiveMs,
          });
        }
      }
    } else if (evKind === 'trade' || evKind === 'timesale') {
      const sz = readNonNegNum(rawObj['size']);
      if (sz !== null) {
        tradierMetricsState.tradeSizeSample.add(sz);
        if (sz > 0 && sz < 100) tradierMetricsState.tradeSizeLt100 += 1;
        if (sz > 0 && sz % 100 === 0) tradierMetricsState.tradeSizeDiv100 += 1;
      }
      if (rawObj['cvol'] !== undefined && rawObj['cvol'] !== null) tradierMetricsState.cvolPresent += 1;
      if (rawObj['cumvol'] !== undefined && rawObj['cumvol'] !== null) tradierMetricsState.cumvolPresent += 1;
      if (rawObj['cumsize'] !== undefined && rawObj['cumsize'] !== null) tradierMetricsState.cumsizePresent += 1;

      const cvol = readNonNegNum(rawObj['cvol']);
      const cumvol = readNonNegNum(rawObj['cumvol']);
      const cumsize = readNonNegNum(rawObj['cumsize']);
      if (cvol !== null) tradierMetricsState.cvolValid += 1;
      if (cumvol !== null) tradierMetricsState.cumvolValid += 1;
      if (cumsize !== null) tradierMetricsState.cumsizeValid += 1;

      const chosenCum = cvol ?? cumvol ?? cumsize;
      if (chosenCum !== null) {
        const prev = tradierMetricsState.perSymbolLastCum.get(symbol);
        if (prev === undefined) {
          tradierMetricsState.perSymbolLastCum.set(symbol, { value: chosenCum, receiveMs });
        } else if (chosenCum > prev.value) {
          tradierMetricsState.cumIncrements += 1;
          tradierMetricsState.perSymbolLastCum.set(symbol, { value: chosenCum, receiveMs });
        } else if (chosenCum === prev.value) {
          tradierMetricsState.cumEqualRepeats += 1;
          tradierMetricsState.perSymbolLastCum.set(symbol, { value: chosenCum, receiveMs });
        } else {
          tradierMetricsState.cumRegressions += 1;
          pushBoundedSeq(tradierMetricsState.cumRegressionSeqs, seq);
        }
      }

      if (eventSec !== null) {
        const prevTradeSec = tradierMetricsState.perSymbolLastTradeSec.get(symbol);
        if (prevTradeSec !== undefined && eventSec < prevTradeSec) {
          tradierMetricsState.outOfOrderTrades += 1;
        } else {
          tradierMetricsState.perSymbolLastTradeSec.set(symbol, eventSec);
        }
      }
    }
  };

  const pollTradierRestQuotes = async (): Promise<void> => {
    if (stopping || tradierCfg.accessToken === null) return;
    const reqStartMs = nowMsFn();
    const fetchQuotesWithCfg = (cfg: TradierConfig) =>
      httpFn(
        `${cfg.restBaseUrl}/markets/quotes?symbols=${encodeURIComponent(TRADIER_PROBE_SYMBOLS.join(','))}&greeks=false`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${String(cfg.accessToken)}`,
            Accept: 'application/json',
          },
          timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
          signal: abortController.signal,
        },
      );
    try {
      const attemptedCfg = tradierCfg;
      let res = await fetchQuotesWithCfg(attemptedCfg);
      if (!res.ok) {
        const alt = resolveTradierSessionRetryConfig(attemptedCfg, res.status);
        if (alt !== null) {
          const retryRes = await fetchQuotesWithCfg(alt);
          if (retryRes.ok) {
            tradierCfg = alt;
          }
          res = retryRes;
        }
      }
      const receiveMs = nowMsFn();
      if (res.status === 429) {
        rateLimitBackoffs += 1;
      }
      if (!res.ok) {
        recordError('tradier', 'rest_quotes', `HTTP ${String(res.status)}`);
        return;
      }
      const parsed: unknown = JSON.parse(res.text);
      const quotesNode = isRecord(parsed) && isRecord(parsed['quotes']) ? parsed['quotes']['quote'] : null;
      const rows = Array.isArray(quotesNode) ? quotesNode : isRecord(quotesNode) ? [quotesNode] : [];
      const seq = sink.write({
        fileKey: 'tradier_rest',
        provider: 'tradier',
        channel: 'rest:/v1/markets/quotes',
        symbol: TRADIER_PROBE_SYMBOLS.join(','),
        eventType: 'quotes_snapshot',
        receiveTimeMs: receiveMs,
        providerEventTimeMs: null,
        httpMeta: {
          status: res.status,
          durationMs: receiveMs - reqStartMs,
          headers: redactHeaders(res.headers, getSecrets()),
        },
        payload: rows,
      });

      for (const row of rows) {
        if (!isRecord(row)) continue;
        const sym = typeof row['symbol'] === 'string' ? row['symbol'].trim().toUpperCase() : null;
        if (sym === null) continue;
        const restVol = readNonNegNum(row['volume']);
        const wsCum = tradierMetricsState.perSymbolLastCum.get(sym);
        if (restVol !== null && wsCum !== undefined && Math.abs(receiveMs - wsCum.receiveMs) <= 5_000) {
          tradierMetricsState.wsVsRestVolumeDiffs.add(wsCum.value - restVol);
          pushBoundedSeq(tradierMetricsState.wsVsRestVolumeComparableSeqs, seq);
        }

        const wsQuote = tradierMetricsState.perSymbolLastQuote.get(sym);
        const restBid = readPosNum(row['bid']);
        const restAsk = readPosNum(row['ask']);
        const restBidSize = readPosNum(row['bidsize']);
        const restAskSize = readPosNum(row['asksize']);
        if (wsQuote !== undefined && Math.abs(receiveMs - wsQuote.receiveMs) <= 2_000) {
          const checkSide = (wsPx: number, restPx: number | null, wsSz: number, restSz: number | null) => {
            if (restPx === null || restSz === null || wsSz <= 0) return;
            if (Math.abs(wsPx - restPx) > 1e-6) return;
            tradierMetricsState.wsToRestSizeComparableCount += 1;
            pushBoundedSeq(tradierMetricsState.wsToRestSizeSeqs, seq);
            const ratio = wsSz / restSz;
            if (Math.abs(ratio - 1) <= 0.05) tradierMetricsState.wsToRestRatioApprox1 += 1;
            else if (Math.abs(ratio - 0.01) <= 0.002) tradierMetricsState.wsToRestRatioApprox001 += 1;
            else if (Math.abs(ratio - 100) <= 2) tradierMetricsState.wsToRestRatioApprox100 += 1;
            else tradierMetricsState.wsToRestRatioOther += 1;
          };
          checkSide(wsQuote.bid, restBid, wsQuote.bidSize, restBidSize);
          checkSide(wsQuote.ask, restAsk, wsQuote.askSize, restAskSize);
        }
      }
    } catch (err: unknown) {
      if (!stopping) recordError('tradier', 'rest_quotes', err);
    }
  };

  // =========================================================================
  // 2) PRIMARY / ECO XOMS WS ACCUMULATORS
  // =========================================================================
  const xomsMetricsState = {
    subscribedProducts: [] as { readonly marketId: string; readonly symbol: string }[],
    discoverySource: 'NONE' as 'CLI_OVERRIDE' | 'CATALOG_DISCOVERED' | 'SPOT_ONLY_FALLBACK' | 'NONE',
    biEmptyCount: 0,
    biAbsentCount: 0,
    biMalformedCount: 0,
    ofEmptyCount: 0,
    ofAbsentCount: 0,
    ofMalformedCount: 0,
    biTransitionsToEmpty: 0,
    biTransitionsFromEmpty: 0,
    ofTransitionsToEmpty: 0,
    ofTransitionsFromEmpty: 0,
    depthLevelHistogram: new Map<string, number>(),
    fullFiveLevelFrames: 0,
    partialOrThinFrames: 0,
    ambiguousDepthFrames: 0,
    cadenceBySymbol: new Map<string, BoundedNumericSample>(),
    lastArrivalMsBySymbol: new Map<string, number>(),
    burstIntervalsLe50ms: 0,
    quietGapsGe10s: 0,
    optionBiSize: new BoundedNumericSample(),
    optionOfSize: new BoundedNumericSample(),
    optionLaSize: new BoundedNumericSample(),
    optionNv: new BoundedNumericSample(),
    optionEv: new BoundedNumericSample(),
    optionLaPriceTimes100: new BoundedNumericSample(),
    optionPreviousCumBySymbol: new Map<string, { nv: number; ev: number; timeMs: number }>(),
    optionAlignedCumDeltas: 0,
    optionEvidenceMult1: 0,
    optionEvidenceMult100: 0,
    optionEvidenceAmbiguous: 0,
    optionDimensionalitySeqs: [] as number[],
    prevBookStateBySymbol: new Map<string, { hasBi: boolean; hasOf: boolean }>(),
  };

  const ingestXomsMdFrame = (parsed: Record<string, unknown>, receiveMs: number): void => {
    if (parsed['type'] !== 'Md' || !isRecord(parsed['marketData'])) return;
    const md = parsed['marketData'];
    const inst = isRecord(parsed['instrumentId']) ? parsed['instrumentId'] : null;
    const symbol =
      inst !== null && typeof inst['symbol'] === 'string'
        ? inst['symbol'].trim()
        : typeof parsed['symbol'] === 'string'
          ? parsed['symbol'].trim()
          : null;
    providerTracking.xoms.observationsTotal += 1;

    const rawTs = readFiniteNum(parsed['timestamp']);
    const providerMs =
      rawTs !== null && rawTs > 946_684_800
        ? rawTs > 10_000_000_000
          ? Math.floor(rawTs)
          : Math.floor(rawTs * 1_000)
        : null;
    if (providerMs !== null) providerTracking.xoms.observationsValid += 1;
    else providerTracking.xoms.observationsInvalidOrMissing += 1;

    const seq = sink.write({
      fileKey: 'xoms_ws',
      provider: 'xoms',
      channel: `ws:smd:level${String(XOMS_SMD_LEVEL)}_depth${String(XOMS_SMD_DEPTH)}`,
      symbol,
      eventType: 'Md',
      receiveTimeMs: receiveMs,
      providerEventTimeMs: providerMs,
      providerTimeRaw: rawTs,
      payload: parsed,
    });

    if (symbol !== null) {
      const prevArrival = xomsMetricsState.lastArrivalMsBySymbol.get(symbol);
      if (prevArrival !== undefined && receiveMs >= prevArrival) {
        const dt = receiveMs - prevArrival;
        let sample = xomsMetricsState.cadenceBySymbol.get(symbol);
        if (sample === undefined) {
          sample = new BoundedNumericSample();
          xomsMetricsState.cadenceBySymbol.set(symbol, sample);
        }
        sample.add(dt);
        if (dt <= 50) xomsMetricsState.burstIntervalsLe50ms += 1;
        if (dt >= 10_000) xomsMetricsState.quietGapsGe10s += 1;
      }
      xomsMetricsState.lastArrivalMsBySymbol.set(symbol, receiveMs);
    }

    const inspectSide = (key: 'BI' | 'OF') => {
      const hasKey = Object.prototype.hasOwnProperty.call(md, key) && md[key] !== undefined;
      if (!hasKey) {
        if (key === 'BI') xomsMetricsState.biAbsentCount += 1;
        else xomsMetricsState.ofAbsentCount += 1;
        return { state: 'ABSENT' as const, count: 0, sizes: [] as number[] };
      }
      const rawSide = md[key];
      if (!Array.isArray(rawSide)) {
        if (key === 'BI') xomsMetricsState.biMalformedCount += 1;
        else xomsMetricsState.ofMalformedCount += 1;
        return { state: 'MALFORMED' as const, count: 0, sizes: [] as number[] };
      }
      if (rawSide.length === 0) {
        if (key === 'BI') xomsMetricsState.biEmptyCount += 1;
        else xomsMetricsState.ofEmptyCount += 1;
        xomsMetricsState.depthLevelHistogram.set('0', (xomsMetricsState.depthLevelHistogram.get('0') ?? 0) + 1);
        return { state: 'EMPTY' as const, count: 0, sizes: [] as number[] };
      }
      const validSizes: number[] = [];
      for (const lvl of rawSide) {
        if (!isRecord(lvl)) continue;
        const px = readPosNum(lvl['price']);
        const sz = readNonNegNum(lvl['size']);
        if (px !== null && sz !== null) validSizes.push(sz);
      }
      const bucketKey = validSizes.length > 5 ? '>5' : String(validSizes.length);
      xomsMetricsState.depthLevelHistogram.set(
        bucketKey,
        (xomsMetricsState.depthLevelHistogram.get(bucketKey) ?? 0) + 1,
      );
      if (validSizes.length === 5) xomsMetricsState.fullFiveLevelFrames += 1;
      else if (validSizes.length > 0) {
        xomsMetricsState.partialOrThinFrames += 1;
        xomsMetricsState.ambiguousDepthFrames += 1;
      }
      return {
        state: validSizes.length > 0 ? ('LEVELS' as const) : ('MALFORMED' as const),
        count: validSizes.length,
        sizes: validSizes,
      };
    };

    const bi = inspectSide('BI');
    const of = inspectSide('OF');
    if (symbol !== null) {
      const prevBook = xomsMetricsState.prevBookStateBySymbol.get(symbol);
      const nextHasBi =
        bi.state === 'LEVELS' ? true : bi.state === 'EMPTY' ? false : (prevBook?.hasBi ?? false);
      const nextHasOf =
        of.state === 'LEVELS' ? true : of.state === 'EMPTY' ? false : (prevBook?.hasOf ?? false);
      if (prevBook !== undefined) {
        if (prevBook.hasBi && !nextHasBi && bi.state === 'EMPTY') xomsMetricsState.biTransitionsToEmpty += 1;
        if (!prevBook.hasBi && nextHasBi && bi.state === 'LEVELS') xomsMetricsState.biTransitionsFromEmpty += 1;
        if (prevBook.hasOf && !nextHasOf && of.state === 'EMPTY') xomsMetricsState.ofTransitionsToEmpty += 1;
        if (!prevBook.hasOf && nextHasOf && of.state === 'LEVELS') xomsMetricsState.ofTransitionsFromEmpty += 1;
      }
      xomsMetricsState.prevBookStateBySymbol.set(symbol, { hasBi: nextHasBi, hasOf: nextHasOf });
    }

    // BYMA options dimensionality on GFGC* / GFGV*
    const merv = symbol !== null ? parseMervInstrumentSymbol(symbol) : null;
    const ticker = merv?.ticker ?? symbol ?? '';
    if (/^GFG[CV]/i.test(ticker) && symbol !== null) {
      for (const s of bi.sizes) xomsMetricsState.optionBiSize.add(s);
      for (const s of of.sizes) xomsMetricsState.optionOfSize.add(s);
      const laRec = isRecord(md['LA']) ? md['LA'] : null;
      const laPrice = laRec !== null ? readPosNum(laRec['price']) : readPosNum(md['LA']);
      const laSize = laRec !== null ? readPosNum(laRec['size']) : null;
      if (laSize !== null) xomsMetricsState.optionLaSize.add(laSize);
      if (laPrice !== null) xomsMetricsState.optionLaPriceTimes100.add(laPrice * 100);

      const readVolField = (node: unknown): number | null =>
        isRecord(node) ? readNonNegNum(node['size'] ?? node['price'] ?? node['volume']) : readNonNegNum(node);
      const nv = readVolField(md['NV']);
      const ev = readVolField(md['EV'] ?? md['TV']);
      if (nv !== null) xomsMetricsState.optionNv.add(nv);
      if (ev !== null) xomsMetricsState.optionEv.add(ev);

      if (nv !== null && ev !== null) {
        const prevCum = xomsMetricsState.optionPreviousCumBySymbol.get(symbol);
        if (prevCum !== undefined && receiveMs >= prevCum.timeMs && nv > prevCum.nv && ev > prevCum.ev && laPrice !== null) {
          const dNv = nv - prevCum.nv;
          const dEv = ev - prevCum.ev;
          const unitNotional = dEv / dNv;
          const ratioToPrice = unitNotional / laPrice;
          xomsMetricsState.optionAlignedCumDeltas += 1;
          pushBoundedSeq(xomsMetricsState.optionDimensionalitySeqs, seq);
          if (Math.abs(ratioToPrice - 1) <= 0.15) {
            xomsMetricsState.optionEvidenceMult1 += 1;
          } else if (Math.abs(ratioToPrice - 100) <= 15) {
            xomsMetricsState.optionEvidenceMult100 += 1;
          } else {
            xomsMetricsState.optionEvidenceAmbiguous += 1;
          }
        }
        xomsMetricsState.optionPreviousCumBySymbol.set(symbol, { nv, ev, timeMs: receiveMs });
      }
    }
  };

  // =========================================================================
  // 3) DATA912 REST + HISTORICAL AUDIT ACCUMULATORS
  // =========================================================================
  interface Data912EndpointAccumulator {
    polls: number;
    okResponses: number;
    errorResponses: number;
    cfCacheStatusCounts: Map<string, number>;
    ageSecSample: BoundedNumericSample;
    ageZeroCount: number;
    ageAbsentCount: number;
    etagChanges: number;
    lastEtag: string | null;
    lastModifiedChanges: number;
    lastModifiedValue: string | null;
    payloadChanges: number;
    lastPayloadHash: string | null;
    lastPayloadChangeMs: number | null;
    payloadChangeIntervalsMs: BoundedNumericSample;
    priceChanges: number;
    lastPriceVectorHash: string | null;
    lastPriceChangeMs: number | null;
    priceChangeIntervalsMs: BoundedNumericSample;
    providerTimestampsPresent: number;
    providerTimestampsMissing: number;
    verifiableMarketAgeSec: BoundedNumericSample;
    sampleSeqs: number[];
  }

  const createD912Acc = (): Data912EndpointAccumulator => ({
    polls: 0,
    okResponses: 0,
    errorResponses: 0,
    cfCacheStatusCounts: new Map(),
    ageSecSample: new BoundedNumericSample(),
    ageZeroCount: 0,
    ageAbsentCount: 0,
    etagChanges: 0,
    lastEtag: null,
    lastModifiedChanges: 0,
    lastModifiedValue: null,
    payloadChanges: 0,
    lastPayloadHash: null,
    lastPayloadChangeMs: null,
    payloadChangeIntervalsMs: new BoundedNumericSample(),
    priceChanges: 0,
    lastPriceVectorHash: null,
    lastPriceChangeMs: null,
    priceChangeIntervalsMs: new BoundedNumericSample(),
    providerTimestampsPresent: 0,
    providerTimestampsMissing: 0,
    verifiableMarketAgeSec: new BoundedNumericSample(),
    sampleSeqs: [],
  });

  const d912EndpointStats = new Map<string, Data912EndpointAccumulator>();
  for (const ep of DATA912_LIVE_ENDPOINTS) {
    d912EndpointStats.set(ep, createD912Acc());
  }

  const d912OptionsFieldAnalysis = {
    rowsInspected: 0,
    vPresent: 0,
    vZero: 0,
    vSample: new BoundedNumericSample(),
    cPresent: 0,
    cSample: new BoundedNumericSample(),
    qOpPresent: 0,
    qOpZero: 0,
    qOpOnlyWithoutV: 0,
    qOpSample: new BoundedNumericSample(),
    vOverQOpRatioSample: new BoundedNumericSample(),
  };

  const d912InFlight = new Set<string>();
  const d912CooldownUntilMs = new Map<string, number>();

  const pollData912LiveEndpoint = async (endpoint: string): Promise<void> => {
    if (stopping) return;
    const nowMs = nowMsFn();
    const cooldownUntil = d912CooldownUntilMs.get(endpoint) ?? 0;
    if (nowMs < cooldownUntil) return;
    if (d912InFlight.has(endpoint)) {
      skippedOverlappingPolls += 1;
      return;
    }
    d912InFlight.add(endpoint);
    const acc = d912EndpointStats.get(endpoint) ?? createD912Acc();
    d912EndpointStats.set(endpoint, acc);
    acc.polls += 1;
    const reqStartMs = nowMs;
    try {
      const res = await httpFn(`${data912BaseUrl}${endpoint}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 8_000,
        signal: abortController.signal,
      });
      const receiveMs = nowMsFn();
      const telemetry = extractData912HttpTelemetry(endpoint, res.status, res.headers, receiveMs, getSecrets());
      const retryAfterMs = parseRetryAfterMs(res.headers, receiveMs);
      if (res.status === 429) {
        rateLimitBackoffs += 1;
        d912CooldownUntilMs.set(endpoint, receiveMs + (retryAfterMs ?? 15_000));
      }
      if (!res.ok) {
        acc.errorResponses += 1;
        recordError('data912', `poll:${endpoint}`, `HTTP ${String(res.status)}`);
        return;
      }

      const parsed: unknown = JSON.parse(res.text);
      const rows = Array.isArray(parsed) ? parsed : [];
      acc.okResponses += 1;
      providerTracking.data912.observationsTotal += 1;

      const cfKey = telemetry.cfCacheStatus ?? 'ABSENT';
      acc.cfCacheStatusCounts.set(cfKey, (acc.cfCacheStatusCounts.get(cfKey) ?? 0) + 1);
      if (telemetry.ageSec === null) {
        acc.ageAbsentCount += 1;
      } else {
        acc.ageSecSample.add(telemetry.ageSec);
        if (telemetry.ageSec === 0) acc.ageZeroCount += 1;
      }
      if (telemetry.etag !== null) {
        if (acc.lastEtag !== null && acc.lastEtag !== telemetry.etag) acc.etagChanges += 1;
        acc.lastEtag = telemetry.etag;
      }
      if (telemetry.lastModified !== null) {
        if (acc.lastModifiedValue !== null && acc.lastModifiedValue !== telemetry.lastModified) {
          acc.lastModifiedChanges += 1;
        }
        acc.lastModifiedValue = telemetry.lastModified;
      }

      const payloadHash = createHash('sha256').update(res.text).digest('hex');
      if (acc.lastPayloadHash !== null && acc.lastPayloadHash !== payloadHash) {
        acc.payloadChanges += 1;
        if (acc.lastPayloadChangeMs !== null) {
          acc.payloadChangeIntervalsMs.add(receiveMs - acc.lastPayloadChangeMs);
        }
        acc.lastPayloadChangeMs = receiveMs;
      } else if (acc.lastPayloadHash === null) {
        acc.lastPayloadChangeMs = receiveMs;
      }
      acc.lastPayloadHash = payloadHash;

      const priceParts: string[] = [];
      let anyProviderTsMs: number | null = null;
      for (const item of rows) {
        if (!isRecord(item)) continue;
        const sym = typeof item['symbol'] === 'string' ? item['symbol'].toUpperCase() : '';
        priceParts.push(
          `${sym}:${String(item['c'] ?? '')}:${String(item['px_bid'] ?? '')}:${String(item['px_ask'] ?? '')}`,
        );
        const tsParsed = parseTradierTimestamp(item['date'] ?? item['updated_at'] ?? item['timestamp']);
        if (tsParsed.ok) {
          acc.providerTimestampsPresent += 1;
          acc.verifiableMarketAgeSec.add(Math.floor(receiveMs / 1_000) - tsParsed.utcSec);
          if (anyProviderTsMs === null || tsParsed.nativeMs > anyProviderTsMs) {
            anyProviderTsMs = tsParsed.nativeMs;
          }
        } else {
          acc.providerTimestampsMissing += 1;
        }

        if (endpoint === '/live/arg_options') {
          d912OptionsFieldAnalysis.rowsInspected += 1;
          const vVal = readNonNegNum(item['v']);
          const cVal = readPosNum(item['c']);
          const qOpVal = readNonNegNum(item['q_op']);
          if (vVal !== null) {
            d912OptionsFieldAnalysis.vPresent += 1;
            d912OptionsFieldAnalysis.vSample.add(vVal);
            if (vVal === 0) d912OptionsFieldAnalysis.vZero += 1;
          }
          if (cVal !== null) {
            d912OptionsFieldAnalysis.cPresent += 1;
            d912OptionsFieldAnalysis.cSample.add(cVal);
          }
          if (qOpVal !== null) {
            d912OptionsFieldAnalysis.qOpPresent += 1;
            d912OptionsFieldAnalysis.qOpSample.add(qOpVal);
            if (qOpVal === 0) d912OptionsFieldAnalysis.qOpZero += 1;
            if (vVal === null && qOpVal > 0) d912OptionsFieldAnalysis.qOpOnlyWithoutV += 1;
          }
          if (vVal !== null && vVal > 0 && qOpVal !== null && qOpVal > 0) {
            d912OptionsFieldAnalysis.vOverQOpRatioSample.add(vVal / qOpVal);
          }
        }
      }

      if (anyProviderTsMs !== null) providerTracking.data912.observationsValid += 1;
      else providerTracking.data912.observationsInvalidOrMissing += 1;

      priceParts.sort();
      const priceHash = createHash('sha256').update(priceParts.join('|')).digest('hex');
      if (acc.lastPriceVectorHash !== null && acc.lastPriceVectorHash !== priceHash) {
        acc.priceChanges += 1;
        if (acc.lastPriceChangeMs !== null) {
          acc.priceChangeIntervalsMs.add(receiveMs - acc.lastPriceChangeMs);
        }
        acc.lastPriceChangeMs = receiveMs;
      } else if (acc.lastPriceVectorHash === null) {
        acc.lastPriceChangeMs = receiveMs;
      }
      acc.lastPriceVectorHash = priceHash;

      const seq = sink.write({
        fileKey: 'data912_live',
        provider: 'data912',
        channel: `rest:${endpoint}`,
        symbol: null,
        eventType: 'panel_poll',
        receiveTimeMs: receiveMs,
        providerEventTimeMs: anyProviderTsMs,
        httpMeta: {
          status: res.status,
          durationMs: receiveMs - reqStartMs,
          cfCacheStatus: telemetry.cfCacheStatus,
          ageRaw: telemetry.ageRaw,
          ageSec: telemetry.ageSec,
          etag: telemetry.etag,
          lastModified: telemetry.lastModified,
          retryAfterRaw: res.headers['retry-after'] ?? null,
        },
        payload: rows,
      });
      pushBoundedSeq(acc.sampleSeqs, seq);
    } catch (err: unknown) {
      if (!stopping) {
        acc.errorResponses += 1;
        recordError('data912', `poll:${endpoint}`, err);
      }
    } finally {
      d912InFlight.delete(endpoint);
    }
  };

  interface HistoricalDiscontinuityReport {
    readonly ticker: string;
    readonly endpoint: string;
    readonly referenceDate: string;
    readonly referenceEventHypothesis: string;
    readonly totalBarsReturned: number;
    readonly windowBefore: readonly Record<string, unknown>[];
    readonly windowAfter: readonly Record<string, unknown>[];
    readonly closeAfterOverBeforeRatio: number | null;
    readonly volumeAfterOverBeforeRatio: number | null;
    readonly ohlcRangeInconsistencies: number;
    readonly missingOpenOrVolumeBars: number;
    readonly classification:
      | 'NEAR_0_1X_UNADJUSTED_SPLIT'
      | 'NEAR_0_5X_RATIO_CHANGE'
      | 'CONTINUOUS_OR_RETROADJUSTED'
      | 'DISCONTINUITY_OTHER_MAGNITUDE'
      | 'INSUFFICIENT_WINDOW_DATA';
    readonly captureSeq: number | null;
    readonly limitations: readonly string[];
  }

  const historicalAudits: HistoricalDiscontinuityReport[] = [];

  const runData912HistoricalAudit = async (
    ticker: string,
    referenceDate: string,
    hypothesisLabel: string,
  ): Promise<void> => {
    if (stopping) return;
    const endpoint = `/historical/cedears/${ticker}`;
    const reqStartMs = nowMsFn();
    try {
      const res = await httpFn(`${data912BaseUrl}${endpoint}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
        signal: abortController.signal,
      });
      const receiveMs = nowMsFn();
      const telemetry = extractData912HttpTelemetry(endpoint, res.status, res.headers, receiveMs, getSecrets());
      if (!res.ok) {
        recordError('data912', `historical:${ticker}`, `HTTP ${String(res.status)}`);
        historicalAudits.push({
          ticker,
          endpoint,
          referenceDate,
          referenceEventHypothesis: hypothesisLabel,
          totalBarsReturned: 0,
          windowBefore: [],
          windowAfter: [],
          closeAfterOverBeforeRatio: null,
          volumeAfterOverBeforeRatio: null,
          ohlcRangeInconsistencies: 0,
          missingOpenOrVolumeBars: 0,
          classification: 'INSUFFICIENT_WINDOW_DATA',
          captureSeq: null,
          limitations: [`HTTP ${String(res.status)} prevented historical series retrieval.`],
        });
        return;
      }
      const parsed: unknown = JSON.parse(res.text);
      const rawArr = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed['results'])
          ? parsed['results']
          : [];
      const seq = sink.write({
        fileKey: 'data912_historical',
        provider: 'data912',
        channel: `rest:${endpoint}`,
        symbol: ticker,
        eventType: 'historical_cedear_audit',
        receiveTimeMs: receiveMs,
        providerEventTimeMs: null,
        httpMeta: {
          status: res.status,
          durationMs: receiveMs - reqStartMs,
          cfCacheStatus: telemetry.cfCacheStatus,
          ageRaw: telemetry.ageRaw,
          ageSec: telemetry.ageSec,
          etag: telemetry.etag,
          lastModified: telemetry.lastModified,
        },
        payload: rawArr,
      });

      const normalizedRows: {
        date: string;
        open: number | null;
        high: number | null;
        low: number | null;
        close: number | null;
        volume: number | null;
      }[] = [];
      let ohlcRangeInconsistencies = 0;
      let missingOpenOrVolumeBars = 0;
      for (const item of rawArr) {
        if (!isRecord(item)) continue;
        const rawD = typeof item['date'] === 'string' ? item['date'].trim().slice(0, 10) : '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(rawD)) continue;
        const o = readPosNum(item['o'] ?? item['open']);
        const h = readPosNum(item['h'] ?? item['high']);
        const l = readPosNum(item['l'] ?? item['low']);
        const c = readPosNum(item['c'] ?? item['close']);
        const v = readNonNegNum(item['v'] ?? item['volume']);
        if (o === null || v === null) missingOpenOrVolumeBars += 1;
        if (o !== null && h !== null && l !== null && c !== null) {
          if (h < Math.max(o, c) || l > Math.min(o, c)) {
            ohlcRangeInconsistencies += 1;
          }
        }
        normalizedRows.push({ date: rawD, open: o, high: h, low: l, close: c, volume: v });
      }
      normalizedRows.sort((a, b) => a.date.localeCompare(b.date));

      const before = normalizedRows.filter((r) => r.date < referenceDate).slice(-5);
      const after = normalizedRows.filter((r) => r.date >= referenceDate).slice(0, 5);
      const lastBefore = before.at(-1);
      const firstAfter = after[0];
      const closeRatio =
        lastBefore?.close !== null &&
        lastBefore?.close !== undefined &&
        firstAfter?.close !== null &&
        firstAfter?.close !== undefined &&
        lastBefore.close > 0
          ? firstAfter.close / lastBefore.close
          : null;
      const volRatio =
        lastBefore?.volume !== null &&
        lastBefore?.volume !== undefined &&
        firstAfter?.volume !== null &&
        firstAfter?.volume !== undefined &&
        lastBefore.volume > 0
          ? firstAfter.volume / lastBefore.volume
          : null;

      let classification: HistoricalDiscontinuityReport['classification'];
      if (closeRatio === null) {
        classification = 'INSUFFICIENT_WINDOW_DATA';
      } else if (closeRatio >= 0.07 && closeRatio <= 0.14) {
        classification = 'NEAR_0_1X_UNADJUSTED_SPLIT';
      } else if (closeRatio >= 0.42 && closeRatio <= 0.58) {
        classification = 'NEAR_0_5X_RATIO_CHANGE';
      } else if (closeRatio >= 0.85 && closeRatio <= 1.18) {
        classification = 'CONTINUOUS_OR_RETROADJUSTED';
      } else {
        classification = 'DISCONTINUITY_OTHER_MAGNITUDE';
      }

      historicalAudits.push({
        ticker,
        endpoint,
        referenceDate,
        referenceEventHypothesis: hypothesisLabel,
        totalBarsReturned: normalizedRows.length,
        windowBefore: before,
        windowAfter: after,
        closeAfterOverBeforeRatio: closeRatio,
        volumeAfterOverBeforeRatio: volRatio,
        ohlcRangeInconsistencies,
        missingOpenOrVolumeBars,
        classification,
        captureSeq: seq,
        limitations: [
          'ARS CEDEAR prices reflect both US underlying return and local CCL exchange-rate return across the event date.',
          'BYMA CEDEAR program ratio changes (Banco Comafi) can neutralize or alter US split ratios in ARS terms.',
        ],
      });
    } catch (err: unknown) {
      if (!stopping) recordError('data912', `historical:${ticker}`, err);
    }
  };

  // =========================================================================
  // START SELECTED PROVIDERS INDEPENDENTLY
  // =========================================================================
  let startedProvidersCount = 0;

  // --- Start Tradier ---
  if (providerTracking.tradier.requested) {
    if (!providerTracking.tradier.configured) {
      providerTracking.tradier.status = 'MISSING_CREDENTIALS';
      providerTracking.tradier.statusReason = 'TRADIER_TOKEN / TRADIER_API_TOKEN missing in environment';
    } else {
      const startTradierSession = async (): Promise<{ sessionId: string; wsUrl: string } | null> => {
        const postSession = async (cfg: TradierConfig) =>
          httpFn(`${cfg.restBaseUrl}/markets/events/session`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${String(cfg.accessToken)}`,
              Accept: 'application/json',
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
            signal: abortController.signal,
          });
        const attemptedCfg = tradierCfg;
        let res = await postSession(attemptedCfg);
        if (!res.ok) {
          const alt = resolveTradierSessionRetryConfig(attemptedCfg, res.status);
          if (alt !== null) {
            const retryRes = await postSession(alt);
            if (retryRes.ok) {
              tradierCfg = alt;
              res = retryRes;
            }
          }
        }
        if (!res.ok) {
          recordError('tradier', 'create_session', `HTTP ${String(res.status)}`);
          return null;
        }
        const body: unknown = JSON.parse(res.text);
        const streamObj = isRecord(body) && isRecord(body['stream']) ? body['stream'] : null;
        const wsSessionId =
          streamObj !== null && typeof streamObj['sessionid'] === 'string'
            ? streamObj['sessionid'].trim()
            : '';
        if (wsSessionId === '') {
          recordError('tradier', 'create_session', 'Missing stream.sessionid');
          return null;
        }
        dynamicSecrets.add(wsSessionId);
        const wsUrl =
          streamObj !== null && typeof streamObj['url'] === 'string' && streamObj['url'].trim() !== ''
            ? streamObj['url'].trim()
            : tradierCfg.wsBaseUrl;
        return { sessionId: wsSessionId, wsUrl };
      };

      const connectTradierWsLoop = (attempt: number, activeGapIdx: number | null): void => {
        if (stopping) return;
        void (async () => {
          const sessionInfo = await startTradierSession().catch((err: unknown) => {
            if (!stopping) recordError('tradier', 'create_session', err);
            return null;
          });
          if (stopping) return;
          if (sessionInfo === null) {
            if (attempt < MAX_RECONNECT_ATTEMPTS && nowMsFn() < deadlineMs) {
              reconnectAttemptCount += 1;
              const delay = Math.min(30_000, 2_000 * Math.pow(2, attempt), Math.max(250, deadlineMs - nowMsFn()));
              const t = setTimeout(() => {
                activeTimers.delete(t);
                connectTradierWsLoop(attempt + 1, activeGapIdx);
              }, delay);
              activeTimers.add(t);
            }
            return;
          }

          const sock = wsFactory(sessionInfo.wsUrl);
          activeSockets.add(sock);
          sock.onOpen = () => {
            if (stopping) return;
            const openMs = nowMsFn();
            if (activeGapIdx !== null) {
              const gap = captureGaps[activeGapIdx];
              if (gap !== undefined && gap.endedAtMs === null) {
                gap.endedAtMs = openMs;
                gap.durationMs = openMs - gap.startedAtMs;
              }
            }
            sock.send(
              JSON.stringify({
                symbols: [...TRADIER_PROBE_SYMBOLS],
                sessionid: sessionInfo.sessionId,
                filter: [...TRADIER_WS_STREAM_FILTERS],
                linebreak: true,
              }),
            );
          };
          sock.onMessage = (text) => {
            if (stopping) return;
            const rxMs = nowMsFn();
            providerTracking.tradier.windowEndMs = rxMs;
            for (const rawLine of text.split('\n')) {
              const line = rawLine.trim();
              if (line === '') continue;
              try {
                const parsed: unknown = JSON.parse(line);
                if (Array.isArray(parsed)) {
                  for (const item of parsed) {
                    if (isRecord(item)) ingestTradierWsEvent(item, rxMs);
                  }
                } else if (isRecord(parsed)) {
                  ingestTradierWsEvent(parsed, rxMs);
                }
              } catch {
                // Non-JSON frame ignored
              }
            }
          };
          sock.onClose = (code, reason) => {
            activeSockets.delete(sock);
            if (stopping) return;
            wsDisconnectCount += 1;
            const discMs = nowMsFn();
            const gapIdx =
              captureGaps.push({
                provider: 'tradier',
                startedAtMs: discMs,
                endedAtMs: null,
                durationMs: null,
                reason: redactSecrets(`ws_close_${String(code)}:${reason}`, getSecrets()),
              }) - 1;
            if (attempt < MAX_RECONNECT_ATTEMPTS && discMs < deadlineMs) {
              reconnectAttemptCount += 1;
              const delay = Math.min(30_000, 2_000 * Math.pow(2, attempt), Math.max(250, deadlineMs - discMs));
              const t = setTimeout(() => {
                activeTimers.delete(t);
                connectTradierWsLoop(attempt + 1, gapIdx);
              }, delay);
              activeTimers.add(t);
            }
          };
          sock.onError = (err) => {
            if (!stopping) recordError('tradier', 'ws_error', err);
          };
        })();
      };

      providerTracking.tradier.started = true;
      providerTracking.tradier.status = 'ACTIVE_COMPLETED';
      providerTracking.tradier.windowStartMs = nowMsFn();
      startedProvidersCount += 1;
      connectTradierWsLoop(0, null);

      let tradierRestRunning = false;
      const runTradierRestSafe = async () => {
        if (tradierRestRunning || stopping) {
          if (tradierRestRunning) skippedOverlappingPolls += 1;
          return;
        }
        tradierRestRunning = true;
        try {
          await pollTradierRestQuotes();
        } finally {
          tradierRestRunning = false;
        }
      };
      await runTradierRestSafe();
      const restTimer = setInterval(() => {
        void runTradierRestSafe();
      }, tradierRestIntervalMs);
      activeTimers.add(restTimer);
    }
  }

  // --- Start Primary / Eco XOMS ---
  if (providerTracking.xoms.requested) {
    if (!providerTracking.xoms.configured) {
      providerTracking.xoms.status = 'MISSING_CREDENTIALS';
      providerTracking.xoms.statusReason = 'PRIMARY_USERNAME / PRIMARY_PASSWORD missing in environment';
    } else {
      try {
        const authRes = await httpFn(`${primaryCfg.apiUrl}/auth/getToken`, {
          method: 'POST',
          headers: {
            'X-Username': primaryCfg.username,
            'X-Password': primaryCfg.password,
          },
          timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
          signal: abortController.signal,
        });
        const token = authRes.headers['x-auth-token']?.trim() ?? '';
        if (!authRes.ok || token === '') {
          providerTracking.xoms.status = 'DEGRADED_OR_FAILED';
          providerTracking.xoms.statusReason = `XOMS auth failed (HTTP ${String(authRes.status)})`;
          recordError('xoms', 'auth_getToken', `HTTP ${String(authRes.status)} or missing X-Auth-Token`);
        } else {
          dynamicSecrets.add(token);
          const products: { marketId: string; symbol: string }[] = [];

          if (options.bymaSymbols.length > 0) {
            xomsMetricsState.discoverySource = 'CLI_OVERRIDE';
            const hasSpot = options.bymaSymbols.some((s) => s.toUpperCase().includes('GGAL'));
            if (!hasSpot) {
              products.push({ marketId: 'MERV', symbol: XOMS_DEFAULT_SPOT_SYMBOL });
            }
            for (const sym of options.bymaSymbols) {
              products.push({ marketId: 'MERV', symbol: sym });
            }
          } else {
            try {
              const catRes = await httpFn(`${primaryCfg.apiUrl}/rest/instruments/all`, {
                method: 'GET',
                headers: { 'X-Auth-Token': token, Accept: 'application/json' },
                timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
                signal: abortController.signal,
              });
              if (catRes.ok) {
                const catBody: unknown = JSON.parse(catRes.text);
                const rawInst =
                  isRecord(catBody) && Array.isArray(catBody['instruments']) ? catBody['instruments'] : [];
                const nowSec = Math.floor(nowMsFn() / 1_000);
                const preliminary = selectProbeBymaProducts(rawInst, nowSec, null);

                let spotPriceRef: number | null = null;
                try {
                  const spotMdRes = await httpFn(
                    `${primaryCfg.apiUrl}/rest/marketdata/get?marketId=${encodeURIComponent(preliminary.spotProduct.marketId)}&symbol=${encodeURIComponent(preliminary.spotProduct.symbol)}&entries=LA,CL&depth=1`,
                    {
                      method: 'GET',
                      headers: { 'X-Auth-Token': token, Accept: 'application/json' },
                      timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
                      signal: abortController.signal,
                    },
                  );
                  if (spotMdRes.ok) {
                    const spotMdBody: unknown = JSON.parse(spotMdRes.text);
                    if (isRecord(spotMdBody) && spotMdBody['status'] === 'OK' && isRecord(spotMdBody['marketData'])) {
                      const mdNode = spotMdBody['marketData'];
                      const laNode = isRecord(mdNode['LA']) ? mdNode['LA'] : null;
                      const clNode = isRecord(mdNode['CL']) ? mdNode['CL'] : null;
                      spotPriceRef =
                        (laNode !== null ? readPosNum(laNode['price']) : null) ??
                        (clNode !== null ? readPosNum(clNode['price']) : null);
                    }
                  }
                } catch {
                  // Optional ATM reference; falls back cleanly to index-based selection
                }

                const selection = selectProbeBymaProducts(rawInst, nowSec, spotPriceRef);
                for (const prod of selection.products) {
                  products.push(prod);
                }
                xomsMetricsState.discoverySource = selection.discoverySource;
                if (selection.discoverySource === 'SPOT_ONLY_FALLBACK') {
                  limitations.push(
                    'Primary /rest/instruments/all returned no active GFGC*/GFGV* 24hs series; XOMS subscribed to GGAL spot only without inventing option symbols.',
                  );
                }
                sink.write({
                  fileKey: 'xoms_discovery',
                  provider: 'xoms',
                  channel: 'rest:/rest/instruments/all',
                  symbol: null,
                  eventType: 'catalog_discovery',
                  receiveTimeMs: nowMsFn(),
                  providerEventTimeMs: null,
                  httpMeta: { status: catRes.status },
                  payload: {
                    selectedProducts: products,
                    totalCatalogEntries: selection.totalCatalogEntries,
                    spotPriceRef,
                  },
                });
              } else {
                products.push({ marketId: 'MERV', symbol: XOMS_DEFAULT_SPOT_SYMBOL });
                xomsMetricsState.discoverySource = 'SPOT_ONLY_FALLBACK';
                limitations.push(
                  `Primary /rest/instruments/all failed with HTTP ${String(catRes.status)}; continuing with GGAL 24hs spot only.`,
                );
                recordError('xoms', 'discover_instruments', `HTTP ${String(catRes.status)}`);
              }
            } catch (discErr: unknown) {
              products.push({ marketId: 'MERV', symbol: XOMS_DEFAULT_SPOT_SYMBOL });
              xomsMetricsState.discoverySource = 'SPOT_ONLY_FALLBACK';
              limitations.push('Primary instrument discovery failed; continuing with GGAL 24hs spot only.');
              recordError('xoms', 'discover_instruments', discErr);
            }
          }

          xomsMetricsState.subscribedProducts = products;
          const wsDiagnostics = { received: 0, recorded: 0, errors: 0, invalidMessages: 0 };
          providerTracking.xoms.started = true;
          providerTracking.xoms.status = 'ACTIVE_COMPLETED';
          providerTracking.xoms.windowStartMs = nowMsFn();
          providerTracking.xoms.details = {
            discoverySource: xomsMetricsState.discoverySource,
            subscribedProducts: products,
            wsDiagnostics,
          };
          startedProvidersCount += 1;

          const connectXomsWsLoop = (attempt: number, activeGapIdx: number | null): void => {
            if (stopping) return;
            const sock = wsFactory(primaryCfg.wsUrl, { 'X-Auth-Token': token });
            activeSockets.add(sock);
            let hbTimer: ReturnType<typeof setInterval> | null = null;
            const clearHb = (): void => {
              if (hbTimer !== null) {
                clearInterval(hbTimer);
                activeTimers.delete(hbTimer);
                hbTimer = null;
              }
            };
            sock.onOpen = () => {
              if (stopping) return;
              const openMs = nowMsFn();
              if (activeGapIdx !== null) {
                const gap = captureGaps[activeGapIdx];
                if (gap !== undefined && gap.endedAtMs === null) {
                  gap.endedAtMs = openMs;
                  gap.durationMs = openMs - gap.startedAtMs;
                }
              }
              sock.send(
                JSON.stringify({
                  type: 'smd',
                  level: XOMS_SMD_LEVEL,
                  depth: XOMS_SMD_DEPTH,
                  entries: [...XOMS_SMD_ENTRIES],
                  products,
                }),
              );
              clearHb();
              hbTimer = setInterval(() => {
                if (stopping) return;
                try {
                  sock.ping();
                } catch {
                  // Close/error listeners handle transport failure
                }
              }, XOMS_WS_HEARTBEAT_MS);
              activeTimers.add(hbTimer);
            };
            sock.onMessage = (text) => {
              if (stopping) return;
              const rxMs = nowMsFn();
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = undefined;
              }
              const frame = isRecord(parsed) ? parsed : null;
              if (frame?.['type'] === 'Md' && isRecord(frame['marketData'])) {
                providerTracking.xoms.windowEndMs = rxMs;
                ingestXomsMdFrame(frame, rxMs);
                return;
              }

              const diagnosticText = (value: unknown): string | null => {
                if (typeof value !== 'string' || value.trim() === '') return null;
                const safe = redactSecrets(value.trim(), getSecrets());
                if (/(?:\b(?:Bearer|Basic)\s+|(?:token|cookie|secret|password|api[-_ ]?key|authorization|credential|session[-_ ]?id)\s*[:=]|[\w.~+/-]{24,})/i.test(safe)) {
                  return '[REDACTED]';
                }
                return safe.slice(0, XOMS_WS_DIAGNOSTIC_TEXT_LIMIT);
              };
              const type = diagnosticText(frame?.['type']);
              const status = diagnosticText(frame?.['status'])?.toUpperCase() ?? null;
              // Unstructured messages can carry an opaque credential. Record their shape only.
              const plainReply = parsed === undefined && /^(?:OK|ACK|PING|PONG|INVALID_MESSAGE)$/i.test(text.trim())
                ? text.trim()
                : null;
              const message = diagnosticText(frame?.['description'] ?? frame?.['message'] ?? plainReply);
              const code = diagnosticText(frame?.['code'] ?? frame?.['errorCode']);
              const invalidMessage = [message, code, status, type]
                .some((value) => value?.toUpperCase() === 'INVALID_MESSAGE');
              const isError = status === 'ERROR' || invalidMessage;
              wsDiagnostics.received += 1;
              if (isError) wsDiagnostics.errors += 1;
              if (invalidMessage) wsDiagnostics.invalidMessages += 1;
              if (wsDiagnostics.recorded >= XOMS_WS_DIAGNOSTIC_LIMIT) return;
              wsDiagnostics.recorded += 1;
              const errorMessage = message ?? code ?? 'XOMS WS error frame';
              if (isError) errors.push({ atMs: rxMs, provider: 'xoms', phase: 'ws_smd', message: errorMessage });
              sink.write({
                fileKey: 'probe_events',
                provider: 'xoms',
                channel: 'lifecycle:ws_smd',
                symbol: null,
                eventType: isError ? 'ERROR' : 'WS_NON_MD',
                receiveTimeMs: rxMs,
                providerEventTimeMs: null,
                payload: {
                  phase: 'ws_smd',
                  format: frame !== null ? 'json_object' : parsed === undefined ? 'text' : 'other_json',
                  textBytes: Buffer.byteLength(text),
                  type,
                  status,
                  code,
                  message: isError ? errorMessage : message,
                },
              });
            };
            sock.onClose = (code, reason) => {
              clearHb();
              activeSockets.delete(sock);
              if (stopping) return;
              wsDisconnectCount += 1;
              const discMs = nowMsFn();
              const gapIdx =
                captureGaps.push({
                  provider: 'xoms',
                  startedAtMs: discMs,
                  endedAtMs: null,
                  durationMs: null,
                  reason: redactSecrets(`ws_close_${String(code)}:${reason}`, getSecrets()),
                }) - 1;
              if (attempt < MAX_RECONNECT_ATTEMPTS && discMs < deadlineMs) {
                reconnectAttemptCount += 1;
                const delay = Math.min(30_000, 2_000 * Math.pow(2, attempt), Math.max(250, deadlineMs - discMs));
                const t = setTimeout(() => {
                  activeTimers.delete(t);
                  connectXomsWsLoop(attempt + 1, gapIdx);
                }, delay);
                activeTimers.add(t);
              }
            };
            sock.onError = (err) => {
              if (!stopping) recordError('xoms', 'ws_error', err);
            };
          };
          connectXomsWsLoop(0, null);
        }
      } catch (err: unknown) {
        providerTracking.xoms.status = 'DEGRADED_OR_FAILED';
        providerTracking.xoms.statusReason = formatRedactedError(err, getSecrets(), 'xoms_init_failed');
        recordError('xoms', 'init', err);
      }
    }
  }

  // --- Start Data912 REST ---
  if (providerTracking.data912.requested) {
    providerTracking.data912.started = true;
    providerTracking.data912.status = 'ACTIVE_COMPLETED';
    providerTracking.data912.windowStartMs = nowMsFn();
    startedProvidersCount += 1;

    await Promise.all([
      ...DATA912_LIVE_ENDPOINTS.map((ep) => pollData912LiveEndpoint(ep)),
      runData912HistoricalAudit('NVDA', '2024-06-10', 'Reference NVDA 10:1 split corporate event'),
      runData912HistoricalAudit('AAPL', '2024-01-24', 'Hypothesized Comafi CEDEAR ratio 10:1 -> 20:1 event'),
    ]);
    providerTracking.data912.windowEndMs = nowMsFn();

    if (!stopping) {
      const d912Timer = setInterval(() => {
        for (const ep of DATA912_LIVE_ENDPOINTS) {
          void pollData912LiveEndpoint(ep);
        }
        providerTracking.data912.windowEndMs = nowMsFn();
      }, data912PollIntervalMs);
      activeTimers.add(d912Timer);
    }
  }

  // Wait for session duration or controlled termination if at least one provider started
  if (startedProvidersCount === 0) {
    terminationReason = 'NO_PROVIDERS_AVAILABLE';
    stopping = true;
  } else if (!stopping) {
    const remainingMs = Math.max(1, deadlineMs - nowMsFn());
    const durationTimer = setTimeout(() => {
      activeTimers.delete(durationTimer);
      triggerStop('COMPLETED_DURATION');
    }, remainingMs);
    activeTimers.add(durationTimer);
    await stopPromise;
  }

  if (deps.registerSignals !== false) {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
  }

  const endedAtMs = nowMsFn();
  for (const gap of captureGaps) {
    if (gap.endedAtMs === null) {
      gap.endedAtMs = endedAtMs;
      gap.durationMs = endedAtMs - gap.startedAtMs;
    }
  }
  await sink.closeAll();

  // =========================================================================
  // BUILD METRICS & HYPOTHESES REPORT
  // =========================================================================
  const tradierMetrics = providerTracking.tradier.started
    ? {
        cumulativeVolume: {
          fieldPresence: {
            cvolPresent: tradierMetricsState.cvolPresent,
            cvolValid: tradierMetricsState.cvolValid,
            cumvolPresent: tradierMetricsState.cumvolPresent,
            cumvolValid: tradierMetricsState.cumvolValid,
            cumsizePresent: tradierMetricsState.cumsizePresent,
            cumsizeValid: tradierMetricsState.cumsizeValid,
          },
          monotonicity: {
            increments: tradierMetricsState.cumIncrements,
            equalRepeats: tradierMetricsState.cumEqualRepeats,
            regressions: tradierMetricsState.cumRegressions,
            regressionEvidenceSeqs: tradierMetricsState.cumRegressionSeqs,
          },
          wsMinusRestVolume: {
            ...tradierMetricsState.wsVsRestVolumeDiffs.summarize(
              'No temporally proximate WS cumulative volume and REST quote volume pairs (<= 5s) observed',
            ),
            comparableObservations: tradierMetricsState.wsVsRestVolumeDiffs.count,
            comparisonCriterion: 'Same symbol and |restReceiveMs - wsCumReceiveMs| <= 5000 ms',
            evidenceSeqs: tradierMetricsState.wsVsRestVolumeComparableSeqs,
          },
        },
        unitsAndSizes: {
          bidSizeDistribution: tradierMetricsState.bidSizeSample.summarize('No valid bidsz observations'),
          askSizeDistribution: tradierMetricsState.askSizeSample.summarize('No valid asksz observations'),
          tradeSizeDistribution: tradierMetricsState.tradeSizeSample.summarize('No valid trade/timesale size observations'),
          oddLotAndRoundLotCounts: {
            bidSizeLt100: tradierMetricsState.bidSizeLt100,
            bidSizeDivisibleBy100: tradierMetricsState.bidSizeDiv100,
            askSizeLt100: tradierMetricsState.askSizeLt100,
            askSizeDivisibleBy100: tradierMetricsState.askSizeDiv100,
            tradeSizeLt100: tradierMetricsState.tradeSizeLt100,
            tradeSizeDivisibleBy100: tradierMetricsState.tradeSizeDiv100,
          },
          wsVsRestQuoteSizeComparison: {
            comparableCount: tradierMetricsState.wsToRestSizeComparableCount,
            comparisonCriterion: 'Same symbol, same side, exact price match (<= 1e-6), and |restReceiveMs - wsQuoteReceiveMs| <= 2000 ms',
            ratioApprox1x: tradierMetricsState.wsToRestRatioApprox1,
            ratioApprox0_01x: tradierMetricsState.wsToRestRatioApprox001,
            ratioApprox100x: tradierMetricsState.wsToRestRatioApprox100,
            ratioOther: tradierMetricsState.wsToRestRatioOther,
            evidenceSeqs: tradierMetricsState.wsToRestSizeSeqs,
          },
        },
        flagsAndExchange: {
          eventCounts: Object.fromEntries(tradierMetricsState.eventCounts.entries()),
          flagFrequencies: Object.fromEntries(tradierMetricsState.flagFreq.entries()),
          exchangeFrequencies: Object.fromEntries(tradierMetricsState.exchFreq.entries()),
          flagMissingByEvent: Object.fromEntries(tradierMetricsState.flagMissingByEvent.entries()),
          exchangeMissingByEvent: Object.fromEntries(tradierMetricsState.exchMissingByEvent.entries()),
        },
        latencyAndIntegrity: {
          receiveMinusEventMs: tradierMetricsState.latencyMsSample.summarize(
            'No Tradier WS events with valid provider timestamps observed',
          ),
          missingTimestamps: tradierMetricsState.missingTimestampCount,
          negativeTimeDeltas: {
            count: tradierMetricsState.negativeLatencyCount,
            distributionMs: tradierMetricsState.negativeLatencySample.summarize('No negative time deltas observed'),
            note: 'Negative receiveTimeMs - eventTimeMs may indicate clock skew or provider timestamp rounding/semantics rather than network latency.',
          },
          lockedQuoteRate: rateOrNull(
            tradierMetricsState.lockedQuotes,
            tradierMetricsState.bilateralQuotesValid,
            'No valid bilateral quotes observed',
          ),
          crossedQuoteRate: rateOrNull(
            tradierMetricsState.crossedQuotes,
            tradierMetricsState.bilateralQuotesValid,
            'No valid bilateral quotes observed',
          ),
          outOfOrderEvents: {
            quoteDomain: tradierMetricsState.outOfOrderQuotes,
            tradeTimesaleDomain: tradierMetricsState.outOfOrderTrades,
          },
        },
      }
    : null;

  const xomsMetrics = providerTracking.xoms.started
    ? {
        updateSemantics: {
          biExplicitEmptyCount: xomsMetricsState.biEmptyCount,
          biAbsentCount: xomsMetricsState.biAbsentCount,
          biMalformedCount: xomsMetricsState.biMalformedCount,
          ofExplicitEmptyCount: xomsMetricsState.ofEmptyCount,
          ofAbsentCount: xomsMetricsState.ofAbsentCount,
          ofMalformedCount: xomsMetricsState.ofMalformedCount,
          transitionsWithLevelsToEmpty: {
            bid: xomsMetricsState.biTransitionsToEmpty,
            ask: xomsMetricsState.ofTransitionsToEmpty,
          },
          transitionsEmptyToWithLevels: {
            bid: xomsMetricsState.biTransitionsFromEmpty,
            ask: xomsMetricsState.ofTransitionsFromEmpty,
          },
        },
        depth: {
          levelCountHistogram: Object.fromEntries(xomsMetricsState.depthLevelHistogram.entries()),
          fullFiveLevelSideUpdates: xomsMetricsState.fullFiveLevelFrames,
          partialOrThinSideUpdates: xomsMetricsState.partialOrThinFrames,
          ambiguousSnapshotVsDeltaUpdates: xomsMetricsState.ambiguousDepthFrames,
        },
        cadence: {
          interMessageIntervalMsBySymbol: Object.fromEntries(
            [...xomsMetricsState.cadenceBySymbol.entries()].map(([sym, sample]) => [
              sym,
              sample.summarize(`Fewer than 2 Md messages for ${sym}`),
            ]),
          ),
          burstIntervalsLe50ms: xomsMetricsState.burstIntervalsLe50ms,
          quietGapsGe10s: xomsMetricsState.quietGapsGe10s,
        },
        bymaOptionsDimensionality: {
          biSize: xomsMetricsState.optionBiSize.summarize('No option BI sizes observed'),
          ofSize: xomsMetricsState.optionOfSize.summarize('No option OF sizes observed'),
          laSize: xomsMetricsState.optionLaSize.summarize('No option LA sizes observed'),
          nv: xomsMetricsState.optionNv.summarize('No option NV values observed'),
          ev: xomsMetricsState.optionEv.summarize('No option EV/TV values observed'),
          laPriceTimes100: xomsMetricsState.optionLaPriceTimes100.summarize('No option LA prices observed'),
          alignedCumulativeIncrements: {
            comparableCount: xomsMetricsState.optionAlignedCumDeltas,
            comparisonCriterion: 'Consecutive frames on same option with dNV > 0, dEV > 0, and valid LA.price > 0',
            compatibleWithMultiplier1: xomsMetricsState.optionEvidenceMult1,
            compatibleWithMultiplier100: xomsMetricsState.optionEvidenceMult100,
            ambiguousOrOther: xomsMetricsState.optionEvidenceAmbiguous,
            evidenceSeqs: xomsMetricsState.optionDimensionalitySeqs,
          },
        },
      }
    : null;

  const data912Metrics = providerTracking.data912.started
    ? {
        liveEndpoints: Object.fromEntries(
          [...d912EndpointStats.entries()].map(([ep, acc]) => [
            ep,
            {
              polls: acc.polls,
              okResponses: acc.okResponses,
              errorResponses: acc.errorResponses,
              pollingIntervalConfiguredMs: data912PollIntervalMs,
              httpCacheStatusCounts: Object.fromEntries(acc.cfCacheStatusCounts.entries()),
              httpObjectAgeSec: {
                ...acc.ageSecSample.summarize('No numeric Age headers present in HTTP responses'),
                explicitZeroCount: acc.ageZeroCount,
                absentHeaderCount: acc.ageAbsentCount,
              },
              etagChanges: acc.etagChanges,
              lastModifiedChanges: acc.lastModifiedChanges,
              observedPayloadChanges: {
                count: acc.payloadChanges,
                intervalsMs: acc.payloadChangeIntervalsMs.summarize('Fewer than 2 payload changes observed'),
              },
              observedEffectivePriceChanges: {
                count: acc.priceChanges,
                intervalsMs: acc.priceChangeIntervalsMs.summarize('Fewer than 2 effective price changes observed'),
              },
              verifiableMarketDataAgeSec: {
                providerTimestampsPresent: acc.providerTimestampsPresent,
                providerTimestampsMissing: acc.providerTimestampsMissing,
                ageSecDistribution: acc.verifiableMarketAgeSec.summarize(
                  'Data912 rows did not include verifiable date/updated_at provider timestamps',
                ),
              },
              evidenceSeqs: acc.sampleSeqs,
            },
          ]),
        ),
        argOptionsFieldSeparation: {
          rowsInspected: d912OptionsFieldAnalysis.rowsInspected,
          vPresent: d912OptionsFieldAnalysis.vPresent,
          vZero: d912OptionsFieldAnalysis.vZero,
          vDistribution: d912OptionsFieldAnalysis.vSample.summarize('No valid v values in /live/arg_options'),
          cPresent: d912OptionsFieldAnalysis.cPresent,
          cDistribution: d912OptionsFieldAnalysis.cSample.summarize('No valid c values in /live/arg_options'),
          qOpPresent: d912OptionsFieldAnalysis.qOpPresent,
          qOpZero: d912OptionsFieldAnalysis.qOpZero,
          qOpOnlyWithoutV: d912OptionsFieldAnalysis.qOpOnlyWithoutV,
          qOpDistribution: d912OptionsFieldAnalysis.qOpSample.summarize('No valid q_op values in /live/arg_options'),
          vOverQOpRatioWhenBothPositive: d912OptionsFieldAnalysis.vOverQOpRatioSample.summarize(
            'No rows with both v > 0 and q_op > 0',
          ),
        },
        historicalCedearAudits: historicalAudits,
      }
    : null;

  // Hypotheses classification (SUPPORTED | CONTRADICTED | INCONCLUSIVE | NOT_TESTED)
  const hypotheses: HypothesisEvaluation[] = [];

  // H1: Tradier quote sizes scale (1x vs 100x vs REST)
  if (!providerTracking.tradier.started) {
    hypotheses.push({
      id: 'H_TRADIER_QUOTE_SIZE_UNIT',
      provider: 'tradier',
      statement: 'Tradier WS bidsz/asksz match REST bidsize/asksize 1:1 (hundreds/lots vs shares)',
      status: 'NOT_TESTED',
      sampleSize: 0,
      evidence: { reason: providerTracking.tradier.statusReason ?? 'Tradier provider not started' },
      evidenceRecordSeqs: [],
      limitations: ['Requires live market hours with simultaneous WS quotes and REST snapshots.'],
    });
  } else {
    const nComp = tradierMetricsState.wsToRestSizeComparableCount;
    const status: HypothesisVerdict =
      nComp < 10
        ? 'INCONCLUSIVE'
        : tradierMetricsState.wsToRestRatioApprox1 / nComp >= 0.9
          ? 'SUPPORTED'
          : tradierMetricsState.wsToRestRatioApprox1 === 0
            ? 'CONTRADICTED'
            : 'INCONCLUSIVE';
    hypotheses.push({
      id: 'H_TRADIER_QUOTE_SIZE_UNIT',
      provider: 'tradier',
      statement: 'Tradier WS bidsz/asksz match REST bidsize/asksize 1:1 on price-aligned proximate quotes',
      status,
      sampleSize: nComp,
      evidence: {
        ratioApprox1x: tradierMetricsState.wsToRestRatioApprox1,
        ratioApprox0_01x: tradierMetricsState.wsToRestRatioApprox001,
        ratioApprox100x: tradierMetricsState.wsToRestRatioApprox100,
        ratioOther: tradierMetricsState.wsToRestRatioOther,
      },
      evidenceRecordSeqs: tradierMetricsState.wsToRestSizeSeqs,
      limitations: [
        'Matching WS and REST bidsize/asksize shows cross-endpoint consistency within Tradier, not whether both report shares vs round lots of 100 shares without exchange print cross-checks.',
      ],
    });
  }

  // H2: XOMS BYMA option multiplier 100 in EV vs NV * LA.price
  if (!providerTracking.xoms.started) {
    hypotheses.push({
      id: 'H_XOMS_BYMA_OPTION_MULTIPLIER_100',
      provider: 'xoms',
      statement: 'BYMA option cumulative effective volume increments satisfy dEV ~= dNV * LA.price * 100',
      status: 'NOT_TESTED',
      sampleSize: 0,
      evidence: { reason: providerTracking.xoms.statusReason ?? 'XOMS provider not started' },
      evidenceRecordSeqs: [],
      limitations: ['Requires active BYMA option trades over XOMS WebSocket.'],
    });
  } else {
    const nOpt = xomsMetricsState.optionAlignedCumDeltas;
    const status: HypothesisVerdict =
      nOpt < 5
        ? 'INCONCLUSIVE'
        : xomsMetricsState.optionEvidenceMult100 / nOpt >= 0.8
          ? 'SUPPORTED'
          : xomsMetricsState.optionEvidenceMult1 / nOpt >= 0.8
            ? 'CONTRADICTED'
            : 'INCONCLUSIVE';
    hypotheses.push({
      id: 'H_XOMS_BYMA_OPTION_MULTIPLIER_100',
      provider: 'xoms',
      statement: 'BYMA option cumulative effective volume increments satisfy dEV ~= dNV * LA.price * 100',
      status,
      sampleSize: nOpt,
      evidence: {
        compatibleWithMultiplier100: xomsMetricsState.optionEvidenceMult100,
        compatibleWithMultiplier1: xomsMetricsState.optionEvidenceMult1,
        ambiguousOrOther: xomsMetricsState.optionEvidenceAmbiguous,
      },
      evidenceRecordSeqs: xomsMetricsState.optionDimensionalitySeqs,
      limitations: ['Requires multiple trades within the session to align dNV and dEV without batching skew.'],
    });
  }

  // H3: Data912 ~20s cadence vs ~7200s delay
  if (!providerTracking.data912.started) {
    hypotheses.push({
      id: 'H_DATA912_NEAR_20S_CADENCE_VS_7200S_DELAY',
      provider: 'data912',
      statement: 'Data912 /live/arg_stocks updates on ~20s order during active BYMA trading rather than ~7200s delayed snapshots',
      status: 'NOT_TESTED',
      sampleSize: 0,
      evidence: { reason: 'Data912 provider not started' },
      evidenceRecordSeqs: [],
      limitations: ['Data912 was excluded from --providers.'],
    });
  } else {
    const stocksAcc = d912EndpointStats.get('/live/arg_stocks');
    const intervalSummary = stocksAcc?.priceChangeIntervalsMs.summarize('Insufficient price changes') ?? null;
    const verAge = stocksAcc?.verifiableMarketAgeSec.summarize('No provider timestamps') ?? null;
    const nChanges = stocksAcc?.priceChanges ?? 0;
    let status: HypothesisVerdict = 'INCONCLUSIVE';
    if (verAge !== null && verAge.count >= 5 && verAge.p50 !== null) {
      if (verAge.p50 <= 60) status = 'SUPPORTED';
      else if (verAge.p50 >= 1_200) status = 'CONTRADICTED';
    }
    hypotheses.push({
      id: 'H_DATA912_NEAR_20S_CADENCE_VS_7200S_DELAY',
      provider: 'data912',
      statement: 'Data912 /live/arg_stocks exhibits verifiable ~20s market freshness rather than multi-minute/7200s delay',
      status,
      sampleSize: Math.max(nChanges, verAge?.count ?? 0),
      evidence: {
        priceChangesObserved: nChanges,
        priceChangeIntervalsMs: intervalSummary,
        verifiableMarketAgeSec: verAge,
        httpCacheAgeSec: stocksAcc?.ageSecSample.summarize('No HTTP Age header') ?? null,
      },
      evidenceRecordSeqs: stocksAcc?.sampleSeqs ?? [],
      limitations: [
        'Observed payload/price change intervals (~20s) measure upstream refresh cadence, NOT true market delay unless provider timestamps or simultaneous XOMS L1 reference quotes confirm contemporaneous price levels.',
      ],
    });
  }

  // H4: Data912 historical CEDEAR corporate-action continuity
  if (!providerTracking.data912.started || historicalAudits.length === 0) {
    hypotheses.push({
      id: 'H_DATA912_HISTORICAL_CEDEAR_SPLIT_CONTINUITY',
      provider: 'data912',
      statement: 'Data912 /historical/cedears series are retroactively adjusted across NVDA 2024-06-10 and AAPL 2024-01-24',
      status: 'NOT_TESTED',
      sampleSize: 0,
      evidence: {},
      evidenceRecordSeqs: [],
      limitations: ['Historical CEDEAR endpoints were not audited.'],
    });
  } else {
    const validAudits = historicalAudits.filter((a) => a.classification !== 'INSUFFICIENT_WINDOW_DATA');
    const hasUnadjustedJump = validAudits.some(
      (a) =>
        a.classification === 'NEAR_0_1X_UNADJUSTED_SPLIT' ||
        a.classification === 'NEAR_0_5X_RATIO_CHANGE',
    );
    const allContinuous =
      validAudits.length === historicalAudits.length &&
      validAudits.every((a) => a.classification === 'CONTINUOUS_OR_RETROADJUSTED');
    hypotheses.push({
      id: 'H_DATA912_HISTORICAL_CEDEAR_SPLIT_CONTINUITY',
      provider: 'data912',
      statement: 'Data912 /historical/cedears series are continuous across NVDA (2024-06-10) and AAPL (2024-01-24)',
      status:
        validAudits.length === 0
          ? 'INCONCLUSIVE'
          : hasUnadjustedJump
            ? 'CONTRADICTED'
            : allContinuous
              ? 'SUPPORTED'
              : 'INCONCLUSIVE',
      sampleSize: validAudits.length,
      evidence: {
        audits: historicalAudits.map((a) => ({
          ticker: a.ticker,
          referenceDate: a.referenceDate,
          closeAfterOverBeforeRatio: a.closeAfterOverBeforeRatio,
          classification: a.classification,
        })),
      },
      evidenceRecordSeqs: historicalAudits
        .map((a) => a.captureSeq)
        .filter((s): s is number => s !== null),
      limitations: [
        'Continuity in ARS CEDEAR prices around a US split date can arise either from retroactive adjustment OR because Banco Comafi adjusted the CEDEAR conversion ratio simultaneously.',
      ],
    });
  }

  const startSec = Math.floor(startedAtMs / 1_000);
  const artParts = getBuenosAiresParts(startSec);
  const etParts = getMarketParts(startSec, 'EQUITY');
  const pad2 = (n: number) => String(n).padStart(2, '0');

  const summary: ProbeSummaryReport = {
    schemaVersion: 1,
    session: {
      sessionId,
      label: cleanLabel,
      startedAtMs,
      startedAtIsoUtc: new Date(startedAtMs).toISOString(),
      endedAtMs,
      endedAtIsoUtc: new Date(endedAtMs).toISOString(),
      elapsedMs: Math.max(0, endedAtMs - startedAtMs),
      requestedDurationMs,
      artStartWallTime: `${artParts.dateKey} ${pad2(artParts.hour)}:${pad2(artParts.minute)}:${pad2(artParts.second)} ART`,
      usEtStartWallTime: `${String(etParts.year)}-${pad2(etParts.month)}-${pad2(etParts.day)} ${pad2(Math.floor(etParts.minutesOfDay / 60))}:${pad2(etParts.minutesOfDay % 60)} ET`,
      outputDir,
      captureFiles: sink.pathsByFile,
    },
    configuration: {
      requestedProviders: options.providers,
      bymaSymbolsOverride: options.bymaSymbols,
      tradierSymbols: TRADIER_PROBE_SYMBOLS,
      tradierRestIntervalMs,
      data912PollIntervalMs,
      data912LiveEndpoints: DATA912_LIVE_ENDPOINTS,
      data912HistoricalTargets: ['/historical/cedears/NVDA', '/historical/cedears/AAPL'],
      xomsLevel: XOMS_SMD_LEVEL,
      xomsDepth: XOMS_SMD_DEPTH,
    },
    captureQuality: {
      totalRecordsWritten: sink.totalWritten,
      recordsByChannel: sink.countsByFile,
      wsDisconnectCount,
      reconnectAttemptCount,
      captureGaps,
      rateLimitBackoffs,
      skippedOverlappingPolls,
    },
    providers: providerTracking,
    metrics: {
      tradier: tradierMetrics,
      xoms: xomsMetrics,
      data912: data912Metrics,
    },
    hypotheses,
    limitations,
    errors,
    terminationReason,
  };

  const summaryPath = join(outputDir, 'summary.json');
  const sanitizedSummary = sanitizePayloadValue(summary, getSecrets()) as ProbeSummaryReport;
  writeFileSync(summaryPath, `${JSON.stringify(sanitizedSummary, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });

  const exitCode =
    sanitizedSummary.terminationReason === 'NO_PROVIDERS_AVAILABLE' ||
    sanitizedSummary.terminationReason === 'FATAL_ERROR'
      ? 2
      : 0;
  log(
    redactSecrets(
      `[liveFeedDiagnosticProbe] session=${sessionId} termination=${terminationReason} records=${String(sink.totalWritten)} summary=${summaryPath}`,
      getSecrets(),
    ),
  );
  return { exitCode, summaryPath, summary: sanitizedSummary };
}

function formatUsage(): string {
  return [
    'Usage:',
    '  npx tsx tools/liveFeedDiagnosticProbe.ts --session <label> --duration-min <N> [--providers tradier,xoms,data912] [--byma-symbols <csv>]',
  ].join('\n');
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
    console.log(formatUsage());
    process.exitCode = 0;
    return;
  }
  let parsed: ProbeCliOptions;
  try {
    parsed = parseProbeCliArgs(rawArgs);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[liveFeedDiagnosticProbe] CLI validation error: ${msg}\n${formatUsage()}`);
    process.exitCode = 1;
    return;
  }
  try {
    const res = await runLiveFeedDiagnosticProbe(parsed);
    process.exitCode = res.exitCode;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[liveFeedDiagnosticProbe] Fatal error: ${msg}`);
    process.exitCode = 2;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  void main();
}
