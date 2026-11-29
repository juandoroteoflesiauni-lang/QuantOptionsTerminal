import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  CANONICAL_QOT_FEATURE_REGISTRY,
  ECONOMIC_FAMILY_IDS,
  TOTAL_SYSTEM_FAMILIES,
  VISUAL_PLANES,
  computeAverageRanks,
  computeEigenvalueNeffRedundancy,
  computeRedundancyFromCorrelationMatrix,
  computeStructuredFamilyVector,
  jacobiSymmetricEigen,
  mergeVisualConfluenceZones,
  projectPsdCorrelationMatrix,
  toDtoNullable,
  toRedundancyDiagnosticsDto,
  toStructuredConfluenceVectorDto,
  validateFeatureDag,
  type EconomicFamilyId,
  type FamilyObservation,
  type FeatureDefinition,
  type MergedVisualZone,
  type RawStructuralZone,
  type RedundancyDiagnostics,
  type RedundancyDiagnosticsDto,
  type StructuredConfluenceVector,
  type StructuredConfluenceVectorDto,
  type VisualZoneMergeConfig,
  type VisualZoneMergeResult,
} from '../src/core/confluence/index.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'fixtures', 'dr7_mvp_confluence_reference.json');
const GENERATOR_PATH = resolve(REPO_ROOT, 'tools', 'gen_dr7_mvp_confluence_fixture.py');
const TOL = 1e-9;
const JSON_FORBIDDEN_TOKEN = /\b(?:NaN|Infinity|-Infinity|undefined)\b/;

interface DagExpected {
  readonly valid: boolean;
  readonly topologicalOrder: readonly string[];
  readonly cycleNodes: readonly string[];
  readonly errorCodes: readonly string[];
  readonly errors: readonly {
    readonly code: string;
    readonly featureId: string;
    readonly relatedFeatureIds: readonly string[];
  }[];
}

interface DagCaseFixture {
  readonly definitions: readonly FeatureDefinition[];
  readonly expected: DagExpected;
}

interface FamilyVectorCaseFixture {
  readonly observations: readonly FamilyObservation[];
  readonly supportedFamilies: readonly EconomicFamilyId[];
  readonly expected: StructuredConfluenceVectorDto;
}

interface RedundancyCaseFixture {
  readonly matrixTbyF: readonly (readonly number[])[];
  readonly shrinkageAlphaOverride: number | null;
  readonly expected: RedundancyDiagnosticsDto;
}

interface PsdCorrCaseFixture {
  readonly corrMatrix: readonly (readonly number[])[];
  readonly sampleSizeT: number;
  readonly shrinkageAlpha: number;
  readonly expected: RedundancyDiagnosticsDto;
}

interface VisualZoneCaseFixture {
  readonly zones: readonly RawStructuralZone[];
  readonly config: VisualZoneMergeConfig;
  readonly expected: VisualZoneMergeResult;
}

interface Dr7ConfluenceReferenceFixture {
  readonly schemaVersion: string;
  readonly generator: string;
  readonly tolerance: number;
  readonly payloadSha256: string;
  readonly payload: {
    readonly dagCases: Readonly<Record<string, DagCaseFixture>>;
    readonly familyVectorCases: Readonly<Record<string, FamilyVectorCaseFixture>>;
    readonly redundancyCases: Readonly<Record<string, RedundancyCaseFixture>>;
    readonly psdCorrCases: Readonly<Record<string, PsdCorrCaseFixture>>;
    readonly visualZoneCases: Readonly<Record<string, VisualZoneCaseFixture>>;
  };
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Dr7ConfluenceReferenceFixture;

function expectClose(actual: number, expected: number, tol = TOL): void {
  expect(Number.isFinite(actual)).toBe(true);
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tol);
}

function expectNullableClose(
  inMemoryVal: number,
  dtoVal: number | null,
  expected: number | null,
  tol = TOL,
): void {
  if (expected === null) {
    expect(Number.isNaN(inMemoryVal)).toBe(true);
    expect(dtoVal).toBeNull();
  } else {
    expectClose(inMemoryVal, expected, tol);
    expect(dtoVal).not.toBeNull();
    if (dtoVal !== null) {
      expectClose(dtoVal, expected, tol);
    }
  }
}

