import type {
  ArOptionContractDto, ArOptionsQuantEnginesDto, ArOptionsResponse,
  UsOptionContractRowDto, UsVolSurfaceResponseDto,
} from '../data/liveTypes.js';
import type { ActiveExpiryVrpResult } from '../../../src/core/options/volAnalyticsSuite.js';
import type { MetricCurrency } from './metricCatalog.js';
import { presentMetric, type MetricEvidence } from './metricViewModel.js';

interface OptionScope extends MetricEvidence {
  readonly market: 'AR' | 'US';
}

export function buildOptionsFlowViewModel(
  engines: Pick<ArOptionsQuantEnginesDto, 'orderFlowArs' | 'netDirectionalPremiumUsdCcl' | 'volOiAnomalies'>,
  scope: OptionScope,
) {
  const usd = scope.market === 'US';
  const evidence = { ...scope, source: usd ? 'Snapshot de opciones US' : 'Snapshot de opciones BYMA' };
  return {
    netPremium: presentMetric(usd
      ? 'SerializedTerminalEnginesDto.orderFlow.netDirectionalPremiumUsd'
      : 'ArOptionsQuantEnginesDto.orderFlowArs.netDirectionalPremiumUsd',
    engines.orderFlowArs?.netDirectionalPremiumUsd, evidence),
    usdEquivalent: usd ? null : presentMetric(
      'ArOptionsQuantEnginesDto.netDirectionalPremiumUsdCcl', engines.netDirectionalPremiumUsdCcl, evidence,
    ),
    anomalyCount: presentMetric('VolOiAnomalyDetectionDto.anomalies.length', engines.volOiAnomalies?.anomalies.length, evidence),
  };
}

export function buildOptionsExposureViewModel(
  summary: {
    readonly netGex: number | null | undefined;
    readonly gammaFlipSpot: number | null | undefined;
    readonly netVex: number | null | undefined;
    readonly netCex: number | null | undefined;
  },
  scope: OptionScope,
  vannaCharmEvidence: MetricEvidence,
) {
  const prefix = scope.market === 'US' ? 'UsSnapshotResponseDto' : 'ArOptionsResponse';
  return {
    netGex: presentMetric(`${prefix}.exposureSummary.netGex`, summary.netGex, scope),
    gammaFlip: presentMetric(`${prefix}.exposureSummary.gammaFlipSpot`, summary.gammaFlipSpot, scope),
    netVex: presentMetric(`${prefix}.exposureSummary.netVex`, summary.netVex, vannaCharmEvidence),
    netCex: presentMetric(`${prefix}.exposureSummary.netCex`, summary.netCex, vannaCharmEvidence),
  };
}

export function buildActiveExpiryVolatilityViewModel(snapshot: ActiveExpiryVrpResult, evidence: MetricEvidence) {
  const expiry = { ...evidence, expiryCode: snapshot.expiryCode };
  const context = { ...expiry, sourceStatus: snapshot.status };
  return {
    ivAtm: presentMetric('ActiveExpiryVrpResult.ivAtmActiveExpiryPct', snapshot.ivAtmActiveExpiryPct, {
      ...context, source: snapshot.ivSource,
    }),
    rv: presentMetric('ActiveExpiryVrpResult.rvReferencePct', snapshot.rvReferencePct, {
      ...context, source: snapshot.rvReferenceLabel,
    }),
    spread: presentMetric('ActiveExpiryVrpResult.vrpActiveExpiryPts', snapshot.vrpActiveExpiryPts, context),
    dte: presentMetric('ActiveExpiryVrpResult.daysToExpiry', snapshot.daysToExpiry, expiry),
    rank: presentMetric('ActiveExpiryVrpResult.ivRankActiveExpiry', snapshot.ivRankActiveExpiry, context),
    percentile: presentMetric('ActiveExpiryVrpResult.ivPercentileActiveExpiry', snapshot.ivPercentileActiveExpiry, context),
  };
}

