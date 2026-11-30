import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  CANONICAL_QOT_FEATURE_REGISTRY,
  CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA,
  CANONICAL_QOT_REGISTRY_ID,
  CANONICAL_QOT_REGISTRY_VERSION,
  CANONICAL_QOT_SCHEMA_VERSION,
  ECONOMIC_FAMILY_IDS,
  VISUAL_PLANES,
  computeEigenvalueNeffRedundancy,
  computeRedundancyFromCorrelationMatrix,
  computeStructuredFamilyVector,
  createFeatureRegistry,
  isValidUtcSecondsTimestamp,
  jacobiSymmetricEigen,
  mergeVisualConfluenceZones,
  projectPsdCorrelationMatrix,
  toRedundancyDiagnosticsDto,
  toStructuredConfluenceVectorDto,
  validateFeatureDag,
  validatePitInvariants,
  type FeatureDefinition,
  type FeatureStratum,
  type PitBarRecord,
  type PitViolationCode,
  type RedundancyDiagnostics,
  type RedundancyDiagnosticsDto,
} from '../src/core/confluence/index.js';
import { MAX_PLAUSIBLE_EPOCH_SEC } from '../src/core/temporalFeedIntegrity.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'fixtures', 'dr7_validation_harness_parity_reference.json');
const GENERATOR_PATH = resolve(
  REPO_ROOT,
  'tools',
  'gen_dr7_validation_harness_parity_fixture.py',
);
const TOL = 1e-9;
const JSON_FORBIDDEN_TOKEN = /\b(?:NaN|Infinity|-Infinity|undefined)\b/;

interface HarnessDagCase {
  readonly definitions: readonly FeatureDefinition[];
  readonly expected: {
    readonly valid: boolean;
    readonly topologicalOrder: readonly string[];
    readonly cycleNodes: readonly string[];
    readonly errorCodes: readonly string[];
    readonly errorFeatureIds: readonly string[];
  };
}

interface HarnessEffectiveRankCase {
  readonly matrixTbyF: readonly (readonly number[])[];
  readonly expected: RedundancyDiagnosticsDto;
}

interface HarnessHighamCase {
  readonly corrMatrix: readonly (readonly number[])[];
  readonly sampleSizeT: number;
  readonly shrinkageAlpha: number;
  readonly expectedProjectedMatrix: readonly (readonly number[])[];
  readonly expectedProjectedFlag: boolean;
  readonly expectedDiagnostics: RedundancyDiagnosticsDto;
}

interface HarnessPitCase {
  readonly strictOhlcEnvelope: boolean;
  readonly records: readonly PitBarRecord[];
  readonly expected: {
    readonly valid: boolean;
    readonly rowsChecked: number;
    readonly violationCounts: Readonly<Record<string, number>>;
    readonly violations: readonly { readonly rowIndex: number; readonly code: PitViolationCode }[];
  };
}

interface ValidationHarnessParityFixture {
  readonly schemaVersion: string;
  readonly generator: string;
  readonly oraclePackage: string;
  readonly tolerance: number;
  readonly payloadSha256: string;
  readonly payload: {
    readonly economicFamilies: readonly string[];
    readonly dagCases: Readonly<Record<string, HarnessDagCase>>;
    readonly effectiveRankCases: Readonly<Record<string, HarnessEffectiveRankCase>>;
    readonly highamCases: Readonly<Record<string, HarnessHighamCase>>;
    readonly pitCases: Readonly<Record<string, HarnessPitCase>>;
  };
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as ValidationHarnessParityFixture;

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

function assertRedundancyParity(
  actual: RedundancyDiagnostics,
  expected: RedundancyDiagnosticsDto,
  label: string,
): void {
  const dto = toRedundancyDiagnosticsDto(actual);
  expect(actual.sampleSizeT, `${label} sampleSizeT`).toBe(expected.sampleSizeT);
  expect(actual.featureCountF, `${label} featureCountF`).toBe(expected.featureCountF);
  expect(actual.status, `${label} status`).toBe(expected.status);
  expect(actual.highamProjected, `${label} highamProjected`).toBe(expected.highamProjected);
  expect(actual.reasonCodes, `${label} reasonCodes`).toEqual(expected.reasonCodes);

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
    expectNullableClose(
      actual.eigenvalues[i] ?? Number.NaN,
      dto.eigenvalues[i] ?? null,
      expected.eigenvalues[i] ?? null,
    );
  }
  expect(JSON.stringify(dto)).not.toMatch(JSON_FORBIDDEN_TOKEN);
}