function assertStructuredVectorMatches(
  actual: StructuredConfluenceVector,
  expected: StructuredConfluenceVectorDto,
): void {
  const dto = toStructuredConfluenceVectorDto(actual);
  expect(actual.status).toBe(expected.status);
  expect(actual.reasonCodes).toEqual(expected.reasonCodes);
  expect(actual.applicableFamiliesCount).toBe(expected.applicableFamiliesCount);
  expect(actual.observedFamiliesCount).toBe(expected.observedFamiliesCount);
  expect(actual.bullishFamiliesCount).toBe(expected.bullishFamiliesCount);
  expect(actual.bearishFamiliesCount).toBe(expected.bearishFamiliesCount);

  expectNullableClose(actual.applicableCoverage, dto.applicableCoverage, expected.applicableCoverage);
  expectNullableClose(actual.systemCoverage, dto.systemCoverage, expected.systemCoverage);
  expectNullableClose(
    actual.meanAvailableStrength01,
    dto.meanAvailableStrength01,
    expected.meanAvailableStrength01,
  );
  expectNullableClose(
    actual.contradictionIndex,
    dto.contradictionIndex,
    expected.contradictionIndex,
  );

  expectNullableClose(actual.manskiBounds01[0], dto.manskiBounds01[0], expected.manskiBounds01[0]);
  expectNullableClose(actual.manskiBounds01[1], dto.manskiBounds01[1], expected.manskiBounds01[1]);

  for (const fam of ECONOMIC_FAMILY_IDS) {
    const aFam = actual.familyResults[fam];
    const dFam = dto.familyResults[fam];
    const eFam = expected.familyResults[fam];
    expect(aFam.family).toBe(eFam.family);
    expect(aFam.availability).toBe(eFam.availability);
    expect(aFam.dominantFeatureId).toBe(eFam.dominantFeatureId);
    expect(aFam.direction).toBe(eFam.direction);
    expect(aFam.observedCount).toBe(eFam.observedCount);
    expect(aFam.applicableCount).toBe(eFam.applicableCount);
    expectNullableClose(aFam.hardMaxStrength01, dFam.hardMaxStrength01, eFam.hardMaxStrength01);
  }

  expect(JSON.stringify(dto)).not.toMatch(JSON_FORBIDDEN_TOKEN);
}

function assertRedundancyMatches(
  actual: RedundancyDiagnostics,
  expected: RedundancyDiagnosticsDto,
): void {
  const dto = toRedundancyDiagnosticsDto(actual);
  expect(actual.sampleSizeT).toBe(expected.sampleSizeT);
  expect(actual.featureCountF).toBe(expected.featureCountF);
  expect(actual.status).toBe(expected.status);
  expect(actual.highamProjected).toBe(expected.highamProjected);
  expect(actual.reasonCodes).toEqual(expected.reasonCodes);

  expectNullableClose(
    actual.nEffParticipationRatio,
    dto.nEffParticipationRatio,
    expected.nEffParticipationRatio,
  );
  expectNullableClose(
    actual.nEntropyEffectiveRank,
    dto.nEntropyEffectiveRank,
    expected.nEntropyEffectiveRank,
  );
  expectNullableClose(
    actual.maxOffDiagAbsCorr,
    dto.maxOffDiagAbsCorr,
    expected.maxOffDiagAbsCorr,
  );
  expectNullableClose(
    actual.ledWolfeShrinkageAlpha,
    dto.ledWolfeShrinkageAlpha,
    expected.ledWolfeShrinkageAlpha,
  );

  expect(actual.eigenvalues.length).toBe(expected.eigenvalues.length);
  for (let i = 0; i < expected.eigenvalues.length; i += 1) {
    const aEig = actual.eigenvalues[i] ?? Number.NaN;
    const dEig = dto.eigenvalues[i] ?? null;
    const eEig = expected.eigenvalues[i] ?? null;
    expectNullableClose(aEig, dEig, eEig);
  }

  // Invariantes espectrales para diagnósticos calculables
  if (actual.status !== 'INSUFFICIENT_SAMPLE') {
    const trace = actual.eigenvalues.reduce((acc, lam) => acc + lam, 0);
    expectClose(trace, actual.featureCountF, 1e-9);
    for (const lam of actual.eigenvalues) {
      expect(lam).toBeGreaterThanOrEqual(-1e-12);
    }
    expect(actual.nEffParticipationRatio).toBeGreaterThanOrEqual(1 - 1e-9);
    expect(actual.nEffParticipationRatio).toBeLessThanOrEqual(actual.featureCountF + 1e-9);
    expect(actual.nEntropyEffectiveRank).toBeGreaterThanOrEqual(
      actual.nEffParticipationRatio - 1e-9,
    );
    expect(actual.nEntropyEffectiveRank).toBeLessThanOrEqual(actual.featureCountF + 1e-9);
  }

  expect(JSON.stringify(dto)).not.toMatch(JSON_FORBIDDEN_TOKEN);
}