export function buildBymaVolatilityViewModel(
  response: Pick<ArOptionsResponse, 'asOfUtcSec' | 'feedStatus' | 'primaryLiquidExpiryCode' | 'vrpSpread' | 'realizedVol20d' | 'realizedVol60d'>,
) {
  const evidence = { source: 'BYMA', sourceStatus: response.feedStatus, asOfUtcSec: response.asOfUtcSec };
  return {
    spread: presentMetric('ArOptionsResponse.vrpSpread', response.vrpSpread, {
      ...evidence, expiryCode: response.primaryLiquidExpiryCode,
    }),
    rv20: presentMetric('ArOptionsResponse.realizedVol20d', response.realizedVol20d, evidence),
    rv60: presentMetric('ArOptionsResponse.realizedVol60d', response.realizedVol60d, evidence),
  };
}

export function buildOratsVolatilityViewModel(response: UsVolSurfaceResponseDto | null | undefined) {
  const surface = response?.surface;
  const rank = response?.ivRank;
  const surfaceData = surface?.status !== 'UNAVAILABLE' ? surface : undefined;
  const rankData = rank?.status !== 'UNAVAILABLE' ? rank?.row : undefined;
  const surfaceTimestamp = surfaceData && 'providerUpdatedAtUtcSec' in surfaceData &&
    typeof surfaceData.providerUpdatedAtUtcSec === 'number' ? surfaceData.providerUpdatedAtUtcSec : undefined;
  const surfaceEvidence = {
    source: surface?.source, sourceStatus: surface?.status, reason: surface?.reason,
    tradeDate: surfaceData?.tradeDate ?? response?.providerTradeDate,
    asOfUtcSec: surfaceTimestamp,
    stale: surface?.status === 'STALE_CACHE', unavailable: surface?.status === 'UNAVAILABLE',
  };
  const rankEvidence = {
    source: rank?.source, sourceStatus: rank?.status, reason: rank && 'reason' in rank && typeof rank.reason === 'string' ? rank.reason : undefined,
    asOfUtcSec: rankData?.updatedAtUtcSec, tradeDate: rankData?.tradeDate,
    stale: rank?.status === 'STALE_CACHE', unavailable: rank?.status === 'UNAVAILABLE',
  };
  return {
    rank: presentMetric('UsVolSurfaceResponseDto.ivRank.row.ivRank1y', rankData?.ivRank1y, rankEvidence),
    percentile: presentMetric('UsVolSurfaceResponseDto.ivRank.row.ivPct1y', rankData?.ivPct1y, rankEvidence),
    iv20: presentMetric('UsVolSurfaceResponseDto.surface.iv20d', surfaceData?.iv20d, surfaceEvidence),
    exEarningsIv30: presentMetric('UsVolSurfaceResponseDto.surface.exErnIv30d', surfaceData?.exErnIv30d, surfaceEvidence),
    nodes: presentMetric('UsVolSurfaceResponseDto.surface.strikes.length', surfaceData?.strikes?.length, surfaceEvidence),
  };
}

type BymaQuote = Pick<ArOptionContractDto, 'bid' | 'ask' | 'openInterest' | 'contractMultiplier' | 'multiplierSource' |
  'quoteSource' | 'quoteAsOfUtcSec' | 'expiryCode' | 'expiryUtcSec' | 'oiProvenance' | 'fieldProvenance'>;
type UsQuote = Pick<UsOptionContractRowDto, 'bid' | 'ask' | 'openInterest' | 'quoteQuality' |
  'quoteSource' | 'quoteTimestampUtcSec' | 'expiryUtcSec'>;