describe('F2-4 · FeatureRegistry Versionado (19 features / 8 familias), Kahn DAG y Causalidad PIT', () => {
  it('expone CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA con 19 features en 8 familias ortogonales y crea registro inmutable', () => {
    expect(fixture.payload.economicFamilies).toEqual(ECONOMIC_FAMILY_IDS);
    expect(ECONOMIC_FAMILY_IDS.length).toBe(8);
    expect(CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA.registryId).toBe(CANONICAL_QOT_REGISTRY_ID);
    expect(CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA.schemaVersion).toBe(CANONICAL_QOT_SCHEMA_VERSION);
    expect(CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA.registryVersion).toBe(
      CANONICAL_QOT_REGISTRY_VERSION,
    );
    expect(CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA.timestampUnit).toBe('UTC_SECONDS');
    expect(CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA.features.length).toBe(19);
    expect(CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA.features).toBe(CANONICAL_QOT_FEATURE_REGISTRY);

    const registry = createFeatureRegistry(CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA);
    expect(registry.valid).toBe(true);
    expect(registry.featureCount).toBe(19);
    expect(registry.familiesCovered()).toEqual(ECONOMIC_FAMILY_IDS);
    expect(registry.allSpecs().length).toBe(19);
    expect(registry.topologicalOrder.length).toBe(19);
    expect(registry.verifyDag().valid).toBe(true);
    expect(registry.get('f3_canonical_avwap_anchor')?.family).toBe('F3_STRUCTURE_COST_BASIS');
    expect(registry.get('nonexistent_feature')).toBeUndefined();
  });

  it('iguala al oráculo research/validation_harness en todos los casos DAG (15 nodos harness, 19 nodos QOT, ciclos, huérfanos y DR-6)', () => {
    for (const [name, dagCase] of Object.entries(fixture.payload.dagCases)) {
      const res = validateFeatureDag(dagCase.definitions);
      expect(res.valid, `DAG ${name} valid`).toBe(dagCase.expected.valid);
      expect(res.topologicalOrder, `DAG ${name} topologicalOrder`).toEqual(
        dagCase.expected.topologicalOrder,
      );
      expect(res.cycleNodes, `DAG ${name} cycleNodes`).toEqual(dagCase.expected.cycleNodes);
      expect(
        [...res.errors.map((e) => e.code)].sort(),
        `DAG ${name} errorCodes`,
      ).toEqual([...dagCase.expected.errorCodes].sort());
      expect(
        [...res.errors.map((e) => e.featureId)].sort(),
        `DAG ${name} errorFeatureIds`,
      ).toEqual([...dagCase.expected.errorFeatureIds].sort());

      const reg = createFeatureRegistry(dagCase.definitions);
      expect(reg.valid, `Registry ${name} valid`).toBe(dagCase.expected.valid);
      expect(reg.topologicalOrder, `Registry ${name} topo`).toEqual(
        dagCase.expected.topologicalOrder,
      );
      if (dagCase.expected.valid) {
        expect(reg.featureCount).toBe(dagCase.definitions.length);
        // Invariancia al orden de entrada
        const revReg = createFeatureRegistry([...dagCase.definitions].reverse());
        expect(revReg.valid).toBe(true);
        expect(revReg.topologicalOrder).toEqual(dagCase.expected.topologicalOrder);
      } else {
        // Fail-closed: registro inválido nunca expone specs ni orden parcial
        expect(reg.featureCount).toBe(0);
        expect(reg.allSpecs()).toEqual([]);
        expect(reg.familiesCovered()).toEqual([]);
        const firstId = dagCase.definitions[0]?.featureId ?? '';
        expect(reg.get(firstId)).toBeUndefined();
      }
    }
  });

  it('rechaza fail-closed INVALID_FEATURE_ID, INVALID_FEATURE_VERSION, UNKNOWN_FEATURE_FAMILY y metadatos vacíos de registro', () => {
    const unknownFamily = 'F9_UNREGISTERED_FAMILY' as unknown as FeatureStratum;
    const badDefs: readonly FeatureDefinition[] = [
      {
        featureId: '   ',
        version: '1.0.0',
        family: 'F1_PRICE_TREND',
        upstreamFeatureIds: [],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
      },
      {
        featureId: 'f1_blank_version',
        version: '  ',
        family: 'F1_PRICE_TREND',
        upstreamFeatureIds: [],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
      },
      {
        featureId: 'f9_bad_family',
        version: '1.0.0',
        family: unknownFamily,
        upstreamFeatureIds: [],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
      },
    ];

    const res = validateFeatureDag(badDefs);
    expect(res.valid).toBe(false);
    expect(res.topologicalOrder).toEqual([]);
    expect(res.errors.map((e) => e.code)).toEqual([
      'INVALID_FEATURE_ID',
      'INVALID_FEATURE_VERSION',
      'UNKNOWN_FEATURE_FAMILY',
    ]);

    const badMetaReg = createFeatureRegistry({
      registryId: ' ',
      schemaVersion: '',
      registryVersion: '',
      timestampUnit: 'UTC_SECONDS',
      families: ECONOMIC_FAMILY_IDS,
      features: CANONICAL_QOT_FEATURE_REGISTRY,
    });
    expect(badMetaReg.valid).toBe(false);
    expect(badMetaReg.topologicalOrder).toEqual([]);
    expect(badMetaReg.allSpecs()).toEqual([]);
    expect(badMetaReg.validation.errors.map((e) => e.code)).toEqual([
      'INVALID_FEATURE_ID',
      'INVALID_FEATURE_VERSION',
      'INVALID_FEATURE_VERSION',
    ]);
  });

  it('rechaza PIT_CAUSALITY_VIOLATION en el DAG por look-ahead, barra abierta, lag negativo, inversión upstream->downstream y timestamps en milisegundos', () => {
    expect(isValidUtcSecondsTimestamp(0)).toBe(true);
    expect(isValidUtcSecondsTimestamp(1000)).toBe(true);
    expect(isValidUtcSecondsTimestamp(1_764_432_000)).toBe(true);
    expect(isValidUtcSecondsTimestamp(MAX_PLAUSIBLE_EPOCH_SEC)).toBe(true);
    expect(isValidUtcSecondsTimestamp(1_764_432_000_000)).toBe(false); // ms prohibidos
    expect(isValidUtcSecondsTimestamp(-1)).toBe(false);
    expect(isValidUtcSecondsTimestamp(Number.NaN)).toBe(false);

    // DAG con timestamps PIT causales válidos en segundos UTC
    const validPitDag = validateFeatureDag([
      {
        featureId: 'f1_base',
        version: '1.0.0',
        family: 'F1_PRICE_TREND',
        upstreamFeatureIds: [],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
        availableAtUtcSec: 1_764_432_000,
        emitUtcSec: 1_764_432_000,
        pitLagSec: 0,
        barClosed: true,
      },
      {
        featureId: 'dm_consumer',
        version: '1.0.0',
        family: 'DOWNSTREAM_MODEL',
        upstreamFeatureIds: ['f1_base'],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
        availableAtUtcSec: 1_764_432_060,
        emitUtcSec: 1_764_432_060,
        pitLagSec: 60,
        barClosed: true,
      },
    ]);
    expect(validPitDag.valid).toBe(true);
    expect(validPitDag.topologicalOrder).toEqual(['f1_base', 'dm_consumer']);

    // Violaciones PIT: look-ahead propio, barra sin cerrar, lag negativo, ms UTC, e inversión upstream -> downstream
    const badPitDag = validateFeatureDag([
      {
        featureId: 'f1_future_self',
        version: '1.0.0',
        family: 'F1_PRICE_TREND',
        upstreamFeatureIds: [],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
        availableAtUtcSec: 1_764_432_120,
        emitUtcSec: 1_764_432_060,
        barClosed: false,
        pitLagSec: -5,
      },
      {
        featureId: 'f2_ms_unit_leak',
        version: '1.0.0',
        family: 'F2_VOLUME_PARTICIPATION',
        upstreamFeatureIds: [],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
        availableAtUtcSec: 1_764_432_000_000,
        emitUtcSec: 1_764_432_060_000,
      },
      {
        featureId: 'f3_upstream_late',
        version: '1.0.0',
        family: 'F3_STRUCTURE_COST_BASIS',
        upstreamFeatureIds: [],
        regimeTag: 'PRODUCTION',
        executionAuthorized: false,
        availableAtUtcSec: 1_764_432_300,
        emitUtcSec: 1_764_432_300,
      },
      {
        featureId: 'dm_emits_too_early',
        version: '1.0.0',
        family: 'DOWNSTREAM_MODEL',
        upstreamFeatureIds: ['f3_upstream_late'],
        regimeTag: 'CONTEXT_ONLY',
        executionAuthorized: false,
        availableAtUtcSec: 1_764_432_200,
        emitUtcSec: 1_764_432_200,
      },
    ]);
    expect(badPitDag.valid).toBe(false);
    expect(badPitDag.topologicalOrder).toEqual([]);
    expect(badPitDag.errors.every((e) => e.code === 'PIT_CAUSALITY_VIOLATION')).toBe(true);
    const offendingIds = new Set(badPitDag.errors.map((e) => e.featureId));
    expect(offendingIds.has('f1_future_self')).toBe(true);
    expect(offendingIds.has('f2_ms_unit_leak')).toBe(true);
    expect(offendingIds.has('dm_emits_too_early')).toBe(true);
  });
});