function assertMergedZoneMatches(actual: MergedVisualZone, expected: MergedVisualZone): void {
  expect(actual.zoneId).toBe(expected.zoneId);
  expect(actual.plane).toBe(expected.plane);
  expect(actual.planes).toEqual(expected.planes);
  expect(actual.tier).toBe(expected.tier);
  expect(actual.memberZoneIds).toEqual(expected.memberZoneIds);
  expect(actual.memberFamilies).toEqual(expected.memberFamilies);
  expect(actual.isStickyFromPrevFrame).toBe(expected.isStickyFromPrevFrame);
  expectClose(actual.priceLow, expected.priceLow);
  expectClose(actual.priceHigh, expected.priceHigh);
  expectClose(actual.centerPrice, expected.centerPrice);
  expectClose(actual.strength01, expected.strength01);
  expectClose(actual.effectiveScore, expected.effectiveScore);
  expectClose(actual.distanceToSpotAtr, expected.distanceToSpotAtr);
}

function assertVisualMergeMatches(
  actual: VisualZoneMergeResult,
  expected: VisualZoneMergeResult,
): void {
  expect(actual.status).toBe(expected.status);
  expect(actual.mergedClusterCount).toBe(expected.mergedClusterCount);
  expect(actual.droppedCount).toBe(expected.droppedCount);
  expect(actual.reasonCodes).toEqual(expected.reasonCodes);
  expect(actual.tacticalZones.length).toBe(expected.tacticalZones.length);
  expect(actual.macroZones.length).toBe(expected.macroZones.length);
  expect(actual.allSelectedZones.length).toBe(expected.allSelectedZones.length);

  for (let i = 0; i < expected.tacticalZones.length; i += 1) {
    const a = actual.tacticalZones[i];
    const e = expected.tacticalZones[i];
    expect(a).toBeDefined();
    if (a !== undefined && e !== undefined) {
      assertMergedZoneMatches(a, e);
    }
  }
  for (let i = 0; i < expected.macroZones.length; i += 1) {
    const a = actual.macroZones[i];
    const e = expected.macroZones[i];
    expect(a).toBeDefined();
    if (a !== undefined && e !== undefined) {
      assertMergedZoneMatches(a, e);
    }
  }
}

