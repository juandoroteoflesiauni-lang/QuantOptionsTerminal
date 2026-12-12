import { computeComboPricing, parseDecimalToMicros, parseOccSymbol } from '../../core/execution/index.js';
import { fetchTradierQuotes, TRADIER_MAX_QUOTE_AGE_SEC, TRADIER_PROD_REST_BASE } from '../tradierAdapter.js';
import type { TradierClientDeps } from '../tradierAdapter.js';
import type { ComboPricingResult, LegIntentInput, LegQuoteSource, OccSymbol } from '../../core/execution/index.js';

interface TradierLegQuote {
  readonly symbol: string;
  readonly bid: number;
  readonly ask: number;
  readonly bidTimeUtcSec?: number;
  readonly askTimeUtcSec?: number;
  readonly asOfUtcSec: number;
}

interface SnapshotLegQuote {
  readonly ticker: string;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly quoteQuality?: string;
  readonly quoteSource?: string | null;
  readonly quoteTimestampUtcSec?: number | null;
}

export interface OpraQuoteProvider {
  fetchTradierQuotesSafe(symbols: readonly string[]): Promise<{
    /** Provenance of this REST response, never the environment of a separate WS manager. */
    readonly apiEnv: 'prod' | 'sandbox';
    readonly quotes: readonly TradierLegQuote[];
  } | null>;
  getSnapshot(underlying: string, options: { readonly expiration: string; readonly prefetch: false }): Promise<{
    readonly quoteMode?: 'LIVE_NBBO' | 'EOD_CLOSE_REF';
    readonly volSurfaceSummary: { readonly contracts: readonly SnapshotLegQuote[] } | null;
  }>;
}

