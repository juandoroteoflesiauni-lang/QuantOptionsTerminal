import {
  US_RADAR_UNIVERSE_SYMBOLS,
  evaluateUsOpportunityRadarRow,
  type UsRadarAccountFit,
  type UsRadarPlaybook,
  type UsRadarSpotSource,
} from '../core/options/usOpportunityRadarCore.js';
import type { V22PromotedBundleDto } from '../core/volatility/context/v22PromotedBridge.js';
import type { V22VrpRegime } from '../core/volatility/v22PromotedEngine.js';
import type { MarketTickQuote } from './massiveStocksStream.js';
import type {
  OratsHybridClient,
  OratsQuotaTelemetry,
} from './oratsHybridClient.js';

const DEFAULT_RADAR_CACHE_TTL_MS = 60_000;
const ET_DATE_FORMAT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export interface UsOpportunityRadarRowDto {
  readonly symbol: string;
  readonly spot: number | null;
  readonly spotSource: UsRadarSpotSource;
  readonly vrpNetPts: number | null;
  readonly vrpRegimeV22: V22VrpRegime;
  readonly v22AnnualizedVol5d: number | null;
  readonly iv30d: number | null;
  readonly exErnIv30d: number | null;
  readonly iv10d: number | null;
  readonly ivRank1m: number | null;
  readonly ivRank1y: number | null;
  readonly ivPct1y: number | null;
  readonly termContango: number | null;
  readonly earningsJumpPts: number | null;
  readonly daysToEarnings: number | null;
  readonly earnDate: string | null;
  readonly divDate: string | null;
  readonly daysToExDiv: number | null;
  readonly divAmt: number | null;
  readonly betaToSpy: number | null;
  readonly mktWidthVol: number | null;
  readonly estMinSpreadWidthUsd: number | null;
  readonly estMinSpreadRiskUsd: number | null;
  readonly accountFit10k: UsRadarAccountFit;
  readonly playbook: UsRadarPlaybook;
}

export interface UsOpportunityRadarDto {
  readonly status: 'OK' | 'PARTIAL' | 'UNAVAILABLE';
  readonly asOfUtcSec: number;
  readonly generatedAtMs: number;
  readonly todayEtDate: string;
  readonly cacheState: 'HIT' | 'MISS' | 'STALE';
  readonly stale: boolean;
  readonly universeCount: number;
  readonly oratsActiveCount: number;
  readonly v22HydratedCount: number;
  readonly oratsStatus: 'OPERATIONAL' | 'PARTIAL' | 'UNAVAILABLE';
  readonly quota: OratsQuotaTelemetry | null;
  readonly reason: string | null;
  readonly rows: readonly UsOpportunityRadarRowDto[];
}

export interface UsOpportunityRadarDeps {
  readonly oratsClient: OratsHybridClient | null;
  readonly getLiveQuotes: () => readonly MarketTickQuote[];
  readonly getCachedV22: (symbol: string) => V22PromotedBundleDto | null;
  readonly nowMsFn?: () => number;
  readonly cacheTtlMs?: number;
}