describe('F2-4 · FeatureRegistry Canónico y Validador DAG Acíclico de Kahn (DR-6 / DR-7)', () => {
  it('valida CANONICAL_QOT_FEATURE_REGISTRY, cubre las 8 familias separando F4A/F4B e iguala orden topológico Python', () => {
    const canonicalCase = fixture.payload.dagCases['canonicalRegistryValid'];
    expect(canonicalCase).toBeDefined();
    if (canonicalCase === undefined) {
      return;
    }

    // Catálogo canónico cubre las 8 familias económicas + al menos un DOWNSTREAM_MODEL
    const familiesPresent = new Set(CANONICAL_QOT_FEATURE_REGISTRY.map((f) => f.family));
    for (const fam of ECONOMIC_FAMILY_IDS) {
      expect(familiesPresent.has(fam)).toBe(true);
    }
    expect(familiesPresent.has('DOWNSTREAM_MODEL')).toBe(true);

    // Separación estricta F4A_REALIZED_VOLATILITY vs F4B_DERIVATIVES_POSITIONING
    const f4aIds = CANONICAL_QOT_FEATURE_REGISTRY.filter(
      (f) => f.family === 'F4A_REALIZED_VOLATILITY',
    ).map((f) => f.featureId);
    const f4bIds = CANONICAL_QOT_FEATURE_REGISTRY.filter(
      (f) => f.family === 'F4B_DERIVATIVES_POSITIONING',
    ).map((f) => f.featureId);
    expect(f4aIds.length).toBeGreaterThan(0);
    expect(f4bIds.length).toBeGreaterThan(0);
    expect(f4aIds.some((id) => f4bIds.includes(id))).toBe(false);

    // Coincidencia exacta con el catálogo del oráculo Python
    expect(CANONICAL_QOT_FEATURE_REGISTRY).toEqual(canonicalCase.definitions);

    const snapshotBefore = JSON.stringify(CANONICAL_QOT_FEATURE_REGISTRY);
    const res = validateFeatureDag(CANONICAL_QOT_FEATURE_REGISTRY);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.cycleNodes).toEqual([]);
    expect(res.topologicalOrder).toEqual(canonicalCase.expected.topologicalOrder);
    expect(JSON.stringify(CANONICAL_QOT_FEATURE_REGISTRY)).toBe(snapshotBefore);

    // Invariancia total respecto del orden de entrada en el array de definiciones
    const reversed = [...CANONICAL_QOT_FEATURE_REGISTRY].reverse();
    const resRev = validateFeatureDag(reversed);
    expect(resRev.valid).toBe(true);
    expect(resRev.topologicalOrder).toEqual(canonicalCase.expected.topologicalOrder);
  });

  it('detecta ciclos (A -> B -> A y self-loop), ancestros inexistentes, duplicados y violaciones DR-6 directas y transitivas', () => {
    for (const [name, dagCase] of Object.entries(fixture.payload.dagCases)) {
      const res = validateFeatureDag(dagCase.definitions);
      expect(res.valid, `DAG case ${name} valid`).toBe(dagCase.expected.valid);
      expect(res.topologicalOrder, `DAG case ${name} topologicalOrder`).toEqual(
        dagCase.expected.topologicalOrder,
      );
      expect(res.cycleNodes, `DAG case ${name} cycleNodes`).toEqual(dagCase.expected.cycleNodes);
      expect(
        res.errors.map((e) => e.code),
        `DAG case ${name} errorCodes`,
      ).toEqual(dagCase.expected.errorCodes);
      for (let i = 0; i < dagCase.expected.errors.length; i += 1) {
        const aErr = res.errors[i];
        const eErr = dagCase.expected.errors[i];
        expect(aErr?.code).toBe(eErr?.code);
        expect(aErr?.featureId).toBe(eErr?.featureId);
        expect(aErr?.relatedFeatureIds).toEqual(eErr?.relatedFeatureIds);
      }
    }

    // Self-loop explícito A -> A
    const selfLoop = validateFeatureDag([
      {
        featureId: 'f1_self_loop',
        version: '1.0.0',
        family: 'F1_PRICE_TREND',
        upstreamFeatureIds: ['f1_self_loop'],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
      },
    ]);
    expect(selfLoop.valid).toBe(false);
    expect(selfLoop.cycleNodes).toEqual(['f1_self_loop']);
    expect(selfLoop.errors.map((e) => e.code)).toEqual(['CYCLE_DETECTED']);
  });
});