export function buildOptionQuoteViewModel(input: { market: 'AR'; quote: BymaQuote } | { market: 'US'; quote: UsQuote }) {
  const expiry = { expiryUtcSec: input.quote.expiryUtcSec };
  if (input.market === 'US') {
    const quote = input.quote;
    const bbo = {
      ...expiry, source: quote.quoteSource, asOfUtcSec: quote.quoteTimestampUtcSec,
      sourceStatus: quote.quoteQuality, stale: quote.quoteQuality === 'STALE_QUOTE',
      unavailable: quote.quoteQuality === 'MISSING_BBO', invalid: quote.quoteQuality === 'INVALID_BBO',
    };
    return {
      bid: presentMetric('UsOptionContractRowDto.bid', quote.bid, bbo),
      ask: presentMetric('UsOptionContractRowDto.ask', quote.ask, bbo),
      openInterest: presentMetric('UsOptionContractRowDto.openInterest', quote.openInterest, expiry),
      multiplier: null,
    };
  }
  const quote = input.quote;
  const scope = { ...expiry, expiryCode: quote.expiryCode, contractMultiplier: quote.contractMultiplier };
  const bbo = { ...scope, source: quote.quoteSource, asOfUtcSec: quote.quoteAsOfUtcSec };
  const bid = quote.fieldProvenance?.bid;
  const ask = quote.fieldProvenance?.ask;
  const oi = quote.oiProvenance;
  return {
    bid: presentMetric('ArOptionContractDto.bid', quote.bid, bid ? {
      ...scope, source: bid.source, asOfUtcSec: bid.asOfUtcSec, sourceStatus: bid.quality,
      stale: bid.quality === 'STALE', unavailable: bid.quality === 'MISSING', invalid: bid.quality === 'INVALID',
    } : bbo),
    ask: presentMetric('ArOptionContractDto.ask', quote.ask, ask ? {
      ...scope, source: ask.source, asOfUtcSec: ask.asOfUtcSec, sourceStatus: ask.quality,
      stale: ask.quality === 'STALE', unavailable: ask.quality === 'MISSING', invalid: ask.quality === 'INVALID',
    } : bbo),
    openInterest: presentMetric('ArOptionContractDto.openInterest', quote.openInterest, {
      ...scope, source: oi?.source, asOfUtcSec: oi?.asOfUtcSec, sourceStatus: oi?.status,
      unavailable: oi?.quality === 'MISSING', invalid: oi?.quality === 'INVALID',
      reason: oi && 'reason' in oi ? oi.reason : undefined,
      tradeDate: oi?.status === 'IAMC_ANEXO_B' ? oi.reportDate : undefined,
    }),
    multiplier: presentMetric('ArOptionContractDto.contractMultiplier', quote.contractMultiplier, {
      ...scope, source: quote.multiplierSource,
    }),
  };
}

interface BuilderPresentationInput {
  readonly netCash: number;
  readonly totalCommission: number;
  readonly maxLoss: number;
  readonly maxGain: number;
  readonly unlimitedLoss: boolean;
  readonly unlimitedGain: boolean;
  readonly pop: number;
  readonly popMeasure: 'RISK_NEUTRAL_Q';
  readonly breakevens: readonly number[];
  readonly expectedMoveAbs: number;
  readonly expectedMovePct: number;
}

export function buildStructureRiskViewModel(analytics: BuilderPresentationInput, currency: MetricCurrency, scope: MetricEvidence) {
  const evidence = { ...scope, currency };
  return {
    netCash: presentMetric('BuilderAnalytics.netCash', analytics.netCash, evidence),
    commission: presentMetric('BuilderAnalytics.totalCommission', analytics.totalCommission, evidence),
    maxLoss: presentMetric('BuilderAnalytics.maxLoss', analytics.maxLoss, {
      ...evidence, unavailable: analytics.unlimitedLoss, reason: analytics.unlimitedLoss ? 'Pérdida ilimitada' : null,
    }),
    maxGain: presentMetric('BuilderAnalytics.maxGain', analytics.maxGain, {
      ...evidence, unavailable: analytics.unlimitedGain, reason: analytics.unlimitedGain ? 'Beneficio ilimitado' : null,
    }),
    pop: presentMetric('BuilderAnalytics.pop', analytics.pop, { ...evidence, source: analytics.popMeasure }),
    breakevens: analytics.breakevens.map((price) => presentMetric('BuilderAnalytics.breakevens', price, evidence)),
    expectedMove: presentMetric('BuilderAnalytics.expectedMoveAbs', analytics.expectedMoveAbs, evidence),
    expectedMovePct: presentMetric('BuilderAnalytics.expectedMovePct', analytics.expectedMovePct, evidence),
  };
}