describe('F2-4 · Invariantes PIT (validatePitInvariants) en Paridad con validation_harness/causal.py', () => {
  it('iguala exactamente a validation_harness.causal.validate_pit_invariants en todos los casos del fixture', () => {
    for (const [name, pitCase] of Object.entries(fixture.payload.pitCases)) {
      const report = validatePitInvariants(pitCase.records, {
        strictOhlcEnvelope: pitCase.strictOhlcEnvelope,
      });
      expect(report.valid, `PIT ${name} valid`).toBe(pitCase.expected.valid);
      expect(report.rowsChecked, `PIT ${name} rowsChecked`).toBe(pitCase.expected.rowsChecked);
      expect(report.violationCounts, `PIT ${name} violationCounts`).toEqual(
        pitCase.expected.violationCounts,
      );
      expect(
        report.violations.map((v) => ({ rowIndex: v.rowIndex, code: v.code })),
        `PIT ${name} violations`,
      ).toEqual(pitCase.expected.violations);
    }
  });

  it('rechaza timestamps en milisegundos UTC (prohibido mezclar ms con segundos UTC) con NON_UTC_SECONDS_TIMESTAMP', () => {
    const msRows: readonly PitBarRecord[] = [
      {
        time: 1_764_432_000_000,
        open: 100,
        high: 102,
        low: 99,
        close: 101,
        volume: 500,
        barClosed: true,
        effectiveAvailUtc: 1_764_432_000_000,
        emitUtc: 1_764_432_060_000,
      },
      {
        time: 1_764_432_000,
        open: 100,
        high: 102,
        low: 99,
        close: 101,
        volume: 500,
        barClosed: true,
        availableAtUtcSec: 1_764_432_000,
        decisionTsUtcSec: 1_764_432_060,
      },
    ];

    const rep = validatePitInvariants(msRows);
    expect(rep.valid).toBe(false);
    expect(rep.rowsChecked).toBe(2);
    expect(rep.violationCounts.NON_UTC_SECONDS_TIMESTAMP).toBe(2);
    expect(rep.violations.every((v) => v.rowIndex === 0)).toBe(true);
  });
});

