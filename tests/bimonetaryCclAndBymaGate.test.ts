/**
 * Suite dedicada Pieza F2-2 — Econometría Bimonetaria LOO (CCL/Basis)
 * y Compuerta de Iliquidez BYMA_LITE (GV-06 y GV-07).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  capNormalizedWeights,
  computeAbdiRanaldoSpread,
  computeAmihudUsdPer1M,
  computeBimonetaryLogVariance,
  computeCorwinSchultzSpread,
  computeEdgeSpread,
  computeFhtSpreadBps,
  computeTimeScaledVolatility,
  computeYangZhangVolatility,
  decomposeBimonetarySimpleReturn,
  decomposeProjectedArsZone,
  evaluateBymaLiteIlliquidityGate,
  evaluateLooCclBenchmark,
  invNormCdf,
  toBimonetaryZoneDecompositionDto,
  toBymaLiteIlliquidityDto,
  toCclBenchmarkDto,
  toDtoNullable,
  type BymaLiteBarInput,
  type CclBasketPairInput,
  type OhlcBar,
} from '../src/core/econometrics/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'fixtures', 'bimonetary_illiquidity_reference.json');
const GENERATOR_PATH = resolve(REPO_ROOT, 'tools', 'gen_bimonetary_illiquidity_fixture.py');
const TOLERANCE = 1e-9;
const BPS_TOLERANCE = 1e-6;
const INV_CDF_TOLERANCE = 1e-12;
const JSON_FORBIDDEN_TOKEN = /(?<=[:,[])\s*(?:NaN|-?Infinity|undefined)(?=\s*[,\]}])/;

interface FixtureCclExpected {
  readonly status: 'VALID' | 'DEGRADED' | 'INVALID';
  readonly basketSizeEligible: number;
  readonly basketSizeValid: number;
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
  readonly cappedWeights?: readonly number[];
}

interface FixtureYangZhangExpected {
  readonly observationCount: number;
  readonly kWeight: number;
  readonly sigmaOvernightSq: number;
  readonly sigmaOpenCloseSq: number;
  readonly sigmaRogersSatchellSq: number;
  readonly yangZhangDaily: number;
  readonly yangZhangAnnual: number;
}

interface FixtureTimeScaledExpected {
  readonly observationCount: number;
  readonly totalElapsedSessions: number;
  readonly meanReturnPerDay: number;
  readonly sigmaTimeScaledDaily: number;
  readonly sigmaTimeScaledAnnual: number;
  readonly biasedNaiveDeletionDaily: number;
}

interface BimonetaryIlliquidityFixture {
  readonly meta: {
    readonly schemaVersion: number;
    readonly piece: string;
    readonly oracle: string;
    readonly tolerance: number;
    readonly goldenVectors: readonly string[];
    readonly bodySha256: string;
  };
  readonly gv06: {
    readonly asOfUtcMs: number;
    readonly basket: readonly CclBasketPairInput[];
    readonly looGgal: FixtureCclExpected;
    readonly globalFull: FixtureCclExpected;
    readonly looBbar: FixtureCclExpected;
    readonly globalCappedMax030: FixtureCclExpected;
    readonly degraded3ValidLooGgal: {
      readonly pairs: readonly CclBasketPairInput[];
      readonly expected: FixtureCclExpected;
    };
    readonly invalid2ValidLooGgal: {
      readonly pairs: readonly CclBasketPairInput[];
      readonly expected: FixtureCclExpected;
    };
    readonly bimonetaryReturnShock: {
      readonly input: { readonly rUsd: number; readonly rCcl: number; readonly rBasis: number };
      readonly expected: {
        readonly exactReturn: number;
        readonly linearApproximation: number;
        readonly crossTermsError: number;
        readonly crossTermsErrorBps: number;
      };
    };
    readonly bimonetaryLogVariance: {
      readonly baseCase: {
        readonly input: {
          readonly sigmaUsd: number;
          readonly sigmaCcl: number;
          readonly sigmaBasis: number;
          readonly rhoUsdCcl: number;
          readonly rhoUsdBasis: number;
          readonly rhoCclBasis: number;
        };
        readonly expected: {
          readonly exactVariance: number;
          readonly naiveVariance: number;
          readonly exactSigma: number;
          readonly naiveSigma: number;
          readonly covUsdCcl: number;
          readonly varianceOverestimationPct: number;
          readonly sigmaOverestimationPct: number;
        };
      };
      readonly threeCorrCase: {
        readonly input: {
          readonly sigmaUsd: number;
          readonly sigmaCcl: number;
          readonly sigmaBasis: number;
          readonly rhoUsdCcl: number;
          readonly rhoUsdBasis: number;
          readonly rhoCclBasis: number;
        };
        readonly expected: {
          readonly exactVariance: number;
          readonly naiveVariance: number;
          readonly exactSigma: number;
          readonly naiveSigma: number;
          readonly varianceOverestimationPct: number;
          readonly sigmaOverestimationPct: number;
        };
      };
    };
    readonly zoneProjectionExample: {
      readonly input: {
        readonly zoneUsdAtCreation: number;
        readonly zoneUsdCurrent: number;
        readonly cclAtCreation: number;
        readonly cclCurrent: number;
        readonly basisAtCreation: number;
        readonly basisCurrent: number;
        readonly conversionRatio: number;
      };
      readonly expected: {
        readonly projectedZoneArsAtCreation: number;
        readonly projectedZoneArsCurrent: number;
        readonly deltaArsTotalPct: number;
        readonly deltaFromUsdPct: number;
        readonly deltaFromCclPct: number;
        readonly deltaFromBasisPct: number;
        readonly interactionResidualPct: number;
      };
    };
  };
  readonly gv07: {
    readonly bars: readonly BymaLiteBarInput[];
    readonly expected: {
      readonly yangZhang: FixtureYangZhangExpected;
      readonly amihudUsdPer1M: number;
      readonly abdiRanaldoSpread: number;
      readonly corwinSchultzSpread: number;
      readonly edgeSpread: number;
      readonly timeScaledVolatility: FixtureTimeScaledExpected;
    };
    readonly corwinSchultzOvernightGap: {
      readonly bars: readonly OhlcBar[];
      readonly expectedSpread: number;
    };
    readonly fhtVectors: {
      readonly sigma002: readonly { readonly sigmaNonZero: number; readonly z: number; readonly fhtSpreadBps: number }[];
      readonly sigma0025: readonly { readonly sigmaNonZero: number; readonly z: number; readonly fhtSpreadBps: number }[];
    };
    readonly invNormCdfReference: readonly { readonly p: number; readonly invNormCdf: number }[];
    readonly timeScaledSparse40Pct: {
      readonly bars: readonly BymaLiteBarInput[];
      readonly expected: FixtureTimeScaledExpected;
    };
    readonly gateScenarios60Sessions: {
      readonly enabled: {
        readonly bars: readonly BymaLiteBarInput[];
        readonly expectedGateStatus: 'ENABLED';
        readonly expectedYangZhangEligible: boolean;
        readonly expectedYangZhang: FixtureYangZhangExpected;
        readonly expectedTimeScaled: FixtureTimeScaledExpected;
        readonly expectedEdgeSpread: number;
        readonly expectedAbdiRanaldoSpread: number;
        readonly expectedCorwinSchultzSpread: number;
        readonly expectedAmihudUsdPer1M: number;
      };
      readonly degraded75Pct: {
        readonly bars: readonly BymaLiteBarInput[];
        readonly expectedGateStatus: 'DEGRADED';
        readonly expectedYangZhangEligible: boolean;
        readonly expectedTradedDaysCount: number;
        readonly expectedTradedDaysFraction: number;
        readonly expectedTimeScaled: FixtureTimeScaledExpected;
      };
      readonly abstainIlliquid: {
        readonly bars: readonly BymaLiteBarInput[];
        readonly expectedGateStatus: 'ABSTAIN';
        readonly expectedYangZhangEligible: boolean;
        readonly expectedTradedDaysCount: number;
        readonly expectedTradedDaysFraction: number;
      };
    };
  };
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as BimonetaryIlliquidityFixture;

function expectClose(actual: number, expected: number, tol = TOLERANCE): void {
  expect(Number.isFinite(actual)).toBe(true);
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tol);
}

function assertCclMatches(
  actual: ReturnType<typeof evaluateLooCclBenchmark>,
  exp: FixtureCclExpected,
): void {
  expect(actual.status).toBe(exp.status);
  expect(actual.basketSizeEligible).toBe(exp.basketSizeEligible);
  expect(actual.basketSizeValid).toBe(exp.basketSizeValid);
  expect(actual.outlierSymbolsExcluded).toEqual(exp.outlierSymbolsExcluded);
  expect(actual.targetIsOutlier).toBe(exp.targetIsOutlier);

  if (exp.weightedMedianCclMid === null) {
    expect(Number.isNaN(actual.weightedMedianCclMid)).toBe(true);
    expect(Number.isNaN(actual.cclExecutableBuyUsd)).toBe(true);
    expect(Number.isNaN(actual.cclExecutableSellUsd)).toBe(true);
    expect(Number.isNaN(actual.madArs)).toBe(true);
    expect(Number.isNaN(actual.robustSigmaArs)).toBe(true);
    const dto = toCclBenchmarkDto(actual);
    expect(dto.weightedMedianCclMid).toBeNull();
    expect(dto.cclExecutableBuyUsd).toBeNull();
    expect(dto.cclExecutableSellUsd).toBeNull();
    expect(dto.madArs).toBeNull();
    expect(dto.robustSigmaArs).toBeNull();
  } else {
    expectClose(actual.weightedMedianCclMid, exp.weightedMedianCclMid);
    if (exp.cclExecutableBuyUsd !== null) {
      expectClose(actual.cclExecutableBuyUsd, exp.cclExecutableBuyUsd);
    }
    if (exp.cclExecutableSellUsd !== null) {
      expectClose(actual.cclExecutableSellUsd, exp.cclExecutableSellUsd);
    }
    expect(actual.cclExecutableSellUsd).toBeLessThanOrEqual(actual.weightedMedianCclMid);
    expect(actual.weightedMedianCclMid).toBeLessThanOrEqual(actual.cclExecutableBuyUsd);
    if (exp.madArs !== null) {
      expectClose(actual.madArs, exp.madArs);
    }
    if (exp.robustSigmaArs !== null) {
      expectClose(actual.robustSigmaArs, exp.robustSigmaArs);
    }
    if (exp.maxPairSyncLagMs !== null) {
      expectClose(actual.maxPairSyncLagMs, exp.maxPairSyncLagMs);
    }
  }

  if (exp.targetImpliedCcl === null) {
    expect(Number.isNaN(actual.targetImpliedCcl)).toBe(true);
    expect(Number.isNaN(actual.targetLogBasisBps)).toBe(true);
  } else {
    expectClose(actual.targetImpliedCcl, exp.targetImpliedCcl);
    if (exp.targetLogBasisBps !== null) {
      expectClose(actual.targetLogBasisBps, exp.targetLogBasisBps, BPS_TOLERANCE);
    }
  }
}

describe('F2-2 · GV-06 — Econometría Bimonetaria LOO (CCL/Basis) y Descomposición de Zonas', () => {
  it('verifica GV-06 exacto para GGAL LOO, Global Full y BBAR outlier contra el oráculo Python', () => {
    const { asOfUtcMs, basket, looGgal, globalFull, looBbar } = fixture.gv06;

    // 1) GGAL LOO
    const ggalRes = evaluateLooCclBenchmark(basket, { asOfUtcMs, targetSymbol: 'GGAL' });
    assertCclMatches(ggalRes, looGgal);
    expectClose(ggalRes.weightedMedianCclMid, 1205.0);
    expectClose(ggalRes.targetLogBasisBps, 41.407927, 1e-4);
    expectClose(ggalRes.madArs, 15.0);
    expectClose(ggalRes.robustSigmaArs, 22.239);
    expect(ggalRes.targetSymbolExcluded).toBe('GGAL');

    // 2) Canasta completa (Global)
    const fullRes = evaluateLooCclBenchmark(basket, { asOfUtcMs, targetSymbol: null });
    assertCclMatches(fullRes, globalFull);
    expectClose(fullRes.madArs, 10.0);
    expectClose(fullRes.robustSigmaArs, 14.826);
    expect(fullRes.targetSymbolExcluded).toBeNull();

    // 3) BBAR LOO (outlier -862.60 bps)
    const bbarRes = evaluateLooCclBenchmark(basket, { asOfUtcMs, targetSymbol: 'BBAR' });
    assertCclMatches(bbarRes, looBbar);
    expectClose(bbarRes.weightedMedianCclMid, 1210.0);
    expectClose(bbarRes.targetLogBasisBps, -862.603443, 1e-4);
    expect(bbarRes.targetIsOutlier).toBe(true);
    expect(bbarRes.reasonCodes).toContain('TARGET_OUTLIER_DETECTED');
  });

  it('garantiza invarianza a permutaciones, tope iterativo de concentración y cobertura mínima (3 DEGRADED / <3 INVALID)', () => {
    const { asOfUtcMs, basket, looGgal, globalCappedMax030, degraded3ValidLooGgal, invalid2ValidLooGgal } =
      fixture.gv06;

    // Permutaciones del orden de entrada -> invarianza exacta
    const reversed = [...basket].reverse();
    const rotated = [...basket.slice(3), ...basket.slice(0, 3)];
    const shuffled = [basket[4], basket[1], basket[5], basket[0], basket[3], basket[2]].filter(
      (p): p is CclBasketPairInput => p !== undefined,
    );
    const snapshotBefore = JSON.stringify(reversed);

    for (const perm of [reversed, rotated, shuffled]) {
      const res = evaluateLooCclBenchmark(perm, { asOfUtcMs, targetSymbol: 'GGAL' });
      assertCclMatches(res, looGgal);
    }
    expect(JSON.stringify(reversed)).toBe(snapshotBefore);

    // Tope de concentración iterativo maxWeightShare = 0.30
    const cappedRes = evaluateLooCclBenchmark(basket, {
      asOfUtcMs,
      targetSymbol: null,
      maxWeightShare: 0.3,
    });
    assertCclMatches(cappedRes, globalCappedMax030);
    expect(cappedRes.reasonCodes).toContain('CONCENTRATION_CAP_APPLIED');

    const cappedWeights = capNormalizedWeights(
      [...basket].sort((a, b) => a.symbol.localeCompare(b.symbol)).map((p) => p.weight),
      0.3,
    );
    expect(cappedWeights).not.toBeNull();
    if (cappedWeights !== null && globalCappedMax030.cappedWeights !== undefined) {
      const sumW = cappedWeights.weights.reduce((acc, w) => acc + w, 0);
      expectClose(sumW, 1.0);
      for (let i = 0; i < cappedWeights.weights.length; i += 1) {
        const w = cappedWeights.weights[i] ?? Number.NaN;
        const expW = globalCappedMax030.cappedWeights[i] ?? Number.NaN;
        expect(w).toBeLessThanOrEqual(0.3 + 1e-12);
        expectClose(w, expW);
      }
    }

    // Tope infactible (3 pares con cap 0.25 -> 3 * 0.25 < 1) -> INVALID
    const infeasibleCap = evaluateLooCclBenchmark(degraded3ValidLooGgal.pairs, {
      asOfUtcMs,
      targetSymbol: 'GGAL',
      maxWeightShare: 0.25,
    });
    expect(infeasibleCap.status).toBe('INVALID');
    expect(infeasibleCap.reasonCodes).toContain('INVALID_WEIGHT_CAP');
    expect(Number.isNaN(infeasibleCap.weightedMedianCclMid)).toBe(true);

    // 3 pares válidos excluyendo target -> DEGRADED con INSUFFICIENT_CCL_BASKET_COVERAGE
    const degradedRes = evaluateLooCclBenchmark(degraded3ValidLooGgal.pairs, {
      asOfUtcMs,
      targetSymbol: 'GGAL',
    });
    assertCclMatches(degradedRes, degraded3ValidLooGgal.expected);
    expect(degradedRes.reasonCodes).toContain('INSUFFICIENT_CCL_BASKET_COVERAGE');

    // < 3 pares válidos excluyendo target -> INVALID y null en DTO
    const invalidRes = evaluateLooCclBenchmark(invalid2ValidLooGgal.pairs, {
      asOfUtcMs,
      targetSymbol: 'GGAL',
    });
    assertCclMatches(invalidRes, invalid2ValidLooGgal.expected);
    expect(invalidRes.reasonCodes).toContain('INSUFFICIENT_CCL_BASKET_COVERAGE');

    // Higiene de filtros: excluye !feedHealthy, isExCorporateAction, syncLag > 15s y spread > 150 bps
    const p1 = basket[1];
    const p2 = basket[2];
    const p4 = basket[4];
    const p5 = basket[5];
    if (p1 === undefined || p2 === undefined || p4 === undefined || p5 === undefined) {
      throw new Error('Missing basket entries');
    }
    const contaminatedBasket: CclBasketPairInput[] = [
      ...basket.slice(0, 4), // GGAL (target) + YPFD + PAMP + BMA (3 válidos)
      { ...p4, feedHealthy: false },
      { ...p5, isExCorporateAction: true },
      { ...p1, symbol: 'CEPU', syncLagMs: 15_001 },
      {
        ...p2,
        symbol: 'EDN',
        priceArsBid: p2.priceArsMid * 0.99,
        priceArsAsk: p2.priceArsMid * 1.01, // 200 bps ARS solo -> > 150 bps
      },
    ];
    const filteredRes = evaluateLooCclBenchmark(contaminatedBasket, {
      asOfUtcMs,
      targetSymbol: 'GGAL',
    });
    expect(filteredRes.basketSizeEligible).toBe(7);
    expect(filteredRes.basketSizeValid).toBe(3);
    expect(filteredRes.status).toBe('DEGRADED');
  });

  it('verifica descomposición exacta de shock de retornos, varianza logarítmica y zonas ARS + 3 reglas de retención', () => {
    const { bimonetaryReturnShock, bimonetaryLogVariance, zoneProjectionExample } = fixture.gv06;

    // Shock bimonetario: rUsd=-0.10, rCcl=+0.15, rBasis=-0.02 -> error lineal -157.00 bps
    const ret = decomposeBimonetarySimpleReturn(
      bimonetaryReturnShock.input.rUsd,
      bimonetaryReturnShock.input.rCcl,
      bimonetaryReturnShock.input.rBasis,
    );
    expectClose(ret.exactReturn, bimonetaryReturnShock.expected.exactReturn);
    expectClose(ret.linearApproximation, bimonetaryReturnShock.expected.linearApproximation);
    expectClose(ret.crossTermsError, bimonetaryReturnShock.expected.crossTermsError);
    expectClose(ret.crossTermsErrorBps, -157.0);
    expect(Number.isNaN(decomposeBimonetarySimpleReturn(Number.NaN, 0.1, 0).exactReturn)).toBe(true);

    // Varianza logarítmica bimonetaria (caso base y caso 3 correlaciones)
    const lvBase = computeBimonetaryLogVariance(
      bimonetaryLogVariance.baseCase.input.sigmaUsd,
      bimonetaryLogVariance.baseCase.input.sigmaCcl,
      bimonetaryLogVariance.baseCase.input.sigmaBasis,
      bimonetaryLogVariance.baseCase.input.rhoUsdCcl,
      bimonetaryLogVariance.baseCase.input.rhoUsdBasis,
      bimonetaryLogVariance.baseCase.input.rhoCclBasis,
    );
    expectClose(lvBase.exactVariance, bimonetaryLogVariance.baseCase.expected.exactVariance);
    expectClose(lvBase.naiveVariance, bimonetaryLogVariance.baseCase.expected.naiveVariance);
    expectClose(lvBase.exactSigma, bimonetaryLogVariance.baseCase.expected.exactSigma);
    expectClose(lvBase.naiveSigma, bimonetaryLogVariance.baseCase.expected.naiveSigma);
    expectClose(
      lvBase.varianceOverestimationPct,
      bimonetaryLogVariance.baseCase.expected.varianceOverestimationPct,
    );
    expectClose(
      lvBase.sigmaOverestimationPct,
      bimonetaryLogVariance.baseCase.expected.sigmaOverestimationPct,
    );

    const lv3 = computeBimonetaryLogVariance(
      bimonetaryLogVariance.threeCorrCase.input.sigmaUsd,
      bimonetaryLogVariance.threeCorrCase.input.sigmaCcl,
      bimonetaryLogVariance.threeCorrCase.input.sigmaBasis,
      bimonetaryLogVariance.threeCorrCase.input.rhoUsdCcl,
      bimonetaryLogVariance.threeCorrCase.input.rhoUsdBasis,
      bimonetaryLogVariance.threeCorrCase.input.rhoCclBasis,
    );
    expectClose(lv3.exactVariance, bimonetaryLogVariance.threeCorrCase.expected.exactVariance);
    expectClose(lv3.exactSigma, bimonetaryLogVariance.threeCorrCase.expected.exactSigma);

    // Matriz de correlación no semidefinida positiva -> NaN
    expect(
      Number.isNaN(computeBimonetaryLogVariance(0.03, 0.02, 0.01, 0.9, 0.9, -0.9).exactVariance),
    ).toBe(true);

    // Proyección de zona ARS + identidad exacta de contribuciones + 3 reglas de retención
    const zBase = decomposeProjectedArsZone({
      ...zoneProjectionExample.input,
      hasLiquidArsOptionsMarket: false,
      logBasisLag1Autocorr: 0.25,
      hasAdr: true,
    });
    expectClose(zBase.projectedZoneArsAtCreation, zoneProjectionExample.expected.projectedZoneArsAtCreation);
    expectClose(zBase.projectedZoneArsCurrent, zoneProjectionExample.expected.projectedZoneArsCurrent);
    expectClose(zBase.deltaArsTotalPct, zoneProjectionExample.expected.deltaArsTotalPct);
    expectClose(zBase.deltaFromUsdPct, zoneProjectionExample.expected.deltaFromUsdPct);
    expectClose(zBase.deltaFromCclPct, zoneProjectionExample.expected.deltaFromCclPct);
    expectClose(zBase.deltaFromBasisPct, zoneProjectionExample.expected.deltaFromBasisPct);
    expectClose(zBase.interactionResidualPct, zoneProjectionExample.expected.interactionResidualPct);
    expectClose(
      zBase.deltaFromUsdPct +
        zBase.deltaFromCclPct +
        zBase.deltaFromBasisPct +
        zBase.interactionResidualPct,
      zBase.deltaArsTotalPct,
    );
    expect(zBase.retainIndependentArsZone).toBe(false);
    expect(zBase.retentionReasons).toEqual([]);

    // Regla 1: mercado líquido de opciones en ARS (GGAL)
    const zOptions = decomposeProjectedArsZone({
      ...zoneProjectionExample.input,
      hasLiquidArsOptionsMarket: true,
    });
    expect(zOptions.retainIndependentArsZone).toBe(true);
    expect(zOptions.retentionReasons).toEqual(['LIQUID_ARS_OPTIONS_MARKET']);

    // Regla 2: persistencia de log-basis (rho1 > 0.50 o semivida > 2 sesiones)
    const zPersistRho = decomposeProjectedArsZone({
      ...zoneProjectionExample.input,
      logBasisLag1Autocorr: 0.65,
    });
    expect(zPersistRho.retainIndependentArsZone).toBe(true);
    expect(zPersistRho.retentionReasons).toEqual(['PERSISTENT_LOG_BASIS']);

    const zPersistHalfLife = decomposeProjectedArsZone({
      ...zoneProjectionExample.input,
      logBasisLag1Autocorr: 0.45,
      logBasisHalfLifeSessions: 2.5,
    });
    expect(zPersistHalfLife.retainIndependentArsZone).toBe(true);
    expect(zPersistHalfLife.retentionReasons).toEqual(['PERSISTENT_LOG_BASIS']);

    // Regla 3: emisor sin ADR
    const zNoAdr = decomposeProjectedArsZone({
      ...zoneProjectionExample.input,
      hasAdr: false,
    });
    expect(zNoAdr.retainIndependentArsZone).toBe(true);
    expect(zNoAdr.retentionReasons).toEqual(['NO_ADR_ISSUER']);

    // DTO limpio sin tokens NaN
    const invalidZone = decomposeProjectedArsZone({
      ...zoneProjectionExample.input,
      cclCurrent: 0,
    });
    expect(Number.isNaN(invalidZone.deltaArsTotalPct)).toBe(true);
    const invalidZoneDto = toBimonetaryZoneDecompositionDto(invalidZone);
    expect(invalidZoneDto.deltaArsTotalPct).toBeNull();
    expect(JSON.stringify(invalidZoneDto)).not.toMatch(JSON_FORBIDDEN_TOKEN);
  });
});

describe('F2-2 · GV-07 — Yang-Zhang, Amihud, AR, CS, EDGE, FHT, sigmaTimeScaled y Compuerta BYMA_LITE', () => {
  it('verifica GV-07 exacto (<= 1e-9) para Yang-Zhang, Amihud, Abdi-Ranaldo, Corwin-Schultz y EDGE', () => {
    const { bars, expected, corwinSchultzOvernightGap } = fixture.gv07;

    const yz = computeYangZhangVolatility(bars);
    expect(yz.observationCount).toBe(expected.yangZhang.observationCount);
    expectClose(yz.kWeight, expected.yangZhang.kWeight);
    expectClose(yz.kWeight, 0.119718309859);
    expectClose(yz.sigmaOvernightSq, expected.yangZhang.sigmaOvernightSq);
    expectClose(yz.sigmaOpenCloseSq, expected.yangZhang.sigmaOpenCloseSq);
    expectClose(yz.sigmaRogersSatchellSq, expected.yangZhang.sigmaRogersSatchellSq);
    expectClose(yz.yangZhangDaily, expected.yangZhang.yangZhangDaily);
    expectClose(yz.yangZhangDaily, 0.035484722995);
    expectClose(yz.yangZhangAnnual, expected.yangZhang.yangZhangAnnual);
    expectClose(yz.yangZhangAnnual, 0.563302514319);

    const amihud = computeAmihudUsdPer1M(bars);
    expectClose(amihud, expected.amihudUsdPer1M);
    expectClose(amihud, 0.397873691739);

    const ar = computeAbdiRanaldoSpread(bars);
    expectClose(ar, expected.abdiRanaldoSpread);
    expectClose(ar, 0.000592110158);

    const cs = computeCorwinSchultzSpread(bars);
    expectClose(cs, expected.corwinSchultzSpread);
    expectClose(cs, 0.015417043978);

    // Ajuste overnight explícito en Corwin-Schultz
    const csGap = computeCorwinSchultzSpread(corwinSchultzOvernightGap.bars);
    expectClose(csGap, corwinSchultzOvernightGap.expectedSpread);

    const edge = computeEdgeSpread(bars);
    expectClose(edge, expected.edgeSpread);

    // Barras inválidas (H < max(O,C), L > min(O,C), N < 2) -> NaN
    const badHigh: OhlcBar[] = [
      { open: 100, high: 101, low: 99, close: 102 }, // H < C
      { open: 102, high: 105, low: 100, close: 103 },
      { open: 103, high: 106, low: 101, close: 104 },
    ];
    const badLow: OhlcBar[] = [
      { open: 100, high: 103, low: 101, close: 102 }, // L > O
      { open: 102, high: 105, low: 100, close: 103 },
      { open: 103, high: 106, low: 101, close: 104 },
    ];
    const tooShort: OhlcBar[] = [
      { open: 100, high: 103, low: 99, close: 101 },
      { open: 102, high: 105, low: 100, close: 103 },
    ];
    for (const invalid of [badHigh, badLow, tooShort]) {
      expect(Number.isNaN(computeYangZhangVolatility(invalid).yangZhangDaily)).toBe(true);
      expect(Number.isNaN(computeEdgeSpread(invalid))).toBe(true);
    }
    expect(Number.isNaN(computeAbdiRanaldoSpread(badHigh))).toBe(true);
    expect(Number.isNaN(computeCorwinSchultzSpread(badLow))).toBe(true);
  });

  it('verifica precisión <= 1e-12 de invNormCdf y paridad <= 1e-9 de FHT (sigma_nz = 0.02 y 0.025)', () => {
    for (const item of fixture.gv07.invNormCdfReference) {
      expectClose(invNormCdf(item.p), item.invNormCdf, INV_CDF_TOLERANCE);
    }
    expect(Number.isNaN(invNormCdf(0))).toBe(true);
    expect(Number.isNaN(invNormCdf(1))).toBe(true);
    expect(Number.isNaN(invNormCdf(-0.1))).toBe(true);

    for (const vec of fixture.gv07.fhtVectors.sigma002) {
      expectClose(computeFhtSpreadBps(vec.sigmaNonZero, vec.z), vec.fhtSpreadBps);
    }
    for (const vec of fixture.gv07.fhtVectors.sigma0025) {
      expectClose(computeFhtSpreadBps(vec.sigmaNonZero, vec.z), vec.fhtSpreadBps);
    }
    expect(Number.isNaN(computeFhtSpreadBps(0.02, 1.0))).toBe(true);
    expect(Number.isNaN(computeFhtSpreadBps(-0.02, 0.2))).toBe(true);
  });

  it('verifica sigmaTimeScaled con 40% de días v=0 eliminando el sesgo frente al borrado ingenuo', () => {
    const { bars, expected } = fixture.gv07.timeScaledSparse40Pct;
    const actual = computeTimeScaledVolatility(bars);

    expect(actual.observationCount).toBe(expected.observationCount);
    expect(actual.totalElapsedSessions).toBe(expected.totalElapsedSessions);
    expectClose(actual.meanReturnPerDay, expected.meanReturnPerDay);
    expectClose(actual.sigmaTimeScaledDaily, expected.sigmaTimeScaledDaily);
    expectClose(actual.sigmaTimeScaledAnnual, expected.sigmaTimeScaledAnnual);

    // El borrado ingenuo sin dividir por dt_k sobrestima fuertemente la volatilidad diaria
    expect(expected.biasedNaiveDeletionDaily).toBeGreaterThan(actual.sigmaTimeScaledDaily * 1.25);

    // Menos de 2 retornos (M < 2) -> NaN
    expect(Number.isNaN(computeTimeScaledVolatility(bars.slice(0, 2)).sigmaTimeScaledDaily)).toBe(
      true,
    );
  });

  it('verifica la Compuerta BYMA_LITE en los 3 estados (ENABLED, DEGRADED, ABSTAIN), fronteras de criterios y NO_INTRADAY_HISTORY', () => {
    const { enabled, degraded75Pct, abstainIlliquid } = fixture.gv07.gateScenarios60Sessions;

    // 1) ENABLED: habilita YZ, EDGE, AR, CS y sigmaTimeScaled
    const resEnabled = evaluateBymaLiteIlliquidityGate(enabled.bars);
    expect(resEnabled.gateStatus).toBe('ENABLED');
    expect(resEnabled.yangZhangEligible).toBe(true);
    expect(resEnabled.windowSessions).toBe(60);
    expect(resEnabled.tradedDaysCount).toBe(60);
    expectClose(resEnabled.tradedDaysFraction, 1.0);
    expect(resEnabled.missingCalendarBarsCount).toBe(0);
    expect(resEnabled.historicalVolumeProfileStatus).toBe('NO_INTRADAY_HISTORY');
    expect(resEnabled.historicalVolumeProfile).toBeNull();
    expect(resEnabled.reasonCodes).toEqual(['OK']);
    expectClose(resEnabled.yangZhangDaily, enabled.expectedYangZhang.yangZhangDaily);
    expectClose(resEnabled.yangZhangAnnual, enabled.expectedYangZhang.yangZhangAnnual);
    expectClose(resEnabled.sigmaTimeScaledDaily, enabled.expectedTimeScaled.sigmaTimeScaledDaily);
    expectClose(resEnabled.sigmaTimeScaledAnnual, enabled.expectedTimeScaled.sigmaTimeScaledAnnual);
    expectClose(resEnabled.edgeSpread, enabled.expectedEdgeSpread);
    expectClose(resEnabled.abdiRanaldoSpread, enabled.expectedAbdiRanaldoSpread);
    expectClose(resEnabled.corwinSchultzSpread, enabled.expectedCorwinSchultzSpread);
    expectClose(resEnabled.amihudUsdPer1M, enabled.expectedAmihudUsdPer1M);

    // 2) DEGRADED (75% días negociados): bloquea YZ/EDGE/AR/CS -> NaN/null, mantiene sigmaTimeScaled
    const resDegraded = evaluateBymaLiteIlliquidityGate(degraded75Pct.bars);
    expect(resDegraded.gateStatus).toBe('DEGRADED');
    expect(resDegraded.yangZhangEligible).toBe(false);
    expect(resDegraded.tradedDaysCount).toBe(degraded75Pct.expectedTradedDaysCount);
    expectClose(resDegraded.tradedDaysFraction, degraded75Pct.expectedTradedDaysFraction);
    expect(Number.isNaN(resDegraded.yangZhangDaily)).toBe(true);
    expect(Number.isNaN(resDegraded.yangZhangAnnual)).toBe(true);
    expect(Number.isNaN(resDegraded.abdiRanaldoSpread)).toBe(true);
    expect(Number.isNaN(resDegraded.corwinSchultzSpread)).toBe(true);
    expect(Number.isNaN(resDegraded.edgeSpread)).toBe(true);
    expectClose(
      resDegraded.sigmaTimeScaledDaily,
      degraded75Pct.expectedTimeScaled.sigmaTimeScaledDaily,
    );
    expectClose(
      resDegraded.sigmaTimeScaledAnnual,
      degraded75Pct.expectedTimeScaled.sigmaTimeScaledAnnual,
    );
    expect(resDegraded.historicalVolumeProfileStatus).toBe('NO_INTRADAY_HISTORY');
    expect(resDegraded.historicalVolumeProfile).toBeNull();
    expect(resDegraded.reasonCodes).toContain('LOW_TRADED_DAYS_FRACTION');
    expect(resDegraded.reasonCodes).toContain('YANG_ZHANG_BLOCKED_BY_GATE');

    const degradedDto = toBymaLiteIlliquidityDto(resDegraded);
    expect(degradedDto.yangZhangDaily).toBeNull();
    expect(degradedDto.edgeSpread).toBeNull();
    expect(degradedDto.sigmaTimeScaledDaily).not.toBeNull();
    expect(JSON.stringify(degradedDto)).not.toMatch(JSON_FORBIDDEN_TOKEN);

    // 3) ABSTAIN (50% negociados, ADV20 < 25k USD -> ILLIQUID_GATED)
    const resAbstain = evaluateBymaLiteIlliquidityGate(abstainIlliquid.bars);
    expect(resAbstain.gateStatus).toBe('ABSTAIN');
    expect(resAbstain.yangZhangEligible).toBe(false);
    expect(resAbstain.tradedDaysCount).toBe(abstainIlliquid.expectedTradedDaysCount);
    expectClose(resAbstain.tradedDaysFraction, abstainIlliquid.expectedTradedDaysFraction);
    expect(Number.isNaN(resAbstain.yangZhangDaily)).toBe(true);
    expect(Number.isNaN(resAbstain.sigmaTimeScaledDaily)).toBe(true);
    expect(resAbstain.reasonCodes).toContain('ILLIQUID_GATED');
    expect(resAbstain.historicalVolumeProfileStatus).toBe('NO_INTRADAY_HISTORY');
    expect(resAbstain.historicalVolumeProfile).toBeNull();

    // 4) Frontera de barras faltantes en últimas 20 ruedas (1 -> DEGRADED, 3 -> ABSTAIN)
    const missing1 = enabled.bars.map((b, idx) =>
      idx === 55 ? { ...b, isMissingBar: true, notionalVolumeArs: 0 } : b,
    );
    const resMiss1 = evaluateBymaLiteIlliquidityGate(missing1);
    expect(resMiss1.missingCalendarBarsCount).toBe(1);
    expect(resMiss1.gateStatus).toBe('DEGRADED');
    expect(resMiss1.reasonCodes).toContain('MISSING_CALENDAR_BARS');

    const missing3 = enabled.bars.map((b, idx) =>
      idx >= 55 && idx <= 57 ? { ...b, isMissingBar: true, notionalVolumeArs: 0 } : b,
    );
    const resMiss3 = evaluateBymaLiteIlliquidityGate(missing3);
    expect(resMiss3.missingCalendarBarsCount).toBe(3);
    expect(resMiss3.gateStatus).toBe('ABSTAIN');
    expect(resMiss3.reasonCodes).toContain('MISSING_CALENDAR_BARS');

    // 5) Frontera ADV20: 50k USD -> DEGRADED, 20k USD -> ABSTAIN
    const adv50k = enabled.bars.map((b) => ({ ...b, notionalVolumeArs: 60_000_000 })); // 50k USD
    const resAdv50k = evaluateBymaLiteIlliquidityGate(adv50k);
    expect(resAdv50k.gateStatus).toBe('DEGRADED');
    expect(resAdv50k.reasonCodes).toContain('LOW_ADV20_USD');

    const adv20k = enabled.bars.map((b) => ({ ...b, notionalVolumeArs: 24_000_000 })); // 20k USD
    const resAdv20k = evaluateBymaLiteIlliquidityGate(adv20k);
    expect(resAdv20k.gateStatus).toBe('ABSTAIN');
    expect(resAdv20k.reasonCodes).toContain('LOW_ADV20_USD');
    expect(resAdv20k.reasonCodes).toContain('ILLIQUID_GATED');
  });
});

describe('F2-2 · Higiene de Frontera DTO, Desambiguación de Nombres y Determinismo Python', () => {
  it('traduce NaN/±Infinity a null únicamente vía toDtoNullable y evita el identificador reservado kappa', () => {
    expect(toDtoNullable(Number.NaN)).toBeNull();
    expect(toDtoNullable(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toDtoNullable(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(Object.is(toDtoNullable(0), 0)).toBe(true);
    expect(Object.is(toDtoNullable(-0), 0)).toBe(true);

    for (const rel of [
      'src/core/econometrics/types.ts',
      'src/core/econometrics/cclLooBenchmark.ts',
      'src/core/econometrics/bymaLiteIlliquidityGate.ts',
      'src/core/econometrics/index.ts',
    ]) {
      const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      expect(src).not.toMatch(/\bkappa\b/i);
    }
  });

  it('regenera fixtures/bimonetary_illiquidity_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False', () => {
    const scriptSource = readFileSync(GENERATOR_PATH, 'utf8');
    expect(scriptSource).toContain('allow_nan=False');
    expect(scriptSource).not.toMatch(
      /^\s*(?:import|from)\s+(?!__future__|hashlib|json|math|pathlib|statistics|typing)\w+/m,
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
    const parsed = JSON.parse(rawText) as BimonetaryIlliquidityFixture;
    expect(parsed.meta.piece).toBe('F2-2');
    expect(parsed.meta.goldenVectors).toEqual(['GV-06', 'GV-07']);
  });
});
