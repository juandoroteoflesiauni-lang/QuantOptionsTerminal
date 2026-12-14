/**
 * Pieza F2-4 — Contratos TypeScript puros para MVP Determinista DR-7:
 *  - FeatureRegistry + Validador DAG de Kahn
 *  - Vector estructurado de 8 Familias Económicas con HardMax intra-familia
 *  - Diagnóstico de Redundancia N_eff (Spearman + Jacobi + PSD + Ledoit-Wolf)
 *  - Fusión Visual de Zonas en 4 Planos con Histéresis
 *
 * Convenciones estrictas (AGENTS.md):
 *  - Funciones puras, interfaces inmutables (`readonly`), cero red, cero reloj oculto.
 *  - `Number.NaN` en memoria; traducción a `null` únicamente en el adaptador DTO
 *    vía `toDtoNullable` junto con `status` y `reasonCodes`.
 *  - Cero scores escalares opacos ponderados hacia un prior fijo.
 */

import type { BymaLiteIlliquiditySnapshot } from '../econometrics/types.js';
import type { FeedState, PriceLevel } from '../microstructure/types.js';

export const ECONOMIC_FAMILY_IDS = [
  'F1_PRICE_TREND',
  'F2_VOLUME_PARTICIPATION',
  'F3_STRUCTURE_COST_BASIS',
  'F4A_REALIZED_VOLATILITY',
  'F4B_DERIVATIVES_POSITIONING',
  'F5_MACRO_CATALYSTS',
  'F6_CROSS_SECTIONAL_CONTEXT',
  'F7_MICROSTRUCTURE_LIQUIDITY',
] as const;

export type EconomicFamilyId = (typeof ECONOMIC_FAMILY_IDS)[number];

export type FeatureStratum = EconomicFamilyId | 'DOWNSTREAM_MODEL';

export type FeatureAvailability =
  | 'OBSERVED'
  | 'MISSING'
  | 'STALE'
  | 'NOT_SUPPORTED'
  | 'NOT_APPLICABLE';

export type ConfluenceRegimeTag = 'PRODUCTION' | 'CONTEXT_ONLY' | 'EXPERIMENT_ONLY';

export type FamilyDirection = -1 | 0 | 1;

export interface FeatureDefinition {
  readonly featureId: string;
  readonly version: string;
  readonly family: FeatureStratum;
  readonly upstreamFeatureIds: readonly string[];
  readonly regimeTag: ConfluenceRegimeTag;
  readonly executionAuthorized: boolean;
  /** Optional PIT availability timestamp in UTC seconds (strictly non-milliseconds). */
  readonly availableAtUtcSec?: number;
  /** Optional PIT signal emission timestamp in UTC seconds (strictly non-milliseconds). */
  readonly emitUtcSec?: number;
  /** Optional causal publication lag in UTC seconds (`>= 0`). */
  readonly pitLagSec?: number;
  /** Optional bar-closure flag; `false` triggers `PIT_CAUSALITY_VIOLATION`. */
  readonly barClosed?: boolean;
}

export type DagValidationErrorCode =
  | 'INVALID_FEATURE_ID'
  | 'INVALID_FEATURE_VERSION'
  | 'UNKNOWN_FEATURE_FAMILY'
  | 'DUPLICATE_FEATURE_ID'
  | 'UNKNOWN_UPSTREAM_FEATURE'
  | 'DOWNSTREAM_TO_PRIMARY_FORBIDDEN'
  | 'CYCLE_DETECTED'
  | 'PIT_CAUSALITY_VIOLATION';

export interface DagValidationError {
  readonly code: DagValidationErrorCode;
  readonly featureId: string;
  readonly relatedFeatureIds: readonly string[];
  readonly message: string;
}

export interface DagValidationResult {
  readonly valid: boolean;
  readonly topologicalOrder: readonly string[];
  readonly cycleNodes: readonly string[];
  readonly errors: readonly DagValidationError[];
}

export interface VersionedFeatureRegistrySchema {
  readonly registryId: string;
  readonly schemaVersion: string;
  readonly registryVersion: string;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly families: readonly EconomicFamilyId[];
  readonly features: readonly FeatureDefinition[];
}

export interface VersionedFeatureRegistry {
  readonly registryId: string;
  readonly schemaVersion: string;
  readonly registryVersion: string;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly valid: boolean;
  readonly featureCount: number;
  readonly topologicalOrder: readonly string[];
  readonly validation: DagValidationResult;
  get(featureId: string): FeatureDefinition | undefined;
  allSpecs(): readonly FeatureDefinition[];
  familiesCovered(): readonly EconomicFamilyId[];
  verifyDag(): DagValidationResult;
}