describe('F2-4 · Redundancia Espectral N_eff y Proyección Higham-Dykstra en Paridad <= 1e-9 con validation_harness/dag.py', () => {
  it('iguala <= 1e-9 los casos PCG64(7) (T=59, T=120, T=300) de test_validation_harness.py', () => {
    for (const [name, effCase] of Object.entries(fixture.payload.effectiveRankCases)) {
      const actual = computeEigenvalueNeffRedundancy(effCase.matrixTbyF);
      assertRedundancyParity(actual, effCase.expected, name);
    }
  });

  it('iguala <= 1e-9 la proyección Higham (2002) + Dykstra y N_eff en matrices indefinidas 3x3, 4x4 y asimétrica no unitaria', () => {
    for (const [name, hCase] of Object.entries(fixture.payload.highamCases)) {
      const proj1 = projectPsdCorrelationMatrix(hCase.corrMatrix);
      const proj2 = projectPsdCorrelationMatrix(hCase.corrMatrix);

      expect(proj1.projected, `${name} projected`).toBe(hCase.expectedProjectedFlag);
      expect(proj1.converged, `${name} converged`).toBe(true);
      expect(proj1.iterations, `${name} iterations`).toBeGreaterThan(0);
      expect(proj1.iterations, `${name} deterministic iterations`).toBe(proj2.iterations);

      const n = hCase.expectedProjectedMatrix.length;
      for (let i = 0; i < n; i += 1) {
        expectClose(proj1.matrix[i]?.[i] ?? Number.NaN, 1.0, 1e-12);
        for (let j = 0; j < n; j += 1) {
          const actualVal = proj1.matrix[i]?.[j] ?? Number.NaN;
          const repeatVal = proj2.matrix[i]?.[j] ?? Number.NaN;
          const symVal = proj1.matrix[j]?.[i] ?? Number.NaN;
          const expectedVal = hCase.expectedProjectedMatrix[i]?.[j] ?? Number.NaN;
          expect(actualVal).toBe(repeatVal);
          expectClose(actualVal, symVal, 1e-12);
          expectClose(actualVal, expectedVal, TOL);
        }
      }

      const eigProj = jacobiSymmetricEigen(proj1.matrix);
      for (const lam of eigProj.eigenvalues) {
        expect(lam).toBeGreaterThanOrEqual(-1e-11);
      }

      const diag = computeRedundancyFromCorrelationMatrix(
        hCase.corrMatrix,
        hCase.sampleSizeT,
        hCase.shrinkageAlpha,
      );
      assertRedundancyParity(diag, hCase.expectedDiagnostics, name);
    }
  });

  it('aplica guardas de finitud, dimensiones y parámetros en projectPsdCorrelationMatrix sin fabricar respaldos', () => {
    const nonFinite = projectPsdCorrelationMatrix([
      [1, Number.NaN],
      [Number.NaN, 1],
    ]);
    expect(nonFinite.projected).toBe(false);
    expect(nonFinite.converged).toBe(false);
    expect(nonFinite.iterations).toBe(0);
    expect(Number.isNaN(nonFinite.matrix[0]?.[0] ?? 0)).toBe(true);

    const ragged = projectPsdCorrelationMatrix([[1, 0.2], [0.2]]);
    expect(ragged.projected).toBe(false);
    expect(ragged.converged).toBe(false);
    expect(Number.isNaN(ragged.matrix[0]?.[0] ?? 0)).toBe(true);

    const badTol = projectPsdCorrelationMatrix(
      [
        [1, 0.9, 0.9],
        [0.9, 1, -0.9],
        [0.9, -0.9, 1],
      ],
      { tol: -1e-6 },
    );
    expect(badTol.projected).toBe(false);
    expect(badTol.converged).toBe(false);
    expect(Number.isNaN(badTol.matrix[0]?.[0] ?? 0)).toBe(true);
  });
});

