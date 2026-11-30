/**
 * Barrel público Pieza F2-4 — MVP Determinista DR-7:
 *  - FeatureRegistry + Validador DAG acíclico de Kahn (`featureDag.ts`)
 *  - Vector estructurado de 8 Familias con HardMax (`familyVector.ts`)
 *  - Diagnóstico espectral de redundancia N_eff (`redundancyDiagnostics.ts`)
 *  - Fusión visual de zonas en 4 planos con histéresis (`visualZoneMerger.ts`)
 */

export {
  ECONOMIC_FAMILY_IDS,
  toDtoNullable,
  VISUAL_PLANES,
  type ConfluenceRegimeTag,
  type ConfluenceVectorStatus,
  type DagValidationError,
  type DagValidationErrorCode,
  type DagValidationResult,
  type EconomicFamilyId,
  type FamilyDirection,
  type FamilyObservation,
  type FamilyResultEntry,
  type FamilyResultEntryDto,
  type FamilyVectorReasonCode,
  type FeatureAvailability,
  type FeatureDefinition,
  type FeatureStratum,
  type MergedVisualZone,
  type PitBarRecord,
  type PitValidationOptions,
  type PitValidationReport,
  type PitViolation,
  type PitViolationCode,
  type RawStructuralZone,
  type RedundancyDiagnostics,
  type RedundancyDiagnosticsDto,
  type RedundancyDiagnosticsStatus,
  type RedundancyReasonCode,
  type StructuredConfluenceVector,
  type StructuredConfluenceVectorDto,
  type VersionedFeatureRegistry,
  type VersionedFeatureRegistrySchema,
  type VisualPlane,
  type VisualZoneMergeReasonCode,
  type VisualZoneMergeResult,
  type VisualZoneMergeStatus,
  type VisualZoneTier,
} from './types.js';

export {
  CANONICAL_QOT_FEATURE_REGISTRY,
  CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA,
  CANONICAL_QOT_REGISTRY_ID,
  CANONICAL_QOT_REGISTRY_VERSION,
  CANONICAL_QOT_SCHEMA_VERSION,
  createFeatureRegistry,
  isValidUtcSecondsTimestamp,
  validateFeatureDag,
  validatePitInvariants,
  type CreateFeatureRegistryOptions,
} from './featureDag.js';

export {
  computeStructuredFamilyVector,
  toStructuredConfluenceVectorDto,
  TOTAL_SYSTEM_FAMILIES,
} from './familyVector.js';

export {
  computeAverageRanks,
  computeEigenvalueNeffRedundancy,
  computeRedundancyFromCorrelationMatrix,
  HIGHAM_MAX_ITERATIONS,
  HIGHAM_PROJECTION_TOL,
  JACOBI_CONVERGENCE_TOL,
  jacobiSymmetricEigen,
  projectPsdCorrelationMatrix,
  PSD_NEGATIVE_EIG_TOL,
  REDUNDANCY_MIN_SAMPLE_T,
  REDUNDANCY_VALID_SAMPLE_T,
  toRedundancyDiagnosticsDto,
  type HighamProjectionOptions,
  type PsdProjectionResult,
  type RedundancyComputationOptions,
  type SymmetricEigenResult,
} from './redundancyDiagnostics.js';

export {
  DEFAULT_HYSTERESIS_BONUS,
  DEFAULT_MAX_MACRO_ZONES,
  DEFAULT_MAX_TACTICAL_ZONES,
  DEFAULT_MERGE_DIST_ATR,
  mergeVisualConfluenceZones,
  type VisualZoneMergeConfig,
} from './visualZoneMerger.js';
