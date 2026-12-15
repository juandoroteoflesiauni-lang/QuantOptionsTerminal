import {
  advanceMonotonicSkewedClock,
  computeCompensatedQuoteAgeMs,
  sampleRestOffsetMs,
  type MonotonicSkewedClockState,
} from '../../core/clockSkew.js';
import type { Micros } from '../../core/execution/brokerContract.js';
import { parseDecimalToMicros } from '../../core/execution/decimalMicros.js';
import { parseOccSymbol } from '../../core/execution/occ.js';
import {
  computeSyntheticNbbo,
  type SyntheticNbboLegInput,
  type SyntheticNbboResult,
} from '../../core/execution/syntheticNbbo.js';
import {
  classifyOpraQuoteQuality,
  type LiveOptionQuoteSnapshot,
  type OpraQuoteQuality,
} from '../../core/opraOptionIntegrity.js';
import { normalizeUnifiedSnapshot } from '../../data/normalizeMacro.js';
import type {
  LoadUnifiedSnapshotResult,
  UnifiedOptionSnapshot,
  UnifiedStockSnapshot,
} from '../../data/macroTypes.js';
import type { FetchFn } from '../../data/types.js';

export const DEFAULT_LIVE_PRICING_MAX_QUOTE_AGE_MS = 15_000;
export const DEFAULT_MASSIVE_BASE_URL = 'https://api.massive.com';

export interface LiveUnderlyingQuoteObservation {
  readonly symbol: string;
  readonly price: number | null;
  readonly bid?: number | null;
  readonly ask?: number | null;
  readonly asOfUtcMs?: number | null;
}

export interface UnifiedOptionSnapshotQuoteDetail {
  readonly ticker: string;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly bidSize: number | null;
  readonly askSize: number | null;
  readonly quoteTimestampMs: number | null;
  readonly subSecondTimestamp: boolean;
}

export interface LiveSnapshotFallbackResponse {
  readonly stocks: readonly UnifiedStockSnapshot[];
  readonly options: readonly UnifiedOptionSnapshot[];
  readonly optionQuoteDetailsByTicker?: Readonly<Record<string, UnifiedOptionSnapshotQuoteDetail>>;
  readonly underlyingTimestampMs?: number | null;
  readonly underlyingHasSubSecondTimestamp?: boolean;
  readonly serverTimestampMs?: number | null;
  readonly serverHasSubSecondTimestamp?: boolean;
}

export interface LivePricingRuntimePort {
  getLiveOptionQuoteSnapshot(symbol: string): LiveOptionQuoteSnapshot | undefined;
  getLiveUnderlyingQuote?(symbol: string): LiveUnderlyingQuoteObservation | undefined;
  fetchOptionsUnifiedSnapshot(
    tickers: readonly string[],
  ): Promise<LiveSnapshotFallbackResponse | LoadUnifiedSnapshotResult>;
  nowWallMs(): number;
  hrtimeNs?(): bigint;
  getClockSkewState?(): MonotonicSkewedClockState | undefined;
}

export interface LivePricingLegSpec {
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
  readonly minTickMicros: Micros;
  readonly tradeCount60s?: number | null;
}

export interface PricedLegSnapshot extends SyntheticNbboLegInput {
  readonly opraSymbol: string;
  readonly source: 'WS' | 'REST_SNAPSHOT' | 'UNAVAILABLE';
  readonly quoteTimestampMs: number | null;
  readonly quoteSeq: number | null;
  readonly tradeTimestampMs: number | null;
  readonly tradeVolume: number;
  readonly tradeCount: number;
}

export interface LiveComboPricingResult {
  readonly underlying: string;
  readonly underlyingPriceMicros: Micros | null;
  readonly underlyingPriceSource: 'WS' | 'REST_SNAPSHOT' | 'UNAVAILABLE';
  readonly legs: readonly PricedLegSnapshot[];
  readonly nbbo: SyntheticNbboResult;
  readonly restFallbackTriggered: boolean;
  readonly restRequestTickers: readonly string[];
  readonly compensatedNowUtcMs: number;
  readonly clockState: MonotonicSkewedClockState;
}

function toOpraSymbol(symbol: string): string {
  const clean = symbol.trim().toUpperCase();
  const parsed = parseOccSymbol(clean.startsWith('O:') ? clean.slice(2) : clean);
  if (parsed !== null) {
    return `O:${parsed.compactSymbol}`;
  }
  return clean.startsWith('O:') ? clean : `O:${clean}`;
}