function sanitizeFinite(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function mapQuoteSource(rawSource: string | null | undefined): UsRadarSpotSource {
  if (rawSource === 'MASSIVE_WS' || rawSource === 'MASSIVE_STREAM') return 'MASSIVE_WS';
  if (rawSource === 'MASSIVE_PANEL') return 'MASSIVE_PANEL';
  return 'MASSIVE_REST';
}

/**
 * 2-Speed US Opportunity Radar service (`GET /api/us/opportunity-radar`, 60 s SWR):
 * issues at most 2 batch ORATS calls (`fetchBatchIvRank` + `fetchBatchCores`) across all 44
 * `V22_PRODUCTION_SYMBOL_LEVELS` tickers, merges cached `v2-2` volatility and live `MASSIVE_KEY_2`
 * spots without ever spawning 44 upstream snapshot fetches.
 */
export class UsOpportunityRadarService {
  private cached: UsOpportunityRadarDto | null = null;
  private inflight: Promise<UsOpportunityRadarDto> | null = null;
  private readonly nowMsFn: () => number;
  private readonly cacheTtlMs: number;

  public constructor(private readonly deps: UsOpportunityRadarDeps) {
    this.nowMsFn = deps.nowMsFn ?? (() => Date.now());
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_RADAR_CACHE_TTL_MS;
  }

  public async getRadar(forceRefresh = false): Promise<UsOpportunityRadarDto> {
    const nowMs = this.nowMsFn();
    if (!forceRefresh && this.cached !== null && nowMs - this.cached.generatedAtMs < this.cacheTtlMs) {
      return {
        ...this.cached,
        cacheState: 'HIT',
        stale: false,
      };
    }

    if (this.inflight !== null) {
      return this.inflight;
    }

    const promise = this.computeFreshRadar(forceRefresh)
      .then((fresh) => {
        if (fresh.status !== 'UNAVAILABLE' || this.cached === null) {
          this.cached = fresh;
          return fresh;
        }
        return {
          ...this.cached,
          cacheState: 'STALE' as const,
          stale: true,
          reason: fresh.reason,
        };
      })
      .finally(() => {
        if (this.inflight === promise) {
          this.inflight = null;
        }
      });

    this.inflight = promise;
    return promise;
  }

  private async computeFreshRadar(forceRefresh: boolean): Promise<UsOpportunityRadarDto> {
    const nowMs = this.nowMsFn();
    const todayEtDate = ET_DATE_FORMAT.format(new Date(nowMs));
    const universe = US_RADAR_UNIVERSE_SYMBOLS;

    const liveBySymbol = new Map<string, { readonly price: number; readonly source: UsRadarSpotSource }>();
    for (const quote of this.deps.getLiveQuotes()) {
      if (quote.market !== 'US') continue;
      if (!Number.isFinite(quote.price) || quote.price <= 0) continue;
      liveBySymbol.set(quote.symbol.trim().toUpperCase(), {
        price: quote.price,
        source: mapQuoteSource(quote.source),
      });
    }

    let ivRankByTicker: Readonly<Record<string, {
      readonly iv: number;
      readonly ivRank1m: number;
      readonly ivPct1m: number;
      readonly ivRank1y: number;
      readonly ivPct1y: number;
    }>> = {};
    let coresByTicker: Readonly<Record<string, {
      readonly iv30d: number;
      readonly exErnIv30d: number;
      readonly iv10d: number;
      readonly contango: number;
      readonly mktWidthVol: number;
      readonly daysToNextErn: number;
      readonly earnDate: string | null;
      readonly divDate: string | null;
      readonly divAmt: number;
      readonly nextDiv: number;
      readonly betaToSpy: number;
      readonly riskFree30: number;
      readonly yieldRate: number;
      readonly stockPrice: number;
    }>> = {};
    let quota: OratsQuotaTelemetry | null = null;
    let oratsStatus: 'OPERATIONAL' | 'PARTIAL' | 'UNAVAILABLE' = 'UNAVAILABLE';
    let reason: string | null = null;

    if (this.deps.oratsClient !== null) {
      const [ivRes, coreRes] = await Promise.all([
        this.deps.oratsClient.fetchBatchIvRank(universe, forceRefresh),
        this.deps.oratsClient.fetchBatchCores(universe, forceRefresh),
      ]);
      const ivOk = ivRes.status === 'OPERATIONAL';
      const coreOk = coreRes.status === 'OPERATIONAL';
      if (ivOk) ivRankByTicker = ivRes.byTicker;
      if (coreOk) coresByTicker = coreRes.byTicker;
      quota = coreOk ? coreRes.quota : ivRes.quota;

      if (ivOk && coreOk) {
        oratsStatus = 'OPERATIONAL';
      } else if (ivOk || coreOk) {
        oratsStatus = 'PARTIAL';
        reason = coreOk ? ivRes.reason : coreRes.reason;
      } else {
        oratsStatus = 'UNAVAILABLE';
        reason = coreRes.reason ?? ivRes.reason ?? 'ORATS_BATCH_UNAVAILABLE';
      }
    } else {
      reason = 'ORATS_CLIENT_UNAVAILABLE';
    }

    let oratsActiveCount = 0;
    let v22HydratedCount = 0;
    const rows: UsOpportunityRadarRowDto[] = [];

    for (const symbol of universe) {
      const live = liveBySymbol.get(symbol);
      const core = coresByTicker[symbol] ?? null;
      const ivRank = ivRankByTicker[symbol] ?? null;
      const bundle = this.deps.getCachedV22(symbol);

      const h5Val =
        bundle !== null &&
        !bundle.h5.staleness_flag &&
        bundle.h5.value !== null &&
        Number.isFinite(bundle.h5.value) &&
        bundle.h5.value > 0
          ? Math.sqrt(bundle.h5.value * 252)
          : null;

      const evaluated = evaluateUsOpportunityRadarRow({
        symbol,
        spot: live?.price ?? null,
        spotSource: live?.source ?? 'UNAVAILABLE',
        todayEtDate,
        oratsCore: core,
        oratsIvRank: ivRank,
        v22:
          bundle === null
            ? null
            : {
                status: bundle.status,
                regimeLabel: bundle.regimeLabel,
                h5AnnualizedVol: h5Val,
                h5StalenessFlag: bundle.h5.staleness_flag,
              },
      });

      if (core !== null || ivRank !== null) {
        oratsActiveCount += 1;
      }
      if (
        Number.isFinite(evaluated.v22AnnualizedVol5d) &&
        evaluated.vrpRegimeV22 !== 'UNAVAILABLE'
      ) {
        v22HydratedCount += 1;
      }

      rows.push({
        symbol: evaluated.symbol,
        spot: sanitizeFinite(evaluated.spot),
        spotSource: evaluated.spotSource,
        vrpNetPts: sanitizeFinite(evaluated.vrpNetPts),
        vrpRegimeV22: evaluated.vrpRegimeV22,
        v22AnnualizedVol5d: sanitizeFinite(evaluated.v22AnnualizedVol5d),
        iv30d: sanitizeFinite(evaluated.iv30d),
        exErnIv30d: sanitizeFinite(evaluated.exErnIv30d),
        iv10d: sanitizeFinite(evaluated.iv10d),
        ivRank1m: sanitizeFinite(evaluated.ivRank1m),
        ivRank1y: sanitizeFinite(evaluated.ivRank1y),
        ivPct1y: sanitizeFinite(evaluated.ivPct1y),
        termContango: sanitizeFinite(evaluated.termContango),
        earningsJumpPts: sanitizeFinite(evaluated.earningsJumpPts),
        daysToEarnings: sanitizeFinite(evaluated.daysToEarnings),
        earnDate: evaluated.earnDate,
        divDate: evaluated.divDate,
        daysToExDiv: sanitizeFinite(evaluated.daysToExDiv),
        divAmt: sanitizeFinite(evaluated.divAmt),
        betaToSpy: sanitizeFinite(evaluated.betaToSpy),
        mktWidthVol: sanitizeFinite(evaluated.mktWidthVol),
        estMinSpreadWidthUsd: sanitizeFinite(evaluated.estMinSpreadWidthUsd),
        estMinSpreadRiskUsd: sanitizeFinite(evaluated.estMinSpreadRiskUsd),
        accountFit10k: evaluated.accountFit10k,
        playbook: evaluated.playbook,
      });
    }

    const doneMs = this.nowMsFn();
    const status: UsOpportunityRadarDto['status'] =
      oratsStatus === 'OPERATIONAL'
        ? 'OK'
        : oratsStatus === 'PARTIAL' || liveBySymbol.size > 0 || v22HydratedCount > 0
          ? 'PARTIAL'
          : 'UNAVAILABLE';

    return {
      status,
      asOfUtcSec: Math.floor(doneMs / 1_000),
      generatedAtMs: doneMs,
      todayEtDate,
      cacheState: 'MISS',
      stale: false,
      universeCount: universe.length,
      oratsActiveCount,
      v22HydratedCount,
      oratsStatus,
      quota,
      reason,
      rows,
    };
  }
}