export type PitViolationCode =
  | 'INVALID_HIGH_OR_LOW'
  | 'HIGH_LT_LOW'
  | 'OPEN_OUTSIDE_HL'
  | 'CLOSE_OUTSIDE_HL'
  | 'NEGATIVE_OR_INVALID_VOLUME'
  | 'BAR_NOT_CLOSED'
  | 'MISSING_PIT_TIMESTAMPS'
  | 'NON_UTC_SECONDS_TIMESTAMP'
  | 'FUTURE_LEAK_AVAIL_GT_EMIT';

export interface PitBarRecord {
  /** Optional canonical bar timestamp in UTC seconds (never milliseconds). */
  readonly time?: number;
  readonly open?: number;
  readonly high?: number;
  readonly low?: number;
  readonly close?: number;
  readonly volume?: number;
  readonly barClosed?: boolean;
  /** Causal availability timestamp in UTC seconds (aligned with `effective_avail_utc`). */
  readonly effectiveAvailUtc?: number;
  /** Alias for `effectiveAvailUtc` in UTC seconds (`available_at_utc_s`). */
  readonly availableAtUtcSec?: number;
  /** Signal emission timestamp in UTC seconds (aligned with `emit_utc`). */
  readonly emitUtc?: number;
  /** Alias for `emitUtc` in UTC seconds (`decision_ts_utc_s`). */
  readonly decisionTsUtcSec?: number;
}

export interface PitValidationOptions {
  /** Enforce `low <= open <= high` and `low <= close <= high` (default `true`). */
  readonly strictOhlcEnvelope?: boolean;
}

export interface PitViolation {
  readonly rowIndex: number;
  readonly code: PitViolationCode;
  readonly detail: string;
}

export interface PitValidationReport {
  readonly valid: boolean;
  readonly rowsChecked: number;
  readonly violations: readonly PitViolation[];
  readonly violationCounts: Readonly<Partial<Record<PitViolationCode, number>>>;
}

export interface FamilyObservation {
  readonly featureId: string;
  readonly family: EconomicFamilyId;
  readonly availability: FeatureAvailability;
  readonly strength01: number;
  readonly direction: FamilyDirection;
}

export type ConfluenceVectorStatus = 'VALID' | 'DEGRADED' | 'ABSTAIN';

export type FamilyVectorReasonCode =
  | 'OK'
  | 'NO_APPLICABLE_FAMILIES'
  | 'NO_OBSERVED_FAMILIES'
  | 'PARTIAL_APPLICABLE_COVERAGE'
  | 'INTRA_FAMILY_DIRECTION_CONFLICT'
  | 'INVALID_STRENGTH_IGNORED';

export interface FamilyResultEntry {
  readonly family: EconomicFamilyId;
  readonly availability: FeatureAvailability;
  readonly hardMaxStrength01: number;
  readonly dominantFeatureId: string | null;
  readonly direction: FamilyDirection;
  readonly observedCount: number;
  readonly applicableCount: number;
}

export interface FamilyResultEntryDto {
  readonly family: EconomicFamilyId;
  readonly availability: FeatureAvailability;
  readonly hardMaxStrength01: number | null;
  readonly dominantFeatureId: string | null;
  readonly direction: FamilyDirection;
  readonly observedCount: number;
  readonly applicableCount: number;
}

export interface StructuredConfluenceVector {
  readonly familyResults: Readonly<Record<EconomicFamilyId, FamilyResultEntry>>;
  readonly applicableFamiliesCount: number;
  readonly observedFamiliesCount: number;
  readonly applicableCoverage: number;
  readonly systemCoverage: number;
  readonly meanAvailableStrength01: number;
  /** Prior-free contract marker consistent with P0-3/P1-6 (no fixed prior shrinkage). */
  readonly prior: null;
  /** Explicit scale declaration: `manskiBounds01` and `manskiWorstCaseBounds` are in `[0, 1]` (never `[0, 100]`). */
  readonly manskiBoundsScale: 'UNIT_0_1';
  readonly manskiBounds01: readonly [number, number];
  /** Deterministic Manski worst-case bounds on `[0, 1]`, aligned with P0-3/P1-6 (`manski_worst_case_bounds`). */
  readonly manskiWorstCaseBounds: readonly [number, number];
  readonly bullishFamiliesCount: number;
  readonly bearishFamiliesCount: number;
  readonly contradictionIndex: number;
  readonly status: ConfluenceVectorStatus;
  readonly reasonCodes: readonly FamilyVectorReasonCode[];
}