describe('F2-4 · Vector Estructurado de 8 Familias Económicas con HardMax Intra-Familia', () => {
  it('iguala al oráculo Python (<= 1e-9) en anti-doble-conteo, BYMA_LITE, Manski, contradicción y conflicto intra-familia', () => {
    expect(TOTAL_SYSTEM_FAMILIES).toBe(8);

    for (const [, vecCase] of Object.entries(fixture.payload.familyVectorCases)) {
      const snapshotBefore = JSON.stringify(vecCase.observations);
      const res = computeStructuredFamilyVector(vecCase.observations, vecCase.supportedFamilies);
      assertStructuredVectorMatches(res, vecCase.expected);
      expect(JSON.stringify(vecCase.observations)).toBe(snapshotBefore);
    }

    // Verificaciones semánticas explícitas clave del mandato
    const antiDouble = fixture.payload.familyVectorCases['antiDoubleCountF1'];
    if (antiDouble !== undefined) {
      const res = computeStructuredFamilyVector(antiDouble.observations, antiDouble.supportedFamilies);
      expect(res.familyResults.F1_PRICE_TREND.hardMaxStrength01).toBe(0.8);
      expect(res.familyResults.F1_PRICE_TREND.dominantFeatureId).toBe('f1_feat_c');
      expect(res.familyResults.F1_PRICE_TREND.observedCount).toBe(5);
    }

    const bymaLite = fixture.payload.familyVectorCases['bymaLiteSevenObserved'];
    if (bymaLite !== undefined) {
      const res = computeStructuredFamilyVector(bymaLite.observations, bymaLite.supportedFamilies);
      expect(res.familyResults.F4B_DERIVATIVES_POSITIONING.availability).toBe('NOT_SUPPORTED');
      expect(Number.isNaN(res.familyResults.F4B_DERIVATIVES_POSITIONING.hardMaxStrength01)).toBe(
        true,
      );
      expect(res.applicableCoverage).toBe(1.0);
      expect(res.systemCoverage).toBe(0.875);
      expectClose(res.manskiBounds01[0], res.meanAvailableStrength01);
      expectClose(res.manskiBounds01[1], res.meanAvailableStrength01);
    }

    const c44 = fixture.payload.familyVectorCases['contradictionFourVsFour'];
    const c40 = fixture.payload.familyVectorCases['contradictionFourVsZero'];
    const c31 = fixture.payload.familyVectorCases['contradictionThreeVsOne'];
    const c00 = fixture.payload.familyVectorCases['contradictionNoneDirectional'];
    if (c44 !== undefined && c40 !== undefined && c31 !== undefined && c00 !== undefined) {
      expect(computeStructuredFamilyVector(c44.observations).contradictionIndex).toBe(1.0);
      expect(computeStructuredFamilyVector(c40.observations).contradictionIndex).toBe(0.0);
      expect(computeStructuredFamilyVector(c31.observations).contradictionIndex).toBe(0.5);
      const r00 = computeStructuredFamilyVector(c00.observations, c00.supportedFamilies);
      expect(Number.isNaN(r00.contradictionIndex)).toBe(true);
      expect(toStructuredConfluenceVectorDto(r00).contradictionIndex).toBeNull();
    }
  });

  it('rechaza fortalezas fuera de [0, 1] o no finitas sin clamp silencioso y maneja casos ABSTAIN con NaN -> null', () => {
    const resInvalid = computeStructuredFamilyVector(
      [
        {
          featureId: 'f1_nan',
          family: 'F1_PRICE_TREND',
          availability: 'OBSERVED',
          strength01: Number.NaN,
          direction: 1,
        },
        {
          featureId: 'f1_neg',
          family: 'F1_PRICE_TREND',
          availability: 'OBSERVED',
          strength01: -0.01,
          direction: -1,
        },
        {
          featureId: 'f1_inf',
          family: 'F1_PRICE_TREND',
          availability: 'OBSERVED',
          strength01: Number.POSITIVE_INFINITY,
          direction: 1,
        },
      ],
      ['F1_PRICE_TREND'],
    );
    expect(resInvalid.status).toBe('ABSTAIN');
    expect(resInvalid.reasonCodes).toContain('INVALID_STRENGTH_IGNORED');
    expect(resInvalid.reasonCodes).toContain('NO_OBSERVED_FAMILIES');
    expect(Number.isNaN(resInvalid.meanAvailableStrength01)).toBe(true);
    expect(Number.isNaN(resInvalid.contradictionIndex)).toBe(true);
    expect(resInvalid.manskiBounds01).toEqual([0, 1]);

    const dtoInvalid = toStructuredConfluenceVectorDto(resInvalid);
    expect(dtoInvalid.meanAvailableStrength01).toBeNull();
    expect(dtoInvalid.contradictionIndex).toBeNull();
    expect(dtoInvalid.familyResults.F1_PRICE_TREND.hardMaxStrength01).toBeNull();

    // Ninguna familia aplicable -> ABSTAIN + applicableCoverage = NaN -> null
    const noApp = computeStructuredFamilyVector([], []);
    expect(noApp.status).toBe('ABSTAIN');
    expect(noApp.reasonCodes).toEqual(['NO_APPLICABLE_FAMILIES']);
    expect(Number.isNaN(noApp.applicableCoverage)).toBe(true);
    expect(noApp.manskiBounds01).toEqual([0, 1]);
    expect(toStructuredConfluenceVectorDto(noApp).applicableCoverage).toBeNull();
  });
});