describe('F2-4 · Contrato Manski P0-3/P1-6 en Escala [0, 1] (prior: null), HardMax e Histéresis en 4 Planos', () => {
  it('expone prior: null, manskiBoundsScale: UNIT_0_1 y manskiWorstCaseBounds === manskiBounds01 sin shrinkage previo', () => {
    // 6 familias soportadas, 3 observadas (applicableCoverage = 0.5), HardMax en F1 impide doble conteo
    const vec = computeStructuredFamilyVector(
      [
        {
          featureId: 'f1_a',
          family: 'F1_PRICE_TREND',
          availability: 'OBSERVED',
          strength01: 0.4,
          direction: 1,
        },
        {
          featureId: 'f1_b',
          family: 'F1_PRICE_TREND',
          availability: 'OBSERVED',
          strength01: 0.8,
          direction: 1,
        },
        {
          featureId: 'f2_a',
          family: 'F2_VOLUME_PARTICIPATION',
          availability: 'OBSERVED',
          strength01: 0.6,
          direction: 1,
        },
        {
          featureId: 'f3_a',
          family: 'F3_STRUCTURE_COST_BASIS',
          availability: 'OBSERVED',
          strength01: 0.7,
          direction: 1,
        },
        {
          featureId: 'f4a_missing',
          family: 'F4A_REALIZED_VOLATILITY',
          availability: 'MISSING',
          strength01: Number.NaN,
          direction: 0,
        },
        {
          featureId: 'f5_stale',
          family: 'F5_MACRO_CATALYSTS',
          availability: 'STALE',
          strength01: Number.NaN,
          direction: 0,
        },
        {
          featureId: 'f7_missing',
          family: 'F7_MICROSTRUCTURE_LIQUIDITY',
          availability: 'MISSING',
          strength01: Number.NaN,
          direction: 0,
        },
      ],
      [
        'F1_PRICE_TREND',
        'F2_VOLUME_PARTICIPATION',
        'F3_STRUCTURE_COST_BASIS',
        'F4A_REALIZED_VOLATILITY',
        'F5_MACRO_CATALYSTS',
        'F7_MICROSTRUCTURE_LIQUIDITY',
      ],
    );

    expect(vec.prior).toBeNull();
    expect(vec.manskiBoundsScale).toBe('UNIT_0_1');
    expect(vec.familyResults.F1_PRICE_TREND.hardMaxStrength01).toBe(0.8);
    expectClose(vec.applicableCoverage, 0.5);
    expectClose(vec.meanAvailableStrength01, 0.7); // (0.8 + 0.6 + 0.7) / 3
    // Manski exacto en [0, 1]: [0.5 * 0.7, 0.5 * 0.7 + 0.5] = [0.35, 0.85] (nunca [0, 100])
    expectClose(vec.manskiWorstCaseBounds[0], 0.35);
    expectClose(vec.manskiWorstCaseBounds[1], 0.85);
    expect(vec.manskiWorstCaseBounds).toEqual(vec.manskiBounds01);
    expect(vec.manskiWorstCaseBounds[1]).toBeLessThanOrEqual(1);

    const dto = toStructuredConfluenceVectorDto(vec);
    expect(dto.prior).toBeNull();
    expect(dto.manskiBoundsScale).toBe('UNIT_0_1');
    expect(dto.manskiWorstCaseBounds).toEqual(dto.manskiBounds01);
    expect(JSON.stringify(dto)).not.toMatch(JSON_FORBIDDEN_TOKEN);

    // Caso degenerado: 0 cobertura aplicable -> ABSTAIN con cotas de máxima ignorancia [0, 1]
    const abstain = computeStructuredFamilyVector([], []);
    expect(abstain.status).toBe('ABSTAIN');
    expect(abstain.prior).toBeNull();
    expect(abstain.manskiBoundsScale).toBe('UNIT_0_1');
    expect(abstain.manskiWorstCaseBounds).toEqual([0, 1]);
  });

  it('conserva los 4 planos visuales, aplica abstención selectiva ante ATR/spot inválido e histéresis determinista', () => {
    const abstainRes = mergeVisualConfluenceZones([], { atr14: 0, spot: 100 });
    expect(abstainRes.status).toBe('ABSTAIN');
    expect(abstainRes.reasonCodes).toEqual(['INVALID_ATR_OR_SPOT']);

    const zones = [
      {
        zoneId: 'z_t1',
        plane: 'TACTICAL_STRUCTURE' as const,
        tier: 'TACTICAL' as const,
        family: 'F3_STRUCTURE_COST_BASIS' as const,
        priceLow: 99.8,
        priceHigh: 100.2,
        strength01: 0.75,
      },
      {
        zoneId: 'z_t2',
        plane: 'DERIVATIVES_WALL' as const,
        tier: 'TACTICAL' as const,
        family: 'F4B_DERIVATIVES_POSITIONING' as const,
        priceLow: 103.8,
        priceHigh: 104.2,
        strength01: 0.78,
      },
      {
        zoneId: 'z_t3',
        plane: 'SESSION_EXTREME' as const,
        tier: 'TACTICAL' as const,
        family: 'F2_VOLUME_PARTICIPATION' as const,
        priceLow: 96.0,
        priceHigh: 96.4,
        strength01: 0.85,
      },
      {
        zoneId: 'z_m1',
        plane: 'MACRO_ANCHOR' as const,
        tier: 'MACRO' as const,
        family: 'F3_STRUCTURE_COST_BASIS' as const,
        priceLow: 92.0,
        priceHigh: 92.5,
        strength01: 0.9,
      },
    ];

    // Con presupuesto maxTacticalZones=2 y z_t1 sticky (+0.08 -> 0.83 > 0.78), z_t1 vence a z_t2 (+0.03 superior)
    const stickyWin = mergeVisualConfluenceZones(zones, {
      atr14: 2,
      spot: 100,
      maxTacticalZones: 2,
      maxMacroZones: 1,
      hysteresisBonus: 0.08,
      prevSelectedZoneIds: ['z_t1'],
    });
    expect(stickyWin.status).toBe('VALID');
    expect(stickyWin.tacticalZones.map((z) => z.zoneId)).toEqual(['z_t3', 'z_t1']);
    expect(stickyWin.tacticalZones[1]?.isStickyFromPrevFrame).toBe(true);

    // Al subir z_t2 a 0.90 (+0.15 sobre z_t1), z_t1 cede de forma determinista
    const zonesChallenged = zones.map((z) =>
      z.zoneId === 'z_t2' ? { ...z, strength01: 0.9 } : z,
    );
    const stickyYield = mergeVisualConfluenceZones(zonesChallenged, {
      atr14: 2,
      spot: 100,
      maxTacticalZones: 2,
      maxMacroZones: 1,
      hysteresisBonus: 0.08,
      prevSelectedZoneIds: ['z_t1'],
    });
    expect(stickyYield.tacticalZones.map((z) => z.zoneId)).toEqual(['z_t2', 'z_t3']);
    const full4Plane = mergeVisualConfluenceZones(zones, { atr14: 2, spot: 100 });
    expect(new Set(full4Plane.allSelectedZones.flatMap((z) => z.planes))).toEqual(
      new Set(VISUAL_PLANES),
    );
  });
});

