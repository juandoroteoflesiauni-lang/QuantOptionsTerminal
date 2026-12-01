/**
 * Pieza F2-2 — Contratos TypeScript puros para Econometría Bimonetaria LOO (CCL/Basis)
 * y Compuerta de Iliquidez BYMA_LITE.
 *
 * Convenciones estrictas (AGENTS.md):
 *  - Funciones puras, interfaces inmutables (`readonly`), cero red, cero reloj oculto.
 *  - `Number.NaN` en memoria para valores no calculables; traducción a `null` únicamente
 *    en la frontera DTO vía `toDtoNullable` junto con `status` y `reasonCodes`.
 *  - Desambiguación de nombres: se usa `conversionRatio` (unidades locales por 1 unidad US)
 *    para ADR/CEDEAR, nunca el identificador reservado de Ornstein-Uhlenbeck.
 */

import type { FeedState, PriceLevel } from '../microstructure/types.js';

export type CclBenchmarkStatus = 'VALID' | 'DEGRADED' | 'INVALID';

export type CclReasonCode =
  | 'OK'
  | 'INSUFFICIENT_CCL_BASKET_COVERAGE'
  | 'TARGET_PAIR_MISSING_OR_INVALID'
  | 'TARGET_OUTLIER_DETECTED'
  | 'ALL_PAIRS_FILTERED_OUT'
  | 'CONCENTRATION_CAP_APPLIED'
  | 'INVALID_WEIGHT_CAP';

export type BimonetaryZoneRetentionReason =
  | 'LIQUID_ARS_OPTIONS_MARKET'
  | 'PERSISTENT_LOG_BASIS'
  | 'NO_ADR_ISSUER';

export type BymaLiteGateStatus = 'ENABLED' | 'DEGRADED' | 'ABSTAIN';

export type BymaLiteReasonCode =
  | 'OK'
  | 'LOW_TRADED_DAYS_FRACTION'
  | 'HIGH_FHT_SPREAD'
  | 'LOW_ADV20_USD'
  | 'MISSING_CALENDAR_BARS'
  | 'ILLIQUID_GATED'
  | 'YANG_ZHANG_BLOCKED_BY_GATE'
  | 'INSUFFICIENT_OBSERVATIONS'
  | 'INVALID_OHLC_BARS';

export interface CclBasketPairInput {
  readonly symbol: string;
  readonly priceArsBid: number;
  readonly priceArsAsk: number;
  readonly priceArsMid: number;
  readonly priceUsdBid: number;
  readonly priceUsdAsk: number;
  readonly priceUsdMid: number;
  readonly conversionRatio: number;
  readonly weight: number;
  readonly syncLagMs: number;
  readonly feedHealthy: boolean;
  readonly isExCorporateAction: boolean;
}

export interface CclBenchmarkSnapshot {
  readonly asOfUtcMs: number;
  readonly targetSymbolExcluded: string | null;
  readonly basketSizeEligible: number;
  readonly basketSizeValid: number;
  readonly status: CclBenchmarkStatus;
  readonly weightedMedianCclMid: number;
  readonly cclExecutableBuyUsd: number;
  readonly cclExecutableSellUsd: number;
  readonly madArs: number;
  readonly robustSigmaArs: number;
  readonly maxPairSyncLagMs: number;
  readonly outlierSymbolsExcluded: readonly string[];
  readonly targetImpliedCcl: number;
  readonly targetLogBasisBps: number;
  readonly targetIsOutlier: boolean;
  readonly reasonCodes: readonly CclReasonCode[];
}

export interface CclBenchmarkDto {
  readonly asOfUtcMs: number | null;
  readonly targetSymbolExcluded: string | null;
  readonly basketSizeEligible: number;
  readonly basketSizeValid: number;
  readonly status: CclBenchmarkStatus;
  readonly weightedMedianCclMid: number | null;
  readonly cclExecutableBuyUsd: number | null;
  readonly cclExecutableSellUsd: number | null;
  readonly madArs: number | null;
  readonly robustSigmaArs: number | null;
  readonly maxPairSyncLagMs: number | null;
  readonly outlierSymbolsExcluded: readonly string[];
  readonly targetImpliedCcl: number | null;
  readonly targetLogBasisBps: number | null;
  readonly targetIsOutlier: boolean;
  readonly reasonCodes: readonly CclReasonCode[];
}

export interface BimonetarySimpleReturnDecomposition {
  readonly rUsd: number;
  readonly rCcl: number;
  readonly rBasis: number;
  readonly exactReturn: number;
  readonly linearApproximation: number;
  readonly crossTermsError: number;
  readonly crossTermsErrorBps: number;
}

