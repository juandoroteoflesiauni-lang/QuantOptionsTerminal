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
