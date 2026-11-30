/**
 * Pieza F2-4 — Vector Estructurado de 8 Familias Económicas con Regla HardMax Intra-Familia.
 *
 * Garantías:
 *  - Regla `HardMax` intra-familia: impide doble conteo al duplicar indicadores correlacionados.
 *  - Cobertura aplicable (`applicableCoverage`) separada de cobertura sistémica (`systemCoverage = obs / 8`).
 *  - Cotas deterministas de Manski `[c * S, c * S + (1 - c)]` (nunca intervalo de confianza probabilístico).
 *  - Índice de contradicción `2 * min(bull, bear) / (bull + bear)` en `[0, 1]` (`NaN` sin direccionales).
 *  - Cero clamping silencioso y cero scores escalares opacos ponderados hacia un prior fijo.
 */

import {
  ECONOMIC_FAMILY_IDS,
  toDtoNullable,
  type ConfluenceVectorStatus,
  type EconomicFamilyId,
  type FamilyDirection,
  type FamilyObservation,
  type FamilyResultEntry,
  type FamilyResultEntryDto,
  type FamilyVectorReasonCode,
  type FeatureAvailability,
  type StructuredConfluenceVector,
  type StructuredConfluenceVectorDto,
} from './types.js';

export const TOTAL_SYSTEM_FAMILIES = ECONOMIC_FAMILY_IDS.length;