export interface BimonetaryLogVarianceDecomposition {
  readonly exactVariance: number;
  readonly naiveVariance: number;
  readonly exactSigma: number;
  readonly naiveSigma: number;
  readonly covUsdCcl: number;
  readonly covUsdBasis: number;
  readonly covCclBasis: number;
  readonly varianceOverestimationPct: number;
  readonly sigmaOverestimationPct: number;
}

export interface BimonetaryZoneDecomposition {
  readonly zoneUsd: number;
  readonly cclAtCreation: number;
  readonly cclCurrent: number;
  readonly basisAtCreation: number;
  readonly basisCurrent: number;
  readonly projectedZoneArsAtCreation: number;
  readonly projectedZoneArsCurrent: number;
  readonly deltaArsTotalPct: number;
  readonly deltaFromUsdPct: number;
  readonly deltaFromCclPct: number;
  readonly deltaFromBasisPct: number;
  readonly interactionResidualPct: number;
  readonly retainIndependentArsZone: boolean;
  readonly retentionReasons: readonly BimonetaryZoneRetentionReason[];
}

export interface BimonetaryZoneDecompositionDto {
  readonly zoneUsd: number | null;
  readonly cclAtCreation: number | null;
  readonly cclCurrent: number | null;
  readonly basisAtCreation: number | null;
  readonly basisCurrent: number | null;
  readonly projectedZoneArsAtCreation: number | null;
  readonly projectedZoneArsCurrent: number | null;
  readonly deltaArsTotalPct: number | null;
  readonly deltaFromUsdPct: number | null;
  readonly deltaFromCclPct: number | null;
  readonly deltaFromBasisPct: number | null;
  readonly interactionResidualPct: number | null;
  readonly retainIndependentArsZone: boolean;
  readonly retentionReasons: readonly BimonetaryZoneRetentionReason[];
}

