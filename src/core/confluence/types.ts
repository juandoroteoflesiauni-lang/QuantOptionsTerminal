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
}

export type DagValidationErrorCode =
  | 'DUPLICATE_FEATURE_ID'
  | 'UNKNOWN_UPSTREAM_FEATURE'
  | 'DOWNSTREAM_TO_PRIMARY_FORBIDDEN'
  | 'CYCLE_DETECTED';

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
  readonly manskiBounds01: readonly [number, number];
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
  readonly manskiBounds01: readonly [number | null, number | null];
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