export interface StructuredConfluenceVectorDto {
  readonly familyResults: Readonly<Record<EconomicFamilyId, FamilyResultEntryDto>>;
  readonly applicableFamiliesCount: number;
  readonly observedFamiliesCount: number;
  readonly applicableCoverage: number | null;
  readonly systemCoverage: number | null;
  readonly meanAvailableStrength01: number | null;
  readonly prior: null;
  readonly manskiBoundsScale: 'UNIT_0_1';
  readonly manskiBounds01: readonly [number | null, number | null];
  readonly manskiWorstCaseBounds: readonly [number | null, number | null];
  readonly bullishFamiliesCount: number;
  readonly bearishFamiliesCount: number;
  readonly contradictionIndex: number | null;
  readonly status: ConfluenceVectorStatus;
  readonly reasonCodes: readonly FamilyVectorReasonCode[];
}

export type RedundancyDiagnosticsStatus =
  | 'VALID'
  | 'LOW_SAMPLE_WARNING'
  | 'INSUFFICIENT_SAMPLE';

export type RedundancyReasonCode =
  | 'OK'
  | 'INVALID_MATRIX_DIMENSIONS'
  | 'INSUFFICIENT_SAMPLE_LT_60'
  | 'LOW_SAMPLE_LT_252'
  | 'ZERO_VARIANCE_FEATURE'
  | 'NON_FINITE_ROWS_DROPPED'
  | 'HIGHAM_PSD_PROJECTED'
  | 'SHRINKAGE_APPLIED';

export interface RedundancyDiagnostics {
  readonly sampleSizeT: number;
  readonly featureCountF: number;
  readonly status: RedundancyDiagnosticsStatus;
  readonly nEffParticipationRatio: number;
  readonly nEntropyEffectiveRank: number;
  readonly maxOffDiagAbsCorr: number;
  readonly ledWolfeShrinkageAlpha: number;
  readonly highamProjected: boolean;
  readonly eigenvalues: readonly number[];
  readonly reasonCodes: readonly RedundancyReasonCode[];
}

export interface RedundancyDiagnosticsDto {
  readonly sampleSizeT: number;
  readonly featureCountF: number;
  readonly status: RedundancyDiagnosticsStatus;
  readonly nEffParticipationRatio: number | null;
  readonly nEntropyEffectiveRank: number | null;
  readonly maxOffDiagAbsCorr: number | null;
  readonly ledWolfeShrinkageAlpha: number | null;
  readonly highamProjected: boolean;
  readonly eigenvalues: readonly (number | null)[];
  readonly reasonCodes: readonly RedundancyReasonCode[];
}

export const VISUAL_PLANES = [
  'TACTICAL_STRUCTURE',
  'MACRO_ANCHOR',
  'DERIVATIVES_WALL',
  'SESSION_EXTREME',
] as const;

export type VisualPlane = (typeof VISUAL_PLANES)[number];

export type VisualZoneTier = 'TACTICAL' | 'MACRO';

export interface RawStructuralZone {
  readonly zoneId: string;
  readonly plane: VisualPlane;
  readonly tier: VisualZoneTier;
  readonly family: EconomicFamilyId;
  readonly priceLow: number;
  readonly priceHigh: number;
  readonly strength01: number;
  readonly direction?: FamilyDirection;
}

export interface MergedVisualZone {
  readonly zoneId: string;
  readonly plane: VisualPlane;
  readonly planes: readonly VisualPlane[];
  readonly tier: VisualZoneTier;
  readonly priceLow: number;
  readonly priceHigh: number;
  readonly centerPrice: number;
  readonly strength01: number;
  readonly effectiveScore: number;
  readonly distanceToSpotAtr: number;
  readonly memberZoneIds: readonly string[];
  readonly memberFamilies: readonly EconomicFamilyId[];
  readonly isStickyFromPrevFrame: boolean;
}

export type VisualZoneMergeStatus = 'VALID' | 'ABSTAIN';

export type VisualZoneMergeReasonCode =
  | 'OK'
  | 'INVALID_ATR_OR_SPOT'
  | 'INVALID_MERGE_CONFIG'
  | 'INVALID_ZONE_DROPPED'
  | 'NO_VALID_ZONES';

export interface VisualZoneMergeResult {
  readonly status: VisualZoneMergeStatus;
  readonly tacticalZones: readonly MergedVisualZone[];
  readonly macroZones: readonly MergedVisualZone[];
  readonly allSelectedZones: readonly MergedVisualZone[];
  readonly mergedClusterCount: number;
  readonly droppedCount: number;
  readonly reasonCodes: readonly VisualZoneMergeReasonCode[];
}