describe('F2-4 · Regeneración Determinista Byte-a-Byte del Fixture de Paridad validation_harness', () => {
  it('regenera fixtures/dr7_validation_harness_parity_reference.json idéntico byte-a-byte con allow_nan=False', () => {
    const scriptSource = readFileSync(GENERATOR_PATH, 'utf8');
    expect(scriptSource).toContain('allow_nan=False');
    expect(scriptSource).not.toMatch(/src\/core|src\/server/);

    const beforeBytes = readFileSync(FIXTURE_PATH);
    const beforeHash = createHash('sha256').update(beforeBytes).digest('hex');

    execFileSync('python', [GENERATOR_PATH], { cwd: REPO_ROOT, stdio: 'pipe' });

    const afterBytes = readFileSync(FIXTURE_PATH);
    const afterHash = createHash('sha256').update(afterBytes).digest('hex');
    expect(afterHash).toBe(beforeHash);

    const rawText = afterBytes.toString('utf8');
    expect(rawText).not.toMatch(JSON_FORBIDDEN_TOKEN);
    const parsed = JSON.parse(rawText) as ValidationHarnessParityFixture;
    expect(parsed.schemaVersion).toBe('dr7-validation-harness-parity-reference-v1');
    expect(parsed.tolerance).toBe(1e-9);
    expect(parsed.payloadSha256).toBe(fixture.payloadSha256);
  });
});