describe('F2-4 · Diagnóstico de Redundancia Espectral N_eff (Spearman + Jacobi + PSD + Ledoit-Wolf)', () => {
  it('iguala al oráculo Python (<= 1e-9) en matrices ortogonales, colineales, bloques, LOW_SAMPLE y INSUFFICIENT_SAMPLE', () => {
    for (const [, redCase] of Object.entries(fixture.payload.redundancyCases)) {
      const snapshotBefore = JSON.stringify(redCase.matrixTbyF);
      const res =
        redCase.shrinkageAlphaOverride === null
          ? computeEigenvalueNeffRedundancy(redCase.matrixTbyF)
          : computeEigenvalueNeffRedundancy(redCase.matrixTbyF, {
              shrinkageAlphaOverride: redCase.shrinkageAlphaOverride,
            });
      assertRedundancyMatches(res, redCase.expected);
      expect(JSON.stringify(redCase.matrixTbyF)).toBe(snapshotBefore);
    }

    // Verificaciones semánticas explícitas del mandato
    const ortho = fixture.payload.redundancyCases['orthogonalValidT260F4'];
    const collin = fixture.payload.redundancyCases['collinearValidT260F4'];
    const low = fixture.payload.redundancyCases['lowSampleWarningT100F4'];
    const insuff = fixture.payload.redundancyCases['insufficientSampleT50F4'];
    if (ortho !== undefined && collin !== undefined && low !== undefined && insuff !== undefined) {
      const rOrtho = computeEigenvalueNeffRedundancy(ortho.matrixTbyF);
      expect(rOrtho.status).toBe('VALID');
      expect(rOrtho.nEffParticipationRatio).toBeGreaterThan(3.9);

      const rCollin = computeEigenvalueNeffRedundancy(collin.matrixTbyF);
      expect(rCollin.status).toBe('VALID');
      expect(rCollin.nEffParticipationRatio).toBeLessThan(1.05);

      const rLow = computeEigenvalueNeffRedundancy(low.matrixTbyF);
      expect(rLow.status).toBe('LOW_SAMPLE_WARNING');
      expect(rLow.reasonCodes).toContain('LOW_SAMPLE_LT_252');

      const rInsuff = computeEigenvalueNeffRedundancy(insuff.matrixTbyF);
      expect(rInsuff.status).toBe('INSUFFICIENT_SAMPLE');
      expect(Number.isNaN(rInsuff.nEffParticipationRatio)).toBe(true);
      expect(Number.isNaN(rInsuff.nEntropyEffectiveRank)).toBe(true);
      expect(toRedundancyDiagnosticsDto(rInsuff).nEffParticipationRatio).toBeNull();
    }
  });

  it('proyecta matrices de correlación no-PSD al cono PSD (highamProjected = true) con paridad <= 1e-9', () => {
    for (const [, psdCase] of Object.entries(fixture.payload.psdCorrCases)) {
      const res = computeRedundancyFromCorrelationMatrix(
        psdCase.corrMatrix,
        psdCase.sampleSizeT,
        psdCase.shrinkageAlpha,
      );
      assertRedundancyMatches(res, psdCase.expected);
      expect(res.highamProjected).toBe(true);
      expect(res.reasonCodes).toContain('HIGHAM_PSD_PROJECTED');

      const proj = projectPsdCorrelationMatrix(psdCase.corrMatrix);
      expect(proj.projected).toBe(true);
      const eigProj = jacobiSymmetricEigen(proj.matrix);
      for (let i = 0; i < proj.matrix.length; i += 1) {
        expectClose(proj.matrix[i]?.[i] ?? Number.NaN, 1.0, 1e-12);
      }
      for (const lam of eigProj.eigenvalues) {
        expect(lam).toBeGreaterThanOrEqual(-1e-11);
      }
    }
  });

  it('maneja empates en midranks, columnas de varianza cero (ZERO_VARIANCE_FEATURE) y filas no finitas', () => {
    expect(computeAverageRanks([10, 20, 20, 30])).toEqual([1, 2.5, 2.5, 4]);

    const constColMat: number[][] = Array.from({ length: 80 }, (_, t) => [t, 42, t * 2]);
    const resConst = computeEigenvalueNeffRedundancy(constColMat);
    expect(resConst.status).toBe('INSUFFICIENT_SAMPLE');
    expect(resConst.reasonCodes).toEqual(['ZERO_VARIANCE_FEATURE']);
    expect(Number.isNaN(resConst.nEffParticipationRatio)).toBe(true);
    expect(toRedundancyDiagnosticsDto(resConst).nEffParticipationRatio).toBeNull();

    const lowCase = fixture.payload.redundancyCases['lowSampleWarningT100F4'];
    if (lowCase !== undefined) {
      const contaminated: (readonly number[])[] = [
        [Number.NaN, 1, 2, 3],
        [1, Number.POSITIVE_INFINITY, 2, 3],
        ...lowCase.matrixTbyF,
      ];
      const resDropped = computeEigenvalueNeffRedundancy(contaminated);
      expect(resDropped.sampleSizeT).toBe(100);
      expect(resDropped.status).toBe('LOW_SAMPLE_WARNING');
      expect(resDropped.reasonCodes).toContain('NON_FINITE_ROWS_DROPPED');
      expect(lowCase.expected.nEffParticipationRatio).not.toBeNull();
      if (lowCase.expected.nEffParticipationRatio !== null) {
        expectClose(resDropped.nEffParticipationRatio, lowCase.expected.nEffParticipationRatio);
      }
    }
  });
});