export interface OhlcBar {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

export interface BymaLiteBarInput extends OhlcBar {
  readonly dateIso: string;
  readonly notionalVolumeArs: number;
  readonly cclRate: number;
  readonly isOfficialTradingDay: boolean;
  readonly isMissingBar: boolean;
}

export interface TimeScaledVolatilityResult {
  readonly observationCount: number;
  readonly totalElapsedSessions: number;
  readonly meanReturnPerDay: number;
  readonly sigmaTimeScaledDaily: number;
  readonly sigmaTimeScaledAnnual: number;
}

export interface YangZhangVolatilityResult {
  readonly observationCount: number;
  readonly kWeight: number;
  readonly sigmaOvernightSq: number;
  readonly sigmaOpenCloseSq: number;
  readonly sigmaRogersSatchellSq: number;
  readonly yangZhangDaily: number;
  readonly yangZhangAnnual: number;
}

export interface BymaLiteIlliquiditySnapshot {
  readonly windowSessions: number;
  readonly tradedDaysCount: number;
  readonly tradedDaysFraction: number;
  readonly missingCalendarBarsCount: number;
  readonly zeroReturnTradedDaysFraction: number;
  readonly sigmaTimeScaledDaily: number;
  readonly sigmaTimeScaledAnnual: number;
  readonly yangZhangDaily: number;
  readonly yangZhangAnnual: number;
  readonly yangZhangEligible: boolean;
  readonly fhtSpreadBps: number;
  readonly amihudUsdPer1M: number;
  readonly abdiRanaldoSpread: number;
  readonly corwinSchultzSpread: number;
  readonly edgeSpread: number;
  readonly adv20Usd: number;
  readonly gateStatus: BymaLiteGateStatus;
  readonly historicalVolumeProfileStatus: 'NO_INTRADAY_HISTORY';
  readonly historicalVolumeProfile: null;
  readonly reasonCodes: readonly BymaLiteReasonCode[];
}

export interface BymaLiteIlliquidityDto {
  readonly windowSessions: number;
  readonly tradedDaysCount: number;
  readonly tradedDaysFraction: number | null;
  readonly missingCalendarBarsCount: number;
  readonly zeroReturnTradedDaysFraction: number | null;
  readonly sigmaTimeScaledDaily: number | null;
  readonly sigmaTimeScaledAnnual: number | null;
  readonly yangZhangDaily: number | null;
  readonly yangZhangAnnual: number | null;
  readonly yangZhangEligible: boolean;
  readonly fhtSpreadBps: number | null;
  readonly amihudUsdPer1M: number | null;
  readonly abdiRanaldoSpread: number | null;
  readonly corwinSchultzSpread: number | null;
  readonly edgeSpread: number | null;
  readonly adv20Usd: number | null;
  readonly gateStatus: BymaLiteGateStatus;
  readonly historicalVolumeProfileStatus: 'NO_INTRADAY_HISTORY';
  readonly historicalVolumeProfile: null;
  readonly reasonCodes: readonly BymaLiteReasonCode[];
}

/**
 * Frontera única de serialización `NaN` / `±Infinity` -> `null`.
 * Preserva todos los valores finitos (incluido `0`, normalizando `-0` a `0`).
 */
export function toDtoNullable(x: number): number | null {
  if (!Number.isFinite(x)) {
    return null;
  }
  return Object.is(x, -0) ? 0 : x;
}

// ============================================================================
// Pieza F2-7: Contratos Puros de Guardrail Pre-Trade Nivel 1 (WTB + CCL LOO + BYMA_LITE)
// ============================================================================

export type PreTradeMarketProfile = 'BYMA_FULL' | 'BYMA_LITE' | 'GGAL_SPECIALIST';

export type PreTradeOverallStatus = 'CLEAR' | 'CAUTION' | 'BLOCKED' | 'UNAVAILABLE';

export type WalkTheBookSourceProvider = 'PRIMARY_XOMS_WS' | 'DATA912_REST' | 'NONE';

export type WalkTheBookGuardrailStatus =
  | 'VALID'
  | 'DEGRADED'
  | 'ABSTAIN'
  | 'DISABLED_UNSUPPORTED';

export type WalkTheBookGuardrailReasonCode =
  | 'OK'
  | 'POLLING_OR_DELAYED_SOURCE'
  | 'INSUFFICIENT_DEPTH_COVERAGE'
  | 'FEED_NOT_HEALTHY'
  | 'LOCKED_OR_CROSSED_BOOK'
  | 'PARTIAL_DEPTH_LOWER_BOUND'
  | 'LEVEL1_CONCENTRATION_HIGH'
  | 'CRITICAL_DEPTH_LT_50PCT'
  | 'NO_BOOK_DATA';

export type PreTradeGuardrailReasonCode =
  | 'OK'
  | 'ALL_BLOCKS_UNAVAILABLE'
  | 'FEED_STALE_OR_DISCONNECTED'
  | 'BYMA_LITE_GATE_ABSTAIN'
  | 'BYMA_LITE_GATE_DEGRADED'
  | 'WTB_CRITICAL_COVERAGE_LT_50PCT'
  | 'WTB_PARTIAL_LOWER_BOUND'
  | 'WTB_LEVEL1_CONCENTRATION_GT_70PCT'
  | 'WTB_DEGRADED_OR_UNSUPPORTED'
  | 'CCL_LOO_INVALID_FOR_BIMONETARY'
  | 'CCL_LOO_DEGRADED'
  | 'CCL_TARGET_OUTLIER_GT_3SIGMA';

export interface PreTradeGovernanceMeta {
  readonly level: 'LEVEL_1_PRE_TRADE';
  readonly executionAuthorized: false;
  readonly containsExperimentalSignals: false;
}

export interface WalkTheBookOptionBookInput {
  readonly contractSymbol: string;
  readonly bids: readonly PriceLevel[];
  readonly asks: readonly PriceLevel[];
  readonly targetLots?: number;
  readonly feeBps?: number;
  readonly contractMultiplier?: number;
  readonly tick?: number;
}

export interface WalkTheBookGuardrailInput {
  readonly sourceProvider: WalkTheBookSourceProvider;
  readonly feedState: FeedState;
  readonly bids: readonly PriceLevel[];
  readonly asks: readonly PriceLevel[];
  readonly equityTargetQty?: number;
  readonly equityFeeBps?: number;
  readonly tick?: number;
  readonly maxLevels?: number;
  readonly optionBook?: WalkTheBookOptionBookInput | null;
}

export interface WalkTheBookSideSummary {
  readonly targetQty: number;
  readonly executedQty: number;
  readonly coverage: number;
  readonly executableFull: boolean;
  readonly isPartialLowerBound: boolean;
  readonly vwapPrice: number;
  readonly arrivalMidPrice: number;
  readonly notionalValue: number;
  readonly visibleSlippageBps: number;
  readonly totalCostBps: number;
  readonly level1ConcentrationRatio: number;
  readonly level1ConcentrationAlert: boolean;
}

export interface WalkTheBookSideSummaryDto {
  readonly targetQty: number | null;
  readonly executedQty: number | null;
  readonly coverage: number | null;
  readonly executableFull: boolean;
  readonly isPartialLowerBound: boolean;
  readonly vwapPrice: number | null;
  readonly arrivalMidPrice: number | null;
  readonly notionalValue: number | null;
  readonly visibleSlippageBps: number | null;
  readonly totalCostBps: number | null;
  readonly level1ConcentrationRatio: number | null;
  readonly level1ConcentrationAlert: boolean;
}

export interface WalkTheBookGuardrailBlock {
  readonly available: boolean;
  readonly sourceProvider: WalkTheBookSourceProvider;
  readonly feedState: FeedState;
  readonly status: WalkTheBookGuardrailStatus;
  readonly equityTargetQty: number;
  readonly equityFeeBps: number;
  readonly buy: WalkTheBookSideSummary;
  readonly sell: WalkTheBookSideSummary;
  readonly optionContractSymbol: string | null;
  readonly optionTargetLots: number;
  readonly optionFeeBps: number;
  readonly optionContractMultiplier: number;
  readonly optionBuy: WalkTheBookSideSummary | null;
  readonly optionSell: WalkTheBookSideSummary | null;
  readonly reasonCodes: readonly WalkTheBookGuardrailReasonCode[];
}

export interface WalkTheBookGuardrailBlockDto {
  readonly available: boolean;
  readonly sourceProvider: WalkTheBookSourceProvider;
  readonly feedState: FeedState;
  readonly status: WalkTheBookGuardrailStatus;
  readonly equityTargetQty: number | null;
  readonly equityFeeBps: number | null;
  readonly buy: WalkTheBookSideSummaryDto;
  readonly sell: WalkTheBookSideSummaryDto;
  readonly optionContractSymbol: string | null;
  readonly optionTargetLots: number | null;
  readonly optionFeeBps: number | null;
  readonly optionContractMultiplier: number | null;
  readonly optionBuy: WalkTheBookSideSummaryDto | null;
  readonly optionSell: WalkTheBookSideSummaryDto | null;
  readonly reasonCodes: readonly WalkTheBookGuardrailReasonCode[];
}

export interface PreTradeGuardrailCclOptionsInput {
  readonly maxSyncLagMs?: number;
  readonly maxCombinedSpreadBps?: number;
  readonly maxWeightShare?: number | null;
  readonly outlierSigmaMultiplier?: number;
}

export interface PreTradeGuardrailBymaLiteOptionsInput {
  readonly windowSessions?: number;
  readonly recentSessions?: number;
}

export interface PreTradeGuardrailBridgeInput {
  /** Instante de evaluación en segundos UTC enteros (`0 <= ts <= 4_102_444_800`). */
  readonly asOfUtcSec: number;
  readonly symbol: string;
  readonly marketProfile: PreTradeMarketProfile;
  readonly hasAdr?: boolean;
  readonly walkTheBook?: WalkTheBookGuardrailInput | null;
  readonly cclBasketPairs?: readonly CclBasketPairInput[] | null;
  readonly cclTargetSymbol?: string | null;
  readonly cclOptions?: PreTradeGuardrailCclOptionsInput;
  readonly bymaLiteBars?: readonly BymaLiteBarInput[] | null;
  readonly bymaLiteOptions?: PreTradeGuardrailBymaLiteOptionsInput;
}

export interface PreTradeGuardrailSnapshot {
  readonly asOfUtcSec: number;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly symbol: string;
  readonly marketProfile: PreTradeMarketProfile;
  readonly hasAdr: boolean;
  readonly overallStatus: PreTradeOverallStatus;
  readonly reasonCodes: readonly PreTradeGuardrailReasonCode[];
  readonly walkTheBook: WalkTheBookGuardrailBlock;
  readonly cclLoo: CclBenchmarkSnapshot;
  readonly bymaLiteGate: BymaLiteIlliquiditySnapshot;
  readonly governance: PreTradeGovernanceMeta;
}

export interface PreTradeGuardrailSnapshotDto {
  readonly asOfUtcSec: number | null;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly symbol: string;
  readonly marketProfile: PreTradeMarketProfile;
  readonly hasAdr: boolean;
  readonly overallStatus: PreTradeOverallStatus;
  readonly reasonCodes: readonly PreTradeGuardrailReasonCode[];
  readonly walkTheBook: WalkTheBookGuardrailBlockDto;
  readonly cclLoo: CclBenchmarkDto;
  readonly bymaLiteGate: BymaLiteIlliquidityDto;
  readonly governance: PreTradeGovernanceMeta;
}