function dedupeReasons(codes: readonly FamilyVectorReasonCode[]): readonly FamilyVectorReasonCode[] {
  const out: FamilyVectorReasonCode[] = [];
  for (const code of codes) {
    if (!out.includes(code)) {
      out.push(code);
    }
  }
  return out;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isValidStrength01(x: number): boolean {
  return Number.isFinite(x) && x >= 0 && x <= 1;
}

/**
 * Calcula el vector estructurado de 8 familias con agregación `HardMax` intra-familia,
 * cobertura aplicable vs. sistémica, cotas deterministas de Manski e índice de contradicción.
 */
export function computeStructuredFamilyVector(
  observations: readonly FamilyObservation[],
  supportedFamilies: readonly EconomicFamilyId[] = ECONOMIC_FAMILY_IDS,
): StructuredConfluenceVector {
  const supportedSet = new Set<EconomicFamilyId>(supportedFamilies);
  const reasons: FamilyVectorReasonCode[] = [];

  const grouped = new Map<EconomicFamilyId, FamilyObservation[]>();
  for (const fam of ECONOMIC_FAMILY_IDS) {
    grouped.set(fam, []);
  }
  for (const obs of observations) {
    const bucket = grouped.get(obs.family);
    if (bucket !== undefined) {
      bucket.push(obs);
    }
  }

  const resultsMutable = {} as Record<EconomicFamilyId, FamilyResultEntry>;
  let applicableFamiliesCount = 0;
  let observedFamiliesCount = 0;
  let observedStrengthSum = 0;
  let bullishFamiliesCount = 0;
  let bearishFamiliesCount = 0;

  for (const fam of ECONOMIC_FAMILY_IDS) {
    if (!supportedSet.has(fam)) {
      resultsMutable[fam] = {
        family: fam,
        availability: 'NOT_SUPPORTED',
        hardMaxStrength01: Number.NaN,
        dominantFeatureId: null,
        direction: 0,
        observedCount: 0,
        applicableCount: 0,
      };
      continue;
    }

    const famObs = grouped.get(fam) ?? [];
    const validObserved: FamilyObservation[] = [];
    let applicableObsCount = 0;
    let hasStale = false;
    let hasNotSupported = false;
    let hasNotApplicable = false;

    for (const obs of famObs) {
      if (obs.availability === 'NOT_SUPPORTED') {
        hasNotSupported = true;
        continue;
      }
      if (obs.availability === 'NOT_APPLICABLE') {
        hasNotApplicable = true;
        continue;
      }

      applicableObsCount += 1;
      if (obs.availability === 'STALE') {
        hasStale = true;
        continue;
      }
      if (obs.availability === 'MISSING') {
        continue;
      }

      // availability === 'OBSERVED'
      if (!isValidStrength01(obs.strength01)) {
        reasons.push('INVALID_STRENGTH_IGNORED');
        continue;
      }
      validObserved.push(obs);
    }

    if (validObserved.length > 0) {
      // Orden determinista: strength01 DESC, featureId ASC
      const sorted = [...validObserved].sort((a, b) => {
        if (b.strength01 !== a.strength01) {
          return b.strength01 - a.strength01;
        }
        return compareLex(a.featureId, b.featureId);
      });
      const dominant = sorted[0];
      if (dominant === undefined) {
        continue;
      }
      const hardMax = dominant.strength01;

      // Verifica empate en hardMax con direcciones opuestas (+1 y -1)
      let hasBullTie = false;
      let hasBearTie = false;
      for (const item of sorted) {
        if (item.strength01 !== hardMax) {
          break;
        }
        if (item.direction === 1) {
          hasBullTie = true;
        } else if (item.direction === -1) {
          hasBearTie = true;
        }
      }

      let familyDirection: FamilyDirection = dominant.direction;
      if (hasBullTie && hasBearTie) {
        familyDirection = 0;
        reasons.push('INTRA_FAMILY_DIRECTION_CONFLICT');
      }

      applicableFamiliesCount += 1;
      observedFamiliesCount += 1;
      observedStrengthSum += hardMax;
      if (familyDirection === 1) {
        bullishFamiliesCount += 1;
      } else if (familyDirection === -1) {
        bearishFamiliesCount += 1;
      }

      resultsMutable[fam] = {
        family: fam,
        availability: 'OBSERVED',
        hardMaxStrength01: hardMax,
        dominantFeatureId: dominant.featureId,
        direction: familyDirection,
        observedCount: validObserved.length,
        applicableCount: applicableObsCount,
      };
      continue;
    }

    // Ninguna observación válida observada en la familia
    let familyAvailability: FeatureAvailability;
    if (famObs.length > 0 && applicableObsCount === 0) {
      familyAvailability =
        hasNotSupported && !hasNotApplicable ? 'NOT_SUPPORTED' : 'NOT_APPLICABLE';
    } else {
      applicableFamiliesCount += 1;
      familyAvailability = hasStale ? 'STALE' : 'MISSING';
    }

    resultsMutable[fam] = {
      family: fam,
      availability: familyAvailability,
      hardMaxStrength01: Number.NaN,
      dominantFeatureId: null,
      direction: 0,
      observedCount: 0,
      applicableCount: applicableObsCount,
    };
  }

  const applicableCoverage =
    applicableFamiliesCount > 0 ? observedFamiliesCount / applicableFamiliesCount : Number.NaN;
  const systemCoverage = observedFamiliesCount / TOTAL_SYSTEM_FAMILIES;
  const meanAvailableStrength01 =
    observedFamiliesCount > 0 ? observedStrengthSum / observedFamiliesCount : Number.NaN;

  const manskiBounds01: readonly [number, number] =
    !Number.isFinite(applicableCoverage) ||
    applicableCoverage === 0 ||
    !Number.isFinite(meanAvailableStrength01)
      ? [0, 1]
      : [
          applicableCoverage * meanAvailableStrength01,
          applicableCoverage * meanAvailableStrength01 + (1 - applicableCoverage),
        ];

  const directionalTotal = bullishFamiliesCount + bearishFamiliesCount;
  const contradictionIndex =
    directionalTotal > 0
      ? (2 * Math.min(bullishFamiliesCount, bearishFamiliesCount)) / directionalTotal
      : Number.NaN;

  let status: ConfluenceVectorStatus;
  if (applicableFamiliesCount === 0) {
    status = 'ABSTAIN';
    reasons.push('NO_APPLICABLE_FAMILIES');
  } else if (observedFamiliesCount === 0) {
    status = 'ABSTAIN';
    reasons.push('NO_OBSERVED_FAMILIES');
  } else if (observedFamiliesCount < applicableFamiliesCount) {
    status = 'DEGRADED';
    reasons.push('PARTIAL_APPLICABLE_COVERAGE');
  } else {
    status = 'VALID';
  }

  if (reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    familyResults: resultsMutable,
    applicableFamiliesCount,
    observedFamiliesCount,
    applicableCoverage,
    systemCoverage,
    meanAvailableStrength01,
    prior: null,
    manskiBoundsScale: 'UNIT_0_1',
    manskiBounds01,
    manskiWorstCaseBounds: manskiBounds01,
    bullishFamiliesCount,
    bearishFamiliesCount,
    contradictionIndex,
    status,
    reasonCodes: dedupeReasons(reasons),
  };
}

/**
 * Adaptador DTO para `StructuredConfluenceVector` (única frontera `NaN -> null`).
 */
export function toStructuredConfluenceVectorDto(
  vector: StructuredConfluenceVector,
): StructuredConfluenceVectorDto {
  const familyDtos = {} as Record<EconomicFamilyId, FamilyResultEntryDto>;
  for (const fam of ECONOMIC_FAMILY_IDS) {
    const entry = vector.familyResults[fam];
    familyDtos[fam] = {
      family: entry.family,
      availability: entry.availability,
      hardMaxStrength01: toDtoNullable(entry.hardMaxStrength01),
      dominantFeatureId: entry.dominantFeatureId,
      direction: entry.direction,
      observedCount: entry.observedCount,
      applicableCount: entry.applicableCount,
    };
  }

  const manskiDto: readonly [number | null, number | null] = [
    toDtoNullable(vector.manskiBounds01[0]),
    toDtoNullable(vector.manskiBounds01[1]),
  ];

  return {
    familyResults: familyDtos,
    applicableFamiliesCount: vector.applicableFamiliesCount,
    observedFamiliesCount: vector.observedFamiliesCount,
    applicableCoverage: toDtoNullable(vector.applicableCoverage),
    systemCoverage: toDtoNullable(vector.systemCoverage),
    meanAvailableStrength01: toDtoNullable(vector.meanAvailableStrength01),
    prior: null,
    manskiBoundsScale: vector.manskiBoundsScale,
    manskiBounds01: manskiDto,
    manskiWorstCaseBounds: [
      toDtoNullable(vector.manskiWorstCaseBounds[0]),
      toDtoNullable(vector.manskiWorstCaseBounds[1]),
    ],
    bullishFamiliesCount: vector.bullishFamiliesCount,
    bearishFamiliesCount: vector.bearishFamiliesCount,
    contradictionIndex: toDtoNullable(vector.contradictionIndex),
    status: vector.status,
    reasonCodes: vector.reasonCodes,
  };
}