describe('F2-4 · Fusión Visual de Zonas en 4 Planos con Presupuesto Estricto e Histéresis', () => {
  it('iguala al oráculo Python (<= 1e-9), conserva los 4 planos, respeta <= 4 tácticas / <= 2 macro y es invariante al orden', () => {
    for (const [, vzCase] of Object.entries(fixture.payload.visualZoneCases)) {
      const snapshotBefore = JSON.stringify(vzCase.zones);
      const res = mergeVisualConfluenceZones(vzCase.zones, vzCase.config);
      assertVisualMergeMatches(res, vzCase.expected);
      expect(JSON.stringify(vzCase.zones)).toBe(snapshotBefore);
    }

    const twelveCase = fixture.payload.visualZoneCases['twelveRawZonesFourPlanesBudget'];
    if (twelveCase !== undefined) {
      const res = mergeVisualConfluenceZones(twelveCase.zones, twelveCase.config);
      expect(res.status).toBe('VALID');
      expect(res.tacticalZones.length).toBeLessThanOrEqual(4);
      expect(res.macroZones.length).toBeLessThanOrEqual(2);
      expect(res.tacticalZones.length).toBe(4);
      expect(res.macroZones.length).toBe(2);
      expect(res.droppedCount).toBe(2);

      // Conservación de los 4 planos contribuyentes en los clusters seleccionados
      const observedPlanes = new Set(res.allSelectedZones.flatMap((z) => z.planes));
      for (const plane of VISUAL_PLANES) {
        expect(observedPlanes.has(plane)).toBe(true);
      }

      // HardMax anti-doble-conteo en z_t1_avwap (2 zonas de F3 + 1 de F4B -> strength = 0.86)
      const topCluster = res.tacticalZones[0];
      expect(topCluster?.zoneId).toBe('z_t1_avwap');
      expectClose(topCluster?.strength01 ?? Number.NaN, 0.86);
      expect(topCluster?.memberFamilies).toEqual([
        'F3_STRUCTURE_COST_BASIS',
        'F4B_DERIVATIVES_POSITIONING',
      ]);

      // Invariancia al orden de entrada
      const reversedRes = mergeVisualConfluenceZones([...twelveCase.zones].reverse(), twelveCase.config);
      assertVisualMergeMatches(reversedRes, twelveCase.expected);
    }
  });

  it('retiene zona sticky cuando otra nueva la supera por +0.03 y cede cuando la supera por +0.15', () => {
    const retainCase = fixture.payload.visualZoneCases['hysteresisRetainsOnPlus003'];
    const yieldCase = fixture.payload.visualZoneCases['hysteresisYieldsOnPlus015'];
    expect(retainCase).toBeDefined();
    expect(yieldCase).toBeDefined();
    if (retainCase === undefined || yieldCase === undefined) {
      return;
    }

    const resRetain = mergeVisualConfluenceZones(retainCase.zones, retainCase.config);
    const stickyRetained = resRetain.tacticalZones.find((z) => z.zoneId === 'z_tac_sticky');
    expect(stickyRetained).toBeDefined();
    expect(stickyRetained?.isStickyFromPrevFrame).toBe(true);
    expect(resRetain.tacticalZones.some((z) => z.zoneId === 'z_tac_challenger_003')).toBe(false);

    const resYield = mergeVisualConfluenceZones(yieldCase.zones, yieldCase.config);
    expect(resYield.tacticalZones.some((z) => z.zoneId === 'z_tac_sticky')).toBe(false);
    const challengerWon = resYield.tacticalZones.find((z) => z.zoneId === 'z_tac_challenger_015');
    expect(challengerWon).toBeDefined();
    expect(challengerWon?.isStickyFromPrevFrame).toBe(false);
  });

  it('emite ABSTAIN sin fabricar ATR ante atr14 <= 0 o NaN y descarta zonas inválidas con INVALID_ZONE_DROPPED', () => {
    const badAtr = mergeVisualConfluenceZones([], { atr14: Number.NaN, spot: 100 });
    expect(badAtr.status).toBe('ABSTAIN');
    expect(badAtr.reasonCodes).toEqual(['INVALID_ATR_OR_SPOT']);

    const badSpot = mergeVisualConfluenceZones([], { atr14: 2, spot: 0 });
    expect(badSpot.status).toBe('ABSTAIN');
    expect(badSpot.reasonCodes).toEqual(['INVALID_ATR_OR_SPOT']);

    const withInvalidZone = mergeVisualConfluenceZones(
      [
        {
          zoneId: 'z_bad_bounds',
          plane: 'TACTICAL_STRUCTURE',
          tier: 'TACTICAL',
          family: 'F3_STRUCTURE_COST_BASIS',
          priceLow: 105,
          priceHigh: 100,
          strength01: 0.7,
        },
        {
          zoneId: 'z_valid',
          plane: 'TACTICAL_STRUCTURE',
          tier: 'TACTICAL',
          family: 'F3_STRUCTURE_COST_BASIS',
          priceLow: 99,
          priceHigh: 101,
          strength01: 0.75,
        },
      ],
      { atr14: 2, spot: 100 },
    );
    expect(withInvalidZone.status).toBe('VALID');
    expect(withInvalidZone.droppedCount).toBe(1);
    expect(withInvalidZone.reasonCodes).toEqual(['INVALID_ZONE_DROPPED']);
    expect(withInvalidZone.tacticalZones.map((z) => z.zoneId)).toEqual(['z_valid']);
  });
});