function priceNumberToMicros(value: number | null | undefined): Micros | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return parseDecimalToMicros(value.toFixed(6));
}

function parseProviderRawTimestampMs(raw: unknown): {
  readonly timestampMs: number | null;
  readonly subSecond: boolean;
} {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return { timestampMs: null, subSecond: false };
  }
  if (raw >= 1e17) {
    return { timestampMs: Math.floor(raw / 1_000_000), subSecond: true };
  }
  if (raw >= 1e14) {
    return { timestampMs: Math.floor(raw / 1_000), subSecond: true };
  }
  if (raw >= 1e12) {
    return { timestampMs: Math.floor(raw), subSecond: true };
  }
  if (raw >= 1e9) {
    return { timestampMs: Math.floor(raw * 1_000), subSecond: false };
  }
  return { timestampMs: null, subSecond: false };
}

function extractRawSnapshotDetails(rawPayload: unknown): {
  readonly optionDetails: Readonly<Record<string, UnifiedOptionSnapshotQuoteDetail>>;
  readonly underlyingTimestampMs: number | null;
  readonly underlyingHasSubSecondTimestamp: boolean;
} {
  if (rawPayload === null || typeof rawPayload !== 'object') {
    return { optionDetails: {}, underlyingTimestampMs: null, underlyingHasSubSecondTimestamp: false };
  }
  const results = (rawPayload as { readonly results?: unknown }).results;
  if (!Array.isArray(results)) {
    return { optionDetails: {}, underlyingTimestampMs: null, underlyingHasSubSecondTimestamp: false };
  }
  const optionDetails: Record<string, UnifiedOptionSnapshotQuoteDetail> = {};
  let underlyingTimestampMs: number | null = null;
  let underlyingHasSubSecondTimestamp = false;

  for (const row of results) {
    if (row === null || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const ticker = typeof rec['ticker'] === 'string' ? rec['ticker'].trim().toUpperCase() : '';
    const type = typeof rec['type'] === 'string' ? rec['type'].trim().toLowerCase() : '';
    const lastQuote =
      rec['last_quote'] !== null && typeof rec['last_quote'] === 'object'
        ? (rec['last_quote'] as Record<string, unknown>)
        : null;
    const lastTrade =
      rec['last_trade'] !== null && typeof rec['last_trade'] === 'object'
        ? (rec['last_trade'] as Record<string, unknown>)
        : null;

    if (type === 'options' || ticker.startsWith('O:')) {
      if (ticker === '') continue;
      const bidRaw = lastQuote?.['bid'] ?? lastQuote?.['p'] ?? lastQuote?.['b'];
      const askRaw = lastQuote?.['ask'] ?? lastQuote?.['P'] ?? lastQuote?.['a'];
      const bidSizeRaw = lastQuote?.['bid_size'] ?? lastQuote?.['s'];
      const askSizeRaw = lastQuote?.['ask_size'] ?? lastQuote?.['S'];
      const tsParsed = parseProviderRawTimestampMs(
        lastQuote?.['last_updated'] ?? lastQuote?.['sip_timestamp'] ?? lastQuote?.['t'],
      );
      optionDetails[ticker] = {
        ticker,
        bid: typeof bidRaw === 'number' && Number.isFinite(bidRaw) ? bidRaw : null,
        ask: typeof askRaw === 'number' && Number.isFinite(askRaw) ? askRaw : null,
        bidSize: typeof bidSizeRaw === 'number' && Number.isSafeInteger(bidSizeRaw) ? bidSizeRaw : null,
        askSize: typeof askSizeRaw === 'number' && Number.isSafeInteger(askSizeRaw) ? askSizeRaw : null,
        quoteTimestampMs: tsParsed.timestampMs,
        subSecondTimestamp: tsParsed.subSecond,
      };
    } else if (type === 'stocks') {
      const qTs = parseProviderRawTimestampMs(
        lastQuote?.['last_updated'] ??
          lastQuote?.['sip_timestamp'] ??
          lastTrade?.['sip_timestamp'] ??
          rec['last_updated'],
      );
      if (qTs.timestampMs !== null) {
        underlyingTimestampMs = qTs.timestampMs;
        underlyingHasSubSecondTimestamp = qTs.subSecond;
      }
    }
  }

  return { optionDetails, underlyingTimestampMs, underlyingHasSubSecondTimestamp };
}

/**
 * Builds a single-call `GET /v3/snapshot?ticker.any_of=UNDERLYING,O:leg1,...` fetcher
 * backed by an `OPTIONS_REST`-scoped `FetchFn` (routed cleanly by `MassiveKeyRouter`).
 */
export function createOptionsRestUnifiedSnapshotFetcher(options: {
  readonly fetchFn: FetchFn;
  readonly stocksFetchFn?: FetchFn;
  readonly apiKey?: string;
  readonly baseUrl?: string;
}): LivePricingRuntimePort['fetchOptionsUnifiedSnapshot'] {
  const baseUrl = (options.baseUrl ?? DEFAULT_MASSIVE_BASE_URL).replace(/\/+$/, '');
  const apiKey = options.apiKey?.trim() ?? '__MASSIVE_OPTIONS_POOL__';

  return async (tickers: readonly string[]): Promise<LiveSnapshotFallbackResponse> => {
    const clean = [...new Set(tickers.map((t) => t.trim().toUpperCase()).filter((t) => t !== ''))];
    if (clean.length === 0) {
      return { stocks: [], options: [], optionQuoteDetailsByTicker: {} };
    }
    const url = new URL('/v3/snapshot', baseUrl);
    url.searchParams.set('ticker.any_of', clean.join(','));
    url.searchParams.set('limit', String(clean.length));
    if (apiKey !== '' && apiKey !== '__MASSIVE_OPTIONS_POOL__') {
      url.searchParams.set('apiKey', apiKey);
    }

    const activeFetch = clean.some((t) => t.startsWith('O:'))
      ? options.fetchFn
      : (options.stocksFetchFn ?? options.fetchFn);
    const response = await activeFetch(url.toString());
    if (!response.ok) {
      throw new Error(`MASSIVE_OPTIONS_SNAPSHOT_HTTP_${String(response.status)}`);
    }
    const raw: unknown = JSON.parse(response.text);
    const normalized = normalizeUnifiedSnapshot(raw);
    const details = extractRawSnapshotDetails(raw);
    return {
      stocks: normalized.stocks,
      options: normalized.options,
      optionQuoteDetailsByTicker: details.optionDetails,
      underlyingTimestampMs: details.underlyingTimestampMs,
      underlyingHasSubSecondTimestamp: details.underlyingHasSubSecondTimestamp,
    };
  };
}

function isUsableQuality(quality: OpraQuoteQuality): boolean {
  return quality === 'VALID_TWO_SIDED' || quality === 'ONE_SIDED_ZERO_BID';
}

/**
 * Execution v2 hybrid pricing service:
 * 1. O(1) read of WS `LiveOptionQuoteSnapshot` preserving `bidSize`, `askSize`, `quoteQuality`,
 *    `quoteTimestampMs`, `quoteSeq`, `tradeTimestampMs`, `tradeVolume`, and `tradeCount`.
 * 2. Evaluates compensated quote age via `src/core/clockSkew.ts`.
 * 3. Falls back in **1 single REST call** to `GET /v3/snapshot?ticker.any_of=UNDERLYING,O:leg1,...`
 *    over `OPTIONS_REST` whenever any leg or the underlying is missing or stale.
 */
export class LivePricingService {
  private readonly maxQuoteAgeMs: number;
  private internalClockState: MonotonicSkewedClockState | undefined;
  private syntheticHrtimeNs = 1_000_000_000n;
  private lastWallObservedMs: number | null = null;

  public constructor(
    private readonly port: LivePricingRuntimePort,
    options: { readonly maxQuoteAgeMs?: number } = {},
  ) {
    const maxAge = options.maxQuoteAgeMs ?? DEFAULT_LIVE_PRICING_MAX_QUOTE_AGE_MS;
    if (!Number.isFinite(maxAge) || maxAge < 0) {
      throw new RangeError('INVALID_MAX_QUOTE_AGE_MS');
    }
    this.maxQuoteAgeMs = maxAge;
    this.internalClockState = port.getClockSkewState?.();
  }

  public getClockState(): MonotonicSkewedClockState | undefined {
    return this.port.getClockSkewState?.() ?? this.internalClockState;
  }

  public getLiveOptionQuoteSnapshot(symbol: string): LiveOptionQuoteSnapshot | undefined {
    return (
      this.port.getLiveOptionQuoteSnapshot(toOpraSymbol(symbol)) ??
      this.port.getLiveOptionQuoteSnapshot(symbol.trim().toUpperCase())
    );
  }

  public getLiveUnderlyingQuote(symbol: string): LiveUnderlyingQuoteObservation | undefined {
    return this.port.getLiveUnderlyingQuote?.(symbol.trim().toUpperCase());
  }

  public async priceCombo(
    underlying: string,
    legs: readonly LivePricingLegSpec[],
    options: { readonly maxQuoteAgeMs?: number; readonly nowWallMs?: number } = {},
  ): Promise<LiveComboPricingResult> {
    const cleanUnderlying = underlying.trim().toUpperCase();
    const maxAgeMs = options.maxQuoteAgeMs ?? this.maxQuoteAgeMs;
    const hrStart = this.nextMonotonicHrtimeNs();
    const wallStart = options.nowWallMs ?? this.port.nowWallMs();
    const baseClock = this.advanceClock(hrStart, wallStart, []);

    const wsLegDrafts = legs.map((leg) => {
      const opraSymbol = toOpraSymbol(leg.symbol);
      const snap = this.port.getLiveOptionQuoteSnapshot(opraSymbol);
      return this.evaluateWsSnapshot(leg, opraSymbol, snap, baseClock.nowUtcMs, maxAgeMs);
    });

    const underlyingObs = this.port.getLiveUnderlyingQuote?.(cleanUnderlying);
    let underlyingPriceMicros = priceNumberToMicros(underlyingObs?.price);
    let underlyingPriceSource: 'WS' | 'REST_SNAPSHOT' | 'UNAVAILABLE' =
      underlyingPriceMicros !== null && underlyingPriceMicros > 0n ? 'WS' : 'UNAVAILABLE';
    const underlyingAgeOk =
      underlyingObs?.asOfUtcMs == null
        ? underlyingPriceSource === 'WS'
        : (() => {
            const age = computeCompensatedQuoteAgeMs(baseClock.nowUtcMs, underlyingObs.asOfUtcMs);
            return Number.isFinite(age) && age <= maxAgeMs;
          })();
    const needsUnderlyingFallback = underlyingPriceMicros === null || !underlyingAgeOk;

    const missingOrStaleOpra = wsLegDrafts
      .filter((d) => !d.freshAndAcceptable)
      .map((d) => d.priced.opraSymbol);

    let restFallbackTriggered = false;
    let restRequestTickers: string[] = [];
    let currentClock = baseClock;
    const restByOpra = new Map<string, PricedLegSnapshot>();

    if (missingOrStaleOpra.length > 0 || needsUnderlyingFallback) {
      restFallbackTriggered = true;
      restRequestTickers = [
        ...new Set([
          cleanUnderlying,
          ...missingOrStaleOpra,
        ]),
      ];

      const reqStartWall = this.port.nowWallMs();
      const snapshotRes = await this.port.fetchOptionsUnifiedSnapshot(restRequestTickers);
      const respEndWall = this.port.nowWallMs();

      const candidates: number[] = [];
      const fallbackFields = snapshotRes as Partial<LiveSnapshotFallbackResponse>;
      const detailsMap = fallbackFields.optionQuoteDetailsByTicker ?? {};

      // Only explicit sub-second server generation timestamp may seed REST clock skew estimation;
      // historical quote `last_updated` or trade `sip_timestamp` must NEVER contaminate the clock estimator.
      if (
        fallbackFields.serverHasSubSecondTimestamp === true &&
        fallbackFields.serverTimestampMs != null
      ) {
        const sample = sampleRestOffsetMs(
          fallbackFields.serverTimestampMs,
          reqStartWall,
          respEndWall,
        );
        if (Number.isFinite(sample)) {
          candidates.push(sample);
        }
      }

      currentClock = this.advanceClock(this.nextMonotonicHrtimeNs(), respEndWall, candidates);

      // Resolve underlying price from REST response if needed
      const stockSnap = snapshotRes.stocks.find(
        (s) => s.ticker.trim().toUpperCase() === cleanUnderlying,
      );
      if (stockSnap !== undefined) {
        const stockPrice =
          Number.isFinite(stockSnap.lastTrade?.price) && (stockSnap.lastTrade?.price ?? 0) > 0
            ? stockSnap.lastTrade?.price
            : Number.isFinite(stockSnap.session.price) && stockSnap.session.price > 0
              ? stockSnap.session.price
              : stockSnap.lastQuote !== null &&
                  Number.isFinite(stockSnap.lastQuote.bid) &&
                  Number.isFinite(stockSnap.lastQuote.ask) &&
                  stockSnap.lastQuote.bid > 0 &&
                  stockSnap.lastQuote.ask > 0
                ? 0.5 * (stockSnap.lastQuote.bid + stockSnap.lastQuote.ask)
                : null;
        const parsedStock = priceNumberToMicros(stockPrice);
        if (parsedStock !== null && parsedStock > 0n) {
          underlyingPriceMicros = parsedStock;
          underlyingPriceSource = 'REST_SNAPSHOT';
        }
      }

      const optionMap = new Map<string, UnifiedOptionSnapshot>();
      for (const opt of snapshotRes.options) {
        optionMap.set(toOpraSymbol(opt.ticker), opt);
      }

      for (const draft of wsLegDrafts) {
        if (draft.freshAndAcceptable) {
          continue;
        }
        const opra = draft.priced.opraSymbol;
        const rawDetail = detailsMap[opra];
        const normOpt = optionMap.get(opra);
        if (rawDetail === undefined && normOpt === undefined) {
          continue;
        }

        const bid = rawDetail?.bid ?? (normOpt?.lastQuote !== null && normOpt !== undefined ? normOpt.lastQuote.bid : null);
        const ask = rawDetail?.ask ?? (normOpt?.lastQuote !== null && normOpt !== undefined ? normOpt.lastQuote.ask : null);
        const bidSize =
          rawDetail?.bidSize ??
          (normOpt?.lastQuote !== null && normOpt !== undefined && Number.isSafeInteger(normOpt.lastQuote.bidSize)
            ? normOpt.lastQuote.bidSize
            : null);
        const askSize =
          rawDetail?.askSize ??
          (normOpt?.lastQuote !== null && normOpt !== undefined && Number.isSafeInteger(normOpt.lastQuote.askSize)
            ? normOpt.lastQuote.askSize
            : null);
        const quoteTsMs =
          rawDetail?.quoteTimestampMs ??
          (normOpt?.lastQuote !== null &&
          normOpt !== undefined &&
          Number.isFinite(normOpt.lastQuote.updatedAt) &&
          normOpt.lastQuote.updatedAt > 0
            ? Math.round(normOpt.lastQuote.updatedAt * 1_000)
            : null);
        const ageMs =
          quoteTsMs === null
            ? Number.NaN
            : computeCompensatedQuoteAgeMs(currentClock.nowUtcMs, quoteTsMs);
        const quality = classifyOpraQuoteQuality(bid, ask, bidSize);

        // Preserve option underlying price fallback if stock snapshot omitted it
        if (
          underlyingPriceMicros === null &&
          normOpt?.underlyingAsset !== null &&
          normOpt !== undefined &&
          Number.isFinite(normOpt.underlyingAsset.price) &&
          normOpt.underlyingAsset.price > 0
        ) {
          underlyingPriceMicros = priceNumberToMicros(normOpt.underlyingAsset.price);
          if (underlyingPriceMicros !== null) {
            underlyingPriceSource = 'REST_SNAPSHOT';
          }
        }

        const existingWs = draft.priced;
        restByOpra.set(opra, {
          symbol: existingWs.symbol,
          opraSymbol: opra,
          side: existingWs.side,
          ratioQty: existingWs.ratioQty,
          minTickMicros: existingWs.minTickMicros,
          bidMicros: priceNumberToMicros(bid),
          askMicros: priceNumberToMicros(ask),
          bidSize,
          askSize,
          quoteQuality: quality,
          quoteTimestampMs: quoteTsMs,
          quoteAgeMs: ageMs,
          quoteSeq: existingWs.quoteSeq,
          tradeTimestampMs: existingWs.tradeTimestampMs,
          tradeVolume: existingWs.tradeVolume,
          tradeCount: existingWs.tradeCount,
          ...(existingWs.tradeCount60s !== undefined ? { tradeCount60s: existingWs.tradeCount60s } : {}),
          source: 'REST_SNAPSHOT',
        });
      }
    }

    const finalLegs: PricedLegSnapshot[] = wsLegDrafts.map((draft) => {
      if (draft.freshAndAcceptable) {
        return draft.priced;
      }
      return restByOpra.get(draft.priced.opraSymbol) ?? draft.priced;
    });

    const nbbo = computeSyntheticNbbo(finalLegs, { maxQuoteAgeMs: maxAgeMs });
    return {
      underlying: cleanUnderlying,
      underlyingPriceMicros,
      underlyingPriceSource,
      legs: finalLegs,
      nbbo,
      restFallbackTriggered,
      restRequestTickers,
      compensatedNowUtcMs: currentClock.nowUtcMs,
      clockState: currentClock,
    };
  }

  private evaluateWsSnapshot(
    leg: LivePricingLegSpec,
    opraSymbol: string,
    snap: LiveOptionQuoteSnapshot | undefined,
    nowUtcMs: number,
    maxAgeMs: number,
  ): { readonly priced: PricedLegSnapshot; readonly freshAndAcceptable: boolean } {
    if (snap === undefined) {
      return {
        freshAndAcceptable: false,
        priced: {
          symbol: leg.symbol,
          opraSymbol,
          side: leg.side,
          ratioQty: leg.ratioQty,
          minTickMicros: leg.minTickMicros,
          bidMicros: null,
          askMicros: null,
          bidSize: null,
          askSize: null,
          quoteQuality: 'NO_QUOTE',
          quoteTimestampMs: null,
          quoteAgeMs: Number.NaN,
          quoteSeq: null,
          tradeTimestampMs: null,
          tradeVolume: 0,
          tradeCount: 0,
          ...(leg.tradeCount60s !== undefined ? { tradeCount60s: leg.tradeCount60s } : {}),
          source: 'UNAVAILABLE',
        },
      };
    }

    const quoteTimestampMs =
      snap.quoteTimestampMs ??
      (snap.quoteTimestamp !== undefined && snap.quoteTimestamp !== null
        ? snap.quoteTimestamp * 1_000
        : null);
    const quoteQuality =
      snap.quoteQuality ?? classifyOpraQuoteQuality(snap.bid, snap.ask, snap.bidSize);
    const quoteAgeMs =
      quoteTimestampMs === null
        ? Number.NaN
        : computeCompensatedQuoteAgeMs(nowUtcMs, quoteTimestampMs);
    const bidMicros = priceNumberToMicros(snap.bid);
    const askMicros = priceNumberToMicros(snap.ask);
    const tradeTimestampMs =
      snap.tradeTimestampMs ??
      (snap.tradeTimestamp !== undefined && snap.tradeTimestamp !== null
        ? snap.tradeTimestamp * 1_000
        : null);

    const freshAndAcceptable =
      isUsableQuality(quoteQuality) &&
      bidMicros !== null &&
      askMicros !== null &&
      Number.isFinite(quoteAgeMs) &&
      quoteAgeMs <= maxAgeMs;

    return {
      freshAndAcceptable,
      priced: {
        symbol: leg.symbol,
        opraSymbol,
        side: leg.side,
        ratioQty: leg.ratioQty,
        minTickMicros: leg.minTickMicros,
        bidMicros,
        askMicros,
        bidSize: snap.bidSize ?? null,
        askSize: snap.askSize ?? null,
        quoteQuality,
        quoteTimestampMs,
        quoteAgeMs,
        quoteSeq: snap.quoteSeq ?? null,
        tradeTimestampMs,
        tradeVolume: snap.tradeVolume ?? 0,
        tradeCount: snap.tradeCount ?? 0,
        ...(leg.tradeCount60s !== undefined ? { tradeCount60s: leg.tradeCount60s } : {}),
        source: 'WS',
      },
    };
  }

  private nextMonotonicHrtimeNs(): bigint {
    if (this.port.hrtimeNs !== undefined) {
      return this.port.hrtimeNs();
    }
    const wall = this.port.nowWallMs();
    const stepMs =
      this.lastWallObservedMs !== null && wall > this.lastWallObservedMs
        ? wall - this.lastWallObservedMs
        : 1;
    this.lastWallObservedMs = wall;
    this.syntheticHrtimeNs += BigInt(Math.max(1, Math.round(stepMs))) * 1_000_000n;
    return this.syntheticHrtimeNs;
  }

  private advanceClock(
    hrtimeNs: bigint,
    rawWallMs: number,
    candidates: readonly number[],
  ): MonotonicSkewedClockState {
    const external = this.port.getClockSkewState?.();
    const next = advanceMonotonicSkewedClock(
      external ?? this.internalClockState,
      hrtimeNs,
      rawWallMs,
      candidates,
    );
    this.internalClockState = next;
    return next;
  }
}