export type Dr7MarketProfile = 'US_EQUITY_OPTIONS' | 'BYMA_FULL' | 'BYMA_LITE' | 'GGAL_DUAL';

export type Dr7ConfluenceStatus = 'VALID' | 'DEGRADED' | 'ABSTAIN';

export type Dr7ConfluenceReasonCode =
  | 'OK'
  | 'PIT_CAUSALITY_BLOCKED'
  | 'NON_UTC_SECONDS_TIMESTAMP'
  | 'FEATURE_DAG_INVALID'
  | 'INVALID_SPOT_OR_ATR'
  | 'PARTIAL_FAMILY_COVERAGE'
  | 'NO_OBSERVED_FAMILIES'
  | 'F7_FEED_STALE'
  | 'F7_FEED_NOT_SYNCHRONIZED'
  | 'F7_LOCKED_OR_CROSSED_BBO'
  | 'F7_BYMA_LITE_DEGRADED'
  | 'F7_BYMA_LITE_ABSTAIN'
  | 'VISUAL_ZONES_ABSTAIN'
  | 'REDUNDANCY_INSUFFICIENT_SAMPLE'
  | 'REDUNDANCY_LOW_SAMPLE_WARNING';

export interface Dr7ConfluenceGovernanceMeta {
  readonly level1ControlsOnly: true;
  readonly experimentOnlyExcluded: true;
  readonly executionAuthorized: false;
}

export interface Dr7BridgeF1Input {
  readonly emaRibbonAlignmentSigned?: number | null;
  readonly mtfRegime?: string | null;
  readonly mtfTriggerActive?: boolean;
  readonly stale?: boolean;
}

export interface Dr7BridgeF2Input {
  readonly rvolZ?: number | null;
  readonly participationDirection?: FamilyDirection;
  readonly vwmaDeltaAtr?: number | null;
  readonly stale?: boolean;
}

export interface Dr7BridgeF3SessionLevels {
  readonly pdh?: number | null;
  readonly pdl?: number | null;
  readonly pdc?: number | null;
  readonly ibh?: number | null;
  readonly ibl?: number | null;
  readonly pmh?: number | null;
  readonly pml?: number | null;
}

export interface Dr7BridgeF3VolumeProfile {
  readonly poc?: number | null;
  readonly vah?: number | null;
  readonly val?: number | null;
  readonly hvnPrices?: readonly number[];
}

export interface Dr7BridgeF3Input {
  readonly primaryAvwapPrice?: number | null;
  readonly macroAvwapPrice?: number | null;
  readonly primaryAvwapPolarity?: 'LONG' | 'SHORT' | 'NEUTRAL';
  readonly sessionLevels?: Dr7BridgeF3SessionLevels;
  readonly volumeProfile?: Dr7BridgeF3VolumeProfile;
  readonly stale?: boolean;
}

export interface Dr7BridgeF4aInput {
  readonly realizedVol5mAnnualized?: number | null;
  readonly yangZhangVolAnnualized?: number | null;
  readonly stale?: boolean;
}

export interface Dr7BridgeF4bInput {
  readonly netGexNormalized?: number | null;
  readonly netGex?: number | null;
  readonly dollarVol20d?: number | null;
  readonly callWallStrike?: number | null;
  readonly putWallStrike?: number | null;
  readonly zeroGammaStrike?: number | null;
  readonly iv30dDec?: number | null;
  readonly vrpSpreadDec?: number | null;
  readonly availabilityOverride?: Exclude<FeatureAvailability, 'OBSERVED'>;
  readonly stale?: boolean;
}

export interface Dr7BridgeF5Input {
  readonly vixPositionSizeMultiplier?: number | null;
  readonly vixLevel?: number | null;
  readonly tailRiskAlert?: boolean | null;
  readonly cclBasisZScore?: number | null;
  readonly cclApplicable?: boolean;
  readonly stale?: boolean;
}

export interface Dr7BridgeF6Input {
  readonly relativeStrengthExcessReturn?: number | null;
  readonly stale?: boolean;
}

/**
 * Controles Nivel 1 exclusivos para `F7_MICROSTRUCTURE_LIQUIDITY`.
 * Prohibido inyectar señales `EXPERIMENT_ONLY` (L1 OFI, WMid, Lee-Ready CVD, MLOFI, WOBI).
 */