/** Pairs MarketRuntime's exact-expiry snapshots with the same Tradier REST adapter in production-only mode. */
export function createMarketRuntimeOpraQuoteProvider(
  runtime: Pick<OpraQuoteProvider, 'getSnapshot'>,
  deps: Omit<TradierClientDeps, 'authBreaker' | 'onEnvironmentNegotiated'>,
): OpraQuoteProvider {
  const { config, httpFn, nowMsFn, secrets, timeoutMs } = deps;
  return {
    getSnapshot: (underlying, options) => runtime.getSnapshot(underlying, options),
    async fetchTradierQuotesSafe(symbols) {
      if (!config.configured || config.apiEnv !== 'prod' || config.restBaseUrl !== TRADIER_PROD_REST_BASE) return null;
      const quotes = await fetchTradierQuotes(symbols, {
        config: { ...config, sandboxFallbackAllowed: false },
        ...(httpFn === undefined ? {} : { httpFn }), ...(nowMsFn === undefined ? {} : { nowMsFn }),
        ...(secrets === undefined ? {} : { secrets }), ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      return { apiEnv: 'prod', quotes: quotes.quotes };
    },
  };
}

export interface OpraLegPricing {
  readonly symbol: string;
  readonly bidMicros: bigint;
  readonly askMicros: bigint;
  readonly quoteSource: LegQuoteSource;
  readonly quoteTimestampSec: number;
}

function acceptQuote(symbol: string, bid: number | null, ask: number | null, time: number | null | undefined,
  quoteSource: LegQuoteSource, nowSec: number): OpraLegPricing | null {
  if (time == null || !Number.isSafeInteger(time) || time <= 0 || time >= 10_000_000_000
      || time > nowSec + 2 || nowSec - time > TRADIER_MAX_QUOTE_AGE_SEC
      || bid === null || ask === null || !Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) {
    return null;
  }
  const bidMicros = parseDecimalToMicros(bid.toFixed(6));
  const askMicros = parseDecimalToMicros(ask.toFixed(6));
  if (bidMicros === null || askMicros === null || bidMicros <= 0n) return null;
  return { symbol, bidMicros, askMicros, quoteSource, quoteTimestampSec: time };
}

function acceptLatest(found: Map<string, OpraLegPricing>, quote: OpraLegPricing | null): void {
  if (quote === null) return;
  const previous = found.get(quote.symbol);
  if (previous === undefined || quote.quoteTimestampSec > previous.quoteTimestampSec) found.set(quote.symbol, quote);
}

function massiveNbbo(source: string | null | undefined): boolean {
  // The generic row tag is the runtime's canonical Massive BBO; overlay rows are explicitly TRADIER.
  if (source === 'OPRA_NBBO') return true;
  return source === 'MASSIVE_NBBO' || source === 'OPRA_MASSIVE_WS' || source?.startsWith('OPRA_MASSIVE_WS:') === true;
}

export class AlpacaPricingService {
  public constructor(private readonly provider: OpraQuoteProvider,
    private readonly nowSec: () => number = () => Math.floor(Date.now() / 1_000)) {}

  public async priceCombo(legs: readonly LegIntentInput[]): Promise<{
    readonly quotes: readonly (OpraLegPricing | null)[];
    readonly pricing: ComboPricingResult;
  }> {
    const options = legs.map(leg => parseOccSymbol(leg.symbol));
    const requested = new Map<string, OccSymbol>();
    for (const option of options) if (option !== null) requested.set(option.compactSymbol, option);
    const found = new Map<string, OpraLegPricing>();
    if (requested.size > 0) {
      try {
        const response = await this.provider.fetchTradierQuotesSafe([...requested.keys()]);
        const rows = response?.apiEnv === 'prod' ? response.quotes : [];
        const now = this.nowSec();
        for (const row of rows) {
          const symbol = parseOccSymbol(row.symbol)?.compactSymbol;
          if (symbol === undefined || !requested.has(symbol)) continue;
          const sideTimes = row.bidTimeUtcSec !== undefined || row.askTimeUtcSec !== undefined;
          const bidTime = sideTimes ? row.bidTimeUtcSec : row.asOfUtcSec;
          const askTime = sideTimes ? row.askTimeUtcSec : row.asOfUtcSec;
          if (bidTime === undefined || askTime === undefined || !Number.isSafeInteger(bidTime)
              || !Number.isSafeInteger(askTime) || Math.max(bidTime, askTime) > now + 2
              || Math.abs(bidTime - askTime) > 10) continue;
          acceptLatest(found, acceptQuote(symbol, row.bid, row.ask, Math.min(bidTime, askTime), 'TRADIER_OPRA', now));
        }
      } catch {
        // Only a verified Massive NBBO can fill a missing Tradier quote.
      }
    }

    const expiries = new Map<string, OccSymbol>();
    for (const option of requested.values()) {
      if (!found.has(option.compactSymbol)) expiries.set(option.underlying + '/' + option.expiration, option);
    }
    const fallback = new Map<string, OpraLegPricing>();
    await Promise.all([...expiries.values()].map(async ({ underlying, expiration }) => {
      try {
        const response = await this.provider.getSnapshot(underlying, { expiration, prefetch: false });
        if (response.quoteMode !== 'LIVE_NBBO') return;
        const now = this.nowSec();
        for (const row of response.volSurfaceSummary?.contracts ?? []) {
          const option = parseOccSymbol(row.ticker.startsWith('O:') ? row.ticker.slice(2) : row.ticker);
          if (option === null || option.underlying !== underlying || option.expiration !== expiration
              || !requested.has(option.compactSymbol) || found.has(option.compactSymbol) || row.quoteQuality !== 'LIVE_VALID'
              || !massiveNbbo(row.quoteSource)) continue;
          acceptLatest(fallback, acceptQuote(option.compactSymbol, row.bid, row.ask, row.quoteTimestampUtcSec, 'MASSIVE_OPRA', now));
        }
      } catch {
        // Keep quote failures explicit through computeComboPricing.
      }
    }));
    const now = this.nowSec();
    const quotes = options.map(option => {
      if (option === null) return null;
      const quote = found.get(option.compactSymbol) ?? fallback.get(option.compactSymbol);
      return quote !== undefined && now - quote.quoteTimestampSec <= TRADIER_MAX_QUOTE_AGE_SEC
        && quote.quoteTimestampSec <= now + 2 ? quote : null;
    });
    const pricing = computeComboPricing(legs.map((leg, index) => ({
      side: leg.side, ratioQty: leg.ratioQty,
      bidMicros: quotes[index]?.bidMicros ?? null, askMicros: quotes[index]?.askMicros ?? null,
    })));
    return { quotes, pricing };
  }
}