describe('F2-4 · Higiene DTO (toDtoNullable) y Regeneración Determinista Byte-a-Byte del Oráculo Python', () => {
  it('traduce NaN/±Infinity a null únicamente en toDtoNullable preservando finitos y normalizando -0', () => {
    expect(toDtoNullable(Number.NaN)).toBeNull();
    expect(toDtoNullable(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toDtoNullable(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(Object.is(toDtoNullable(0), 0)).toBe(true);
    expect(Object.is(toDtoNullable(-0), 0)).toBe(true);
    expect(toDtoNullable(0.875)).toBe(0.875);
  });

  it('regenera fixtures/dr7_mvp_confluence_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False', () => {
    const scriptSource = readFileSync(GENERATOR_PATH, 'utf8');
    expect(scriptSource).toContain('allow_nan=False');
    expect(scriptSource).not.toMatch(
      /^\s*(?:import|from)\s+(?!__future__|hashlib|json|math|pathlib|typing)\w+/m,
    );
    expect(scriptSource).not.toMatch(/subprocess|os\.system|src\/core|src\/server/);

    const beforeBytes = readFileSync(FIXTURE_PATH);
    const beforeHash = createHash('sha256').update(beforeBytes).digest('hex');

    execFileSync('python', [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });

    const afterBytes = readFileSync(FIXTURE_PATH);
    const afterHash = createHash('sha256').update(afterBytes).digest('hex');
    expect(afterHash).toBe(beforeHash);

    const rawText = afterBytes.toString('utf8');
    expect(rawText).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const parsed = JSON.parse(rawText) as Dr7ConfluenceReferenceFixture;
    expect(parsed.schemaVersion).toBe('dr7-mvp-confluence-reference-v1');
    expect(parsed.tolerance).toBe(1e-9);
    expect(parsed.payloadSha256).toBe(fixture.payloadSha256);
  });
});