export interface Dr7BridgeF7Level1Input {
  readonly bestBid?: number | null;
  readonly bestAsk?: number | null;
  readonly bboSpreadBps?: number | null;
  readonly l2Bids?: readonly PriceLevel[];
  readonly l2Asks?: readonly PriceLevel[];
  readonly wtbTargetQty?: number;
  readonly walkTheBookCostBps?: number | null;
  readonly bymaLiteGate?: BymaLiteIlliquiditySnapshot | null;
  readonly stale?: boolean;
}

export interface Dr7ConfluenceBridgeInput {
  /** F2 y F3 conservan fuerza y cobertura sin emitir votos direccionales. */
  readonly neutralizeUnvalidatedDirections?: boolean;
  readonly symbol: string;
  readonly marketProfile: Dr7MarketProfile;
  readonly timeframe: string;
  /** Timestamp de emisión en segundos UTC (prohibido milisegundos). */
  readonly emitUtcSec: number;
  readonly spot: number;
  readonly atr14: number;
  readonly pitBars?: readonly PitBarRecord[];
  /** Timestamp de disponibilidad causal en segundos UTC (`<= emitUtcSec`). */
  readonly featureAvailableAtUtcSec?: number;
  /** Indicador de cierre de barra; `false` dispara bloqueo PIT fail-closed. */
  readonly barClosed?: boolean;
  readonly feedState?: FeedState;
  readonly quoteMode?: 'LIVE_NBBO' | 'EOD_CLOSE_REF';
  readonly derivativesSupported?: boolean;
  readonly f1?: Dr7BridgeF1Input;
  readonly f2?: Dr7BridgeF2Input;
  readonly f3?: Dr7BridgeF3Input;
  readonly f4a?: Dr7BridgeF4aInput;
  readonly f4b?: Dr7BridgeF4bInput;
  readonly f5?: Dr7BridgeF5Input;
  readonly f6?: Dr7BridgeF6Input;
  readonly f7?: Dr7BridgeF7Level1Input;
  /** Matriz histórica real `T x F` para `N_eff`; si falta o `T < 60` -> `INSUFFICIENT_SAMPLE` sin síntesis. */
  readonly featureHistoryMatrix?: readonly (readonly number[])[] | null;
  readonly prevSelectedZoneIds?: readonly string[];
  readonly mergeDistAtr?: number;
  readonly maxTacticalZones?: number;
  readonly maxMacroZones?: number;
  readonly hysteresisBonus?: number;
}

export interface Dr7ConfluenceSnapshot {
  readonly schemaVersion: 'dr7-confluence-snapshot-v1';
  readonly registryId: string;
  readonly registryVersion: string;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly symbol: string;
  readonly marketProfile: Dr7MarketProfile;
  readonly timeframe: string;
  readonly emitUtcSec: number;
  readonly status: Dr7ConfluenceStatus;
  readonly prior: null;
  readonly manskiBoundsScale: 'UNIT_0_1';
  readonly governance: Dr7ConfluenceGovernanceMeta;
  readonly pitValid: boolean;
  readonly pitReport: PitValidationReport;
  readonly dagValid: boolean;
  readonly dagFeatureCount: number;
  readonly dagTopologicalOrderLength: number;
  readonly feedState: FeedState;
  readonly familyVector: StructuredConfluenceVector;
  readonly redundancy: RedundancyDiagnostics;
  readonly visualZones: VisualZoneMergeResult;
  readonly f7EffectiveCostBps: number;
  readonly reasonCodes: readonly Dr7ConfluenceReasonCode[];
}

export interface Dr7ConfluenceSnapshotDto {
  readonly schemaVersion: 'dr7-confluence-snapshot-v1';
  readonly registryId: string;
  readonly registryVersion: string;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly symbol: string;
  readonly marketProfile: Dr7MarketProfile;
  readonly timeframe: string;
  readonly emitUtcSec: number | null;
  readonly status: Dr7ConfluenceStatus;
  readonly prior: null;
  readonly manskiBoundsScale: 'UNIT_0_1';
  readonly governance: Dr7ConfluenceGovernanceMeta;
  readonly pitValid: boolean;
  readonly pitReport: PitValidationReport;
  readonly dagValid: boolean;
  readonly dagFeatureCount: number;
  readonly dagTopologicalOrderLength: number;
  readonly feedState: FeedState;
  readonly familyVector: StructuredConfluenceVectorDto;
  readonly redundancy: RedundancyDiagnosticsDto;
  readonly visualZones: VisualZoneMergeResult;
  readonly f7EffectiveCostBps: number | null;
  readonly reasonCodes: readonly Dr7ConfluenceReasonCode[];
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
